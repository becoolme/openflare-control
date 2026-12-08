import { resolveMount } from './r2Mounts.js'
import { storeCellReport } from './resourceHistory.js'
import type { MetricsStore } from './metrics/store.js'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  OfControlError,
  bundleKeyFor,
  computeDesiredScope,
  fenceAttestationForEnvelope,
  latestDesiredEnvelope,
  recordDesiredAck,
  signAndRecordCellPublication,
  ofDesiredAckSchema,
  type BundleStore,
  type OfControlStore,
} from 'openflare-control'
import { collectRenderInputs } from './renderInputs.js'
import { cellReportSchema } from './cellReport.js'
import { containerStatusPushSchema, storeContainerStatus } from './containerStatus.js'
import type { Pool } from 'pg'
import type { SnapshotSigningContext } from 'openflare-control'
import { createAdminApp } from './admin/index.js'
import { createPreviewHandler, PREVIEW_LIVE_SQL, teardownPreviews } from './gitPreviews.js'
import { buildManagementCatalog } from './mcp/catalog.js'
import { createOAuthApp, type McpOauthConfig } from './mcp/oauth.js'
import { createMcpApp } from './mcp/server.js'
import { readBody, withAdvisoryLocks } from './admin/context.js'
import {
  BROWSER_RUN_ARTIFACT_BYTES_HEADER,
  BROWSER_RUN_ARTIFACT_CONTENT_TYPE_HEADER,
  BROWSER_RUN_ARTIFACT_SHA256_HEADER,
  DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES,
  browserArtifactSha256,
  browserRunArtifactRef,
  contentTypeMatchesAction,
} from './browserRunArtifacts.js'
import { browserRunPayloadForCell } from './browserRunPayload.js'
import {
  D1_TRANSFER_ARTIFACT_ID_SHAPE,
  D1_TRANSFER_BYTES_HEADER,
  D1_TRANSFER_SHA256_HEADER,
  DEFAULT_D1_TRANSFER_MAX_BYTES,
  d1TransferExportRef,
  mintD1TransferArtifactId,
} from './d1TransferArtifacts.js'

const digestShape64 = /^[0-9a-f]{64}$/
import {
  registerGitConnectionWebhook,
  registerGitHubWebhook,
  resolveGitHubWebhookSecret,
} from './githubWebhook.js'
import { listGitProviders } from './gitProviders/index.js'
import { resolveGitRunnerToken } from './gitRunnerAuth.js'
import {
  BACKUP_HEARTBEAT_LEASE_MS,
  BACKUP_LEGACY_LEASE_MS,
  expireStaleBackupJobs,
} from './backupLeases.js'
import { enqueueBackupJob } from './backupEnqueue.js'
import { mapBackupSettings } from './admin/volumeBackups.js'
import { VOLUME_BACKUP_OP_KIND } from './volumeBackups.js'
import {
  CONTAINER_EXEC_OP_KIND,
  expireContainerExecs,
  parseContainerExecDoneResult,
} from './containerExec.js'
import {
  applyVolumeBackupAck,
  auditVolumeBackupDone,
  finishFailedVolumeBackup,
  registerCellVolumeBackupRoutes,
  verifyVolumeBackupDone,
  volumeBackupDoneRef,
} from './cellVolumeBackups.js'
import { enqueueNotification } from './notifications/outbox.js'
import {
  errorIdentityMiddleware,
  reportError,
  requestContextFromHono,
  requestObservabilityMiddleware,
  type ErrorExportQueue,
} from './observability.js'
import { StepUpRequiredError } from './stepUp/enforce.js'

const meterBatchSchema = z
  .object({
    schemaVersion: z.number().int().min(1),
    podId: z.string().min(1).max(256),
    bootId: z.string().min(1).max(256),
    seq: z.number().int().min(0),
    windowStart: z.string().min(1).max(64),
    windowEnd: z.string().min(1).max(64),
    entries: z
      .array(
        z
          .object({
            workerId: z.string().min(1).max(512),
            requests: z.number().int().min(0),
            requestBytes: z.number().int().min(0),
            responseBytes: z.number().int().min(0),
            subrequests: z.record(z.string(), z.number().int().min(0)),
            cronInvocations: z.number().int().min(0),
            errors: z.number().int().min(0),
          })
          .strict()
      )
      .max(4096),
  })
  .strict()

/**
 * Tolerated clock skew between a cell and the plane when matching a meter
 * window against a worker placement. It bounds how far outside its tenure a
 * cell can attribute usage to a worker it owned.
 */
const METER_PLACEMENT_SKEW_MS = 120_000

/**
 * Worker ids the cell owned for the whole of [windowStart, windowEnd] (within
 * the skew allowance), per the append-only plane_worker_placements history.
 * Usage is attributed to windowStart, so a window that merely overlaps a
 * placement could backdate usage into a period the cell never owned.
 */
async function ownedMeterWorkers(
  pool: Pool,
  cellId: string,
  workerIds: string[],
  windowStart: Date,
  windowEnd: Date
): Promise<Set<string>> {
  const ids = [...new Set(workerIds)]
  if (ids.length === 0) return new Set()
  const { rows } = await pool.query<{ worker_id: string }>(
    `select distinct worker_id from plane_worker_placements
      where cell_id=$1 and worker_id=any($2::text[])
        and placed_at <= $3 and (removed_at is null or removed_at >= $4)`,
    [
      cellId,
      ids,
      new Date(windowStart.getTime() + METER_PLACEMENT_SKEW_MS),
      new Date(windowEnd.getTime() - METER_PLACEMENT_SKEW_MS),
    ]
  )
  return new Set(rows.map((r) => r.worker_id))
}

export interface AppDeps {
  store: OfControlStore
  pool: Pool
  /** Per-bucket SQLite metrics (cell reports, host and container samples). */
  metrics: MetricsStore
  errorExporter?: ErrorExportQueue
  bundleStore: BundleStore
  /** Management API token — required, distinct from every cell token. */
  adminToken?: string
  /** Console admin password for session sign-in (CONSOLE_AUTH_PASSWORD[_FILE]). */
  consolePassword?: string
  /** Console session lifetimes (defaults: 12 h idle, 7 d absolute). */
  consoleSessions?: { idleTtlMs?: number; absoluteTtlMs?: number }
  /** The console's public origin (CONSOLE_PUBLIC_ORIGIN): the only origin
      passkeys are accepted from; its host is the WebAuthn RP ID. Absent:
      passkeys are unavailable. */
  consolePublicOrigin?: string
  /** Scoped trusted git-runner credential. Undefined uses the explicit admin-token transition fallback. */
  gitRunnerToken?: string
  /** Private URL of the trusted runner's read-only GitHub catalog. */
  gitCatalogUrl?: string
  /** Runner execution lease in milliseconds. */
  gitRunnerLeaseMs?: number
  /** Needed by the management publish endpoint. */
  signing?: SnapshotSigningContext
  /** Refuse to buffer a bundle larger than this (default 128 MiB). */
  maxBundleBytes?: number
  /** Deployment retention policy (logs/ops/publications). */
  retention?: import('./retention.js').RetentionConfig
  /** At-rest cipher for `plane_secrets.value` — required, no plaintext fallback. */
  secrets: import('./secretsCipher.js').SecretsCipher
  /** When set, worker creation auto-attaches `<name>.<domain>` as a MANAGED
      hostname — a fresh worker is browsable with zero extra steps. */
  resolveHostnameTxt?: (name: string) => Promise<string[][]>
  defaultWorkerDomain?: string
  /** Zone pull request previews are served under (`pr-<n>--<worker>.<zone>`).
      Defaults to `defaultWorkerDomain`; undefined disables preview creation. */
  previewDomain?: string
  /** Replacement reserved-label set. Undefined uses the secure default set. */
  reservedWorkerLabels?: readonly string[]
  /** Optional content-addressed asset store (shared with the cell provider). */
  assetStore?: import('./assetStore.js').AssetStore
  /** Optional GitHub webhook secret. Undefined disables the fixed webhook path. */
  githubWebhookSecret?: string
  /** Compare-API fallback settings for changed-file routing (tests inject fetch). */
  gitCompare?: import('./gitPushChangedFiles.js').PushCompareDeps
  /** Scoped backup-runner credential for /api/internal/backup. */
  backupToken?: string
  /** Read-only mount of the shared backup directory (artifact downloads). */
  backupDir?: string
  /** age recipients container volume archives are sealed to. */
  backupAgeRecipients?: readonly string[]
  /** How long a deploy waits for its pre-deploy volume backups before
      failing (PLANE_PRE_DEPLOY_BACKUP_TIMEOUT_MS, default 15 minutes). */
  preDeployBackupTimeoutMs?: number
  /** Plane-private quick-action artifact bytes (large browser-run results). */
  browserRunArtifactStore?: import('./browserRunArtifacts.js').BrowserRunArtifactStore
  d1TransferArtifactStore?: import('./d1TransferArtifacts.js').D1TransferArtifactStore
  d1TransferArtifactMaxBytes?: number
  /** Decoded-byte cap for one browser-run artifact. */
  browserRunArtifactMaxBytes?: number
  /** Signed release-advisory feed; undefined leaves the route with a neutral 503. */
  advisories?: import('./advisories.js').AdvisoryService
  /** Honor X-Forwarded-For for audit source addresses. */
  trustProxy?: boolean
  /** Tag → digest resolution for standalone container images. Defaults to
      an anonymous, SSRF-pinned OCI registry lookup. */
  resolveImageDigest?: import('./imageResolver.js').ResolveImageDigest
  /** TLS verification lifecycle for custom hostnames — probe binding,
      timing configuration and the sweep cadence read paths use for
      staleness derivation. */
  notifications?: import('./notifications/outbox.js').NotificationsConfig
  tlsVerification?: {
    probe: import('./tlsProbe.js').TlsProbeFn
    probeConfig: import('./tlsProbe.js').TlsProbeConfig
    pendingWindowMs: number
    intervalMs: number
  }
  /** Imported-certificate takeover window, in days. Defaults to 7. */
  certificateTakeoverDays?: number
  /** MCP/OAuth endpoint settings. Enabled by default in main.ts. */
  mcp?: Partial<McpOauthConfig>
}

const backupJobCreateSchema = z
  .object({ kind: z.enum(['manual', 'scheduled', 'pre-upgrade']).optional() })
  .strict()
const backupArtifactFile = z.string().regex(/^openflare-backup-[0-9A-Za-z.-]+\.tar\.gz(?:\.age)?$/)
const backupUploadReport = z
  .object({
    destinationId: z.string().min(1).max(40),
    name: z.string().min(1).max(80),
    status: z.enum(['done', 'failed']),
    key: z.string().max(500).optional(),
    error: z.string().max(1000).optional(),
  })
  .strict()
const backupJobCompleteSchema = z
  .object({
    outcome: z.enum(['done', 'failed']),
    artifact: z
      .object({ file: backupArtifactFile, bytes: z.number().int().min(1), sha256: z.string() })
      .strict()
      .optional(),
    error: z.string().max(4000).optional(),
    // Per-destination offsite copy results. The artifact itself decides
    // done/failed; uploads are best-effort copies honestly reported per
    // destination so one flaky target neither blocks nor hides the others.
    uploads: z.array(backupUploadReport).max(50).optional(),
  })
  .strict()

const backupJobClaimSchema = z
  .object({
    // B5: a runner that heartbeats asks for the short lease; a legacy runner
    // (empty body) keeps the long compatibility lease.
    heartbeat: z.boolean().optional(),
  })
  .strict()

const MAX_BODY = 16 * 1024

const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*(?:@[^\s/?#@]*)*@/gi

/** Mask URL userinfo and every exact occurrence of the given secrets. */
function scrubBackupError(text: string, secrets: readonly string[]): string {
  let out = text.replace(URL_USERINFO, '$1***@')
  // Longest first, so a secret containing another one is masked whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) out = out.split(secret).join('***')
  }
  return out
}

// Cell pull auth is per-cell: the bearer token's sha256 must match the hash
// provisioned for the `clusterId` in the URL (POST .../cells/:cellId/token,
// admin-only). A single global token would let any one cell's leaked
// credential read every other cell's desired state — including every worker
// secret via render-inputs. Unknown cells fail the same way as a bad token.
async function auth(c: Context, deps: AppDeps): Promise<string> {
  const header = c.req.header('authorization') ?? ''
  const got = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const cellId = c.req.param('clusterId')!
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(cellId) || !got) {
    throw new OfControlError(401, 'Invalid cell controller token')
  }
  const { rows } = await deps.pool.query(
    'select token_hash from plane_cell_tokens where cell_id=$1',
    [cellId]
  )
  const expected = (rows[0] as { token_hash?: string } | undefined)?.token_hash ?? ''
  const a = Buffer.from(createHash('sha256').update(got).digest('hex'))
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new OfControlError(401, 'Invalid cell controller token')
  }
  return cellId
}

/** A FAILED volume backup ack carries `error: "<CODE>: <message>"` and
 * `result: {code, message}`; keep whichever is present, code first. */
function volumeAckError(error: unknown, result: unknown): string | null {
  if (typeof error === 'string' && error.trim()) return error.slice(0, 2048)
  const r = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
  const code = typeof r.code === 'string' ? r.code.slice(0, 64) : ''
  const message = typeof r.message === 'string' ? r.message.slice(0, 1900) : ''
  return code || message ? `${code}${code && message ? ': ' : ''}${message}` : null
}

function parsePromotionResult(
  payload: unknown,
  result: unknown
): { epoch: number; lsn: number | null; writerAddr: string | null } | null {
  if (!result || typeof result !== 'object') return null
  const r = result as Record<string, unknown>
  if (r.success === false) return null
  const epoch = Number(r.epoch)
  if (!Number.isSafeInteger(epoch) || epoch < 1) return null
  let lsn: number | null = null
  if (r.lsn !== undefined && r.lsn !== null) {
    const n = Number(r.lsn)
    if (!Number.isSafeInteger(n) || n < 0) return null
    lsn = n
  }
  const p = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const raw = p.writerAddr ?? r.writerAddr
  let writerAddr: string | null = null
  if (raw !== undefined && raw !== null) {
    if (
      typeof raw !== 'string' ||
      raw.length === 0 ||
      raw.length > 256 ||
      raw.endsWith('/') ||
      /\s/.test(raw) ||
      !/^https?:\/\//.test(raw)
    ) {
      return null
    }
    writerAddr = raw
  }
  return { epoch, lsn, writerAddr }
}

function isForeignKeyViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23503'
  )
}

export function errorResponse(c: Context, error: unknown, exporter?: ErrorExportQueue): Response {
  const report = reportError(error, { exporter, context: requestContextFromHono(c) })
  if (error instanceof OfControlError) {
    return c.json(
      {
        data: null,
        error: {
          code: error.errorCode ?? 'REQUEST_REJECTED',
          message: error.message,
          ...(error instanceof StepUpRequiredError ? error.responseFields : {}),
        },
        errorId: report.errorId,
      },
      error.status as 400
    )
  }
  if (isForeignKeyViolation(error)) {
    const pg = error as { constraint?: unknown; table?: unknown }
    console.warn('[openflare-plane] foreign key conflict:', {
      constraint: typeof pg.constraint === 'string' ? pg.constraint : null,
      table: typeof pg.table === 'string' ? pg.table : null,
    })
    return c.json(
      {
        data: null,
        error: {
          code: 'OF_RESOURCE_REFERENCED',
          message: 'Resource is still referenced; delete dependent resources first or retry',
        },
        errorId: report.errorId,
      },
      409
    )
  }
  return c.json(
    {
      data: null,
      error: { code: 'INTERNAL_ERROR', message: 'internal error' },
      errorId: report.errorId,
    },
    500
  )
}

async function readJson(c: Context, maxBytes: number): Promise<unknown> {
  const raw = await readBody(c, maxBytes)
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw new OfControlError(400, 'Invalid JSON')
  }
}

export function createApp(deps: AppDeps): Hono {
  const gitRunnerToken = resolveGitRunnerToken(deps.gitRunnerToken)
  const adminApp = createAdminApp({ ...deps, gitRunnerToken })
  const respondError = (c: Context, error: unknown): Response =>
    errorResponse(c, error, deps.errorExporter)
  // The public application has the typed-error boundary. MCP execute gets its
  // own tiny boundary because it calls the management app in-process instead
  // of passing through the public router first.
  const managementExecutor = new Hono()
  managementExecutor.use('*', requestObservabilityMiddleware())
  managementExecutor.use('*', errorIdentityMiddleware({ exporter: deps.errorExporter }))
  managementExecutor.onError((error, c) => respondError(c, error))
  managementExecutor.notFound((c) => respondError(c, new OfControlError(404, 'Not found')))
  managementExecutor.route('/', adminApp)
  const app = new Hono()
  app.use('*', requestObservabilityMiddleware())
  app.use('*', errorIdentityMiddleware({ exporter: deps.errorExporter }))
  // Every typed rejection (auth, schema, store) keeps its status instead of
  app.onError((error, c) => respondError(c, error))
  app.notFound((c) => respondError(c, new OfControlError(404, 'Not found')))
  app.use('/api/internal/clusters/:clusterId/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    await next()
  })

  // Edge-router channel. Unlike the cell pull API there is no per-cell scope:
  // the route index is edge-global by construction, so auth is a scoped edge
  // token (sha256 lookup — the hash itself is the primary key, so a missing
  // row is indistinguishable from a bad token and no comparison oracle exists).
  app.use('/api/internal/edge/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const header = c.req.header('authorization') ?? ''
    const got = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!got) throw new OfControlError(401, 'Invalid edge token', 'OF_EDGE_UNAUTHORIZED')
    const hash = createHash('sha256').update(got).digest('hex')
    const { rows: found } = await deps.pool.query(
      'select 1 from plane_edge_tokens where token_hash=$1',
      [hash]
    )
    if (found.length === 0) {
      throw new OfControlError(401, 'Invalid edge token', 'OF_EDGE_UNAUTHORIZED')
    }
    await next()
  })

  // Backup-runner channel. One scoped bearer credential (shared-secret
  // provisioning like the git-runner token) because exactly one consumer
  // exists; the runner pulls work instead of the plane dialing out, same
  // as every other internal integration. Execution is serialized by
  // construction: claim takes the oldest pending row atomically and every
  // enqueue path refuses while any job is active.
  app.use('/api/internal/backup/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const header = c.req.header('authorization') ?? ''
    const got = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const expectedToken = deps.backupToken ?? ''
    const a = Buffer.from(createHash('sha256').update(got).digest('hex'))
    const b = Buffer.from(createHash('sha256').update(expectedToken).digest('hex'))
    if (got.length === 0 || expectedToken.length === 0 || !timingSafeEqual(a, b)) {
      throw new OfControlError(401, 'Invalid backup token', 'OF_BACKUP_UNAUTHORIZED')
    }
    await next()
  })

  app.post('/api/internal/backup/jobs', async (c) => {
    const body = backupJobCreateSchema.safeParse(await readJson(c, MAX_BODY).catch(() => ({})))
    if (!body.success) throw new OfControlError(400, 'Invalid backup job request')
    // The insert is the single-flight check: race with the operator surface is
    // decided by the one-active unique index, not by a separate read.
    const job = await enqueueBackupJob(deps.pool, {
      kind: body.data.kind ?? 'scheduled',
      busyMessage: 'A backup job is already active',
    })
    return c.json({ data: { id: job.id } }, 201)
  })

  app.post('/api/internal/backup/jobs/claim', async (c) => {
    // Single-statement atomic claim: the subselect locks one pending row
    // (skip locked so concurrent runners never block), the update flips it
    // to running in the same statement, with a runner lease (B5).
    const body = backupJobClaimSchema.safeParse(await readJson(c, MAX_BODY).catch(() => ({})))
    if (!body.success) throw new OfControlError(400, 'Invalid backup claim request')
    await expireStaleBackupJobs(deps.pool)
    const leaseMs = body.data.heartbeat ? BACKUP_HEARTBEAT_LEASE_MS : BACKUP_LEGACY_LEASE_MS
    const claimed = await deps.pool.query(
      `update plane_backup_jobs set status='running', started_at=now(), heartbeat_at=now(),
              lease_expires_at=now() + make_interval(secs => $1::double precision / 1000)
        where id = (
          select id from plane_backup_jobs where status='pending'
          order by requested_at limit 1 for update skip locked
        )
        returning id, kind, lease_expires_at`,
      [leaseMs]
    )
    const job = claimed.rows[0] as { id: string; kind: string; lease_expires_at: Date } | undefined
    return c.json({
      data: {
        job: job
          ? {
              id: job.id,
              kind: job.kind,
              leaseExpiresAt: new Date(job.lease_expires_at).toISOString(),
              heartbeatIntervalMs: Math.floor(BACKUP_HEARTBEAT_LEASE_MS / 5),
            }
          : null,
      },
    })
  })

  // B5: extend the lease of a running job. 404 once the job is no longer
  // running (reaped after a missed lease, or already completed) — the runner
  // treats that as "this job is no longer yours".
  app.post('/api/internal/backup/jobs/:id/heartbeat', async (c) => {
    const beat = await deps.pool.query(
      `update plane_backup_jobs set heartbeat_at=now(),
              lease_expires_at=now() + make_interval(secs => $2::double precision / 1000)
        where id=$1 and status='running' and lease_expires_at > now()
        returning lease_expires_at`,
      [c.req.param('id'), BACKUP_HEARTBEAT_LEASE_MS]
    )
    const row = beat.rows[0] as { lease_expires_at: Date } | undefined
    if (!row) {
      await expireStaleBackupJobs(deps.pool)
      throw new OfControlError(
        404,
        'Backup job not found or not running',
        'OF_BACKUP_JOB_NOT_RUNNING'
      )
    }
    return c.json({ data: { leaseExpiresAt: new Date(row.lease_expires_at).toISOString() } })
  })

  // Operator-set schedule/retention. The plane value is authoritative; a
  // null field means "use the runner's env default", so an untouched
  // install keeps its env-configured behaviour.
  app.get('/api/internal/backup/settings', async (c) => {
    const { rows: found } = await deps.pool.query('select * from plane_backup_settings where id=1')
    const { updatedAt: _updatedAt, ...settings } = mapBackupSettings(found[0])
    return c.json({ data: { settings } })
  })

  // The runner pulls its upload targets fresh at execution time — that is
  // what makes destination changes dynamic: no runner restart, no env vars,
  // and a destination deleted mid-flight simply stops receiving new copies.
  // Plaintext secrets are deliberate here: this channel is the same trust
  // domain as database access itself, and the scoped backup token already
  // reads the entire control plane over pg_dump.
  app.get('/api/internal/backup/destinations', async (c) => {
    const list = await deps.pool.query(
      'select * from plane_backup_destinations where enabled = true order by created_at asc limit 50'
    )
    return c.json({
      data: {
        destinations: list.rows.map((r) => ({
          id: r.id,
          name: r.name,
          type: r.type,
          endpoint: r.endpoint,
          bucket: r.bucket,
          accessKey: r.access_key,
          secretKey: deps.secrets.decrypt(String(r.secret_key)),
          region: r.region,
          prefix: r.prefix,
        })),
      },
    })
  })

  app.post('/api/internal/backup/jobs/:id/complete', async (c) => {
    const parsed = backupJobCompleteSchema.safeParse(await readJson(c, MAX_BODY))
    if (!parsed.success) throw new OfControlError(400, 'Invalid backup completion report')
    const report = parsed.data
    if (report.outcome === 'done' && !report.artifact) {
      throw new OfControlError(400, 'A done report requires artifact metadata')
    }
    if (report.artifact && !/^[0-9a-f]{64}$/.test(report.artifact.sha256)) {
      throw new OfControlError(400, 'artifact sha256 must be 64 lowercase hex chars')
    }
    // Runner error text can quote a request URL or a credential back (an
    // undici URL error echoes userinfo verbatim). Backup history is an
    // operator read surface, so the destination keys never land in it.
    const keyRows = await deps.pool.query(
      'select access_key, secret_key from plane_backup_destinations'
    )
    const secrets = keyRows.rows.flatMap((r) => {
      const values = [String(r.access_key ?? '')]
      try {
        values.push(deps.secrets.decrypt(String(r.secret_key)))
      } catch {
        // An undecryptable row cannot have reached the runner either.
      }
      return values
    })
    const scrub = (text: string) => scrubBackupError(text, secrets)
    const uploads = (report.uploads ?? []).map((u) =>
      u.error === undefined ? u : { ...u, error: scrub(u.error) }
    )
    // Fence: a report from a runner whose lease already lapsed is refused
    // even if no sweep has reaped the row yet — reap it first.
    await expireStaleBackupJobs(deps.pool)
    const updated = await deps.pool.query(
      `update plane_backup_jobs set status=$2, finished_at=now(),
         artifact_file=$3, artifact_bytes=$4, artifact_sha256=$5, error=$6, uploads=$7
        where id=$1 and status='running'`,
      [
        c.req.param('id'),
        report.outcome === 'done' ? 'done' : 'failed',
        report.artifact?.file ?? null,
        report.artifact?.bytes ?? null,
        report.artifact?.sha256 ?? null,
        report.error === undefined ? null : scrub(report.error),
        JSON.stringify(uploads),
      ]
    )
    if ((updated.rowCount ?? 0) === 0) {
      throw new OfControlError(
        404,
        'Backup job not found or not running',
        'OF_BACKUP_JOB_NOT_RUNNING'
      )
    }
    const failedUploads = uploads.filter((u) => u.error !== undefined)
    if (report.outcome !== 'done' || failedUploads.length > 0) {
      const jobId = c.req.param('id')
      const error = report.error === undefined ? null : scrub(report.error)
      await enqueueNotification(deps.pool, {
        type: 'backup.failed',
        teamId: null,
        title:
          report.outcome === 'done'
            ? `Backup ${jobId} completed but ${failedUploads.length} upload(s) failed`
            : `Backup ${jobId} failed`,
        summary:
          error ||
          failedUploads.map((u) => `${u.name}: ${u.error}`).join('; ') ||
          'The backup runner reported a failure without an error message.',
        data: {
          jobId,
          outcome: report.outcome,
          error,
          failedUploads: failedUploads.slice(0, 10),
        },
        // Destination credentials are scrubbed again by the outbox redactor.
        secrets,
        dedupeKey: `backup:${jobId}`,
      })
    }
    return c.json({ data: { completed: true } })
  })

  // Retention pruning: the runner unlinks artifact files itself (it owns
  // the directory write access) and drops the matching rows here — backup
  // history is exactly the extant restore-point set plus unpruned failures.
  app.delete('/api/internal/backup/jobs/:id', async (c) => {
    const deleted = await deps.pool.query(
      "delete from plane_backup_jobs where id=$1 and status in ('done','failed')",
      [c.req.param('id')]
    )
    return c.json({ data: { deleted: (deleted.rowCount ?? 0) > 0 } })
  })

  // The route index the cell-router fleet polls: worker hostname → cell →
  // upstream endpoint. Rows are exactly the hostnames the owning cell's
  // signed snapshot routes (VERIFIED and route-enabled — a PENDING custom
  // claim or a disabled managed route must not steer edge traffic), joined
  // to the live placement of a cell that still exists. The version is a
  // content digest so a poller can skip re-applying an unchanged index.
  // Cells without registered endpoints stay visible — the router needs to
  // tell "worker exists but its cell is not wired into the edge" apart from
  // "no such worker".
  app.get('/api/internal/edge/route-index', async (c) => {
    const [cellsResult, routesResult] = await Promise.all([
      deps.pool.query(
        'select cell_id, endpoints, updated_at from plane_cell_endpoints order by cell_id'
      ),
      deps.pool.query(
        `select h.hostname, h.worker_id, h.container_id,
                coalesce(w.cluster_id, ct.cluster_id) as cell_id,
                pv.access_token_sha256 as preview_token_sha256
           from plane_hostnames h
           left join plane_workers w on w.id=h.worker_id
           left join plane_containers ct on ct.container_id=h.container_id and ct.deleted_at is null
           join plane_cells c on c.cell_id=coalesce(w.cluster_id, ct.cluster_id)
           left join plane_git_previews pv
             on pv.worker_id=h.worker_id and pv.access_mode='TOKEN'
            and pv.status in ${PREVIEW_LIVE_SQL}
          where (w.id is not null or ct.container_id is not null)
            and h.status='VERIFIED' and h.route_enabled
          order by h.hostname`
      ),
    ])
    const cells = cellsResult.rows.map((r) => ({
      cellId: r.cell_id as string,
      endpoints: (r.endpoints ?? []) as string[],
      updatedAt: new Date(String(r.updated_at)).toISOString(),
    }))
    const routes = routesResult.rows.map((r) => ({
      hostname: r.hostname as string,
      cellId: r.cell_id as string,
      ...(r.worker_id
        ? { workerId: r.worker_id as string }
        : { containerId: r.container_id as string }),
      // Protected previews: the edge serves the route only to a request that
      // presents the preview token (hash compared at the edge).
      ...(r.preview_token_sha256
        ? { access: { mode: 'token', tokenSha256: r.preview_token_sha256 as string } }
        : {}),
    }))
    const version = createHash('sha256')
      .update(JSON.stringify({ cells, routes }))
      .digest('hex')
      .slice(0, 32)
    return c.json({
      data: {
        version,
        generatedAt: new Date().toISOString(),
        cells,
        routes,
      },
    })
  })

  app.get('/healthz', (c) => c.json({ ok: true }))

  // Fixed-path GitHub webhook ingress. This is deliberately separate from the
  // bearer-authenticated management API; the edge proxy is expected to expose
  // only this exact path on hooks.<base-domain> when gitdeploy is enabled.
  const previewDomain = deps.previewDomain ?? deps.defaultWorkerDomain
  const previews = {
    handler: createPreviewHandler({
      ...(previewDomain ? { previewDomain } : {}),
      ...(deps.reservedWorkerLabels ? { reservedWorkerLabels: deps.reservedWorkerLabels } : {}),
      ...(deps.consolePublicOrigin ? { consoleBaseUrl: deps.consolePublicOrigin } : {}),
      secrets: deps.secrets,
    }),
    teardown: (ids: string[]) =>
      teardownPreviews({ pool: deps.pool, signing: deps.signing ?? null }, ids),
  }
  registerGitHubWebhook(app, {
    pool: deps.pool,
    webhookSecret: resolveGitHubWebhookSecret(deps.githubWebhookSecret),
    previews,
    ...(deps.gitCompare ? { compare: deps.gitCompare } : {}),
  })
  // Self-hosted forges: one route per provider, keyed by connection id. The
  // all-in-one Traefik template exposes these exact POST paths on the same
  // hooks.<base-domain> host as the GitHub webhook.
  for (const provider of listGitProviders()) {
    if (provider.connectionBased) {
      registerGitConnectionWebhook(app, provider, {
        pool: deps.pool,
        secrets: deps.secrets,
        previews,
        ...(deps.gitCompare ? { compare: deps.gitCompare } : {}),
      })
    }
  }

  app.get('/api/internal/clusters/:clusterId/of/desired', async (c) => {
    try {
      const cellId = await auth(c, deps)
      // CELL_BOOTSTRAP: capabilities reach the control plane only inside a
      // desired ack, and an ack must bind to an existing publication — so a
      // fresh cell with zero publications could never report what it
      // supports, and capability-gated deploys (e.g. containers) deadlocked
      // on it. Sign the initial publication on the first pull. Every publish
      // path serializes on the same cell row lock, and the existence check
      // runs inside that lock, so concurrent pulls/deploys produce exactly
      // one bootstrap. Any failure falls back to the legacy 404 — the pull
      // path is never worse than before.
      const signing = deps.signing
      const envelope = await latestDesiredEnvelope(deps.store, cellId, {
        bootstrap: signing
          ? async () => {
              try {
                return await deps.store.runCellTransaction(cellId, async (tx) => {
                  if (!(await tx.lockCell())) return 'disabled'
                  if (await tx.latestPublication()) return 'exists'
                  const revision = await tx.allocateRevision()
                  await signAndRecordCellPublication(tx, {
                    revision,
                    cause: 'CELL_BOOTSTRAP',
                    workerId: null,
                    publishedById: null,
                    publishedBySource: 'SYSTEM_RENEWAL',
                    now: new Date(),
                    signing,
                  })
                  return 'published'
                })
              } catch (error) {
                console.warn('[openflare-plane] cell bootstrap publication failed', {
                  cellId,
                  error: error instanceof Error ? error.message : String(error),
                })
                return 'disabled'
              }
            }
          : undefined,
      })
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      // Issue #63: deliver the compact fence attestation out-of-band (a
      // response header, so the signed envelope and its digest are unchanged).
      // The cell persists it with the accepted document and echoes it in an ack
      // whose fence is ahead of the acked revision.
      if (deps.signing) {
        const attestation = fenceAttestationForEnvelope(
          envelope,
          computeDesiredScope(cellId),
          deps.signing
        )
        if (attestation) {
          headers['x-of-fence-attestation'] = attestation.attestation
          headers['x-of-fence-revision'] = String(attestation.revision)
        }
      }
      return c.body(JSON.stringify(envelope), 200, headers)
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/desired/ack', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = ofDesiredAckSchema.safeParse(await readJson(c, MAX_BODY))
      if (!parsed.success) throw new OfControlError(400, 'Invalid ack payload')
      // The echoed cell id is untrusted; a mismatch is a cross-cell attempt.
      if (parsed.data.cellId !== undefined && parsed.data.cellId !== cellId) {
        throw new OfControlError(
          403,
          'ack cellId does not match the authenticated cell',
          'OF_CELL_MISMATCH'
        )
      }
      const updated = await recordDesiredAck(
        deps.store,
        cellId,
        {
          revision: parsed.data.revision,
          payloadDigest: parsed.data.payloadDigest,
          envelopeDigest: parsed.data.envelopeDigest,
          fenceRevision: parsed.data.fenceRevision,
          status: parsed.data.status,
          reason: parsed.data.reason,
          capabilities: parsed.data.capabilities,
          tenantFailures: parsed.data.tenantFailures,
          podsApplied: parsed.data.podsApplied,
          fenceProof: parsed.data.fenceProof,
        },
        { signing: deps.signing ? { publicKey: deps.signing.publicKey } : undefined }
      )
      return c.json({
        data: {
          revision: updated.revision,
          ackStatus: updated.ackStatus,
          ackedAt: updated.ackedAt?.toISOString() ?? null,
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/r2-mounts/:id', async (c) => {
    try {
      const cell = await auth(c, deps)
      const mount = await resolveMount(
        deps.pool,
        deps.secrets,
        cell,
        c.req.query('team') ?? '',
        c.req.param('id')
      )
      c.header('Cache-Control', 'no-store')
      return c.json(mount)
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/render-inputs', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const inputs = await collectRenderInputs(deps.pool, cellId, deps.secrets)
      return c.body(JSON.stringify(inputs), 200, { 'Content-Type': 'application/json' })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/bundles/:digest', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const digest = c.req.param('digest')
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new OfControlError(404, 'Not found')
      // A cell may only fetch digests its own publications reference — but
      // the check must cover EVERY retained publication, not a recent slice:
      // a digest that fell outside the old 200-row window 404'd a bundle a
      // still-referenced envelope legitimately points at. This jsonb probe is
      // the SQL twin of `bundleDigestsInEnvelope` (packages/control/
      // publicationDigests.ts) — keep the two paths in sync if the envelope
      // shape moves.
      // Guard every SRF input with jsonb_typeof: a malformed/legacy row must
      // read as "no reference" (404), never as a SQL error that turns into a
      // 500. This preserves `bundleDigestsInEnvelope`'s defensive traversal.
      const { rowCount } = await deps.pool.query(
        `select 1
           from plane_publications p
          where p.cell_id = $1
            and exists (
              select 1
                from jsonb_array_elements(
                  case
                    when jsonb_typeof(p.envelope -> 'payload' -> 'tenants') = 'array'
                      then p.envelope -> 'payload' -> 'tenants'
                    else '[]'::jsonb
                  end
                ) as tenant
               where exists (
                 select 1
                   from jsonb_array_elements(
                     case
                       when jsonb_typeof(tenant -> 'workers') = 'array'
                         then tenant -> 'workers'
                       else '[]'::jsonb
                     end
                   ) as worker
                  where worker -> 'activeVersion' ->> 'artifactDigest' = $2
               )
            )
          limit 1`,
        [cellId, digest]
      )
      if ((rowCount ?? 0) === 0) throw new OfControlError(404, 'Not found')
      const object = await deps.bundleStore.get(bundleKeyFor(digest))
      if (!object) throw new OfControlError(404, 'Not found')
      const maxBytes = deps.maxBundleBytes ?? 128 * 1024 * 1024
      if (object.bytes !== null && object.bytes > maxBytes) {
        throw new OfControlError(413, 'Bundle exceeds the configured size limit')
      }
      const bytes = new Uint8Array(await new Response(object.stream).arrayBuffer())
      if (bytes.byteLength > maxBytes) {
        throw new OfControlError(413, 'Bundle exceeds the configured size limit')
      }
      return c.body(bytes, 200, { 'Content-Type': 'application/octet-stream' })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/assets/manifests/:digest', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const digest = c.req.param('digest')!
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new OfControlError(404, 'Not found')
      const store = deps.assetStore
      if (!store) throw new OfControlError(501, 'Asset store is not configured')
      const { rows } = await deps.pool.query(
        `select tenant->>'tenantId' as team_id
           from plane_publications p,
                jsonb_array_elements(
                  case when jsonb_typeof(p.envelope->'payload'->'tenants')='array'
                    then p.envelope->'payload'->'tenants' else '[]'::jsonb end
                ) tenant,
                jsonb_array_elements(
                  case when jsonb_typeof(tenant->'workers')='array'
                    then tenant->'workers' else '[]'::jsonb end
                ) worker,
                jsonb_array_elements(
                  case when jsonb_typeof(worker->'bindings')='array'
                    then worker->'bindings' else '[]'::jsonb end
                ) binding
          where p.cell_id=$1 and binding->>'type'='assets'
            and binding->>'manifestDigest'=$2
          limit 1`,
        [cellId, digest]
      )
      const team = (rows[0] as { team_id?: string } | undefined)?.team_id
      if (!team) throw new OfControlError(404, 'Not found')
      const bytes = await store.getManifest(team, digest)
      if (!bytes) throw new OfControlError(404, 'Not found')
      return c.body(new Uint8Array(bytes).buffer, 200, { 'Content-Type': 'application/json' })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.get('/api/internal/clusters/:clusterId/of/assets/objects/:digest', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const digest = c.req.param('digest')!
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new OfControlError(404, 'Not found')
      const store = deps.assetStore
      if (!store) throw new OfControlError(501, 'Asset store is not configured')
      const { rows } = await deps.pool.query(
        `select distinct tenant->>'tenantId' as team_id, binding->>'manifestDigest' as manifest
           from plane_publications p,
                jsonb_array_elements(
                  case when jsonb_typeof(p.envelope->'payload'->'tenants')='array'
                    then p.envelope->'payload'->'tenants' else '[]'::jsonb end
                ) tenant,
                jsonb_array_elements(
                  case when jsonb_typeof(tenant->'workers')='array'
                    then tenant->'workers' else '[]'::jsonb end
                ) worker,
                jsonb_array_elements(
                  case when jsonb_typeof(worker->'bindings')='array'
                    then worker->'bindings' else '[]'::jsonb end
                ) binding
          where p.cell_id=$1 and binding->>'type'='assets'
          limit 200`,
        [cellId]
      )
      for (const row of rows as { team_id?: string; manifest?: string }[]) {
        if (!row.team_id || !row.manifest) continue
        // A corrupt stored digest must skip the row, not throw a 500 out of
        // assertDigest inside the store.
        if (!/^[0-9a-f]{64}$/.test(row.manifest)) continue
        const manifest = await store.getManifest(row.team_id, row.manifest)
        if (!manifest) continue
        let parsed: { files?: { sha256?: unknown }[] }
        try {
          parsed = JSON.parse(Buffer.from(manifest).toString('utf8'))
        } catch {
          continue
        }
        if (parsed.files?.some((file) => file.sha256 === digest)) {
          const bytes = await store.getObject(row.team_id, digest)
          if (bytes) {
            return c.body(new Uint8Array(bytes).buffer, 200, {
              'Content-Type': 'application/octet-stream',
            })
          }
        }
      }
      throw new OfControlError(404, 'Not found')
    } catch (error) {
      return respondError(c, error)
    }
  })

  // D1 ops: PENDING, unexpired rows in SERIAL order. The cell dedupes by id;
  // the ACK moves the row terminal.
  app.get('/api/internal/clusters/:clusterId/of/d1-ops', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const { rows } = await deps.pool.query(
        `select id, seq, database_id, kind, payload, expires_at
           from plane_d1_ops
          where cell_id=$1 and status='PENDING'
            and (expires_at is null or expires_at > now())
          order by seq limit 100`,
        [cellId]
      )
      return c.json({
        data: {
          ops: rows.map((r) => ({
            id: r.id,
            seq: Number(r.seq),
            databaseId: r.database_id,
            kind: r.kind,
            payload: r.payload,
            expiresAt: r.expires_at ? Math.floor(new Date(r.expires_at).getTime() / 1000) : null,
          })),
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/d1-ops/ack', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 2 * 1024 * 1024)) as { acks?: unknown }
      const acks = Array.isArray(body.acks) ? body.acks : []
      let acked = 0
      let malformed = 0
      let published = 0
      for (const raw of acks.slice(0, 500)) {
        const ack = raw as { seq?: unknown; status?: unknown; result?: unknown; error?: unknown }
        const seq = Number(ack.seq)
        const status = ack.status
        if (
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          (status !== 'DONE' && status !== 'FAILED' && status !== 'EXPIRED')
        ) {
          malformed++
          continue
        }
        const outcome = await deps.store.runCellTransaction(cellId, async (tx) => {
          const op = await tx.ackD1Op({
            seq,
            status,
            result: ack.result ?? null,
            error: typeof ack.error === 'string' ? ack.error.slice(0, 2048) : null,
          })
          if (!op) return { acked: false, published: false }
          if (status !== 'DONE' || op.kind !== 'PROMOTE') {
            return { acked: true, published: false }
          }
          const promotion = parsePromotionResult(op.payload, ack.result)
          if (!promotion) {
            console.warn('[openflare-plane] PROMOTE acked without a valid writer result')
            return { acked: true, published: false }
          }
          const changed = await tx.applyD1Writer({
            databaseId: op.databaseId,
            epoch: promotion.epoch,
            writerAddr: promotion.writerAddr,
            lsn: promotion.lsn,
          })
          if (!changed) return { acked: true, published: false }
          if (!deps.signing) {
            console.warn('[openflare-plane] writer updated but signing is not configured')
            return { acked: true, published: false }
          }
          if (!(await tx.lockCell())) return { acked: true, published: false }
          const revision = await tx.allocateRevision()
          await signAndRecordCellPublication(tx, {
            revision,
            cause: 'D1_PROMOTE',
            workerId: null,
            publishedById: null,
            now: new Date(),
            signing: deps.signing,
          })
          console.info('[openflare-plane] D1 PROMOTE applied', {
            databaseId: op.databaseId,
            epoch: promotion.epoch,
            lsn: promotion.lsn,
            revision,
          })
          return { acked: true, published: true }
        })
        if (outcome.acked) acked++
        if (outcome.published) published++
      }
      return c.json({ data: { acked, malformed, published } })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/alarms', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 2 * 1024 * 1024)) as Record<string, unknown>
      const entries = Array.isArray(body.entries) ? body.entries : null
      const unknown = Array.isArray(body.unknown) ? body.unknown : []
      const truncated = Array.isArray(body.truncated) ? body.truncated : []
      const observed = Array.isArray(body.observed) ? body.observed : []
      if (
        !entries ||
        entries.length > 10_000 ||
        unknown.length > 10_000 ||
        truncated.length > 10_000 ||
        observed.length > 10_000
      ) {
        throw new OfControlError(400, 'alarm snapshot is not a bounded array shape')
      }
      await deps.pool.query(
        `insert into plane_cell_alarm_snapshots (cell_id, updated_at, payload)
         values ($1, now(), $2::jsonb)
         on conflict (cell_id) do update set updated_at=now(), payload=excluded.payload`,
        [cellId, body]
      )
      return c.json({ data: { accepted: true } })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/d1-writer', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 4096)) as {
        databaseId?: unknown
        epoch?: unknown
        lsn?: unknown
        writerAddr?: unknown
        cause?: unknown
      }
      const databaseId = body.databaseId
      if (typeof databaseId !== 'string' || !/^[a-z0-9]{26}$/.test(databaseId)) {
        throw new OfControlError(400, 'databaseId must be 26 lowercase alphanumerics')
      }
      const epoch = Number(body.epoch)
      if (!Number.isSafeInteger(epoch) || epoch < 1) {
        throw new OfControlError(400, 'epoch must be a positive integer')
      }
      let lsn: number | null = null
      if (body.lsn !== undefined && body.lsn !== null) {
        lsn = Number(body.lsn)
        if (!Number.isSafeInteger(lsn) || lsn < 0) {
          throw new OfControlError(400, 'lsn must be a non-negative integer')
        }
      }
      let writerAddr: string | null = null
      if (body.writerAddr !== undefined && body.writerAddr !== null) {
        const addr = body.writerAddr
        if (
          typeof addr !== 'string' ||
          addr.length === 0 ||
          addr.length > 256 ||
          addr.endsWith('/') ||
          /\s/.test(addr) ||
          !/^https?:\/\//.test(addr)
        ) {
          throw new OfControlError(
            400,
            'writerAddr must be an http(s) URL without a trailing slash'
          )
        }
        writerAddr = addr
      }
      if (!deps.signing) throw new OfControlError(501, 'Signing is not configured')
      const cause =
        typeof body.cause === 'string' && body.cause.length > 0 && body.cause.length <= 64
          ? body.cause
          : 'D1_AUTO_PROMOTE'
      const result = await deps.store.runCellTransaction(cellId, async (tx) => {
        const applied = await tx.applyD1Writer({ databaseId, epoch, writerAddr, lsn })
        if (!applied) return { applied: false, published: false, revision: null }
        if (!(await tx.lockCell())) throw new OfControlError(409, 'Cell has no state row')
        const revision = await tx.allocateRevision()
        await signAndRecordCellPublication(tx, {
          revision,
          cause,
          workerId: null,
          publishedById: null,
          now: new Date(),
          signing: deps.signing!,
        })
        console.info('[openflare-plane] D1 automatic writer applied', {
          databaseId,
          epoch,
          lsn,
          revision,
        })
        return { applied: true, published: true, revision }
      })
      return c.json({ data: result })
    } catch (error) {
      return respondError(c, error)
    }
  })

  registerCellVolumeBackupRoutes(
    app,
    deps,
    (c) => auth(c, deps),
    (c, error) => respondError(c, error)
  )

  app.get('/api/internal/clusters/:clusterId/of/cell-ops', async (c) => {
    try {
      const cellId = await auth(c, deps)
      await expireContainerExecs(deps.pool)
      const { rows } = await deps.pool.query(
        `select id, seq, worker_id, resource_key, kind, payload, expires_at
           from plane_cell_ops
          where cell_id=$1 and status='PENDING'
            and (expires_at is null or expires_at > now())
            and (kind<>'R2_PROXY_DETACH' or created_at<now()-interval '35 seconds')
          order by seq limit 100`,
        [cellId]
      )
      const volumeOps = rows.filter((r) => r.kind === VOLUME_BACKUP_OP_KIND).map((r) => r.id)
      if (volumeOps.length) {
        // Delivered to the cell: the backup is now in its hands.
        await deps.pool.query(
          `update plane_volume_backups set status='RUNNING', started_at=coalesce(started_at, now())
            where op_id = any($1::text[]) and status='PENDING'`,
          [volumeOps]
        )
      }
      const execOps = rows.filter((r) => r.kind === CONTAINER_EXEC_OP_KIND).map((r) => r.id)
      if (execOps.length) {
        await deps.pool.query(
          `update plane_container_execs set status='RUNNING', started_at=coalesce(started_at, now())
            where op_id = any($1::text[]) and status='PENDING'`,
          [execOps]
        )
      }
      return c.json({
        data: {
          ops: rows.map((r) => ({
            id: r.id,
            seq: Number(r.seq),
            kind: r.kind,
            workerId: r.worker_id ?? '',
            resourceKey: r.resource_key ?? '',
            payload: browserRunPayloadForCell(deps.secrets, r.kind, r.payload),
            expiresAt: r.expires_at ? Math.floor(new Date(r.expires_at).getTime() / 1000) : null,
          })),
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // Browser Run artifact side channel: the cell uploads decoded output bytes
  // before its op ack may carry a reference. Keeping these bytes out of op
  // JSON preserves the journal/ledger contract without truncating truthful
  // screenshots, PDFs, or rendered HTML.
  app.put('/api/internal/clusters/:clusterId/of/browser-run-artifacts/:opId', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const store = deps.browserRunArtifactStore
      if (!store) {
        throw new OfControlError(501, 'Browser Run artifact store is not configured')
      }
      const opId = c.req.param('opId')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(opId)) {
        throw new OfControlError(400, 'Invalid browser artifact op id')
      }
      const maxBytes = deps.browserRunArtifactMaxBytes ?? DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES
      const digest = c.req.header(BROWSER_RUN_ARTIFACT_SHA256_HEADER) ?? ''
      const contentType = c.req.header(BROWSER_RUN_ARTIFACT_CONTENT_TYPE_HEADER) ?? ''
      const declaredBytesHeader = c.req.header(BROWSER_RUN_ARTIFACT_BYTES_HEADER) ?? ''
      const declaredBytes = Number(declaredBytesHeader)
      if (
        !/^[0-9a-f]{64}$/.test(digest) ||
        !/^[0-9]+$/.test(declaredBytesHeader) ||
        !Number.isSafeInteger(declaredBytes) ||
        declaredBytes < 0 ||
        declaredBytes > maxBytes ||
        !/^[\x20-\x7e]{1,128}$/.test(contentType)
      ) {
        throw new OfControlError(400, 'Invalid browser artifact metadata')
      }
      const [op] = (
        await deps.pool.query(
          `select id, worker_id, kind, status, payload, expires_at
               from plane_cell_ops where cell_id=$1 and id=$2`,
          [cellId, opId]
        )
      ).rows as {
        id: string
        worker_id: string | null
        kind: string
        status: string
        payload: { action?: unknown }
        expires_at: unknown
      }[]
      if (!op || op.kind !== 'BROWSER_RUN' || !op.worker_id) {
        throw new OfControlError(404, 'Browser Run op not found', 'OF_OP_NOT_FOUND')
      }
      if (op.status !== 'PENDING') {
        throw new OfControlError(409, 'Browser Run op is already terminal')
      }
      if (op.expires_at && new Date(String(op.expires_at)).getTime() <= Date.now()) {
        throw new OfControlError(410, 'Browser Run op has expired')
      }
      if (!contentTypeMatchesAction(String(op.payload?.action ?? ''), contentType)) {
        throw new OfControlError(400, 'Browser artifact content type does not match the op action')
      }

      // Serialize retries of the same op while the bounded bytes are read,
      // written content-addressed, and registered. Concurrent replicas thus
      // cannot interleave a new file with older metadata.
      const uploaded = await withAdvisoryLocks(
        deps,
        [`browser-run-artifact:${opId}`],
        async (client) => {
          const bytes = new Uint8Array(await readBody(c, maxBytes))
          if (bytes.byteLength !== declaredBytes) {
            throw new OfControlError(400, 'Browser artifact byte count mismatch')
          }
          if (browserArtifactSha256(bytes) !== digest) {
            throw new OfControlError(400, 'Browser artifact digest mismatch')
          }
          await store.put(cellId, opId, digest, bytes)
          try {
            await client.query('begin')
            const current = await client.query(
              `select status, expires_at from plane_cell_ops
                   where cell_id=$1 and id=$2 and kind='BROWSER_RUN' for update`,
              [cellId, opId]
            )
            const row = current.rows[0] as { status: string; expires_at: unknown } | undefined
            if (!row || row.status !== 'PENDING') {
              throw new OfControlError(409, 'Browser Run op is already terminal')
            }
            if (row.expires_at && new Date(String(row.expires_at)).getTime() <= Date.now()) {
              throw new OfControlError(410, 'Browser Run op has expired')
            }
            await client.query(
              `insert into plane_browser_run_artifacts
                   (op_id, cell_id, worker_id, sha256, bytes, content_type)
                 values ($1,$2,$3,$4,$5,$6)
                 on conflict (op_id) do update set
                   sha256=excluded.sha256,
                   bytes=excluded.bytes,
                   content_type=excluded.content_type,
                   created_at=now()`,
              [opId, cellId, op.worker_id, digest, bytes.byteLength, contentType]
            )
            await client.query('commit')
            return { bytes: bytes.byteLength }
          } catch (error) {
            await client.query('rollback').catch(() => undefined)
            throw error
          }
        }
      )
      return c.json({ data: { opId, sha256: digest, bytes: uploaded.bytes } })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // D1 transfer EXPORT artifact upload. Same contract shape as the
  // browser-run channel, but bytes STREAM: artifacts are bounded by the 256
  // MiB transfer cap and must never be buffered wholesale in the plane.
  // The digest is verified as the stream lands; a mismatch deletes the
  // object and fails the upload, so the op can never ack torn bytes.
  app.put('/api/internal/clusters/:clusterId/of/d1-transfer-artifacts/:opId', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const store = deps.d1TransferArtifactStore
      if (!store) {
        throw new OfControlError(501, 'D1 transfer artifact store is not configured')
      }
      const opId = c.req.param('opId')
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(opId)) {
        throw new OfControlError(400, 'Invalid transfer artifact op id')
      }
      const maxBytes = deps.d1TransferArtifactMaxBytes ?? DEFAULT_D1_TRANSFER_MAX_BYTES
      const digest = c.req.header(D1_TRANSFER_SHA256_HEADER) ?? ''
      const declaredBytesHeader = c.req.header(D1_TRANSFER_BYTES_HEADER) ?? ''
      const declaredBytes = Number(declaredBytesHeader)
      if (
        !digestShape64.test(digest) ||
        !/^[0-9]+$/.test(declaredBytesHeader) ||
        !Number.isSafeInteger(declaredBytes) ||
        declaredBytes <= 0 ||
        declaredBytes > maxBytes
      ) {
        throw new OfControlError(400, 'Invalid transfer artifact metadata')
      }
      const declaredLength = Number(c.req.header('content-length') ?? '0')
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw new OfControlError(413, 'Payload too large')
      }
      const [op] = (
        await deps.pool.query(
          `select o.id, o.kind, o.status, o.expires_at, o.resource_key, d.team_id, d.database_id
               from plane_cell_ops o
               join plane_d1_databases d on d.database_id = o.resource_key and d.cluster_id = o.cell_id
               where o.cell_id=$1 and o.id=$2`,
          [cellId, opId]
        )
      ).rows as {
        id: string
        kind: string
        status: string
        expires_at: unknown
        resource_key: string
        team_id: string
        database_id: string
      }[]
      if (!op || op.kind !== 'EXPORT') {
        throw new OfControlError(404, 'D1 export op not found', 'OF_OP_NOT_FOUND')
      }
      if (op.status !== 'PENDING') {
        throw new OfControlError(409, 'D1 export op is already terminal')
      }
      if (op.expires_at && new Date(String(op.expires_at)).getTime() <= Date.now()) {
        throw new OfControlError(410, 'D1 export op has expired')
      }
      if (!c.req.raw.body) {
        throw new OfControlError(400, 'Transfer artifact body is empty')
      }

      // Serialize retries of the same op while bytes stream in: concurrent
      // replicas cannot interleave a new object with older metadata.
      const uploaded = await withAdvisoryLocks(
        deps,
        [`d1-transfer-artifact:${opId}`],
        async (client) => {
          const { Readable } = await import('node:stream')
          const source = Readable.fromWeb(c.req.raw.body as never)
          // Mint the artifact id up front: export rows are keyed by their op,
          // and the id is what every later consumer (signed download URL)
          // addresses.
          let artifactId = mintD1TransferArtifactId()
          let stored: { sha256: string; bytes: number }
          try {
            stored = await store.putStream(cellId, artifactId, source, maxBytes)
          } catch {
            throw new OfControlError(413, 'Transfer artifact stream failed or exceeds the byte cap')
          }
          if (stored.bytes !== declaredBytes) {
            await store.delete(cellId, artifactId)
            throw new OfControlError(400, 'Transfer artifact byte count mismatch')
          }
          if (stored.sha256 !== digest) {
            await store.delete(cellId, artifactId)
            throw new OfControlError(400, 'Transfer artifact digest mismatch')
          }
          try {
            await client.query('begin')
            const current = await client.query(
              `select status, expires_at from plane_cell_ops
                 where cell_id=$1 and id=$2 and kind='EXPORT' for update`,
              [cellId, opId]
            )
            const row = current.rows[0] as { status: string; expires_at: unknown } | undefined
            if (!row || row.status !== 'PENDING') {
              throw new OfControlError(409, 'D1 export op is already terminal')
            }
            if (row.expires_at && new Date(String(row.expires_at)).getTime() <= Date.now()) {
              throw new OfControlError(410, 'D1 export op has expired')
            }
            // Retry-safe: an earlier attempt that stored bytes but crashed
            // before commit leaves no row; a committed row with the same
            // digest is the idempotent replay, anything else is a conflict.
            const existing = await client.query(
              `select artifact_id, sha256 from plane_d1_transfer_artifacts where op_id=$1`,
              [opId]
            )
            const prior = existing.rows[0] as { artifact_id: string; sha256: string } | undefined
            if (prior) {
              if (prior.sha256 !== digest) {
                throw new OfControlError(409, 'D1 export op already has a different artifact')
              }
              await client.query('commit')
              // The freshly stored duplicate object is redundant but harmless;
              // the row keeps pointing at the first artifact id.
              return { artifactId: prior.artifact_id, bytes: stored.bytes, replay: true }
            }
            await client.query(
              `insert into plane_d1_transfer_artifacts
                 (artifact_id, cell_id, team_id, database_id, direction, op_id, sha256, bytes)
               values ($1,$2,$3,$4,'export',$5,$6,$7)`,
              [artifactId, cellId, op.team_id, op.database_id, opId, digest, stored.bytes]
            )
            await client.query('commit')
            return { artifactId, bytes: stored.bytes, replay: false }
          } catch (error) {
            await client.query('rollback').catch(() => undefined)
            if (!(error instanceof OfControlError && error.status === 409)) {
              // Leave the content-addressed object: it matches the digest and a
              // retry can only help. Orphaned objects are the prune scan's job.
            }
            throw error
          }
        }
      )
      return c.json({
        data: { opId, artifactId: uploaded.artifactId, sha256: digest, bytes: uploaded.bytes },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // D1 transfer IMPORT asset download: the cell fetches the user-uploaded
  // script bytes to stream them into of-sql. Cell-scoped — an artifact minted
  // for one cell's database is never readable by another cell, and the row's
  // digest attestation is echoed in headers so the cell verifies before use.
  app.get('/api/internal/clusters/:clusterId/of/d1-transfer-artifacts/:artifactId', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const store = deps.d1TransferArtifactStore
      if (!store) {
        throw new OfControlError(501, 'D1 transfer artifact store is not configured')
      }
      const artifactId = c.req.param('artifactId')
      if (!D1_TRANSFER_ARTIFACT_ID_SHAPE.test(artifactId)) {
        throw new OfControlError(400, 'Invalid transfer artifact id')
      }
      const [artifact] = (
        await deps.pool.query(
          `select sha256, bytes from plane_d1_transfer_artifacts
               where cell_id=$1 and artifact_id=$2 and direction='import'`,
          [cellId, artifactId]
        )
      ).rows as { sha256: string; bytes: number | string }[]
      if (!artifact) {
        throw new OfControlError(404, 'Transfer artifact not found', 'OF_ARTIFACT_NOT_FOUND')
      }
      const stat = await store.stat(cellId, artifactId)
      const stream = store.createReadStream(cellId, artifactId)
      if (!stat || !stream || stat.bytes !== Number(artifact.bytes)) {
        throw new OfControlError(410, 'Transfer artifact bytes are no longer available')
      }
      const { Readable } = await import('node:stream')
      const nodeStream = stream as InstanceType<typeof Readable>
      return new Response(Readable.toWeb(nodeStream) as never, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          [D1_TRANSFER_SHA256_HEADER]: artifact.sha256,
          [D1_TRANSFER_BYTES_HEADER]: String(artifact.bytes),
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/cell-ops/ack', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 16 * 1024 * 1024)) as { acks?: unknown }
      const acks = Array.isArray(body.acks) ? body.acks : []
      let acked = 0
      let malformed = 0
      const statuses = new Set(['DONE', 'FAILED', 'EXPIRED'])
      for (const raw of acks.slice(0, 500)) {
        const ack = raw as { seq?: unknown; status?: unknown; result?: unknown; error?: unknown }
        const seq = Number(ack.seq)
        const status = ack.status
        if (
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          typeof status !== 'string' ||
          !statuses.has(status)
        ) {
          malformed++
          continue
        }
        const [pendingLifecycle] = (
          await deps.pool.query(
            `select id, kind, payload, resource_key from plane_cell_ops
              where cell_id=$1 and seq=$2 and status='PENDING'`,
            [cellId, seq]
          )
        ).rows as { id: string; kind: string; payload: unknown; resource_key: string }[]
        const lifecyclePayload = (pendingLifecycle?.payload ?? null) as Record<
          string,
          unknown
        > | null
        const lifecycleKeys: string[] = []
        if (pendingLifecycle?.kind === 'DROP' && lifecyclePayload) {
          if (lifecyclePayload.kind === 'k2')
            lifecycleKeys.push(`k2-stream:${pendingLifecycle.resource_key}`)
          if (lifecyclePayload.kind === 'd1')
            lifecycleKeys.push(`d1:${pendingLifecycle.resource_key}`)
          if (lifecyclePayload.kind === 'queue')
            lifecycleKeys.push(`queue:${pendingLifecycle.resource_key}`)
        }
        if (
          pendingLifecycle?.kind === 'STORAGE_PURGE' &&
          lifecyclePayload?.storage === 'vectorize'
        ) {
          lifecycleKeys.push(`vectorize:${pendingLifecycle.resource_key}`)
        }
        const artifactMaxBytes =
          deps.browserRunArtifactMaxBytes ?? DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES
        const artifactRef =
          pendingLifecycle?.kind === 'BROWSER_RUN' && status === 'DONE'
            ? browserRunArtifactRef(
                ack.result,
                pendingLifecycle.id,
                (pendingLifecycle.payload as { action?: unknown })?.action,
                artifactMaxBytes
              )
            : 'none'
        if (artifactRef === 'invalid') {
          malformed++
          continue
        }
        // D1 EXPORT: the DONE result is only trustworthy when its compact
        // reference exactly matches the stored artifact metadata — same
        // honest-verification rule as the browser-run channel.
        const transferMaxBytes = deps.d1TransferArtifactMaxBytes ?? DEFAULT_D1_TRANSFER_MAX_BYTES
        const transferRef =
          pendingLifecycle?.kind === 'EXPORT' && status === 'DONE'
            ? d1TransferExportRef(ack.result, pendingLifecycle.id, transferMaxBytes)
            : 'none'
        if (transferRef === 'invalid') {
          malformed++
          continue
        }
        // Container volume backup: DONE must carry the archive digest the
        // plane recorded when it completed the multipart upload.
        const isVolumeBackup = pendingLifecycle?.kind === VOLUME_BACKUP_OP_KIND
        const volumeRef =
          isVolumeBackup && status === 'DONE' ? volumeBackupDoneRef(ack.result) : null
        if (isVolumeBackup && status === 'DONE' && !volumeRef) {
          malformed++
          continue
        }
        // Mediated exec output is inline, so DONE is accepted only with the
        // strict bounded result shape. A malformed result must never reach
        // the team-facing operation row.
        const isContainerExec = pendingLifecycle?.kind === CONTAINER_EXEC_OP_KIND
        const execDone =
          isContainerExec && status === 'DONE' ? parseContainerExecDoneResult(ack.result) : null
        if (isContainerExec && status === 'DONE' && !execDone) {
          malformed++
          continue
        }
        let volumeFailure: Record<string, unknown> | null = null
        const written = await withAdvisoryLocks(deps, lifecycleKeys, async (lockClient) => {
          const tx = lockClient
          try {
            await tx.query('begin')
            if (artifactRef !== 'none') {
              const [artifact] = (
                await tx.query(
                  `select sha256, bytes, content_type from plane_browser_run_artifacts
                     where cell_id=$1 and op_id=$2`,
                  [cellId, artifactRef.opId]
                )
              ).rows as { sha256: string; bytes: number | string; content_type: string }[]
              if (
                !artifact ||
                artifact.sha256 !== artifactRef.sha256 ||
                Number(artifact.bytes) !== artifactRef.bytes ||
                artifact.content_type !== artifactRef.contentType
              ) {
                await tx.query('rollback')
                return -1
              }
            }
            if (transferRef !== 'none') {
              const [artifact] = (
                await tx.query(
                  `select sha256, bytes from plane_d1_transfer_artifacts
                     where cell_id=$1 and op_id=$2`,
                  [cellId, pendingLifecycle!.id]
                )
              ).rows as { sha256: string; bytes: number | string }[]
              if (
                !artifact ||
                artifact.sha256 !== transferRef.sha256 ||
                Number(artifact.bytes) !== transferRef.bytes
              ) {
                await tx.query('rollback')
                return -1
              }
            }
            if (volumeRef && !(await verifyVolumeBackupDone(tx, pendingLifecycle!.id, volumeRef))) {
              await tx.query('rollback')
              return -1
            }
            const r = await tx.query(
              `update plane_cell_ops
                 set status=$1, result=$2, error=$3,
                   payload=case when kind='BROWSER_RUN' then payload-'token' else payload end
              where cell_id=$4 and seq=$5 and status='PENDING'
              returning id, kind, payload, resource_key`,
              [
                status,
                ack.result ?? null,
                typeof ack.error === 'string' ? ack.error.slice(0, 2048) : null,
                cellId,
                seq,
              ]
            )
            const done = r.rows[0] as
              { id: string; kind: string; payload: unknown; resource_key: string } | undefined
            if (done?.kind === VOLUME_BACKUP_OP_KIND) {
              volumeFailure = await applyVolumeBackupAck(
                tx,
                done.id,
                status,
                volumeRef,
                volumeAckError(ack.error, ack.result)
              )
            }
            if (done?.kind === CONTAINER_EXEC_OP_KIND) {
              const updated = await tx.query(
                `update plane_container_execs
                    set status=$2,
                        result=case when $2='DONE' then $3::jsonb else null end,
                        error=$4,
                        started_at=coalesce(started_at, now()),
                        finished_at=now()
                  where op_id=$1 and status in ('PENDING','RUNNING')`,
                [
                  done.id,
                  status,
                  status === 'DONE' ? JSON.stringify(execDone) : null,
                  typeof ack.error === 'string' ? ack.error.slice(0, 2048) : null,
                ]
              )
              if (updated.rowCount !== 1) {
                await tx.query('rollback')
                return -1
              }
            }
            if (done?.kind === 'R2_PROXY_DETACH') {
              const {
                rows: [m],
              } = await tx.query(
                'select * from plane_r2_mounts where detach_op=$1 and cell_id=$2 for update',
                [done.id, cellId]
              )
              if (
                m &&
                status === 'DONE' &&
                (ack.result as { emptyUploads?: boolean })?.emptyUploads === true
              ) {
                await tx.query(
                  `insert into plane_retired_r2_buckets(bucket_id,bucket_name,cluster_id,team_id)
                  select bucket_id,bucket_name,cluster_id,team_id from plane_r2_buckets where bucket_id=$1`,
                  [m.bucket_id]
                )
                await tx.query('delete from plane_r2_buckets where bucket_id=$1', [m.bucket_id])
                await tx.query(
                  "update plane_r2_mounts set state='detached',detach_op=null,credentials=null,next_credentials=null,probe_key=null,probe_id=null where bucket_id=$1",
                  [m.bucket_id]
                )
              } else if (m) {
                await tx.query(
                  'update plane_r2_mounts set detach_op=null,probe_key=null,last_probe=$2,checked_at=now() where bucket_id=$1',
                  [m.bucket_id, status === 'DONE' ? 'unfinished-uploads' : 'detach-check-failed']
                )
              }
            }
            if (done?.kind === 'R2_PROXY_PROBE') {
              const result = ack.result as
                { reachable?: boolean; empty?: boolean; readWrite?: boolean } | undefined
              const requiresWrite = (done.payload as { writeTest?: boolean })?.writeTest === true
              const ok =
                status === 'DONE' &&
                result?.reachable === true &&
                (!requiresWrite || result.readWrite === true)
              await tx.query(
                `update plane_r2_mounts set
                last_probe=case when $2 and (initialized or $3) then 'connected' when $2 then 'prefix-in-use' else 'failed' end,
                state=case when initialized or ($2 and $3) then 'ready' else 'failed' end,
                credentials=case when $2 and (initialized or $3) then coalesce(next_credentials,credentials) else credentials end,
                version=case when $2 and (initialized or $3) and next_credentials is not null then probe_id else version end,
                initialized=initialized or ($2 and $3),probe_key=null,next_credentials=null,checked_at=now()
                where probe_id=$1 and state<>'detached'`,
                [done.id, ok, result?.empty === true]
              )
            }
            if (done?.kind === 'R2_PROXY_PROBE')
              await tx.query(
                'delete from plane_r2_mounts where probe_id=$1 and temporary_until is not null',
                [done.id]
              )
            if (done && status === 'DONE' && done.kind === 'DROP') {
              const p = done.payload as Record<string, unknown> | null
              const result = (ack.result ?? {}) as Record<string, unknown>
              // DONE is a cell claim, not proof of storage deletion. Only a
              // successful of-sql drop result may retire the catalog row; a
              // contradictory DONE+failure ack leaves the row in place so a
              // later DELETE can submit a fresh purge op.
              if (
                p &&
                (p.kind === 'k2' || p.kind === 'd1' || p.kind === 'queue') &&
                typeof p.tenantId === 'string'
              ) {
                if (result.success === true) {
                  if (p.kind === 'k2') {
                    await tx.query(
                      `delete from plane_k2_streams
                      where stream_id=$1 and team_id=$2 and cluster_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                  } else if (p.kind === 'd1') {
                    await tx.query(
                      `delete from plane_d1_databases
                      where database_id=$1 and team_id=$2 and cluster_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                  } else {
                    await tx.query(
                      `delete from plane_queues
                      where queue_id=$1 and team_id=$2 and cluster_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                  }
                } else {
                  console.warn(
                    `[openflare-plane] ${String(p.kind).toUpperCase()} DROP acked DONE without a successful result`
                  )
                }
              }
            }
            if (done && status === 'DONE' && done.kind === 'STORAGE_PURGE') {
              const p = done.payload as Record<string, unknown> | null
              if (
                p &&
                p.storage === 'vectorize' &&
                typeof p.storageId === 'string' &&
                typeof p.tenantId === 'string'
              ) {
                const result = (ack.result ?? {}) as Record<string, unknown>
                if (result.complete === true) {
                  await tx.query(
                    `delete from plane_vectorize_indexes
                    where index_id=$1 and team_id=$2 and cluster_id=$3`,
                    [p.storageId, p.tenantId, cellId]
                  )
                } else if (result.complete === false) {
                  await tx.query(
                    `insert into plane_cell_ops
                     (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
                   values ($1,$2,'',$3,'STORAGE_PURGE',$4,now() + interval '1 hour')`,
                    [randomUUID(), cellId, done.resource_key, done.payload]
                  )
                }
              }
            }
            await tx.query('commit')
            return r.rowCount ?? 0
          } catch (error) {
            await tx.query('rollback').catch(() => undefined)
            throw error
          }
        })
        if (written < 0) malformed++
        else acked += written
        if (written > 0 && isVolumeBackup) {
          if (volumeFailure) await finishFailedVolumeBackup(deps, cellId, volumeFailure)
          else if (volumeRef)
            await auditVolumeBackupDone(deps, cellId, pendingLifecycle!.id, volumeRef)
        }
      }
      return c.json({ data: { acked, malformed } })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // Log ingest: dedupe by (cell, worker, boot, seq), never fail the cell's
  // push because of one malformed record.
  app.post('/api/internal/clusters/:clusterId/of/logs', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 2 * 1024 * 1024)) as {
        podId?: unknown
        bootId?: unknown
        records?: unknown
      }
      const records = Array.isArray(body.records) ? body.records.slice(0, 500) : []
      const podId = typeof body.podId === 'string' ? body.podId.slice(0, 128) : null
      const bootId = typeof body.bootId === 'string' ? body.bootId.slice(0, 128) : ''
      const params: (string | number | boolean | null)[] = [cellId, podId, bootId]
      const values: string[] = []
      const bind = (value: string | number | boolean | null) => '$' + params.push(value)
      // PostgreSQL text cannot contain NUL, including runtime console.log output.
      const field = (value: string, max: number) => value.slice(0, max).replaceAll('\0', '�')
      for (const raw of records) {
        if (!raw || typeof raw !== 'object') continue
        const r = raw as Record<string, unknown>
        const worker = typeof r.workerId === 'string' ? r.workerId : ''
        const seq = Number(r.seq)
        if (!worker || worker.includes('\0') || !Number.isSafeInteger(seq) || seq < 0) continue
        const ts = Math.trunc(Number(r.tsMs))
        const status = Number(r.status)
        const row = [
          worker,
          seq,
          Number.isSafeInteger(ts) ? ts : Date.now(),
          field(String(r.level ?? 'info'), 16),
          field(String(r.kind ?? ''), 32),
          field(String(r.message ?? ''), 4096),
          typeof r.outcome === 'string' ? field(r.outcome, 32) : null,
          Number.isInteger(status) && status >= -2147483648 && status <= 2147483647 ? status : null,
          typeof r.code === 'string' ? field(r.code, 64) : null,
          r.truncated === true,
        ]
        values.push('($1,$2,$3,' + row.map(bind).join(',') + ')')
      }
      // A live reader advances by id across all pods in a cell. Allocate ids
      // only after the preceding batch commits, including on multiple plane replicas.
      const accepted = values.length
        ? await withAdvisoryLocks(deps, ['log-ingest:' + cellId], async (client) => {
            const insert = await client.query(
              `insert into plane_logs
               (cell_id, pod_id, boot_id, worker_id, seq, ts_ms, level, kind, message, outcome, status, code, truncated)
               values ${values.join(',')}
               on conflict (cell_id, worker_id, boot_id, seq) do nothing`,
              params
            )
            return insert.rowCount ?? 0
          })
        : 0
      return c.json({ data: { accepted, dropped: records.length - accepted } })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // Periodic cell report: pod metrics deltas + data-plane resource stats +
  // Workflow/DO instance listings. Strict schema; unknown fields fail closed.
  app.post('/api/internal/clusters/:clusterId/of/metrics', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = cellReportSchema.safeParse(await readJson(c, 8 * 1024 * 1024))
      if (!parsed.success) {
        const path = parsed.error.issues[0]?.path.join('.') ?? 'body'
        throw new OfControlError(400, `Invalid cell report: ${path}`)
      }
      const report = parsed.data
      if (report.cellId !== cellId) {
        throw new OfControlError(
          403,
          'report cellId does not match the authenticated cell',
          'OF_CELL_MISMATCH'
        )
      }
      const sampledAt = new Date(report.sampledAtMs)
      if (!Number.isFinite(sampledAt.getTime())) {
        throw new OfControlError(400, 'Invalid cell report: sampledAtMs')
      }
      const stored = await storeCellReport(deps.pool, deps.metrics, report, sampledAt)
      return c.json({
        data: {
          stored,
          duplicate: !stored,
          pods: report.pods.length,
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // Standalone container runtime status (design §4.7): the runner's full
  // view of the cell, relayed by cell-controller. Replaces per-cell state;
  // an older push than the stored one is acknowledged but ignored.
  app.post('/api/internal/clusters/:clusterId/of/containers/status', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = containerStatusPushSchema.safeParse(await readJson(c, 4 * 1024 * 1024))
      if (!parsed.success) {
        const path = parsed.error.issues[0]?.path.join('.') ?? 'body'
        throw new OfControlError(400, `Invalid container status: ${path}`)
      }
      const result = await withAdvisoryLocks(deps, ['container-status:' + cellId], (client) =>
        storeContainerStatus(client, cellId, parsed.data)
      )
      return c.json({ data: result })
    } catch (error) {
      return respondError(c, error)
    }
  })

  app.post('/api/internal/clusters/:clusterId/of/meter/batch', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const parsed = meterBatchSchema.safeParse(await readJson(c, 4 * 1024 * 1024))
      if (!parsed.success) {
        const path = parsed.error.issues[0]?.path.join('.') ?? 'body'
        throw new OfControlError(400, `Invalid meter batch: ${path}`)
      }
      const batch = parsed.data
      const windowStart = new Date(batch.windowStart)
      const windowEnd = new Date(batch.windowEnd)
      if (!Number.isFinite(windowStart.getTime()) || !Number.isFinite(windowEnd.getTime())) {
        throw new OfControlError(400, 'Invalid meter batch: windowStart/windowEnd')
      }
      if (windowEnd.getTime() < windowStart.getTime()) {
        throw new OfControlError(400, 'Invalid meter batch: windowEnd precedes windowStart')
      }
      const owned = await ownedMeterWorkers(
        deps.pool,
        cellId,
        batch.entries.map((e) => e.workerId),
        windowStart,
        windowEnd
      )
      const entries = batch.entries.filter((e) => owned.has(e.workerId))
      const rejected = batch.entries.length - entries.length
      if (rejected > 0) {
        console.warn(
          `[openflare-plane] meter batch from cell ${cellId} dropped ${rejected} entries for workers the cell did not own in the window`
        )
      }
      const inserted = await deps.pool.query(
        `insert into plane_meter_batches
           (cell_id, pod_id, boot_id, seq, window_start, window_end, payload)
         values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (cell_id, pod_id, boot_id, seq) do nothing`,
        [
          cellId,
          batch.podId,
          batch.bootId,
          batch.seq,
          windowStart,
          windowEnd,
          { ...batch, entries },
        ]
      )
      return c.json({
        data: {
          stored: (inserted.rowCount ?? 0) > 0,
          duplicate: (inserted.rowCount ?? 0) === 0,
          entries: batch.entries.length,
          accepted: entries.length,
          rejected,
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })

  // Management API (cells/workers/versions/vars/secrets/hostnames/bundles/publish/ops/logs).
  app.route('/', adminApp)

  if (deps.mcp?.enabled !== false) {
    const mcpConfig: McpOauthConfig = {
      enabled: true,
      allowedOrigins: [],
      accessTokenTtlS: 3600,
      refreshTokenTtlS: 30 * 24 * 3600,
      ...deps.mcp,
    }
    const catalog = buildManagementCatalog(adminApp)
    const principalDeps = { pool: deps.pool, adminToken: deps.adminToken, secrets: deps.secrets }
    app.route('/', createOAuthApp(principalDeps, mcpConfig))
    app.route('/', createMcpApp(managementExecutor, catalog, principalDeps, mcpConfig))
  }

  return app
}
