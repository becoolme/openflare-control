/**
 * Durable outbox for git commit statuses.
 *
 * The plane owns intent and ordering: every git deployment state change (and
 * every preview state that blocks a deployment) enqueues one row keyed by the
 * deterministic external id `(provider, repository, commit, context)`. A
 * trusted git-runner claims the oldest due row, writes it to the forge with
 * the credentials it holds, and reports the outcome. Provider outages never
 * lose the desired status: the row stays pending with exponential backoff.
 *
 * Repeated reconciler passes are harmless. The payload digest of the current
 * row is compared on enqueue, so an unchanged status is not queued again; the
 * last delivered digest is kept for diagnostics.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import type { GitDeploymentStatus } from './gitDeployments.js'
import type { GitJobConnection } from './gitDeployments.js'
import type { GitProviderId } from './gitProviders/types.js'
import { sqlFragment } from './sqlFragment.js'

type Queryable = Pick<Pool, 'query'> | PoolClient

export const GIT_COMMIT_STATUS_STATES = ['pending', 'success', 'failure', 'error'] as const
export type GitCommitStatusState = (typeof GIT_COMMIT_STATUS_STATES)[number]

export const GIT_COMMIT_STATUS_CONTEXTS = [
  'openflare/git-deploy',
  'openflare/preview',
  'openflare/app-preview',
] as const
export type GitCommitStatusContext = (typeof GIT_COMMIT_STATUS_CONTEXTS)[number]

export const GIT_DEPLOYMENT_CONTEXT: GitCommitStatusContext = 'openflare/git-deploy'
export const GIT_PREVIEW_CONTEXT: GitCommitStatusContext = 'openflare/preview'
export const GIT_APP_PREVIEW_CONTEXT: GitCommitStatusContext = 'openflare/app-preview'

export const DEFAULT_COMMIT_STATUS_MAX_ATTEMPTS = 8
const BASE_BACKOFF_S = 30
const MAX_BACKOFF_S = 3600
export const COMMIT_STATUS_DELIVERY_DEADLINE_HOURS = 24
export const COMMIT_STATUS_RETENTION_DAYS = 45
const LEASE_MS = 120_000

/** A deploy state maps to one forge state and one operator-facing line. */
export interface GitCommitStatusMapping {
  state: GitCommitStatusState
  description: string
}

/**
 * The single mapping table for deployment states. Descriptions are stable
 * because they are part of the payload digest: renaming one intentionally
 * re-sends the status.
 */
export const GIT_DEPLOYMENT_COMMIT_STATUS: Readonly<
  Record<GitDeploymentStatus, GitCommitStatusMapping>
> = {
  QUEUED: { state: 'pending', description: 'deployment queued' },
  CLONING: { state: 'pending', description: 'cloning repository' },
  BUILDING: { state: 'pending', description: 'build started' },
  PACKING: { state: 'pending', description: 'packing build context' },
  UPLOADING: { state: 'pending', description: 'uploading artifact' },
  DEPLOYING: { state: 'pending', description: 'deploying worker' },
  VERIFYING: { state: 'pending', description: 'verifying deployment' },
  HANDED_OFF: { state: 'pending', description: 'image build queued' },
  SUCCEEDED: { state: 'success', description: 'deployment succeeded' },
  FAILED: { state: 'failure', description: 'deployment failed' },
  SUPERSEDED: { state: 'failure', description: 'deployment superseded by a newer commit' },
  CANCELED: { state: 'failure', description: 'deployment canceled' },
  // Changed-file routing found nothing for this worker; the commit is fine.
  SKIPPED: { state: 'success', description: 'deployment skipped: no relevant changes' },
}

export type GitPreviewBlockingStatus = 'AWAITING_APPROVAL' | 'QUOTA_BLOCKED' | 'BLOCKED'

/** Preview states that never create a deployment row still report a status. */
export const GIT_PREVIEW_COMMIT_STATUS: Readonly<
  Record<GitPreviewBlockingStatus, GitCommitStatusMapping>
> = {
  AWAITING_APPROVAL: { state: 'pending', description: 'preview awaiting approval' },
  QUOTA_BLOCKED: { state: 'failure', description: 'preview blocked: team preview quota reached' },
  BLOCKED: { state: 'failure', description: 'preview blocked' },
}

/**
 * Standalone-app previews keep their own context so one commit that produces
 * both a Worker preview and an app preview never overwrites the other.
 */
export const GIT_APP_PREVIEW_COMMIT_STATUS: Readonly<
  Record<GitPreviewBlockingStatus, GitCommitStatusMapping>
> = {
  AWAITING_APPROVAL: { state: 'pending', description: 'app preview awaiting approval' },
  QUOTA_BLOCKED: {
    state: 'failure',
    description: 'app preview blocked: team preview quota reached',
  },
  BLOCKED: { state: 'failure', description: 'app preview blocked' },
}

/** Terminal image-build outcomes for an app preview checkout. */
export type GitAppPreviewBuildOutcome = 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'SUPERSEDED'

export const GIT_APP_PREVIEW_BUILD_STATUS: Readonly<
  Record<GitAppPreviewBuildOutcome, GitCommitStatusMapping>
> = {
  SUCCEEDED: { state: 'success', description: 'app preview deployed' },
  FAILED: { state: 'failure', description: 'app preview build failed' },
  CANCELED: { state: 'failure', description: 'app preview build canceled' },
  SUPERSEDED: { state: 'failure', description: 'app preview build superseded by a newer commit' },
}

/** In-progress image-build states stay pending on the pull request. */
export type GitAppPreviewBuildProgress = 'PREPARING' | 'BUILDING' | 'PUSHING'

export const GIT_APP_PREVIEW_BUILD_PROGRESS: Readonly<
  Record<GitAppPreviewBuildProgress, GitCommitStatusMapping>
> = {
  PREPARING: { state: 'pending', description: 'app preview build preparing' },
  BUILDING: { state: 'pending', description: 'app preview build started' },
  PUSHING: { state: 'pending', description: 'app preview image pushing' },
}

export interface GitCommitStatusInput {
  provider: GitProviderId | string
  repoOwner: string
  repoName: string
  commitSha: string
  context: GitCommitStatusContext | string
  state: GitCommitStatusState
  description: string
  targetUrl?: string | null
  deploymentId?: string | null
  previewId?: string | null
  teamId?: string | null
  installationId?: string | null
  connectionId?: string | null
}

export interface GitCommitStatusDeliveryRow {
  statusId: string
  /** Fresh identity of this claim; required to report its delivery result. */
  claimId: string
  externalId: string
  provider: string
  repoOwner: string
  repoName: string
  commitSha: string
  context: string
  state: GitCommitStatusState
  description: string
  targetUrl: string | null
  deploymentId: string | null
  previewId: string | null
  /** GitHub App installation the runner mints a status token for. */
  installationId: string | null
  connectionId: string | null
  attempts: number
  maxAttempts: number
}

export interface GitCommitStatusDelivery extends GitCommitStatusDeliveryRow {
  /** Present for GitLab/Gitea; null for GitHub (the runner mints a token). */
  connection?: GitJobConnection
}

export interface GitCommitStatusDeliveryResult {
  delivered: boolean
  error?: string | null
  statusCode?: number | null
  /** Do not retry this payload. */
  permanent?: boolean
}

type SqlRow = Record<string, unknown>
const text = (value: unknown): string => (value == null ? '' : String(value))
const nullableText = (value: unknown): string | null => (value == null ? null : String(value))

/** Keep a provider description within the shared 140-character limit. */
export function commitStatusDescription(value: string, fallback = 'deployment update'): string {
  const clean = value.replace(/\p{Cc}/gu, ' ').trim()
  return (clean || fallback).slice(0, 140)
}

export function deploymentCommitStatus(
  status: GitDeploymentStatus,
  errorCode?: string | null
): GitCommitStatusMapping {
  const base = GIT_DEPLOYMENT_COMMIT_STATUS[status]
  // Infrastructure failures get the provider's `error` state; ordinary build
  // or verification failures stay `failure`.
  if (status === 'FAILED' && errorCode === 'RUNNER_INTERNAL_ERROR') {
    return {
      state: 'error',
      description: commitStatusDescription(`${base.description}: ${errorCode}`),
    }
  }
  if (status === 'FAILED' && errorCode) {
    return {
      state: base.state,
      description: commitStatusDescription(`${base.description}: ${errorCode}`),
    }
  }
  return base
}

export function previewCommitStatus(
  status: GitPreviewBlockingStatus,
  reason?: string | null
): GitCommitStatusMapping {
  if (status === 'BLOCKED' && reason) {
    return {
      state: 'failure',
      description: commitStatusDescription(
        `${GIT_PREVIEW_COMMIT_STATUS[status].description}: ${reason}`
      ),
    }
  }
  return GIT_PREVIEW_COMMIT_STATUS[status]
}

export function appPreviewCommitStatus(
  status: GitPreviewBlockingStatus,
  reason?: string | null
): GitCommitStatusMapping {
  if (status === 'BLOCKED' && reason) {
    return {
      state: 'failure',
      description: commitStatusDescription(
        `${GIT_APP_PREVIEW_COMMIT_STATUS[status].description}: ${reason}`
      ),
    }
  }
  return GIT_APP_PREVIEW_COMMIT_STATUS[status]
}

/**
 * A failed image build caused by the runner itself is an infrastructure
 * `error`; an ordinary build/cancellation failure stays `failure`.
 */
export function appPreviewBuildCommitStatus(
  outcome: GitAppPreviewBuildOutcome,
  errorCode?: string | null
): GitCommitStatusMapping {
  const base = GIT_APP_PREVIEW_BUILD_STATUS[outcome]
  if (outcome === 'FAILED' && errorCode) {
    return {
      state: errorCode === 'RUNNER_INTERNAL_ERROR' ? 'error' : base.state,
      description: commitStatusDescription(`${base.description}: ${errorCode}`),
    }
  }
  return base
}

/** Console page an operator opens to inspect one app preview. */
export function appPreviewConsoleUrl(
  consoleBaseUrl: string | null | undefined,
  appName: string
): string | null {
  const base = consoleBaseUrl?.replace(/\/+$/, '')
  if (!base || !appName) return null
  return `${base}/apps/${encodeURIComponent(appName)}`
}

/** Deterministic id for one forge status target. */
export function commitStatusExternalId(
  input: Pick<GitCommitStatusInput, 'provider' | 'repoOwner' | 'repoName' | 'commitSha' | 'context'>
): string {
  const canonical = [
    input.provider,
    input.repoOwner,
    input.repoName,
    input.commitSha,
    input.context,
  ].join('\n')
  return createHash('sha256').update(canonical).digest('hex')
}

/** Digest of exactly the fields a provider receives. */
export function commitStatusPayloadDigest(
  input: Pick<GitCommitStatusInput, 'state' | 'description' | 'targetUrl'>
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        state: input.state,
        description: input.description,
        targetUrl: input.targetUrl ?? null,
      })
    )
    .digest('hex')
}

export function commitStatusBackoffSeconds(attempts: number): number {
  return Math.min(MAX_BACKOFF_S, BASE_BACKOFF_S * 2 ** Math.max(0, attempts - 1))
}

function newStatusId(): string {
  return `cs${randomBytes(12).toString('hex')}`
}

function newClaimId(): string {
  return `cl${randomBytes(16).toString('hex')}`
}

/**
 * Enqueue or refresh one status row. A row whose payload digest is unchanged
 * is left alone (including its delivered/failed state), so reconciler passes
 * cannot spam the forge. A changed payload resets delivery state and attempts.
 */
export async function enqueueGitCommitStatus(
  db: Queryable,
  input: GitCommitStatusInput
): Promise<void> {
  const externalId = commitStatusExternalId(input)
  const payloadDigest = commitStatusPayloadDigest(input)
  const description = commitStatusDescription(input.description)
  const targetUrl = input.targetUrl ?? null
  await db.query(
    `insert into plane_git_commit_statuses
       (status_id, external_id, provider, deployment_id, preview_id, team_id,
        repo_owner, repo_name, commit_sha, context, state, description, target_url,
        installation_id, connection_id, payload_digest, max_attempts)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     on conflict (external_id) do update set
       provider = excluded.provider,
       deployment_id = coalesce(excluded.deployment_id, plane_git_commit_statuses.deployment_id),
       preview_id = coalesce(excluded.preview_id, plane_git_commit_statuses.preview_id),
       team_id = coalesce(excluded.team_id, plane_git_commit_statuses.team_id),
       repo_owner = excluded.repo_owner,
       repo_name = excluded.repo_name,
       commit_sha = excluded.commit_sha,
       context = excluded.context,
       state = excluded.state,
       description = excluded.description,
       target_url = excluded.target_url,
       installation_id = coalesce(excluded.installation_id, plane_git_commit_statuses.installation_id),
       connection_id = coalesce(excluded.connection_id, plane_git_commit_statuses.connection_id),
       payload_digest = excluded.payload_digest,
       status = 'pending',
       attempts = 0,
       next_attempt_at = now(),
       pending_since = now(),
       lease_expires_at = null,
       claim_id = null,
       runner_id = null,
       last_error = null,
       last_status_code = null,
       updated_at = now()
     where plane_git_commit_statuses.payload_digest <> excluded.payload_digest`,
    [
      newStatusId(),
      externalId,
      input.provider,
      input.deploymentId ?? null,
      input.previewId ?? null,
      input.teamId ?? null,
      input.repoOwner,
      input.repoName,
      input.commitSha,
      input.context,
      input.state,
      description,
      targetUrl,
      input.installationId ?? null,
      input.connectionId ?? null,
      payloadDigest,
      DEFAULT_COMMIT_STATUS_MAX_ATTEMPTS,
    ]
  )
}

function previewMetadata(metadata: unknown): {
  url: string | null
  previewId: string | null
  targetType: 'worker' | 'app'
  consoleUrl: string | null
} {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return { url: null, previewId: null, targetType: 'worker', consoleUrl: null }
  }
  const preview = (metadata as Record<string, unknown>).preview
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) {
    return { url: null, previewId: null, targetType: 'worker', consoleUrl: null }
  }
  const value = preview as Record<string, unknown>
  const rawId = value.previewId
  const previewId = typeof rawId === 'string' && rawId.length <= 64 ? rawId : null
  const targetType = value.targetType === 'app' ? 'app' : 'worker'
  const httpUrl = (raw: unknown, protocols: readonly string[]): string | null => {
    if (typeof raw !== 'string') return null
    try {
      const parsed = new URL(raw)
      return protocols.includes(parsed.protocol) ? parsed.toString() : null
    } catch {
      // ignore: a malformed provider-supplied URL is treated as absent
      return null
    }
  }
  return {
    url: httpUrl(value.url, ['https:']),
    previewId,
    targetType,
    consoleUrl: httpUrl(value.consoleUrl, ['https:', 'http:']),
  }
}

/**
 * Whether a deployment row belongs to a standalone-app pull request preview.
 * The metadata check keeps ordinary app deployments out of the preview status
 * context until production app statuses have their own context.
 */
export function isAppPreviewDeployment(row: Record<string, unknown>): boolean {
  const ref = text(row.ref)
  return (
    text(row.target_type) === 'app' &&
    (ref.startsWith('refs/pull/') || ref.startsWith('refs/merge-requests/')) &&
    previewMetadata(row.metadata).previewId !== null
  )
}

/**
 * Build the status input for a deployment row at its current state. The row
 * must carry the snapshot columns persisted at enqueue time.
 */
export function deploymentCommitStatusInput(
  row: Record<string, unknown>,
  options: { consoleBaseUrl?: string | null; mapping?: GitCommitStatusMapping } = {}
): GitCommitStatusInput {
  const status = text(row.status) as GitDeploymentStatus
  const mapping = options.mapping ?? deploymentCommitStatus(status, nullableText(row.error_code))
  const metadata = previewMetadata(row.metadata)
  const isPreview =
    (text(row.ref).startsWith('refs/pull/') || text(row.ref).startsWith('refs/merge-requests/')) &&
    metadata.previewId !== null
  const isAppPreview =
    isPreview && (text(row.target_type) === 'app' || metadata.targetType === 'app')
  const consoleBase = options.consoleBaseUrl?.replace(/\/+$/, '')
  const consoleTarget = isAppPreview
    ? (metadata.consoleUrl ??
      appPreviewConsoleUrl(consoleBase, text(row.container_name || row.worker_name)))
    : consoleBase
      ? `${consoleBase}/workers/${encodeURIComponent(text(row.worker_name))}`
      : null
  const targetUrl = isPreview ? (mapping.state === 'success' ? metadata.url : consoleTarget) : null
  return {
    provider: text(row.provider) || 'github',
    repoOwner: text(row.repo_owner),
    repoName: text(row.repo_name),
    commitSha: text(row.commit_sha),
    context: isAppPreview
      ? GIT_APP_PREVIEW_CONTEXT
      : isPreview
        ? GIT_PREVIEW_CONTEXT
        : GIT_DEPLOYMENT_CONTEXT,
    state: mapping.state,
    description: mapping.description,
    targetUrl,
    deploymentId: nullableText(row.deployment_id),
    previewId: isPreview ? metadata.previewId : null,
    teamId: nullableText(row.team_id),
    installationId: nullableText(row.installation_id),
    connectionId: nullableText(row.connection_id),
  }
}

/** Enqueue for the deployment's current row (used by the event hook). */
export async function enqueueDeploymentCommitStatus(
  db: Queryable,
  row: Record<string, unknown>
): Promise<void> {
  await enqueueGitCommitStatus(db, deploymentCommitStatusInput(row))
}

async function appPreviewDeploymentForBuild(
  db: Queryable,
  buildId: string
): Promise<Record<string, unknown> | null> {
  const { rows } = await db.query(
    `select * from plane_git_deployments
      where image_build_id=$1 and target_type='app'
      limit 1`,
    [buildId]
  )
  const row = rows[0] as Record<string, unknown> | undefined
  return row && isAppPreviewDeployment(row) ? row : null
}

/**
 * Report a terminal image-build outcome for the app-preview source job that
 * handed the build off. Success is only called after activation; the helper
 * is a no-op for builds that are not linked to an app preview.
 */
export async function enqueueAppPreviewBuildCommitStatus(
  db: Queryable,
  buildId: string,
  outcome: { outcome: GitAppPreviewBuildOutcome; errorCode?: string | null }
): Promise<void> {
  const row = await appPreviewDeploymentForBuild(db, buildId)
  if (!row) return
  await enqueueGitCommitStatus(
    db,
    deploymentCommitStatusInput(row, {
      mapping: appPreviewBuildCommitStatus(outcome.outcome, outcome.errorCode),
    })
  )
}

/** Report an in-progress image-build state as a pending pull-request status. */
export async function enqueueAppPreviewBuildProgressCommitStatus(
  db: Queryable,
  buildId: string,
  progress: GitAppPreviewBuildProgress
): Promise<void> {
  const row = await appPreviewDeploymentForBuild(db, buildId)
  if (!row) return
  await enqueueGitCommitStatus(
    db,
    deploymentCommitStatusInput(row, {
      mapping: GIT_APP_PREVIEW_BUILD_PROGRESS[progress],
    })
  )
}

/**
 * Claim the oldest due delivery for this runner. GitHub rows are always
 * claimable; connection-based providers only when the runner advertises them
 * and a connection cipher is available to decrypt the token.
 */
export async function claimNextGitCommitStatusDelivery(
  pool: Pool,
  runnerId: string,
  providers: readonly string[] = [],
  options: { connectionCipher?: SecretsCipher } = {}
): Promise<GitCommitStatusDelivery | null> {
  const forgeProviders = options.connectionCipher
    ? providers.filter((provider) => provider !== 'github')
    : []
  const claimId = newClaimId()
  const claimed = await pool.query(
    `with due as (
       select status_id from plane_git_commit_statuses
        where status = 'pending' and next_attempt_at <= now()
          and (provider = 'github' or provider = any($3::text[]))
        order by next_attempt_at, created_at, status_id
        limit 1
        for update skip locked)
     update plane_git_commit_statuses s
        set status = 'sending', attempts = s.attempts + 1, updated_at = now(),
            runner_id = $1, lease_expires_at = now() + make_interval(secs => $2::int),
            claim_id = $4
       from due where s.status_id = due.status_id
     returning s.*`,
    [runnerId, Math.ceil(LEASE_MS / 1000), forgeProviders, claimId]
  )
  const row = claimed.rows[0] as SqlRow | undefined
  if (!row) return null
  const delivery: GitCommitStatusDelivery = {
    statusId: text(row.status_id),
    claimId: text(row.claim_id),
    externalId: text(row.external_id),
    provider: text(row.provider),
    repoOwner: text(row.repo_owner),
    repoName: text(row.repo_name),
    commitSha: text(row.commit_sha),
    context: text(row.context),
    state: text(row.state) as GitCommitStatusState,
    description: text(row.description),
    targetUrl: nullableText(row.target_url),
    deploymentId: nullableText(row.deployment_id),
    previewId: nullableText(row.preview_id),
    installationId: nullableText(row.installation_id),
    connectionId: nullableText(row.connection_id),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
  }
  const connectionId = delivery.connectionId
  if (delivery.provider !== 'github' && connectionId && options.connectionCipher) {
    const connection = await pool.query(
      `select connection_id, base_url, token_username, access_token
         from plane_git_connections where connection_id=$1`,
      [connectionId]
    )
    const value = connection.rows[0] as SqlRow | undefined
    if (value) {
      delivery.connection = {
        connectionId: text(value.connection_id),
        baseUrl: text(value.base_url),
        token: options.connectionCipher.decrypt(
          text(value.access_token),
          secretContexts.gitConnectionAccessToken(connectionId)
        ),
        tokenUsername: nullableText(value.token_username),
      }
    }
  }
  return delivery
}

function truncateError(textValue: string | null | undefined): string | null {
  if (!textValue) return null
  return textValue.length > 500 ? `${textValue.slice(0, 500)}…` : textValue
}

export type GitCommitStatusFinishOutcome =
  | { outcome: 'settled'; recorded: true; status: 'delivered' | 'failed' | 'pending' }
  | { outcome: 'replayed'; recorded: false; status: 'delivered' | 'failed' | 'pending' }
  | { outcome: 'not_found'; recorded: false; status: null }
  | {
      outcome: 'rejected'
      recorded: false
      status: string
      reason: 'superseded' | 'expired' | 'runner_mismatch'
    }

/**
 * Record the result of one exact claim. The update can only settle the row
 * while that claim is still current, belongs to this runner and holds an
 * unexpired lease. A result replayed for the claim that already settled the
 * row is idempotent; a superseded, expired or foreign claim is rejected.
 * A failed attempt retries with exponential backoff until `max_attempts` or
 * a permanent failure.
 */
export async function finishGitCommitStatusDelivery(
  db: Queryable,
  statusId: string,
  claimId: string,
  runnerId: string,
  result: GitCommitStatusDeliveryResult
): Promise<GitCommitStatusFinishOutcome> {
  if (result.delivered) {
    const { rows } = await db.query(
      `update plane_git_commit_statuses
          set status='delivered', delivered_digest=payload_digest, delivered_at=now(),
              lease_expires_at=null, last_error=null, last_status_code=$4, updated_at=now()
        where status_id=$1 and claim_id=$2 and runner_id=$3 and status='sending'
          and lease_expires_at > now()
        returning status`,
      [statusId, claimId, runnerId, result.statusCode ?? null]
    )
    if (rows[0]) return { outcome: 'settled', recorded: true, status: 'delivered' }
  } else {
    const { rows } = await db.query(
      `update plane_git_commit_statuses
          set status = case
                when $4::boolean or attempts >= max_attempts then 'failed'
                else 'pending'
              end,
              next_attempt_at = now() + make_interval(secs => least($5::int, $6::int * power(2, greatest(attempts - 1, 0)))::int),
              lease_expires_at=null, last_error=$7, last_status_code=$8, updated_at=now()
        where status_id=$1 and claim_id=$2 and runner_id=$3 and status='sending'
          and lease_expires_at > now()
        returning status`,
      [
        statusId,
        claimId,
        runnerId,
        result.permanent === true,
        MAX_BACKOFF_S,
        BASE_BACKOFF_S,
        truncateError(result.error) ?? 'delivery failed',
        result.statusCode ?? null,
      ]
    )
    const status = text(rows[0]?.status)
    if (status === 'failed' || status === 'pending') {
      return { outcome: 'settled', recorded: true, status }
    }
  }

  const { rows } = await db.query(
    `select status, claim_id, runner_id from plane_git_commit_statuses where status_id=$1`,
    [statusId]
  )
  const row = rows[0] as SqlRow | undefined
  if (!row) return { outcome: 'not_found', recorded: false, status: null }
  const status = text(row.status)
  const currentClaim = nullableText(row.claim_id)
  const currentRunner = nullableText(row.runner_id)
  if (currentClaim === claimId && currentRunner === runnerId) {
    if (status === 'delivered' || status === 'failed' || status === 'pending') {
      return { outcome: 'replayed', recorded: false, status }
    }
    // The row is still sending under this claim but the lease predicate above
    // refused it, so the lease expired (or was swept while we raced).
    return { outcome: 'rejected', recorded: false, status, reason: 'expired' }
  }
  if (status === 'sending' && currentClaim === claimId) {
    return { outcome: 'rejected', recorded: false, status, reason: 'runner_mismatch' }
  }
  return { outcome: 'rejected', recorded: false, status, reason: 'superseded' }
}

export interface CommitStatusSweepResult {
  /** `sending` rows whose lease lapsed (plane or runner crashed mid-send). */
  reclaimed: number
  /** `pending` rows past the delivery deadline, failed. */
  expired: number
  /** Terminal rows past retention, deleted. */
  pruned: number
}

/** Reclaim lapsed sends, fail overdue rows and prune old terminal rows. */
export async function sweepGitCommitStatusOutbox(db: Queryable): Promise<CommitStatusSweepResult> {
  const reclaimed = await db.query(
    `update plane_git_commit_statuses
        set status = case when attempts >= max_attempts then 'failed' else 'pending' end,
            last_error = coalesce(last_error, 'delivery lease expired'),
            lease_expires_at = null, claim_id = null, next_attempt_at = now(), updated_at = now()
      where status = 'sending' and lease_expires_at < now()`
  )
  const expired = await db.query(
    `update plane_git_commit_statuses
        set status = 'failed', claim_id = null, updated_at = now(),
            last_error = 'expired: not delivered within ${sqlFragment(COMMIT_STATUS_DELIVERY_DEADLINE_HOURS)}h'
                         || coalesce(' (last error: ' || last_error || ')', '')
      where status = 'pending'
        and pending_since < now() - interval '${sqlFragment(COMMIT_STATUS_DELIVERY_DEADLINE_HOURS)} hours'`
  )
  const pruned = await db.query(
    `delete from plane_git_commit_statuses
      where status in ('delivered','failed')
        and updated_at < now() - interval '${sqlFragment(COMMIT_STATUS_RETENTION_DAYS)} days'`
  )
  const count = (result: unknown): number =>
    (result as { rowCount?: number | null } | undefined)?.rowCount ?? 0
  return { reclaimed: count(reclaimed), expired: count(expired), pruned: count(pruned) }
}

export interface GitCommitStatusDto {
  statusId: string
  externalId: string
  provider: string
  context: string
  state: GitCommitStatusState
  description: string
  targetUrl: string | null
  status: string
  attempts: number
  maxAttempts: number
  lastError: string | null
  lastStatusCode: number | null
  deliveredAt: string | null
  createdAt: string | null
  updatedAt: string | null
}

export interface GitCommitStatusSummary {
  total: number
  pending: number
  sending: number
  delivered: number
  failed: number
}

export function mapGitCommitStatus(row: Record<string, unknown>): GitCommitStatusDto {
  const timestamp = (value: unknown): string | null => {
    if (value == null) return null
    const date = value instanceof Date ? value : new Date(String(value))
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return {
    statusId: text(row.status_id),
    externalId: text(row.external_id),
    provider: text(row.provider),
    context: text(row.context),
    state: text(row.state) as GitCommitStatusState,
    description: text(row.description),
    targetUrl: nullableText(row.target_url),
    status: text(row.status),
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    lastError: nullableText(row.last_error),
    lastStatusCode: row.last_status_code == null ? null : Number(row.last_status_code),
    deliveredAt: timestamp(row.delivered_at),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  }
}

export function summarizeGitCommitStatuses(
  rows: readonly { status: string }[]
): GitCommitStatusSummary {
  const summary: GitCommitStatusSummary = {
    total: rows.length,
    pending: 0,
    sending: 0,
    delivered: 0,
    failed: 0,
  }
  for (const row of rows) {
    if (row.status === 'pending') summary.pending += 1
    else if (row.status === 'sending') summary.sending += 1
    else if (row.status === 'delivered') summary.delivered += 1
    else if (row.status === 'failed') summary.failed += 1
  }
  return summary
}
