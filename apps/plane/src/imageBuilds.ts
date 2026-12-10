/** Durable image-build queue semantics (image build pipeline §4).
 *
 * The plane owns queue order, leases, attempt fencing and terminal build state.
 * Registry push credentials are assembled only for one claim response by an
 * injectable provider; they are never written to the job row.
 */
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { insertAuditEvent } from './audit.js'
import {
  buildClaimLimits,
  DEFAULT_BUILD_LIMITS,
  type BuildClaimLimits,
  type BuildLimits,
} from './buildLimits.js'
import { DEFAULT_BUILD_CONCURRENCY, lockTeamBuildQuota } from './imageBuildQuotas.js'
import {
  readBuildEnvironment,
  secretBuildVariableNames,
  type BuildVariable,
} from './gitBuildEnvironment.js'
import type { SecretsCipher } from './secretsCipher.js'
import {
  emitImageBuildTerminals,
  type ImageBuildMetricsSink,
  type ImageBuildTerminalMetricInput,
} from './metrics/imageBuilds.js'

export type { ImageBuildMetricsSink } from './metrics/imageBuilds.js'

export const IMAGE_BUILD_PROGRESS_STATUSES = ['PREPARING', 'BUILDING', 'PUSHING'] as const
export type ImageBuildProgressStatus = (typeof IMAGE_BUILD_PROGRESS_STATUSES)[number]
export const IMAGE_BUILD_ACTIVE_STATUSES = IMAGE_BUILD_PROGRESS_STATUSES
export const IMAGE_BUILD_TERMINAL_STATUSES = [
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'SUPERSEDED',
] as const
export const IMAGE_BUILD_STAGES = ['prepare', 'build', 'push'] as const
export type ImageBuildStage = (typeof IMAGE_BUILD_STAGES)[number]

/** The first expired lease is retried once; the second expired lease is terminal. */
export const IMAGE_BUILD_MAX_ATTEMPTS = 2
export const DEFAULT_IMAGE_BUILD_LEASE_MS = 15 * 60_000
export const IMAGE_BUILD_STAGE_LOG_BYTES = 2 * 1024 * 1024
export const IMAGE_BUILD_METADATA_BYTES = 16 * 1024
export const BUILD_LEASE_EXPIRED_MESSAGE =
  'build runner lease expired before the attempt finished; the attempt was fenced'

type SqlRow = Record<string, unknown>
type JsonObject = Record<string, unknown>

const text = (value: unknown): string => String(value)
const nullableText = (value: unknown): string | null => (value == null ? null : String(value))
const timestamp = (value: unknown): string | null =>
  value == null ? null : new Date(String(value)).toISOString()
const timestampMs = (value: unknown): number | null => {
  if (value == null) return null
  const ms = value instanceof Date ? value.getTime() : new Date(String(value)).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * Terminal transitions a transaction has committed in waiting: filled while
 * the transaction runs, emitted by the transaction owner only after commit,
 * so a rollback never counts a transition that did not happen.
 */
type TerminalCollector = ImageBuildTerminalMetricInput[]

async function inTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await fn(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export function normalizeImageBuildLeaseMs(
  value: number | undefined,
  name = 'imageBuilds.leaseMs'
): number {
  const leaseMs = value ?? DEFAULT_IMAGE_BUILD_LEASE_MS
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 6 * 60 * 60_000) {
    throw new Error(`${name} must be an integer between 30000 and 21600000`)
  }
  return leaseMs
}

export interface ImageBuildPushCredentialInput {
  buildId: string
  deploymentId: string
  teamId: string
  cellId: string
  containerId: string
  containerName: string
  attempt: number
}

export interface ImageBuildRegistryCredentials {
  registry: string
  username: string
  password: string
}

export type ImageBuildPushCredentials = ImageBuildRegistryCredentials

export type ImageBuildPushCredentialProvider = (
  input: ImageBuildPushCredentialInput
) => Promise<ImageBuildPushCredentials | null> | ImageBuildPushCredentials | null

/** Read-side registry credential issuer used by manifest verification. The
 * input is the same build attempt identity as the push issuer; implementations
 * must scope the returned credential to `<teamId>/`. */
export type ImageBuildReadCredentialProvider = (
  input: ImageBuildPushCredentialInput
) => Promise<ImageBuildRegistryCredentials | null> | ImageBuildRegistryCredentials | null

/** Until the first-party registry credential issuer exists there is deliberately
 * no ambient credential source: a missing provider means "no claim", never a
 * fallback to an admin token or a host Docker configuration. */
export const defaultImageBuildPushCredentialProvider: ImageBuildPushCredentialProvider = () => null

/** No ambient pull credential exists either: completion verification fails
 * closed until the registry credential issuer (or a test) injects one. */
export const defaultImageBuildReadCredentialProvider: ImageBuildReadCredentialProvider = () => null

export interface ImageBuildClaim {
  buildId: string
  runnerId: string
  status: 'PREPARING'
  deploymentId: string
  teamId: string
  cellId: string
  containerName: string
  strategy: string
  strategyVersion: string
  context: {
    sha256: string
    bytes: number
    expiresAt: string
  }
  dockerfile: string
  target: string | null
  buildArgs: Record<string, string>
  buildEnvironment: { name: string; secret: boolean; value: string }[]
  push: ImageBuildPushCredentials & {
    repository: string
    tag: string
  }
  limits: BuildClaimLimits
  attempt: number
  leaseExpiresAt: string
  heartbeatIntervalMs: number
}

export interface ImageBuildAttemptView {
  buildId: string
  runnerId: string | null
  deploymentId: string
  status: string
  attempt: number
  leaseExpiresAt: string | null
  cancelRequested: boolean
  supersedeRequested: boolean
}

function validCredentialText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= maxBytes &&
    !value.includes('\0') &&
    !/[\r\n]/.test(value)
  )
}

function normalizeRegistry(registry: unknown): string | null {
  if (!validCredentialText(registry, 253)) return null
  if (registry.includes('://') || registry.includes('/') || registry.includes('@')) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,251}(?::[0-9]{1,5})?$/.test(registry)) return null
  const port = registry.includes(':') ? Number(registry.slice(registry.lastIndexOf(':') + 1)) : null
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65_535)) return null
  return registry.toLowerCase()
}

export function normalizeImageBuildRegistryCredentials(
  value: ImageBuildRegistryCredentials | null
): {
  registry: string
  username: string
  password: string
} | null {
  if (!value) return null
  const registry = normalizeRegistry(value.registry)
  if (!registry) return null
  if (!validCredentialText(value.username, 512) || !validCredentialText(value.password, 4096)) {
    return null
  }
  return { registry, username: value.username, password: value.password }
}

function assertEventMetadataSize(metadata: JsonObject): void {
  if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > IMAGE_BUILD_METADATA_BYTES) {
    throw new OfControlError(400, 'metadata exceeds the 16 KiB limit')
  }
}

export async function insertBuildEvent(
  client: PoolClient,
  buildId: string,
  input: {
    state: string
    step?: string
    message?: string | null
    metadata?: JsonObject
  }
): Promise<void> {
  await client.query(
    `insert into plane_image_build_events (build_id, state, step, message, metadata)
     values ($1,$2,$3,$4,$5)`,
    [
      buildId,
      input.state,
      input.step ?? '',
      input.message ?? null,
      JSON.stringify(input.metadata ?? {}),
    ]
  )
}

export interface ImageBuildLeaseExpiryResult {
  requeuedBuildIds: string[]
  failedBuildIds: string[]
  canceledBuildIds: string[]
  supersededBuildIds: string[]
}

type TerminalBuildStatus = 'FAILED' | 'CANCELED' | 'SUPERSEDED'

async function terminalBuildWithClient(
  client: PoolClient,
  row: SqlRow,
  input: {
    status: TerminalBuildStatus
    errorCode: string
    errorMessage: string | null
    step?: string
    message?: string | null
    metadata?: JsonObject
    /** Statuses the build may leave; defaults to the leased states. */
    fromStatuses?: readonly string[]
  },
  terminal?: TerminalCollector
): Promise<boolean> {
  const updated = await client.query(
    `update plane_image_builds
        set status=$5, error_code=$2, error_message=$3,
            cancel_requested_at=case
              when $5='CANCELED' then coalesce(cancel_requested_at, now())
              else cancel_requested_at
            end,
            finished_at=now(), lease_expires_at=null, updated_at=now()
      where build_id=$1 and status = any($4::text[])
      returning build_id`,
    [
      text(row.build_id),
      input.errorCode,
      input.errorMessage,
      [...(input.fromStatuses ?? ['PREPARING', 'BUILDING', 'PUSHING'])],
      input.status,
    ]
  )
  if ((updated.rowCount ?? 0) === 0) return false
  await client.query(
    `update plane_container_deployments
        set status=$5, error_code=$2, error_message=$3,
            spec=coalesce(spec, (
              select active.spec
                from plane_containers owner
                join plane_container_deployments active
                  on active.deployment_id=owner.active_deployment_id
               where owner.container_id=$4
            )),
            finished_at=coalesce(finished_at, now())
      where deployment_id=$1 and status='BUILDING'`,
    [
      text(row.deployment_id),
      input.errorCode,
      input.errorMessage,
      text(row.container_id),
      input.status,
    ]
  )
  await client.query(
    `update plane_containers c
        set status='ERROR', updated_at=now()
      where c.container_id=$1 and c.status='BUILDING'
        and not exists (
          select 1 from plane_image_builds pending
           where pending.container_id=c.container_id
             and pending.status in ('QUEUED','PREPARING','BUILDING','PUSHING')
        )`,
    [text(row.container_id)]
  )
  const metadata = { errorCode: input.errorCode, ...(input.metadata ?? {}) }
  assertEventMetadataSize(metadata)
  await insertBuildEvent(client, text(row.build_id), {
    state: input.status,
    step: input.step ?? 'fail',
    message: input.message ?? input.errorMessage,
    metadata,
  })
  terminal?.push({
    cellId: text(row.cell_id),
    strategy: text(row.strategy),
    state: input.status,
    errorCode: input.errorCode,
    createdAtMs: timestampMs(row.created_at),
    claimedAtMs: timestampMs(row.claimed_at),
  })
  return true
}

export async function cancelImageBuildWithClient(
  client: PoolClient,
  row: SqlRow,
  input: {
    errorMessage?: string | null
    step?: string
    message?: string | null
    metadata?: JsonObject
    fromStatuses?: readonly string[]
  } = {},
  terminal?: TerminalCollector
): Promise<boolean> {
  return terminalBuildWithClient(
    client,
    row,
    {
      status: 'CANCELED',
      errorCode: 'CANCELED',
      errorMessage: input.errorMessage ?? 'canceled by operator',
      step: input.step ?? 'cancel',
      message: input.message ?? input.errorMessage ?? 'canceled by operator',
      metadata: input.metadata,
      fromStatuses: input.fromStatuses,
    },
    terminal
  )
}

async function failBuildWithClient(
  client: PoolClient,
  row: SqlRow,
  input: {
    errorCode: string
    errorMessage: string | null
    step?: string
    message?: string | null
    metadata?: JsonObject
    /** Statuses the build may be failed from; defaults to the leased states. */
    fromStatuses?: readonly string[]
  },
  terminal?: TerminalCollector
): Promise<boolean> {
  return terminalBuildWithClient(client, row, { ...input, status: 'FAILED' }, terminal)
}

/**
 * Reconcile expired leases inside the caller's transaction. An expired first
 * attempt returns to QUEUED exactly once; an expired second attempt is terminal
 * BUILD_LEASE_EXPIRED and fails the linked pending deployment without touching
 * the container's active deployment.
 */
export async function expireImageBuildLeasesWithClient(
  client: PoolClient,
  terminal?: TerminalCollector
): Promise<ImageBuildLeaseExpiryResult> {
  const candidates = await client.query(
    `select build_id, deployment_id, container_id, cell_id, strategy, created_at, claimed_at,
            status, attempt_count, cancel_requested_at, enqueue_seq
       from plane_image_builds
      where status in ('PREPARING','BUILDING','PUSHING')
        and lease_expires_at is not null
        and lease_expires_at <= now()
      order by build_id
      limit 500
      for update skip locked`
  )
  const result: ImageBuildLeaseExpiryResult = {
    requeuedBuildIds: [],
    failedBuildIds: [],
    canceledBuildIds: [],
    supersededBuildIds: [],
  }
  for (const row of candidates.rows as SqlRow[]) {
    const buildId = text(row.build_id)
    const attempt = Number(row.attempt_count)
    const superseded = await supersedeRequested(client, row)
    if (row.cancel_requested_at != null || superseded) {
      const state = row.cancel_requested_at != null ? 'CANCELED' : 'SUPERSEDED'
      if (
        await terminalBuildWithClient(
          client,
          row,
          {
            status: state,
            errorCode: state,
            errorMessage:
              state === 'CANCELED' ? 'canceled by operator' : 'build superseded by a newer build',
            step: 'lease-expiry',
            message:
              state === 'CANCELED'
                ? 'canceled build reached lease expiry without a runner terminal report'
                : 'superseded build reached lease expiry without a runner terminal report',
            metadata: { expiredAttempt: attempt },
          },
          terminal
        )
      ) {
        if (state === 'CANCELED') result.canceledBuildIds.push(buildId)
        else result.supersededBuildIds.push(buildId)
      }
      continue
    }
    if (attempt < IMAGE_BUILD_MAX_ATTEMPTS) {
      const requeued = await client.query(
        `update plane_image_builds
            set status='QUEUED', runner_id=null, claimed_at=null, lease_expires_at=null, heartbeat_at=null,
                updated_at=now()
          where build_id=$1 and status in ('PREPARING','BUILDING','PUSHING')
            and lease_expires_at is not null and lease_expires_at <= now()
          returning build_id`,
        [buildId]
      )
      if ((requeued.rowCount ?? 0) > 0) {
        result.requeuedBuildIds.push(buildId)
        await insertBuildEvent(client, buildId, {
          state: 'QUEUED',
          step: 'lease-expiry',
          message: 'build runner lease expired; attempt requeued',
          metadata: { expiredAttempt: attempt },
        })
      }
      continue
    }
    if (
      await failBuildWithClient(
        client,
        row,
        {
          errorCode: 'BUILD_LEASE_EXPIRED',
          errorMessage: BUILD_LEASE_EXPIRED_MESSAGE,
          step: 'lease-expiry',
          message: 'build runner lease expired; attempt budget exhausted',
          metadata: { expiredAttempt: attempt },
        },
        terminal
      )
    ) {
      result.failedBuildIds.push(buildId)
    }
  }
  return result
}

export async function expireImageBuildLeases(
  pool: Pool,
  options: { metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildLeaseExpiryResult> {
  const terminal: TerminalCollector = []
  const result = await inTransaction(pool, (client) =>
    expireImageBuildLeasesWithClient(client, terminal)
  )
  emitImageBuildTerminals(options.metrics, terminal)
  return result
}

export interface ImageBuildQueueCancellationResult {
  canceledBuildIds: string[]
}

export async function cancelQueuedImageBuilds(
  pool: Pool,
  options: { metrics?: ImageBuildMetricsSink; reason?: string } = {}
): Promise<ImageBuildQueueCancellationResult> {
  const terminal: TerminalCollector = []
  const result = await inTransaction(pool, async (client) => {
    const selected = await client.query(
      `select b.*, c.name as container_name
         from plane_image_builds b
         join plane_containers c on c.container_id=b.container_id
        where b.status='QUEUED'
        order by b.enqueue_seq
        limit 500
        for update of b skip locked`
    )
    const canceledBuildIds: string[] = []
    for (const row of selected.rows as SqlRow[]) {
      const canceled = await cancelImageBuildWithClient(
        client,
        row,
        {
          errorMessage: 'image builds are disabled on this control plane',
          step: 'feature-disabled',
          message: 'queued build canceled because image builds are disabled',
          metadata: { reason: options.reason ?? 'image-builds-disabled' },
          fromStatuses: ['QUEUED'],
        },
        terminal
      )
      if (!canceled) continue
      canceledBuildIds.push(text(row.build_id))
      await insertAuditEvent(client, {
        actorKind: 'system',
        actorId: 'image-builds-disabled',
        teamId: text(row.team_id),
        action: 'container.build.cancel',
        resourceKind: 'container.build',
        resourceId: text(row.build_id),
        details: {
          containerId: text(row.container_id),
          containerName: text(row.container_name),
          deploymentId: text(row.deployment_id),
          buildId: text(row.build_id),
          sha256: text(row.source_ref),
          strategy: text(row.strategy),
          outcome: 'CANCELED',
          reason: options.reason ?? 'image-builds-disabled',
        },
      })
    }
    return { canceledBuildIds }
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return result
}

export function buildAttemptFenceError(): OfControlError {
  return new OfControlError(
    409,
    'Build attempt is no longer owned by this runner',
    'OF_BUILD_ATTEMPT_FENCED'
  )
}

/** Lock one build row inside the caller's transaction after reconciling
 * expired leases. Completion uses this lower-level row lock because a
 * successful terminal row is the idempotent-replay path rather than a fence;
 * every other mutation must use `lockImageBuildAttempt`. */
export async function lockImageBuildRow(
  client: PoolClient,
  buildId: string,
  terminal?: TerminalCollector
): Promise<SqlRow> {
  await expireImageBuildLeasesWithClient(client, terminal)
  const selected = await client.query(
    `select *, (lease_expires_at is not null and lease_expires_at > now()) as lease_active
       from plane_image_builds
      where build_id=$1
      for update`,
    [buildId]
  )
  const row = selected.rows[0] as SqlRow | undefined
  if (!row) {
    throw new OfControlError(404, 'Image build not found', 'OF_BUILD_NOT_FOUND')
  }
  return row
}

export function assertImageBuildAttemptOwnership(
  row: SqlRow,
  runnerId: string,
  attempt: number
): void {
  if (
    !(IMAGE_BUILD_ACTIVE_STATUSES as readonly string[]).includes(text(row.status)) ||
    row.runner_id == null ||
    text(row.runner_id) !== runnerId ||
    Number(row.attempt_count) !== attempt ||
    row.lease_active !== true
  ) {
    throw buildAttemptFenceError()
  }
}

export async function lockImageBuildAttempt(
  client: PoolClient,
  buildId: string,
  runnerId: string,
  attempt: number,
  terminal?: TerminalCollector
): Promise<SqlRow> {
  const row = await lockImageBuildRow(client, buildId, terminal)
  assertImageBuildAttemptOwnership(row, runnerId, attempt)
  return row
}

export async function supersedeRequested(client: PoolClient, row: SqlRow): Promise<boolean> {
  const newer = await client.query(
    `select 1
       from plane_image_builds newer
      where newer.container_id=$1
        and newer.build_id <> $2
        and newer.enqueue_seq > $3
      limit 1`,
    [text(row.container_id), text(row.build_id), Number(row.enqueue_seq)]
  )
  return (newer.rowCount ?? 0) > 0
}

export async function attemptView(client: PoolClient, row: SqlRow): Promise<ImageBuildAttemptView> {
  return {
    buildId: text(row.build_id),
    runnerId: nullableText(row.runner_id),
    deploymentId: text(row.deployment_id),
    status: text(row.status),
    attempt: Number(row.attempt_count),
    leaseExpiresAt: timestamp(row.lease_expires_at),
    cancelRequested: row.cancel_requested_at != null,
    supersedeRequested: await supersedeRequested(client, row),
  }
}

/**
 * Runnable queued builds in FIFO order: a verified, unexpired context, retry
 * budget left, no other active build for the same container, and a free
 * running slot under the team's `buildConcurrency` (claimed builds only; the
 * queued total was already bounded at enqueue). Teams at their limit are
 * skipped, so one busy team does not hold the head of the queue.
 * Parameters: $1 max attempts, $2 default build concurrency, and $3 the team
 * when `forTeam` is set.
 */
function runnableImageBuildsSql(forTeam: boolean): string {
  return `
     from plane_image_builds b
     join plane_containers c on c.container_id=b.container_id
     join plane_container_uploads u
       on u.team_id=b.team_id and u.cell_id=b.cell_id and u.container_name=c.name
      and u.sha256=b.source_ref and u.status='READY'
     left join plane_team_quotas q on q.team_id=b.team_id
    where b.status='QUEUED'
      and b.attempt_count < $1::int
      and c.deleted_at is null
      and u.expires_at > now()
      and not exists (
        select 1
          from plane_image_builds active
         where active.container_id=b.container_id
           and active.status in ('PREPARING','BUILDING','PUSHING')
      )
      and coalesce(q.build_concurrency, $2::int) > (
        select count(*)
          from plane_image_builds running
         where running.team_id=b.team_id
           and running.status in ('PREPARING','BUILDING','PUSHING')
      )
      ${forTeam ? 'and b.team_id=$3' : ''}
    order by b.enqueue_seq asc`
}

export const BUILD_ENV_UNREADABLE_CODE = 'OF_BUILD_ENV_UNREADABLE'
export const BUILD_ENV_UNREADABLE_MESSAGE =
  'The app build environment could not be read; set the build variables again and redeploy'
export const BUILD_ARG_SECRET_COLLISION_CODE = 'OF_BUILD_ARG_SECRET_COLLISION'
export const BUILD_ARG_SECRET_COLLISION_MESSAGE =
  'A build argument now shares its name with a sealed build secret; rename one and redeploy'
const SKIPPED_UNREADABLE = Symbol('skipped-unclaimable-build')
const CLAIM_MAX_UNREADABLE_SKIPS = 8

/**
 * Atomically claim the oldest runnable queued image build. The queue scan uses
 * FOR UPDATE SKIP LOCKED; a missing push credential provider result leaves the
 * row queued and returns null, so the default installation fails closed.
 */
export async function claimNextImageBuild(
  pool: Pool,
  runnerId: string,
  options: {
    leaseMs?: number
    /** Validated limits (main.ts parses them at startup); defaults otherwise. */
    limits?: BuildLimits
    pushCredentialProvider?: ImageBuildPushCredentialProvider
    /** Decrypts the app's sealed build environment into the claim response.
     * A build whose app has sealed variables is not claimable without it:
     * the claim fails closed (null, row stays QUEUED) rather than handing a
     * runner a job stripped of its build secrets. */
    secrets?: SecretsCipher
    metrics?: ImageBuildMetricsSink
  } = {}
): Promise<ImageBuildClaim | null> {
  const leaseMs = normalizeImageBuildLeaseMs(options.leaseMs)
  const limits = buildClaimLimits(options.limits ?? DEFAULT_BUILD_LIMITS)
  const provider = options.pushCredentialProvider ?? defaultImageBuildPushCredentialProvider
  // Each attempt is its own transaction, so each gets its own collector:
  // terminal metrics are emitted only after that transaction commits.
  const execute = (
    terminal: TerminalCollector
  ): Promise<ImageBuildClaim | null | typeof SKIPPED_UNREADABLE> =>
    inTransaction(pool, async (client) => {
      await expireImageBuildLeasesWithClient(client, terminal)
      // Pick the team first without locking rows, then take that team's build
      // quota lock before locking any build row. Enqueue takes the same lock
      // and then supersedes queued rows, so holding a row lock while waiting
      // for the team lock could deadlock. Under the lock, the running-build
      // count below is current, so concurrent claims for one team cannot
      // exceed its `buildConcurrency`.
      const candidate = await client.query(
        `select b.team_id ${runnableImageBuildsSql(false)} limit 1`,
        [IMAGE_BUILD_MAX_ATTEMPTS, DEFAULT_BUILD_CONCURRENCY]
      )
      const candidateTeam = candidate.rows[0]?.team_id as string | undefined
      if (!candidateTeam) return null
      await lockTeamBuildQuota(client, candidateTeam)
      const selected = await client.query(
        `select b.*, c.name as container_name, c.cluster_id as container_cell_id,
                c.build_environment as container_build_environment,
                u.expires_at as context_expires_at
           ${runnableImageBuildsSql(true)}
          limit 1
          for update of b skip locked`,
        [IMAGE_BUILD_MAX_ATTEMPTS, DEFAULT_BUILD_CONCURRENCY, candidateTeam]
      )
      const row = selected.rows[0] as SqlRow | undefined
      if (!row) return null

      // Decrypt the app's sealed build environment for this claim only. The
      // values live on the container row (never the job row) and travel in
      // memory to the runner, which registers them with its redactor before
      // any child process starts (§4.2, §6).
      const sealedEnvironment =
        row.container_build_environment == null ? null : text(row.container_build_environment)
      if (sealedEnvironment !== null && !options.secrets) return null
      let buildEnvironment: BuildVariable[] = []
      if (sealedEnvironment) {
        try {
          buildEnvironment = readBuildEnvironment(options.secrets!, sealedEnvironment)
        } catch {
          // ignore: the build is failed below with a generic code; decryption
          // detail is deliberately not surfaced.
          // An undecryptable or invalid sealed environment (for example after a
          // key rotation) can never become claimable. Fail this build so it
          // does not sit at the head of the queue and starve every other team.
          // The error is deliberately generic: no ciphertext or parse detail.
          await failBuildWithClient(
            client,
            row,
            {
              errorCode: BUILD_ENV_UNREADABLE_CODE,
              errorMessage: BUILD_ENV_UNREADABLE_MESSAGE,
              step: 'claim',
              fromStatuses: ['QUEUED'],
            },
            terminal
          )
          return SKIPPED_UNREADABLE
        }
      }

      // Enqueue rejects build arguments that reuse a sealed secret name, but
      // the environment can change while the build waits. Re-check against the
      // environment this claim would deliver: a public build argument with a
      // secret's name would put the secret in image metadata (§9.2). The
      // message names no variable and carries no value.
      const queuedBuildArgs = (row.build_args as Record<string, string> | null) ?? {}
      const secretNames = secretBuildVariableNames(buildEnvironment)
      if (Object.keys(queuedBuildArgs).some((argName) => secretNames.has(argName))) {
        await failBuildWithClient(
          client,
          row,
          {
            errorCode: BUILD_ARG_SECRET_COLLISION_CODE,
            errorMessage: BUILD_ARG_SECRET_COLLISION_MESSAGE,
            step: 'claim',
            fromStatuses: ['QUEUED'],
          },
          terminal
        )
        return SKIPPED_UNREADABLE
      }

      const buildId = text(row.build_id)
      const deploymentId = text(row.deployment_id)
      const teamId = text(row.team_id)
      const cellId = text(row.cell_id)
      const containerName = text(row.container_name)
      const attempt = Number(row.attempt_count) + 1
      const credentials = normalizeImageBuildRegistryCredentials(
        await provider({
          buildId,
          deploymentId,
          teamId,
          cellId,
          containerId: text(row.container_id),
          containerName,
          attempt,
        })
      )
      // No registry credential means no claim. Because this transaction has not
      // updated the row, the job remains QUEUED rather than being leased to a
      // runner that could never finish the push.
      if (!credentials) return null

      const updated = await client.query(
        `update plane_image_builds
          set status='PREPARING', runner_id=$2, claimed_at=now(), heartbeat_at=now(),
              lease_expires_at=now() + ($3::int * interval '1 millisecond'),
              attempt_count=attempt_count+1, updated_at=now()
        where build_id=$1 and status='QUEUED'
        returning *`,
        [buildId, runnerId, leaseMs]
      )
      const claimed = updated.rows[0] as SqlRow | undefined
      if (!claimed) return null
      const leaseExpiresAt = timestamp(claimed.lease_expires_at)
      if (!leaseExpiresAt) throw new OfControlError(500, 'Image build claim did not round-trip')
      await insertBuildEvent(client, buildId, {
        state: 'PREPARING',
        step: 'claim',
        message: 'image build claimed',
        metadata: { attempt, leaseExpiresAt },
      })
      return {
        buildId,
        runnerId,
        status: 'PREPARING',
        deploymentId,
        teamId,
        cellId,
        containerName,
        strategy: text(claimed.strategy),
        strategyVersion: text(claimed.strategy_version),
        context: {
          sha256: text(claimed.source_ref),
          bytes: Number(claimed.source_bytes),
          expiresAt: timestamp(row.context_expires_at) ?? new Date(0).toISOString(),
        },
        dockerfile: text(claimed.dockerfile_path),
        target: nullableText(claimed.target),
        buildArgs: (claimed.build_args as Record<string, string> | null) ?? {},
        // Memory-only: decrypted above from the container's sealed column.
        // Runtime container secrets are never substituted into a build.
        buildEnvironment,
        push: {
          ...credentials,
          repository: `${teamId}/${containerName}`,
          tag: `build-${buildId}`,
        },
        limits,
        attempt,
        leaseExpiresAt,
        heartbeatIntervalMs: Math.floor(leaseMs / 5),
      }
    })
  try {
    // A build failed at claim (unreadable sealed environment or a build
    // argument colliding with a secret) commits on its own,
    // then the scan continues so the next runnable build is still claimed.
    for (let skipped = 0; skipped < CLAIM_MAX_UNREADABLE_SKIPS; skipped++) {
      const terminal: TerminalCollector = []
      const claim = await execute(terminal)
      emitImageBuildTerminals(options.metrics, terminal)
      if (claim !== SKIPPED_UNREADABLE) return claim
    }
    return null
  } catch (error) {
    const pgError = error as { code?: unknown; constraint?: unknown }
    if (
      pgError.code === '23505' &&
      pgError.constraint === 'plane_image_builds_one_active_per_container'
    ) {
      return null
    }
    throw error
  }
}

export interface ImageBuildMutationInput {
  runnerId: string
  attempt: number
}

export async function heartbeatImageBuild(
  pool: Pool,
  buildId: string,
  input: ImageBuildMutationInput,
  options: { leaseMs?: number; metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildAttemptView> {
  const leaseMs = normalizeImageBuildLeaseMs(options.leaseMs)
  const terminal: TerminalCollector = []
  const view = await inTransaction(pool, async (client) => {
    await lockImageBuildAttempt(client, buildId, input.runnerId, input.attempt, terminal)
    const updated = await client.query(
      `update plane_image_builds
          set heartbeat_at=now(),
              lease_expires_at=now() + ($2::int * interval '1 millisecond'),
              updated_at=now()
        where build_id=$1
        returning *`,
      [buildId, leaseMs]
    )
    return attemptView(client, updated.rows[0] as SqlRow)
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return view
}

export interface ImageBuildStateInput extends ImageBuildMutationInput {
  state: ImageBuildProgressStatus
  step?: string
  message?: string | null
  metadata?: JsonObject
}

export async function transitionImageBuildState(
  pool: Pool,
  buildId: string,
  input: ImageBuildStateInput,
  options: { leaseMs?: number; metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildAttemptView> {
  const leaseMs = normalizeImageBuildLeaseMs(options.leaseMs)
  const terminal: TerminalCollector = []
  const view = await inTransaction(pool, async (client) => {
    const row = await lockImageBuildAttempt(
      client,
      buildId,
      input.runnerId,
      input.attempt,
      terminal
    )
    const current = text(row.status) as ImageBuildProgressStatus
    const order: Record<ImageBuildProgressStatus, number> = {
      PREPARING: 1,
      BUILDING: 2,
      PUSHING: 3,
    }
    const allowed = input.state === current || order[input.state] === order[current] + 1
    if (!allowed) {
      throw new OfControlError(
        409,
        `Image build cannot transition from ${current} to ${input.state}`,
        'OF_BUILD_STATE_INVALID'
      )
    }
    const updated = await client.query(
      `update plane_image_builds
          set status=$2, heartbeat_at=now(),
              lease_expires_at=now() + ($3::int * interval '1 millisecond'),
              updated_at=now()
        where build_id=$1
        returning *`,
      [buildId, input.state, leaseMs]
    )
    const metadata = { ...(input.metadata ?? {}), attempt: input.attempt }
    assertEventMetadataSize(metadata)
    await insertBuildEvent(client, buildId, {
      state: input.state,
      step: input.step ?? 'state',
      message: input.message ?? null,
      metadata,
    })
    return attemptView(client, updated.rows[0] as SqlRow)
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return view
}

export interface ImageBuildContextAccess {
  storageKey: string
  sha256: string
  bytes: number
  expiresAt: string
}

/** Fence and resolve the one build-owned context object. The object key is
 * derived from buildId through the build row/upload digest; the runner never
 * supplies an arbitrary object key or signed URL. */
export async function lockImageBuildContext(
  pool: Pool,
  buildId: string,
  input: ImageBuildMutationInput,
  options: { metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildContextAccess> {
  const terminal: TerminalCollector = []
  const access = await inTransaction(pool, async (client) => {
    const row = await lockImageBuildAttempt(
      client,
      buildId,
      input.runnerId,
      input.attempt,
      terminal
    )
    const uploads = await client.query(
      `select u.storage_key, u.sha256, u.bytes, u.expires_at
         from plane_container_uploads u
         join plane_containers c
           on c.team_id=u.team_id and c.cluster_id=u.cell_id and c.name=u.container_name
        where c.container_id=$1
          and u.team_id=$2 and u.cell_id=$3 and u.sha256=$4 and u.status='READY'
        limit 1`,
      [text(row.container_id), text(row.team_id), text(row.cell_id), text(row.source_ref)]
    )
    const upload = uploads.rows[0] as SqlRow | undefined
    if (!upload || new Date(String(upload.expires_at)).getTime() <= Date.now()) {
      throw new OfControlError(410, 'Build context upload has expired', 'OF_BUILD_CONTEXT_EXPIRED')
    }
    return {
      storageKey: text(upload.storage_key),
      sha256: text(upload.sha256),
      bytes: Number(upload.bytes),
      expiresAt: timestamp(upload.expires_at) ?? new Date(0).toISOString(),
    }
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return access
}

const STAGE_STATUSES: Record<ImageBuildStage, readonly ImageBuildProgressStatus[]> = {
  prepare: ['PREPARING'],
  build: ['BUILDING'],
  push: ['PUSHING'],
}

export interface ImageBuildStageLogInput extends ImageBuildMutationInput {
  stage: ImageBuildStage
  stdout: string
  stderr: string
  truncated: boolean
}

export async function recordImageBuildStageLog(
  pool: Pool,
  buildId: string,
  input: ImageBuildStageLogInput,
  options: { metrics?: ImageBuildMetricsSink } = {}
): Promise<{ stage: ImageBuildStage; attempt: number }> {
  const terminal: TerminalCollector = []
  const written = await inTransaction(pool, async (client) => {
    const row = await lockImageBuildAttempt(
      client,
      buildId,
      input.runnerId,
      input.attempt,
      terminal
    )
    if (!STAGE_STATUSES[input.stage].includes(text(row.status) as ImageBuildProgressStatus)) {
      throw new OfControlError(
        409,
        `Image build is not in the ${input.stage} stage`,
        'OF_BUILD_STAGE_INVALID'
      )
    }
    const written = await client.query(
      `insert into plane_build_stage_logs(build_id,attempt,stage,stdout,stderr,truncated)
       values ($1,$2,$3,$4,$5,$6)
       on conflict(build_id,attempt,stage) do nothing
       returning stage`,
      [buildId, input.attempt, input.stage, input.stdout, input.stderr, input.truncated]
    )
    if ((written.rowCount ?? 0) === 0) {
      const same = await client.query(
        `select 1 from plane_build_stage_logs
          where build_id=$1 and attempt=$2 and stage=$3 and stdout=$4 and stderr=$5 and truncated=$6`,
        [buildId, input.attempt, input.stage, input.stdout, input.stderr, input.truncated]
      )
      if ((same.rowCount ?? 0) === 0) {
        throw new OfControlError(
          409,
          'Stage output already recorded for this attempt',
          'OF_BUILD_STAGE_LOG_CONFLICT'
        )
      }
    }
    return { stage: input.stage, attempt: input.attempt }
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return written
}

export interface ImageBuildFailInput extends ImageBuildMutationInput {
  errorCode: string
  errorMessage: string | null
  step?: string
  message?: string | null
  metadata?: JsonObject
}

/** Terminal runner report. Activation is deliberately untouched, so the
 * previous deployment keeps serving. */
export async function failImageBuild(
  pool: Pool,
  buildId: string,
  input: ImageBuildFailInput,
  options: { metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildAttemptView> {
  const terminal: TerminalCollector = []
  const view = await inTransaction(pool, async (client) => {
    const row = await lockImageBuildAttempt(
      client,
      buildId,
      input.runnerId,
      input.attempt,
      terminal
    )
    let terminalStatus: TerminalBuildStatus = 'FAILED'
    if (input.errorCode === 'CANCELED') {
      if (row.cancel_requested_at == null) {
        throw new OfControlError(
          409,
          'Build cancellation was not requested',
          'OF_BUILD_CANCEL_NOT_REQUESTED'
        )
      }
      terminalStatus = 'CANCELED'
    } else if (input.errorCode === 'SUPERSEDED') {
      if (!(await supersedeRequested(client, row))) {
        throw new OfControlError(
          409,
          'Build supersede was not requested',
          'OF_BUILD_SUPERSEDE_NOT_REQUESTED'
        )
      }
      terminalStatus = 'SUPERSEDED'
    }
    const errorMessage =
      input.errorMessage ??
      (terminalStatus === 'CANCELED'
        ? 'canceled by operator'
        : terminalStatus === 'SUPERSEDED'
          ? 'build superseded by a newer build'
          : null)
    const failed = await terminalBuildWithClient(
      client,
      row,
      {
        status: terminalStatus,
        errorCode: input.errorCode,
        errorMessage,
        step: input.step ?? 'runner-report',
        message: input.message ?? errorMessage,
        metadata: { ...(input.metadata ?? {}), attempt: input.attempt },
      },
      terminal
    )
    if (!failed) throw buildAttemptFenceError()
    const updated = await client.query('select * from plane_image_builds where build_id=$1', [
      buildId,
    ])
    return attemptView(client, updated.rows[0] as SqlRow)
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return view
}
