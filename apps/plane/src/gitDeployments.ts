import { readBuildEnvironment, type BuildVariable } from './gitBuildEnvironment.js'
import type { SecretsCipher } from './secretsCipher.js'
import type { GitProviderId, GitWebhookEvent } from './gitProviders/types.js'
/**
 * Durable model and queue semantics for managed GitHub push deployments.
 *
 * The plane owns intent and ordering only. Execution (clone/build/upload) is
 * delegated to a trusted runner through the internal API; untrusted build
 * containers never see these rows or credentials.
 */
import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  OfControlError,
  routeChangedFiles,
  type ChangedFilesRoute,
  type ChangedFilesServiceRoute,
} from 'openflare-control'
import { enqueueDeploymentCommitStatus } from './gitCommitStatuses.js'
import { enqueueNotification } from './notifications/outbox.js'

export const GIT_DEPLOYMENT_STATUSES = [
  'QUEUED',
  'CLONING',
  'BUILDING',
  'UPLOADING',
  'DEPLOYING',
  'VERIFYING',
  'SUCCEEDED',
  'FAILED',
  'SUPERSEDED',
  'CANCELED',
  'SKIPPED',
] as const
export type GitDeploymentStatus = (typeof GIT_DEPLOYMENT_STATUSES)[number]

export const GIT_DEPLOYMENT_PROGRESS_STATUSES = [
  'CLONING',
  'BUILDING',
  'UPLOADING',
  'DEPLOYING',
  'VERIFYING',
] as const
export type GitDeploymentProgressStatus = (typeof GIT_DEPLOYMENT_PROGRESS_STATUSES)[number]

export const TERMINAL_GIT_DEPLOYMENT_STATUSES = [
  'SUCCEEDED',
  'FAILED',
  'SUPERSEDED',
  'CANCELED',
  'SKIPPED',
] as const

/** Default lease covers the runner's default ten-minute build with headroom. */
export const DEFAULT_GIT_DEPLOYMENT_LEASE_MS = 15 * 60_000
/**
 * A crashed clone/build attempt may be retried because those phases are local
 * to the trusted runner. Later phases are failed instead of re-executed.
 */
export const GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS = 3

export function normalizeGitDeploymentLeaseMs(
  value: number | undefined,
  name = 'gitRunnerLeaseMs'
): number {
  const leaseMs = value ?? DEFAULT_GIT_DEPLOYMENT_LEASE_MS
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 6 * 60 * 60_000) {
    throw new Error(`${name} must be an integer between 30000 and 21600000`)
  }
  return leaseMs
}

const hasControlCharacters = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

const TRANSITIONS: Record<GitDeploymentStatus, readonly GitDeploymentStatus[]> = {
  QUEUED: ['CLONING', 'FAILED', 'SUPERSEDED', 'CANCELED'],
  CLONING: ['BUILDING', 'FAILED', 'CANCELED'],
  BUILDING: ['UPLOADING', 'FAILED', 'CANCELED'],
  UPLOADING: ['DEPLOYING', 'FAILED', 'CANCELED'],
  // VERIFYING is deliberately absent here: the only writer of
  // DEPLOYING→VERIFYING is the atomic artifact-deploy fence, which performs
  // the transition inside its own activation/publication transaction. If the
  // runner-driven endpoint could enter VERIFYING, it could then complete with
  // fabricated coordinates — defeating the fence.
  DEPLOYING: ['FAILED', 'CANCELED'],
  // CANCELED is deliberately absent here: reaching VERIFYING is atomic proof
  // that activation committed, so an exact pre-activation cancellation can no
  // longer exist. Post-activation cancellation is an honest manual-review
  // failure instead.
  VERIFYING: ['SUCCEEDED', 'FAILED'],
  SUCCEEDED: [],
  FAILED: [],
  SUPERSEDED: [],
  CANCELED: [],
  SKIPPED: [],
}

export function canTransitionGitDeployment(
  from: GitDeploymentStatus,
  to: GitDeploymentStatus
): boolean {
  return TRANSITIONS[from].includes(to)
}

export const isTerminalGitDeploymentStatus = (status: GitDeploymentStatus): boolean =>
  (TERMINAL_GIT_DEPLOYMENT_STATUSES as readonly string[]).includes(status)

export type JsonObject = Record<string, unknown>
type SqlRow = Record<string, unknown>

export interface GitInstallationDto {
  installationId: string
  appId: string
  accountLogin: string
  accountType: string
  status: string
  privateKeySecretRef: string
  webhookSecretRef: string
  createdAt: string | null
  updatedAt: string | null
  bindings?: number
}

export interface GitRepositoryBindingDto {
  hasBuildEnvironment?: boolean
  bindingId: string
  provider: GitProviderId
  /** GitHub App installation (GitHub rows only). */
  installationId: string | null
  /** Forge connection (GitLab/Gitea rows only). */
  connectionId: string | null
  teamId: string
  cellId: string
  workerId: string
  workerName: string
  repositoryOwner: string
  repositoryName: string
  repository: string
  branch: string
  rootDirectory: string
  watchPaths: string[]
  installCommand: string | null
  buildCommand: string | null
  status: string
  createdAt: string | null
  updatedAt: string | null
  /** Present on binding reads so operators know whether redeploy has a source commit. */
  latestDeploymentId?: string | null
  latestCommitSha?: string | null
}

export interface GitDeploymentDto {
  deploymentId: string
  bindingId: string | null
  provider: GitProviderId
  deliveryId: string
  installationId: string | null
  connectionId: string | null
  teamId: string
  cellId: string
  workerId: string
  workerName: string
  repositoryOwner: string
  repositoryName: string
  repository: string
  branch: string
  ref: string
  commitSha: string
  beforeCommitSha: string | null
  actorLogin: string | null
  rootDirectory: string
  installCommand: string | null
  buildCommand: string | null
  status: GitDeploymentStatus
  errorCode: string | null
  errorMessage: string | null
  artifactDigest: string | null
  versionId: string | null
  planeRevision: number | null
  logRef: string | null
  metadata: unknown
  runnerId: string | null
  attemptCount: number
  supersededByDeploymentId: string | null
  leaseExpiresAt: string | null
  heartbeatAt: string | null
  cancelRequestedAt: string | null
  createdAt: string | null
  claimedAt: string | null
  finishedAt: string | null
  updatedAt: string | null
}

export interface GitDeploymentEventDto {
  eventId: number
  deploymentId: string
  state: GitDeploymentStatus
  step: string
  message: string | null
  logRef: string | null
  metadata: unknown
  createdAt: string | null
}

const text = (value: unknown): string => (value == null ? '' : String(value))
const nullableText = (value: unknown): string | null => (value == null ? null : String(value))
const numberValue = (value: unknown): number => Number(value)
const nullableNumber = (value: unknown): number | null => (value == null ? null : Number(value))
const timestamp = (value: unknown): string | null => {
  if (value == null) return null
  if (value instanceof Date) return value.toISOString()
  return new Date(String(value)).toISOString()
}

/** Rows written before the provider column existed are GitHub rows. */
const providerValue = (value: unknown): GitProviderId =>
  (value == null ? 'github' : String(value)) as GitProviderId

export function mapGitInstallation(row: SqlRow): GitInstallationDto {
  return {
    installationId: text(row.installation_id),
    appId: text(row.app_id),
    accountLogin: text(row.account_login),
    accountType: text(row.account_type),
    status: text(row.status),
    privateKeySecretRef: text(row.private_key_secret_ref),
    webhookSecretRef: text(row.webhook_secret_ref),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    ...(row.bindings === undefined ? {} : { bindings: numberValue(row.bindings) }),
  }
}

export function mapGitRepositoryBinding(row: SqlRow): GitRepositoryBindingDto {
  const owner = text(row.repo_owner)
  const name = text(row.repo_name)
  return {
    ...(row.build_environment ? { hasBuildEnvironment: true } : {}),
    bindingId: text(row.binding_id),
    provider: providerValue(row.provider),
    installationId: nullableText(row.installation_id),
    connectionId: nullableText(row.connection_id),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    workerId: text(row.worker_id),
    workerName: text(row.worker_name),
    repositoryOwner: owner,
    repositoryName: name,
    repository: `${owner}/${name}`,
    branch: text(row.branch),
    rootDirectory: text(row.root_directory),
    watchPaths: Array.isArray(row.watch_paths) ? row.watch_paths.map(String) : [],
    installCommand: nullableText(row.install_command),
    buildCommand: nullableText(row.build_command),
    status: text(row.status),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    ...(row.latest_deployment_id === undefined
      ? {}
      : { latestDeploymentId: nullableText(row.latest_deployment_id) }),
    ...(row.latest_commit_sha === undefined
      ? {}
      : { latestCommitSha: nullableText(row.latest_commit_sha) }),
  }
}

export function mapGitDeployment(row: SqlRow): GitDeploymentDto {
  const owner = text(row.repo_owner)
  const name = text(row.repo_name)
  return {
    deploymentId: text(row.deployment_id),
    bindingId: nullableText(row.binding_id),
    provider: providerValue(row.provider),
    deliveryId: text(row.delivery_id),
    installationId: nullableText(row.installation_id),
    connectionId: nullableText(row.connection_id),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    workerId: text(row.worker_id),
    workerName: text(row.worker_name),
    repositoryOwner: owner,
    repositoryName: name,
    repository: `${owner}/${name}`,
    branch: text(row.branch),
    ref: text(row.ref),
    commitSha: text(row.commit_sha),
    beforeCommitSha: nullableText(row.before_commit_sha),
    actorLogin: nullableText(row.actor_login),
    rootDirectory: text(row.root_directory),
    installCommand: nullableText(row.install_command),
    buildCommand: nullableText(row.build_command),
    status: text(row.status) as GitDeploymentStatus,
    errorCode: nullableText(row.error_code),
    errorMessage: nullableText(row.error_message),
    artifactDigest: nullableText(row.artifact_digest),
    versionId: nullableText(row.version_id),
    planeRevision: nullableNumber(row.plane_revision),
    logRef: nullableText(row.log_ref),
    metadata: row.metadata ?? {},
    runnerId: nullableText(row.runner_id),
    attemptCount: numberValue(row.attempt_count),
    supersededByDeploymentId: nullableText(row.superseded_by_deployment_id),
    leaseExpiresAt: timestamp(row.lease_expires_at),
    heartbeatAt: timestamp(row.heartbeat_at),
    cancelRequestedAt: timestamp(row.cancel_requested_at),
    createdAt: timestamp(row.created_at),
    claimedAt: timestamp(row.claimed_at),
    finishedAt: timestamp(row.finished_at),
    updatedAt: timestamp(row.updated_at),
  }
}

export function mapGitDeploymentEvent(row: SqlRow): GitDeploymentEventDto {
  return {
    eventId: numberValue(row.event_id),
    deploymentId: text(row.deployment_id),
    state: text(row.state) as GitDeploymentStatus,
    step: text(row.step),
    message: nullableText(row.message),
    logRef: nullableText(row.log_ref),
    metadata: row.metadata ?? {},
    createdAt: timestamp(row.created_at),
  }
}

/** `file:/run/secrets/x` or `env-file:GITHUB_PRIVATE_KEY_FILE`; never the secret itself. */
export function isValidSecretReference(value: string): boolean {
  if (value.length > 520 || value.length === 0 || /\s/.test(value)) return false
  if (value.startsWith('file:/')) {
    return value.length > 'file:/'.length && value.length <= 'file:/'.length + 512
  }
  if (value.startsWith('env-file:')) {
    return /^[A-Z][A-Z0-9_]{0,127}$/.test(value.slice('env-file:'.length))
  }
  return false
}

export function isValidGitHubOwner(owner: string): boolean {
  return owner.length <= 39 && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) && !owner.endsWith('-')
}

export function isValidGitHubRepositoryName(name: string): boolean {
  return name.length <= 100 && /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..'
}

/**
 * Conservative git branch validation. It intentionally rejects whitespace even
 * though git can represent it: managed bindings are operator configuration,
 * and a narrower shape avoids ambiguous refs and shell/logging mistakes.
 */
export function isValidGitBranch(branch: string): boolean {
  if (
    branch.length === 0 ||
    branch.length > 255 ||
    /\s/.test(branch) ||
    hasControlCharacters(branch) ||
    /[~^:?*[\]\\]/.test(branch) ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.includes('//') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch === '@'
  ) {
    return false
  }
  return branch
    .split('/')
    .every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

export function isValidRootDirectory(value: string): boolean {
  if (value === '.') return true
  if (
    value.length === 0 ||
    value.length > 1024 ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    hasControlCharacters(value)
  ) {
    return false
  }
  return value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
}

export function normalizeRootDirectory(value: string): string {
  if (!isValidRootDirectory(value)) {
    throw new OfControlError(400, 'rootDirectory must be a relative POSIX directory')
  }
  return value
}

export function assertJsonMetadata(metadata: JsonObject | undefined): JsonObject {
  if (metadata === undefined) return {}
  let encoded: string | undefined
  try {
    encoded = JSON.stringify(metadata)
  } catch {
    throw new OfControlError(400, 'metadata must be JSON-serializable')
  }
  if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > 16 * 1024) {
    throw new OfControlError(400, 'metadata exceeds the 16 KiB limit')
  }
  return metadata
}

const newResourceId = (prefix: string): string =>
  `${prefix}${randomBytes(16).toString('hex')}`.slice(0, 26)

/** 26-character resource id with a two-letter prefix (shared id shape). */
export const newGitResourceId = newResourceId

async function inTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await fn(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

export interface GitInstallationUpsertInput {
  installationId: string
  appId: string
  accountLogin: string
  accountType: 'User' | 'Organization'
  status: 'ACTIVE' | 'SUSPENDED' | 'REMOVED'
  privateKeySecretRef: string
  webhookSecretRef: string
}

export interface GitInstallationUpsertResult {
  installation: GitInstallationDto
  /** True when the upsert inserted the row, false when it updated an existing one. */
  created: boolean
}

/**
 * Insert or update one GitHub App installation, enforcing the credential-tuple
 * invariant for ACTIVE rows.
 *
 * Why the invariant exists: the v1 runtime shape — the compose deployment and
 * the trusted runner — mounts exactly one GitHub App credential pair: a single
 * app private key file used to mint installation tokens and a single webhook
 * secret file used to verify push signatures. Those credentials serve every
 * installation regardless of what each row references, so ACTIVE rows whose
 * (app_id, private_key_secret_ref, webhook_secret_ref) tuples disagree can
 * never authenticate correctly; they would only surface later as opaque
 * webhook signature failures or runner token-minting errors. Rejecting the
 * activation here fails fast at the operator action that caused it. Multiple
 * ACTIVE installations of the SAME GitHub App — which share one tuple by
 * definition — remain valid, and SUSPENDED/REMOVED rows may keep historical
 * tuples because nothing authenticates for them.
 *
 * Why not a schema uniqueness constraint: the shared tuple value is not known
 * in advance, so no UNIQUE index can express "all ACTIVE rows agree on one
 * tuple", and the restriction belongs to the current single-credential
 * runtime rather than to the data model — a future runtime that resolves
 * credentials per installation must be able to lift it without a schema
 * migration. It is therefore a write-path invariant instead.
 *
 * Race safety: the scan and the upsert commit in one transaction behind a
 * SHARE ROW EXCLUSIVE table lock. That mode self-conflicts, so concurrent
 * upserts serialize on the lock instead of racing a check-then-write, and it
 * additionally blocks any incidental direct writer (ROW EXCLUSIVE) until
 * commit while leaving plain reads unimpeded. Every writer takes this one
 * lock as its first statement, so no lock-ordering deadlock exists;
 * installation writes are infrequent operator actions, so the serialization
 * cost is irrelevant. A reactivation is just an upsert whose incoming status
 * is ACTIVE, so it passes through the same check.
 */
export async function upsertGitInstallation(
  pool: Pool,
  input: GitInstallationUpsertInput
): Promise<GitInstallationUpsertResult> {
  return inTransaction(pool, async (client) => {
    await client.query('lock table plane_github_installations in share row exclusive mode')
    if (input.status === 'ACTIVE') {
      const conflict = await client.query(
        `select 1
           from plane_github_installations
          where status='ACTIVE'
            and installation_id <> $1
            and (app_id <> $2 or private_key_secret_ref <> $3 or webhook_secret_ref <> $4)
          limit 1`,
        [input.installationId, input.appId, input.privateKeySecretRef, input.webhookSecretRef]
      )
      if ((conflict.rowCount ?? 0) > 0) {
        // Secret refs are pointers rather than secret material, but the error
        // still does not echo them: the stable code carries the precise cause.
        throw new OfControlError(
          409,
          'GitHub App credential tuple conflicts with another active installation',
          'OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT'
        )
      }
    }
    const existing = await client.query(
      'select 1 from plane_github_installations where installation_id=$1',
      [input.installationId]
    )
    const result = await client.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, status,
          private_key_secret_ref, webhook_secret_ref)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (installation_id) do update set
         app_id=excluded.app_id,
         account_login=excluded.account_login,
         account_type=excluded.account_type,
         status=excluded.status,
         private_key_secret_ref=excluded.private_key_secret_ref,
         webhook_secret_ref=excluded.webhook_secret_ref,
         updated_at=now()
       returning *`,
      [
        input.installationId,
        input.appId,
        input.accountLogin,
        input.accountType,
        input.status,
        input.privateKeySecretRef,
        input.webhookSecretRef,
      ]
    )
    return {
      installation: mapGitInstallation(result.rows[0] as SqlRow),
      created: (existing.rowCount ?? 0) === 0,
    }
  })
}

export interface GitDeploymentExecutionOptions {
  /** Milliseconds a claimed job may go without a claim/state/heartbeat update. */
  leaseMs?: number
}

/**
 * Queue mutations for one worker are serialized with a transaction-scoped
 * advisory lock. Row locks alone cannot express "there is no queued row" —
 * that predicate depends on rows another transaction may be about to insert.
 */
async function lockWorkerDeploymentQueue(client: PoolClient, workerId: string): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
    'openflare-git-deploy-worker',
    workerId,
  ])
}

const EXECUTING_GIT_DEPLOYMENT_STATUSES = [
  'CLONING',
  'BUILDING',
  'UPLOADING',
  'DEPLOYING',
  'VERIFYING',
] as const

const RECLAIMABLE_EXPIRED_STATUSES = new Set<string>(['CLONING', 'BUILDING'])

export interface GitDeploymentLeaseExpiryResult {
  requeuedDeploymentIds: string[]
  failedDeploymentIds: string[]
  canceledDeploymentIds: string[]
}

interface LeaseExpiryScope {
  workerId?: string
}

/**
 * Reconcile expired execution leases inside the caller's transaction.
 *
 * Policy: expired CLONING/BUILDING attempts are safe to requeue (those phases
 * have no plane-visible deployment side effect) up to three claims, but only
 * when no queued replacement exists. UPLOADING and later states are terminal
 * FAILED with RUNNER_LEASE_EXPIRED because re-execution could duplicate an
 * externally visible upload/deploy. Nothing here ever fabricates success.
 */
/** Enqueue deploy.succeeded / deploy.failed inside the transition's
 * transaction, so the notification commits (or rolls back) with the state. */
async function notifyDeploymentOutcome(
  client: PoolClient,
  row: SqlRow,
  outcome: 'SUCCEEDED' | 'FAILED',
  errorCode: string | null,
  errorMessage: string | null
): Promise<void> {
  const deploymentId = text(row.deployment_id)
  const worker = text(row.worker_name)
  const repo = `${text(row.repo_owner)}/${text(row.repo_name)}`
  const commit = text(row.commit_sha).slice(0, 12)
  const failed = outcome === 'FAILED'
  await enqueueNotification(
    client,
    {
      type: failed ? 'deploy.failed' : 'deploy.succeeded',
      teamId: text(row.team_id),
      title: failed
        ? `Deployment of ${worker} failed (${errorCode ?? 'UNKNOWN'})`
        : `Deployed ${worker} from ${repo}@${commit}`,
      summary: failed
        ? `Git deployment ${deploymentId} of ${worker} (${repo} ${text(row.branch)}@${commit}) failed: ${errorMessage ?? errorCode ?? 'no error message'}`
        : `Git deployment ${deploymentId} of ${worker} (${repo} ${text(row.branch)}@${commit}) succeeded.`,
      data: {
        deploymentId,
        worker,
        cell: text(row.cell_id),
        repository: repo,
        branch: text(row.branch),
        commitSha: text(row.commit_sha),
        ...(failed ? { errorCode, errorMessage } : { versionId: nullableText(row.version_id) }),
      },
      dedupeKey: `deploy:${deploymentId}:${outcome}`,
    },
    { inTransaction: true }
  )
}

async function expireGitDeploymentLeasesWithClient(
  client: PoolClient,
  scope: LeaseExpiryScope = {}
): Promise<GitDeploymentLeaseExpiryResult> {
  const values: unknown[] = []
  let workerFilter = ''
  if (scope.workerId !== undefined) {
    values.push(scope.workerId)
    workerFilter = 'and worker_id=$1'
  }
  const candidates = await client.query(
    `select deployment_id, worker_id
       from plane_git_deployments
      where status in ('CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING')
        and (lease_expires_at is null or lease_expires_at <= now())
        ${workerFilter}
      order by worker_id asc, deployment_id asc
      limit 500`,
    values
  )

  const result: GitDeploymentLeaseExpiryResult = {
    requeuedDeploymentIds: [],
    failedDeploymentIds: [],
    canceledDeploymentIds: [],
  }

  for (const candidate of candidates.rows as SqlRow[]) {
    const workerId = text(candidate.worker_id)
    const deploymentId = text(candidate.deployment_id)
    await lockWorkerDeploymentQueue(client, workerId)
    const locked = await client.query(
      `select *, (lease_expires_at is null or lease_expires_at <= now()) as lease_expired
         from plane_git_deployments
        where deployment_id=$1
          and status in ('CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING')
          and (lease_expires_at is null or lease_expires_at <= now())
        for update`,
      [deploymentId]
    )
    const row = locked.rows[0] as SqlRow | undefined
    if (!row) continue
    const status = text(row.status) as GitDeploymentStatus
    if (
      !(EXECUTING_GIT_DEPLOYMENT_STATUSES as readonly string[]).includes(status) ||
      row.lease_expired !== true
    ) {
      continue
    }

    const attemptCount = numberValue(row.attempt_count)
    const cancelRequested = row.cancel_requested_at != null
    const queuedReplacement = await client.query(
      `select deployment_id
         from plane_git_deployments
        where worker_id=$1 and status='QUEUED'
        order by created_at asc, deployment_id asc
        limit 1`,
      [workerId]
    )
    const hasQueuedReplacement = (queuedReplacement.rowCount ?? 0) > 0
    const canRequeue =
      RECLAIMABLE_EXPIRED_STATUSES.has(status) &&
      attemptCount < GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS &&
      !hasQueuedReplacement

    if (cancelRequested && status !== 'VERIFYING') {
      // Exact cancellation is sound for every pre-VERIFYING state, not just
      // the reclaimable ones: the activation fence and the VERIFYING
      // transition commit in one atomic transaction, and the fence rejects
      // cancel-requested jobs — so observing any earlier state is proof that
      // no activation ever committed. This holds regardless of whether the
      // attempt would otherwise have been requeued.
      await client.query(
        `update plane_git_deployments
            set status='CANCELED', error_code='CANCELED',
                error_message='canceled by operator before runner lease recovery',
                finished_at=coalesce(finished_at,now()), updated_at=now()
          where deployment_id=$1`,
        [deploymentId]
      )
      await insertDeploymentEvent(client, deploymentId, {
        state: 'CANCELED',
        step: 'lease-expired',
        message: 'canceled after runner lease expiry',
        metadata: {
          previousStatus: status,
          runnerId: nullableText(row.runner_id),
          attemptCount,
        },
      })
      result.canceledDeploymentIds.push(deploymentId)
      continue
    }

    if (canRequeue) {
      await client.query(
        `update plane_git_deployments
            set status='QUEUED', runner_id=null, claimed_at=null,
                lease_expires_at=null, heartbeat_at=null,
                baseline_active_version_id=null,
                error_code=null, error_message=null, updated_at=now()
          where deployment_id=$1`,
        [deploymentId]
      )
      await insertDeploymentEvent(client, deploymentId, {
        state: 'QUEUED',
        step: 'lease-expired',
        message: 'runner lease expired; deployment requeued',
        metadata: {
          previousStatus: status,
          runnerId: nullableText(row.runner_id),
          attemptCount,
        },
      })
      result.requeuedDeploymentIds.push(deploymentId)
      continue
    }

    const reason = RECLAIMABLE_EXPIRED_STATUSES.has(status)
      ? hasQueuedReplacement
        ? 'a queued replacement exists'
        : 'the maximum claim attempts were exhausted'
      : 'execution may have reached an externally visible phase'
    const errorMessage = `runner lease expired; ${reason}; the job was not requeued`
    await client.query(
      `update plane_git_deployments
          set status='FAILED', error_code='RUNNER_LEASE_EXPIRED', error_message=$2,
              finished_at=coalesce(finished_at,now()), updated_at=now()
        where deployment_id=$1`,
      [deploymentId, errorMessage]
    )
    await notifyDeploymentOutcome(client, row, 'FAILED', 'RUNNER_LEASE_EXPIRED', errorMessage)
    await insertDeploymentEvent(client, deploymentId, {
      state: 'FAILED',
      step: 'lease-expired',
      message: errorMessage,
      metadata: {
        previousStatus: status,
        runnerId: nullableText(row.runner_id),
        attemptCount,
        reason,
      },
    })
    result.failedDeploymentIds.push(deploymentId)
  }
  return result
}

/** Sweep expired leases without requiring an operator/runner mutation first. */
export async function expireGitDeploymentLeases(
  pool: Pool,
  scope: LeaseExpiryScope = {}
): Promise<GitDeploymentLeaseExpiryResult> {
  return inTransaction(pool, (client) => expireGitDeploymentLeasesWithClient(client, scope))
}

interface EventInput {
  state: GitDeploymentStatus
  step?: string
  message?: string | null
  logRef?: string | null
  metadata?: JsonObject
}

async function insertDeploymentEvent(
  client: PoolClient,
  deploymentId: string,
  input: EventInput
): Promise<void> {
  const metadata = assertJsonMetadata(input.metadata)
  await client.query(
    `insert into plane_git_deployment_events
       (deployment_id, state, step, message, log_ref, metadata)
     values ($1,$2,$3,$4,$5,$6::jsonb)`,
    [
      deploymentId,
      input.state,
      input.step ?? '',
      input.message ?? null,
      input.logRef ?? null,
      JSON.stringify(metadata),
    ]
  )
  // Every durable state event doubles as a commit-status checkpoint. The
  // payload digest makes repeated events for the same state a no-op, so the
  // hook is safe for non-transition events (cancel requested, resource
  // resolution) as well as real edges.
  const current = await client.query(
    `select deployment_id, provider, repo_owner, repo_name, commit_sha, ref,
            worker_name, status, error_code, metadata, installation_id,
            connection_id, team_id
       from plane_git_deployments where deployment_id=$1`,
    [deploymentId]
  )
  const row = current.rows[0] as SqlRow | undefined
  if (row) await enqueueDeploymentCommitStatus(client, row)
}

/** Append an event inside a caller-owned transaction (used by the artifact deploy fence). */
export async function appendGitDeploymentEvent(
  client: PoolClient,
  deploymentId: string,
  input: EventInput
): Promise<void> {
  await insertDeploymentEvent(client, deploymentId, input)
}

export interface GitDeploymentArtifactAccessOptions {
  /** States in which the requested artifact operation is meaningful. */
  statuses: readonly GitDeploymentStatus[]
  /** Verb used in the invalid-state error, for example `upload artifacts for`. */
  action: string
  /** Artifact deploy must reject a prior cancellation before any activation. */
  rejectCancelRequested?: boolean
}

/**
 * Lock one job row and prove runner ownership, a live lease, and an expected
 * state. The artifact endpoints all use this single fence so a scoped runner
 * cannot act for another runner, a terminal job, or a job whose lease has
 * already been lost. The row lock is also the cancellation ordering primitive:
 * when held through activation, cancellation either commits first (and deploy
 * rejects) or waits until the activation transaction has committed.
 */
export async function lockGitDeploymentForArtifactAccess(
  client: PoolClient,
  deploymentId: string,
  runnerId: string,
  options: GitDeploymentArtifactAccessOptions
): Promise<SqlRow> {
  const row = await deploymentForUpdate(client, deploymentId)
  const current = text(row.status) as GitDeploymentStatus
  if (!options.statuses.includes(current)) {
    throw new OfControlError(
      409,
      `cannot ${options.action} deployment in ${current}`,
      'OF_GIT_DEPLOYMENT_INVALID_STATE'
    )
  }
  assertRunner(row, runnerId)
  assertLeaseActive(row)
  if (options.rejectCancelRequested && row.cancel_requested_at != null) {
    throw new OfControlError(
      409,
      'deployment cancellation was requested before activation',
      'OF_GIT_DEPLOYMENT_CANCEL_REQUESTED'
    )
  }
  return row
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
        order by b.worker_id asc`,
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
       (binding_id,installation_id,team_id,cell_id,worker_id,worker_name,repo_owner,repo_name,branch,root_directory,install_command,build_command,status,build_environment)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'ACTIVE',$13)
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
  const workerId = text(binding.worker_id)
  const existing = await client.query(
    `select deployment_id
       from plane_git_deployments
      where worker_id=$1 and commit_sha=$2
      order by created_at asc, deployment_id asc
      limit 1`,
    [workerId, text(input.commitSha)]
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
          team_id, cell_id, worker_id, worker_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          root_directory, install_command, build_command,
          status, metadata, build_environment, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'SKIPPED',$19::jsonb,$20,$21,$22)
       returning deployment_id`,
    [
      deploymentId,
      binding.binding_id,
      input.deliveryId,
      binding.installation_id,
      binding.team_id,
      binding.cell_id,
      workerId,
      text(binding.worker_name),
      binding.repo_owner,
      binding.repo_name,
      text(binding.branch),
      text(input.ref),
      text(input.commitSha),
      input.beforeCommitSha ?? null,
      input.actorLogin ?? null,
      binding.root_directory,
      binding.install_command,
      binding.build_command,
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
  // Serialize queue mutation per worker before touching job rows. The
  // advisory predicate lock also protects lease recovery, which must reason
  // about the absence of queued replacements. The binding row lock remains
  // as the narrower installation/binding ordering primitive.
  await lockWorkerDeploymentQueue(client, text(candidate.worker_id))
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
  if (route) {
    const service = routeOneService(lockedBinding, input)
    if (!service) return 'IGNORED_REPOSITORY'
    if (!service.deploy) {
      return recordSkippedDeployment(client, lockedBinding, input, metadata, route, service)
    }
    return enqueueWorkerDeployment(client, {
      binding: lockedBinding,
      workerId: text(lockedBinding.worker_id),
      workerName: text(lockedBinding.worker_name),
      branch: text(lockedBinding.branch),
      deliveryId: input.deliveryId,
      ref: text(input.ref),
      commitSha: text(input.commitSha),
      beforeCommitSha: input.beforeCommitSha ?? null,
      actorLogin: input.actorLogin ?? null,
      metadata: { ...metadata, routing: routingMetadata(lockedBinding, route, service) },
      buildEnvironment: nullableText(lockedBinding.build_environment),
      queueLocked: true,
    })
  }
  return enqueueWorkerDeployment(client, {
    binding: lockedBinding,
    workerId: text(lockedBinding.worker_id),
    workerName: text(lockedBinding.worker_name),
    branch: text(lockedBinding.branch),
    deliveryId: input.deliveryId,
    ref: text(input.ref),
    commitSha: text(input.commitSha),
    beforeCommitSha: input.beforeCommitSha ?? null,
    actorLogin: input.actorLogin ?? null,
    metadata,
    buildEnvironment: nullableText(lockedBinding.build_environment),
    queueLocked: true,
  })
}

/** One queued deployment for an exact worker and commit. */
export interface WorkerDeploymentIntent {
  /** Repository binding row supplying source scope and build commands. */
  binding: SqlRow
  workerId: string
  workerName: string
  branch: string
  deliveryId: string
  ref: string
  commitSha: string
  beforeCommitSha?: string | null
  actorLogin?: string | null
  metadata: JsonObject
  /** Sealed build environment, or null for none (previews never inherit one). */
  buildEnvironment: string | null
  /** True when the caller already holds the worker queue advisory lock. */
  queueLocked?: boolean
  supersedeMessage?: string
}

/**
 * Queue a deployment for one worker inside the caller's transaction: dedupe
 * against a QUEUED job for the same commit, insert the job and its queue
 * event, then supersede every other QUEUED job for that worker.
 */
export async function enqueueWorkerDeployment(
  client: PoolClient,
  intent: WorkerDeploymentIntent
): Promise<PushJob> {
  const binding = intent.binding
  if (!intent.queueLocked) await lockWorkerDeploymentQueue(client, intent.workerId)
  const metadata = assertJsonMetadata(intent.metadata)
  const existingQueued = await client.query(
    `select deployment_id, binding_id
         from plane_git_deployments
        where worker_id=$1 and commit_sha=$2 and status='QUEUED'
        order by created_at asc limit 1
        for update`,
    [intent.workerId, intent.commitSha]
  )
  const queued = existingQueued.rows[0] as SqlRow | undefined
  if (queued) {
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
          team_id, cell_id, worker_id, worker_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          root_directory, install_command, build_command,
          status, metadata, build_environment, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'QUEUED',$19::jsonb,$20,$21,$22)
       returning *`,
    [
      deploymentId,
      binding.binding_id,
      intent.deliveryId,
      binding.installation_id,
      binding.team_id,
      binding.cell_id,
      intent.workerId,
      intent.workerName,
      binding.repo_owner,
      binding.repo_name,
      intent.branch,
      intent.ref,
      intent.commitSha,
      intent.beforeCommitSha ?? null,
      intent.actorLogin ?? null,
      binding.root_directory,
      binding.install_command,
      binding.build_command,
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
    message: 'deployment queued',
    metadata: { deliveryId: intent.deliveryId },
  })

  // Only QUEUED jobs are superseded. A job that already entered CLONING or a
  // later executing state is allowed to finish; the newly queued replacement
  // becomes claimable once that execution reaches a terminal state.
  const superseded = await client.query(
    `update plane_git_deployments
          set status='SUPERSEDED',
              superseded_by_deployment_id=$2,
              error_code=coalesce(error_code,'SUPERSEDED'),
              finished_at=coalesce(finished_at,now()),
              updated_at=now()
        where worker_id=$1 and status='QUEUED' and deployment_id<>$2
        returning deployment_id`,
    [intent.workerId, deploymentId]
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

  return {
    outcome: 'ENQUEUED',
    bindingId: text(deployment.binding_id),
    deploymentId,
    supersededIds,
  }
}

/**
 * Atomically claim the oldest runnable queued job for a trusted runner.
 * The claim first reconciles expired leases in the same transaction, then
 * fences the new execution with a fresh lease expiration.
 */
export async function claimNextGitDeployment(
  pool: Pool,
  runnerId: string,
  options: GitDeploymentExecutionOptions & {
    buildCipher?: SecretsCipher
    /**
     * Providers the claiming runner advertises. GitHub is always claimable
     * (legacy runners advertise nothing); connection-based providers are
     * claimable only when advertised AND `connectionCipher` is supplied.
     */
    providers?: readonly string[]
    /** Decrypts forge connection tokens handed to the runner in the job. */
    connectionCipher?: SecretsCipher
  } = {}
): Promise<
  (GitDeploymentDto & { buildEnvironment?: BuildVariable[]; connection?: GitJobConnection }) | null
> {
  const leaseMs = normalizeGitDeploymentLeaseMs(options.leaseMs)
  const forgeProviders = options.connectionCipher
    ? (options.providers ?? []).filter((p) => p !== 'github')
    : []
  return inTransaction(pool, async (client) => {
    await expireGitDeploymentLeasesWithClient(client)
    // Jobs whose connection is no longer ACTIVE stay queued (like a paused
    // source) until the connection is reactivated or the job is superseded.
    const selected = await client.query(
      `select d.*
         from plane_git_deployments d
         left join plane_git_connections gc on gc.connection_id=d.connection_id
        where d.status='QUEUED' and (d.build_environment is null or $1::boolean)
          and (
            (d.provider='github' and d.connection_id is null)
            or (d.provider = any($2::text[]) and gc.status='ACTIVE' and gc.provider=d.provider)
          )
          and not exists (
            select 1
              from plane_git_deployments active
             where active.worker_id=d.worker_id
               and active.status in ('CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING')
          )
        order by d.created_at asc, d.deployment_id asc
        limit 1
        for update of d skip locked`,
      [Boolean(options.buildCipher), forgeProviders]
    )
    const row = selected.rows[0] as SqlRow | undefined
    if (!row) return null
    const deploymentId = text(row.deployment_id)
    const updated = await client.query(
      `update plane_git_deployments
          set status='CLONING', runner_id=$2, claimed_at=now(),
              heartbeat_at=now(),
              lease_expires_at=now() + ($3::int * interval '1 millisecond'),
              baseline_active_version_id=(
                select active_version_id from plane_workers where id=plane_git_deployments.worker_id
              ),
              attempt_count=attempt_count+1, updated_at=now()
        where deployment_id=$1 and status='QUEUED'
        returning *`,
      [deploymentId, runnerId, leaseMs]
    )
    const claimed = updated.rows[0] as SqlRow | undefined
    if (!claimed) return null
    await insertDeploymentEvent(client, deploymentId, {
      state: 'CLONING',
      step: 'claim',
      message: 'deployment claimed',
      metadata: { runnerId, leaseExpiresAt: timestamp(claimed.lease_expires_at) },
    })
    const job = mapGitDeployment(claimed)
    const connection =
      claimed.connection_id && options.connectionCipher
        ? await readJobConnection(client, options.connectionCipher, String(claimed.connection_id))
        : undefined
    const withConnection = connection ? { ...job, connection } : job
    return claimed.build_environment && options.buildCipher
      ? {
          ...withConnection,
          buildEnvironment: readBuildEnvironment(
            options.buildCipher,
            String(claimed.build_environment)
          ),
        }
      : withConnection
  })
}

/**
 * Forge access handed to a trusted runner with a claimed GitLab/Gitea job.
 * Only the claim response carries the decrypted token; it is never stored on
 * the job row or returned by any operator API.
 */
export interface GitJobConnection {
  connectionId: string
  baseUrl: string
  token: string
  tokenUsername: string | null
}

async function readJobConnection(
  client: PoolClient,
  cipher: SecretsCipher,
  connectionId: string
): Promise<GitJobConnection> {
  const result = await client.query(
    `select connection_id, base_url, token_username, access_token
       from plane_git_connections where connection_id=$1`,
    [connectionId]
  )
  const row = result.rows[0] as SqlRow | undefined
  if (!row) throw new OfControlError(409, 'Git connection not found', 'OF_GIT_CONNECTION_NOT_FOUND')
  return {
    connectionId: text(row.connection_id),
    baseUrl: text(row.base_url),
    token: cipher.decrypt(text(row.access_token)),
    tokenUsername: nullableText(row.token_username),
  }
}

export interface GitDeploymentEventPatch {
  runnerId?: string
  step?: string
  message?: string | null
  logRef?: string | null
  metadata?: JsonObject
}

function assertRunner(row: SqlRow, runnerId: string | undefined): void {
  const expected = nullableText(row.runner_id)
  if (!expected) {
    throw new OfControlError(
      409,
      'deployment is not claimed by a runner',
      'OF_GIT_DEPLOYMENT_NOT_CLAIMED'
    )
  }
  if (runnerId !== expected) {
    throw new OfControlError(
      409,
      'deployment is owned by a different runner',
      'OF_GIT_DEPLOYMENT_RUNNER_MISMATCH'
    )
  }
}

function assertLeaseActive(row: SqlRow): void {
  if (row.lease_expired === true) {
    throw new OfControlError(
      409,
      'deployment runner lease has expired',
      'OF_GIT_DEPLOYMENT_LEASE_EXPIRED'
    )
  }
}

async function deploymentForUpdate(client: PoolClient, deploymentId: string): Promise<SqlRow> {
  const result = await client.query(
    `select *, (lease_expires_at is null or lease_expires_at <= clock_timestamp()) as lease_expired
       from plane_git_deployments
      where deployment_id=$1
      for update`,
    [deploymentId]
  )
  const row = result.rows[0] as SqlRow | undefined
  if (!row) {
    throw new OfControlError(404, 'Git deployment not found', 'OF_GIT_DEPLOYMENT_NOT_FOUND')
  }
  return row
}

function assertEventPatch(input: GitDeploymentEventPatch): JsonObject {
  if (input.step !== undefined && (input.step.length > 64 || hasControlCharacters(input.step))) {
    throw new OfControlError(400, 'step must be at most 64 printable characters')
  }
  if (input.message !== undefined && input.message !== null && input.message.length > 2048) {
    throw new OfControlError(400, 'message must be at most 2048 characters')
  }
  if (
    input.logRef !== undefined &&
    input.logRef !== null &&
    (input.logRef.length > 1024 || hasControlCharacters(input.logRef))
  ) {
    throw new OfControlError(400, 'logRef must be at most 1024 printable characters')
  }
  return assertJsonMetadata(input.metadata)
}

export interface GitDeploymentHeartbeatInput {
  runnerId: string
}

/**
 * Extend the executing runner's lease without appending a state event. The
 * response carries cancelRequestedAt so a runner can observe operator intent
 * even during a long clone/build/upload phase.
 */
export async function heartbeatGitDeployment(
  pool: Pool,
  deploymentId: string,
  input: GitDeploymentHeartbeatInput,
  options: GitDeploymentExecutionOptions = {}
): Promise<GitDeploymentDto> {
  const leaseMs = normalizeGitDeploymentLeaseMs(options.leaseMs)
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    if (!(EXECUTING_GIT_DEPLOYMENT_STATUSES as readonly string[]).includes(current)) {
      throw new OfControlError(
        409,
        `cannot heartbeat deployment in ${current}`,
        'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    assertRunner(row, input.runnerId)
    assertLeaseActive(row)
    const updated = await client.query(
      `update plane_git_deployments
          set heartbeat_at=now(),
              lease_expires_at=clock_timestamp() + ($2::int * interval '1 millisecond'),
              updated_at=now()
        where deployment_id=$1
        returning *`,
      [deploymentId, leaseMs]
    )
    return mapGitDeployment(updated.rows[0] as SqlRow)
  })
}

/**
 * Apply one forward state-machine edge and write the matching audit event.
 * A state report is also proof of life and extends the execution lease.
 */
export async function transitionGitDeployment(
  pool: Pool,
  deploymentId: string,
  target: GitDeploymentStatus,
  input: GitDeploymentEventPatch = {},
  options: GitDeploymentExecutionOptions = {}
): Promise<GitDeploymentDto> {
  const metadata = assertEventPatch(input)
  const leaseMs = normalizeGitDeploymentLeaseMs(options.leaseMs)
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    if (!canTransitionGitDeployment(current, target)) {
      throw new OfControlError(
        409,
        `cannot transition deployment from ${current} to ${target}`,
        'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    assertRunner(row, input.runnerId)
    assertLeaseActive(row)
    const terminal = isTerminalGitDeploymentStatus(target)
    const updated = await client.query(
      `update plane_git_deployments
          set status=$2,
              runner_id=coalesce(runner_id,$3),
              claimed_at=case
                when $2='CLONING' and claimed_at is null then now()
                else claimed_at
              end,
              attempt_count=case
                when $2='CLONING' and claimed_at is null then attempt_count+1
                else attempt_count
              end,
              log_ref=coalesce($4,log_ref),
              metadata=metadata || $5::jsonb,
              heartbeat_at=now(),
              lease_expires_at=case
                when $6 then lease_expires_at
                else clock_timestamp() + ($7::int * interval '1 millisecond')
              end,
              finished_at=case when $6 then coalesce(finished_at,now()) else finished_at end,
              updated_at=now()
        where deployment_id=$1
        returning *`,
      [
        deploymentId,
        target,
        input.runnerId ?? null,
        input.logRef ?? null,
        JSON.stringify(metadata),
        terminal,
        leaseMs,
      ]
    )
    await insertDeploymentEvent(client, deploymentId, {
      state: target,
      step: input.step,
      message: input.message ?? null,
      logRef: input.logRef ?? null,
      metadata,
    })
    return mapGitDeployment(updated.rows[0] as SqlRow)
  })
}

export interface GitDeploymentCompletionInput extends GitDeploymentEventPatch {
  versionId: string
  artifactDigest: string
  planeRevision: number
}

/** VERIFYING → SUCCEEDED, with the plane deployment references persisted. */
export async function completeGitDeployment(
  pool: Pool,
  deploymentId: string,
  input: GitDeploymentCompletionInput
): Promise<GitDeploymentDto> {
  const metadata = assertEventPatch(input)
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    if (!canTransitionGitDeployment(current, 'SUCCEEDED')) {
      throw new OfControlError(
        409,
        `cannot transition deployment from ${current} to SUCCEEDED`,
        'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    assertRunner(row, input.runnerId)
    assertLeaseActive(row)
    // The artifact deploy fence writes the externally visible activation
    // coordinates atomically with the VERIFYING transition — the only legal
    // way to enter this state. Completion therefore always acknowledges
    // pre-existing coordinates; if they are absent the job never activated
    // and the caller is attempting to fabricate a deployment result.
    if (row.version_id == null || row.artifact_digest == null || row.plane_revision == null) {
      throw new OfControlError(
        409,
        'deployment has no activated coordinates; completion without the artifact deploy fence is not possible',
        'OF_GIT_DEPLOYMENT_NOT_DEPLOYED'
      )
    }
    if (text(row.version_id) !== input.versionId) {
      throw new OfControlError(
        409,
        'completion versionId does not match the deployed job result',
        'OF_GIT_DEPLOYMENT_RESULT_MISMATCH'
      )
    }
    if (text(row.artifact_digest) !== input.artifactDigest) {
      throw new OfControlError(
        409,
        'completion artifactDigest does not match the deployed job result',
        'OF_GIT_DEPLOYMENT_RESULT_MISMATCH'
      )
    }
    if (numberValue(row.plane_revision) !== input.planeRevision) {
      throw new OfControlError(
        409,
        'completion planeRevision does not match the deployed job result',
        'OF_GIT_DEPLOYMENT_RESULT_MISMATCH'
      )
    }
    const updated = await client.query(
      `update plane_git_deployments
          set status='SUCCEEDED', version_id=$2, artifact_digest=$3, plane_revision=$4,
              error_code=null, error_message=null,
              log_ref=coalesce($5,log_ref), metadata=metadata || $6::jsonb,
              heartbeat_at=now(),
              finished_at=coalesce(finished_at,now()), updated_at=now()
        where deployment_id=$1
        returning *`,
      [
        deploymentId,
        input.versionId,
        input.artifactDigest,
        input.planeRevision,
        input.logRef ?? null,
        JSON.stringify(metadata),
      ]
    )
    await notifyDeploymentOutcome(client, updated.rows[0] as SqlRow, 'SUCCEEDED', null, null)
    await insertDeploymentEvent(client, deploymentId, {
      state: 'SUCCEEDED',
      step: input.step,
      message: input.message ?? null,
      logRef: input.logRef ?? null,
      metadata,
    })
    return mapGitDeployment(updated.rows[0] as SqlRow)
  })
}

export interface GitDeploymentFailureInput extends GitDeploymentEventPatch {
  errorCode: string
  errorMessage?: string | null
}

/**
 * Any claimed non-terminal state → FAILED. The exact machine code CANCELED is
 * reserved for acknowledging an operator cancellation and otherwise rejected;
 * terminal jobs remain immutable either way.
 */
export async function failGitDeployment(
  pool: Pool,
  deploymentId: string,
  input: GitDeploymentFailureInput
): Promise<GitDeploymentDto> {
  const metadata = assertEventPatch(input)
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(input.errorCode)) {
    throw new OfControlError(400, 'errorCode must be an upper-snake machine code')
  }
  if (
    input.errorMessage !== undefined &&
    input.errorMessage !== null &&
    input.errorMessage.length > 2048
  ) {
    throw new OfControlError(400, 'errorMessage must be at most 2048 characters')
  }
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    if (isTerminalGitDeploymentStatus(current)) {
      throw new OfControlError(
        409,
        `cannot transition deployment from ${current} to FAILED`,
        'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    assertRunner(row, input.runnerId)
    assertLeaseActive(row)
    const cancellationAcknowledged = input.errorCode === 'CANCELED'
    if (cancellationAcknowledged && current === 'VERIFYING') {
      // VERIFYING is reachable only through the atomic activation fence, so
      // the deployment is already live and an exact pre-activation outcome no
      // longer exists. The honest outcome is a manual-review failure code
      // that retains the activation truth.
      throw new OfControlError(
        409,
        'deployment already activated; exact cancellation is impossible after activation',
        'OF_GIT_DEPLOYMENT_ACTIVATION_COMMITTED'
      )
    }
    if (cancellationAcknowledged && row.cancel_requested_at == null) {
      throw new OfControlError(
        409,
        'deployment cancellation was not requested',
        'OF_GIT_DEPLOYMENT_CANCEL_NOT_REQUESTED'
      )
    }
    const terminalStatus: GitDeploymentStatus = cancellationAcknowledged ? 'CANCELED' : 'FAILED'
    const errorMessage =
      input.errorMessage ?? (cancellationAcknowledged ? 'canceled by operator' : null)
    const updated = await client.query(
      `update plane_git_deployments
          set status=$2, error_code=$3, error_message=$4,
              log_ref=coalesce($5,log_ref), metadata=metadata || $6::jsonb,
              heartbeat_at=now(),
              finished_at=coalesce(finished_at,now()), updated_at=now()
        where deployment_id=$1
        returning *`,
      [
        deploymentId,
        terminalStatus,
        input.errorCode,
        errorMessage,
        input.logRef ?? null,
        JSON.stringify(metadata),
      ]
    )
    if (terminalStatus === 'FAILED') {
      await notifyDeploymentOutcome(
        client,
        updated.rows[0] as SqlRow,
        'FAILED',
        input.errorCode,
        errorMessage
      )
    }
    await insertDeploymentEvent(client, deploymentId, {
      state: terminalStatus,
      step: input.step,
      message: input.message ?? errorMessage,
      logRef: input.logRef ?? null,
      metadata: { ...metadata, errorCode: input.errorCode },
    })
    return mapGitDeployment(updated.rows[0] as SqlRow)
  })
}

export const GIT_DEPLOYMENT_CANCEL_OUTCOMES = ['CANCELED', 'CANCEL_REQUESTED'] as const
export type GitDeploymentCancelOutcome = (typeof GIT_DEPLOYMENT_CANCEL_OUTCOMES)[number]

export interface GitDeploymentCancelResult {
  outcome: GitDeploymentCancelOutcome
  job: GitDeploymentDto
}

/**
 * Operator cancellation with explicit race semantics: QUEUED jobs become
 * CANCELED atomically; executing jobs are only marked cancel-requested and
 * remain non-terminal until the owning runner reports a real terminal outcome.
 */
export async function cancelGitDeployment(
  pool: Pool,
  deploymentId: string
): Promise<GitDeploymentCancelResult> {
  return inTransaction(pool, async (client) => {
    // Cancellation is also an operator-triggered recovery point: reconcile an
    // already-expired owner first, otherwise a dead runner's CLONING row would
    // merely be signaled and could remain nonterminal until another poll.
    const scope = await client.query(
      'select worker_id from plane_git_deployments where deployment_id=$1',
      [deploymentId]
    )
    const scopeRow = scope.rows[0] as SqlRow | undefined
    if (!scopeRow) {
      throw new OfControlError(404, 'Git deployment not found', 'OF_GIT_DEPLOYMENT_NOT_FOUND')
    }
    await expireGitDeploymentLeasesWithClient(client, { workerId: text(scopeRow.worker_id) })
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    if (isTerminalGitDeploymentStatus(current)) {
      throw new OfControlError(
        409,
        `cannot cancel deployment in terminal state ${current}`,
        'OF_GIT_DEPLOYMENT_TERMINAL'
      )
    }

    if (current === 'QUEUED') {
      const updated = await client.query(
        `update plane_git_deployments
            set status='CANCELED', error_code='CANCELED',
                error_message='canceled by operator',
                finished_at=coalesce(finished_at,now()), updated_at=now()
          where deployment_id=$1
          returning *`,
        [deploymentId]
      )
      await insertDeploymentEvent(client, deploymentId, {
        state: 'CANCELED',
        step: 'cancel',
        message: 'canceled by operator',
      })
      return {
        outcome: 'CANCELED',
        job: mapGitDeployment(updated.rows[0] as SqlRow),
      }
    }

    if (row.cancel_requested_at == null) {
      const updated = await client.query(
        `update plane_git_deployments
            set cancel_requested_at=now(), updated_at=now()
          where deployment_id=$1
          returning *`,
        [deploymentId]
      )
      await insertDeploymentEvent(client, deploymentId, {
        state: current,
        step: 'cancel',
        message: 'cancellation requested; waiting for the runner to reach a terminal outcome',
        metadata: { runnerId: nullableText(row.runner_id) },
      })
      return {
        outcome: 'CANCEL_REQUESTED',
        job: mapGitDeployment(updated.rows[0] as SqlRow),
      }
    }

    return { outcome: 'CANCEL_REQUESTED', job: mapGitDeployment(row) }
  })
}

export interface GitDeploymentRedeployResult {
  job: GitDeploymentDto
  supersededDeploymentIds: string[]
}

/**
 * Queue an explicit redeployment of the newest commit known for the worker's
 * current repository+branch binding. Queue creation uses the same per-worker
 * advisory lock as webhook ingestion, and every older queued job — including a
 * queued job for the same commit — is superseded before insertion so the
 * partial unique index is never depended on as control flow.
 */
export async function redeployGitDeployment(
  pool: Pool,
  workerId: string
): Promise<GitDeploymentRedeployResult> {
  return inTransaction(pool, async (client) => {
    await expireGitDeploymentLeasesWithClient(client, { workerId })
    await lockWorkerDeploymentQueue(client, workerId)
    const bindingResult = await client.query(
      `select b.*, coalesce(i.status, gc.status) as installation_status
         from plane_git_repositories b
         left join plane_github_installations i on i.installation_id=b.installation_id
         left join plane_git_connections gc on gc.connection_id=b.connection_id
        where b.worker_id=$1
        for update of b`,
      [workerId]
    )
    const binding = bindingResult.rows[0] as SqlRow | undefined
    if (!binding) {
      throw new OfControlError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
    }
    if (text(binding.status) !== 'ACTIVE') {
      throw new OfControlError(409, 'Git repository binding is disabled', 'OF_GIT_BINDING_DISABLED')
    }
    if (text(binding.installation_status) !== 'ACTIVE') {
      throw binding.connection_id
        ? new OfControlError(409, 'Git connection is not active', 'OF_GIT_CONNECTION_INACTIVE')
        : new OfControlError(
            409,
            'GitHub installation is not active',
            'OF_GITHUB_INSTALLATION_INACTIVE'
          )
    }

    const latest = await client.query(
      `select *
         from plane_git_deployments
        where worker_id=$1
          and lower(repo_owner)=lower($2)
          and lower(repo_name)=lower($3)
          and branch=$4
          and installation_id is not distinct from $5
          and provider=$6
          and connection_id is not distinct from $7
        order by created_at desc, deployment_id desc
        limit 1`,
      [
        workerId,
        binding.repo_owner,
        binding.repo_name,
        binding.branch,
        binding.installation_id,
        providerValue(binding.provider),
        binding.connection_id ?? null,
      ]
    )
    const source = latest.rows[0] as SqlRow | undefined
    if (!source) {
      throw new OfControlError(
        409,
        'No known commit is available for the current git binding',
        'OF_GIT_REDEPLOY_COMMIT_UNKNOWN'
      )
    }

    const deploymentId = newResourceId('gd')
    // The replacement row does not exist yet, so the first update cannot set
    // the FK target. Clear queued rows, insert the replacement, then backfill
    // `superseded_by` in the same transaction; the intermediate state is never
    // visible outside the transaction and the immediate FK remains valid.
    const superseded = await client.query(
      `update plane_git_deployments
          set status='SUPERSEDED',
              superseded_by_deployment_id=null,
              error_code=coalesce(error_code,'SUPERSEDED'),
              finished_at=coalesce(finished_at,now()),
              updated_at=now()
        where worker_id=$1 and status='QUEUED'
        returning deployment_id`,
      [workerId]
    )
    const supersededIds = (superseded.rows as SqlRow[]).map((row) => text(row.deployment_id))

    const deliveryId = `operator-redeploy:${deploymentId}`
    const metadata = {
      trigger: 'OPERATOR_REDEPLOY',
      sourceDeploymentId: text(source.deployment_id),
    }
    const inserted = await client.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id,
          team_id, cell_id, worker_id, worker_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          root_directory, install_command, build_command,
          status, metadata, build_environment, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'QUEUED',$19::jsonb,$20,$21,$22)
       returning *`,
      [
        deploymentId,
        binding.binding_id,
        deliveryId,
        binding.installation_id,
        binding.team_id,
        binding.cell_id,
        binding.worker_id,
        binding.worker_name,
        binding.repo_owner,
        binding.repo_name,
        binding.branch,
        text(source.ref),
        text(source.commit_sha),
        null,
        null,
        binding.root_directory,
        binding.install_command,
        binding.build_command,
        JSON.stringify(metadata),
        binding.build_environment,
        providerValue(binding.provider),
        binding.connection_id ?? null,
      ]
    )
    if (supersededIds.length > 0) {
      await client.query(
        `update plane_git_deployments
            set superseded_by_deployment_id=$1
          where deployment_id = any($2::text[])`,
        [deploymentId, supersededIds]
      )
      for (const supersededId of supersededIds) {
        await insertDeploymentEvent(client, supersededId, {
          state: 'SUPERSEDED',
          step: 'queue',
          message: 'superseded by an operator redeploy',
          metadata: { supersededByDeploymentId: deploymentId },
        })
      }
    }
    await insertDeploymentEvent(client, deploymentId, {
      state: 'QUEUED',
      step: 'queue',
      message: 'operator redeployment queued',
      metadata: { ...metadata, deliveryId },
    })
    return {
      job: mapGitDeployment(inserted.rows[0] as SqlRow),
      supersededDeploymentIds: supersededIds,
    }
  })
}
