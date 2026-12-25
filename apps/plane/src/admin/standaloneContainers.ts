import { configureCloudflareDns } from './cloudflareDns.js'
/**
 * Standalone containers management API (containers-unified-design §5.3).
 *
 * A standalone container lives in one project environment. Every change to
 * what the cell runs — image, ports, env vars, secrets, instance, restart —
 * becomes a new immutable deployment row and is published in the same cell
 * transaction as the mutation (`mutateCellAndPublish`). The publication
 * target is the container id, so a container the cell would exclude fails
 * the request instead of silently not running.
 */
import type { Context, Hono } from 'hono'
import {
  validateOverrides,
  type AppBuildDetection,
  type AppBuildOverrides,
  type AppBuildStrategyPreference,
} from 'openflare-app-build'
import { imageBuildsFeatureEnabled } from '../featureGates.js'
import {
  appBuildOverridesSchema,
  appBuildStrategyPreferenceSchema,
  containerBuildArgs,
  containerDockerfilePath,
} from '../appBuildSchemas.js'
export { containerBuildArgs, containerDockerfilePath }
import { insertAuditEvent, recordAudit, type AuditActor } from '../audit.js'
import { assertReleaseCooldownClear } from '../hostnames.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import {
  OfControlError,
  OF_MAX_CONTAINER_ENV,
  cidrIsAnyAddress,
  parseCidr,
  publicTcpCapabilityOf,
  type OfCellCapabilities,
  type OfPublicTcpCapability,
} from 'openflare-control'
import { listLogs, logQuery, numericLogQuery } from './logs.js'
import {
  type AdminDeps,
  type Row,
  claimHostname,
  defaultHostnameFor,
  iso,
  isUniqueViolation,
  normalizeHostname,
  parse,
  readJson,
  readJsonOrEmpty,
  requireTeam,
  rows,
  s,
  validateCustomHostname,
  validationIssueDetail,
  withAdvisoryLocks,
  workerId,
} from './context.js'
import {
  hostnameSquattableByOthers,
  issueHostnameChallenge,
  hostnamePreemptionChallenges,
  preemptHostnameClaim,
} from '../hostnames.js'
import { mutateCellAndPublish } from '../publish.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import {
  POSTGRES_SERVER_CERT_SECRET,
  POSTGRES_SERVER_KEY_SECRET,
  POSTGRES_TLS_CA_FILENAME,
  issuePostgresServerCertificate,
  postgresCertificateNames,
  hasPostgresTlsSecretFiles,
  postgresCommandUsesTlsSecretFiles,
} from '../postgresTls.js'
import { ensurePostgresTlsCa, storePostgresServerCertificate } from '../postgresTlsStore.js'
import { domainConnectOffer } from '../domainConnect.js'
import { pruneDeploymentHistory } from '../containerDeploymentHistory.js'
import {
  insertContainerDeployment,
  newDeploymentId,
  secretValues,
} from '../containerDeploymentInsert.js'
import { containerLock } from '../containerLocks.js'
import { mapTlsWireFields, runManualTlsCheck } from '../tlsVerification.js'
import { scheduleContainerTlsAudit } from '../containerTlsAudit.js'
import { takePreDeployBackups, type PreDeployBackupResult } from '../preDeployBackups.js'
import type { Series } from '../metrics/types.js'
import {
  emitImageBuildTerminals,
  type ImageBuildTerminalMetricInput,
} from '../metrics/imageBuilds.js'
import { attemptView, cancelImageBuildWithClient } from '../imageBuilds.js'
import { imageBuildStrategyVersionForPreference } from '../imageBuilds.js'
import { insertBuildEvent, lockImageBuildRow } from '../imageBuilds.js'
import {
  CONTAINER_VOLUME_RETENTION_MS,
  CUSTOM_DOMAIN_RATE_LIMIT_CODE,
  CustomDomainBindRateLimiter,
  type ContainerSpec,
  type CreateContainerInput,
  assertContainerSpec,
  assertCustomDomainCapacity,
  containerImageRef,
  containerSecretValueInput,
  containerVarValueInput,
  createContainerInput,
  createWarnings,
  domainEntry,
  envName,
  envValue,
  httpPortNames,
  patchContainerInput,
  type PatchContainerInput,
  publicSpec,
  specFromCreate,
  specFromPatch,
  tcpPortNames,
} from '../containerSpec.js'
import {
  CONTAINER_UPLOAD_BUILD_GRACE_MS,
  CONTAINER_UPLOAD_ID_SHAPE,
} from '../containerUploadStore.js'
import {
  assertBuildEnqueueQuota,
  estimateBuildMinutes,
  lockTeamBuildQuota,
} from '../imageBuildQuotas.js'
import { DEFAULT_IMAGE_BUILD_CACHE_POLICY, type ImageBuildCachePolicy } from '../imageBuilds.js'
import {
  assertDeployHookEnv,
  createDeployHookToken,
  deployHookCachePolicy,
  deployHookEcho,
  deployHookTriggerLimiter,
  listDeployHookTokens,
  loadDeployHookBySecret,
  parseDeployHookParams,
  revokeDeployHookToken,
  type DeployHookParams,
} from './deployHook.js'
import { redeployAppGitDeployment } from '../gitDeployments.js'
import { createImageDigestResolver, type ResolveImageDigest } from '../imageResolver.js'
import {
  composeProjectSlug,
  composeServiceCreateInput,
  diffComposeService,
  foldCompose,
  orderServices,
  publicComposeService,
} from '../composeImport.js'
import { composeRevision, composeRevisionMatches } from '../composeRevision.js'
import {
  assertTemplateImage,
  containerTemplate,
  createFromTemplateInput,
  expandTemplate,
  migrateTemplateSpec,
  mysqlFamilyCredentialMigration,
  templateCatalogEntry,
  templateConnection,
  templatePasswordEnv,
  templateRetirement,
  visibleContainerTemplates,
  type ExpandedTemplate,
} from '../containerTemplates.js'
import {
  catalogSource,
  catalogTemplateById,
  catalogTemplateDetail,
  catalogTemplateSummary,
  createFromCatalogTemplateInput,
  expandCatalogStack,
  expandCatalogTemplate,
  isCatalogStack,
  regenerateCatalogTokenValue,
  listCatalogTemplates,
  type CatalogSharedValueRef,
  type CatalogToken,
  type CreateFromCatalogTemplateInput,
  type ExpandedCatalogTemplate,
} from '../appCatalog.js'
import {
  CONTAINER_EXEC_DEFAULT_TIMEOUT_MS,
  CONTAINER_EXEC_MAX_ACTIVE_PER_CELL,
  CONTAINER_EXEC_MAX_ACTIVE_PER_CONTAINER,
  CONTAINER_EXEC_MAX_ACTIVE_PER_TEAM_PER_CELL,
  CONTAINER_EXEC_OP_KIND,
  CONTAINER_EXEC_OP_SLACK_MS,
  containerExecInput,
  expireContainerExecs,
  validateContainerExecCommand,
} from '../containerExec.js'
import { assertSpecCredentialScope, loadRegistryCredential } from './registryCredentials.js'
import { admittedByScopes, routeShape, scopeRequirement } from './apiKeys.js'
import { containerRuntimeOf, type ContainerRuntimeView } from '../containerStatus.js'
import {
  DEFAULT_ROLLBACK_RETENTION,
  planContainerRollback,
  rollbackContainerInput,
  rollbackRetentionInput,
  sameEnvDiff,
  type ContainerRollbackEnvDiff,
} from '../containerRollbackPlanner.js'
import { assertCellVersionAllowsPlacement } from '../cellVersionGate.js'
import { collectedBuildImageRef, isBuildImageCollected } from '../imageBuildGc.js'
import {
  currentEnvSnapshot,
  decryptEnvSnapshot,
  diffEnvironment,
  specWithFrozenEnv,
  type FrozenContainerEnvSnapshot,
} from '../containerRollbackState.js'
import { secretContexts } from '../secretContexts.js'
import {
  DEFAULT_ENVIRONMENT,
  assertEnvironmentNameFree,
  ensureEnvironment,
  extraResourceCounters,
  graphContributors,
  projectAudit,
  projectLockKey,
} from './projects.js'
import { serviceConsumersOf } from './containerServiceConsumers.js'
import { readBuildEnvironment, secretBuildVariableNames } from '../gitBuildEnvironment.js'
import {
  mapGitDeployment,
  mapGitRepositoryBinding,
  normalizeRootDirectory,
} from '../gitDeploymentModel.js'
import { enqueueGitTargetDeployment } from '../gitWebhookIntake.js'
import {
  assertGitHubInstallationOwned,
  assertRepositoryInInstallationAccount,
  containerGitHubSourceInput,
  insertAppGitBinding,
  loadActiveGitHubInstallation,
  newAppGitBindingId,
  repositoryOf,
} from './appGitBinding.js'
import { verifyGitHubBindingRepository } from './githubBindingCheck.js'

type Db = AdminDeps | PoolClient

const DAY_MS = 86_400_000
const MAX_METRICS_SPAN_MS = 365 * DAY_MS

export const metricsQuery = z.object({
  instance: z.string().min(1).max(128).optional(),
  from: z.number().int().nonnegative().safe().optional(),
  to: z.number().int().nonnegative().safe().optional(),
  step: z.number().int().min(1000).safe().optional(),
})

/** HTTP query values arrive as strings; convert the numeric members before
 * the zod schema so bounds (and `null` rejection) stay authoritative. The
 * conversion is wire-equivalent to coercion for every string input. */
export function numericMetricsQuery(
  raw: Record<string, string | undefined>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  for (const key of ['from', 'to', 'step'] as const) {
    if (raw[key] !== undefined) out[key] = Number(raw[key])
  }
  return out
}

const CONTAINER_METRICS = [
  'memory_bytes',
  'memory_max_bytes',
  'net_rx_bytes',
  'net_tx_bytes',
  'blk_read_bytes',
  'blk_write_bytes',
] as const

/**
 * Internal placeholder image for the first deployment of a container created
 * from an upload. The deployment stays `BUILDING`/`FAILED`/`SUPERSEDED` and is
 * never rendered; activation replaces this spec's image with the verified
 * build digest. It only exists so ports, env, volumes and domains can be
 * validated and stored before the first digest exists.
 */
export const CONTAINER_PENDING_BUILD_IMAGE = 'openflare-build-pending@sha256:' + '0'.repeat(64)

const newContainerId = () => 'ctr_' + randomBytes(10).toString('hex')
const newBuildId = () => 'bld_' + randomBytes(12).toString('hex')
const newVolumeId = () => 'vol_' + randomBytes(10).toString('hex')
const newStackId = () => 'cst_' + randomBytes(12).toString('hex')
const newStackValueId = () => 'csv_' + randomBytes(12).toString('hex')

const notFound = () => new OfControlError(404, 'Container not found', 'OF_CONTAINER_NOT_FOUND')

/** Public TCP exposures (containers-public-tcp-design §4.3, §6.1). */
export const MAX_PUBLIC_PORTS_PER_CONTAINER = 4
export const MAX_PUBLIC_PORTS_PER_TEAM_PER_CELL = 16
/** A released host port is not handed to anyone for this long, so stale
 * clients never reach another tenant's database. */
export const PUBLIC_PORT_COOLDOWN_MS = DAY_MS

const allowCidrsInput = z
  .array(z.string().min(1).max(64))
  .min(1)
  .max(32)
  .transform((list, ctx) => {
    const out = [...new Set(list.map((v) => v.trim()))]
    for (const cidr of out)
      if (!parseCidr(cidr))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `invalid CIDR '${cidr}'; use CIDR notation (address/prefix). ` +
            'The address must be the first address in the range, for example 203.0.113.0/24; ' +
            'for one IPv4 address use /32, for example 203.0.113.5/32',
        })
    return out
  })

export const exposePublicPortInput = z
  .object({
    portName: z.string().min(1).max(64),
    allowCidrs: allowCidrsInput,
    showUnverifiedConnection: z.boolean().optional(),
    /** Required when the allow-list admits every address (0.0.0.0/0, ::/0). */
    confirmOpenToInternet: z.boolean().optional(),
  })
  .strict()

const composeText = z
  .string()
  .min(1)
  .max(512 * 1024)
  .refine((value) => !value.includes('\u0000'), 'NUL in compose file')

const composeProject = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)

export const composeImportInput = z
  .object({
    compose: composeText,
    project: composeProject.optional(),
    environment: composeProject.optional(),
  })
  .strict()
export type ComposeImportInput = z.infer<typeof composeImportInput>

export const composeDeployInput = z
  .object({
    compose: composeText,
    project: composeProject.optional(),
    environment: composeProject.optional(),
    /** Revision shown by the review screen; deployment refuses on mismatch. */
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    confirm: z.literal(true),
  })
  .strict()
export type ComposeDeployInput = z.infer<typeof composeDeployInput>

/** Rotate one generated value shared by members of a deployed catalog stack.
 * `value` is optional because catalog token metadata normally lets the plane
 * generate a replacement of the same shape; an explicit value is the escape
 * hatch for derived values. Plaintext is never audited; a caller-supplied
 * value is never echoed back. */
export const rotateContainerStackSharedValueInput = z
  .object({
    value: envValue.optional(),
    confirm: z.literal(true),
  })
  .strict()
export type RotateContainerStackSharedValueInput = z.infer<
  typeof rotateContainerStackSharedValueInput
>

/** Stable natural id of one compose deploy retry family. The revision already
 * commits to the exact compose text and project/environment target; cell and
 * team scope keep the same file on another placement independent. */
export function composeDeployIntentId(cell: string, team: string, revision: string): string {
  return 'cmpd_' + createHash('sha256').update(`${cell}\0${team}\0${revision}`).digest('hex')
}

/** Durable identity of the compose project itself, independent of one file
 * revision or deploy retry. A corrected redeploy therefore stays in the same
 * stack group instead of fragmenting it by immutable revision. */
function composeStackId(cell: string, team: string, project: string, environment: string): string {
  return (
    'cstk_' +
    createHash('sha256').update(`${cell}\0${team}\0${project}\0${environment}`).digest('hex')
  )
}

const composeDeployLockKey = (cell: string, team: string, revision: string): string =>
  `compose-deploy:${cell}:${team}:${revision}`

/** Abandoned interrupted deploys get this long for a same-revision retry to
 * adopt their partial progress before the reconciler rolls those containers
 * back. The delay is intentionally internal policy, not deployment wiring. */
export const COMPOSE_DEPLOY_RECOVERY_GRACE_MS = 15 * 60_000

function composeRecoveryContext(deps: Pick<AdminDeps, 'pool'>): Context {
  const values = new Map<string, unknown>([
    ['auditPool', deps.pool],
    ['auditActor', { kind: 'system', id: 'compose-deploy-recovery' }],
  ])
  return {
    get: (key: string) => values.get(key),
    set: (key: string, value: unknown) => {
      values.set(key, value)
    },
    req: {
      header: () => undefined,
      param: () => undefined,
    },
    env: {},
  } as unknown as Context
}

export const containerUploadBuildSourceInput = z
  .object({
    upload: z.string().min(1).max(128),
    dockerfile: containerDockerfilePath.default('Dockerfile'),
    target: z
      .string()
      .regex(/^[A-Za-z0-9_.-]{1,128}$/)
      .optional(),
    buildArgs: containerBuildArgs.default({}),
    // Requested build strategy (image build pipeline §10). Omitted means
    // `auto`: the runner resolves `dockerfile` vs `generated` and reports the
    // resolution, detection and rendered Dockerfile back on the state endpoint.
    strategy: appBuildStrategyPreferenceSchema.default('auto'),
    // Framework/command overrides for generated builds, validated with the
    // openflare-app-build `validateOverrides` rules at enqueue time.
    overrides: appBuildOverridesSchema.optional(),
  })
  .strict()
export type ContainerUploadBuildSourceInput = z.infer<typeof containerUploadBuildSourceInput>

const uploadDeploymentInput = z.object({ source: containerUploadBuildSourceInput }).strict()

export const containerDeploymentInput = z.union([
  patchContainerInput.extend({ image: containerImageRef }),
  uploadDeploymentInput,
])
export type ContainerDeploymentInput = z.infer<typeof containerDeploymentInput>

/** Create one container from an uploaded build context instead of an image
 * (image build pipeline §9.3). `image` and the image credential are image-only
 * fields; the source branch rejects them through the strict schema. */
export const createContainerFromUploadInput = createContainerInput
  .omit({ image: true, imageCredentialRef: true })
  .extend({ source: containerUploadBuildSourceInput })
  .strict()
export type CreateContainerFromUploadInput = z.infer<typeof createContainerFromUploadInput>

/** Create one container from a GitHub repository instead of an image or an
 * upload (app git sources §9.3). The `github` object carries the same source
 * settings as connecting an existing app, plus an optional exact branch-head
 * `commitSha`; `image` and the image credential are rejected by the strict
 * schema, exactly as on the upload branch. */
export const containerGitHubBuildSourceInput = z
  .object({ github: containerGitHubSourceInput })
  .strict()
export type ContainerGitHubBuildSourceInput = z.infer<typeof containerGitHubBuildSourceInput>

export const createContainerFromGitHubInput = createContainerInput
  .omit({ image: true, imageCredentialRef: true })
  .extend({ source: containerGitHubBuildSourceInput })
  .strict()
export type CreateContainerFromGitHubInput = z.infer<typeof createContainerFromGitHubInput>

export const containerCreateInput = z.union([
  createContainerInput,
  createContainerFromUploadInput,
  createContainerFromGitHubInput,
])
export type ContainerCreateInput = z.infer<typeof containerCreateInput>

export const updatePublicPortInput = z
  .object({
    allowCidrs: allowCidrsInput,
    showUnverifiedConnection: z.boolean().optional(),
    confirmOpenToInternet: z.boolean().optional(),
  })
  .strict()

/** Public-port CIDR issues carry user-written examples; keep them instead of
 * reducing the failure to the generic field-path error. */
function parsePublicPortInput<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  if (issue?.code === z.ZodIssueCode.custom && issue.message.trim())
    throw new OfControlError(400, `Invalid request: ${issue.message.trim()}`)
  throw new OfControlError(400, `Invalid request: ${validationIssueDetail(issue)}`)
}

/**
 * Batch form of the single-key var/secret writes: every entry is applied in
 * one redeploy (one new deployment and publication) instead of one per key.
 * The entry cap matches the container env budget. Duplicate names are
 * rejected up front so the batch has one unambiguous value per key.
 */
function rejectDuplicateBatchKeys(entries: readonly { key: string }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>()
  entries.forEach((entry, index) => {
    if (seen.has(entry.key)) {
      ctx.addIssue({
        code: 'custom',
        path: [index, 'key'],
        message: `duplicate key ${entry.key}`,
      })
    }
    seen.add(entry.key)
  })
}

export const containerEnvBatchInput = z
  .object({
    entries: z
      .array(z.object({ key: envName, value: envValue }).strict())
      .min(1)
      .max(OF_MAX_CONTAINER_ENV)
      .superRefine((entries, ctx) => rejectDuplicateBatchKeys(entries, ctx)),
  })
  .strict()

export const containerSecretBatchInput = z
  .object({
    entries: z
      .array(z.object({ key: envName, value: envValue, asFile: z.boolean().optional() }).strict())
      .min(1)
      .max(OF_MAX_CONTAINER_ENV)
      .superRefine((entries, ctx) => rejectDuplicateBatchKeys(entries, ctx)),
  })
  .strict()

function assertInternetConfirmed(allowCidrs: readonly string[], confirmed: boolean | undefined) {
  if (allowCidrs.some(cidrIsAnyAddress) && confirmed !== true)
    throw new OfControlError(
      400,
      'allowCidrs opens the port to everyone on the internet; ' +
        'acknowledge this by sending confirmOpenToInternet: true in the request body',
      'OF_CONFIRMATION_REQUIRED'
    )
}

export function actorOf(c: Context): string {
  const auditActor = c.get('auditActor') as { kind?: string; id?: string } | undefined
  if (auditActor?.kind === 'deploy_hook' && auditActor.id) return `deploy_hook:${auditActor.id}`
  const member = c.get('member') as { login?: string } | undefined
  if (member?.login) return member.login
  const apiKey = c.get('apiKey') as { id?: string } | undefined
  if (apiKey?.id) return `apikey:${apiKey.id}`
  return 'admin'
}

export async function writeAudit(
  db: Db,
  c: Context,
  event: {
    teamId: string
    action: string
    targetKind: string
    targetId: string
    detail?: Record<string, unknown>
    actor?: AuditActor
  }
): Promise<void> {
  // Same transaction as the mutation when `db` is a client.
  await recordAudit(
    c,
    {
      action: event.action,
      teamId: event.teamId,
      resourceKind: event.targetKind,
      resourceId: event.targetId,
      details: event.detail,
      ...(event.actor ? { actor: event.actor } : {}),
    },
    'pool' in db ? db.pool : db
  )
}

/** Refuse before writing anything when the cell never ACKed the feature. The
 * publication path re-checks (store.standaloneState), but tests and planes
 * without signing never publish, so the API enforces it directly. */
async function assertCapability(db: Db, cell: string, opts: { placement?: boolean } = {}) {
  const [row] = await rows(db, 'select status, capabilities from plane_cells where cluster_id=$1', [
    cell,
  ])
  if (opts.placement && row?.status === 'LOST') {
    throw new OfControlError(
      409,
      'Cell is lost: new container placement is refused until it is activated again',
      'OF_CELL_LOST'
    )
  }
  if ((row?.capabilities as OfCellCapabilities | null)?.standaloneContainers !== true)
    throw cellCapabilityMissingError(cell, ['standaloneContainers'], row?.capabilities)
}

/** Stopping renders the signed `stopped` field, which an older cell
 * rejects wholesale (`deny_unknown_fields`); refuse before mutating so
 * the container never enters a state the cell cannot render. */
async function assertStoppedStateCapability(db: Db, cell: string): Promise<void> {
  const [row] = await rows(db, 'select capabilities from plane_cells where cluster_id=$1', [cell])
  if ((row?.capabilities as OfCellCapabilities | null)?.containerStoppedState !== true)
    throw cellCapabilityMissingError(cell, ['containerStoppedState'], row?.capabilities)
}

/** A non-terminal cross-cell migration owns the container's placement,
 * stopped state, frozen deployment and endpoint inventory, so operator
 * mutations are refused while one is active. */
async function assertNoActiveContainerMigration(db: Db, containerId: string): Promise<void> {
  const [row] = await rows(
    db,
    `select migration_id from plane_container_migrations
      where container_id=$1 and state not in ('done','rolled-back') limit 1`,
    [containerId]
  )
  if (row)
    throw new OfControlError(
      409,
      'Container has an active cross-cell migration; mutations are frozen until it finishes',
      'OF_CONTAINER_MIGRATION_ACTIVE_EXISTS'
    )
}

async function cellCapabilities(db: Db, cell: string): Promise<OfCellCapabilities | null> {
  const [row] = await rows(db, 'select capabilities from plane_cells where cluster_id=$1', [cell])
  return (row?.capabilities as OfCellCapabilities | null) ?? null
}

/** `tcp` ports render only onto cells that understand the protocol. */
async function assertTcpPortsSupported(db: Db, cell: string, spec: ContainerSpec): Promise<void> {
  if (!spec.ports.some((p) => p.protocol === 'tcp')) return
  const caps = await cellCapabilities(db, cell)
  if (caps?.containerTcpPorts !== true)
    throw cellCapabilityMissingError(cell, ['containerTcpPorts'], caps)
}

export async function loadContainer(
  db: Db,
  team: string,
  cell: string,
  name: string,
  lock = false
): Promise<Row> {
  const [row] = await rows(
    db,
    `select c.*, d.spec, e.name as environment_name, p.name as project_name, e.environment_id
       from plane_containers c
       left join plane_container_deployments d on d.deployment_id=c.active_deployment_id
       join plane_project_environments e on e.environment_id=c.environment_id
       join plane_projects p on p.project_id=e.project_id
      where c.team_id=$1 and c.cluster_id=$2 and c.name=$3 and c.deleted_at is null
      ${lock ? 'for update of c' : ''}`,
    [team, cell, name]
  )
  if (!row) throw notFound()
  return row
}

async function secretKeys(db: Db, containerId: string): Promise<Row[]> {
  return rows(
    db,
    'select key, as_file from plane_container_secrets where container_id=$1 order by key',
    [containerId]
  )
}

async function hostnamesOf(db: Db, containerIds: string[]): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>()
  if (containerIds.length === 0) return out
  const list = await rows(
    db,
    `select container_id, hostname, container_port, status, kind,
            verification_token, verification_expires_at,
            tls_status, tls_error, tls_error_kind, tls_checked_at, cert_expires_at,
            tls_action_required, tls_next_retry_at
       from plane_hostnames where container_id = any($1::text[]) order by hostname`,
    [containerIds]
  )
  for (const r of list) {
    const id = s(r.container_id)
    out.set(id, [...(out.get(id) ?? []), r])
  }
  const challengeDb = 'pool' in db ? db.pool : db
  for (const challenge of await hostnamePreemptionChallenges(challengeDb, {
    containerId: containerIds,
  })) {
    const id = s(challenge.containerId)
    const existing = out.get(id) ?? []
    if (!existing.some((host) => s(host.hostname) === challenge.hostname)) {
      existing.push({
        container_id: challenge.containerId,
        hostname: challenge.hostname,
        container_port: challenge.containerPort,
        status: 'PENDING',
        kind: 'CUSTOM',
        verification_token: challenge.token,
        verification_expires_at: challenge.expiresAt,
        preemption: challenge.competing ? true : undefined,
      })
      existing.sort((a, b) => {
        const left = s(a.hostname)
        const right = s(b.hostname)
        return left < right ? -1 : left > right ? 1 : 0
      })
      out.set(id, existing)
    }
  }
  return out
}

/**
 * Serialize custom-domain allocation for one team. The per-container lock
 * alone cannot enforce the per-team budget: two containers of the same team
 * could both observe headroom and both insert. Every path that allocates a
 * CUSTOM container hostname takes this transaction-scoped lock — always
 * after the container lock, never before it — then counts, then claims.
 */
async function lockTeamCustomDomainQuota(client: PoolClient, team: string): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtext($1))', [
    `plane-container-custom-domains:${team}`,
  ])
}

async function customDomainCounts(
  db: Db,
  team: string,
  containerId: string
): Promise<{ perContainer: number; perTeam: number }> {
  const [row] = await rows(
    db,
    `select (select count(*)::int from plane_hostnames
              where container_id=$1 and kind='CUSTOM') as per_container,
            (select count(*)::int from plane_hostnames h
               join plane_containers c on c.container_id=h.container_id
              where c.team_id=$2 and h.kind='CUSTOM' and c.deleted_at is null) as per_team`,
    [containerId, team]
  )
  return {
    perContainer: Number(row?.per_container ?? 0),
    perTeam: Number(row?.per_team ?? 0),
  }
}

/**
 * Gate for the incremental bind route, called under the container lock
 * before `claimHostname`. Re-claiming a hostname this container already
 * owns allocates no row, so it stays allowed at the cap and keeps the
 * existing idempotent semantics (port move, taken-by-another-owner 409).
 * Any genuinely new hostname must fit both budgets.
 */
async function assertCanBindCustomDomain(
  client: PoolClient,
  team: string,
  containerId: string,
  hostname: string
): Promise<void> {
  await lockTeamCustomDomainQuota(client, team)
  const [existing] = await rows(
    client,
    'select 1 from plane_hostnames where container_id=$1 and hostname=$2',
    [containerId, hostname]
  )
  if (existing) return
  assertCustomDomainCapacity(await customDomainCounts(client, team, containerId), 1)
}

/**
 * Gate for the create paths, which allocate a batch of custom domains for a
 * container that has none yet. The create schema already caps the batch at
 * the per-container budget; this enforces the per-team budget against the
 * stored rows (counting distinct hostnames, since a repeated entry claims
 * one row) under the same team lock as the incremental route.
 */
async function assertCanCreateCustomDomains(
  client: PoolClient,
  team: string,
  containerId: string,
  hostnames: readonly string[]
): Promise<void> {
  if (hostnames.length === 0) return
  await lockTeamCustomDomainQuota(client, team)
  assertCustomDomainCapacity(
    await customDomainCounts(client, team, containerId),
    new Set(hostnames).size
  )
}

async function publicPortsOf(db: Db, containerIds: string[]): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>()
  if (containerIds.length === 0) return out
  const list = await rows(
    db,
    `select container_id, port_name, host_port, allow_cidrs, show_unverified_connection, created_by, created_at, updated_at
       from plane_container_public_ports
      where container_id = any($1::text[]) and released_at is null
      order by port_name`,
    [containerIds]
  )
  for (const r of list) {
    const id = s(r.container_id)
    out.set(id, [...(out.get(id) ?? []), r])
  }
  return out
}

/** `ACTIVE` while the cell serves the pool and the port is inside it;
 * `SUSPENDED` (kept, not rendered) otherwise. */
function mapPublicPort(
  r: Row,
  pool: OfPublicTcpCapability | null,
  runtime: ContainerRuntimeView | null
) {
  const hostPort = Number(r.host_port)
  const portName = s(r.port_name)
  const active = !!pool && hostPort >= pool.portRange[0] && hostPort <= pool.portRange[1]
  const observed = runtime?.publicTcp.find(
    (p) => p.portName === portName && p.hostPort === hostPort
  )
  return {
    portName,
    hostPort,
    address: pool?.address ?? null,
    showUnverifiedConnection: r.show_unverified_connection === true,
    allowCidrs: (r.allow_cidrs as string[]) ?? [],
    openToInternet: ((r.allow_cidrs as string[]) ?? []).some(cidrIsAnyAddress),
    status: active ? ('ACTIVE' as const) : ('SUSPENDED' as const),
    /** Ingress listener state the cell last reported (`listening`,
     * `bind_failed:<errno>`, …); null until reported. */
    listener: observed ? { state: observed.state, error: observed.error } : null,
    createdBy: r.created_by == null ? null : s(r.created_by),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  }
}

const mapHostname = (r: Row, tlsIntervalMs?: number) => ({
  hostname: s(r.hostname),
  portName: s(r.container_port),
  status: s(r.status),
  kind: s(r.kind),
  ...(r.preemption === true ? { preemption: true } : {}),
  ...(r.verification_token && r.status === 'PENDING'
    ? {
        verification: {
          name: `_openflare.${s(r.hostname)}`,
          value: s(r.verification_token),
          expiresAt: iso(r.verification_expires_at),
        },
      }
    : {}),
  ...mapTlsWireFields(
    {
      tls_status: r.tls_status,
      tls_error: r.tls_error,
      tls_error_kind: r.tls_error_kind,
      tls_checked_at: r.tls_checked_at,
      cert_expires_at: r.cert_expires_at,
      tls_action_required: r.tls_action_required,
      tls_next_retry_at: r.tls_next_retry_at,
    },
    tlsIntervalMs
  ),
})

interface CreateStackMembershipInput {
  readonly id: string
  readonly sourceKind: 'catalog' | 'compose'
  readonly source: string
  readonly serviceKey: string
  readonly primary: boolean
  readonly dependsOn: readonly string[]
  readonly sharedValues: readonly {
    readonly valueId: string
    readonly token: string
    readonly helper: string
    readonly sensitive: boolean
    readonly definition: CatalogToken
    readonly refs: readonly Pick<CatalogSharedValueRef, 'kind' | 'key' | 'template'>[]
  }[]
}

interface ContainerStackView {
  readonly id: string
  readonly sourceKind: 'catalog' | 'compose'
  readonly source: string
  readonly serviceKey: string
  readonly primary: boolean
  readonly dependsOn: readonly string[]
  readonly sharedValues: readonly {
    readonly valueId: string
    readonly helper: string
    readonly sensitive: boolean
    readonly references: readonly { readonly kind: 'env' | 'secret'; readonly key: string }[]
  }[]
}

/** Insert the stack row, service membership and shared-value provenance for
 * one newly created container. The caller's create transaction owns atomicity;
 * `ON CONFLICT` makes same-intent compose recovery idempotent without copying
 * or rewriting any sealed template. */
async function insertStackMembership(
  client: PoolClient,
  deps: Pick<AdminDeps, 'secrets'>,
  input: CreateStackMembershipInput & {
    readonly containerId: string
    readonly team: string
    readonly environmentId: string
  }
): Promise<void> {
  await client.query(
    `insert into plane_container_stacks (stack_id, team_id, environment_id, source_kind, source)
     values ($1,$2,$3,$4,$5)
     on conflict (stack_id) do nothing`,
    [input.id, input.team, input.environmentId, input.sourceKind, input.source]
  )
  await client.query(
    `insert into plane_container_stack_members
       (container_id, stack_id, service_key, primary_service, depends_on)
     values ($1,$2,$3,$4,$5::jsonb)
     on conflict (container_id) do nothing`,
    [input.containerId, input.id, input.serviceKey, input.primary, JSON.stringify(input.dependsOn)]
  )
  for (const value of input.sharedValues) {
    if (value.refs.length === 0) continue
    await client.query(
      `insert into plane_container_stack_values (value_id, stack_id, token, helper, sensitive, definition)
       values ($1,$2,$3,$4,$5,$6::jsonb)
       on conflict (value_id) do nothing`,
      [
        value.valueId,
        input.id,
        value.token,
        value.helper,
        value.sensitive,
        JSON.stringify(value.definition),
      ]
    )
    for (const ref of value.refs)
      await client.query(
        `insert into plane_container_stack_value_refs
           (value_id, container_id, kind, key, template_sealed)
         values ($1,$2,$3,$4,$5)
         on conflict do nothing`,
        [
          value.valueId,
          input.containerId,
          ref.kind,
          ref.key,
          deps.secrets.encrypt(
            ref.template,
            secretContexts.containerStackValueTemplate(
              value.valueId,
              input.containerId,
              ref.kind,
              ref.key
            )
          ),
        ]
      )
  }
}

/** Remove grouping provenance when a live container is deleted. Containers
 * are tombstoned rather than hard-deleted, so the membership and sealed
 * templates would otherwise linger forever and a same-named replacement
 * service would collide with the stack's service-key uniqueness. */
async function deleteStackMembership(client: PoolClient, containerId: string): Promise<void> {
  await client.query('delete from plane_container_stack_value_refs where container_id=$1', [
    containerId,
  ])
  await client.query('delete from plane_container_stack_members where container_id=$1', [
    containerId,
  ])
  await client.query(
    `delete from plane_container_stack_values value
      where not exists (
        select 1 from plane_container_stack_value_refs ref where ref.value_id=value.value_id
      )`
  )
  await client.query(
    `delete from plane_container_stacks stack
      where not exists (
        select 1 from plane_container_stack_members member where member.stack_id=stack.stack_id
      )`
  )
}

/** A manual write or delete of a provenance-tracked entry makes that entry
 * user-owned: future shared-value rotations must not overwrite the override.
 * Rotation itself updates rows directly and deliberately does not call this. */
async function removeStackValueRefs(
  client: PoolClient,
  containerId: string,
  kind: 'env' | 'secret',
  keys: readonly string[]
): Promise<void> {
  if (keys.length === 0) return
  await client.query(
    'delete from plane_container_stack_value_refs where container_id=$1 and kind=$2 and key=any($3::text[])',
    [containerId, kind, [...keys]]
  )
  await client.query(
    `delete from plane_container_stack_values value
      where not exists (
        select 1 from plane_container_stack_value_refs ref where ref.value_id=value.value_id
      )`
  )
}

async function containerStackMembershipsOf(
  db: Db,
  containerIds: string[]
): Promise<Map<string, ContainerStackView>> {
  const out = new Map<string, ContainerStackView>()
  if (containerIds.length === 0) return out
  const members = await rows(
    db,
    `select member.container_id, member.service_key, member.primary_service, member.depends_on,
            stack.stack_id, stack.source_kind, stack.source
       from plane_container_stack_members member
       join plane_container_stacks stack on stack.stack_id=member.stack_id
      where member.container_id = any($1::text[])`,
    [containerIds]
  )
  if (members.length === 0) return out
  const refs = await rows(
    db,
    `select ref.container_id, ref.kind, ref.key,
            value.value_id, value.helper, value.sensitive
       from plane_container_stack_value_refs ref
       join plane_container_stack_values value on value.value_id=ref.value_id
      where ref.container_id = any($1::text[])
      order by value.value_id, ref.kind, ref.key`,
    [containerIds]
  )
  const valuesByContainer = new Map<
    string,
    Map<string, ContainerStackView['sharedValues'][number]>
  >()
  for (const ref of refs) {
    const containerId = s(ref.container_id)
    const valueId = s(ref.value_id)
    let byValue = valuesByContainer.get(containerId)
    if (!byValue) valuesByContainer.set(containerId, (byValue = new Map()))
    let value = byValue.get(valueId)
    if (!value) {
      value = {
        valueId,
        helper: s(ref.helper),
        sensitive: ref.sensitive === true,
        references: [],
      }
      byValue.set(valueId, value)
    }
    ;(value.references as { kind: 'env' | 'secret'; key: string }[]).push({
      kind: s(ref.kind) as 'env' | 'secret',
      key: s(ref.key),
    })
  }
  for (const member of members) {
    const containerId = s(member.container_id)
    out.set(containerId, {
      id: s(member.stack_id),
      sourceKind: s(member.source_kind) as 'catalog' | 'compose',
      source: s(member.source),
      serviceKey: s(member.service_key),
      primary: member.primary_service === true,
      dependsOn: Array.isArray(member.depends_on) ? member.depends_on.map((x) => s(x)) : [],
      sharedValues: [...(valuesByContainer.get(containerId)?.values() ?? [])],
    })
  }
  return out
}

function mapContainer(
  r: Row,
  hostnames: Row[],
  secrets: Row[],
  runtime: ContainerRuntimeView | null,
  publicPorts: Row[] = [],
  pool: OfPublicTcpCapability | null = null,
  tlsIntervalMs?: number,
  stack: ContainerStackView | null = null
) {
  const mappedPorts = publicPorts.map((p) => mapPublicPort(p, pool, runtime))
  const spec = r.spec ? (r.spec as ContainerSpec) : null
  const secretNames = secrets.map((x) => s(x.key))
  const migration =
    r.template_id == null ? null : templateRetirement(s(r.template_id), s(r.template_major))
  return {
    containerId: s(r.container_id),
    name: s(r.name),
    teamId: s(r.team_id),
    cellId: s(r.cluster_id),
    projectName: s(r.project_name),
    environmentName: s(r.environment_name),
    environmentId: s(r.environment_id),
    status: s(r.status),
    activeDeploymentId: r.active_deployment_id == null ? null : s(r.active_deployment_id),
    rollbackRetention:
      r.rollback_retention == null ? DEFAULT_ROLLBACK_RETENTION : Number(r.rollback_retention),
    spec: spec ? publicSpec(spec) : null,
    /** Set when created from a template; `connection` masks the password. */
    template:
      r.template_id == null
        ? null
        : {
            id: s(r.template_id),
            major: s(r.template_major),
            unverifiedConnectionPort: unverifiedConnectionPort(s(r.template_id), secretNames, spec),
            passwordEnv:
              (spec && templatePasswordEnv(s(r.template_id), spec, secretNames)) ||
              containerTemplate(s(r.template_id))?.passwordSecret ||
              null,
            ...(migration ? { migration } : {}),
            connection: spec
              ? templateConnectionOf(
                  s(r.template_id),
                  s(r.name),
                  spec,
                  mappedPorts,
                  undefined,
                  secretNames
                )
              : null,
          },
    hostnames: hostnames.map((host) => mapHostname(host, tlsIntervalMs)),
    publicPorts: mappedPorts,
    secrets: secrets.map((x) => s(x.key)),
    /** Durable multi-service grouping metadata; null for pre-existing or
     * single containers that were not created as part of a stack. */
    stack,
    /** Runner-reported state; null until the cell first reports it. */
    runtime,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  }
}

function unverifiedConnectionPort(
  id: string,
  secretNames: readonly string[] = [],
  spec?: Pick<ContainerSpec, 'command'> | null
) {
  const template = containerTemplate(id)
  if (
    id === 'postgres' &&
    hasPostgresTlsSecretFiles(secretNames) &&
    postgresCommandUsesTlsSecretFiles(spec?.command)
  )
    return null
  return template?.outputs.url.unverifiedPublic ? template.port.name : null
}

function assertHintSupported(
  row: Row,
  portName: string,
  enabled: boolean | undefined,
  secretNames: readonly string[]
) {
  if (
    enabled &&
    (row.template_id == null ||
      unverifiedConnectionPort(
        s(row.template_id),
        secretNames,
        row.spec as ContainerSpec | null
      ) !== portName)
  )
    throw new OfControlError(
      400,
      'This port does not support unverified connection hints',
      'OF_UNSUPPORTED_CONNECTION_HINT'
    )
}

/**
 * The two PostgreSQL server-TLS secret files are platform state: rotation
 * reissues them against the platform CA, so a user write would either be
 * silently overwritten or break the verified chain. Legacy self-signed
 * containers never consume the files, so equally named user secrets there
 * stay ordinary secrets.
 */
function assertSecretNotPlatformManaged(spec: ContainerSpec, row: Row, key: string) {
  if (
    (key === POSTGRES_SERVER_CERT_SECRET || key === POSTGRES_SERVER_KEY_SECRET) &&
    s(row.template_id) === 'postgres' &&
    postgresCommandUsesTlsSecretFiles(spec.command)
  )
    throw new OfControlError(
      400,
      `Secret '${key}' is managed by the platform PostgreSQL server-TLS rotation and cannot be changed`,
      'OF_CONTAINER_SECRET_PLATFORM_MANAGED'
    )
}

function templateConnectionOf(
  templateId: string,
  name: string,
  spec: ContainerSpec,
  ports: ReturnType<typeof mapPublicPort>[],
  password?: string,
  secretNames: readonly string[] = []
) {
  const portName = containerTemplate(templateId)?.port.name
  const exposed = ports.find(
    (p) => p.portName === portName && p.status === 'ACTIVE' && p.address !== null
  )
  return templateConnection(
    templateId,
    name,
    spec,
    exposed ? { address: exposed.address!, hostPort: exposed.hostPort } : null,
    password,
    exposed?.showUnverifiedConnection,
    secretNames
  )
}

/** Public summary of one `plane_image_builds` row: strategy (requested and
 * resolved), framework/template evidence and the validated overrides. The
 * effective Dockerfile itself is served by the download route, never inline. */
export function mapContainerBuild(r: Row) {
  const detection = (r.detection as AppBuildDetection | null) ?? null
  return {
    buildId: s(r.build_id),
    status: s(r.status),
    strategy: s(r.strategy),
    strategyVersion: s(r.strategy_version),
    strategyPreference: r.strategy_preference == null ? s(r.strategy) : s(r.strategy_preference),
    framework: r.framework == null ? null : s(r.framework),
    templateId: r.template_id == null ? null : s(r.template_id),
    detection,
    evidence: detection?.evidence ?? [],
    baseImages: Array.isArray(r.base_images) ? r.base_images : [],
    overrides: (r.build_overrides as AppBuildOverrides | null) ?? {},
    dockerfilePath: s(r.dockerfile_path),
    target: r.target == null ? null : s(r.target),
    buildArgs: (r.build_args as Record<string, string> | null) ?? {},
    sourceKind: s(r.source_kind),
    sourceRef: s(r.source_ref),
    sourceCommit: r.source_commit == null ? null : s(r.source_commit),
    sourceBytes: Number(r.source_bytes),
  }
}

/** Source-checkout provenance for one git-built deployment. The immutable
 *  source job carries the commit message and author; a configuration-only
 *  deployment inherits the commit but has no job of its own. */
function mapDeploymentGit(r: Row) {
  const owner = s(r.repo_owner)
  const name = s(r.repo_name)
  return {
    provider: s(r.provider ?? 'github'),
    repository: `${owner}/${name}`,
    branch: s(r.branch),
    commitSha: s(r.commit_sha),
    commitMessage: r.commit_message == null ? null : s(r.commit_message),
    authorLogin: r.commit_author_login == null ? null : s(r.commit_author_login),
    actorLogin: r.actor_login == null ? null : s(r.actor_login),
    sourceJobId: s(r.deployment_id),
    rootDirectory: s(r.root_directory),
    dockerfilePath: r.dockerfile_path == null ? null : s(r.dockerfile_path),
  }
}

const mapDeployment = (r: Row, activeId: string | null, build?: Row | null, git?: Row | null) => ({
  deploymentId: s(r.deployment_id),
  cause: s(r.cause),
  createdBy: r.created_by == null ? null : s(r.created_by),
  createdAt: iso(r.created_at),
  active: s(r.deployment_id) === activeId,
  status: s(r.status ?? 'ACTIVE'),
  source: s(r.source ?? 'image'),
  sourceRef: r.source_ref == null ? null : s(r.source_ref),
  buildId: r.build_id == null ? null : s(r.build_id),
  error:
    r.error_code == null && r.error_message == null
      ? null
      : {
          code: r.error_code == null ? null : s(r.error_code),
          message: r.error_message == null ? null : s(r.error_message),
        },
  freezeState: s(r.freeze_state) === 'frozen' ? 'frozen' : 'legacy',
  imageDigest: r.image_digest == null ? null : s(r.image_digest),
  envKeys: Array.isArray(r.env_keys) ? r.env_keys.map((key) => s(key)) : [],
  sourceCommit: r.source_commit == null ? null : s(r.source_commit),
  // A non-ACTIVE deployment can reserve a pending spec for the first build
  // (create-from-upload). That spec carries an internal placeholder image and
  // is never a deployable view until activation replaces it with a digest.
  spec:
    s(r.status ?? 'ACTIVE') === 'ACTIVE' && r.spec != null
      ? publicSpec(r.spec as ContainerSpec)
      : null,
  tlsAudit: (r.tls_audit as Record<string, unknown> | null) ?? null,
  preDeployBackups: Array.isArray(r.pre_deploy_backups) ? r.pre_deploy_backups : [],
  build: build ? mapContainerBuild(build) : null,
  git: git ? mapDeploymentGit(git) : null,
})

const newExecId = () => 'cex_' + randomBytes(10).toString('hex')

/** Exec operation without its output: the list response never carries
 * `result`, which can be about 768 KiB of base64 per row. */
function mapContainerExecSummary(r: Row) {
  return {
    execId: s(r.id),
    opId: s(r.op_id),
    containerId: s(r.container_id),
    containerName: s(r.container_name),
    command: r.command,
    replica: r.replica == null ? null : Number(r.replica),
    timeoutMs: Number(r.timeout_ms),
    status: s(r.status),
    error: r.error == null ? null : s(r.error),
    createdBy: r.created_by == null ? null : s(r.created_by),
    createdAt: iso(r.created_at),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
  }
}

function mapContainerExec(r: Row) {
  return { ...mapContainerExecSummary(r), result: r.result ?? null }
}

async function loadContainerExec(db: Db, containerId: string, execId: string): Promise<Row> {
  const [row] = await rows(
    db,
    `select * from plane_container_execs
      where container_id=$1 and id=$2 and created_by is distinct from 'system:container-migration-driver'`,
    [containerId, execId]
  )
  if (!row) throw new OfControlError(404, 'Exec operation not found', 'OF_CONTAINER_EXEC_NOT_FOUND')
  return row
}

export async function viewOf(
  db: Db,
  team: string,
  cell: string,
  name: string,
  tlsIntervalMs?: number
) {
  const row = await loadContainer(db, team, cell, name)
  const id = s(row.container_id)
  // Sequential: `db` may be a single PoolClient.
  const hosts = await hostnamesOf(db, [id])
  const secrets = await secretKeys(db, id)
  const runtime = await containerRuntimeOf(db, [id])
  const ports = await publicPortsOf(db, [id])
  const stackMemberships = await containerStackMembershipsOf(db, [id])
  const pool = publicTcpCapabilityOf(await cellCapabilities(db, cell))
  return mapContainer(
    row,
    hosts.get(id) ?? [],
    secrets,
    runtime.get(id) ?? null,
    ports.get(id) ?? [],
    pool,
    tlsIntervalMs,
    stackMemberships.get(id) ?? null
  )
}

async function loadRollbackTarget(
  db: Db,
  containerId: string,
  deploymentId: string
): Promise<Row | undefined> {
  const [target] = await rows(
    db,
    `select dep.*, snap.ciphertext as env_snapshot_ciphertext
       from plane_container_deployments dep
       left join plane_container_env_snapshots snap on snap.snapshot_id=dep.env_snapshot_id
      where dep.deployment_id=$1 and dep.container_id=$2`,
    [deploymentId, containerId]
  )
  return target
}

type FrozenSnapshotRead =
  | { state: 'absent' }
  | { state: 'corrupt' }
  | { state: 'frozen'; snapshot: FrozenContainerEnvSnapshot }

/**
 * Read a deployment's sealed environment snapshot. A decryption failure is
 * not the same as a missing snapshot: after a secrets-key rotation or a
 * corrupted ciphertext the state exists but is unreadable, and silently
 * reporting it as legacy leaves operators unable to tell why rollback stopped
 * working or how widespread the corruption is.
 */
function frozenSnapshotOf(
  cipher: AdminDeps['secrets'],
  target: Row,
  containerId: string
): FrozenSnapshotRead {
  if (typeof target.env_snapshot_ciphertext !== 'string' || !target.env_snapshot_ciphertext)
    return { state: 'absent' }
  try {
    return {
      state: 'frozen',
      snapshot: decryptEnvSnapshot(
        cipher,
        target.env_snapshot_ciphertext,
        s(target.env_snapshot_id)
      ),
    }
  } catch (error) {
    console.error(
      `[openflare-plane] container ${containerId} deployment ${s(target.deployment_id)} ` +
        'has an unreadable environment snapshot:',
      error instanceof Error ? error.message : String(error)
    )
    return { state: 'corrupt' }
  }
}

async function rollbackPreviewOf(
  db: Db,
  cipher: AdminDeps['secrets'],
  container: Row,
  target: Row
): Promise<{
  activeDeploymentId: string | null
  targetDeploymentId: string
  rollbackable: boolean
  mode: string | null
  reason: string | null
  explanation: string
  envDiff: ContainerRollbackEnvDiff
  frozen: FrozenContainerEnvSnapshot | null
}> {
  const snapshot = frozenSnapshotOf(cipher, target, s(container.container_id))
  const frozen = snapshot.state === 'frozen' ? snapshot.snapshot : null
  const current = currentEnvSnapshot(
    (container.spec as ContainerSpec | null) ?? { env: [] },
    await secretValues(db, cipher, s(container.container_id))
  )
  const envDiff = frozen
    ? diffEnvironment(frozen, current)
    : { frozenWins: [], removedSince: [], addedSince: [] }
  const deploymentId = s(target.deployment_id)
  const present = await rows(
    db,
    `select 1 from plane_container_runtime
      where container_id=$1 and deployment_id=$2 and cluster_id=$3
     union
     select 1 from plane_container_instances
      where container_id=$1 and deployment_id=$2 and cluster_id=$3
     limit 1`,
    [container.container_id, deploymentId, container.cluster_id]
  )
  const imageDigest = target.image_digest == null ? null : s(target.image_digest)
  // Build-image GC records every tag it deletes (§12.2). Consulting the
  // ledger here keeps an already-collected digest from being planned as a
  // registry re-pull; local restarts and rebuild-from-commit stay valid
  // planner modes because they never touch the registry tag.
  const specImage = (target.spec as ContainerSpec | null)?.image
  const collectedRef = specImage
    ? collectedBuildImageRef({ image: specImage, digest: imageDigest })
    : null
  const collectedRunner = 'pool' in db ? db.pool : db
  const imageCollected = collectedRef
    ? await isBuildImageCollected(collectedRunner, collectedRef)
    : false
  const plan = planContainerRollback(
    {
      status: s(target.status ?? 'ACTIVE') as
        'BUILDING' | 'ACTIVE' | 'FAILED' | 'CANCELED' | 'SUPERSEDED',
      hasSpec: target.spec != null,
      frozen: s(target.freeze_state) === 'frozen' && frozen !== null,
      snapshotCorrupt: s(target.freeze_state) === 'frozen' && snapshot.state === 'corrupt',
      imageDigest,
      sourceCommit: target.source_commit == null ? null : s(target.source_commit),
    },
    {
      containerPresent: present.length > 0,
      // Runtime cache/registry evidence is not reported to the plane yet. A
      // frozen registry image is therefore planned as a digest re-pull; the
      // runner still uses its local cache when the digest happens to be there.
      imageCached: false,
      registryDigestAvailable: imageDigest !== null,
      imageCollected,
    }
  )
  return {
    activeDeploymentId:
      container.active_deployment_id == null ? null : s(container.active_deployment_id),
    targetDeploymentId: deploymentId,
    rollbackable: plan.rollbackable,
    mode: plan.mode,
    reason: plan.reason,
    explanation: plan.explanation,
    envDiff,
    frozen,
  }
}

async function restoreFrozenSecrets(
  client: PoolClient,
  cipher: AdminDeps['secrets'],
  containerId: string,
  frozen: FrozenContainerEnvSnapshot
): Promise<void> {
  const keys = frozen.secrets.map((entry) => entry.name)
  await client.query(
    'delete from plane_container_secrets where container_id=$1 and not (key = any($2::text[]))',
    [containerId, keys]
  )
  for (const entry of frozen.secrets) {
    await client.query(
      `insert into plane_container_secrets (container_id, key, value, as_file)
       values ($1,$2,$3,$4)
       on conflict (container_id, key) do update
         set value=excluded.value, as_file=excluded.as_file, updated_at=now()`,
      [
        containerId,
        entry.name,
        cipher.encrypt(entry.value, secretContexts.containerSecret(containerId, entry.name)),
        entry.asFile,
      ]
    )
  }
}

/** Ports a routed hostname points at may not disappear from the spec. */
async function assertRoutedPortsKept(
  client: PoolClient,
  containerId: string,
  spec: ContainerSpec
): Promise<void> {
  const names = httpPortNames(spec)
  const used = await rows(
    client,
    'select hostname, container_port from plane_hostnames where container_id=$1',
    [containerId]
  )
  const orphan = used.find((h) => !names.has(s(h.container_port)))
  if (orphan)
    throw new OfControlError(
      409,
      `Port '${s(orphan.container_port)}' is routed by ${s(orphan.hostname)}; it must stay an http port — remove the domain first`,
      'OF_CONTAINER_PORT_IN_USE'
    )
}

/** Publicly exposed ports may not disappear or stop being `tcp`. */
async function assertPublicPortsKept(
  client: PoolClient,
  containerId: string,
  spec: ContainerSpec
): Promise<void> {
  const names = tcpPortNames(spec)
  const used = await rows(
    client,
    `select port_name, host_port from plane_container_public_ports
      where container_id=$1 and released_at is null`,
    [containerId]
  )
  const orphan = used.find((p) => !names.has(s(p.port_name)))
  if (orphan)
    throw new OfControlError(
      409,
      `Port '${s(orphan.port_name)}' is exposed publicly on host port ${Number(orphan.host_port)}; it must stay a tcp port — turn off public access first`,
      'OF_CONTAINER_PORT_IN_USE'
    )
}

/** Release every active exposure of a container (24h cooldown). */
async function releasePublicPorts(
  client: PoolClient,
  containerId: string,
  portName?: string
): Promise<Row[]> {
  return rows(
    client,
    `update plane_container_public_ports
        set released_at=now(), reusable_after=now() + ($3::bigint * interval '1 millisecond'), updated_at=now()
      where container_id=$1 and released_at is null and ($2::text is null or port_name=$2)
      returning port_name, host_port`,
    [containerId, portName ?? null, PUBLIC_PORT_COOLDOWN_MS]
  )
}

async function issueChallenge(client: PoolClient, hostnameId: string) {
  const [challenge] = (
    await client.query(
      `update plane_hostnames set
         verification_token=case when verification_expires_at > now() then verification_token else $2 end,
         verification_expires_at=case when verification_expires_at > now() then verification_expires_at else now()+interval '24 hours' end
       where id=$1 and verified_at is null and kind='CUSTOM'
       returning hostname, verification_token, verification_expires_at`,
      [hostnameId, randomBytes(24).toString('base64url')]
    )
  ).rows as Row[]
  return challenge
    ? {
        name: `_openflare.${s(challenge.hostname)}`,
        value: s(challenge.verification_token),
        expiresAt: iso(challenge.verification_expires_at),
      }
    : null
}

/** Container rows and hostnames created atomically with the first build. */
export interface CreateContainerWithBuild {
  containerId: string
  /** Validated create spec; `image` is the internal pending-build placeholder. */
  spec: ContainerSpec
  secrets: { name: string; value: string; asFile?: boolean }[]
  project: string
  environment: string
  template: { templateId: string; major: string } | null
  domains: { hostname: string; portName: string }[]
  managed: { hostname: string; portName: string } | null
}

export interface EnqueueContainerBuildInput {
  team: string
  cell: string
  name: string
  /** Stored build-context upload this build consumes (user upload or a
   * git-packed context handed off by the git-runner). */
  uploadId: string
  sourceKind: 'upload' | 'github'
  /** Exact commit the context was packed from; required for github builds. */
  sourceCommit: string | null
  dockerfile: string
  target: string | null
  buildArgs: Record<string, string>
  /** Requested strategy; omitted means `auto` (runner resolves). */
  strategyPreference?: AppBuildStrategyPreference
  /** App-build overrides, validated with `validateOverrides` at enqueue. */
  overrides?: AppBuildOverrides | null
  createdBy: string
  auditActor?: AuditActor
  /** Cache policy recorded on the build row; omitted means the default
   * per-project policy. Deploy hooks pass `off` for `cache=0`. */
  cachePolicy?: ImageBuildCachePolicy
  /** Create the container with this build in the same transaction instead of
   * requiring an existing container (§9.3). */
  create?: CreateContainerWithBuild
  /** Additional validation after the target row has been locked inside the
   * enqueue transaction. Secret deploy hooks use this to pin the credential
   * to the exact container incarnation being built. */
  validateTarget?: (client: PoolClient, row: Row) => Promise<void>
}

/**
 * Validate deployment-source overrides with the package's own rules and return
 * the normalized override set the build row stores. Invalid input is a typed
 * `400 OF_BUILD_OVERRIDES_INVALID` carrying the package validator's message.
 */
export function normalizeBuildOverrides(
  overrides: AppBuildOverrides | null | undefined
): AppBuildOverrides {
  const validated = validateOverrides(overrides ?? null)
  if (!validated.ok) {
    throw new OfControlError(400, validated.message, 'OF_BUILD_OVERRIDES_INVALID')
  }
  return validated.value
}

export interface EnqueueContainerBuildOutcome {
  deployment: Row
  build: Row
  upload: Row
  /** True when a github handoff replayed an already-queued build for the
   * same context and commit instead of inserting a second one. */
  replayed: boolean
}

export interface EnqueueContainerBuildTransactionResult {
  outcome: EnqueueContainerBuildOutcome
  supersededTerminals: ImageBuildTerminalMetricInput[]
}

/**
 * Insert the container row, its volumes/secrets and its hostnames for a
 * create-from-upload. Runs inside the enqueue transaction so a rejected
 * upload, quota refusal or domain conflict leaves no container behind.
 */
async function insertContainerForBuild(
  client: PoolClient,
  deps: AdminDeps,
  team: string,
  cell: string,
  name: string,
  create: CreateContainerWithBuild
): Promise<void> {
  // Callers hold the per-team project lock, which the team deletion also
  // takes before recounting and removing the team — so under the lock the
  // team either still exists or never will again. Re-prove it here: the
  // route-level requireTeam ran before this transaction began, and without
  // the recheck a creation whose critical section starts after a committed
  // deletion would orphan the container into the reusable team id.
  const [teamRow] = await rows(client, 'select 1 from plane_teams where team_id=$1', [team])
  if (!teamRow) throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
  await assertTcpPortsSupported(client, cell, create.spec)
  await assertCanCreateCustomDomains(
    client,
    team,
    create.containerId,
    create.domains.map((domain) => domain.hostname)
  )
  const [worker] = await rows(
    client,
    `select 1 from plane_workers where id=$1 and cluster_id=$2 and status<>'DELETED'`,
    [workerId(team, name), cell]
  )
  if (worker)
    throw new OfControlError(
      409,
      `A worker named '${name}' already exists on this cell`,
      'OF_CONTAINER_EXISTS'
    )
  const env = await ensureEnvironment(client, team, create.project, create.environment)
  await assertEnvironmentNameFree(client, env.environmentId, name)
  try {
    await client.query('savepoint ctr_insert')
    await client.query(
      `insert into plane_containers
         (container_id, team_id, cluster_id, environment_id, name, template_id, template_major, status)
       values ($1,$2,$3,$4,$5,$6,$7,'BUILDING')`,
      [
        create.containerId,
        team,
        cell,
        env.environmentId,
        name,
        create.template?.templateId ?? null,
        create.template?.major ?? null,
      ]
    )
    await client.query('release savepoint ctr_insert')
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    await client.query('rollback to savepoint ctr_insert')
    throw new OfControlError(409, `Container '${name}' already exists`, 'OF_CONTAINER_EXISTS')
  }
  for (const volume of create.spec.volumes)
    await client.query(
      `insert into plane_container_volumes (volume_id, container_id, team_id, cluster_id, name, size_gb)
       values ($1,$2,$3,$4,$5,$6)`,
      [newVolumeId(), create.containerId, team, cell, volume.name, volume.sizeGb]
    )
  for (const secret of create.secrets)
    await client.query(
      `insert into plane_container_secrets (container_id, key, value, as_file)
       values ($1,$2,$3,$4)`,
      [
        create.containerId,
        secret.name,
        deps.secrets.encrypt(
          secret.value,
          secretContexts.containerSecret(create.containerId, secret.name)
        ),
        secret.asFile === true,
      ]
    )
  if (create.managed) {
    await claimHostname(client, {
      containerId: create.containerId,
      containerPort: create.managed.portName,
      hostname: create.managed.hostname,
      kind: 'MANAGED',
      status: 'VERIFIED',
    })
  }
  for (const domain of create.domains) {
    const claim = await claimHostname(client, {
      containerId: create.containerId,
      containerPort: domain.portName,
      hostname: domain.hostname,
      kind: 'CUSTOM',
      status: 'PENDING',
    })
    await issueChallenge(client, claim.id)
  }
}

/**
 * Re-prove a member caller's container-deploy grant inside the mutation
 * transaction, mirroring the worker deploy-source recheck: the member is
 * still credentialed and not revoked, still a deployer on this team, the
 * team still allows member container deploys, and a member API key behind
 * the request is still live, in policy, still admitted by the current
 * scope requirement for this route and still includes this team.
 * Admission checked all of this at request
 * start, but image resolution, GitHub lookups and pre-deploy backups run
 * before the transaction — a downgrade, removal, flag flip or key
 * narrowing in that window must fail the mutation, not ride the stale
 * decision. The share locks linearize against the grant-changing writes:
 * either they commit first and the fresh rows are read, or they wait for
 * this transaction to commit. Non-member callers carry no `member`
 * context (master, operator keys, timers, the git runner) and are
 * outside this matrix, exactly as at admission.
 */
export async function assertMemberContainerDeployGrant(
  db: Db,
  c: Context,
  team: string,
  deps: AdminDeps
): Promise<void> {
  const member = c.get('member') as { login?: unknown; credentialHash?: unknown } | undefined
  if (!member || typeof member.login !== 'string') return
  const denied = () => new OfControlError(403, 'Deployment permission changed')
  if (typeof member.credentialHash !== 'string') throw denied()
  const [grant] = await rows(
    db,
    `select 1 from plane_members m
       join plane_team_members t on t.login = m.login
       join plane_teams tm on tm.team_id = t.team_id
      where m.login=$1 and m.credential_hash=$2 and m.revoked_at is null
        and t.team_id=$3 and t.role in ('deployer','owner') and tm.allow_member_container_deploy
      for share of m, t, tm`,
    [member.login, member.credentialHash, team]
  )
  if (!grant) throw denied()
  const key = c.get('memberApiKey') as
    { id?: unknown; login?: unknown; scopes?: unknown; teams?: unknown } | undefined
  if (!key) return
  if (typeof key.id !== 'string') throw denied()
  const [keyRow] = await rows(
    db,
    `select scopes, team_ids from plane_member_api_keys
      where id=$1 and login=$2 and revoked_at is null and expires_at > clock_timestamp()
      for share`,
    [key.id, member.login]
  )
  if (!keyRow) throw denied()
  const [policy] = await rows(
    db,
    'select enabled from plane_member_api_key_policy where id=1 for share'
  )
  if (policy && policy.enabled === false) throw denied()
  const scopes = Array.isArray(keyRow.scopes) ? (keyRow.scopes as string[]) : []
  // The exact admission requirement for this route (containers:write for
  // container writes, cells:write for compose deploy, …), evaluated
  // against the key's current scopes — not the snapshot from admission.
  const requirement = await scopeRequirement(
    c.req.method,
    new URL(c.req.url).pathname,
    routeShape(c),
    deps
  )
  if (!admittedByScopes(scopes, requirement, false)) throw denied()
  if (keyRow.team_ids != null) {
    const teams = Array.isArray(keyRow.team_ids) ? (keyRow.team_ids as unknown[]) : []
    if (!teams.includes(team)) throw denied()
  }
}

/**
 * The one transaction that turns a stored build context into a queued image
 * build plus its BUILDING deployment: per-container lock, capability and
 * feature-flag gates, older queued builds superseded, deployment and build
 * rows inserted, the context upload grace-extended while the build is
 * non-terminal, and the enqueue audit event — all atomic. Enqueueing never
 * moves `active_deployment_id`; the previous deployment keeps serving.
 */
export async function enqueueContainerBuildWithClient(
  deps: AdminDeps,
  c: Context,
  input: EnqueueContainerBuildInput,
  client: PoolClient
): Promise<EnqueueContainerBuildTransactionResult> {
  const strategyPreference: AppBuildStrategyPreference = input.strategyPreference ?? 'auto'
  if (
    strategyPreference !== 'auto' &&
    strategyPreference !== 'dockerfile' &&
    strategyPreference !== 'generated'
  ) {
    throw new OfControlError(
      400,
      `Unsupported build strategy: ${String(strategyPreference)}`,
      'OF_BUILD_OVERRIDES_INVALID'
    )
  }
  const overrides = normalizeBuildOverrides(input.overrides)
  const strategyVersion = imageBuildStrategyVersionForPreference(strategyPreference)
  if (!imageBuildsFeatureEnabled(deps)) {
    throw new OfControlError(
      409,
      'Image builds are disabled on this control plane',
      'OF_IMAGE_BUILDS_DISABLED'
    )
  }
  const { team, cell, name } = input
  // Create and deploy share this transaction. A create resolves its project
  // and environment first, using the same lock order as the image path.
  if (input.create) {
    await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
      projectLockKey(team),
    ])
  }
  await containerLock(team, cell, name)(client)
  if (input.create) {
    // Serialize placement with declare-lost/reactivation, which takes this
    // cell-row lock before publishing; build-create owns its transaction.
    await client.query('select 1 from plane_cells where cluster_id=$1 for update', [cell])
  }
  await assertCapability(client, cell, { placement: input.create !== undefined })
  await assertMemberContainerDeployGrant(client, c, team, deps)
  if (input.create) await insertContainerForBuild(client, deps, team, cell, name, input.create)
  const row = await loadContainer(client, team, cell, name, true)
  if (input.validateTarget) await input.validateTarget(client, row)
  const containerId = s(row.container_id)

  if (!CONTAINER_UPLOAD_ID_SHAPE.test(input.uploadId)) {
    throw new OfControlError(404, 'Build context upload not found', 'OF_BUILD_CONTEXT_NOT_FOUND')
  }
  const uploadRows = await client.query(
    `select upload_id, sha256, bytes, storage_key, status, expires_at
         from plane_container_uploads
        where upload_id=$1 and team_id=$2 and cell_id=$3 and container_name=$4
        for update`,
    [input.uploadId, team, cell, name]
  )
  const upload = uploadRows.rows[0] as Row | undefined
  if (!upload) {
    throw new OfControlError(404, 'Build context upload not found', 'OF_BUILD_CONTEXT_NOT_FOUND')
  }
  if (
    s(upload.status) === 'EXPIRED' ||
    new Date(String(upload.expires_at)).getTime() <= Date.now()
  ) {
    throw new OfControlError(410, 'Build context upload has expired', 'OF_BUILD_CONTEXT_EXPIRED')
  }

  // A public build argument may never reuse a sealed build-secret name:
  // build arguments are visible in image metadata (image build pipeline
  // §6, §9.2). Refuse before superseding or inserting anything, so a
  // rejected enqueue leaves the queue and active deployment untouched.
  const buildArgNames = Object.keys(input.buildArgs)
  if (buildArgNames.length > 0) {
    const secretNames = secretBuildVariableNames(
      readBuildEnvironment(
        deps.secrets,
        row.build_environment == null ? null : s(row.build_environment),
        secretContexts.containerBuildEnvironment(s(row.container_id))
      )
    )
    const colliding = buildArgNames.find((argName) => secretNames.has(argName))
    if (colliding) {
      throw new OfControlError(
        400,
        `Build argument ${colliding} collides with a sealed build secret`,
        'OF_BUILD_ARG_SECRET_COLLISION'
      )
    }
  }

  if (input.sourceKind === 'github' && input.sourceCommit) {
    const existing = await client.query(
      `select b.*
           from plane_image_builds b
          where b.container_id=$1 and b.source_kind='github'
            and b.source_ref=$2 and b.source_commit=$3
            and b.status in ('QUEUED','PREPARING','BUILDING','PUSHING')
          order by b.created_at desc, b.build_id desc
          limit 1`,
      [containerId, s(upload.sha256), input.sourceCommit]
    )
    const existingBuild = existing.rows[0] as Row | undefined
    if (existingBuild) {
      const deploymentRows = await client.query(
        'select * from plane_container_deployments where deployment_id=$1',
        [s(existingBuild.deployment_id)]
      )
      return {
        outcome: {
          deployment: deploymentRows.rows[0] as Row,
          build: existingBuild,
          upload,
          replayed: true,
        },
        supersededTerminals: [],
      }
    }
  }

  // Quota admission is per team, not per app: serialize it so two
  // concurrent enqueues cannot both observe the last free slot. Supersede
  // first so a replacement for the same app never consumes an extra slot.
  await lockTeamBuildQuota(client, team)
  const superseded = await client.query(
    `update plane_image_builds
          set status='SUPERSEDED', finished_at=now(), updated_at=now()
        where container_id=$1 and status='QUEUED'
        returning build_id, deployment_id, cell_id, strategy, created_at, claimed_at`,
    [containerId]
  )
  // Collected now, emitted after commit: a quota refusal below rolls the
  // supersede back with the rest of the transaction.
  const supersededTerminals: ImageBuildTerminalMetricInput[] = superseded.rows.map((build) => ({
    cellId: s(build.cell_id),
    strategy: s(build.strategy),
    state: 'SUPERSEDED',
    createdAtMs: new Date(String(build.created_at)).getTime(),
    claimedAtMs: build.claimed_at == null ? null : new Date(String(build.claimed_at)).getTime(),
  }))
  const supersededDeploymentIds = superseded.rows.map((build) => s(build.deployment_id))
  const runningSuperseded = await client.query(
    `select build_id, deployment_id, status
         from plane_image_builds
        where container_id=$1 and status in ('PREPARING','BUILDING','PUSHING')
        order by created_at, build_id`,
    [containerId]
  )
  if (supersededDeploymentIds.length > 0) {
    await client.query(
      `update plane_container_deployments
            set status='SUPERSEDED', finished_at=coalesce(finished_at, now()),
                spec=coalesce(spec, $2::jsonb)
          where deployment_id = any($1::text[]) and status='BUILDING'`,
      [supersededDeploymentIds, row.spec == null ? null : JSON.stringify(row.spec)]
    )
  }
  await assertBuildEnqueueQuota(client, team, estimateBuildMinutes(Number(upload.bytes)))

  // A container with no active deployment still needs a spec that the
  // first successful build can activate. Create carries the validated
  // create spec; a retry after a failed first build reuses the spec the
  // previous pending deployment reserved (pipeline §4.4, §9.3).
  let pendingSpec: string | null = null
  if (row.active_deployment_id == null) {
    if (input.create) pendingSpec = JSON.stringify(input.create.spec)
    else {
      const [prior] = await rows(
        client,
        `select spec from plane_container_deployments
            where container_id=$1 and spec is not null
            order by created_at desc, deployment_id desc
            limit 1`,
        [containerId]
      )
      pendingSpec = prior?.spec == null ? null : JSON.stringify(prior.spec)
    }
  }

  // A container created from GitHub reserved its first BUILDING deployment
  // (carrying the pending spec) at create time, before any context existed.
  // The handoff that delivers the first context reuses that row — stamping
  // the github source, context digest and exact commit onto it — instead of
  // inserting a second pending deployment with no spec of its own.
  let deploymentId = newDeploymentId()
  let reusedReservedDeployment = false
  if (input.sourceKind === 'github' && row.active_deployment_id == null && pendingSpec != null) {
    const [reserved] = await rows(
      client,
      `select deployment_id from plane_container_deployments
        where container_id=$1 and status='BUILDING' and build_id is null and spec is not null
        order by created_at desc, deployment_id desc
        limit 1`,
      [containerId]
    )
    if (reserved) {
      deploymentId = s(reserved.deployment_id)
      reusedReservedDeployment = true
      await client.query(
        `update plane_container_deployments
            set source='github', source_ref=$2, source_commit=$3
          where deployment_id=$1`,
        [deploymentId, s(upload.sha256), input.sourceCommit]
      )
    }
  }
  const buildId = newBuildId()
  if (!reusedReservedDeployment) {
    await client.query(
      `insert into plane_container_deployments
           (deployment_id, container_id, spec, cause, created_by, status, source, source_ref, source_commit)
         values ($1,$2,$3::jsonb,'DEPLOY',$4,'BUILDING',$5,$6,$7)`,
      [
        deploymentId,
        containerId,
        pendingSpec,
        input.createdBy,
        input.sourceKind,
        s(upload.sha256),
        input.sourceCommit,
      ]
    )
  }
  const buildRows = await client.query(
    `insert into plane_image_builds
         (build_id, team_id, cell_id, container_id, deployment_id,
          strategy, strategy_version, strategy_preference, framework, build_overrides,
          dockerfile_path, target, build_args,
          source_kind, source_ref, source_commit, source_bytes, cache_policy, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'QUEUED')
       returning *`,
    [
      buildId,
      team,
      cell,
      containerId,
      deploymentId,
      strategyPreference,
      strategyVersion,
      strategyPreference,
      overrides.framework ?? null,
      JSON.stringify(overrides),
      input.dockerfile,
      input.target,
      JSON.stringify(input.buildArgs),
      input.sourceKind,
      s(upload.sha256),
      input.sourceCommit,
      Number(upload.bytes),
      JSON.stringify(input.cachePolicy ?? DEFAULT_IMAGE_BUILD_CACHE_POLICY),
    ]
  )
  const deploymentRows = await client.query(
    `update plane_container_deployments
          set build_id=$2
        where deployment_id=$1
        returning *`,
    [deploymentId, buildId]
  )
  for (const running of runningSuperseded.rows as Row[]) {
    await insertBuildEvent(client, s(running.build_id), {
      state: s(running.status),
      step: 'supersede',
      message: 'newer build enqueued; runner is requested to abort this build',
      metadata: {
        supersededByBuildId: buildId,
        supersededByDeploymentId: deploymentId,
      },
    })
  }
  const uploadRowsUpdated = await client.query(
    `update plane_container_uploads
          set used_at=now(),
              expires_at=greatest(
                expires_at,
                now() + ($2::bigint * interval '1 millisecond')
              )
        where upload_id=$1
        returning upload_id, sha256, bytes, expires_at`,
    [input.uploadId, CONTAINER_UPLOAD_BUILD_GRACE_MS]
  )
  await writeAudit(client, c, {
    teamId: team,
    action: 'container.build.enqueue',
    targetKind: 'container.build',
    targetId: buildId,
    ...(input.auditActor ? { actor: input.auditActor } : {}),
    detail: {
      containerId,
      containerName: name,
      deploymentId,
      buildId,
      uploadId: input.uploadId,
      sha256: s(upload.sha256),
      bytes: Number(upload.bytes),
      strategy: strategyPreference,
      strategyVersion,
      strategyPreference,
      cacheMode: (input.cachePolicy ?? DEFAULT_IMAGE_BUILD_CACHE_POLICY).mode,
      // Override values (commands included) are never audited; only which
      // fields were set.
      ...(overrides.framework ? { framework: overrides.framework } : {}),
      overrideFields: Object.keys(overrides),
      dockerfilePath: input.dockerfile,
      target: input.target,
      buildArgCount: Object.keys(input.buildArgs).length,
      supersededBuildIds: superseded.rows.map((build) => s(build.build_id)),
      supersedeRequestedBuildIds: runningSuperseded.rows.map((build) => s(build.build_id)),
      ...(input.sourceKind === 'github'
        ? { sourceKind: 'github', commitSha: input.sourceCommit }
        : {}),
    },
  })
  if (input.create) {
    await writeAudit(client, c, {
      teamId: team,
      action: 'container.create',
      targetKind: 'container',
      targetId: containerId,
      detail: {
        name,
        project: input.create.project,
        environment: input.create.environment,
        deploymentId,
        buildId,
        source: 'upload',
        uploadId: input.uploadId,
        sourceRef: s(upload.sha256),
        ...(input.create.template
          ? {
              template: {
                id: input.create.template.templateId,
                major: input.create.template.major,
              },
            }
          : {}),
        secrets: input.create.secrets.map((secret) => secret.name),
        domains: [
          ...(input.create.managed ? [input.create.managed.hostname] : []),
          ...input.create.domains.map((domain) => domain.hostname),
        ],
      },
    })
  }
  const outcome: EnqueueContainerBuildOutcome = {
    deployment: deploymentRows.rows[0] as Row,
    build: buildRows.rows[0] as Row,
    upload: uploadRowsUpdated.rows[0] as Row,
    replayed: false,
  }
  return { outcome, supersededTerminals }
}

/** Owns the enqueue transaction for ordinary operator and create uploads. */
export async function enqueueContainerBuild(
  deps: AdminDeps,
  c: Context,
  input: EnqueueContainerBuildInput
): Promise<EnqueueContainerBuildOutcome> {
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    const result = await enqueueContainerBuildWithClient(deps, c, input, client)
    await client.query('commit')
    emitImageBuildTerminals(deps.metrics, result.supersededTerminals)
    return result.outcome
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

function catalogManagedHostname(
  deps: AdminDeps,
  name: string,
  portName: string,
  total: number
): string | null {
  if (total === 1) return defaultHostnameFor(deps, name)
  const raw = `${portName}-${name}`
  let label = raw
  if (raw.length > 63) {
    const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8)
    const prefix = raw.slice(0, 63 - hash.length - 1).replace(/-+$/, '')
    label = `${prefix}-${hash}`
  }
  return defaultHostnameFor(deps, label)
}

export type StandaloneContainerMutationDeps = Pick<
  AdminDeps,
  'pool' | 'signing' | 'metrics' | 'advisoryLockTimeoutMs'
>

export interface ContainerMutationOptions {
  allocateRevisionFirst?: boolean
  lockKeys?: readonly string[]
  /** Explicit target for callers whose request params do not carry the
   * container name (for example compose-deploy compensation/recovery). */
  target?: { cell: string; team: string; name: string }
  /** Caller-owned connection that already holds this operation's advisory
   * locks. Used by the compose loop so it never waits for a second pool
   * connection while holding the deploy lock. */
  lockClient?: PoolClient
}

/**
 * Run a mutation of one existing container: per-container xact lock, row
 * lock, capability check, publication targeted at the container.
 */
export async function mutateStandaloneContainer<T>(
  deps: StandaloneContainerMutationDeps,
  c: Context,
  cause: string,
  fn: (client: PoolClient, row: Row, revision: number | null) => Promise<T>,
  opts: ContainerMutationOptions = {}
): Promise<{ result: T; revision: number | null }> {
  const explicit = opts.target
  const cell = explicit?.cell ?? c.req.param('cellId')!
  const team = explicit?.team ?? c.req.param('teamId')!
  const name = explicit?.name ?? c.req.param('name')!
  const [pre] = await rows(
    opts.lockClient ?? deps,
    `select container_id from plane_containers
      where team_id=$1 and cluster_id=$2 and name=$3 and deleted_at is null`,
    [team, cell, name]
  )
  if (!pre) throw notFound()
  const run = (lockClient?: PoolClient) =>
    mutateCellAndPublish(
      deps,
      {
        cellId: cell,
        cause,
        target: opts.allocateRevisionFirst
          ? { requestTeamId: team }
          : { workerId: s(pre.container_id), requestTeamId: team },
        beforeCellLock: containerLock(team, cell, name),
        allocateRevisionFirst: opts.allocateRevisionFirst,
        client: lockClient,
      },
      async (client, _tx, revision) => {
        await assertCapability(client, cell)
        // Only a route request carries a `member`, and routes pass the full
        // AdminDeps; system callers (interrupted-compose recovery) carry no
        // member, so the grant check returns before it reads deps.
        await assertMemberContainerDeployGrant(client, c, team, deps as AdminDeps)
        const row = await loadContainer(client, team, cell, name, true)
        await assertNoActiveContainerMigration(client, s(row.container_id))
        return fn(client, row, revision)
      }
    )
  if (opts.lockClient) return run(opts.lockClient)
  if (opts.lockKeys?.length) return withAdvisoryLocks(deps, opts.lockKeys, (client) => run(client))
  return run()
}

/**
 * Soft-delete one container and publish the tombstone. Shared by the DELETE
 * route, compose-deploy compensation and interrupted-compose rollback, so all
 * of them free names with exactly the normal delete semantics.
 */
async function deleteStandaloneContainer(
  deps: StandaloneContainerMutationDeps,
  c: Context,
  target: { cell: string; team: string; name: string },
  purge: boolean,
  opts: { lockClient?: PoolClient } = {}
): Promise<{ result: string; revision: number | null }> {
  const { team, name } = target
  const mutation = await mutateStandaloneContainer(
    deps,
    c,
    'CONTAINER_DELETE',
    async (client, row, revision) => {
      const id = s(row.container_id)
      const consumers = await serviceConsumersOf(client, team, s(row.cluster_id), name)
      if (consumers.length)
        throw new OfControlError(
          409,
          `Container is bound by worker '${consumers[0]}'; remove the service binding first`,
          'OF_CONTAINER_REFERENCED'
        )
      // Clear the sealed build environment with the runtime secrets: a
      // deleted container never builds again, and the row is retained for
      // volume retention, so its ciphertext must not linger. The revision is
      // cleared too, so a re-created container starts from its own identity.
      await client.query(
        `update plane_containers
            set deleted_at=now(), status='DELETED',
                build_environment=null, build_env_revision=null, updated_at=now()
          where container_id=$1`,
        [id]
      )
      // Hook URLs are bearer credentials for this container incarnation.
      // Revocation rides the delete transaction; retaining the row preserves
      // the usage audit without leaving a live credential behind.
      await client.query(
        `update plane_deploy_hooks set revoked_at=now()
          where target_kind='app' and target_id=$1 and revoked_at is null`,
        [id]
      )
      await client.query('delete from plane_hostnames where container_id=$1', [id])
      await client.query('delete from plane_hostname_challenges where container_id=$1', [id])
      await client.query('delete from plane_container_secrets where container_id=$1', [id])
      await deleteStackMembership(client, id)
      const releasedPorts = await releasePublicPorts(client, id)
      const tombRevision = revision ?? 0
      await client.query(
        `insert into plane_container_deletions (team_id, cluster_id, container_id, revision)
         values ($1,$2,$3,$4)`,
        [team, row.cluster_id, id, tombRevision]
      )
      if (purge) {
        const purged = await rows(
          client,
          `update plane_container_volumes set deleted_at=now(), purged_at=now()
            where container_id=$1 and purged_at is null returning volume_id`,
          [id]
        )
        for (const v of purged)
          await client.query(
            `insert into plane_container_deletions (team_id, cluster_id, container_id, volume_id, revision)
             values ($1,$2,$3,$4,$5)`,
            [team, row.cluster_id, id, v.volume_id, tombRevision]
          )
      } else {
        await client.query(
          `update plane_container_volumes set deleted_at=now(), retain_until=$2
            where container_id=$1 and purged_at is null`,
          [id, new Date(Date.now() + CONTAINER_VOLUME_RETENTION_MS)]
        )
      }
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.delete',
        targetKind: 'container',
        targetId: id,
        detail: {
          name,
          purgeVolumes: purge,
          ...(releasedPorts.length
            ? { releasedPublicPorts: releasedPorts.map((p) => Number(p.host_port)) }
            : {}),
        },
      })
      return id
    },
    {
      allocateRevisionFirst: true,
      lockKeys: [projectLockKey(team)],
      target,
      lockClient: opts.lockClient,
    }
  )
  // The metrics store is not transactional with Postgres: drop the series
  // once the delete has committed, and never fail a committed delete on it.
  try {
    deps.metrics.deleteSeries('container', { container_id: mutation.result })
  } catch (error) {
    console.warn('container metrics cleanup failed', { container: mutation.result, error })
  }
  return mutation
}

export interface ComposeDeployRecoveryResult {
  /** Still owned by a live deployer lock; left untouched. */
  active: number
  /** Orphaned `deploying` rows visibly marked as interrupted. */
  interrupted: number
  /** Abandoned partial stacks rolled back with normal container deletion. */
  rolledBack: number
  /** Rollback was due but at least one container could not be deleted. */
  failed: number
}

/**
 * Startup/periodic recovery for compose deploy intents. A live deploy holds
 * the same advisory lock as the API route, so `pg_try_advisory_lock` is the
 * crash fence: acquiring it proves no replica is still advancing that intent.
 * Newly orphaned intents first become `interrupted` (visible in audit), which
 * gives a same-revision retry the chance to adopt their partial progress. If
 * nobody resumes within the grace window, owned containers are deleted in
 * reverse service order and the intent becomes `rolled_back`.
 */
export async function reconcileInterruptedComposeDeploys(
  deps: StandaloneContainerMutationDeps,
  opts: { now?: number; graceMs?: number } = {}
): Promise<ComposeDeployRecoveryResult> {
  const now = opts.now ?? Date.now()
  const graceMs = opts.graceMs ?? COMPOSE_DEPLOY_RECOVERY_GRACE_MS
  const result: ComposeDeployRecoveryResult = {
    active: 0,
    interrupted: 0,
    rolledBack: 0,
    failed: 0,
  }
  const candidates = await rows(
    deps,
    `select intent_id, team_id, cell_id, revision, status, planned_names,
            created_at, updated_at, interrupted_at
       from plane_compose_deploy_intents
      where status in ('deploying','interrupted','failed')
      order by created_at, intent_id`
  )
  for (const candidate of candidates) {
    const intentId = s(candidate.intent_id)
    const team = s(candidate.team_id)
    const cell = s(candidate.cell_id)
    const key = composeDeployLockKey(cell, team, s(candidate.revision))
    const lockKeys = [projectLockKey(team), key].sort()
    const client = await deps.pool.connect()
    let broken: Error | undefined
    const inTransaction = async <T>(work: () => Promise<T>): Promise<T> => {
      await client.query('begin')
      try {
        const result = await work()
        await client.query('commit')
        return result
      } catch (error) {
        await client.query('rollback').catch(() => undefined)
        throw error
      }
    }
    try {
      const held: string[] = []
      for (const lockKey of lockKeys) {
        const locked = await client.query<{ locked: boolean }>(
          'select pg_try_advisory_lock(hashtextextended($1, 0)) as locked',
          [lockKey]
        )
        if (locked.rows[0]?.locked !== true) break
        held.push(lockKey)
      }
      if (held.length !== lockKeys.length) {
        try {
          for (const lockKey of held.reverse()) {
            const unlocked = await client.query<{ unlocked: boolean }>(
              'select pg_advisory_unlock(hashtextextended($1, 0)) as unlocked',
              [lockKey]
            )
            if (unlocked.rows[0]?.unlocked !== true)
              broken = new Error(`advisory lock ${lockKey} was not held at unlock time`)
          }
        } catch (error) {
          // A session that may still hold a lock must not go back to the pool.
          broken = error as Error
          throw error
        }
        result.active += 1
        continue
      }
      try {
        const [current] = await rows(
          client,
          `select intent_id, status, planned_names, updated_at, interrupted_at, error
             from plane_compose_deploy_intents where intent_id=$1`,
          [intentId]
        )
        if (!current || !['deploying', 'interrupted', 'failed'].includes(s(current.status)))
          continue
        const status = s(current.status)
        if (status === 'deploying') {
          await inTransaction(async () => {
            await client.query(
              `update plane_compose_deploy_intents
                  set status='interrupted', interrupted_at=now(), updated_at=now(),
                      error='plane restart or lock loss interrupted the deploy loop'
                where intent_id=$1 and status='deploying'`,
              [intentId]
            )
            await insertAuditEvent(client, {
              actorKind: 'system',
              actorId: 'compose-deploy-recovery',
              teamId: team,
              action: 'compose.deploy.interrupted',
              resourceKind: 'compose_deploy',
              resourceId: intentId,
              details: {
                cell,
                revision: s(candidate.revision),
                plannedNames: (current.planned_names as string[] | null) ?? [],
              },
            })
          })
          result.interrupted += 1
          continue
        }

        const since = new Date(String(current.interrupted_at ?? current.updated_at)).getTime()
        if (!Number.isFinite(since) || now - since < graceMs) continue
        const plannedNames = Array.isArray(current.planned_names)
          ? current.planned_names.map((name) => s(name))
          : []
        const live = await rows(
          client,
          `select name from plane_containers
            where compose_intent_id=$1 and deleted_at is null`,
          [intentId]
        )
        if (live.length === 0) {
          await inTransaction(async () => {
            await client.query(
              `update plane_compose_deploy_intents
                  set status='rolled_back', updated_at=now(), completed_at=now()
                where intent_id=$1 and status in ('interrupted','failed')`,
              [intentId]
            )
            await insertAuditEvent(client, {
              actorKind: 'system',
              actorId: 'compose-deploy-recovery',
              teamId: team,
              action: 'compose.deploy.rolled_back',
              resourceKind: 'compose_deploy',
              resourceId: intentId,
              details: { cell, rollbackNames: [] },
            })
          })
          result.rolledBack += 1
          continue
        }
        const order = new Map(plannedNames.map((name, index) => [name, index] as const))
        const rollbackNames = live
          .map((row) => s(row.name))
          .sort((a, b) => (order.get(b) ?? -1) - (order.get(a) ?? -1))
        const failures: { name: string; reason: string }[] = []
        const systemContext = composeRecoveryContext(deps)
        for (const name of rollbackNames) {
          try {
            await deleteStandaloneContainer(deps, systemContext, { cell, team, name }, true, {
              lockClient: client,
            })
          } catch (error) {
            // Already gone: nothing left to roll back for this name.
            if (error instanceof OfControlError && error.errorCode === 'OF_CONTAINER_NOT_FOUND')
              continue
            const reason = error instanceof Error ? error.message : String(error)
            console.error(
              `[openflare-plane] compose rollback could not delete '${name}' for intent ${intentId}:`,
              reason
            )
            failures.push({ name, reason })
          }
        }
        if (failures.length > 0) {
          const message = `compose rollback could not delete ${failures
            .map((failure) => `'${failure.name}' (${failure.reason})`)
            .join(', ')}`
          // Back off another full grace window before retrying a rollback
          // that cannot currently delete a container (for example one still
          // bound by a worker), and report the same failure only once.
          await inTransaction(async () => {
            await client.query(
              `update plane_compose_deploy_intents
                  set error=$2, interrupted_at=now(), updated_at=now()
                where intent_id=$1`,
              [intentId, message]
            )
            if (current.error !== message)
              await insertAuditEvent(client, {
                actorKind: 'system',
                actorId: 'compose-deploy-recovery',
                teamId: team,
                action: 'compose.deploy.rollback',
                resourceKind: 'compose_deploy',
                resourceId: intentId,
                outcome: 'failed',
                details: { cell, failures: failures.map((failure) => failure.name) },
              })
          })
          result.failed += 1
          continue
        }
        await inTransaction(async () => {
          await client.query(
            `update plane_compose_deploy_intents
                set status='rolled_back', updated_at=now(), completed_at=now()
              where intent_id=$1 and status in ('interrupted','failed')`,
            [intentId]
          )
          await insertAuditEvent(client, {
            actorKind: 'system',
            actorId: 'compose-deploy-recovery',
            teamId: team,
            action: 'compose.deploy.rolled_back',
            resourceKind: 'compose_deploy',
            resourceId: intentId,
            details: { cell, rollbackNames },
          })
        })
        result.rolledBack += 1
      } finally {
        try {
          for (const lockKey of [...lockKeys].reverse()) {
            const unlocked = await client.query<{ unlocked: boolean }>(
              'select pg_advisory_unlock(hashtextextended($1, 0)) as unlocked',
              [lockKey]
            )
            if (unlocked.rows[0]?.unlocked !== true)
              broken = new Error(`advisory lock ${lockKey} was not held at unlock time`)
          }
        } catch (error) {
          // ignore: a failed unlock marks the session broken; the client is then discarded via release(broken)
          broken = error as Error
        }
      }
    } finally {
      client.release(broken)
    }
  }
  return result
}

export function registerStandaloneContainers(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/containers'
  const resolveDigest: ResolveImageDigest = deps.resolveImageDigest ?? createImageDigestResolver()
  /** Resolve with the team's own credential (422 when the ref is foreign or
   * unknown, or the image is outside its scope). */
  const resolveImage = async (team: string, image: string, credentialRef?: string | null) =>
    resolveDigest(
      image,
      credentialRef
        ? {
            credentialRef,
            credential: await loadRegistryCredential(deps, deps, team, credentialRef),
          }
        : undefined
    )
  const customHost = (hostname: string) =>
    validateCustomHostname(hostname, {
      workerBaseDomain: deps.defaultWorkerDomain,
      reservedWorkerLabels: deps.reservedWorkerLabels,
      previewDomain: deps.previewDomain,
    })
  /** Per-team attempt budget for the incremental domain bind route. */
  const customDomainBindLimiter = new CustomDomainBindRateLimiter()

  const scheduleTlsAudit = (containerId: string, deploymentId: string) => {
    const tls = deps.tlsVerification
    if (!tls) return
    scheduleContainerTlsAudit(
      {
        pool: deps.pool,
        probe: tls.probe,
        probeConfig: tls.probeConfig,
        pendingWindowMs: tls.pendingWindowMs,
        intervalMs: tls.intervalMs,
        limiter: tls.limiter,
      },
      containerId,
      deploymentId
    )
  }

  async function mutateContainer<T>(
    c: Context,
    cause: string,
    fn: (client: PoolClient, row: Row, revision: number | null) => Promise<T>,
    opts: ContainerMutationOptions = {}
  ): Promise<{ result: T; revision: number | null }> {
    return mutateStandaloneContainer(deps, c, cause, fn, opts)
  }

  /**
   * A template spec migration that moves a container onto the platform-CA
   * command must also issue the server certificate files that command reads:
   * containers created before the platform CA never had them, and the
   * command refuses to start without them. Runs before the deployment row
   * so its frozen env snapshot carries the new files.
   */
  async function provisionMigratedPostgresTls(
    client: PoolClient,
    row: Row,
    before: ContainerSpec,
    after: ContainerSpec
  ): Promise<boolean> {
    if (
      postgresCommandUsesTlsSecretFiles(before.command) ||
      !postgresCommandUsesTlsSecretFiles(after.command)
    )
      return false
    await storePostgresServerCertificate(client, deps.secrets, {
      containerId: s(row.container_id),
      name: s(row.name),
      capabilities: await cellCapabilities(client, s(row.cluster_id)),
    })
    return true
  }

  /** Validate a spec that is about to become a deployment of `row`. */
  async function assertDeployableSpec(
    client: PoolClient,
    row: Row,
    spec: ContainerSpec,
    team: string
  ): Promise<void> {
    const id = s(row.container_id)
    // Rollback and retained-image patches re-sign a spec without passing
    // the admission-time resolveImage path — re-prove the credential
    // scope against the current credential, which may have narrowed or
    // been deleted since the spec was first admitted (#915).
    await assertSpecCredentialScope(deps, client, team, spec)
    const secrets = await secretKeys(client, id)
    assertContainerSpec(
      spec,
      secrets.map((x) => s(x.key))
    )
    await assertTcpPortsSupported(client, s(row.cluster_id), spec)
    await assertRoutedPortsKept(client, id, spec)
    await assertPublicPortsKept(client, id, spec)
  }

  /** New deployment from a spec transform; validates against current secrets. */
  async function redeploy(
    c: Context,
    cause: string,
    next: (
      spec: ContainerSpec,
      client: PoolClient,
      row: Row
    ) => Promise<ContainerSpec> | ContainerSpec,
    audit: { action: string; detail?: (spec: ContainerSpec) => Record<string, unknown> },
    opts: {
      preDeploy?: PreDeployBackupResult | null
      /** Explicit target for callers whose request params do not carry the
       * container name (the public deploy-hook trigger). */
      target?: { cell: string; team: string; name: string }
      /** Caller-owned connection already holding the surrounding advisory locks. */
      lockClient?: PoolClient
    } = {}
  ) {
    const team = opts.target?.team ?? c.req.param('teamId')!
    return mutateContainer(
      c,
      cause,
      async (client, row) => {
        const id = s(row.container_id)
        // Restart means "replace the running deployment"; a stopped
        // container has nothing to restart — start it first. Other
        // redeploys (patch/deploy/rollback) stay allowed while stopped
        // and keep the stopped desired state.
        if (cause === 'RESTART' && s(row.status) === 'STOPPED')
          throw new OfControlError(
            409,
            'Container is stopped; start it before restarting',
            'OF_CONTAINER_STOPPED'
          )
        const transformed = await next(row.spec as ContainerSpec, client, row)
        // Every redeploy (patch, restart, rollback, vars, secrets) also
        // carries a legacy PostgreSQL template spec forward to the current
        // template command, so its next start migrates the data volume
        // instead of keeping the pre-hardening setup.
        const migration = migrateTemplateSpec(
          row.template_id == null ? null : s(row.template_id),
          transformed
        )
        const spec = migration.spec
        if (migration.migrated) await provisionMigratedPostgresTls(client, row, transformed, spec)
        await assertDeployableSpec(client, row, spec, team)
        const dep = await insertContainerDeployment(
          client,
          deps.secrets,
          id,
          spec,
          cause,
          actorOf(c),
          opts.preDeploy?.backups ?? []
        )
        await writeAudit(client, c, {
          teamId: team,
          action: audit.action,
          targetKind: 'container',
          targetId: id,
          detail: {
            deploymentId: s(dep.deployment_id),
            ...(opts.preDeploy
              ? {
                  preDeployBackups: opts.preDeploy.backups,
                  preDeployDurationMs: opts.preDeploy.durationMs,
                }
              : {}),
            ...(migration.migrated ? { templateSpecMigrated: 'postgres-application-role' } : {}),
            ...(audit.detail?.(spec) ?? {}),
          },
        })
        return dep
      },
      {
        ...(opts.target ? { target: opts.target } : {}),
        ...(opts.lockClient ? { lockClient: opts.lockClient } : {}),
      }
    )
  }

  /**
   * Take the pre-deploy backups a policy requires before this deployment.
   * Runs before the mutation transaction so a long-running backup never
   * holds the container's database locks or a pool connection.
   */
  async function preDeployBackupsFor(
    c: Context,
    row: Row,
    currentImage: string | null | undefined,
    nextImage: string | null | undefined
  ): Promise<PreDeployBackupResult | null> {
    const actor = c.get('auditActor') ?? { kind: 'system' as const, id: 'pre-deploy-backup' }
    return takePreDeployBackups({
      deps,
      containerId: s(row.container_id),
      teamId: s(row.team_id),
      currentImage,
      nextImage,
      timeoutMs: deps.preDeployBackupTimeoutMs,
      actor,
      log: (message) => console.warn(`[openflare-plane] ${message}`),
    })
  }

  // ------------------------------------------------------------- templates
  app.get('/api/v1/cells/:cellId/teams/:teamId/container-templates', async (c) => {
    const { cellId: cell, teamId: team } = c.req.param()
    await requireTeam(deps, team)
    const caps = await cellCapabilities(deps, cell)
    const tcp = caps?.containerTcpPorts === true && caps.standaloneContainers === true
    return c.json({
      data: {
        templates: visibleContainerTemplates().map((t) => ({
          ...templateCatalogEntry(t),
          available: tcp,
          ...(tcp ? {} : { unavailableReason: 'container_tcp_ports_unsupported' }),
        })),
        publicTcp: publicTcpCapabilityOf(caps) !== null,
      },
    })
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/app-catalog', async (c) => {
    const { cellId: cell, teamId: team } = c.req.param()
    await requireTeam(deps, team)
    const caps = await cellCapabilities(deps, cell)
    const capabilities = {
      standaloneContainers: caps?.standaloneContainers === true,
      containerTcpPorts: caps?.containerTcpPorts === true,
    }
    return c.json({
      data: {
        source: catalogSource(),
        templates: listCatalogTemplates().map((template) =>
          catalogTemplateSummary(template, capabilities)
        ),
      },
    })
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/app-catalog/:templateId', async (c) => {
    const { cellId: cell, teamId: team, templateId } = c.req.param()
    await requireTeam(deps, team)
    const template = catalogTemplateById(templateId)
    if (!template)
      throw new OfControlError(404, 'Catalog template not found', 'OF_TEMPLATE_NOT_FOUND')
    const caps = await cellCapabilities(deps, cell)
    return c.json({
      data: {
        source: catalogSource(),
        template: catalogTemplateDetail(template, {
          standaloneContainers: caps?.standaloneContainers === true,
          containerTcpPorts: caps?.containerTcpPorts === true,
        }),
      },
    })
  })

  // ---------------------------------------------------------------- create
  /**
   * Create one standalone container. Shared by the create endpoint and
   * compose import, which runs the same validations and publication path for
   * every service in the file.
   */
  async function createStandaloneContainer(
    c: Context,
    cell: string,
    team: string,
    body: CreateContainerInput,
    opts: {
      template?: ExpandedTemplate | ExpandedCatalogTemplate | null
      composeIntentId?: string
      stack?: CreateStackMembershipInput
      /** Caller holds the team project lock and the compose deploy lock. */
      lockClient?: PoolClient
    } = {}
  ) {
    const template = opts.template ?? null
    await assertCellVersionAllowsPlacement(deps.pool, cell)
    const image = await resolveImage(team, body.image, body.imageCredentialRef)
    const spec = specFromCreate(body, image)
    const secrets = body.secrets ?? []
    const secretNames = secrets.map((x) => x.name)
    if (new Set(secretNames).size !== secretNames.length)
      throw new OfControlError(400, 'Invalid request: duplicate secret')
    assertContainerSpec(spec, secretNames)
    const portNames = httpPortNames(spec)
    const domains = (body.domains ?? []).map((d) => {
      if (!portNames.has(d.portName))
        throw new OfControlError(
          400,
          `Invalid request: domains.portName '${d.portName}' must name an http port`
        )
      return { hostname: customHost(d.hostname), portName: d.portName }
    })
    const autoDomainPort = spec.ports.find((p) => p.protocol === 'http')?.name
    let managed: string | null = null
    if (body.autoDomain === true) {
      if (!autoDomainPort)
        throw new OfControlError(400, 'Invalid request: autoDomain requires an http port')
      managed = defaultHostnameFor(deps, body.name)
      if (!managed)
        throw new OfControlError(
          400,
          'autoDomain requires a configured default domain and a non-reserved name'
        )
    }
    const templateManagedDomains =
      template && 'managedDomains' in template ? template.managedDomains : []
    for (const managedDomain of templateManagedDomains) {
      if (!portNames.has(managedDomain.portName))
        throw new OfControlError(
          400,
          `Invalid request: managed domain port '${managedDomain.portName}' must name an http port`
        )
    }
    const containerId = newContainerId()
    const project = body.project ?? body.name
    const environment = body.environment ?? DEFAULT_ENVIRONMENT
    const runCreate = (lockClient: PoolClient) =>
      mutateCellAndPublish(
        deps,
        {
          cellId: cell,
          cause: 'CONTAINER_DEPLOY',
          target: { workerId: containerId, requestTeamId: team },
          client: lockClient,
          beforeCellLock: containerLock(team, cell, body.name),
        },
        async (client) => {
          // Same team-deletion race proof as insertContainerForBuild: this
          // runs under the per-team project lock the deletion holds while
          // recounting, so a committed deletion must surface here instead of
          // leaving an orphaned container behind.
          const [teamRow] = await rows(client, 'select 1 from plane_teams where team_id=$1', [team])
          if (!teamRow) throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
          await assertMemberContainerDeployGrant(client, c, team, deps)
          await assertCapability(client, cell, { placement: true })
          await assertTcpPortsSupported(client, cell, spec)
          await assertCanCreateCustomDomains(
            client,
            team,
            containerId,
            domains.map((domain) => domain.hostname)
          )
          const [worker] = await rows(
            client,
            `select 1 from plane_workers where id=$1 and cluster_id=$2 and status<>'DELETED'`,
            [workerId(team, body.name), cell]
          )
          if (worker)
            throw new OfControlError(
              409,
              `A worker named '${body.name}' already exists on this cell`,
              'OF_CONTAINER_EXISTS'
            )
          const env = await ensureEnvironment(client, team, project, environment)
          await assertEnvironmentNameFree(client, env.environmentId, body.name)
          try {
            await client.query('savepoint ctr_insert')
            await client.query(
              `insert into plane_containers
                 (container_id, team_id, cluster_id, environment_id, name, template_id, template_major, compose_intent_id)
               values ($1,$2,$3,$4,$5,$6,$7,$8)`,
              [
                containerId,
                team,
                cell,
                env.environmentId,
                body.name,
                template?.templateId ?? null,
                template?.major ?? null,
                opts.composeIntentId ?? null,
              ]
            )
            await client.query('release savepoint ctr_insert')
          } catch (error) {
            if (!isUniqueViolation(error)) throw error
            await client.query('rollback to savepoint ctr_insert')
            throw new OfControlError(
              409,
              `Container '${body.name}' already exists`,
              'OF_CONTAINER_EXISTS'
            )
          }
          if (opts.stack)
            await insertStackMembership(client, deps, {
              ...opts.stack,
              containerId,
              team,
              environmentId: env.environmentId,
            })
          for (const v of spec.volumes)
            await client.query(
              `insert into plane_container_volumes (volume_id, container_id, team_id, cluster_id, name, size_gb)
               values ($1,$2,$3,$4,$5,$6)`,
              [newVolumeId(), containerId, team, cell, v.name, v.sizeGb]
            )
          let storedSecrets = secrets
          if (template?.templateId === 'postgres') {
            const certSecret = secrets.find((secret) => secret.name === POSTGRES_SERVER_CERT_SECRET)
            const keySecret = secrets.find((secret) => secret.name === POSTGRES_SERVER_KEY_SECRET)
            if (!certSecret?.asFile || !keySecret?.asFile)
              throw new Error('postgres template expansion did not carry both TLS secret files')
            const ca = await ensurePostgresTlsCa(client, deps.secrets)
            const pool = publicTcpCapabilityOf(await cellCapabilities(client, cell))
            const certificate = await issuePostgresServerCertificate(
              ca,
              postgresCertificateNames(`${body.name}.internal`, pool?.address)
            )
            storedSecrets = secrets.map((secret) =>
              secret.name === POSTGRES_SERVER_CERT_SECRET
                ? { ...secret, value: certificate.certificateChainPem }
                : secret.name === POSTGRES_SERVER_KEY_SECRET
                  ? { ...secret, value: certificate.privateKeyPem }
                  : secret
            )
          }
          for (const sec of storedSecrets)
            await client.query(
              `insert into plane_container_secrets (container_id, key, value, as_file)
               values ($1,$2,$3,$4)`,
              [
                containerId,
                sec.name,
                deps.secrets.encrypt(
                  sec.value,
                  secretContexts.containerSecret(containerId, sec.name)
                ),
                sec.asFile === true,
              ]
            )
          const deployment = await insertContainerDeployment(
            client,
            deps.secrets,
            containerId,
            spec,
            'CREATE',
            actorOf(c)
          )
          if (managed)
            await claimHostname(client, {
              containerId,
              containerPort: autoDomainPort!,
              hostname: managed,
              kind: 'MANAGED',
              status: 'VERIFIED',
            })
          for (const managedDomain of templateManagedDomains)
            await claimHostname(client, {
              containerId,
              containerPort: managedDomain.portName,
              hostname: managedDomain.hostname,
              kind: 'MANAGED',
              status: 'VERIFIED',
            })
          for (const d of domains) {
            const claim = await claimHostname(client, {
              containerId,
              containerPort: d.portName,
              hostname: d.hostname,
              kind: 'CUSTOM',
              status: 'PENDING',
            })
            await issueChallenge(client, claim.id)
          }
          await writeAudit(client, c, {
            teamId: team,
            action: 'container.create',
            targetKind: 'container',
            targetId: containerId,
            detail: {
              name: body.name,
              project: env.projectName,
              environment: env.name,
              deploymentId: s(deployment.deployment_id),
              source: 'image',
              image: spec.image,
              ...(template ? { template: { id: template.templateId, major: template.major } } : {}),
              secrets: secretNames,
              domains: [
                ...(managed ? [managed] : []),
                ...templateManagedDomains.map((d) => d.hostname),
                ...domains.map((d) => d.hostname),
              ],
            },
          })
          return deployment
        }
      )
    const mutation = opts.lockClient
      ? await runCreate(opts.lockClient)
      : await withAdvisoryLocks(deps, [projectLockKey(team)], runCreate)
    scheduleTlsAudit(containerId, s(mutation.result.deployment_id))
    const container = await viewOf(
      opts.lockClient ?? deps,
      team,
      cell,
      body.name,
      deps.tlsVerification?.intervalMs
    )
    return {
      container,
      deployment: mapDeployment(mutation.result, container.activeDeploymentId),
      revision: mutation.revision,
      warnings: createWarnings(spec, container.hostnames.length),
      // Shown once: container secrets are write-only afterwards.
      ...(template
        ? {
            generatedSecrets:
              'generatedSecrets' in template ? template.generatedSecrets : [template.password],
            connection:
              'password' in template
                ? templateConnection(
                    template.templateId,
                    body.name,
                    spec,
                    null,
                    template.password.value
                  )
                : null,
          }
        : {}),
    }
  }

  /**
   * Create a set of containers in the given (dependency) order, all-or-nothing
   * from the caller's view. Every body must already have passed
   * `createContainerInput` and every name the conflict check, so failures
   * here come from the create itself.
   *
   * Each container commits and publishes on its own, so a failure part-way
   * leaves a half-deployed set whose names block any retry. Compensate in
   * reverse order: delete what this call created, with the normal delete
   * semantics (tombstone, publication, volume purge), so the same request can
   * be retried after the cause is fixed. When compensation itself fails the
   * error is a 500 `partialCode` naming what is still deployed.
   */
  async function deployContainerSet(
    c: Context,
    cell: string,
    team: string,
    planned: {
      name: string
      body: CreateContainerInput
      template: ExpandedCatalogTemplate | null
      stack?: CreateStackMembershipInput
    }[],
    label: string,
    partialCode: string
  ): Promise<{ name: string; result: Awaited<ReturnType<typeof createStandaloneContainer>> }[]> {
    const created: {
      name: string
      result: Awaited<ReturnType<typeof createStandaloneContainer>>
    }[] = []
    try {
      for (const { name, body, template, stack } of planned) {
        const result = await createStandaloneContainer(c, cell, team, body, {
          template,
          ...(stack ? { stack } : {}),
        })
        created.push({ name, result })
      }
    } catch (error) {
      const cleanupFailures: { name: string; reason: string }[] = []
      for (const { name } of [...created].reverse()) {
        try {
          await deleteStandaloneContainer(deps, c, { cell, team, name }, true)
        } catch (cleanupError) {
          const reason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
          cleanupFailures.push({ name, reason })
          console.error(
            `[openflare-plane] ${label.toLowerCase()} could not delete '${name}' after a later service failed:`,
            reason
          )
        }
      }
      if (cleanupFailures.length > 0)
        throw new OfControlError(
          500,
          `${label} failed and left ${cleanupFailures
            .map((failure) => `'${failure.name}' (${failure.reason})`)
            .join(', ')} deployed: ${error instanceof Error ? error.message : String(error)}`,
          partialCode
        )
      throw error
    }
    return created
  }

  /**
   * Create a container from an uploaded build context (pipeline §9.3).
   * Ports, env, volumes and domains are validated before the shared enqueue
   * transaction starts; the container row and first BUILDING deployment are
   * committed atomically with the queued build, and the cell receives nothing
   * until the first build activates a digest.
   */
  async function createStandaloneContainerFromUpload(
    c: Context,
    cell: string,
    team: string,
    body: CreateContainerFromUploadInput
  ) {
    await assertCellVersionAllowsPlacement(deps.pool, cell)
    const { source: _source, ...create } = body
    const spec = specFromCreate(
      { ...create, image: CONTAINER_PENDING_BUILD_IMAGE },
      CONTAINER_PENDING_BUILD_IMAGE
    )
    const secrets = body.secrets ?? []
    const secretNames = secrets.map((secret) => secret.name)
    if (new Set(secretNames).size !== secretNames.length)
      throw new OfControlError(400, 'Invalid request: duplicate secret')
    assertContainerSpec(spec, secretNames)
    const portNames = httpPortNames(spec)
    const domains = (body.domains ?? []).map((domain) => {
      if (!portNames.has(domain.portName))
        throw new OfControlError(
          400,
          `Invalid request: domains.portName '${domain.portName}' must name an http port`
        )
      return { hostname: customHost(domain.hostname), portName: domain.portName }
    })
    const autoDomainPort = spec.ports.find((port) => port.protocol === 'http')?.name
    let managed: { hostname: string; portName: string } | null = null
    if (body.autoDomain === true) {
      if (!autoDomainPort)
        throw new OfControlError(400, 'Invalid request: autoDomain requires an http port')
      const hostname = defaultHostnameFor(deps, body.name)
      if (!hostname)
        throw new OfControlError(
          400,
          'autoDomain requires a configured default domain and a non-reserved name'
        )
      managed = { hostname, portName: autoDomainPort }
    }
    const outcome = await enqueueContainerBuild(deps, c, {
      team,
      cell,
      name: body.name,
      uploadId: body.source.upload,
      sourceKind: 'upload',
      sourceCommit: null,
      dockerfile: body.source.dockerfile,
      target: body.source.target ?? null,
      buildArgs: body.source.buildArgs,
      strategyPreference: body.source.strategy,
      overrides: (body.source.overrides ?? null) as AppBuildOverrides | null,
      createdBy: actorOf(c),
      create: {
        containerId: newContainerId(),
        spec,
        secrets,
        project: body.project ?? body.name,
        environment: body.environment ?? DEFAULT_ENVIRONMENT,
        template: null,
        domains,
        managed,
      },
    })
    const container = await viewOf(deps, team, cell, body.name, deps.tlsVerification?.intervalMs)
    return {
      container,
      deployment: mapDeployment(outcome.deployment, container.activeDeploymentId, outcome.build),
      build: {
        ...mapContainerBuild(outcome.build),
        expiresAt: iso(outcome.upload.expires_at),
      },
      revision: null,
      warnings: createWarnings(spec, container.hostnames.length),
    }
  }

  /**
   * Create a container from a GitHub repository (app git sources §9.3). The
   * container row, its volumes/secrets/hostnames, the ACTIVE app binding and
   * the first QUEUED source job commit in one transaction, so a rejected
   * source, a binding conflict or an invalid domain leaves nothing behind.
   * The first job is the exact branch-head commit (supplied from the provider
   * catalog, or resolved through the GitHub API here); the git-runner then
   * checks it out, packs it and hands it off to the image build queue exactly
   * like a webhook push, and the container stays BUILDING — unrendered —
   * until that build activates. A source job or image build failure before
   * the first activation leaves the container ERROR with the binding ACTIVE,
   * so the next push retries it.
   */
  async function createStandaloneContainerFromGitHub(
    c: Context,
    cell: string,
    team: string,
    body: CreateContainerFromGitHubInput
  ) {
    await assertCellVersionAllowsPlacement(deps.pool, cell)
    const github = body.source.github
    const repository = repositoryOf(github.repository)
    if (!imageBuildsFeatureEnabled(deps)) {
      throw new OfControlError(
        409,
        'Image builds are disabled on this control plane',
        'OF_IMAGE_BUILDS_DISABLED'
      )
    }
    const overrides = normalizeBuildOverrides(
      (github.overrides ?? null) as AppBuildOverrides | null
    )
    const root = normalizeRootDirectory(github.rootDirectory)
    const dockerfilePath = github.dockerfilePath ?? `${root === '.' ? '' : `${root}/`}Dockerfile`

    const { source: _source, ...create } = body
    const spec = specFromCreate(
      { ...create, image: CONTAINER_PENDING_BUILD_IMAGE },
      CONTAINER_PENDING_BUILD_IMAGE
    )
    const secrets = body.secrets ?? []
    const secretNames = secrets.map((secret) => secret.name)
    if (new Set(secretNames).size !== secretNames.length)
      throw new OfControlError(400, 'Invalid request: duplicate secret')
    assertContainerSpec(spec, secretNames)
    const portNames = httpPortNames(spec)
    const domains = (body.domains ?? []).map((domain) => {
      if (!portNames.has(domain.portName))
        throw new OfControlError(
          400,
          `Invalid request: domains.portName '${domain.portName}' must name an http port`
        )
      return { hostname: customHost(domain.hostname), portName: domain.portName }
    })
    const autoDomainPort = spec.ports.find((port) => port.protocol === 'http')?.name
    let managed: { hostname: string; portName: string } | null = null
    if (body.autoDomain === true) {
      if (!autoDomainPort)
        throw new OfControlError(400, 'Invalid request: autoDomain requires an http port')
      const hostname = defaultHostnameFor(deps, body.name)
      if (!hostname)
        throw new OfControlError(
          400,
          'autoDomain requires a configured default domain and a non-reserved name'
        )
      managed = { hostname, portName: autoDomainPort }
    }

    // Ask GitHub about the repository and branch before opening the
    // transaction, mirroring the app binding route: the local installation
    // and ownership checks run first so GitHub is never asked about an
    // installation this team cannot use, and the branch-head resolution
    // rides on the same verified round trip.
    const installation = await loadActiveGitHubInstallation(deps, github.installationId)
    await assertGitHubInstallationOwned(deps, team, installation)
    assertRepositoryInInstallationAccount(repository.owner, installation)
    const branchHead = await verifyGitHubBindingRepository(deps, {
      installationId: github.installationId,
      appId: s(installation.app_id),
      privateKeySecretRef: s(installation.private_key_secret_ref),
      owner: repository.owner,
      name: repository.name,
      branch: github.branch,
    })
    const commitSha = github.commitSha ?? branchHead
    if (!commitSha) {
      throw new OfControlError(
        502,
        'GitHub branch head could not be resolved for this repository',
        'OF_GITHUB_API_UNAVAILABLE'
      )
    }

    const containerId = newContainerId()
    const project = body.project ?? body.name
    const environment = body.environment ?? DEFAULT_ENVIRONMENT
    const client = await deps.pool.connect()
    let binding: Row
    let reservedDeploymentRow: Row
    let sourceJobId: string
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        projectLockKey(team),
      ])
      await containerLock(team, cell, body.name)(client)
      // Serialize the first-use claim of an installation across teams, then
      // repeat the ownership checks under the lock (the binding route does
      // the same, so a concurrent claim cannot slip between the pre-checks
      // above and the insert below).
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [
        `plane-git-installation:${github.installationId}`,
      ])
      const lockedInstallation = await loadActiveGitHubInstallation(
        client,
        github.installationId,
        true
      )
      await assertGitHubInstallationOwned(client, team, lockedInstallation)
      assertRepositoryInInstallationAccount(repository.owner, lockedInstallation)
      // The GitHub branch-head resolution above ran before this
      // transaction; re-prove the team and the member grant under lock
      // (insertContainerForBuild repeats the team check).
      const [teamRow] = await rows(client, 'select 1 from plane_teams where team_id=$1', [team])
      if (!teamRow) throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
      await assertMemberContainerDeployGrant(client, c, team, deps)

      await insertContainerForBuild(client, deps, team, cell, body.name, {
        containerId,
        spec,
        secrets,
        project,
        environment,
        template: null,
        domains,
        managed,
      })
      // Reserve the first BUILDING deployment with the pending spec, exactly
      // as create-from-upload does inside its enqueue transaction. No image
      // build can point at it yet — the checkout handoff reuses this row and
      // stamps the github source and exact commit onto it — but the spec is
      // durable from the start, so a handoff build always has a base spec to
      // activate and the failure state is visible before any context exists.
      const reservedDeploymentId = newDeploymentId()
      const [reservedDeployment] = await rows(
        client,
        `insert into plane_container_deployments
           (deployment_id, container_id, spec, cause, created_by, status, source)
         values ($1,$2,$3::jsonb,'DEPLOY',$4,'BUILDING','github')
         returning *`,
        [reservedDeploymentId, containerId, JSON.stringify(spec), actorOf(c)]
      )
      reservedDeploymentRow = reservedDeployment!
      binding = await insertAppGitBinding(client, {
        bindingId: newAppGitBindingId(),
        installationId: github.installationId,
        team,
        cell,
        containerId,
        containerName: body.name,
        repository,
        branch: github.branch,
        rootDirectory: root,
        watchPaths: github.watchPaths,
        strategy: github.strategy,
        dockerfilePath,
        buildTarget: github.buildTarget ?? null,
        buildArgs: github.buildArgs,
        overrides,
      })
      const queued = await enqueueGitTargetDeployment(client, {
        binding,
        targetType: 'app',
        targetId: containerId,
        targetName: body.name,
        branch: github.branch,
        deliveryId: `container-create:${containerId}`,
        ref: `refs/heads/${github.branch}`,
        commitSha,
        metadata: { trigger: 'CONTAINER_CREATE' },
        buildEnvironment: null,
      })
      sourceJobId = queued.deploymentId
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.git.bind',
        targetKind: 'container',
        targetId: containerId,
        detail: {
          containerName: body.name,
          provider: 'github',
          installationId: github.installationId,
          repository: `${repository.owner}/${repository.name}`,
          branch: github.branch,
          rootDirectory: root,
          strategy: github.strategy,
          watchPathCount: github.watchPaths.length,
          initialCommitSha: commitSha,
          sourceJobId,
        },
      })
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.create',
        targetKind: 'container',
        targetId: containerId,
        detail: {
          name: body.name,
          project,
          environment,
          deploymentId: s(reservedDeploymentRow.deployment_id),
          source: 'github',
          installationId: github.installationId,
          repository: `${repository.owner}/${repository.name}`,
          branch: github.branch,
          rootDirectory: root,
          commitSha,
          bindingId: s(binding.binding_id),
          sourceJobId,
          secrets: secretNames,
          domains: [
            ...(managed ? [managed.hostname] : []),
            ...domains.map((domain) => domain.hostname),
          ],
        },
      })
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    const container = await viewOf(deps, team, cell, body.name, deps.tlsVerification?.intervalMs)
    const [job] = await rows(deps, 'select * from plane_git_deployments where deployment_id=$1', [
      sourceJobId!,
    ])
    return {
      container,
      deployment: mapDeployment(reservedDeploymentRow!, container.activeDeploymentId),
      // No `build` member yet: the image build is enqueued at handoff and is
      // then readable from the deployment. Omitting it keeps the create
      // response compatible with the upload branch's optional build.
      binding: mapGitRepositoryBinding(binding!),
      job: job ? mapGitDeployment(job) : null,
      revision: null,
      warnings: createWarnings(spec, container.hostnames.length),
    }
  }

  /**
   * Deploy every service of a multi-service catalog template into one
   * project/environment: all names are checked and all bodies validated
   * before the first create, services are created in dependency order, and a
   * failure part-way deletes what was created. The response keeps the
   * single-service shape for the primary and adds `services[]`.
   */
  async function createCatalogStack(
    c: Context,
    cell: string,
    team: string,
    input: CreateFromCatalogTemplateInput
  ) {
    const stack = expandCatalogStack(input, {
      managedHostnameFor: (containerName, portName, _index, total) =>
        catalogManagedHostname(deps, containerName, portName, total),
      canonicalHostname: customHost,
    })
    await requireTeam(deps, team)
    await assertCapability(deps, cell, { placement: true })
    const names = stack.services.map((service) => service.expanded.body.name)
    const [existing, workers] = await Promise.all([
      existingComposeTargets(cell, team, names),
      workerNamesInUse(cell, team, names),
    ])
    const conflicts = names.filter((name) => existing.has(name) || workers.has(name))
    if (conflicts.length > 0)
      throw new OfControlError(
        409,
        `Container or worker names already exist on this cell: ${conflicts.join(', ')}`,
        'OF_TEMPLATE_NAME_CONFLICT'
      )
    const templateDetail = catalogTemplateById(input.template.id)
    const sharedTokens = new Map(
      (templateDetail?.stack?.tokens ?? [])
        .filter((token) => token.helper !== 'serviceHost')
        .map((token) => [token.token, token] as const)
    )
    const sharedValueIds = new Map(
      [...sharedTokens.keys()].map((token) => [token, newStackValueId()] as const)
    )
    const stackId = newStackId()
    const planned = stack.services.map((service) => {
      // Name the failing service; only the field path is reported, never a value.
      const parsed = createContainerInput.safeParse(service.expanded.body)
      if (!parsed.success)
        throw new OfControlError(
          400,
          `Invalid request: service '${service.key}': ${validationIssueDetail(parsed.error.issues[0])}`
        )
      const refsByToken = new Map<string, CatalogSharedValueRef[]>()
      for (const ref of service.sharedValueRefs) {
        const existing = refsByToken.get(ref.token) ?? []
        existing.push(ref)
        refsByToken.set(ref.token, existing)
      }
      return {
        name: service.expanded.body.name,
        body: parsed.data,
        template: service.expanded,
        stack: {
          id: stackId,
          sourceKind: 'catalog' as const,
          source: input.template.id,
          serviceKey: service.key,
          primary: service.primary,
          dependsOn: service.dependsOn,
          sharedValues: [...refsByToken].map(([token, refs]) => {
            const meta = sharedTokens.get(token)
            const valueId = sharedValueIds.get(token)
            if (!meta || !valueId)
              throw new Error(`catalog stack token '${token}' missing metadata`)
            return {
              valueId,
              token,
              helper: meta.helper,
              sensitive: meta.sensitive,
              definition: meta,
              refs: refs.map(({ kind, key, template }) => ({ kind, key, template })),
            }
          }),
        },
      }
    })
    const created = await deployContainerSet(
      c,
      cell,
      team,
      planned,
      'Catalog stack deploy',
      'OF_TEMPLATE_DEPLOY_PARTIAL'
    )
    const services = stack.services.map((service, index) => ({
      key: service.key,
      name: created[index]!.name,
      container: created[index]!.result.container,
      deployment: created[index]!.result.deployment,
      revision: created[index]!.result.revision,
      warnings: created[index]!.result.warnings,
    }))
    const primary = created[stack.services.findIndex((service) => service.primary)]!
    return { ...primary.result, generatedSecrets: stack.generatedSecrets, services }
  }

  app.post(base, async (c) => {
    const { cellId: cell, teamId: team } = c.req.param()
    const raw = await readJson(c)
    // A template request expands server-side into a plain create body.
    let template: ExpandedTemplate | ExpandedCatalogTemplate | null = null
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'template' in raw) {
      const templateField = (raw as { template?: unknown }).template
      if (
        templateField &&
        typeof templateField === 'object' &&
        !Array.isArray(templateField) &&
        (templateField as { source?: unknown }).source === 'catalog'
      ) {
        const catalogInput = parse(createFromCatalogTemplateInput, raw)
        if (isCatalogStack(catalogInput.template.id))
          return c.json({ data: await createCatalogStack(c, cell, team, catalogInput) }, 201)
        template = expandCatalogTemplate(catalogInput, {
          managedHostnameFor: (portName, index, total) =>
            catalogManagedHostname(deps, catalogInput.name, portName, total),
          canonicalHostname: customHost,
        })
      } else template = expandTemplate(parse(createFromTemplateInput, raw))
    }
    await requireTeam(deps, team)
    await assertCapability(deps, cell, { placement: true })
    if (template) {
      const body = parse(createContainerInput, template.body)
      return c.json(
        { data: await createStandaloneContainer(c, cell, team, body, { template }) },
        201
      )
    }
    const body = parse(containerCreateInput, raw)
    const isGitHubCreate = (value: ContainerCreateInput): value is CreateContainerFromGitHubInput =>
      'source' in value && 'github' in value.source
    const isUploadCreate = (value: ContainerCreateInput): value is CreateContainerFromUploadInput =>
      'source' in value && 'upload' in value.source
    if (isGitHubCreate(body))
      return c.json({ data: await createStandaloneContainerFromGitHub(c, cell, team, body) }, 201)
    if (isUploadCreate(body))
      return c.json({ data: await createStandaloneContainerFromUpload(c, cell, team, body) }, 201)
    return c.json({ data: await createStandaloneContainer(c, cell, team, body) }, 201)
  })

  // ------------------------------------------------------------ compose import
  const composeBase = '/api/v1/cells/:cellId/teams/:teamId/compose'

  interface ComposeTarget {
    project: string
    environment: string
  }

  function composeTarget(
    input: Pick<ComposeImportInput, 'project' | 'environment'>,
    composeName: string | null
  ): ComposeTarget {
    const project = input.project ?? composeProjectSlug(composeName ?? '') ?? 'compose'
    const environment = input.environment ?? DEFAULT_ENVIRONMENT
    if (composeProjectSlug(project) !== project)
      throw new OfControlError(400, 'Invalid request: project must be a lowercase project slug')
    if (composeProjectSlug(environment) !== environment)
      throw new OfControlError(400, 'Invalid request: environment must be a lowercase slug')
    return { project, environment }
  }

  interface ExistingComposeTarget {
    containerId: string | null
    composeIntentId: string | null
    projectName: string
    environmentName: string
    spec: ContainerSpec | null
    secretKeys: string[]
  }

  async function existingComposeTargets(
    cell: string,
    team: string,
    names: readonly string[],
    db: Db = deps
  ): Promise<Map<string, ExistingComposeTarget>> {
    const out = new Map<string, ExistingComposeTarget>()
    if (names.length === 0) return out
    const list = await rows(
      db,
      `select c.container_id, c.name, c.compose_intent_id, d.spec,
              p.name as project_name, e.name as environment_name,
              coalesce((select jsonb_agg(s.key order by s.key)
                          from plane_container_secrets s where s.container_id=c.container_id),
                       '[]'::jsonb) as secret_keys
         from plane_containers c
         left join plane_container_deployments d on d.deployment_id=c.active_deployment_id
         join plane_project_environments e on e.environment_id=c.environment_id
         join plane_projects p on p.project_id=e.project_id
        where c.team_id=$1 and c.cluster_id=$2 and c.deleted_at is null
          and c.name = any($3::text[])`,
      [team, cell, names]
    )
    for (const row of list)
      out.set(s(row.name), {
        containerId: row.container_id == null ? null : s(row.container_id),
        composeIntentId: row.compose_intent_id == null ? null : s(row.compose_intent_id),
        projectName: s(row.project_name),
        environmentName: s(row.environment_name),
        spec: (row.spec as ContainerSpec | null) ?? null,
        secretKeys: (row.secret_keys as string[] | null) ?? [],
      })
    return out
  }

  async function workerNamesInUse(
    cell: string,
    team: string,
    names: readonly string[],
    db: Db = deps
  ): Promise<Set<string>> {
    if (names.length === 0) return new Set()
    const list = await rows(
      db,
      `select name from plane_workers
        where team_id=$1 and cluster_id=$2 and status<>'DELETED' and name = any($3::text[])`,
      [team, cell, names]
    )
    return new Set(list.map((row) => s(row.name)))
  }

  app.post(`${composeBase}/import`, async (c) => {
    const { cellId: cell, teamId: team } = c.req.param()
    const input = parse(composeImportInput, await readJson(c))
    await requireTeam(deps, team)
    await assertCapability(deps, cell)
    const folded = foldCompose(input.compose)
    const target = composeTarget(input, folded.name)
    const revision = composeRevision(deps.secrets, input.compose, target)
    const intentId = composeDeployIntentId(cell, team, revision)
    const names = folded.services.map((service) => service.name)
    const [existing, workers] = await Promise.all([
      existingComposeTargets(cell, team, names),
      workerNamesInUse(cell, team, names),
    ])
    const issues = [...folded.issues]
    const services = folded.services.map((service) => {
      const current = existing.get(service.name)
      const changes = current ? diffComposeService(service, current) : []
      const resumable = current?.composeIntentId === intentId && changes.length === 0
      if (current && !resumable) {
        issues.push({
          severity: 'error',
          code: 'compose_service_exists',
          service: service.composeName,
          path: `services.${service.composeName}`,
          message: `A container named '${service.name}' already exists in ${current.projectName}/${current.environmentName}; compose import only creates new services. Rename the service or delete the container first.`,
        })
      }
      if (workers.has(service.name)) {
        issues.push({
          severity: 'error',
          code: 'compose_name_in_use',
          service: service.composeName,
          path: `services.${service.composeName}`,
          message: `A worker named '${service.name}' already exists on this cell; rename the service.`,
        })
      }
      return {
        name: service.name,
        composeName: service.composeName,
        action: current
          ? resumable
            ? ('resume' as const)
            : ('conflict' as const)
          : ('create' as const),
        changes,
        service: publicComposeService(service),
      }
    })
    return c.json({
      data: {
        revision,
        compose: { name: folded.name, ...target },
        services,
        skippedServices: folded.skipNames,
        issues,
        canDeploy: !issues.some((issue) => issue.severity === 'error'),
      },
    })
  })

  app.post(`${composeBase}/deploy`, async (c) => {
    const { cellId: cell, teamId: team } = c.req.param()
    const input = parse(composeDeployInput, await readJson(c))
    await requireTeam(deps, team)
    await assertCapability(deps, cell, { placement: true })
    const folded = foldCompose(input.compose)
    const target = composeTarget(input, folded.name)
    const revision = composeRevision(deps.secrets, input.compose, target)
    if (!composeRevisionMatches(input.revision, revision))
      throw new OfControlError(
        409,
        'The compose file or target changed since it was reviewed; review the new revision before deploying',
        'OF_COMPOSE_REVISION_MISMATCH'
      )
    const errors = folded.issues.filter((issue) => issue.severity === 'error')
    if (errors.length > 0)
      throw new OfControlError(
        400,
        `Compose import has blocking issues: ${errors.map((issue) => issue.code).join(', ')}`,
        'OF_COMPOSE_IMPORT_BLOCKED'
      )

    // Every derived body goes through the same schema as a direct create, and
    // all of them are validated before the first container is created.
    const planned = orderServices(folded.services).map((service) => ({
      service,
      body: parse(createContainerInput, composeServiceCreateInput(service, target)),
    }))
    const names = planned.map(({ service }) => service.name)
    const intentId = composeDeployIntentId(cell, team, revision)
    const stackId = composeStackId(cell, team, target.project, target.environment)
    const membershipOf = (
      service: (typeof planned)[number]['service']
    ): CreateStackMembershipInput => ({
      id: stackId,
      sourceKind: 'compose',
      source: target.project,
      serviceKey: service.composeName,
      primary: false,
      dependsOn: service.dependsOn.map((dependency) => dependency.service),
      sharedValues: [],
    })

    // One retry family runs at a time across every plane replica. The intent
    // row commits before the first service mutation: if the plane dies after
    // any per-service commit, the next same-revision request can tell its own
    // tagged partial stack apart from an unrelated name collision.
    // A revision that already reached 'deployed' keeps that status on a
    // replay: its tagged containers are a finished stack, not partial
    // progress, so a replay that fails (a 409 after the user edited one
    // service, a lock timeout) must not turn the intent 'failed' and hand
    // the live stack to the recovery sweeper's rollback.
    return withAdvisoryLocks(
      deps,
      [projectLockKey(team), composeDeployLockKey(cell, team, revision)],
      async (lockClient) => {
        await rows(
          lockClient,
          `insert into plane_compose_deploy_intents
           (intent_id, team_id, cell_id, project_name, environment_name, revision, status, planned_names)
         values ($1,$2,$3,$4,$5,$6,'deploying',$7::jsonb)
         on conflict (intent_id) do update set
           status='deploying', planned_names=excluded.planned_names,
           completed_names='[]'::jsonb, error=null,
           updated_at=now(), interrupted_at=null, completed_at=null
         where plane_compose_deploy_intents.status <> 'deployed'`,
          [
            intentId,
            team,
            cell,
            target.project,
            target.environment,
            revision,
            JSON.stringify(names),
          ]
        )
        const markFailed = async (error: unknown) => {
          try {
            await rows(
              lockClient,
              `update plane_compose_deploy_intents
                set status='failed', error=$2, updated_at=now(), completed_at=now()
              where intent_id=$1 and status='deploying'`,
              [intentId, error instanceof Error ? error.message : String(error)]
            )
          } catch (statusError) {
            console.error(
              '[openflare-plane] compose deploy status update failed:',
              statusError instanceof Error ? statusError.message : String(statusError)
            )
          }
        }

        try {
          // One caller-owned connection cannot run two queries at once.
          const existing = await existingComposeTargets(cell, team, names, lockClient)
          const workers = await workerNamesInUse(cell, team, names, lockClient)
          const adoptable = new Map<string, ExistingComposeTarget>()
          const conflicts: string[] = []
          for (const { service } of planned) {
            const current = existing.get(service.name)
            if (
              current &&
              current.composeIntentId === intentId &&
              diffComposeService(service, current).length === 0
            )
              adoptable.set(service.name, current)
            else if (current || workers.has(service.name)) conflicts.push(service.name)
          }
          if (conflicts.length > 0)
            throw new OfControlError(
              409,
              `Container or worker names already exist on this cell: ${conflicts.join(', ')}`,
              'OF_COMPOSE_NAME_CONFLICT'
            )

          const completed: string[] = []
          const createdNames: string[] = []
          const services = []
          try {
            for (const { service, body } of planned) {
              if (adoptable.has(service.name)) {
                let container = await viewOf(
                  lockClient,
                  team,
                  cell,
                  service.name,
                  deps.tlsVerification?.intervalMs
                )
                // Same-intent progress made just before this feature was
                // deployed can predate membership rows. Adoption is the one
                // recovery path that can still own such a container, so fill
                // the metadata before treating it as complete stack progress.
                await insertStackMembership(lockClient, deps, {
                  ...membershipOf(service),
                  containerId: container.containerId,
                  team,
                  environmentId: container.environmentId,
                })
                container = await viewOf(
                  lockClient,
                  team,
                  cell,
                  service.name,
                  deps.tlsVerification?.intervalMs
                )
                const activeId = container.activeDeploymentId
                const [deploymentRow] = activeId
                  ? await rows(
                      lockClient,
                      'select * from plane_container_deployments where deployment_id=$1',
                      [activeId]
                    )
                  : []
                if (!activeId || !deploymentRow)
                  throw new Error(
                    `compose service '${service.name}' has no active deployment to adopt`
                  )
                const [cellRow] = await rows(
                  lockClient,
                  'select revision from plane_cells where cluster_id=$1',
                  [cell]
                )
                services.push({
                  name: service.name,
                  composeName: service.composeName,
                  container,
                  deployment: mapDeployment(deploymentRow, activeId),
                  revision: Number(cellRow?.revision ?? 0),
                })
              } else {
                const result = await createStandaloneContainer(c, cell, team, body, {
                  composeIntentId: intentId,
                  stack: membershipOf(service),
                  lockClient,
                })
                createdNames.push(service.name)
                services.push({
                  name: service.name,
                  composeName: service.composeName,
                  container: result.container,
                  deployment: result.deployment,
                  revision: result.revision,
                })
              }
              completed.push(service.name)
              await rows(
                lockClient,
                `update plane_compose_deploy_intents
                  set completed_names=$2::jsonb, updated_at=now()
                where intent_id=$1`,
                [intentId, JSON.stringify(completed)]
              )
            }
          } catch (error) {
            // Compensate only what this attempt created. Services adopted from
            // an interrupted attempt are prior progress of the same intent and
            // remain available to the next same-revision retry.
            const cleanupFailures: { name: string; reason: string }[] = []
            for (const name of [...createdNames].reverse()) {
              try {
                await deleteStandaloneContainer(deps, c, { cell, team, name }, true, { lockClient })
              } catch (cleanupError) {
                const reason =
                  cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
                cleanupFailures.push({ name, reason })
                console.error(
                  `[openflare-plane] compose deploy could not delete '${name}' after a later service failed:`,
                  reason
                )
              }
            }
            if (cleanupFailures.length > 0)
              throw new OfControlError(
                500,
                `Compose deploy failed and left ${cleanupFailures
                  .map((failure) => `'${failure.name}' (${failure.reason})`)
                  .join(', ')} deployed: ${error instanceof Error ? error.message : String(error)}`,
                'OF_COMPOSE_DEPLOY_PARTIAL'
              )
            throw error
          }

          await rows(
            lockClient,
            `update plane_compose_deploy_intents
              set status='deployed', completed_names=$2::jsonb, error=null,
                  updated_at=now(), completed_at=now()
            where intent_id=$1`,
            [intentId, JSON.stringify(completed)]
          )
          return c.json(
            {
              data: {
                revision,
                compose: { name: folded.name, ...target },
                services,
                skippedServices: folded.skipNames,
                issues: folded.issues,
              },
            },
            201
          )
        } catch (error) {
          await markFailed(error)
          throw error
        }
      }
    )
  })

  /** Rotate one shared generated value across every live member that still
   * references it. Provenance templates keep the token in place, so values
   * embedded in connection strings are reconstructed rather than found by
   * brittle whole-secret comparison. Every affected container commits its own
   * normal immutable redeploy in dependency order; if any step fails, already
   * rotated containers are restored in reverse order through the same path. */
  async function rotateStackSharedValue(
    c: Context,
    input: RotateContainerStackSharedValueInput
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const {
      cellId: cell,
      teamId: team,
      stackId,
      valueId,
    } = c.req.param() as {
      cellId: string
      teamId: string
      stackId: string
      valueId: string
    }
    await requireTeam(deps, team)
    await assertCapability(deps, cell)

    return withAdvisoryLocks(deps, [projectLockKey(team)], async (lockClient) => {
      const [valueRow] = await rows(
        lockClient,
        `select value.value_id, value.token, value.helper, value.sensitive, value.definition,
                stack.source_kind, stack.source
           from plane_container_stack_values value
           join plane_container_stacks stack on stack.stack_id=value.stack_id
          where value.value_id=$1 and value.stack_id=$2 and stack.team_id=$3`,
        [valueId, stackId, team]
      )
      if (!valueRow)
        throw new OfControlError(
          404,
          'Container stack shared value not found',
          'OF_CONTAINER_STACK_VALUE_NOT_FOUND'
        )

      const memberRows = await rows(
        lockClient,
        `select c.container_id, c.name, c.cluster_id, member.service_key, member.primary_service, member.depends_on
           from plane_container_stack_members member
           join plane_containers c on c.container_id=member.container_id
          where member.stack_id=$1 and c.team_id=$2 and c.deleted_at is null
          order by member.service_key`,
        [stackId, team]
      )
      // The URL cell must host the stack: otherwise a stack on cell A could be
      // rotated through /cells/B with only B's capability checked. Members may
      // have migrated to other cells, so check every member cell as well.
      if (memberRows.length === 0 || !memberRows.some((row) => s(row.cluster_id) === cell))
        throw new OfControlError(404, 'Container stack not found', 'OF_CONTAINER_STACK_NOT_FOUND')
      for (const memberCell of new Set(memberRows.map((row) => s(row.cluster_id))))
        if (memberCell !== cell) await assertCapability(lockClient, memberCell)

      const refRows = await rows(
        lockClient,
        `select ref.container_id, ref.kind, ref.key, ref.template_sealed,
                member.service_key, c.name
           from plane_container_stack_value_refs ref
           join plane_container_stack_members member on member.container_id=ref.container_id
           join plane_containers c on c.container_id=ref.container_id
          where ref.value_id=$1 and member.stack_id=$2
            and c.team_id=$3 and c.deleted_at is null
          order by member.service_key, ref.kind, ref.key`,
        [valueId, stackId, team]
      )
      if (refRows.length === 0)
        throw new OfControlError(
          404,
          'No live stack container references this shared value',
          'OF_CONTAINER_STACK_VALUE_NOT_FOUND'
        )
      const stackValueTokens = (
        await rows(lockClient, 'select token from plane_container_stack_values where stack_id=$1', [
          stackId,
        ])
      ).map((row) => s(row.token))

      const generated = input.value === undefined
      const replacement =
        input.value ?? regenerateCatalogTokenValue(valueRow.definition as CatalogToken)
      const token = s(valueRow.token)
      interface PreparedRef {
        containerId: string
        containerName: string
        serviceKey: string
        kind: 'env' | 'secret'
        key: string
        rendered: string
      }
      const refsByContainer = new Map<string, PreparedRef[]>()
      for (const row of refRows) {
        const template = deps.secrets.decrypt(
          s(row.template_sealed),
          secretContexts.containerStackValueTemplate(
            valueId,
            s(row.container_id),
            s(row.kind),
            s(row.key)
          )
        )
        if (stackValueTokens.some((name) => name !== token && template.includes(name)))
          throw new OfControlError(
            409,
            `Stack value reference '${s(row.key)}' embeds or depends on another generated value and cannot be rotated yet`,
            'OF_STACK_VALUE_NOT_ROTATABLE'
          )
        // Function replacer: a string replacement would expand `$$`, `$&`,
        // `` $` `` and `$'`, silently changing a caller-supplied value.
        const rendered = template.replaceAll(token, () => replacement)
        if (/__OPENFLARE_GENERATED_\d+__/.test(rendered))
          throw new OfControlError(
            409,
            `Stack value reference '${s(row.key)}' embeds or depends on another generated value and cannot be rotated yet`,
            'OF_STACK_VALUE_NOT_ROTATABLE'
          )
        const valid = envValue.safeParse(rendered)
        if (!valid.success)
          throw new OfControlError(
            422,
            `Rendered value for '${s(row.key)}' is invalid: ${validationIssueDetail(valid.error.issues[0])}`,
            'OF_STACK_VALUE_INVALID'
          )
        const ref: PreparedRef = {
          containerId: s(row.container_id),
          containerName: s(row.name),
          serviceKey: s(row.service_key),
          kind: s(row.kind) as 'env' | 'secret',
          key: s(row.key),
          rendered,
        }
        refsByContainer.set(ref.containerId, [...(refsByContainer.get(ref.containerId) ?? []), ref])
      }

      interface Member {
        containerId: string
        name: string
        cell: string
        serviceKey: string
        dependsOn: string[]
      }
      const members = memberRows.map((row) => ({
        containerId: s(row.container_id),
        name: s(row.name),
        cell: s(row.cluster_id),
        serviceKey: s(row.service_key),
        dependsOn: Array.isArray(row.depends_on) ? row.depends_on.map((dep) => s(dep)) : [],
      }))
      const byService = new Map(members.map((member) => [member.serviceKey, member] as const))
      const affectedServices = new Set(
        refRows.map((row) => s(row.service_key)).filter((key) => byService.has(key))
      )
      const visitState = new Map<string, 'visiting' | 'done'>()
      const orderedServices: string[] = []
      const visit = (serviceKey: string) => {
        const state = visitState.get(serviceKey)
        if (state === 'done') return
        if (state === 'visiting') throw new Error('container stack dependency cycle')
        const member = byService.get(serviceKey)
        if (!member) return
        visitState.set(serviceKey, 'visiting')
        for (const dependency of member.dependsOn) visit(dependency)
        visitState.set(serviceKey, 'done')
        if (affectedServices.has(serviceKey)) orderedServices.push(serviceKey)
      }
      for (const serviceKey of [...affectedServices].sort()) visit(serviceKey)

      interface PriorValue {
        kind: 'env' | 'secret'
        key: string
        value: string
      }
      interface CompletedRotation {
        member: Member
        refs: PreparedRef[]
        prior: PriorValue[]
      }
      const completed: CompletedRotation[] = []
      const rotated: Record<string, unknown>[] = []
      const referenceSummary = (refs: PreparedRef[]) =>
        refs.map((ref) => ({ kind: ref.kind, key: ref.key }))
      const lockReference = async (client: PoolClient, ref: PreparedRef): Promise<boolean> => {
        const [current] = await rows(
          client,
          `select 1 from plane_container_stack_value_refs
            where value_id=$1 and container_id=$2 and kind=$3 and key=$4
            for update`,
          [valueId, ref.containerId, ref.kind, ref.key]
        )
        return current !== undefined
      }
      const referenceChanged = (ref: PreparedRef) =>
        new OfControlError(
          409,
          `Stack value reference '${ref.key}' changed or was manually overridden on service '${ref.serviceKey}'`,
          'OF_STACK_VALUE_REFERENCE_CHANGED'
        )

      const restoreCompleted = async () => {
        const failures: { service: string; container: string; error: string }[] = []
        for (const item of [...completed].reverse()) {
          const skippedReferences: PreparedRef[] = []
          try {
            await redeploy(
              c,
              'SECRETS',
              async (spec, client, row) => {
                let nextSpec = spec
                for (const prior of item.prior) {
                  const ref = item.refs.find(
                    (candidate) => candidate.kind === prior.kind && candidate.key === prior.key
                  )
                  if (!ref || !(await lockReference(client, ref))) {
                    if (ref) skippedReferences.push(ref)
                    continue
                  }
                  if (prior.kind === 'env') {
                    nextSpec = {
                      ...nextSpec,
                      env: nextSpec.env.map((entry) =>
                        entry.name === prior.key ? { ...entry, value: prior.value } : entry
                      ),
                    }
                  } else {
                    await client.query(
                      'update plane_container_secrets set value=$3, updated_at=now() where container_id=$1 and key=$2',
                      [
                        row.container_id,
                        prior.key,
                        deps.secrets.encrypt(
                          prior.value,
                          secretContexts.containerSecret(s(row.container_id), prior.key)
                        ),
                      ]
                    )
                  }
                }
                return nextSpec
              },
              {
                action: 'container.stack.value.rollback',
                detail: () => ({
                  stackId,
                  valueId,
                  service: item.member.serviceKey,
                  references: referenceSummary(item.refs),
                  ...(skippedReferences.length
                    ? { skippedReferences: referenceSummary(skippedReferences) }
                    : {}),
                }),
              },
              {
                target: { cell: item.member.cell, team, name: item.member.name },
                lockClient,
              }
            )
          } catch (rollbackError) {
            console.error(
              `[openflare-plane] stack value rollback failed for '${item.member.name}' in stack ${stackId}:`,
              rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
            )
            failures.push({
              service: item.member.serviceKey,
              container: item.member.name,
              error:
                rollbackError instanceof OfControlError
                  ? (rollbackError.errorCode ?? 'OF_ERROR')
                  : 'OF_ERROR',
            })
          }
        }
        return failures
      }

      try {
        for (const serviceKey of orderedServices) {
          const member = byService.get(serviceKey)!
          const refs = refsByContainer.get(member.containerId) ?? []
          if (refs.length === 0) continue
          const prior: PriorValue[] = []
          const mutation = await redeploy(
            c,
            'SECRETS',
            async (spec, client, row) => {
              let nextSpec = spec
              for (const ref of refs) {
                if (!(await lockReference(client, ref))) throw referenceChanged(ref)
                if (ref.kind === 'env') {
                  const current = nextSpec.env.find((entry) => entry.name === ref.key)
                  if (!current) throw referenceChanged(ref)
                  prior.push({ kind: 'env', key: ref.key, value: current.value })
                  nextSpec = {
                    ...nextSpec,
                    env: nextSpec.env.map((entry) =>
                      entry.name === ref.key ? { ...entry, value: ref.rendered } : entry
                    ),
                  }
                } else {
                  const [secret] = await rows(
                    client,
                    `select value from plane_container_secrets
                      where container_id=$1 and key=$2 for update`,
                    [row.container_id, ref.key]
                  )
                  if (!secret) throw referenceChanged(ref)
                  const previous = deps.secrets.decrypt(
                    s(secret.value),
                    secretContexts.containerSecret(s(row.container_id), ref.key)
                  )
                  prior.push({ kind: 'secret', key: ref.key, value: previous })
                  await client.query(
                    'update plane_container_secrets set value=$3, updated_at=now() where container_id=$1 and key=$2',
                    [
                      row.container_id,
                      ref.key,
                      deps.secrets.encrypt(
                        ref.rendered,
                        secretContexts.containerSecret(s(row.container_id), ref.key)
                      ),
                    ]
                  )
                }
              }
              return nextSpec
            },
            {
              action: 'container.stack.value.rotate',
              detail: () => ({
                stackId,
                valueId,
                service: member.serviceKey,
                references: referenceSummary(refs),
              }),
            },
            { target: { cell: member.cell, team, name: member.name }, lockClient }
          )
          completed.push({ member, refs, prior })
          rotated.push({
            service: member.serviceKey,
            name: member.name,
            cellId: member.cell,
            containerId: member.containerId,
            deploymentId: s(mutation.result.deployment_id),
            revision: mutation.revision,
            references: referenceSummary(refs),
          })
        }
      } catch (error) {
        const rollbackFailures = await restoreCompleted()
        await recordAudit(
          c,
          {
            action: 'container.stack.sharedValue.rotate',
            teamId: team,
            resourceKind: 'container_stack',
            resourceId: stackId,
            outcome: 'failed',
            details: {
              valueId,
              source: s(valueRow.source),
              sourceKind: s(valueRow.source_kind),
              rotatedServices: completed.map((item) => item.member.serviceKey),
              failedService:
                orderedServices.find((serviceKey) => {
                  const member = byService.get(serviceKey)
                  return member && !completed.some((item) => item.member === member)
                }) ?? null,
              rollback: rollbackFailures.length === 0 ? 'completed' : 'failed',
              rollbackFailures,
              errorCode: error instanceof OfControlError ? (error.errorCode ?? null) : null,
            },
          },
          lockClient
        )
        if (rollbackFailures.length > 0)
          throw new OfControlError(
            500,
            `Stack value rotation failed and rollback could not restore ${rollbackFailures
              .map((failure) => `'${failure.container}'`)
              .join(', ')}`,
            'OF_STACK_VALUE_ROTATION_PARTIAL'
          )
        if (error instanceof OfControlError)
          throw new OfControlError(
            error.status,
            completed.length > 0
              ? `${error.message}; previously rotated services were rolled back`
              : error.message,
            error.errorCode
          )
        throw error
      }

      await recordAudit(
        c,
        {
          action: 'container.stack.sharedValue.rotate',
          teamId: team,
          resourceKind: 'container_stack',
          resourceId: stackId,
          details: {
            valueId,
            source: s(valueRow.source),
            sourceKind: s(valueRow.source_kind),
            generated,
            rotatedServices: rotated.map((item) => s(item.service)),
            referenceCount: refRows.length,
          },
        },
        lockClient
      )
      return {
        status: 200,
        body: {
          data: {
            stackId,
            valueId,
            generated,
            ...(generated ? { value: replacement } : {}),
            rotated,
          },
        },
      }
    })
  }

  app.post(
    '/api/v1/cells/:cellId/teams/:teamId/container-stacks/:stackId/shared-values/:valueId/rotate',
    async (c) => {
      const input = parse(rotateContainerStackSharedValueInput, await readJson(c))
      const result = await rotateStackSharedValue(c, input)
      c.header('cache-control', 'no-store')
      return c.json(result.body, result.status as 200)
    }
  )

  // ----------------------------------------------------------------- read
  app.get(base, async (c) => {
    const { cellId: cell, teamId: team } = c.req.param()
    const list = await rows(
      deps,
      `select c.*, d.spec, e.name as environment_name, p.name as project_name
         from plane_containers c
         left join plane_container_deployments d on d.deployment_id=c.active_deployment_id
         join plane_project_environments e on e.environment_id=c.environment_id
         join plane_projects p on p.project_id=e.project_id
        where c.team_id=$1 and c.cluster_id=$2 and c.deleted_at is null
        order by c.name`,
      [team, cell]
    )
    const ids = list.map((r) => s(r.container_id))
    const [hosts, runtime, publicPorts, caps, stackMemberships] = await Promise.all([
      hostnamesOf(deps, ids),
      containerRuntimeOf(deps, ids),
      publicPortsOf(deps, ids),
      cellCapabilities(deps, cell),
      containerStackMembershipsOf(deps, ids),
    ])
    const pool = publicTcpCapabilityOf(caps)
    const secrets = ids.length
      ? await rows(
          deps,
          'select container_id, key from plane_container_secrets where container_id = any($1::text[]) order by key',
          [ids]
        )
      : []
    return c.json({
      data: {
        containers: list.map((r) =>
          mapContainer(
            r,
            hosts.get(s(r.container_id)) ?? [],
            secrets.filter((x) => x.container_id === r.container_id),
            runtime.get(s(r.container_id)) ?? null,
            publicPorts.get(s(r.container_id)) ?? [],
            pool,
            deps.tlsVerification?.intervalMs,
            stackMemberships.get(s(r.container_id)) ?? null
          )
        ),
      },
    })
  })

  app.get(`${base}/:name`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    return c.json({
      data: { container: await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs) },
    })
  })

  async function deployFromUpload(c: Context, source: ContainerUploadBuildSourceInput) {
    const {
      cellId: cell,
      teamId: team,
      name,
    } = c.req.param() as { cellId: string; teamId: string; name: string }
    const outcome = await enqueueContainerBuild(deps, c, {
      team,
      cell,
      name,
      uploadId: source.upload,
      sourceKind: 'upload',
      sourceCommit: null,
      dockerfile: source.dockerfile,
      target: source.target ?? null,
      buildArgs: source.buildArgs,
      strategyPreference: source.strategy,
      // The wire schema keeps framework permissive so the package validator
      // (run at enqueue) produces the typed rejection message.
      overrides: (source.overrides ?? null) as AppBuildOverrides | null,
      createdBy: actorOf(c),
    })
    const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
    const build = outcome.build
    return {
      container,
      deployment: mapDeployment(outcome.deployment, container.activeDeploymentId, build),
      build: {
        ...mapContainerBuild(build),
        expiresAt: iso(outcome.upload.expires_at),
      },
      revision: null,
    }
  }

  // ---------------------------------------------------------------- update
  async function deployFromPatch(
    c: Context,
    cause: string,
    action: string,
    input?: PatchContainerInput,
    target?: { cell: string; team: string; name: string },
    validateTarget?: (db: Db, row: Row) => Promise<void>
  ) {
    const params = c.req.param() as { cellId: string; teamId: string; name: string }
    const cell = target?.cell ?? params.cellId
    const team = target?.team ?? params.teamId
    const name = target?.name ?? params.name
    const patch = input ?? parse(patchContainerInput, await readJsonOrEmpty(c))
    const current = await loadContainer(deps, team, cell, name)
    if (validateTarget) await validateTarget(deps, current)
    const currentSpec = current.spec as ContainerSpec | null
    if (
      patch.image !== undefined &&
      current.template_id != null &&
      (currentSpec?.volumes.length ?? 0) > 0
    )
      assertTemplateImage(s(current.template_id), s(current.template_major), patch.image)
    const credentialRef =
      patch.imageCredentialRef === undefined
        ? currentSpec?.imageCredentialRef
        : patch.imageCredentialRef
    // A new image or a new credential re-checks ownership and scope against
    // the image the deployment will run.
    const image =
      patch.image === undefined && patch.imageCredentialRef === undefined
        ? undefined
        : await resolveImage(team, patch.image ?? currentSpec?.image ?? '', credentialRef)
    const nextImage = patch.image ?? currentSpec?.imageRef ?? currentSpec?.image ?? null
    const preDeploy = await preDeployBackupsFor(
      c,
      current,
      currentSpec?.imageRef ?? currentSpec?.image,
      nextImage
    )
    // A pre-hardening MySQL/MariaDB template container still carries the
    // root secret under its legacy name and a data volume whose root account
    // accepts logins from any host. Redeploying it moves the credential to
    // the application-user name and installs the current template env/start
    // command; the start command remediates the volume in place before
    // serving traffic. The secret rename runs inside the redeploy
    // transaction so the new spec never publishes without its credential.
    let credentialMigration: string | null = null
    const mutation = await redeploy(
      c,
      cause,
      async (spec, client, row) => {
        // The outer reads happen before the mutation. Re-run the deploy-hook
        // target/credential check only after this row lock is held, so a
        // delete plus same-name recreate cannot slip between them.
        if (validateTarget) await validateTarget(client, row)
        if (patch.env !== undefined) {
          const provenance = await rows(
            client,
            `select key from plane_container_stack_value_refs
              where container_id=$1 and kind='env'`,
            [row.container_id]
          )
          await removeStackValueRefs(
            client,
            s(row.container_id),
            'env',
            provenance.map((ref) => s(ref.key))
          )
        }
        if (row.template_id != null) {
          const secretNames = (await secretKeys(client, s(row.container_id))).map((x) => s(x.key))
          const migration = mysqlFamilyCredentialMigration(s(row.template_id), spec, secretNames)
          if (migration) {
            const migrated = specFromPatch(
              { ...spec, env: migration.env, command: migration.command },
              patch,
              image
            )
            // Only rename the credential when the patched spec still runs
            // the remediating start command. A patch that replaces the
            // command keeps the legacy credential name and rendering, so
            // nothing is relabeled as application-scoped while the volume
            // still holds its previous account layout.
            const keepsRemediation = (migrated.command ?? []).some((part) =>
              part.includes('.openflare-app-user')
            )
            if (keepsRemediation) {
              const renamed = await client.query(
                `select value from plane_container_secrets
                  where container_id=$1 and key=$2 for update`,
                [row.container_id, migration.legacySecret]
              )
              const sealed = renamed.rows[0]
                ? deps.secrets.encrypt(
                    deps.secrets.decrypt(
                      s(renamed.rows[0].value),
                      secretContexts.containerSecret(s(row.container_id), migration.legacySecret)
                    ),
                    secretContexts.containerSecret(s(row.container_id), migration.applicationSecret)
                  )
                : null
              await client.query(
                'update plane_container_secrets set key=$3, value=$4, updated_at=now() where container_id=$1 and key=$2',
                [row.container_id, migration.legacySecret, migration.applicationSecret, sealed]
              )
              credentialMigration = migration.templateId
              return migrated
            }
          }
        }
        return specFromPatch(spec, patch, image)
      },
      {
        action,
        detail: () => ({
          fields: Object.keys(patch),
          ...(credentialMigration ? { templateCredentialMigration: credentialMigration } : {}),
        }),
      },
      { preDeploy, ...(target ? { target } : {}) }
    )
    scheduleTlsAudit(s(mutation.result.container_id), s(mutation.result.deployment_id))
    const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
    return {
      container,
      deployment: mapDeployment(mutation.result, container.activeDeploymentId),
      revision: mutation.revision,
    }
  }

  app.patch(`${base}/:name`, async (c) =>
    c.json({ data: await deployFromPatch(c, 'UPDATE', 'container.update') })
  )

  // ----------------------------------------------------------- deployments
  app.post(`${base}/:name/deployments`, async (c) => {
    const body = parse(containerDeploymentInput, await readJsonOrEmpty(c))
    if ('source' in body) {
      return c.json({ data: await deployFromUpload(c, body.source) }, 202)
    }
    return c.json({ data: await deployFromPatch(c, 'DEPLOY', 'container.deploy', body) }, 201)
  })

  // Deploy hook: per-request redeploy trigger (see deployHook.ts). Container
  // names are unique per team+cell, so `?env=` is a guard here rather than a
  // selector: a mismatch is a 409 instead of deploying the wrong environment.
  app.post(`${base}/:name/deploy-hook`, async (c) => {
    const params = parseDeployHookParams(new URL(c.req.url).searchParams)
    const {
      cellId: cell,
      teamId: team,
      name,
    } = c.req.param() as {
      cellId: string
      teamId: string
      name: string
    }
    const current = await loadContainer(deps, team, cell, name)
    return runContainerDeployHook(c, params, current)
  })

  async function assertSecretContainerDeployHookTarget(
    db: Db,
    row: Row,
    expectedContainerId: string,
    hookId: string
  ): Promise<void> {
    if (s(row.container_id) !== expectedContainerId) {
      throw new OfControlError(401, 'Invalid deploy hook', 'OF_DEPLOY_HOOK_INVALID')
    }
    const [live] = await rows(
      db,
      'select 1 from plane_deploy_hooks where id=$1 and revoked_at is null for update',
      [hookId]
    )
    if (!live) throw new OfControlError(401, 'Invalid deploy hook', 'OF_DEPLOY_HOOK_INVALID')
  }

  async function lockSecretContainerDeployHookTarget(
    client: PoolClient,
    cell: string,
    team: string,
    containerId: string,
    hookId: string
  ): Promise<void> {
    const [row] = await rows(
      client,
      `select container_id from plane_containers
        where container_id=$1 and team_id=$2 and cluster_id=$3 and deleted_at is null
        for update`,
      [containerId, team, cell]
    )
    if (!row) throw new OfControlError(401, 'Invalid deploy hook', 'OF_DEPLOY_HOOK_INVALID')
    await assertSecretContainerDeployHookTarget(client, row, containerId, hookId)
  }

  async function runContainerDeployHook(
    c: Context,
    params: DeployHookParams,
    current: Row,
    secretTarget?: { containerId: string; hookId: string }
  ) {
    const cell = s(current.cluster_id)
    const team = s(current.team_id)
    const name = s(current.name)
    const hookTarget = { cell, team, name }
    const currentEnv = current.environment_name == null ? null : s(current.environment_name)
    assertDeployHookEnv(currentEnv, params, `Container "${name}"`)
    const hook = deployHookEcho(params, currentEnv)
    const containerId = secretTarget?.containerId ?? s(current.container_id)
    const validateTarget = secretTarget
      ? (db: Db, row: Row) =>
          assertSecretContainerDeployHookTarget(
            db,
            row,
            secretTarget.containerId,
            secretTarget.hookId
          )
      : undefined
    if (validateTarget) await validateTarget(deps, current)
    const noActive = () =>
      new OfControlError(
        409,
        'Container has no active deployment to redeploy; create or deploy it first',
        'OF_DEPLOY_HOOK_NO_ACTIVE_DEPLOYMENT'
      )

    if (params.build === 'current') {
      if (!current.spec) throw noActive()
      const data = await deployFromPatch(
        c,
        'DEPLOY',
        'container.deploy_hook',
        {},
        hookTarget,
        validateTarget
      )
      return c.json({ data: { ...data, hook, action: 'redeploy-current', built: false } }, 201)
    }

    // build=latest, in source-of-truth order: an ACTIVE git binding, then
    // the active deployment's build context, then the direct image.
    const [binding] = await rows(
      deps,
      `select binding_id from plane_git_repositories
        where target_type='app' and container_id=$1 and status='ACTIVE' limit 1`,
      [containerId]
    )
    if (binding) {
      const result = await redeployAppGitDeployment(
        deps.pool,
        containerId,
        {
          deployHook: hook,
          ...(secretTarget
            ? {
                beforeEnqueue: async (client: PoolClient) => {
                  await lockSecretContainerDeployHookTarget(
                    client,
                    cell,
                    team,
                    secretTarget.containerId,
                    secretTarget.hookId
                  )
                },
              }
            : {}),
        },
        deps.secrets
      )
      const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
      return c.json(
        {
          data: {
            container,
            hook,
            action: 'git-redeploy',
            built: true,
            job: result.job,
            supersededDeploymentIds: result.supersededDeploymentIds,
          },
        },
        201
      )
    }

    const activeId = current.active_deployment_id == null ? null : s(current.active_deployment_id)
    let buildRow: Row | undefined
    if (activeId) {
      const [active] = await rows(
        deps,
        `select build_id, source from plane_container_deployments where deployment_id=$1`,
        [activeId]
      )
      if (
        active?.build_id != null &&
        (s(active.source) === 'upload' || s(active.source) === 'github')
      ) {
        const [build] = await rows(deps, 'select * from plane_image_builds where build_id=$1', [
          s(active.build_id),
        ])
        buildRow = build
      }
    }
    if (!buildRow && !activeId) {
      // Never activated (e.g. a first build that failed): rebuild the newest
      // build context rather than reporting nothing to redeploy.
      const [build] = await rows(
        deps,
        `select * from plane_image_builds where container_id=$1
          order by created_at desc, build_id desc limit 1`,
        [containerId]
      )
      buildRow = build
    }
    if (buildRow) {
      const [upload] = await rows(
        deps,
        `select upload_id, expires_at from plane_container_uploads
          where team_id=$1 and cell_id=$2 and container_name=$3 and sha256=$4
          order by created_at desc limit 1`,
        [team, cell, name, s(buildRow.source_ref)]
      )
      if (
        !upload ||
        s(upload.expires_at) === '' ||
        new Date(String(upload.expires_at)).getTime() <= Date.now()
      ) {
        throw new OfControlError(
          409,
          'The last build context has expired; upload a new context or use git/deployments to build again',
          'OF_DEPLOY_HOOK_CONTEXT_EXPIRED'
        )
      }
      const buildArgs =
        buildRow.build_args != null && typeof buildRow.build_args === 'object'
          ? (buildRow.build_args as Record<string, string>)
          : {}
      const outcome = await enqueueContainerBuild(deps, c, {
        team,
        cell,
        name,
        uploadId: s(upload.upload_id),
        sourceKind: s(buildRow.source_kind) === 'github' ? 'github' : 'upload',
        sourceCommit: buildRow.source_commit == null ? null : s(buildRow.source_commit),
        dockerfile: s(buildRow.dockerfile_path) || 'Dockerfile',
        target: buildRow.target == null ? null : s(buildRow.target),
        buildArgs,
        strategyPreference:
          (s(buildRow.strategy_preference) as 'auto' | 'dockerfile' | 'generated') || undefined,
        overrides:
          buildRow.build_overrides != null && typeof buildRow.build_overrides === 'object'
            ? (buildRow.build_overrides as AppBuildOverrides)
            : null,
        createdBy: actorOf(c),
        cachePolicy: deployHookCachePolicy(params),
        ...(validateTarget ? { validateTarget } : {}),
      })
      const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
      return c.json(
        {
          data: {
            container,
            deployment: mapDeployment(
              outcome.deployment,
              container.activeDeploymentId,
              outcome.build
            ),
            build: mapContainerBuild(outcome.build),
            hook,
            action: 'rebuild',
            built: true,
          },
        },
        202
      )
    }

    if (!current.spec) throw noActive()
    const spec = current.spec as ContainerSpec
    const data = await deployFromPatch(
      c,
      'DEPLOY',
      'container.deploy_hook',
      {
        image: spec.imageRef ?? spec.image,
      },
      hookTarget,
      validateTarget
    )
    return c.json({ data: { ...data, hook, action: 'image-redeploy', built: false } }, 201)
  }

  // ---------------------------------------------------------- token management
  // Master-token-only (enforced in the shared helpers), like Worker tokens.
  app.get(`${base}/:name/deploy-hooks`, async (c) => {
    const {
      cellId: cell,
      teamId: team,
      name,
    } = c.req.param() as {
      cellId: string
      teamId: string
      name: string
    }
    const current = await loadContainer(deps, team, cell, name)
    return listDeployHookTokens(deps, c, 'app', s(current.container_id))
  })
  app.post(`${base}/:name/deploy-hooks`, async (c) => {
    const {
      cellId: cell,
      teamId: team,
      name,
    } = c.req.param() as {
      cellId: string
      teamId: string
      name: string
    }
    const current = await loadContainer(deps, team, cell, name)
    return createDeployHookToken(deps, c, 'app', {
      targetId: s(current.container_id),
      teamId: team,
      cellId: cell,
    })
  })
  app.delete(`${base}/:name/deploy-hooks/:hookId`, async (c) => {
    const {
      cellId: cell,
      teamId: team,
      name,
    } = c.req.param() as {
      cellId: string
      teamId: string
      name: string
    }
    const current = await loadContainer(deps, team, cell, name)
    return revokeDeployHookToken(deps, c, 'app', s(current.container_id), c.req.param('hookId')!)
  })

  // ---------------------------------------------------------- public trigger
  // Secret-URL entry point: the hook token in the path is the authorization,
  // scoped to exactly the container it was minted for.
  app.post('/api/v1/deploy-hooks/containers/:hookId/:secret/trigger', async (c) => {
    const params = parseDeployHookParams(new URL(c.req.url).searchParams)
    const hook = await loadDeployHookBySecret(
      deps,
      'app',
      c.req.param('hookId')!,
      c.req.param('secret')!
    )
    if (!hook) {
      throw new OfControlError(401, 'Invalid deploy hook', 'OF_DEPLOY_HOOK_INVALID')
    }
    if (!deployHookTriggerLimiter.allow(hook.id)) {
      throw new OfControlError(
        429,
        'Deploy hook trigger rate limit exceeded; retry shortly',
        'OF_DEPLOY_HOOK_RATE_LIMITED'
      )
    }
    // loadContainer resolves by name; resolve the name from the hook's
    // container id so a recreated namesake can never receive the trigger.
    const [byId] = await rows(
      deps,
      `select c.team_id, c.cluster_id, c.name from plane_containers c
        where c.container_id=$1 and c.deleted_at is null`,
      [hook.targetId]
    )
    if (!byId || s(byId.team_id) !== hook.teamId || s(byId.cluster_id) !== hook.cellId) {
      throw new OfControlError(401, 'Invalid deploy hook', 'OF_DEPLOY_HOOK_INVALID')
    }
    const resolved = await loadContainer(deps, s(byId.team_id), s(byId.cluster_id), s(byId.name))
    await deps.pool.query('update plane_deploy_hooks set last_used_at=now() where id=$1', [hook.id])
    c.set('auditActor', { kind: 'deploy_hook', id: hook.id })
    return runContainerDeployHook(c, params, resolved, {
      containerId: hook.targetId,
      hookId: hook.id,
    })
  })

  async function cancelDeploymentBuild(c: Context) {
    const {
      cellId: cell,
      teamId: team,
      name,
      deploymentId,
    } = c.req.param() as {
      cellId: string
      teamId: string
      name: string
      deploymentId: string
    }
    const client = await deps.pool.connect()
    const terminal: ImageBuildTerminalMetricInput[] = []
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      await containerLock(team, cell, name)(client)
      const container = await loadContainer(client, team, cell, name, true)
      await assertMemberContainerDeployGrant(client, c, team, deps)
      const deploymentRows = await client.query(
        `select * from plane_container_deployments
          where deployment_id=$1 and container_id=$2
          for update`,
        [deploymentId, container.container_id]
      )
      const deployment = deploymentRows.rows[0] as Row | undefined
      if (!deployment) {
        throw new OfControlError(404, 'Deployment not found', 'OF_DEPLOYMENT_NOT_FOUND')
      }
      const buildId = deployment.build_id == null ? null : s(deployment.build_id)
      if (!buildId) {
        throw new OfControlError(404, 'Deployment has no linked image build', 'OF_BUILD_NOT_FOUND')
      }
      const build = await lockImageBuildRow(client, buildId, terminal)
      if (s(build.deployment_id) !== deploymentId) {
        throw new OfControlError(404, 'Deployment has no linked image build', 'OF_BUILD_NOT_FOUND')
      }
      const status = s(build.status)
      if (['SUCCEEDED', 'FAILED', 'CANCELED', 'SUPERSEDED'].includes(status)) {
        throw new OfControlError(
          409,
          status === 'SUCCEEDED'
            ? 'Build activation already committed; roll back instead'
            : `cannot cancel build in terminal state ${status}`,
          'OF_BUILD_TERMINAL'
        )
      }

      let outcome: 'CANCELED' | 'CANCEL_REQUESTED'
      if (status === 'QUEUED') {
        const canceled = await cancelImageBuildWithClient(
          client,
          build,
          {
            errorMessage: 'canceled by operator',
            step: 'cancel',
            message: 'canceled by operator',
            metadata: { deploymentId },
            fromStatuses: ['QUEUED'],
          },
          terminal
        )
        if (!canceled) {
          throw new OfControlError(409, 'Build is no longer queued', 'OF_BUILD_STATE_INVALID')
        }
        outcome = 'CANCELED'
      } else {
        if (build.cancel_requested_at == null) {
          await client.query(
            `update plane_image_builds
                set cancel_requested_at=now(), updated_at=now()
              where build_id=$1`,
            [buildId]
          )
          await insertBuildEvent(client, buildId, {
            state: status,
            step: 'cancel',
            message: 'cancellation requested; waiting for the runner to reach a terminal outcome',
            metadata: {
              deploymentId,
              runnerId: build.runner_id == null ? null : s(build.runner_id),
            },
          })
        }
        outcome = 'CANCEL_REQUESTED'
      }

      const updatedBuildRows = await client.query(
        'select * from plane_image_builds where build_id=$1',
        [buildId]
      )
      const updatedDeploymentRows = await client.query(
        'select * from plane_container_deployments where deployment_id=$1',
        [deploymentId]
      )
      const updatedBuild = updatedBuildRows.rows[0] as Row
      const updatedDeployment = updatedDeploymentRows.rows[0] as Row
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.build.cancel',
        targetKind: 'container.build',
        targetId: buildId,
        detail: {
          containerId: s(container.container_id),
          containerName: name,
          deploymentId,
          buildId,
          outcome,
          sha256: s(updatedBuild.source_ref),
          strategy: s(updatedBuild.strategy),
          status: s(updatedBuild.status),
        },
      })
      const job = await attemptView(client, updatedBuild)
      await client.query('commit')
      inTransaction = false
      emitImageBuildTerminals(deps.metrics, terminal)
      const activeId =
        container.active_deployment_id == null ? null : s(container.active_deployment_id)
      return c.json(
        {
          data: {
            outcome,
            deployment: mapDeployment(updatedDeployment, activeId),
            build: {
              buildId: job.buildId,
              deploymentId: job.deploymentId,
              status: job.status,
              attempt: job.attempt,
              cancelRequested: job.cancelRequested,
              supersedeRequested: job.supersedeRequested,
            },
          },
        },
        202
      )
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }

  app.post(`${base}/:name/deployments/:deploymentId/cancel`, cancelDeploymentBuild)

  app.get(`${base}/:name/deployments`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const list = await rows(
      deps,
      `select d.*, b.build_id as joined_build_id, b.status as build_status,
              b.strategy as build_strategy, b.strategy_version as build_strategy_version,
              b.strategy_preference as build_strategy_preference, b.framework as build_framework,
              b.template_id as build_template_id, b.detection as build_detection,
              b.base_images as build_base_images,
              b.build_overrides as build_overrides, b.dockerfile_path as build_dockerfile_path,
              b.target as build_target, b.build_args as build_build_args,
              b.source_kind as build_source_kind, b.source_ref as build_source_ref,
              b.source_commit as build_source_commit, b.source_bytes as build_source_bytes
         from plane_container_deployments d
         left join plane_image_builds b on b.build_id=d.build_id
        where d.container_id=$1
        order by d.created_at desc, d.deployment_id desc limit 100`,
      [row.container_id]
    )
    const active = row.active_deployment_id == null ? null : s(row.active_deployment_id)
    // A git-built deployment points at the exact source job that handed off
    // its context. Configuration-only deployments inherit `source_commit` but
    // have no job; fall back to the newest job for that same commit so the
    // message and author stay visible without claiming a new checkout.
    const sourceJobs = await rows(
      deps,
      `select * from plane_git_deployments
        where container_id=$1
        order by created_at desc, deployment_id desc limit 200`,
      [row.container_id]
    )
    const jobByDeployment = new Map(
      sourceJobs
        .filter((job) => job.container_deployment_id != null)
        .map((job) => [s(job.container_deployment_id), job])
    )
    const jobByCommit = new Map<string, Row>()
    for (const job of sourceJobs) {
      const commit = s(job.commit_sha)
      if (!jobByCommit.has(commit)) jobByCommit.set(commit, job)
    }
    const deployments = list.map((d) => {
      const git =
        jobByDeployment.get(s(d.deployment_id)) ??
        (d.source_commit == null ? undefined : jobByCommit.get(s(d.source_commit)))
      const build: Row | null =
        d.joined_build_id == null
          ? null
          : {
              build_id: d.joined_build_id,
              status: d.build_status,
              strategy: d.build_strategy,
              strategy_version: d.build_strategy_version,
              strategy_preference: d.build_strategy_preference,
              framework: d.build_framework,
              template_id: d.build_template_id,
              detection: d.build_detection,
              base_images: d.build_base_images,
              build_overrides: d.build_overrides,
              dockerfile_path: d.build_dockerfile_path,
              target: d.build_target,
              build_args: d.build_build_args,
              source_kind: d.build_source_kind,
              source_ref: d.build_source_ref,
              source_commit: d.build_source_commit,
              source_bytes: d.build_source_bytes,
            }
      return mapDeployment(d, active, build, git ?? null)
    })
    return c.json({ data: { deployments } })
  })

  // Download the exact Dockerfile the builder used for one build-backed
  // deployment (image build pipeline §10). The bytes are tenant-scoped build
  // metadata: container read authorization applies, like the deployment list.
  app.get(`${base}/:name/deployments/:deploymentId/dockerfile`, async (c) => {
    const { cellId: cell, teamId: team, name, deploymentId } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const [deployment] = await rows(
      deps,
      `select b.effective_dockerfile, b.build_id
         from plane_container_deployments d
         left join plane_image_builds b on b.build_id=d.build_id
        where d.deployment_id=$1 and d.container_id=$2`,
      [deploymentId, row.container_id]
    )
    if (!deployment) {
      throw new OfControlError(404, 'Deployment not found', 'OF_DEPLOYMENT_NOT_FOUND')
    }
    if (deployment.effective_dockerfile == null) {
      throw new OfControlError(
        404,
        'No effective Dockerfile has been reported for this build yet',
        'OF_BUILD_EFFECTIVE_DOCKERFILE_NOT_FOUND'
      )
    }
    const dockerfile = s(deployment.effective_dockerfile)
    return new Response(dockerfile, {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': 'attachment; filename="Dockerfile"',
        'content-length': String(Buffer.byteLength(dockerfile, 'utf8')),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    })
  })

  app.get(`${base}/:name/rollback/:deploymentId/plan`, async (c) => {
    const { cellId: cell, teamId: team, name, deploymentId } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const target = await loadRollbackTarget(deps, s(row.container_id), deploymentId)
    if (!target) throw new OfControlError(404, 'Deployment not found', 'OF_DEPLOYMENT_NOT_FOUND')
    const preview = await rollbackPreviewOf(deps, deps.secrets, row, target)
    return c.json({
      data: {
        plan: {
          activeDeploymentId: preview.activeDeploymentId,
          targetDeploymentId: preview.targetDeploymentId,
          rollbackable: preview.rollbackable,
          mode: preview.mode,
          reason: preview.reason,
          explanation: preview.explanation,
        },
        envDiff: preview.envDiff,
      },
    })
  })

  app.post(`${base}/:name/rollback`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const body = parse(rollbackContainerInput, await readJson(c))
    // Resolve the target first so the pre-deploy backup decision can compare
    // the image majors before entering the mutation transaction.
    const pending = await loadContainer(deps, team, cell, name)
    const [pendingTarget] = await rows(
      deps,
      'select spec, status from plane_container_deployments where deployment_id=$1 and container_id=$2',
      [body.deploymentId, pending.container_id]
    )
    if (!pendingTarget) {
      throw new OfControlError(404, 'Deployment not found', 'OF_DEPLOYMENT_NOT_FOUND')
    }
    const targetSpec = pendingTarget.spec as ContainerSpec | null
    const preDeploy =
      pendingTarget.status === 'ACTIVE' && targetSpec
        ? await preDeployBackupsFor(
            c,
            pending,
            (pending.spec as ContainerSpec | null)?.imageRef ??
              (pending.spec as ContainerSpec | null)?.image,
            targetSpec.imageRef ?? targetSpec.image
          )
        : null
    const mutation = await redeploy(
      c,
      'ROLLBACK',
      async (_spec, client, row) => {
        const target = await loadRollbackTarget(client, s(row.container_id), body.deploymentId)
        if (!target)
          throw new OfControlError(404, 'Deployment not found', 'OF_DEPLOYMENT_NOT_FOUND')
        const preview = await rollbackPreviewOf(client, deps.secrets, row, target)
        if (preview.reason === 'image-gone')
          throw new OfControlError(409, preview.explanation, 'OF_DEPLOYMENT_IMAGE_GONE')
        if (!preview.rollbackable || !preview.mode || !preview.frozen)
          throw new OfControlError(
            409,
            `Deployment is not rollback-able: ${preview.explanation}`,
            'OF_ROLLBACK_UNAVAILABLE'
          )
        const confirmation = body.confirmation
        if (
          confirmation.activeDeploymentId !== preview.activeDeploymentId ||
          confirmation.mode !== preview.mode ||
          !sameEnvDiff(confirmation.envDiff, preview.envDiff)
        )
          throw new OfControlError(
            409,
            'Rollback confirmation does not match the current plan; fetch the rollback plan again',
            'OF_ROLLBACK_CONFIRMATION_REQUIRED'
          )
        await restoreFrozenSecrets(client, deps.secrets, s(row.container_id), preview.frozen)
        return specWithFrozenEnv(target.spec as ContainerSpec, preview.frozen)
      },
      {
        action: 'container.rollback',
        detail: () => ({
          from: body.deploymentId,
          mode: body.confirmation.mode,
          envDiff: body.confirmation.envDiff,
        }),
      },
      { preDeploy }
    )
    scheduleTlsAudit(s(mutation.result.container_id), s(mutation.result.deployment_id))
    const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
    return c.json({
      data: {
        container,
        deployment: mapDeployment(mutation.result, container.activeDeploymentId),
        revision: mutation.revision,
      },
    })
  })

  app.put(`${base}/:name/rollback-settings`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const body = parse(rollbackRetentionInput, await readJson(c))
    const client = await deps.pool.connect()
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [
        `plane-container:${team}:${cell}:${name}`,
      ])
      const row = await loadContainer(client, team, cell, name, true)
      await assertMemberContainerDeployGrant(client, c, team, deps)
      await client.query(
        'update plane_containers set rollback_retention=$2, updated_at=now() where container_id=$1',
        [row.container_id, body.retention]
      )
      const pruned = await pruneDeploymentHistory(client, s(row.container_id))
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.rollbackSettings.set',
        targetKind: 'container',
        targetId: s(row.container_id),
        detail: { retention: body.retention, prunedDeployments: pruned },
      })
      await client.query('commit')
      inTransaction = false
      return c.json({ data: { rollbackRetention: body.retention, prunedDeployments: pruned } })
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  })

  app.post(`${base}/:name/restart`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const mutation = await redeploy(c, 'RESTART', (spec) => spec, { action: 'container.restart' })
    const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
    return c.json({
      data: {
        container,
        deployment: mapDeployment(mutation.result, container.activeDeploymentId),
        revision: mutation.revision,
      },
    })
  })

  // Stop flips only the container status: the same deployment keeps
  // rendering with `stopped: true`, so volumes, secrets, hostnames,
  // public-port allocations and deployment history are all retained,
  // and start restores exactly that deployment.
  app.post(`${base}/:name/stop`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const mutation = await mutateContainer(c, 'CONTAINER_STOP', async (client, row) => {
      await assertStoppedStateCapability(client, cell)
      const id = s(row.container_id)
      const status = s(row.status)
      if (status === 'STOPPED')
        throw new OfControlError(
          409,
          'Container is already stopped',
          'OF_CONTAINER_ALREADY_STOPPED'
        )
      if (status !== 'ACTIVE')
        throw new OfControlError(
          409,
          `Container is ${status}; only an available container can be stopped`,
          'OF_CONTAINER_NOT_ACTIVE'
        )
      await client.query(
        `update plane_containers set status='STOPPED', updated_at=now() where container_id=$1`,
        [id]
      )
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.stop',
        targetKind: 'container',
        targetId: id,
        detail: {
          deploymentId: row.active_deployment_id == null ? null : s(row.active_deployment_id),
        },
      })
      return id
    })
    const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
    return c.json({ data: { container, revision: mutation.revision } })
  })

  app.post(`${base}/:name/start`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const mutation = await mutateContainer(c, 'CONTAINER_START', async (client, row) => {
      const id = s(row.container_id)
      if (s(row.status) !== 'STOPPED')
        throw new OfControlError(409, 'Container is not stopped', 'OF_CONTAINER_NOT_STOPPED')
      // Starting re-runs the retained active deployment without passing
      // the admission-time resolveImage path or the redeploy recheck —
      // re-prove its credential scope against the live credential before
      // the container flips back to ACTIVE (#915).
      await assertSpecCredentialScope(deps, client, team, row.spec as ContainerSpec | null)
      // Starting is a deployment boundary too: carry a legacy PostgreSQL
      // template spec to the current template command in the same
      // transaction, so the start that follows migrates its data volume.
      const currentSpec = row.spec as ContainerSpec | null
      const migration = currentSpec
        ? migrateTemplateSpec(row.template_id == null ? null : s(row.template_id), currentSpec)
        : null
      let deploymentId = row.active_deployment_id == null ? null : s(row.active_deployment_id)
      if (currentSpec && migration?.migrated) {
        await provisionMigratedPostgresTls(client, row, currentSpec, migration.spec)
        await assertDeployableSpec(client, row, migration.spec, team)
        const dep = await insertContainerDeployment(
          client,
          deps.secrets,
          id,
          migration.spec,
          'START',
          actorOf(c)
        )
        deploymentId = s(dep.deployment_id)
      }
      await client.query(
        `update plane_containers set status='ACTIVE', updated_at=now() where container_id=$1`,
        [id]
      )
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.start',
        targetKind: 'container',
        targetId: id,
        detail: {
          deploymentId,
          ...(migration?.migrated ? { templateSpecMigrated: 'postgres-application-role' } : {}),
        },
      })
      return id
    })
    const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
    return c.json({ data: { container, revision: mutation.revision } })
  })

  // Runner spools stdout/stderr per instance; cell-controller ships them into
  // plane_logs under worker id `ctr:<containerId>` (one boot id per instance).
  app.get(`${base}/:name/logs`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    // The owner is pinned to this container; a workerId query param is ignored.
    const q = parse(logQuery, numericLogQuery(c.req.query()))
    const row = await loadContainer(deps, team, cell, name)
    return c.json({ data: await listLogs(deps, cell, `ctr:${s(row.container_id)}`, q) })
  })

  // ------------------------------------------------------------ exec ops
  // Mediated read-only exec. The command is a fixed template, never a shell
  // string; output returns through the plane only after the cell-op ack is
  // verified against the strict bounded result shape.
  app.post(`${base}/:name/exec`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const body = parse(containerExecInput, await readJson(c))
    try {
      validateContainerExecCommand(body.command)
    } catch (error) {
      throw new OfControlError(400, error instanceof Error ? error.message : 'Invalid exec command')
    }
    await requireTeam(deps, team)
    const container = await loadContainer(deps, team, cell, name)
    if (s(container.status) === 'STOPPED')
      throw new OfControlError(
        409,
        'Container is stopped; start it before running exec',
        'OF_CONTAINER_STOPPED'
      )
    const capabilities = await cellCapabilities(deps, cell)
    if (capabilities?.containerExec !== true)
      throw cellCapabilityMissingError(cell, ['containerExec'], capabilities)
    const containerId = s(container.container_id)
    const timeoutMs = body.timeoutMs ?? CONTAINER_EXEC_DEFAULT_TIMEOUT_MS
    const execId = newExecId()
    const opId = randomUUID()
    const command = body.command
    const payload = {
      execId,
      tenant: team,
      containerId,
      ...(body.replica === undefined ? {} : { replica: body.replica }),
      command,
      timeoutMs,
    }
    const client = await deps.pool.connect()
    let created: Row
    try {
      await client.query('begin')
      await containerLock(team, cell, name)(client)
      await assertMemberContainerDeployGrant(client, c, team, deps)
      // The cell-wide count is only meaningful serialized against every
      // other admission on the cell: without this lock two concurrent execs
      // on different containers both count 31/32 and both admit (#891).
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [
        `plane-container-execs:${cell}`,
      ])
      await expireContainerExecs(client)
      const [active] = await rows(
        client,
        `select count(*) filter (where container_id=$1)::int as per_container,
                count(*)::int as per_cell,
                count(*) filter (where team_id=$3)::int as per_team
           from plane_container_execs
          where cluster_id=$2 and status in ('PENDING','RUNNING')`,
        [containerId, cell, team]
      )
      if (Number(active?.per_container ?? 0) >= CONTAINER_EXEC_MAX_ACTIVE_PER_CONTAINER)
        throw new OfControlError(
          409,
          'Too many exec operations are already active for this container',
          'OF_CONTAINER_EXEC_BUSY'
        )
      if (Number(active?.per_cell ?? 0) >= CONTAINER_EXEC_MAX_ACTIVE_PER_CELL)
        throw new OfControlError(
          409,
          'Too many exec operations are already active on this cell',
          'OF_CONTAINER_EXEC_BUSY'
        )
      if (Number(active?.per_team ?? 0) >= CONTAINER_EXEC_MAX_ACTIVE_PER_TEAM_PER_CELL)
        throw new OfControlError(
          409,
          'Too many exec operations are already active for this team on this cell',
          'OF_CONTAINER_EXEC_BUSY'
        )
      await client.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
         values ($1,$2,null,$3,$4,$5,now() + make_interval(secs => $6::double precision / 1000))`,
        [
          opId,
          cell,
          containerId,
          CONTAINER_EXEC_OP_KIND,
          payload,
          timeoutMs + CONTAINER_EXEC_OP_SLACK_MS,
        ]
      )
      const inserted = await rows(
        client,
        `insert into plane_container_execs
           (id, op_id, team_id, cluster_id, container_id, container_name, command, replica, timeout_ms, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
        [
          execId,
          opId,
          team,
          cell,
          containerId,
          name,
          JSON.stringify(command),
          body.replica ?? null,
          timeoutMs,
          actorOf(c),
        ]
      )
      created = inserted[0]!
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.exec',
        targetKind: 'container',
        targetId: containerId,
        detail: {
          execId,
          opId,
          command,
          replica: body.replica ?? null,
          timeoutMs,
        },
      })
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    return c.json({ data: { exec: mapContainerExec(created!) } }, 202)
  })

  app.get(`${base}/:name/exec`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const container = await loadContainer(deps, team, cell, name)
    await expireContainerExecs(deps.pool)
    const list = await rows(
      deps,
      `select id, op_id, container_id, container_name, command, replica, timeout_ms, status,
              error, created_by, created_at, started_at, finished_at
         from plane_container_execs
        where container_id=$1 and created_by is distinct from 'system:container-migration-driver'
        order by created_at desc, id desc limit 51`,
      [s(container.container_id)]
    )
    const truncated = list.length > 50
    const page = truncated ? list.slice(0, 50) : list
    return c.json({ data: { execs: page.map(mapContainerExecSummary), truncated } })
  })

  app.get(`${base}/:name/exec/:execId`, async (c) => {
    const { cellId: cell, teamId: team, name, execId } = c.req.param()
    const container = await loadContainer(deps, team, cell, name)
    await expireContainerExecs(deps.pool)
    const row = await loadContainerExec(deps, s(container.container_id), execId)
    return c.json({ data: { exec: mapContainerExec(row) } })
  })

  // ------------------------------------------------------------------ vars
  app.get(`${base}/:name/vars`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const env = (row.spec as ContainerSpec | null)?.env ?? []
    return c.json({
      data: {
        vars: [...env]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((e) => ({ key: e.name, value: e.value })),
      },
    })
  })

  app.put(`${base}/:name/vars`, async (c) => {
    const body = parse(containerEnvBatchInput, await readJson(c))
    const keys = new Set(body.entries.map((entry) => entry.key))
    const mutation = await redeploy(
      c,
      'CONFIG',
      async (spec, client, row) => {
        await removeStackValueRefs(client, s(row.container_id), 'env', [...keys])
        return {
          ...spec,
          env: [
            ...spec.env.filter((e) => !keys.has(e.name)),
            ...body.entries.map((entry) => ({ name: entry.key, value: entry.value })),
          ],
        }
      },
      { action: 'container.vars.set', detail: () => ({ keys: [...keys] }) }
    )
    return c.json({ data: { keys: [...keys], revision: mutation.revision } })
  })

  app.put(`${base}/:name/vars/:key`, async (c) => {
    const k = parse(envName, c.req.param('key'))
    const body = parse(containerVarValueInput, await readJson(c))
    const mutation = await redeploy(
      c,
      'CONFIG',
      async (spec, client, row) => {
        await removeStackValueRefs(client, s(row.container_id), 'env', [k])
        return {
          ...spec,
          env: [...spec.env.filter((e) => e.name !== k), { name: k, value: body.value }],
        }
      },
      { action: 'container.vars.set', detail: () => ({ key: k }) }
    )
    return c.json({ data: { key: k, value: body.value, revision: mutation.revision } })
  })

  app.delete(`${base}/:name/vars/:key`, async (c) => {
    const k = c.req.param('key')
    const mutation = await redeploy(
      c,
      'CONFIG',
      async (spec, client, row) => {
        await removeStackValueRefs(client, s(row.container_id), 'env', [k])
        return { ...spec, env: spec.env.filter((e) => e.name !== k) }
      },
      { action: 'container.vars.delete', detail: () => ({ key: k }) }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  // --------------------------------------------------------------- secrets
  app.get(`${base}/:name/secrets`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const keys = await secretKeys(deps, s(row.container_id))
    return c.json({ data: { keys: keys.map((x) => s(x.key)) } })
  })

  app.get(`${base}/:name/postgres-tls-ca`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    if (s(row.template_id) !== 'postgres') throw notFound()
    const secretNames = (await secretKeys(deps, s(row.container_id))).map((secret) => s(secret.key))
    if (
      !hasPostgresTlsSecretFiles(secretNames) ||
      !postgresCommandUsesTlsSecretFiles((row.spec as ContainerSpec | null)?.command)
    )
      throw notFound()
    const [ca] = await rows(
      deps,
      `select certificate_pem from plane_postgres_tls_ca where id='default'`
    )
    if (!ca) throw notFound()
    c.header('cache-control', 'no-store')
    return c.json({
      data: {
        fileName: POSTGRES_TLS_CA_FILENAME,
        pem: s(ca.certificate_pem),
      },
    })
  })

  app.post(`${base}/:name/secrets/:key/reveal`, async (c) => {
    const { cellId: cell, teamId: team, name, key } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const templateId = row.template_id == null ? null : s(row.template_id)
    const template = templateId ? containerTemplate(templateId) : undefined
    const spec = row.spec as ContainerSpec | null
    const id = s(row.container_id)
    const secretRows = await secretKeys(deps, id)
    const secretNames = secretRows.map((secret) => s(secret.key))
    const passwordKey = template
      ? templatePasswordEnv(template.id, spec ?? { env: [] }, secretNames)
      : null
    if (!template || key !== passwordKey) throw notFound()
    const [secret] = await rows(
      deps,
      'select value from plane_container_secrets where container_id=$1 and key=$2',
      [row.container_id, key]
    )
    if (!secret) throw notFound()
    const runtime = await containerRuntimeOf(deps, [id])
    const ports = await publicPortsOf(deps, [id])
    const pool = publicTcpCapabilityOf(await cellCapabilities(deps, cell))
    const mappedPorts = (ports.get(id) ?? []).map((port) =>
      mapPublicPort(port, pool, runtime.get(id) ?? null)
    )
    // Reveal hands the plaintext to the caller: re-prove the deploy grant
    // immediately before decrypting instead of trusting admission alone.
    await assertMemberContainerDeployGrant(deps, c, team, deps)
    const value = deps.secrets.decrypt(
      s(secret.value),
      secretContexts.containerSecret(s(row.container_id), key)
    )
    await recordAudit(
      c,
      {
        action: 'container.secret.reveal',
        teamId: team,
        resourceKind: 'container',
        resourceId: id,
        details: { containerName: name, secretName: key },
      },
      deps.pool
    )
    c.header('cache-control', 'no-store')
    return c.json({
      data: {
        name: key,
        value,
        connection: spec
          ? templateConnectionOf(template.id, name, spec, mappedPorts, value, secretNames)
          : null,
      },
    })
  })

  app.put(`${base}/:name/secrets`, async (c) => {
    const body = parse(containerSecretBatchInput, await readJson(c))
    const mutation = await redeploy(
      c,
      'SECRETS',
      async (spec, client, row) => {
        for (const entry of body.entries) {
          assertSecretNotPlatformManaged(spec, row, entry.key)
          await client.query(
            `insert into plane_container_secrets (container_id, key, value, as_file) values ($1,$2,$3,$4)
             on conflict (container_id, key) do update
               set value=excluded.value, as_file=excluded.as_file, updated_at=now()`,
            [
              row.container_id,
              entry.key,
              deps.secrets.encrypt(
                entry.value,
                secretContexts.containerSecret(s(row.container_id), entry.key)
              ),
              entry.asFile === true,
            ]
          )
        }
        await removeStackValueRefs(
          client,
          s(row.container_id),
          'secret',
          body.entries.map((entry) => entry.key)
        )
        return spec
      },
      {
        action: 'container.secrets.set',
        detail: () => ({ keys: body.entries.map((entry) => entry.key) }),
      }
    )
    return c.json({
      data: { keys: body.entries.map((entry) => entry.key), revision: mutation.revision },
    })
  })

  app.put(`${base}/:name/secrets/:key`, async (c) => {
    const k = parse(envName, c.req.param('key'))
    const body = parse(containerSecretValueInput, await readJson(c))
    const mutation = await redeploy(
      c,
      'SECRETS',
      async (spec, client, row) => {
        assertSecretNotPlatformManaged(spec, row, k)
        await client.query(
          `insert into plane_container_secrets (container_id, key, value, as_file) values ($1,$2,$3,$4)
           on conflict (container_id, key) do update
             set value=excluded.value, as_file=excluded.as_file, updated_at=now()`,
          [
            row.container_id,
            k,
            deps.secrets.encrypt(
              body.value,
              secretContexts.containerSecret(s(row.container_id), k)
            ),
            body.asFile === true,
          ]
        )
        await removeStackValueRefs(client, s(row.container_id), 'secret', [k])
        return spec
      },
      { action: 'container.secrets.set', detail: () => ({ keys: [k] }) }
    )
    return c.json({ data: { key: k, revision: mutation.revision } })
  })

  app.delete(`${base}/:name/secrets/:key`, async (c) => {
    const k = c.req.param('key')
    const mutation = await redeploy(
      c,
      'SECRETS',
      async (spec, client, row) => {
        assertSecretNotPlatformManaged(spec, row, k)
        await client.query('delete from plane_container_secrets where container_id=$1 and key=$2', [
          row.container_id,
          k,
        ])
        await removeStackValueRefs(client, s(row.container_id), 'secret', [k])
        return spec
      },
      { action: 'container.secrets.delete', detail: () => ({ keys: [k] }) }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  // --------------------------------------------------------------- domains
  app.get(`${base}/:name/domains`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const hosts = await hostnamesOf(deps, [s(row.container_id)])
    return c.json({
      data: {
        domains: (hosts.get(s(row.container_id)) ?? []).map((host) =>
          mapHostname(host, deps.tlsVerification?.intervalMs)
        ),
      },
    })
  })

  app.post(`${base}/:name/domains`, async (c) => {
    const team = c.req.param('teamId')
    const body = parse(domainEntry, await readJson(c))
    const host = customHost(body.hostname)
    const retryAfter = customDomainBindLimiter.take(team)
    if (retryAfter > 0) {
      return c.json(
        {
          data: null,
          error: {
            code: CUSTOM_DOMAIN_RATE_LIMIT_CODE,
            message: 'Too many custom domain requests for this team; try again later',
          },
        },
        429,
        { 'Retry-After': String(retryAfter) }
      )
    }
    const mutation = await mutateContainer(c, 'CONFIG', async (client, row) => {
      const id = s(row.container_id)
      const spec = row.spec as ContainerSpec
      if (!spec.ports.some((p) => p.name === body.portName && p.protocol === 'http'))
        throw new OfControlError(
          400,
          `Invalid request: portName '${body.portName}' must name an http port`
        )
      // Under the container lock (taken by mutateContainer): enforce the
      // per-container and per-team custom-domain budgets before any row is
      // allocated, so the incremental route cannot outgrow the create cap.
      await assertCanBindCustomDomain(client, team, id, host)
      let claim
      try {
        claim = await claimHostname(client, {
          containerId: id,
          containerPort: body.portName,
          hostname: host,
          kind: 'CUSTOM',
          status: 'PENDING',
        })
      } catch (error) {
        // Same preemption contract as worker hostnames: an unverified custom
        // pending claim is squatting collateral, not ownership. The caller
        // receives its own challenge; whoever proves the TXT record first
        // verifies. Verified or managed occupancy keeps the refusal.
        const taken = error instanceof OfControlError && error.errorCode === 'OF_HOSTNAME_TAKEN'
        if (!taken || !(await hostnameSquattableByOthers(client, host))) throw error
        const challenge = await issueHostnameChallenge(client, {
          hostname: host,
          containerId: id,
          containerPort: body.portName,
          token: randomBytes(24).toString('base64url'),
        })
        await writeAudit(client, c, {
          teamId: team,
          action: 'container.domain.bind',
          targetKind: 'container',
          targetId: id,
          detail: { hostname: host, portName: body.portName },
        })
        return {
          status: 'PENDING' as const,
          preemption: true,
          verification: {
            name: `_openflare.${host}`,
            value: challenge.token,
            expiresAt:
              challenge.expiresAt instanceof Date
                ? challenge.expiresAt.toISOString()
                : String(challenge.expiresAt),
          },
        }
      }
      const verification =
        claim.status === 'VERIFIED' ? null : await issueChallenge(client, claim.id)
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.domain.bind',
        targetKind: 'container',
        targetId: id,
        detail: { hostname: host, portName: body.portName },
      })
      return { status: claim.status, ...(verification ? { verification } : {}) }
    })
    return c.json(
      {
        data: {
          hostname: host,
          portName: body.portName,
          ...mutation.result,
          ...(await configureCloudflareDns(
            c,
            deps,
            team,
            host,
            mutation.result.verification?.value,
            defaultHostnameFor(deps, c.req.param('name'))
          )),
          revision: mutation.revision,
        },
      },
      201
    )
  })

  /** Additive to the contract: TXT verification of a custom domain, same
   * challenge as worker hostnames (`_openflare.<host>`). */
  app.post(`${base}/:name/domains/:hostname/verify`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const host = normalizeHostname(c.req.param('hostname'))
    const row = await loadContainer(deps, team, cell, name)
    const [challenge] = await rows(
      deps,
      `select id, verification_token, team_id from plane_hostnames
        where container_id=$1 and hostname=$2 and kind='CUSTOM' and verification_expires_at > now()`,
      [row.container_id, host]
    )
    // No claim of our own — a preemption challenge issued while another
    // claimant squats the pending row proves the same DNS control.
    let preemptionToken: string | null = null
    if (!challenge?.verification_token) {
      const [row2] = await rows(
        deps,
        `select token from plane_hostname_challenges
           where hostname=$1 and container_id=$2 and expires_at > now()`,
        [host, row.container_id]
      )
      preemptionToken = (row2?.token as string | undefined) ?? null
      if (!preemptionToken)
        throw new OfControlError(409, 'Attach this hostname to request a current TXT record')
    }
    const expectedToken = (challenge?.verification_token as string | undefined) ?? preemptionToken
    if (!expectedToken)
      throw new OfControlError(409, 'Attach this hostname to request a current TXT record')
    let records: string[][]
    try {
      const txtName = `_openflare.${host}`
      records = deps.resolveHostnameTxt
        ? await deps.resolveHostnameTxt(txtName)
        : await new Resolver({ timeout: 2000, tries: 2 }).resolveTxt(txtName)
    } catch {
      throw new OfControlError(409, 'TXT record unavailable. Check DNS and retry.')
    }
    if (!records.some((r) => r.join('') === expectedToken))
      throw new OfControlError(409, 'TXT record does not match')
    const mutation = await mutateContainer(c, 'CONFIG', async (client, locked) => {
      if (!challenge) {
        // A preempting challenger becomes routable here too, so the release
        // cooldown bites before the squatting claim is replaced.
        await assertReleaseCooldownClear(client, host, team)
        const won = await preemptHostnameClaim(client, {
          hostname: host,
          containerId: s(locked.container_id),
          token: expectedToken,
        })
        if (!won) throw new OfControlError(409, 'Verification changed. Refresh the hostname.')
        return
      }
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `plane-hostname:${host}`,
      ])
      // The claim was PENDING at insert, so it never faced the release
      // cooldown: becoming routable is the moment the window must bite.
      await assertReleaseCooldownClear(client, host, (challenge.team_id as string | null) ?? null)
      const updated = await client.query(
        `update plane_hostnames set status='VERIFIED', verified_at=now(), last_checked_at=now(),
                verification_error=null, verification_token=null, verification_expires_at=null,
                tls_status=null, tls_error=null, tls_error_kind=null, tls_checked_at=null, cert_expires_at=null,
        tls_action_required=false, tls_next_retry_at=null
          where id=$1 and container_id=$2 and verification_token=$3 and verification_expires_at > now()`,
        [challenge.id, locked.container_id, challenge.verification_token]
      )
      if (!updated.rowCount)
        throw new OfControlError(409, 'Verification changed. Refresh the hostname.')
      await client.query('delete from plane_hostname_challenges where hostname=$1', [host])
    })
    return c.json({ data: { hostname: host, status: 'VERIFIED', revision: mutation.revision } })
  })

  /**
   * One-click DNS setup for a pending custom hostname on a standalone
   * container. This is the same discovery, template check and signed apply
   * URL as the worker route: every non-actionable outcome is a normal
   * `supported: false` answer and the manual TXT/CNAME instructions remain
   * the fallback. Registered under both container hostname paths — `domains`
   * follows the existing container verify/tls-check routes, while
   * `hostnames` mirrors the worker route naming.
   */
  const domainConnectForContainer = async (c: Context) => {
    const {
      cellId: cell,
      teamId: team,
      name,
      hostname: rawHostname,
    } = c.req.param() as { cellId: string; teamId: string; name: string; hostname: string }
    const host = normalizeHostname(rawHostname)
    // loadContainer pins the container to this team and cell, so a hostname
    // on another cell or in another team answers 404 before any lookup runs.
    const container = await loadContainer(deps, team, cell, name)
    let [hostnameRow] = await rows(
      deps,
      `select verification_token, verification_expires_at from plane_hostnames
         where container_id=$1 and hostname=$2 and kind='CUSTOM'`,
      [container.container_id, host]
    )
    if (!hostnameRow) {
      const [challenge] = await hostnamePreemptionChallenges(deps.pool, {
        containerId: s(container.container_id),
        hostname: host,
        includeExpired: true,
      })
      hostnameRow = challenge
        ? {
            verification_token: challenge.token,
            verification_expires_at: challenge.expiresAt,
          }
        : undefined
    }
    if (!hostnameRow) throw new OfControlError(404, 'Hostname not found', 'OF_HOSTNAME_NOT_FOUND')
    if (!deps.domainConnect) {
      return c.json({ data: { supported: false, reason: 'not_configured' } })
    }
    const cnameTarget = defaultHostnameFor(deps, name)
    if (!cnameTarget) {
      return c.json({ data: { supported: false, reason: 'no_cname_target' } })
    }
    const token =
      typeof hostnameRow.verification_token === 'string' ? hostnameRow.verification_token : null
    const expiresAt = hostnameRow.verification_expires_at
    const expiresMs =
      expiresAt instanceof Date
        ? expiresAt.getTime()
        : typeof expiresAt === 'string'
          ? Date.parse(expiresAt)
          : Number.NaN
    if (!token || !Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      return c.json({ data: { supported: false, reason: 'verification_expired' } })
    }
    const offer = await domainConnectOffer({
      hostname: host,
      verificationToken: token,
      cnameTarget,
      config: deps.domainConnect.config,
      ...(deps.resolveHostnameTxt ? { resolveTxt: deps.resolveHostnameTxt } : {}),
      ...(deps.domainConnect.http ? { http: deps.domainConnect.http } : {}),
    })
    return c.json({ data: offer })
  }
  app.get(`${base}/:name/domains/:hostname/domain-connect`, domainConnectForContainer)
  app.get(`${base}/:name/hostnames/:hostname/domain-connect`, domainConnectForContainer)

  /** Manual retry for a container custom hostname. This is the same
   * probe+persist pipeline as the worker endpoint and the sweep, including the
   * per-host issuance lock. */
  app.post(`${base}/:name/domains/:hostname/tls-check`, async (c) => {
    const tls = deps.tlsVerification
    if (!tls) {
      throw new OfControlError(
        503,
        'TLS verification is not configured on this plane',
        'OF_TLS_PROBE_NOT_CONFIGURED'
      )
    }
    const host = normalizeHostname(c.req.param('hostname'))
    const container = await loadContainer(
      deps,
      c.req.param('teamId'),
      c.req.param('cellId'),
      c.req.param('name')
    )
    const [row] = await rows(
      deps,
      `select id, hostname, kind, status, verified_at, tls_status, tls_error, tls_error_kind,
         tls_checked_at, cert_expires_at, tls_action_required, tls_next_retry_at, route_enabled, team_id
         from plane_hostnames where container_id=$1 and hostname=$2`,
      [container.container_id, host]
    )
    if (!row) throw new OfControlError(404, 'Hostname not found', 'OF_HOSTNAME_NOT_FOUND')
    if (row.kind !== 'CUSTOM')
      throw new OfControlError(
        409,
        'Managed hostnames use the platform wildcard certificate — there is no per-hostname TLS lifecycle to check'
      )
    if (row.status !== 'VERIFIED')
      throw new OfControlError(
        409,
        'Verify DNS ownership first — the edge never routes unverified hostnames, so there is nothing to probe'
      )
    if (row.route_enabled === false)
      throw new OfControlError(
        409,
        'Enable the hostname route first — the edge does not serve disabled routes, so there is nothing to probe'
      )
    const data = await runManualTlsCheck(
      {
        pool: deps.pool,
        probe: tls.probe,
        probeConfig: tls.probeConfig,
        pendingWindowMs: tls.pendingWindowMs,
        intervalMs: tls.intervalMs,
        limiter: tls.limiter,
      },
      row
    )
    return c.json({ data })
  })

  app.delete(`${base}/:name/domains/:hostname`, async (c) => {
    const team = c.req.param('teamId')
    const host = normalizeHostname(c.req.param('hostname'))
    const mutation = await mutateContainer(c, 'CONFIG', async (client, row) => {
      const deleted = await client.query(
        'delete from plane_hostnames where container_id=$1 and hostname=$2',
        [row.container_id, host]
      )
      const deletedChallenge = await client.query(
        'delete from plane_hostname_challenges where container_id=$1 and hostname=$2',
        [row.container_id, host]
      )
      if (!deleted.rowCount && !deletedChallenge.rowCount)
        throw new OfControlError(404, 'Hostname not found', 'OF_HOSTNAME_NOT_FOUND')
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.domain.unbind',
        targetKind: 'container',
        targetId: s(row.container_id),
        detail: { hostname: host },
      })
    })
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  // --------------------------------------------------------------- volumes
  app.get(`${base}/:name/volumes`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const spec = row.spec as ContainerSpec | null
    const list = await rows(
      deps,
      `select volume_id, name, size_gb, created_at, used_bytes, used_bytes_at
         from plane_container_volumes
        where container_id=$1 and deleted_at is null order by name`,
      [row.container_id]
    )
    return c.json({
      data: {
        volumes: list.map((v) => {
          const mount = spec?.volumes.find((m) => m.name === v.name)
          return {
            volumeId: s(v.volume_id),
            name: s(v.name),
            sizeGb: Number(v.size_gb),
            mountPath: mount?.mountPath ?? null,
            readOnly: mount?.readOnly === true,
            createdAt: iso(v.created_at),
            usedBytes: v.used_bytes == null ? null : Number(v.used_bytes),
            usedBytesAt: v.used_bytes_at == null ? null : iso(v.used_bytes_at),
          }
        }),
      },
    })
  })

  // --------------------------------------------------------------- metrics
  // Instances are summed unless `instance` narrows to one. `instances` comes
  // from a by-instance query over the same window: the store cannot list
  // label values.
  app.get(`${base}/:name/metrics`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const row = await loadContainer(deps, team, cell, name)
    const q = parse(metricsQuery, numericMetricsQuery(c.req.query()))
    const to = q.to ?? Date.now()
    const from = q.from ?? to - DAY_MS
    if (from >= to) throw new OfControlError(400, 'Invalid request: from must be before to')
    if (to - from > MAX_METRICS_SPAN_MS) {
      throw new OfControlError(400, 'Invalid request: time range is limited to 365 days')
    }
    const containerId = s(row.container_id)
    // Cell-scoped like the route: while a container moves between cells both
    // cells report it under the same id, and summing them double-counts.
    const scope = { container_id: containerId, team_id: team, cell: s(row.cluster_id) }
    const window = { from, to, ...(q.step ? { step: q.step } : {}) }
    const stepMs = deps.metrics.stepFor('container', from, to, q.step)

    const byInstance = deps.metrics.query('container', {
      metric: 'memory_bytes',
      match: scope,
      ...window,
      groupBy: ['instance'],
    })
    const instances = [
      ...new Set(byInstance.map((x) => x.labels.instance).filter((i): i is string => !!i)),
    ].sort()

    const match = q.instance ? { ...scope, instance: q.instance } : scope
    const stored = deps.metrics.query('container', {
      metric: ['cpu_seconds', ...CONTAINER_METRICS],
      match,
      ...window,
      groupBy: [],
    })
    const cpu = stored.find((x) => x.metric === 'cpu_seconds')
    const series: Series[] = [
      ...(cpu
        ? [
            {
              metric: 'cpu_cores',
              labels: cpu.labels,
              points: cpu.points.map((p) => ({
                t: p.t,
                v: p.v === null ? null : p.v / (stepMs / 1000),
              })),
            },
          ]
        : []),
      ...CONTAINER_METRICS.flatMap((m) => stored.filter((x) => x.metric === m)),
    ]
    return c.json({
      data: {
        instances: q.instance ? instances.filter((i) => i === q.instance) : instances,
        series,
      },
    })
  })

  // --------------------------------------------------------- public ports
  /** Refuse unless the cell serves public TCP; returns its pool. */
  async function requirePublicTcpPool(db: Db, cell: string): Promise<OfPublicTcpCapability> {
    const capabilities = await cellCapabilities(db, cell)
    const pool = publicTcpCapabilityOf(capabilities)
    if (!pool)
      throw cellCapabilityMissingError(cell, ['standaloneContainersPublicTcp'], capabilities)
    return pool
  }

  async function activePublicPort(client: Db, containerId: string, portName: string) {
    const [row] = await rows(
      client,
      `select * from plane_container_public_ports
        where container_id=$1 and port_name=$2 and released_at is null`,
      [containerId, portName]
    )
    return row ?? null
  }

  app.get(`${base}/:name/public-ports`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const container = await viewOf(deps, team, cell, name, deps.tlsVerification?.intervalMs)
    return c.json({ data: { publicPorts: container.publicPorts } })
  })

  app.post(`${base}/:name/public-ports`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const body = parsePublicPortInput(exposePublicPortInput, await readJson(c))
    assertInternetConfirmed(body.allowCidrs, body.confirmOpenToInternet)
    const mutation = await mutateContainer(c, 'CONFIG', async (client, row) => {
      const id = s(row.container_id)
      const pool = await requirePublicTcpPool(client, cell)
      const spec = row.spec as ContainerSpec
      if (!tcpPortNames(spec).has(body.portName))
        throw new OfControlError(
          400,
          `Invalid request: portName '${body.portName}' must name a tcp port`
        )
      assertHintSupported(
        row,
        body.portName,
        body.showUnverifiedConnection,
        (await secretKeys(client, id)).map((secret) => s(secret.key))
      )
      if (await activePublicPort(client, id, body.portName))
        throw new OfControlError(
          409,
          `Port '${body.portName}' is already exposed`,
          'OF_PUBLIC_PORT_EXISTS'
        )
      // Serialize allocation per cell (the unique index is the backstop).
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [
        `plane-public-ports:${cell}`,
      ])
      const [counts] = await rows(
        client,
        `select count(*) filter (where container_id=$2)::int as per_container,
                count(*) filter (where team_id=$3)::int as per_team
           from plane_container_public_ports
          where cluster_id=$1 and released_at is null`,
        [cell, id, team]
      )
      if (Number(counts?.per_container ?? 0) >= MAX_PUBLIC_PORTS_PER_CONTAINER)
        throw new OfControlError(
          409,
          `A container may expose at most ${MAX_PUBLIC_PORTS_PER_CONTAINER} public ports`,
          'OF_PUBLIC_PORT_LIMIT'
        )
      if (Number(counts?.per_team ?? 0) >= MAX_PUBLIC_PORTS_PER_TEAM_PER_CELL)
        throw new OfControlError(
          409,
          `A team may expose at most ${MAX_PUBLIC_PORTS_PER_TEAM_PER_CELL} public ports per cell`,
          'OF_PUBLIC_PORT_LIMIT'
        )
      const [free] = await rows(
        client,
        `select g.p as host_port from generate_series($2::int, $3::int) as g(p)
          where not exists (
            select 1 from plane_container_public_ports pp
             where pp.cluster_id=$1 and pp.host_port=g.p
               and (pp.released_at is null or pp.reusable_after > now()))
          order by g.p limit 1`,
        [cell, pool.portRange[0], pool.portRange[1]]
      )
      if (!free)
        throw new OfControlError(
          409,
          "No free public port left in this cell's pool",
          'OF_PUBLIC_PORT_POOL_EXHAUSTED'
        )
      const hostPort = Number(free.host_port)
      const [inserted] = await rows(
        client,
        `insert into plane_container_public_ports
           (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs, created_by, show_unverified_connection)
         values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
        [
          cell,
          team,
          id,
          body.portName,
          hostPort,
          JSON.stringify(body.allowCidrs),
          actorOf(c),
          body.showUnverifiedConnection ?? false,
        ]
      )
      const openToInternet = body.allowCidrs.some(cidrIsAnyAddress)
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.publicPort.expose',
        targetKind: 'container',
        targetId: id,
        detail: {
          name,
          portName: body.portName,
          hostPort,
          allowCidrs: body.allowCidrs,
          showUnverifiedConnection: body.showUnverifiedConnection ?? false,
          ...(openToInternet ? { openToInternet: true } : {}),
        },
      })
      return mapPublicPort(inserted!, pool, null)
    })
    return c.json({ data: { publicPort: mutation.result, revision: mutation.revision } }, 201)
  })

  app.patch(`${base}/:name/public-ports/:portName`, async (c) => {
    const { cellId: cell, teamId: team, name, portName } = c.req.param()
    const body = parsePublicPortInput(updatePublicPortInput, await readJson(c))
    assertInternetConfirmed(body.allowCidrs, body.confirmOpenToInternet)
    const mutation = await mutateContainer(c, 'CONFIG', async (client, row) => {
      const id = s(row.container_id)
      const current = await activePublicPort(client, id, portName)
      if (!current)
        throw new OfControlError(
          404,
          `Port '${portName}' is not exposed`,
          'OF_PUBLIC_PORT_NOT_FOUND'
        )
      assertHintSupported(
        row,
        portName,
        body.showUnverifiedConnection,
        (await secretKeys(client, id)).map((secret) => s(secret.key))
      )
      const [updated] = await rows(
        client,
        `update plane_container_public_ports set allow_cidrs=$2, show_unverified_connection=coalesce($3,show_unverified_connection), updated_at=now()
          where id=$1 returning *`,
        [current.id, JSON.stringify(body.allowCidrs), body.showUnverifiedConnection ?? null]
      )
      const openToInternet = body.allowCidrs.some(cidrIsAnyAddress)
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.publicPort.update',
        targetKind: 'container',
        targetId: id,
        detail: {
          name,
          portName,
          hostPort: Number(current.host_port),
          previousAllowCidrs: current.allow_cidrs,
          allowCidrs: body.allowCidrs,
          showUnverifiedConnection: updated!.show_unverified_connection,
          ...(openToInternet ? { openToInternet: true } : {}),
        },
      })
      return mapPublicPort(
        updated!,
        publicTcpCapabilityOf(await cellCapabilities(client, cell)),
        null
      )
    })
    return c.json({ data: { publicPort: mutation.result, revision: mutation.revision } })
  })

  app.delete(`${base}/:name/public-ports/:portName`, async (c) => {
    const { teamId: team, name, portName } = c.req.param()
    const mutation = await mutateContainer(c, 'CONFIG', async (client, row) => {
      const id = s(row.container_id)
      const released = await releasePublicPorts(client, id, portName)
      if (released.length === 0)
        throw new OfControlError(
          404,
          `Port '${portName}' is not exposed`,
          'OF_PUBLIC_PORT_NOT_FOUND'
        )
      await writeAudit(client, c, {
        teamId: team,
        action: 'container.publicPort.unexpose',
        targetKind: 'container',
        targetId: id,
        detail: { name, portName, hostPort: Number(released[0]!.host_port) },
      })
      return null
    })
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  // ---------------------------------------------------------------- delete
  app.delete(`${base}/:name`, async (c) => {
    const {
      cellId: cell,
      teamId: team,
      name,
    } = c.req.param() as {
      cellId: string
      teamId: string
      name: string
    }
    const purge = c.req.query('purgeVolumes') === '1' || c.req.query('purgeVolumes') === 'true'
    const mutation = await deleteStandaloneContainer(deps, c, { cell, team, name }, purge)
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })
}

/** Project hooks: counts, graph nodes/edges and the audit writer. Module
 * scope so building several apps (tests) never registers them twice. */
extraResourceCounters.push(async (db, column, id) => {
  const [row] = await rows(
    db,
    column === 'environment_id'
      ? 'select count(*)::int as n from plane_containers where environment_id=$1 and deleted_at is null'
      : `select count(*)::int as n from plane_containers c
           join plane_project_environments e using (environment_id)
          where e.project_id=$1 and c.deleted_at is null`,
    [id]
  )
  return Number(row?.n ?? 0)
})

graphContributors.push(async (db, environmentId) => {
  const ctrs = await rows(
    db,
    `select c.container_id, c.name, c.cluster_id, c.team_id, c.active_deployment_id, c.status,
            member.service_key, member.primary_service, member.depends_on,
            stack.stack_id, stack.source_kind, stack.source
       from plane_containers c
       left join plane_container_stack_members member on member.container_id=c.container_id
       left join plane_container_stacks stack on stack.stack_id=member.stack_id
      where c.environment_id=$1 and c.deleted_at is null order by c.name`,
    [environmentId]
  )
  const workers = await rows(
    db,
    `select w.name, w.team_id, coalesce(v.row->'bindings','[]'::jsonb) as bindings
       from plane_workers w
       left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.environment_id=$1`,
    [environmentId]
  )
  const byId = new Map(ctrs.map((x) => [workerId(s(x.team_id), s(x.name)), s(x.name)]))
  const edges = workers.flatMap((w) =>
    ((w.bindings as Array<Record<string, unknown>> | null) ?? [])
      .filter(
        (b) => b.type === 'SERVICE' && typeof b.resourceId === 'string' && byId.has(b.resourceId)
      )
      .map((b) => ({
        from: `worker:${s(w.name)}`,
        to: `container:${byId.get(b.resourceId as string)!}`,
        kind: 'containerService' as const,
        binding: s(b.name),
      }))
  )
  return {
    nodes: ctrs.map((x) => ({
      kind: 'container' as const,
      id: s(x.container_id),
      name: s(x.name),
      cellId: s(x.cluster_id),
      status: s(x.status),
      activeDeploymentId: x.active_deployment_id == null ? null : s(x.active_deployment_id),
      stack:
        x.stack_id == null
          ? null
          : {
              id: s(x.stack_id),
              sourceKind: s(x.source_kind),
              source: s(x.source),
              serviceKey: s(x.service_key),
              primary: x.primary_service === true,
              dependsOn: Array.isArray(x.depends_on) ? x.depends_on.map((dep) => s(dep)) : [],
            },
    })),
    edges,
  }
})

projectAudit.write = async (db, event, c) => writeAudit(db, c, event)
