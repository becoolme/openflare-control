import type { GitProviderId, GitWebhookEvent } from './gitProviders/types.js'
/**
 * Durable model and queue semantics for managed GitHub push deployments.
 *
 * The plane owns intent and ordering only. Execution (clone/build/upload) is
 * delegated to a trusted runner through the internal API; untrusted build
 * containers never see these rows or credentials.
 */
import type { Pool, PoolClient } from 'pg'
import {
  OfControlError,
  routeChangedFiles,
  type ChangedFilesRoute,
  type ChangedFilesServiceRoute,
} from 'openflare-control'

import {
  DEFAULT_GIT_DEPLOYMENT_LEASE_MS,
  GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS,
  GIT_DEPLOYMENT_PROGRESS_STATUSES,
  GIT_DEPLOYMENT_STATUSES,
  GIT_TARGET_TYPES,
  TERMINAL_GIT_DEPLOYMENT_STATUSES,
  assertJsonMetadata,
  canTransitionGitDeployment,
  isTerminalGitDeploymentStatus,
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  isValidSecretReference,
  gitTargetTypeValue,
  mapGitDeployment,
  mapGitDeploymentEvent,
  mapGitInstallation,
  mapGitRepositoryBinding,
  newGitResourceId,
  normalizeGitDeploymentLeaseMs,
  normalizeRootDirectory,
  newResourceId,
  nullableText,
  providerValue,
  text,
  type SqlRow,
  type GitDeploymentDto,
  type GitDeploymentEventDto,
  type GitTargetDto,
  type GitTargetType,
  type GitDeploymentProgressStatus,
  type GitDeploymentStatus,
  type GitInstallationDto,
  type GitRepositoryBindingDto,
  type JsonObject,
} from './gitDeploymentModel.js'

export {
  DEFAULT_GIT_DEPLOYMENT_LEASE_MS,
  GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS,
  GIT_DEPLOYMENT_PROGRESS_STATUSES,
  GIT_DEPLOYMENT_STATUSES,
  GIT_TARGET_TYPES,
  TERMINAL_GIT_DEPLOYMENT_STATUSES,
  assertJsonMetadata,
  canTransitionGitDeployment,
  isTerminalGitDeploymentStatus,
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  isValidSecretReference,
  gitTargetTypeValue,
  mapGitDeployment,
  mapGitDeploymentEvent,
  mapGitInstallation,
  mapGitRepositoryBinding,
  newGitResourceId,
  normalizeGitDeploymentLeaseMs,
  normalizeRootDirectory,
  type GitDeploymentDto,
  type GitDeploymentEventDto,
  type GitTargetDto,
  type GitTargetType,
  type GitDeploymentProgressStatus,
  type GitDeploymentStatus,
  type GitInstallationDto,
  type GitRepositoryBindingDto,
  type JsonObject,
}

import {
  appendGitDeploymentEvent,
  expireGitDeploymentLeases,
  inTransaction,
  insertDeploymentEvent,
  lockGitDeploymentForArtifactAccess,
  lockGitDeploymentQueue,
  markAppContainerBuildingForSourceJob,
  markAppContainerErrorIfIdle,
  upsertGitInstallation,
  type GitDeploymentArtifactAccessOptions,
  type GitDeploymentExecutionOptions,
  type GitDeploymentLeaseExpiryResult,
  type GitInstallationUpsertInput,
  type GitInstallationUpsertResult,
} from './gitDeploymentPersistence.js'

export {
  appendGitDeploymentEvent,
  expireGitDeploymentLeases,
  lockGitDeploymentForArtifactAccess,
  upsertGitInstallation,
  type GitDeploymentArtifactAccessOptions,
  type GitDeploymentExecutionOptions,
  type GitDeploymentLeaseExpiryResult,
  type GitInstallationUpsertInput,
  type GitInstallationUpsertResult,
}

export const GIT_WEBHOOK_OUTCOMES = [
  'ENQUEUED',
  'DEDUPLICATED',
  'SKIPPED',
  'IGNORED_EVENT',
  'IGNORED_REF',
  'IGNORED_DELETION',
  'IGNORED_REPOSITORY',
  'IGNORED_BRANCH',
  'PREVIEW_ENQUEUED',
  'PREVIEW_DEDUPLICATED',
  'PREVIEW_AWAITING_APPROVAL',
  'PREVIEW_BLOCKED',
  'PREVIEW_CLOSED',
  'PREVIEW_IGNORED',
] as const
export type GitWebhookOutcome = (typeof GIT_WEBHOOK_OUTCOMES)[number]

/** @deprecated Use the provider-neutral {@link GitWebhookEvent}. */
export type GitHubWebhookInput = GitWebhookEvent

export interface GitWebhookProcessResult {
  duplicate: boolean
  outcome: GitWebhookOutcome
  bindingId: string | null
  deploymentId: string | null
  deploymentIds: string[]
  supersededDeploymentIds: string[]
  /** Previews moved to TEARDOWN_PENDING; the caller tears them down after commit. */
  previewTeardownIds?: string[]
}

/**
 * Pull/merge request handling hook. Absent means previews are not configured
 * on this plane and every pull request event is recorded as IGNORED_EVENT.
 */
export interface GitWebhookPreviewHandler {
  handlePullRequest(
    client: PoolClient,
    event: GitWebhookEvent & { provider: GitProviderId; connectionId: string | null }
  ): Promise<{
    outcome: GitWebhookOutcome
    bindingId: string | null
    deploymentIds: string[]
    supersededDeploymentIds: string[]
    teardownIds: string[]
  } | null>
}

export interface GitWebhookProcessOptions {
  previews?: GitWebhookPreviewHandler
}

/** @deprecated Use {@link GitWebhookProcessResult}. */
export type GitHubWebhookProcessResult = GitWebhookProcessResult

const zeroCommit = (sha: string | null): boolean => sha !== null && /^0{40}$/.test(sha)

/**
 * Claim a delivery receipt and enqueue at most one replacement job per matching worker. Receipt,
 * supersede markers, job, and queue event commit atomically: a crash cannot
 * both acknowledge GitHub and lose the deployment intent.
 */
export async function processGitWebhook(
  pool: Pool,
  event: GitWebhookEvent,
  options: GitWebhookProcessOptions = {}
): Promise<GitWebhookProcessResult> {
  const provider = event.provider ?? 'github'
  // A delivery is scoped by exactly one of a GitHub App installation or a
  // forge connection; the other scope is forced to null so a forged payload
  // field can never widen the binding match.
  const input = {
    ...event,
    provider,
    installationId: provider === 'github' ? (event.installationId ?? null) : null,
    connectionId: provider === 'github' ? null : (event.connectionId ?? null),
  }
  const metadata = assertJsonMetadata(input.metadata)
  if (
    input.eventType === 'push' &&
    (!(provider === 'github' ? input.installationId : input.connectionId) ||
      !input.repositoryOwner ||
      !input.repositoryName ||
      !input.ref ||
      !input.commitSha)
  ) {
    throw new OfControlError(400, `Invalid ${provider} push webhook payload`)
  }

  return inTransaction(pool, async (client) => {
    const inserted = await client.query(
      `insert into plane_git_webhook_deliveries
         (delivery_id, event_type, installation_id, repo_owner, repo_name, ref, branch, commit_sha, outcome, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'RECEIVED',$9,$10)
       on conflict (delivery_id) do nothing
       returning delivery_id`,
      [
        input.deliveryId,
        input.eventType,
        input.installationId ?? null,
        input.repositoryOwner ?? null,
        input.repositoryName ?? null,
        input.ref ?? null,
        input.branch ?? null,
        input.commitSha ?? null,
        input.provider,
        input.connectionId,
      ]
    )
    if ((inserted.rowCount ?? 0) === 0) {
      const existing = await client.query(
        `select outcome, binding_id, deployment_id, deployment_ids
           from plane_git_webhook_deliveries where delivery_id=$1`,
        [input.deliveryId]
      )
      const row = existing.rows[0] as SqlRow | undefined
      return {
        duplicate: true,
        outcome: text(row?.outcome) as GitWebhookOutcome,
        bindingId: nullableText(row?.binding_id),
        deploymentId: nullableText(row?.deployment_id),
        deploymentIds: Array.isArray(row?.deployment_ids)
          ? row.deployment_ids.map(String)
          : row?.deployment_id
            ? [String(row.deployment_id)]
            : [],
        supersededDeploymentIds: [],
      }
    }

    const finish = async (
      outcome: GitWebhookOutcome,
      bindingId: string | null = null,
      deploymentId: string | null = null,
      supersededDeploymentIds: string[] = [],
      deploymentIds: string[] = []
    ): Promise<GitWebhookProcessResult> => {
      await client.query(
        `update plane_git_webhook_deliveries
            set outcome=$2, binding_id=$3, deployment_id=$4, deployment_ids=$5, processed_at=now()
          where delivery_id=$1`,
        [input.deliveryId, outcome, bindingId, deploymentId, deploymentIds]
      )
      return {
        duplicate: false,
        outcome,
        bindingId,
        deploymentId,
        deploymentIds,
        supersededDeploymentIds,
      }
    }

    if (input.eventType !== 'push') {
      if (input.pullRequest && options.previews) {
        const handled = await options.previews.handlePullRequest(client, input)
        if (handled) {
          const result = await finish(
            handled.outcome,
            handled.bindingId,
            handled.deploymentIds[0] ?? null,
            handled.supersededDeploymentIds,
            handled.deploymentIds
          )
          return { ...result, previewTeardownIds: handled.teardownIds }
        }
      }
      return finish('IGNORED_EVENT')
    }
    if (!input.branch) {
      return finish('IGNORED_REF')
    }
    if (zeroCommit(input.commitSha)) {
      return finish('IGNORED_DELETION')
    }

    // Push payload validation earlier in this transaction guarantees the
    // repository coordinates are present for push events.
    const repositoryOwner = input.repositoryOwner as string
    const repositoryName = input.repositoryName as string
    const bindings = await client.query(
      `select b.*
         from plane_git_repositories b
         left join plane_github_installations i on i.installation_id=b.installation_id
         left join plane_git_connections gc on gc.connection_id=b.connection_id
        where b.installation_id is not distinct from $1
          and b.connection_id is not distinct from $5
          and lower(b.repo_owner)=lower($2)
          and lower(b.repo_name)=lower($3)
          and b.provider=$4
          and b.status='ACTIVE'
          and coalesce(i.status, gc.status)='ACTIVE'
        order by coalesce(b.container_id, b.worker_id) asc`,
      [input.installationId, repositoryOwner, repositoryName, input.provider, input.connectionId]
    )
    if (bindings.rows.length === 0) {
      return finish('IGNORED_REPOSITORY')
    }
    const candidates = (bindings.rows as SqlRow[]).filter(
      (row) => text(row.branch) === input.branch
    )
    if (!candidates.length) return finish('IGNORED_BRANCH')

    const jobs: PushJob[] = []
    let ignored: 'IGNORED_REPOSITORY' | 'IGNORED_BRANCH' = 'IGNORED_REPOSITORY'
    const route = routeChangedFiles(
      candidates.map((row) => ({
        id: text(row.binding_id),
        rootDirectory: text(row.root_directory),
        watchPaths: Array.isArray(row.watch_paths) ? row.watch_paths.map(String) : [],
      })),
      input.changedFiles ? input.changedFiles.files : null,
      { forceAll: input.redeployAll === true }
    )
    // The query orders all worker locks consistently across competing pushes.
    for (const row of candidates) {
      const result = await enqueueBoundPush(client, row, input, metadata, route)
      if (typeof result === 'string') ignored = result
      else jobs.push(result)
    }
    const first = jobs[0]
    if (!first) return finish(ignored)
    const outcome: GitWebhookOutcome = jobs.some((j) => j.outcome === 'ENQUEUED')
      ? 'ENQUEUED'
      : jobs.some((j) => j.outcome === 'SKIPPED')
        ? 'SKIPPED'
        : 'DEDUPLICATED'
    return finish(
      outcome,
      first.bindingId,
      first.deploymentId,
      jobs.flatMap((j) => j.supersededIds),
      jobs.map((j) => j.deploymentId)
    )
  })
}

/** @deprecated GitHub-era name for {@link processGitWebhook}. */
export const processGitHubWebhook = processGitWebhook

export interface GitWorkerImport {
  installationId: string
  repositoryOwner: string
  repositoryName: string
  branch: string
  commitSha: string
  rootDirectory: string
  installCommand?: string
  buildCommand?: string
}

/** Called only inside the transaction inserting a brand new Worker and its hostname. */
export async function queueWorkerImport(
  client: PoolClient,
  worker: { id: string; cell: string; team: string; name: string },
  source: GitWorkerImport,
  creationKey: string,
  importDigest: string,
  sealedEnvironment: string | null
): Promise<string> {
  const installation = await client.query(
    'select status from plane_github_installations where installation_id=$1 for share',
    [source.installationId]
  )
  if (!installation.rows.length) throw new OfControlError(404, 'GitHub installation not found')
  if (installation.rows[0].status !== 'ACTIVE')
    throw new OfControlError(409, 'GitHub installation is not active')
  const binding = await client.query(
    `insert into plane_git_repositories
       (binding_id,installation_id,team_id,cell_id,target_type,worker_id,worker_name,repo_owner,repo_name,branch,root_directory,install_command,build_command,status,build_environment)
     values ($1,$2,$3,$4,'worker',$5,$6,$7,$8,$9,$10,$11,$12,'ACTIVE',$13)
     on conflict do nothing returning binding_id,worker_id`,
    [
      newResourceId('gb'),
      source.installationId,
      worker.team,
      worker.cell,
      worker.id,
      worker.name,
      source.repositoryOwner,
      source.repositoryName,
      source.branch,
      normalizeRootDirectory(source.rootDirectory),
      source.installCommand ?? null,
      source.buildCommand ?? null,
      sealedEnvironment,
    ]
  )
  if (!binding.rows.length)
    throw new OfControlError(
      409,
      'Repository branch is already bound at this root directory',
      'OF_GIT_BINDING_CONFLICT'
    )
  const job = await enqueueBoundPush(
    client,
    binding.rows[0],
    {
      ...source,
      provider: 'github',
      deliveryId: 'worker-import:' + creationKey,
      eventType: 'worker-import',
      ref: 'refs/heads/' + source.branch,
    },
    { trigger: 'WORKER_IMPORT', importDigest }
  )
  if (typeof job === 'string') throw new OfControlError(409, 'Git binding changed during import')
  return job.deploymentId
}

export interface PushJob {
  outcome: 'ENQUEUED' | 'DEDUPLICATED' | 'SKIPPED'
  bindingId: string
  deploymentId: string
  supersededIds: string[]
}

/** Audit metadata copied onto the deployment row for changed-file routing. */
function routingMetadata(
  binding: SqlRow,
  route: ChangedFilesRoute,
  service: ChangedFilesServiceRoute
): JsonObject {
  return {
    decision: route.decision,
    reason: route.reason,
    rule: service.rule,
    rootDirectory: text(binding.root_directory),
    watchPaths: Array.isArray(binding.watch_paths) ? binding.watch_paths.map(String) : [],
    ...(service.matchedFile ? { matchedFile: service.matchedFile } : {}),
    ...(route.matchedRootInput ? { matchedRootInput: route.matchedRootInput } : {}),
  }
}

/**
 * Record a skipped service in deploy history without queueing runner work. The
 * row is terminal from the start and carries the routing decision so an
 * operator can audit why a push did not rebuild this service.
 */
async function recordSkippedDeployment(
  client: PoolClient,
  binding: SqlRow,
  input: GitWebhookEvent,
  metadata: JsonObject,
  route: ChangedFilesRoute,
  service: ChangedFilesServiceRoute
): Promise<PushJob> {
  const bindingId = text(binding.binding_id)
  const targetType = gitTargetTypeValue(binding.target_type)
  const targetId = targetType === 'app' ? text(binding.container_id) : text(binding.worker_id)
  const targetName = targetType === 'app' ? text(binding.container_name) : text(binding.worker_name)
  const targetIdColumn = targetType === 'app' ? 'container_id' : 'worker_id'
  const existing = await client.query(
    `select deployment_id
       from plane_git_deployments
      where target_type=$1 and ${targetIdColumn}=$2 and commit_sha=$3
      order by created_at asc, deployment_id asc
      limit 1`,
    [targetType, targetId, text(input.commitSha)]
  )
  const existingId = (existing.rows[0] as SqlRow | undefined)?.deployment_id
  if (existingId !== undefined) {
    return {
      outcome: 'DEDUPLICATED',
      bindingId,
      deploymentId: text(existingId),
      supersededIds: [],
    }
  }

  const deploymentId = newResourceId('gd')
  const skippedMetadata = assertJsonMetadata({
    ...metadata,
    routing: routingMetadata(binding, route, service),
  })
  await client.query(
    `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id,
          team_id, cell_id, target_type, worker_id, worker_name, container_id, container_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          commit_message, commit_author_login, root_directory, install_command, build_command,
          strategy_preference, dockerfile_path, build_target, build_args, build_overrides,
          status, metadata, build_environment, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,'SKIPPED',$29::jsonb,$30,$31,$32)
       returning deployment_id`,
    [
      deploymentId,
      binding.binding_id,
      input.deliveryId,
      binding.installation_id,
      binding.team_id,
      binding.cell_id,
      targetType,
      targetType === 'worker' ? targetId : null,
      targetType === 'worker' ? targetName : null,
      targetType === 'app' ? targetId : null,
      targetType === 'app' ? targetName : null,
      binding.repo_owner,
      binding.repo_name,
      text(binding.branch),
      text(input.ref),
      text(input.commitSha),
      input.beforeCommitSha ?? null,
      input.actorLogin ?? null,
      input.commitMessage ?? null,
      input.commitAuthorLogin ?? null,
      binding.root_directory,
      binding.install_command,
      binding.build_command,
      binding.strategy_preference ?? null,
      binding.dockerfile_path ?? null,
      binding.build_target ?? null,
      binding.build_args ?? null,
      binding.build_overrides ?? null,
      JSON.stringify(skippedMetadata),
      null,
      providerValue(binding.provider),
      binding.connection_id ?? null,
    ]
  )
  await insertDeploymentEvent(client, deploymentId, {
    state: 'SKIPPED',
    step: 'route',
    message: 'skipped: no relevant changes',
    metadata: { routing: routingMetadata(binding, route, service) },
  })
  if (targetType === 'app') await markAppContainerErrorIfIdle(client, targetId)
  return { outcome: 'SKIPPED', bindingId, deploymentId, supersededIds: [] }
}

/** Route one binding from its own locked root and watch paths. */
function routeOneService(
  binding: SqlRow,
  input: GitWebhookEvent
): ChangedFilesServiceRoute | undefined {
  const route = routeChangedFiles(
    [
      {
        id: text(binding.binding_id),
        rootDirectory: text(binding.root_directory),
        watchPaths: Array.isArray(binding.watch_paths) ? binding.watch_paths.map(String) : [],
      },
    ],
    input.changedFiles ? input.changedFiles.files : null,
    { forceAll: input.redeployAll === true }
  )
  return route.deploy[0] ?? route.skip[0]
}

async function enqueueBoundPush(
  client: PoolClient,
  candidate: SqlRow,
  input: GitWebhookEvent,
  metadata: JsonObject,
  route?: ChangedFilesRoute
): Promise<PushJob | 'IGNORED_REPOSITORY' | 'IGNORED_BRANCH'> {
  // Serialize queue mutation per target before touching job rows. The
  // advisory predicate lock also protects lease recovery, which must reason
  // about the absence of queued replacements. The binding row lock remains
  // as the narrower installation/binding ordering primitive.
  const targetType = gitTargetTypeValue(candidate.target_type)
  const targetId = targetType === 'app' ? text(candidate.container_id) : text(candidate.worker_id)
  await lockGitDeploymentQueue(client, { type: targetType, id: targetId })
  // Re-read and revalidate under the row lock: the unlocked snapshot above
  // may be stale if the operator disabled the binding, moved it to another
  // repository/branch, or suspended the installation concurrently.
  const locked = await client.query(
    `select b.*
         from plane_git_repositories b
         left join plane_github_installations i on i.installation_id=b.installation_id
         left join plane_git_connections gc on gc.connection_id=b.connection_id
        where b.binding_id=$1
          and b.status='ACTIVE'
          and coalesce(i.status, gc.status)='ACTIVE'
        for update of b`,
    [candidate.binding_id]
  )
  const lockedBinding = locked.rows[0] as SqlRow | undefined
  if (
    !lockedBinding ||
    gitTargetTypeValue(lockedBinding.target_type) !== targetType ||
    providerValue(lockedBinding.provider) !== (input.provider ?? 'github') ||
    nullableText(lockedBinding.installation_id) !== (input.installationId ?? null) ||
    nullableText(lockedBinding.connection_id) !== (input.connectionId ?? null) ||
    text(lockedBinding.repo_owner).toLowerCase() !== input.repositoryOwner?.toLowerCase() ||
    text(lockedBinding.repo_name).toLowerCase() !== input.repositoryName?.toLowerCase()
  ) {
    // Disabled, rebound to another installation/repository, or suspended
    // upstream: the push no longer matches the live binding state.
    return 'IGNORED_REPOSITORY'
  }
  if (text(lockedBinding.branch) !== input.branch) {
    return 'IGNORED_BRANCH'
  }
  const targetName =
    targetType === 'app' ? text(lockedBinding.container_name) : text(lockedBinding.worker_name)
  const baseIntent = {
    binding: lockedBinding,
    targetType,
    targetId,
    targetName,
    branch: text(lockedBinding.branch),
    deliveryId: input.deliveryId,
    ref: text(input.ref),
    commitSha: text(input.commitSha),
    beforeCommitSha: input.beforeCommitSha ?? null,
    actorLogin: input.actorLogin ?? null,
    commitMessage: input.commitMessage ?? null,
    commitAuthorLogin: input.commitAuthorLogin ?? null,
    buildEnvironment: nullableText(lockedBinding.build_environment),
    queueLocked: true,
  }
  if (route) {
    const service = routeOneService(lockedBinding, input)
    if (!service) return 'IGNORED_REPOSITORY'
    if (!service.deploy) {
      return recordSkippedDeployment(client, lockedBinding, input, metadata, route, service)
    }
    return enqueueGitTargetDeployment(client, {
      ...baseIntent,
      metadata: { ...metadata, routing: routingMetadata(lockedBinding, route, service) },
    })
  }
  return enqueueGitTargetDeployment(client, {
    ...baseIntent,
    metadata,
  })
}

/** One queued source/deployment job for an exact target and commit. */
export interface TargetDeploymentIntent {
  /** Repository binding row supplying source scope and immutable build settings. */
  binding: SqlRow
  targetType: GitTargetType
  targetId: string
  targetName: string
  branch: string
  deliveryId: string
  ref: string
  commitSha: string
  beforeCommitSha?: string | null
  actorLogin?: string | null
  commitMessage?: string | null
  commitAuthorLogin?: string | null
  metadata: JsonObject
  /** Sealed worker build environment, or null for none/apps. */
  buildEnvironment: string | null
  /** True when the caller already holds the target queue advisory lock. */
  queueLocked?: boolean
  supersedeMessage?: string
}

/** Existing worker callers keep the narrower worker-shaped input. */
export interface WorkerDeploymentIntent extends Omit<
  TargetDeploymentIntent,
  'targetType' | 'targetId' | 'targetName'
> {
  workerId: string
  workerName: string
}

/**
 * Queue a job for one target inside the caller's transaction: dedupe against a
 * QUEUED job for the same commit, insert the immutable snapshot and its queue
 * event, then supersede every other QUEUED job for that target. App targets
 * additionally signal already-running older checkouts; the runner observes the
 * request and the handoff fence rejects it if it still reaches the plane.
 */
export async function enqueueGitTargetDeployment(
  client: PoolClient,
  intent: TargetDeploymentIntent
): Promise<PushJob> {
  const binding = intent.binding
  if (!intent.queueLocked) {
    await lockGitDeploymentQueue(client, { type: intent.targetType, id: intent.targetId })
  }
  const metadata = assertJsonMetadata(intent.metadata)
  const targetIdColumn = intent.targetType === 'app' ? 'container_id' : 'worker_id'
  const existingQueued = await client.query(
    `select deployment_id, binding_id
         from plane_git_deployments
        where target_type=$1 and ${targetIdColumn}=$2 and commit_sha=$3 and status='QUEUED'
        order by created_at asc limit 1
        for update`,
    [intent.targetType, intent.targetId, intent.commitSha]
  )
  const queued = existingQueued.rows[0] as SqlRow | undefined
  if (queued) {
    if (intent.targetType === 'app') {
      await markAppContainerBuildingForSourceJob(client, intent.targetId)
    }
    return {
      outcome: 'DEDUPLICATED',
      bindingId: text(binding.binding_id),
      deploymentId: text(queued.deployment_id),
      supersededIds: [],
    }
  }

  const deploymentId = newResourceId('gd')
  const insertedDeployment = await client.query(
    `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id,
          team_id, cell_id, target_type, worker_id, worker_name, container_id, container_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          commit_message, commit_author_login, root_directory, install_command, build_command,
          strategy_preference, dockerfile_path, build_target, build_args, build_overrides,
          status, metadata, build_environment, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,'QUEUED',$29::jsonb,$30,$31,$32)
       returning *`,
    [
      deploymentId,
      binding.binding_id,
      intent.deliveryId,
      binding.installation_id,
      binding.team_id,
      binding.cell_id,
      intent.targetType,
      intent.targetType === 'worker' ? intent.targetId : null,
      intent.targetType === 'worker' ? intent.targetName : null,
      intent.targetType === 'app' ? intent.targetId : null,
      intent.targetType === 'app' ? intent.targetName : null,
      binding.repo_owner,
      binding.repo_name,
      intent.branch,
      intent.ref,
      intent.commitSha,
      intent.beforeCommitSha ?? null,
      intent.actorLogin ?? null,
      intent.commitMessage ?? null,
      intent.commitAuthorLogin ?? null,
      binding.root_directory,
      binding.install_command,
      binding.build_command,
      binding.strategy_preference ?? null,
      binding.dockerfile_path ?? null,
      binding.build_target ?? null,
      binding.build_args ?? null,
      binding.build_overrides ?? null,
      JSON.stringify(metadata),
      intent.buildEnvironment,
      providerValue(binding.provider),
      binding.connection_id ?? null,
    ]
  )
  const deployment = insertedDeployment.rows[0] as SqlRow
  await insertDeploymentEvent(client, deploymentId, {
    state: 'QUEUED',
    step: 'queue',
    message: intent.targetType === 'app' ? 'source checkout queued' : 'deployment queued',
    metadata: { deliveryId: intent.deliveryId },
  })

  // Only QUEUED worker jobs are superseded. A worker job that already entered
  // CLONING or a later executing state is allowed to finish; the newly queued
  // replacement becomes claimable once that execution reaches a terminal
  // state. App checkouts are inert until handoff, so an executing older app
  // checkout receives explicit supersede intent instead.
  const superseded = await client.query(
    `update plane_git_deployments
          set status='SUPERSEDED',
              superseded_by_deployment_id=$3,
              error_code=coalesce(error_code,'SUPERSEDED'),
              finished_at=coalesce(finished_at,now()),
              updated_at=now()
        where target_type=$1 and ${targetIdColumn}=$2 and status='QUEUED' and deployment_id<>$3
        returning deployment_id`,
    [intent.targetType, intent.targetId, deploymentId]
  )
  const supersededIds = (superseded.rows as SqlRow[]).map((row) => text(row.deployment_id))
  for (const supersededId of supersededIds) {
    await insertDeploymentEvent(client, supersededId, {
      state: 'SUPERSEDED',
      step: 'queue',
      message: intent.supersedeMessage ?? 'superseded by a newer push',
      metadata: { supersededByDeploymentId: deploymentId },
    })
  }

  if (intent.targetType === 'app') {
    const signaled = await client.query(
      `update plane_git_deployments
            set supersede_requested_at=coalesce(supersede_requested_at,now()),
                superseded_by_deployment_id=$2,
                updated_at=now()
          where target_type='app' and container_id=$1
            and deployment_id<>$2
            and status in ('CLONING','BUILDING','PACKING','UPLOADING')
            and supersede_requested_at is null
          returning deployment_id, status`,
      [intent.targetId, deploymentId]
    )
    for (const row of signaled.rows as SqlRow[]) {
      await insertDeploymentEvent(client, text(row.deployment_id), {
        state: text(row.status) as GitDeploymentStatus,
        step: 'queue',
        message: intent.supersedeMessage ?? 'supersede requested by a newer push',
        metadata: { supersededByDeploymentId: deploymentId, supersedeRequested: true },
      })
    }
  }

  if (intent.targetType === 'app') {
    await markAppContainerBuildingForSourceJob(client, intent.targetId)
  }

  return {
    outcome: 'ENQUEUED',
    bindingId: text(deployment.binding_id),
    deploymentId,
    supersededIds,
  }
}

/** Compatibility wrapper for existing Worker artifact deployments. */
export async function enqueueWorkerDeployment(
  client: PoolClient,
  intent: WorkerDeploymentIntent
): Promise<PushJob> {
  const { workerId, workerName, ...rest } = intent
  return enqueueGitTargetDeployment(client, {
    ...rest,
    targetType: 'worker',
    targetId: workerId,
    targetName: workerName,
  })
}
