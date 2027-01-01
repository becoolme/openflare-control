import { createHash, randomBytes } from 'node:crypto'
import { OfControlError } from 'openflare-control'
import type { GitProviderId } from './gitProviders/types.js'

export const GIT_DEPLOYMENT_STATUSES = [
  'QUEUED',
  'CLONING',
  'BUILDING',
  'PACKING',
  'UPLOADING',
  'DEPLOYING',
  'VERIFYING',
  'HANDED_OFF',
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
  'PACKING',
  'UPLOADING',
  'DEPLOYING',
  'VERIFYING',
] as const
export type GitDeploymentProgressStatus = (typeof GIT_DEPLOYMENT_PROGRESS_STATUSES)[number]

export const TERMINAL_GIT_DEPLOYMENT_STATUSES = [
  'HANDED_OFF',
  'SUCCEEDED',
  'FAILED',
  'SUPERSEDED',
  'CANCELED',
  'SKIPPED',
] as const

/**
 * SQL predicate matching birth-terminal rows that record an ignored stale
 * push (see `recordStaleGitDeployment` in the webhook intake). Such rows are
 * audit history, never a branch head: "latest known commit" queries must
 * exclude them so an operator redeploy cannot resurrect an ancestor the
 * queue deliberately ignored. Columns are unqualified; use only where
 * `plane_git_deployments` columns are unambiguous.
 */
export const GIT_STALE_DEPLOYMENT_SQL = `(status='SUPERSEDED' and error_code='STALE_PUSH')`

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

export const hasControlCharacters = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

const TRANSITIONS: Record<GitDeploymentStatus, readonly GitDeploymentStatus[]> = {
  QUEUED: ['CLONING', 'FAILED', 'SUPERSEDED', 'CANCELED'],
  CLONING: ['BUILDING', 'PACKING', 'FAILED', 'CANCELED'],
  BUILDING: ['UPLOADING', 'FAILED', 'CANCELED'],
  PACKING: ['UPLOADING', 'FAILED', 'SUPERSEDED', 'CANCELED'],
  UPLOADING: ['DEPLOYING', 'HANDED_OFF', 'FAILED', 'SUPERSEDED', 'CANCELED'],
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
  HANDED_OFF: [],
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
export type SqlRow = Record<string, unknown>

export const GIT_TARGET_TYPES = ['worker', 'app'] as const
export type GitTargetType = (typeof GIT_TARGET_TYPES)[number]

export interface GitTargetDto {
  type: GitTargetType
  id: string
  name: string
}

export interface GitInstallationDto {
  installationId: string
  appId: string
  appSlug?: string | null
  appOwnerLogin?: string | null
  accountLogin: string
  accountType: string
  status: string
  privateKeySecretRef: string | null
  webhookSecretRef: string | null
  createdAt: string | null
  updatedAt: string | null
  bindings?: number
}

export interface GitRepositoryBindingDto {
  hasBuildEnvironment?: boolean
  /** Opaque revision covering repository, status and build environment. */
  revision: string
  bindingId: string
  provider: GitProviderId
  /** GitHub App installation (GitHub rows only). */
  installationId: string | null
  /** Forge connection (GitLab/Gitea rows only). */
  connectionId: string | null
  teamId: string
  cellId: string
  targetType: GitTargetType
  target: GitTargetDto
  workerId: string | null
  workerName: string | null
  containerId: string | null
  containerName: string | null
  repositoryOwner: string
  repositoryName: string
  repository: string
  branch: string
  rootDirectory: string
  watchPaths: string[]
  /** App-target Dockerfile settings. Worker rows keep these NULL/empty. */
  strategy: string | null
  dockerfilePath: string | null
  buildTarget: string | null
  buildArgs: Record<string, string>
  overrides: Record<string, unknown>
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
  targetType: GitTargetType
  target: GitTargetDto
  workerId: string | null
  workerName: string | null
  containerId: string | null
  containerName: string | null
  repositoryOwner: string
  repositoryName: string
  repository: string
  branch: string
  ref: string
  commitSha: string
  beforeCommitSha: string | null
  actorLogin: string | null
  commitMessage: string | null
  commitAuthorLogin: string | null
  rootDirectory: string
  installCommand: string | null
  buildCommand: string | null
  strategy: string | null
  dockerfilePath: string | null
  buildTarget: string | null
  buildArgs: Record<string, string>
  overrides: Record<string, unknown>
  imageBuildId: string | null
  containerDeploymentId: string | null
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
  supersedeRequestedAt: string | null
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

export const text = (value: unknown): string => (value == null ? '' : String(value))
export const nullableText = (value: unknown): string | null =>
  value == null ? null : String(value)
export const numberValue = (value: unknown): number => Number(value)
const nullableNumber = (value: unknown): number | null => (value == null ? null : Number(value))
export const timestamp = (value: unknown): string | null => {
  if (value == null) return null
  if (value instanceof Date) return value.toISOString()
  return new Date(String(value)).toISOString()
}

/** Rows written before the provider column existed are GitHub rows. */
export const providerValue = (value: unknown): GitProviderId =>
  (value == null ? 'github' : String(value)) as GitProviderId

/** Rows written before target generalization are Worker rows. */
export function gitTargetTypeValue(value: unknown): GitTargetType {
  if (value == null || value === 'worker') return 'worker'
  if (value === 'app') return 'app'
  throw new OfControlError(500, `unknown git deployment target type ${String(value)}`)
}

function mapGitTarget(row: SqlRow): GitTargetDto {
  const type = gitTargetTypeValue(row.target_type)
  return type === 'app'
    ? { type, id: text(row.container_id), name: text(row.container_name) }
    : { type, id: text(row.worker_id), name: text(row.worker_name) }
}

export function mapGitInstallation(row: SqlRow): GitInstallationDto {
  return {
    installationId: text(row.installation_id),
    appId: text(row.app_id),
    ...(row.app_slug === undefined ? {} : { appSlug: nullableText(row.app_slug) }),
    ...(row.app_owner_login === undefined
      ? {}
      : { appOwnerLogin: nullableText(row.app_owner_login) }),
    accountLogin: text(row.account_login),
    accountType: text(row.account_type),
    status: text(row.status),
    privateKeySecretRef: nullableText(row.private_key_secret_ref),
    webhookSecretRef: nullableText(row.webhook_secret_ref),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    ...(row.bindings === undefined ? {} : { bindings: numberValue(row.bindings) }),
  }
}

/**
 * Opaque revision of the complete binding state that matters to destructive
 * edits: repository identity, target, status and the sealed build environment.
 * Every binding PUT and build-environment PUT changes it, so a confirmation
 * captured before either write is rejected instead of deleting newer state.
 */
export function gitRepositoryBindingRevision(row: SqlRow): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        text(row.binding_id),
        providerValue(row.provider),
        nullableText(row.installation_id),
        nullableText(row.connection_id),
        text(row.target_type),
        nullableText(row.worker_id),
        nullableText(row.container_id),
        text(row.repo_owner),
        text(row.repo_name),
        text(row.branch),
        text(row.root_directory),
        Array.isArray(row.watch_paths) ? row.watch_paths.map(String) : [],
        nullableText(row.install_command),
        nullableText(row.build_command),
        text(row.status),
        nullableText(row.build_env_revision),
        nullableText(row.build_environment),
      ])
    )
    .digest('hex')
}

export function mapGitRepositoryBinding(row: SqlRow): GitRepositoryBindingDto {
  const owner = text(row.repo_owner)
  const name = text(row.repo_name)
  const target = mapGitTarget(row)
  return {
    ...(row.build_environment ? { hasBuildEnvironment: true } : {}),
    revision: gitRepositoryBindingRevision(row),
    bindingId: text(row.binding_id),
    provider: providerValue(row.provider),
    installationId: nullableText(row.installation_id),
    connectionId: nullableText(row.connection_id),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    targetType: target.type,
    target,
    workerId: nullableText(row.worker_id),
    workerName: nullableText(row.worker_name),
    containerId: nullableText(row.container_id),
    containerName: nullableText(row.container_name),
    repositoryOwner: owner,
    repositoryName: name,
    repository: `${owner}/${name}`,
    branch: text(row.branch),
    rootDirectory: text(row.root_directory),
    watchPaths: Array.isArray(row.watch_paths) ? row.watch_paths.map(String) : [],
    strategy: nullableText(row.strategy_preference),
    dockerfilePath: nullableText(row.dockerfile_path),
    buildTarget: nullableText(row.build_target),
    buildArgs: (row.build_args as Record<string, string> | null) ?? {},
    overrides: (row.build_overrides as Record<string, unknown> | null) ?? {},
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
    targetType: gitTargetTypeValue(row.target_type),
    target: mapGitTarget(row),
    workerId: nullableText(row.worker_id),
    workerName: nullableText(row.worker_name),
    containerId: nullableText(row.container_id),
    containerName: nullableText(row.container_name),
    repositoryOwner: owner,
    repositoryName: name,
    repository: `${owner}/${name}`,
    branch: text(row.branch),
    ref: text(row.ref),
    commitSha: text(row.commit_sha),
    beforeCommitSha: nullableText(row.before_commit_sha),
    actorLogin: nullableText(row.actor_login),
    commitMessage: nullableText(row.commit_message),
    commitAuthorLogin: nullableText(row.commit_author_login),
    rootDirectory: text(row.root_directory),
    installCommand: nullableText(row.install_command),
    buildCommand: nullableText(row.build_command),
    strategy: nullableText(row.strategy_preference),
    dockerfilePath: nullableText(row.dockerfile_path),
    buildTarget: nullableText(row.build_target),
    buildArgs: (row.build_args as Record<string, string> | null) ?? {},
    overrides: (row.build_overrides as Record<string, unknown> | null) ?? {},
    imageBuildId: nullableText(row.image_build_id),
    containerDeploymentId: nullableText(row.container_deployment_id),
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
    supersedeRequestedAt: timestamp(row.supersede_requested_at),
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

export const newResourceId = (prefix: string): string =>
  `${prefix}${randomBytes(16).toString('hex')}`.slice(0, 26)

/** 26-character resource id with a two-letter prefix (shared id shape). */
export const newGitResourceId = newResourceId
