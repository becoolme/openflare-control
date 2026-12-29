import { Readable } from 'node:stream'
import { registerGitStageLogs } from './gitStageLogs.js'
import {
  assertGzipContentType,
  assertUploadsEnabled,
  storeContainerUpload,
  uploadSettings,
} from './containerUploads.js'
import { enqueueContainerBuildWithClient, mapContainerBuild } from './standaloneContainers.js'
import { appBuildOverridesSchema, appBuildStrategyPreferenceSchema } from '../appBuildSchemas.js'
import { containerName } from '../containerSpec.js'
import { readDeploymentCommitStatuses, registerGitCommitStatuses } from './gitCommitStatuses.js'
import { gitWorkerScope, registerGitBuildEnvironment } from './gitBuildEnvironment.js'
import { registerGitCatalog, registerGitSourceDiscovery } from './gitCatalog.js'
import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { isValidChangedFilesWatchPath, OfControlError } from 'openflare-control'
import type { AppBuildOverrides } from 'openflare-app-build'
import {
  GIT_DEPLOYMENT_PROGRESS_STATUSES,
  GIT_DEPLOYMENT_STATUSES,
  assertJsonMetadata,
  cancelGitDeployment,
  claimNextGitDeployment,
  completeGitDeployment,
  failGitDeployment,
  heartbeatGitDeployment,
  isValidGitBranch,
  isValidRootDirectory,
  isValidSecretReference,
  gitRepositoryBindingRevision,
  mapGitDeployment,
  mapGitDeploymentEvent,
  mapGitInstallation,
  mapGitRepositoryBinding,
  normalizeRootDirectory,
  redeployGitDeployment,
  transitionGitDeployment,
  upsertGitInstallation,
} from '../gitDeployments.js'
import { requireGitRunner } from '../gitRunnerAuth.js'
import { resolveInstallationPrivateKey } from '../githubAppCredentials.js'
import { mintInstallationToken } from '../gitProviders/githubAppApi.js'
import { GIT_STALE_DEPLOYMENT_SQL, isValidGitHubRepositoryName } from '../gitDeploymentModel.js'
import { assertGitConnectionOwnedByTeam } from '../gitConnectionOwnership.js'
import {
  assertGitHubInstallationOwnedByTeam,
  loadGitHubInstallation,
  type GitHubInstallationRow,
} from '../gitInstallationOwnership.js'
import { GIT_PROVIDER_IDS, getGitProvider, isGitProviderId } from '../gitProviders/index.js'
import {
  githubCredentialsUnavailable,
  verifyGitHubBindingRepository,
} from './githubBindingCheck.js'
import { registerGitConnections } from './gitConnections.js'
import { registerGitProviderRemoval } from './gitProviderRemoval.js'
import { registerGitPreviews } from './gitPreviews.js'
import { registerAppGitSources } from './appGitSources.js'
import { registerGitDeploymentArtifacts } from './gitDeploymentArtifacts.js'
import { registerGitDeploymentResources } from './gitDeploymentResources.js'
import {
  EXECUTING_GIT_DEPLOYMENT_STATUSES,
  assertLeaseActive,
  assertRunner,
  deploymentForUpdate,
  insertDeploymentEvent,
} from '../gitDeploymentPersistence.js'
import { auditHint } from '../audit.js'
import { emitImageBuildTerminals } from '../metrics/imageBuilds.js'
import {
  type AdminDeps,
  withTransaction,
  cellId,
  digest,
  iso,
  isUniqueViolation,
  parse,
  readJson,
  readJsonOrEmpty,
  requireTeam,
  resourceId,
  rows,
  s,
  teamId,
  workerName,
} from './context.js'

const installationId = z.string().regex(/^[0-9]{1,39}$/)
const connectionId = z.string().regex(/^gc[a-z0-9]{24}$/)
const secretReference = z.string().refine(isValidSecretReference)
const branch = z.string().refine(isValidGitBranch)
const rootDirectory = z.string().refine(isValidRootDirectory).default('.')
const watchPaths = z
  .array(z.string().refine(isValidChangedFilesWatchPath))
  .max(20)
  .refine((paths) => new Set(paths).size === paths.length, 'watch paths must be unique')
  .default([])
const nullableCommand = z.string().min(1).max(1024).nullable().optional()
const metadata = z
  .record(z.string(), z.unknown())
  .refine((value) => !Array.isArray(value))
  .optional()
const runnerId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)

export const installationBody = z
  .object({
    appId: z.string().regex(/^[0-9]{1,39}$/),
    accountLogin: z.string().min(1).max(100),
    accountType: z.enum(['User', 'Organization']),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'REMOVED']).default('ACTIVE'),
    privateKeySecretRef: secretReference.nullable().optional(),
    webhookSecretRef: secretReference.nullable().optional(),
  })
  .strict()

export const workerGitBindingInput = z
  .object({
    // Omitted means GitHub, the only provider that existed before dispatch.
    provider: z.enum(GIT_PROVIDER_IDS).default('github'),
    // GitHub bindings are scoped by an App installation; GitLab/Gitea
    // bindings by a registered forge connection. Exactly one applies.
    installationId: installationId.optional(),
    connectionId: connectionId.optional(),
    // Console-facing form (`owner/repo`; GitLab owners may contain `/`).
    // Owner/name remain accepted as a precise API form; supplying both
    // shapes is rejected as ambiguous. Shapes are checked by the selected
    // provider (superRefine / bindingRepository).
    repository: z.string().min(3).max(511).optional(),
    repositoryOwner: z.string().min(1).max(255).optional(),
    repositoryName: z.string().min(1).max(255).optional(),
    branch,
    rootDirectory,
    watchPaths,
    installCommand: nullableCommand,
    buildCommand: nullableCommand,
    status: z.enum(['ACTIVE', 'DISABLED']).default('ACTIVE'),
  })
  .strict()
  .superRefine((value, ctx) => {
    const full = value.repository !== undefined
    const anyPart = value.repositoryOwner !== undefined || value.repositoryName !== undefined
    const bothParts = value.repositoryOwner !== undefined && value.repositoryName !== undefined
    // Owner/name shapes are provider-specific; check them here so an invalid
    // part is still rejected before any installation lookup.
    const provider = getGitProvider(value.provider)
    if (provider.connectionBased) {
      if (value.connectionId === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['connectionId'], message: 'required' })
      }
      if (value.installationId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['installationId'],
          message: 'not allowed for this provider',
        })
      }
    } else {
      if (value.installationId === undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['installationId'], message: 'required' })
      }
      if (value.connectionId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['connectionId'],
          message: 'not allowed for this provider',
        })
      }
    }
    if (
      value.repositoryOwner !== undefined &&
      !provider.isValidRepositoryOwner(value.repositoryOwner)
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['repositoryOwner'], message: 'invalid' })
    }
    if (
      value.repositoryName !== undefined &&
      !provider.isValidRepositoryName(value.repositoryName)
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['repositoryName'], message: 'invalid' })
    }
    if ((full && anyPart) || (!full && !bothParts)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['repository'],
        message: 'supply repository or repositoryOwner/repositoryName',
      })
    }
  })

function bindingRepository(body: z.output<typeof workerGitBindingInput>): {
  owner: string
  name: string
} {
  const provider = getGitProvider(body.provider)
  if (body.repository !== undefined) {
    // The project name is the last segment; only GitLab accepts `/` in owners.
    const index = body.repository.lastIndexOf('/')
    const owner = index > 0 ? body.repository.slice(0, index) : undefined
    const name = index > 0 ? body.repository.slice(index + 1) : undefined
    if (
      owner === undefined ||
      name === undefined ||
      !provider.isValidRepositoryOwner(owner) ||
      !provider.isValidRepositoryName(name)
    ) {
      throw new OfControlError(400, 'Invalid request: repository')
    }
    return { owner, name }
  }
  return { owner: body.repositoryOwner!, name: body.repositoryName! }
}

/**
 * Ask GitHub whether the installation can reach the repository and whether the
 * branch exists. Disconnecting is a local state change and never calls GitHub.
 */
async function verifyBindingRepository(
  deps: AdminDeps,
  body: z.output<typeof workerGitBindingInput>,
  scope: BindingScopeStatus,
  repository: { owner: string; name: string }
): Promise<void> {
  if (body.provider !== 'github' || body.status === 'DISABLED') return
  if (!scope.github || body.installationId === undefined) {
    throw githubCredentialsUnavailable()
  }
  await verifyGitHubBindingRepository(deps, {
    installationId: body.installationId,
    appId: scope.github.appId,
    privateKeySecretRef: scope.github.privateKeySecretRef,
    owner: repository.owner,
    name: repository.name,
    branch: body.branch,
  })
}

const claimBody = z.object({ runnerId }).strict()
// The claimed scope is either a deployment job or a commit-status delivery,
// never both and never neither.
const installationTokenBody = z
  .object({
    runnerId,
    jobId: resourceId.optional(),
    statusId: z
      .string()
      .regex(/^cs[a-z0-9]{24}$/)
      .optional(),
    repositoryName: z
      .string()
      .min(1)
      .max(100)
      .refine(isValidGitHubRepositoryName, 'invalid GitHub repository name'),
  })
  .strict()
  .refine((body) => (body.jobId === undefined) !== (body.statusId === undefined), {
    message: 'exactly one of jobId or statusId is required',
    path: ['jobId'],
  })
const heartbeatBody = z.object({ runnerId }).strict()
const emptyBody = z.object({}).strict()

const updateStateBody = z
  .object({
    runnerId,
    state: z.enum(GIT_DEPLOYMENT_PROGRESS_STATUSES),
    step: z.string().min(1).max(64).optional(),
    message: z.string().max(2048).nullable().optional(),
    logRef: z.string().min(1).max(1024).nullable().optional(),
    metadata,
  })
  .strict()

const completeBody = z
  .object({
    runnerId,
    versionId: z.string().min(1).max(128),
    artifactDigest: digest,
    planeRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    step: z.string().min(1).max(64).optional(),
    message: z.string().max(2048).nullable().optional(),
    logRef: z.string().min(1).max(1024).nullable().optional(),
    metadata,
  })
  .strict()

const failBody = z
  .object({
    runnerId,
    errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    errorMessage: z.string().max(2048).nullable().optional(),
    step: z.string().min(1).max(64).optional(),
    message: z.string().max(2048).nullable().optional(),
    logRef: z.string().min(1).max(1024).nullable().optional(),
    metadata,
  })
  .strict()

export const listJobsQuery = z
  .object({
    commit: z
      .string()
      .regex(/^[a-fA-F0-9]{4,40}$/)
      .optional(),
    before: resourceId.optional(),
    status: z.enum(GIT_DEPLOYMENT_STATUSES).optional(),
    limit: z
      .string()
      .regex(/^([1-9][0-9]?|100)$/)
      .optional(),
  })
  .strict()

export const listBindingsQuery = z
  .object({
    /** Restrict to bindings of one GitHub App installation before the row limit. */
    installationId: installationId.optional(),
    /** Restrict to bindings of one GitLab/Gitea connection before the row limit. */
    connectionId: connectionId.optional(),
    /** Page backwards from this binding id in the same cell and provider scope. */
    before: resourceId.optional(),
    limit: z
      .string()
      .regex(/^([1-9][0-9]?|[1-4][0-9]{2}|500)$/)
      .optional(),
  })
  .strict()
  .refine((value) => !(value.installationId !== undefined && value.connectionId !== undefined), {
    message: 'installationId and connectionId are mutually exclusive',
    path: ['connectionId'],
  })

/** Comma-separated provider ids from the runner; unknown ids are ignored. */
function parseAdvertisedProviders(header: string | undefined): string[] {
  if (!header || header.length > 256) return []
  return header
    .split(',')
    .map((value) => value.trim())
    .filter((value) => isGitProviderId(value))
}

interface BindingScopeStatus {
  status: string
  /** Installation credentials and row for a bind-time GitHub repository check. */
  github?: {
    appId: string
    privateKeySecretRef: string
    installation: GitHubInstallationRow
  }
}

/** Status and credentials of the installation or connection a binding names. */
async function bindingScopeStatus(
  deps: AdminDeps,
  body: { provider: string; installationId?: string; connectionId?: string }
): Promise<BindingScopeStatus> {
  if (body.connectionId !== undefined) {
    const [connection] = await rows(
      deps,
      'select status from plane_git_connections where connection_id=$1 and provider=$2',
      [body.connectionId, body.provider]
    )
    if (!connection) {
      throw new OfControlError(404, 'Git connection not found', 'OF_GIT_CONNECTION_NOT_FOUND')
    }
    return { status: String(connection.status) }
  }
  // The status check is separate from the lookup: DISABLED is the disconnect
  // transition and stays available while the installation is suspended.
  if (body.installationId === undefined) {
    throw new OfControlError(
      404,
      'GitHub installation not found',
      'OF_GITHUB_INSTALLATION_NOT_FOUND'
    )
  }
  const installation = await loadGitHubInstallation(deps.pool, body.installationId)
  return {
    status: installation.status,
    github: {
      appId: installation.app_id,
      privateKeySecretRef: installation.private_key_secret_ref,
      installation,
    },
  }
}

const newBindingId = (): string => `gb${randomBytes(16).toString('hex')}`.slice(0, 26)

/** The 409 for a binding whose installation/connection is no longer ACTIVE. */
function bindingScopeInactive(connection: boolean): OfControlError {
  return connection
    ? new OfControlError(409, 'Git connection is not active', 'OF_GIT_CONNECTION_INACTIVE')
    : new OfControlError(
        409,
        'GitHub installation is not active',
        'OF_GITHUB_INSTALLATION_INACTIVE'
      )
}

async function scopedWorkerId(
  deps: AdminDeps,
  cell: string,
  team: string,
  worker: string
): Promise<string> {
  const [row] = await rows(
    deps,
    'select id from plane_workers where cluster_id=$1 and team_id=$2 and name=$3',
    [cell, team, worker]
  )
  if (!row) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
  return String(row.id)
}

function scopedParams(c: { req: { param: (name: string) => string | undefined } }): {
  cell: string
  team: string
  worker: string
} {
  const cell = parse(cellId, c.req.param('cellId'))
  const team = parse(teamId, c.req.param('teamId'))
  const worker = parse(workerName, c.req.param('name'))
  return { cell, team, worker }
}

/**
 * Binding rows plus the newest commit known for their current repo/branch.
 * The narrow projection exists so the console can disable redeploy before
 * making a request that is guaranteed to receive COMMIT_UNKNOWN.
 */
const bindingSelect = `
  select b.*,
         latest.deployment_id as latest_deployment_id,
         latest.commit_sha as latest_commit_sha
    from plane_git_repositories b
    left join lateral (
      select d.deployment_id, d.commit_sha
        from plane_git_deployments d
       where d.worker_id=b.worker_id
         and d.provider=b.provider
         and d.installation_id is not distinct from b.installation_id
         and d.connection_id is not distinct from b.connection_id
         and lower(d.repo_owner)=lower(b.repo_owner)
         and lower(d.repo_name)=lower(b.repo_name)
         and d.branch=b.branch
         and not ${GIT_STALE_DEPLOYMENT_SQL}
       order by d.created_at desc, d.deployment_id desc
       limit 1
    ) latest on true
`

const gitBuildHandoffBody = z
  .object({
    teamId,
    cellId,
    name: z.string().min(1).max(128),
    jobId: resourceId,
    uploadId: z.string().min(1).max(128),
    commitSha: z.string().regex(/^[0-9a-f]{40}$/),
    dockerfile: z.string().optional(),
    target: z.string().optional(),
    buildArgs: z.record(z.string(), z.unknown()).optional(),
    strategy: appBuildStrategyPreferenceSchema.optional(),
    overrides: appBuildOverridesSchema.optional(),
    runnerId: runnerId.optional(),
  })
  .strict()

function jsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringRecord(value: unknown): Record<string, string> {
  const input = jsonRecord(value)
  return Object.fromEntries(
    Object.entries(input).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  )
}

/**
 * Shared runner/job fence for context upload and handoff. Upload bytes are
 * inert, but tying them to a live owned app checkout prevents an arbitrary
 * runner bearer from stuffing context objects under app names; handoff then
 * repeats the check under the row lock inside its enqueue transaction.
 */
function assertGitBuildContextJob(
  row: Record<string, unknown>,
  input: { team: string; cell: string; name: string; runnerId: string; commitSha?: string }
): void {
  if (
    String(row.target_type ?? 'worker') !== 'app' ||
    String(row.team_id) !== input.team ||
    String(row.cell_id) !== input.cell ||
    String(row.container_name) !== input.name
  ) {
    throw new OfControlError(404, 'Git source job not found', 'OF_GIT_DEPLOYMENT_NOT_FOUND')
  }
  const status = String(row.status)
  if (!['PACKING', 'UPLOADING'].includes(status)) {
    throw new OfControlError(
      409,
      `cannot upload a build context for source job in ${status}`,
      'OF_GIT_DEPLOYMENT_INVALID_STATE'
    )
  }
  assertRunner(row, input.runnerId)
  assertLeaseActive(row)
  if (row.cancel_requested_at != null) {
    throw new OfControlError(
      409,
      'source job cancellation was requested',
      'OF_GIT_DEPLOYMENT_CANCEL_REQUESTED'
    )
  }
  if (row.supersede_requested_at != null) {
    throw new OfControlError(
      409,
      'source job was superseded by a newer commit',
      'OF_GIT_DEPLOYMENT_SUPERSEDED'
    )
  }
  if (input.commitSha !== undefined && String(row.commit_sha) !== input.commitSha) {
    throw new OfControlError(
      409,
      'source job commit does not match the handoff commit',
      'OF_GIT_SOURCE_COMMIT_MISMATCH'
    )
  }
}

/**
 * Trusted-runner intake for git-packed build contexts (app-git-sources §5).
 * The git-runner clones the exact commit, packs the tree, and PUTs the
 * compressed context here; the handoff then enqueues the image build with
 * `source_kind='github'`, the context SHA-256 as `source_ref`, and the exact
 * commit as `source_commit`. Both routes run behind the scoped git-runner
 * bearer middleware registered in `registerGitDeployments`; the packed bytes
 * are inert until the handoff transaction creates the build.
 */
function registerGitBuildContexts(app: Hono, deps: AdminDeps): void {
  app.put('/api/internal/git-deploy/build-contexts/:teamId/:cellId/:name', async (c) => {
    assertUploadsEnabled(deps)
    if (!deps.containerUploadStore) {
      throw new OfControlError(
        503,
        'Container upload object store is not configured',
        'OF_BUILD_CONTEXT_STORE_UNAVAILABLE'
      )
    }
    const { cellId: cell, teamId: team, name: rawName } = c.req.param()
    const name = parse(containerName, rawName)
    await requireTeam(deps, team)
    assertGzipContentType(c.req.header('content-type'))

    const settings = uploadSettings(deps)
    const declared = Number(c.req.header('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > settings.maxBytes) {
      throw new OfControlError(
        413,
        `Build context exceeds the ${settings.maxBytes}-byte compressed upload limit`,
        'OF_BUILD_CONTEXT_TOO_LARGE'
      )
    }
    if (!c.req.raw.body) {
      throw new OfControlError(400, 'Build context upload body is empty', 'OF_BUILD_CONTEXT_EMPTY')
    }

    const runnerIdHeader = c.req.header('x-git-runner-id') ?? ''
    const jobId = parse(resourceId, c.req.header('x-git-deployment-id') ?? '')
    const jobRows = await deps.pool.query(
      `select *, (lease_expires_at is null or lease_expires_at <= clock_timestamp()) as lease_expired
         from plane_git_deployments where deployment_id=$1`,
      [jobId]
    )
    const job = jobRows.rows[0] as Record<string, unknown> | undefined
    if (!job) {
      throw new OfControlError(404, 'Git source job not found', 'OF_GIT_DEPLOYMENT_NOT_FOUND')
    }
    assertGitBuildContextJob(job, { team, cell, name, runnerId: runnerIdHeader })
    const row = await storeContainerUpload(deps, c, {
      team,
      cell,
      name,
      body: Readable.fromWeb(c.req.raw.body as never),
      ...(Number.isFinite(declared) && declared > 0 ? { declaredBytes: declared } : {}),
      auditActor: { kind: 'git_runner', id: runnerIdHeader },
      auditDetailExtra: { sourceKind: 'github' },
    })
    return c.json(
      {
        data: {
          uploadId: s(row.upload_id),
          sha256: s(row.sha256),
          bytes: Number(row.bytes),
          expiresAt: iso(row.expires_at),
        },
      },
      201
    )
  })

  app.post('/api/internal/git-deploy/build-contexts/handoff', async (c) => {
    const body = parse(gitBuildHandoffBody, await readJson(c, 32 * 1024))
    const name = parse(containerName, body.name)
    const runnerIdValue = body.runnerId ?? c.req.header('x-git-runner-id') ?? ''
    if (!runnerIdValue) {
      throw new OfControlError(400, 'runnerId is required', 'OF_GIT_RUNNER_ID_REQUIRED')
    }

    const client = await deps.pool.connect()
    let supersededTerminals: Parameters<typeof emitImageBuildTerminals>[1] = []
    let outcome: Awaited<ReturnType<typeof enqueueContainerBuildWithClient>>['outcome']
    try {
      await client.query('begin')
      const job = await deploymentForUpdate(client, body.jobId)
      if (String(job.status) === 'HANDED_OFF' && job.image_build_id != null) {
        // A runner cannot know whether its successful handoff response was
        // lost. Replaying the exact terminal mutation is therefore a read-only
        // success, not a second enqueue and not a lease-dependent operation.
        if (
          String(job.target_type ?? 'worker') !== 'app' ||
          String(job.team_id) !== body.teamId ||
          String(job.cell_id) !== body.cellId ||
          String(job.container_name) !== name ||
          String(job.commit_sha) !== body.commitSha
        ) {
          throw new OfControlError(404, 'Git source job not found', 'OF_GIT_DEPLOYMENT_NOT_FOUND')
        }
        assertRunner(job, runnerIdValue)
        const buildRow = (
          await client.query('select * from plane_image_builds where build_id=$1', [
            String(job.image_build_id),
          ])
        ).rows[0] as Record<string, unknown> | undefined
        const deploymentRow = buildRow
          ? ((
              await client.query(
                'select * from plane_container_deployments where deployment_id=$1',
                [String(buildRow.deployment_id)]
              )
            ).rows[0] as Record<string, unknown> | undefined)
          : undefined
        const uploadRow = (
          await client.query(
            'select upload_id, sha256, bytes, expires_at from plane_container_uploads where upload_id=$1',
            [body.uploadId]
          )
        ).rows[0] as Record<string, unknown> | undefined
        if (
          !buildRow ||
          !deploymentRow ||
          !uploadRow ||
          String(buildRow.source_ref) !== String(uploadRow.sha256)
        ) {
          throw new OfControlError(
            409,
            'handoff replay does not match the original build context',
            'OF_GIT_SOURCE_HANDOFF_MISMATCH'
          )
        }
        outcome = {
          deployment: deploymentRow,
          build: buildRow,
          upload: uploadRow,
          replayed: true,
        }
        await client.query('commit')
      } else {
        assertGitBuildContextJob(job, {
          team: body.teamId,
          cell: body.cellId,
          name,
          runnerId: runnerIdValue,
          commitSha: body.commitSha,
        })
        if (String(job.status) !== 'UPLOADING') {
          throw new OfControlError(
            409,
            `cannot hand off source job in ${String(job.status)}`,
            'OF_GIT_DEPLOYMENT_INVALID_STATE'
          )
        }
        const dockerfile = job.dockerfile_path == null ? '' : String(job.dockerfile_path)
        if (!dockerfile) {
          throw new OfControlError(
            409,
            'source job does not carry a Dockerfile path snapshot',
            'OF_GIT_SOURCE_BUILD_SETTINGS_INVALID'
          )
        }
        if (body.dockerfile !== undefined && body.dockerfile !== dockerfile) {
          throw new OfControlError(
            409,
            'handoff Dockerfile does not match the immutable source-job snapshot',
            'OF_GIT_SOURCE_BUILD_SETTINGS_MISMATCH'
          )
        }
        const buildArgs = stringRecord(job.build_args)
        const overrides = jsonRecord(job.build_overrides) as AppBuildOverrides
        // A deploy hook that queued this job with `cache=0` recorded the
        // choice in the job metadata; the image build honors it at enqueue.
        const hookCache =
          job.metadata != null && typeof job.metadata === 'object'
            ? (job.metadata as { deployHook?: { cache?: unknown } }).deployHook?.cache
            : undefined
        const result = await enqueueContainerBuildWithClient(
          deps,
          c,
          {
            team: body.teamId,
            cell: body.cellId,
            name,
            uploadId: body.uploadId,
            sourceKind: 'github',
            sourceCommit: body.commitSha,
            dockerfile,
            target: job.build_target == null ? null : String(job.build_target),
            buildArgs,
            strategyPreference:
              (job.strategy_preference as 'auto' | 'dockerfile' | 'generated' | null) ?? undefined,
            overrides,
            ...(hookCache === false ? { cachePolicy: { mode: 'off' as const } } : {}),
            createdBy: `git_runner:${runnerIdValue}`,
            auditActor: { kind: 'git_runner', id: runnerIdValue },
          },
          client
        )
        outcome = result.outcome
        supersededTerminals = result.supersededTerminals
        const updated = await client.query(
          `update plane_git_deployments
            set status='HANDED_OFF',
                image_build_id=$2,
                container_deployment_id=$3,
                finished_at=coalesce(finished_at,now()),
                heartbeat_at=now(),
                updated_at=now()
          where deployment_id=$1
          returning *`,
          [body.jobId, s(outcome.build.build_id), s(outcome.deployment.deployment_id)]
        )
        if ((updated.rowCount ?? 0) !== 1) {
          throw new OfControlError(
            409,
            'source job changed during handoff',
            'OF_GIT_DEPLOYMENT_INVALID_STATE'
          )
        }
        await insertDeploymentEvent(client, body.jobId, {
          state: 'HANDED_OFF',
          step: 'handoff',
          message: 'build context handed off to the image build queue',
          metadata: {
            buildId: s(outcome.build.build_id),
            deploymentId: s(outcome.deployment.deployment_id),
            uploadId: body.uploadId,
            replayed: outcome.replayed,
          },
        })
        await client.query('commit')
      }
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    emitImageBuildTerminals(deps.metrics, supersededTerminals)
    const build = outcome!.build
    return c.json(
      {
        data: {
          jobId: body.jobId,
          deploymentId: s(outcome!.deployment.deployment_id),
          ...mapContainerBuild(build),
          expiresAt: iso(outcome!.upload.expires_at),
          replayed: outcome!.replayed,
        },
      },
      outcome!.replayed ? 200 : 202
    )
  })
}

/**
 * Git deployment administration plus the private runner queue API. The runner
 * endpoints are bearer-authenticated here even though they live outside
 * `/api/v1`; the edge contract still exposes neither surface publicly.
 */
export function registerGitDeployments(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/git-deploy/installations', async (c) => {
    const list = await rows(
      deps,
      `select i.*, a.slug as app_slug, a.owner_login as app_owner_login,
              (select count(*)::int from plane_git_repositories b
                where b.installation_id=i.installation_id) as bindings
         from plane_github_installations i
         left join plane_github_apps a on a.app_id=i.app_id
        order by i.installation_id`
    )
    return c.json({ data: { installations: list.map(mapGitInstallation) } })
  })

  registerGitCatalog(app, deps)
  registerGitSourceDiscovery(app, deps)
  registerGitConnections(app, deps)
  registerGitProviderRemoval(app, deps)

  app.put('/api/v1/git-deploy/installations/:installationId', async (c) => {
    const id = parse(installationId, c.req.param('installationId'))
    const body = parse(installationBody, await readJson(c, 16 * 1024))
    const [existing] = await rows(
      deps,
      `select i.private_key_secret_ref, i.webhook_secret_ref,
              exists(select 1 from plane_github_apps a
                      where a.app_id=i.app_id and a.private_key_enc is not null) as managed
         from plane_github_installations i where i.installation_id=$1`,
      [id]
    )
    const privateKeySecretRef =
      body.privateKeySecretRef !== undefined
        ? body.privateKeySecretRef
        : ((existing?.private_key_secret_ref as string | null | undefined) ?? null)
    const webhookSecretRef =
      body.webhookSecretRef !== undefined
        ? body.webhookSecretRef
        : ((existing?.webhook_secret_ref as string | null | undefined) ?? null)
    // Legacy registrations still name external credential files. A managed
    // App installation carries its credentials in plane_github_apps, so the
    // console may update its status/account without repeating secret refs.
    if (existing?.managed !== true && (!privateKeySecretRef || !webhookSecretRef)) {
      throw new OfControlError(
        400,
        'Invalid request: privateKeySecretRef and webhookSecretRef are required for a legacy installation'
      )
    }
    // The upsert enforces the single-credential-tuple invariant for ACTIVE
    // installations — see upsertGitInstallation.
    const result = await upsertGitInstallation(deps.pool, {
      installationId: id,
      appId: body.appId,
      accountLogin: body.accountLogin,
      accountType: body.accountType,
      status: body.status,
      privateKeySecretRef,
      webhookSecretRef,
    })
    return c.json({ data: { installation: result.installation } }, result.created ? 201 : 200)
  })

  app.get('/api/v1/git-deploy/installations/:installationId', async (c) => {
    const id = parse(installationId, c.req.param('installationId'))
    const [row] = await rows(
      deps,
      `select i.*, a.slug as app_slug, a.owner_login as app_owner_login,
              (select count(*)::int from plane_git_repositories b
                where b.installation_id=i.installation_id) as bindings
         from plane_github_installations i
         left join plane_github_apps a on a.app_id=i.app_id
        where i.installation_id=$1`,
      [id]
    )
    if (!row) {
      throw new OfControlError(
        404,
        'GitHub installation not found',
        'OF_GITHUB_INSTALLATION_NOT_FOUND'
      )
    }
    return c.json({ data: { installation: mapGitInstallation(row) } })
  })

  app.get('/api/v1/cells/:cellId/git-deploy/bindings', async (c) => {
    const cell = parse(cellId, c.req.param('cellId'))
    const query = parse(listBindingsQuery, c.req.query())
    const values: unknown[] = [cell]
    const filters = [`b.cell_id=$1`, `b.target_type='worker'`]
    const cursorFilters = [`p.cell_id=$1`, `p.target_type='worker'`]
    if (query.installationId !== undefined) {
      values.push(query.installationId)
      const param = `$${values.length}`
      filters.push(`b.installation_id=${param}`)
      cursorFilters.push(`p.installation_id=${param}`)
    }
    if (query.connectionId !== undefined) {
      values.push(query.connectionId)
      const param = `$${values.length}`
      filters.push(`b.connection_id=${param}`)
      cursorFilters.push(`p.connection_id=${param}`)
    }
    if (query.before !== undefined) {
      values.push(query.before)
      const param = `$${values.length}`
      filters.push(
        `(b.created_at, b.binding_id) < (
          select p.created_at, p.binding_id from plane_git_repositories p
           where ${cursorFilters.join(' and ')} and p.binding_id=${param}
        )`
      )
    }
    const limit = Number(query.limit ?? '500')
    values.push(limit + 1)
    const sql = `${bindingSelect}
      where ${filters.join(' and ')}
      order by b.created_at desc, b.binding_id desc
      limit $${values.length}`
    const list = await rows(deps, sql, values)
    const page = list.slice(0, limit)
    return c.json({
      data: {
        bindings: page.map(mapGitRepositoryBinding),
        nextCursor: list.length > limit ? String(page[page.length - 1]!.binding_id) : null,
      },
    })
  })

  const scoped = gitWorkerScope

  registerGitBuildEnvironment(app, deps)
  registerGitPreviews(app, deps)
  registerAppGitSources(app, deps)

  app.put(`${scoped}/binding`, async (c) => {
    const params = scopedParams(c)
    const workerIdValue = await scopedWorkerId(deps, params.cell, params.team, params.worker)
    const body = parse(workerGitBindingInput, await readJson(c, 16 * 1024))
    const scope = await bindingScopeStatus(deps, body)
    // Disabling a binding is the disconnect path and touches no forge
    // credential or remote repository state. It must remain available even
    // after the installation/connection is suspended or removed; every other
    // mutation still requires an ACTIVE scope.
    if (scope.status !== 'ACTIVE' && body.status !== 'DISABLED') {
      throw bindingScopeInactive(body.connectionId !== undefined)
    }
    const repository = bindingRepository(body)
    // The team claim check runs before the GitHub repository probe so a foreign
    // installation is never asked about with its own credential.
    if (scope.github) {
      await assertGitHubInstallationOwnedByTeam(
        deps.pool,
        params.team,
        scope.github.installation.installation_id
      )
    }
    await verifyBindingRepository(deps, body, scope, repository)
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Serialize the first-use claim of the credential scope with every other
      // binding path, then apply the ownership check under the lock. The
      // status is re-read under the same lock: the earlier check ran before
      // the GitHub repository probe, so a suspend that landed during that
      // window must not be overwritten by an ACTIVE binding.
      let removed = false
      if (body.provider === 'github' && body.installationId !== undefined) {
        await client.query('select pg_advisory_xact_lock(hashtext($1))', [
          `plane-git-installation:${body.installationId}`,
        ])
        const locked = await loadGitHubInstallation(client, body.installationId, true)
        await assertGitHubInstallationOwnedByTeam(client, params.team, locked.installation_id)
        removed = locked.status === 'REMOVED'
        if (locked.status !== 'ACTIVE' && body.status !== 'DISABLED') {
          throw bindingScopeInactive(false)
        }
      } else if (body.connectionId !== undefined) {
        await client.query('select pg_advisory_xact_lock(hashtext($1))', [
          `plane-git-connection:${body.connectionId}`,
        ])
        await assertGitConnectionOwnedByTeam(client, params.team, body.connectionId)
        const [locked] = await rows(
          client,
          `select status from plane_git_connections
            where connection_id=$1 and provider=$2
            for share`,
          [body.connectionId, body.provider]
        )
        if (!locked) {
          throw new OfControlError(404, 'Git connection not found', 'OF_GIT_CONNECTION_NOT_FOUND')
        }
        removed = String(locked.status) === 'REMOVED'
        if (String(locked.status) !== 'ACTIVE' && body.status !== 'DISABLED') {
          throw bindingScopeInactive(true)
        }
      }
      const existing = await rows(
        client,
        'select binding_id, connection_id, installation_id from plane_git_repositories where worker_id=$1 for update',
        [workerIdValue]
      )
      // A historical binding may still be disabled. A stale request cannot
      // establish a new claim after the provider has been removed.
      if (
        removed &&
        (!existing[0] ||
          (body.connectionId !== undefined
            ? existing[0].connection_id !== body.connectionId
            : existing[0].installation_id !== body.installationId))
      ) {
        throw bindingScopeInactive(body.connectionId !== undefined)
      }
      const result = await client.query(
        `insert into plane_git_repositories
           (binding_id, installation_id, team_id, cell_id, target_type, worker_id, worker_name,
            repo_owner, repo_name, branch, root_directory, watch_paths,
            install_command, build_command, status, provider, connection_id)
         values ($1,$2,$3,$4,'worker',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         on conflict (worker_id) do update set
           build_environment=case when
             (plane_git_repositories.provider,plane_git_repositories.installation_id,plane_git_repositories.connection_id,lower(plane_git_repositories.repo_owner),lower(plane_git_repositories.repo_name),plane_git_repositories.branch,plane_git_repositories.root_directory)
             is not distinct from (excluded.provider,excluded.installation_id,excluded.connection_id,lower(excluded.repo_owner),lower(excluded.repo_name),excluded.branch,excluded.root_directory)
             then plane_git_repositories.build_environment end,
           build_env_revision=excluded.binding_id,
           provider=excluded.provider,
           installation_id=excluded.installation_id,
           connection_id=excluded.connection_id,
           repo_owner=excluded.repo_owner,
           repo_name=excluded.repo_name,
           branch=excluded.branch,
           root_directory=excluded.root_directory,
           watch_paths=excluded.watch_paths,
           install_command=excluded.install_command,
           build_command=excluded.build_command,
           status=excluded.status,
           updated_at=now()
         returning *`,
        [
          newBindingId(),
          body.installationId ?? null,
          params.team,
          params.cell,
          workerIdValue,
          params.worker,
          repository.owner,
          repository.name,
          body.branch,
          normalizeRootDirectory(body.rootDirectory),
          body.watchPaths,
          body.installCommand ?? null,
          body.buildCommand ?? null,
          body.status,
          body.provider,
          body.connectionId ?? null,
        ]
      )
      const bindingId = String(result.rows[0]?.binding_id ?? '')
      const [enriched] = await rows(client, `${bindingSelect} where b.binding_id=$1`, [bindingId])
      await client.query('commit')
      return c.json(
        { data: { binding: mapGitRepositoryBinding(enriched ?? result.rows[0]) } },
        existing.length === 0 ? 201 : 200
      )
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      if (isUniqueViolation(error)) {
        throw new OfControlError(
          409,
          'repository branch is already bound to a worker at this root directory',
          'OF_GIT_BINDING_CONFLICT'
        )
      }
      throw error
    } finally {
      client.release()
    }
  })

  app.delete(`${scoped}/binding`, async (c) => {
    const { cell, team, worker } = scopedParams(c)
    const workerId = await scopedWorkerId(deps, cell, team, worker)
    const header = c.req.header('If-Match')?.trim() ?? ''
    const expected =
      header.length >= 2 && header.startsWith('"') && header.endsWith('"')
        ? header.slice(1, -1)
        : header
    await withTransaction(deps, async (db) => {
      const [binding] = await rows(
        db,
        `select * from plane_git_repositories
        where worker_id=$1 and team_id=$2 and cell_id=$3 for update`,
        [workerId, team, cell]
      )
      if (!binding)
        throw new OfControlError(
          404,
          'Git repository binding not found',
          'OF_GIT_BINDING_NOT_FOUND'
        )
      // Compare the complete binding revision under the deletion lock so a
      // confirmation captured before a repository, status or build-variable
      // change cannot delete the newer state.
      if (!expected || expected !== gitRepositoryBindingRevision(binding))
        throw new OfControlError(412, 'Git binding changed. Reload before removing.')
      if (binding.status !== 'DISABLED')
        throw new OfControlError(
          409,
          'Pause the current binding before removal',
          'OF_GIT_RESOURCE_CONFLICT'
        )
      const bindingId = String(binding.binding_id)
      const [busy] = await rows(
        db,
        `select 1 from plane_git_deployments where binding_id=$1
        and status not in ('SUCCEEDED','FAILED','SUPERSEDED','CANCELED','SKIPPED')
        union all select 1 from plane_git_previews where binding_id=$1
        and status not in ('CLOSED','EXPIRED','DELETED','ORPHANED') limit 1`,
        [bindingId]
      )
      if (busy)
        throw new OfControlError(
          409,
          'Finish active deployments and close previews first',
          'OF_GIT_RESOURCE_CONFLICT'
        )
      await db.query('delete from plane_git_repositories where binding_id=$1', [bindingId])
    })
    return c.json({ data: { deleted: true } })
  })

  app.get(`${scoped}/binding`, async (c) => {
    const params = scopedParams(c)
    const workerIdValue = await scopedWorkerId(deps, params.cell, params.team, params.worker)
    const [row] = await rows(deps, `${bindingSelect} where b.worker_id=$1`, [workerIdValue])
    if (!row) {
      throw new OfControlError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
    }
    return c.json({ data: { binding: mapGitRepositoryBinding(row) } })
  })

  app.get(`${scoped}/jobs`, async (c) => {
    const params = scopedParams(c)
    const workerIdValue = await scopedWorkerId(deps, params.cell, params.team, params.worker)
    const query = parse(listJobsQuery, c.req.query())
    const values: unknown[] = [workerIdValue]
    let sql = 'select * from plane_git_deployments where worker_id=$1'
    if (query.status) {
      values.push(query.status)
      sql += ` and status=$${values.length}`
    }
    if (query.commit) {
      values.push(query.commit.toLowerCase() + '%')
      sql += ` and commit_sha like $${values.length}`
    }
    if (query.before) {
      values.push(query.before)
      sql += ` and (created_at,deployment_id) < (select created_at,deployment_id from plane_git_deployments where worker_id=$1 and deployment_id=$${values.length})`
    }
    const limit = Number(query.limit ?? '20')
    values.push(limit + 1)
    sql += ` order by created_at desc, deployment_id desc limit $${values.length}`
    const list = (await deps.pool.query(sql, values)).rows
    const page = list.slice(0, limit)
    return c.json({
      data: {
        jobs: page.map(mapGitDeployment),
        nextCursor: list.length > limit ? page[page.length - 1].deployment_id : null,
      },
    })
  })

  app.get(`${scoped}/jobs/:jobId`, async (c) => {
    const params = scopedParams(c)
    const workerIdValue = await scopedWorkerId(deps, params.cell, params.team, params.worker)
    const jobId = parse(resourceId, c.req.param('jobId'))
    const [job] = await rows(
      deps,
      'select * from plane_git_deployments where deployment_id=$1 and worker_id=$2',
      [jobId, workerIdValue]
    )
    if (!job) {
      throw new OfControlError(404, 'Git deployment not found', 'OF_GIT_DEPLOYMENT_NOT_FOUND')
    }
    const events = await rows(
      deps,
      `select * from plane_git_deployment_events
        where deployment_id=$1 order by event_id asc limit 500`,
      [jobId]
    )
    const statuses = await readDeploymentCommitStatuses(deps, jobId)
    return c.json({
      data: {
        job: mapGitDeployment(job),
        events: events.map(mapGitDeploymentEvent),
        ...statuses,
      },
    })
  })

  app.post(`${scoped}/redeploy`, async (c) => {
    const params = scopedParams(c)
    const workerIdValue = await scopedWorkerId(deps, params.cell, params.team, params.worker)
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const result = await redeployGitDeployment(deps.pool, workerIdValue, {}, deps.secrets)
    return c.json({ data: result }, 201)
  })

  app.post(`${scoped}/jobs/:jobId/cancel`, async (c) => {
    const params = scopedParams(c)
    const workerIdValue = await scopedWorkerId(deps, params.cell, params.team, params.worker)
    const jobId = parse(resourceId, c.req.param('jobId'))
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const [scopedJob] = await rows(
      deps,
      'select deployment_id from plane_git_deployments where deployment_id=$1 and worker_id=$2',
      [jobId, workerIdValue]
    )
    if (!scopedJob) {
      throw new OfControlError(404, 'Git deployment not found', 'OF_GIT_DEPLOYMENT_NOT_FOUND')
    }
    const result = await cancelGitDeployment(deps.pool, jobId)
    return c.json({ data: result }, result.outcome === 'CANCELED' ? 200 : 202)
  })

  // Trusted-runner queue API. When a scoped runner token is configured it is
  // the only accepted credential; otherwise the admin bearer is accepted only
  // as the documented pre-split transition fallback. This path is never
  // exposed by the hooks edge route.
  app.use('/api/internal/git-deploy/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    requireGitRunner(c, deps)
    await next()
  })

  registerGitStageLogs(app, deps)
  registerGitDeploymentArtifacts(app, deps)
  registerGitDeploymentResources(app, deps)

  // Short-lived installation token for one claimed job or commit-status
  // delivery. The console-managed App key never leaves the plane, so a runner
  // without a mounted key asks here instead of signing its own App JWT. A
  // runner credential alone is not authority to ask for an arbitrary
  // installation/repository: the claimed row is the scope, and it must still
  // be held by this runner under a live lease.
  app.post('/api/internal/git-deploy/installations/:installationId/token', async (c) => {
    const installation = parse(installationId, c.req.param('installationId'))
    const body = parse(installationTokenBody, await readJson(c, 8 * 1024))
    const tokenAuditDetails = {
      ...(body.jobId ? { jobId: body.jobId } : { statusId: body.statusId }),
      runnerId: body.runnerId,
      repositoryName: body.repositoryName,
    }
    /** Log the refusal with the requested and claimed scope before rejecting. */
    const refuse = (
      reason: 'JOB_NOT_FOUND' | 'SCOPE_MISMATCH' | 'RUNNER_MISMATCH' | 'JOB_NOT_RUNNING',
      message: string,
      code: string,
      job?: Record<string, unknown>
    ): never => {
      auditHint(c, {
        action: 'git_deploy.installation_token',
        resourceKind: 'git_installation',
        resourceId: installation,
        details: {
          ...tokenAuditDetails,
          reason,
          ...(job
            ? {
                jobInstallationId: s(job.installation_id),
                jobRepositoryName: s(job.repo_name),
                jobRunnerId: s(job.runner_id),
                jobStatus: s(job.status),
              }
            : {}),
        },
      })
      throw new OfControlError(403, message, code)
    }

    // Check the caller's claimed scope before reading installation status, so
    // a runner credential cannot probe installations it holds no claim for.
    // A deployment job clones; a commit-status delivery (often sent after the
    // job is terminal, and possibly by another runner) only posts a status.
    const forStatus = body.statusId !== undefined
    const scope = forStatus
      ? {
          label: 'Commit status delivery',
          sql: `select status_id, provider, installation_id, repo_name, runner_id, status,
                       (lease_expires_at is null or lease_expires_at <= clock_timestamp()) as lease_expired
                  from plane_git_commit_statuses where status_id=$1`,
          id: body.statusId,
          running: (status: string) => status === 'sending',
          codes: {
            notFound: 'OF_GIT_STATUS_NOT_FOUND',
            notClaimed: 'OF_GIT_STATUS_NOT_CLAIMED',
            runnerMismatch: 'OF_GIT_STATUS_RUNNER_MISMATCH',
            notRunning: 'OF_GIT_STATUS_NOT_SENDING',
          },
        }
      : {
          label: 'Git deployment job',
          sql: `select deployment_id, provider, installation_id, repo_name, runner_id, status,
                       (lease_expires_at is null or lease_expires_at <= clock_timestamp()) as lease_expired
                  from plane_git_deployments where deployment_id=$1`,
          id: body.jobId,
          running: (status: string) =>
            (EXECUTING_GIT_DEPLOYMENT_STATUSES as readonly string[]).includes(status),
          codes: {
            notFound: 'OF_GIT_DEPLOYMENT_NOT_FOUND',
            notClaimed: 'OF_GIT_DEPLOYMENT_NOT_CLAIMED',
            runnerMismatch: 'OF_GIT_DEPLOYMENT_RUNNER_MISMATCH',
            notRunning: 'OF_GIT_DEPLOYMENT_NOT_RUNNING',
          },
        }
    const [job] = await rows(deps, scope.sql, [scope.id])
    if (!job) {
      return refuse('JOB_NOT_FOUND', `${scope.label} not found`, scope.codes.notFound)
    }
    const jobInstallation = s(job.installation_id)
    const jobRepository = s(job.repo_name)
    if (
      s(job.provider ?? 'github') !== 'github' ||
      jobInstallation !== installation ||
      jobRepository.toLowerCase() !== body.repositoryName.toLowerCase()
    ) {
      refuse(
        'SCOPE_MISMATCH',
        `${scope.label} does not target this installation and repository`,
        'OF_GIT_INSTALLATION_TOKEN_SCOPE_MISMATCH',
        job
      )
    }
    const jobRunner = s(job.runner_id)
    if (!jobRunner) {
      refuse(
        'RUNNER_MISMATCH',
        `${scope.label} is not claimed by a runner`,
        scope.codes.notClaimed,
        job
      )
    }
    if (jobRunner !== body.runnerId) {
      refuse(
        'RUNNER_MISMATCH',
        `${scope.label} is claimed by a different runner`,
        scope.codes.runnerMismatch,
        job
      )
    }
    if (!scope.running(s(job.status)) || job.lease_expired === true) {
      refuse(
        'JOB_NOT_RUNNING',
        `${scope.label} is not in progress under an active lease`,
        scope.codes.notRunning,
        job
      )
    }

    const [installationRow] = await rows(
      deps,
      `select app_id, status from plane_github_installations where installation_id=$1`,
      [installation]
    )
    if (!installationRow) {
      throw new OfControlError(
        404,
        'GitHub installation not found',
        'OF_GITHUB_INSTALLATION_NOT_FOUND'
      )
    }
    if (installationRow.status !== 'ACTIVE') {
      throw new OfControlError(
        409,
        'GitHub installation is not active',
        'OF_GITHUB_INSTALLATION_INACTIVE'
      )
    }

    auditHint(c, {
      action: 'git_deploy.installation_token',
      resourceKind: 'git_installation',
      resourceId: installation,
      details: tokenAuditDetails,
    })
    const appId = s(installationRow.app_id)
    const privateKey = await resolveInstallationPrivateKey(
      deps.pool,
      { installationId: installation, appId },
      { secrets: deps.secrets }
    )
    const token = await mintInstallationToken(
      appId,
      privateKey,
      installation,
      {
        repositories: [body.repositoryName],
        permissions: { contents: 'read', statuses: 'write' },
      },
      deps.githubAppApi
    )
    c.header('Cache-Control', 'no-store')
    return c.json({ data: token })
  })

  app.post('/api/internal/git-deploy/jobs/claim', async (c) => {
    const body = parse(claimBody, await readJson(c, 16 * 1024))
    const job = await claimNextGitDeployment(deps.pool, body.runnerId, {
      leaseMs: deps.gitRunnerLeaseMs,
      buildCipher: c.req.header('x-openflare-build-environment') === '1' ? deps.secrets : undefined,
      // Runners advertise the forges they can clone from; an older runner
      // advertises nothing and keeps claiming GitHub jobs only.
      providers: parseAdvertisedProviders(c.req.header('x-openflare-git-providers')),
      connectionCipher: deps.secrets,
    })
    return c.json({ data: { job, stageLogs: true } })
  })

  app.post('/api/internal/git-deploy/jobs/:jobId/heartbeat', async (c) => {
    const jobId = parse(resourceId, c.req.param('jobId'))
    const body = parse(heartbeatBody, await readJson(c, 16 * 1024))
    const job = await heartbeatGitDeployment(
      deps.pool,
      jobId,
      { runnerId: body.runnerId },
      { leaseMs: deps.gitRunnerLeaseMs }
    )
    return c.json({ data: { job } })
  })

  app.post('/api/internal/git-deploy/jobs/:jobId/state', async (c) => {
    const jobId = parse(resourceId, c.req.param('jobId'))
    const body = parse(updateStateBody, await readJson(c, 32 * 1024))
    const metadataValue = assertJsonMetadata(body.metadata)
    const job = await transitionGitDeployment(
      deps.pool,
      jobId,
      body.state,
      {
        runnerId: body.runnerId,
        step: body.step,
        message: body.message ?? null,
        logRef: body.logRef ?? null,
        metadata: metadataValue,
      },
      { leaseMs: deps.gitRunnerLeaseMs }
    )
    return c.json({ data: { job } })
  })

  app.post('/api/internal/git-deploy/jobs/:jobId/complete', async (c) => {
    const jobId = parse(resourceId, c.req.param('jobId'))
    const body = parse(completeBody, await readJson(c, 32 * 1024))
    const metadataValue = assertJsonMetadata(body.metadata)
    const job = await completeGitDeployment(deps.pool, jobId, {
      runnerId: body.runnerId,
      versionId: body.versionId,
      artifactDigest: body.artifactDigest,
      planeRevision: body.planeRevision,
      step: body.step,
      message: body.message ?? null,
      logRef: body.logRef ?? null,
      metadata: metadataValue,
    })
    return c.json({ data: { job } })
  })

  app.post('/api/internal/git-deploy/jobs/:jobId/fail', async (c) => {
    const jobId = parse(resourceId, c.req.param('jobId'))
    const body = parse(failBody, await readJson(c, 32 * 1024))
    const metadataValue = assertJsonMetadata(body.metadata)
    const job = await failGitDeployment(deps.pool, jobId, {
      runnerId: body.runnerId,
      errorCode: body.errorCode,
      errorMessage: body.errorMessage ?? null,
      step: body.step,
      message: body.message ?? null,
      logRef: body.logRef ?? null,
      metadata: metadataValue,
    })
    return c.json({ data: { job } })
  })

  registerGitCommitStatuses(app, deps)
  registerGitBuildContexts(app, deps)
}
