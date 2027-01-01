/**
 * Retention policy for operator-visible data. Deployment decides how long the
 * plane keeps logs (the source of request/error metrics), terminal D1/cell ops
 * (the source of op stats) and publication history.
 *
 *   PLANE_LOG_RETENTION_DAYS=7       # 0 = keep forever
 *   PLANE_OPS_RETENTION_DAYS=30      # terminal ops only; pending is never deleted
 *   PLANE_METRICS_RETENTION_DAYS=14  # DEPRECATED, ignored: see PLANE_METRICS_<BUCKET>_* in metrics/config.ts
 *   PLANE_ASSET_RETENTION_DAYS=7     # unreferenced asset manifests/objects
 *   PLANE_PUBLICATION_KEEP=20        # newest resolved rows per cell; latest and latest APPLIED always kept
 *   PLANE_VERSION_KEEP=20            # newest non-active version rows per worker
 *   PLANE_BUNDLE_RETENTION_DAYS=7    # unreferenced bundle registry rows/bytes
 *   PLANE_GIT_DEPLOYMENT_KEEP=50     # newest terminal Git deployment jobs per worker or app
 *   PLANE_GIT_DEPLOYMENT_RETENTION_DAYS=30  # older terminal jobs beyond keep
 *   PLANE_GIT_WEBHOOK_RETENTION_DAYS=30     # delivery receipts
 *   PLANE_GIT_WEBHOOK_IGNORED_RETENTION_DAYS=7 # ignored/deduplicated receipts
 *   PLANE_BUILD_IMAGE_KEEP=10        # build-image digests kept per container by image GC (§12.2)
 *   PLANE_BUILD_RETENTION_DAYS=30    # terminal build rows kept; 0 = keep forever (§12.3)
 *   PLANE_AUDIT_RETENTION_DAYS=365   # audit log (plane_audit_events); 0 = keep forever
 *   PLANE_RETENTION_SWEEP_MS=3600000 # 1h; first pass runs shortly after boot; 0 disables
 *   PLANE_RETENTION_BUDGET_MS=30000  # per-table delete budget per pass; 0 = unbounded
 */
import type { Pool } from 'pg'
import type { BundleStore, OfControlStore } from 'openflare-control'
import type { AssetStore } from './assetStore.js'
import { pruneAssets } from './assetRetention.js'
import { backfillPublicationAssets } from './publicationAssetBackfill.js'
import { pruneBrowserRunArtifacts, type BrowserRunArtifactStore } from './browserRunArtifacts.js'
import { pruneD1TransferArtifacts, type D1TransferArtifactStore } from './d1TransferArtifacts.js'
import { pruneTraffic, rollupTrafficDay } from './traffic/store.js'
import { pruneContainerUploads, type ContainerUploadStore } from './containerUploadStore.js'
import { pruneVersionHistory } from './bundleRetention.js'
import { retryQueuedWorkerLogPurges } from './logstore/purge.js'
import type { LogStore } from './logstore/store.js'
import { pruneGitHistory } from './gitRetention.js'
import {
  pruneBuildImages,
  DEFAULT_BUILD_IMAGE_KEEP,
  DEFAULT_BUILD_RETENTION_DAYS,
  MAX_BUILD_IMAGE_KEEP,
  MAX_BUILD_RETENTION_DAYS,
  type BuildImageGcDeps,
} from './imageBuildGc.js'
import {
  emitImageBuildMetrics,
  imageBuildUploadsExpiredByCellPoints,
  type ImageBuildMetricsSink,
} from './metrics/imageBuilds.js'
import { logPlaneEvent, runWithJobContext } from './observability.js'
import type { Point } from './metrics/types.js'
import {
  DEFAULT_RETENTION_BUDGET_MS,
  deleteBatched,
  resolveBatchedDeleteOptions,
  type BatchedDeleteOptions,
  type BatchedDeleteResult,
} from './retentionBatch.js'
import { DO_PRE_DEPLOY_CONFIRMED_RESTORE_SQL } from './doPreDeploy.js'
import { expireDoExportArtifacts } from './doExport.js'
import { prunePlaneEvents } from './planeEvents.js'

export {
  DEFAULT_RETENTION_BUDGET_MS,
  RETENTION_DELETE_BATCH_SIZE,
  deleteBatched,
  type BatchedDeleteOptions,
  type BatchedDeleteResult,
} from './retentionBatch.js'

export interface RetentionConfig {
  logRetentionDays: number
  opsRetentionDays: number
  metricsRetentionDays: number
  assetRetentionDays: number
  keepPerCell: number
  /** Newest `plane_versions` rows kept per worker; 0 keeps all. */
  versionKeep: number
  /** Grace window for unreferenced bundle registry rows/bytes; 0 disables GC. */
  bundleRetentionDays: number
  /** Newest terminal Git deployment jobs kept per Worker or app target; 0 removes the count bound. */
  gitDeploymentKeep: number
  /** Age bound for terminal Git deployment jobs beyond the keep count; 0 disables. */
  gitDeploymentRetentionDays: number
  /** Webhook delivery receipt window in days; 0 keeps receipts forever. */
  gitWebhookRetentionDays: number
  /** Shorter webhook window for ignored/deduplicated deliveries; 0 disables. */
  gitWebhookIgnoredRetentionDays: number
  /** Successful deployments per container whose build-image digests GC keeps; 0 keeps only active/non-terminal. */
  buildImageKeep: number
  /** Terminal build-row window in days; 0 keeps rows forever. */
  buildRetentionDays: number
  sweepMs: number
  /**
   * Per-table wall-clock budget for one retention pass. Batched deletes keep
   * deleting until no rows qualify or this budget expires, whichever comes
   * first; a table that stops on the budget is reported as truncated.
   * 0 = unbounded (delete until empty). Undefined = DEFAULT_RETENTION_BUDGET_MS.
   */
  budgetMs?: number
  /** Audit-log window in days; 0 keeps events forever. Undefined = 365. */
  auditRetentionDays?: number
  /** Per-hostname traffic minute buckets, hours; 0 keeps forever. The
   * current and two previous UTC days are retained regardless so late accepted
   * buckets cannot make a daily rollup partial. */
  trafficMinuteHours?: number
  /** Per-hostname traffic daily rollups, days; 0 keeps forever. */
  trafficDayDays?: number
}

export const DEFAULT_AUDIT_RETENTION_DAYS = 365
export const DEFAULT_TRAFFIC_MINUTE_HOURS = 48
export const DEFAULT_TRAFFIC_DAY_DAYS = 400
export const DEFAULT_VERSION_KEEP = 20
export const DEFAULT_BUNDLE_RETENTION_DAYS = 7
export const DEFAULT_GIT_DEPLOYMENT_KEEP = 50
export const DEFAULT_GIT_DEPLOYMENT_RETENTION_DAYS = 30
export const DEFAULT_GIT_WEBHOOK_RETENTION_DAYS = 30
export const DEFAULT_GIT_WEBHOOK_IGNORED_RETENTION_DAYS = 7
/** Hourly by default: log ingest can exceed the old 6h cadence between passes. */
export const DEFAULT_RETENTION_SWEEP_MS = 60 * 60 * 1000
/** First sweep runs this long after boot so startup warmup is not competing with deletes. */
export const DEFAULT_RETENTION_BOOT_DELAY_MS = 30_000
const MAX_RETENTION_BUDGET_MS = 600_000

const int = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback
}

export function retentionFromEnv(env: NodeJS.ProcessEnv = process.env): RetentionConfig {
  const logRetentionDays = int(env.PLANE_LOG_RETENTION_DAYS, 7)
  const opsRetentionDays = int(env.PLANE_OPS_RETENTION_DAYS, 30)
  // Deprecated and ignored: a legacy value above the old cap must not block boot.
  const metricsRetentionDays = Math.min(int(env.PLANE_METRICS_RETENTION_DAYS, 14), 365)
  if (env.PLANE_METRICS_RETENTION_DAYS) {
    console.warn(
      'PLANE_METRICS_RETENTION_DAYS is deprecated and has no effect; ' +
        'metrics retention is set per bucket (PLANE_METRICS_<BUCKET>_RAW_HOURS / _5M_DAYS / _1H_DAYS)'
    )
  }
  const assetRetentionDays = int(env.PLANE_ASSET_RETENTION_DAYS, 7)
  const keepPerCell = int(env.PLANE_PUBLICATION_KEEP, 20)
  const versionKeep = int(env.PLANE_VERSION_KEEP, DEFAULT_VERSION_KEEP)
  const bundleRetentionDays = int(env.PLANE_BUNDLE_RETENTION_DAYS, DEFAULT_BUNDLE_RETENTION_DAYS)
  const gitDeploymentKeep = int(env.PLANE_GIT_DEPLOYMENT_KEEP, DEFAULT_GIT_DEPLOYMENT_KEEP)
  const gitDeploymentRetentionDays = int(
    env.PLANE_GIT_DEPLOYMENT_RETENTION_DAYS,
    DEFAULT_GIT_DEPLOYMENT_RETENTION_DAYS
  )
  const gitWebhookRetentionDays = int(
    env.PLANE_GIT_WEBHOOK_RETENTION_DAYS,
    DEFAULT_GIT_WEBHOOK_RETENTION_DAYS
  )
  const gitWebhookIgnoredRetentionDays = int(
    env.PLANE_GIT_WEBHOOK_IGNORED_RETENTION_DAYS,
    DEFAULT_GIT_WEBHOOK_IGNORED_RETENTION_DAYS
  )
  const buildImageKeep = int(env.PLANE_BUILD_IMAGE_KEEP, DEFAULT_BUILD_IMAGE_KEEP)
  const buildRetentionDays = int(env.PLANE_BUILD_RETENTION_DAYS, DEFAULT_BUILD_RETENTION_DAYS)
  const sweepMs = int(env.PLANE_RETENTION_SWEEP_MS, DEFAULT_RETENTION_SWEEP_MS)
  const budgetMs = int(env.PLANE_RETENTION_BUDGET_MS, DEFAULT_RETENTION_BUDGET_MS)
  const auditRetentionDays = int(env.PLANE_AUDIT_RETENTION_DAYS, DEFAULT_AUDIT_RETENTION_DAYS)
  const trafficMinuteHours = int(env.PLANE_TRAFFIC_MINUTE_HOURS, DEFAULT_TRAFFIC_MINUTE_HOURS)
  const trafficDayDays = int(env.PLANE_TRAFFIC_DAY_DAYS, DEFAULT_TRAFFIC_DAY_DAYS)
  if (logRetentionDays > 365) throw new Error('PLANE_LOG_RETENTION_DAYS must be <= 365')
  if (opsRetentionDays > 3650) throw new Error('PLANE_OPS_RETENTION_DAYS must be <= 3650')
  if (assetRetentionDays > 3650) throw new Error('PLANE_ASSET_RETENTION_DAYS must be <= 3650')
  if (versionKeep > 10_000) throw new Error('PLANE_VERSION_KEEP must be <= 10000')
  if (bundleRetentionDays > 3650) {
    throw new Error('PLANE_BUNDLE_RETENTION_DAYS must be <= 3650')
  }
  if (gitDeploymentKeep > 10_000) throw new Error('PLANE_GIT_DEPLOYMENT_KEEP must be <= 10000')
  if (gitDeploymentRetentionDays > 3650) {
    throw new Error('PLANE_GIT_DEPLOYMENT_RETENTION_DAYS must be <= 3650')
  }
  if (gitWebhookRetentionDays > 3650) {
    throw new Error('PLANE_GIT_WEBHOOK_RETENTION_DAYS must be <= 3650')
  }
  if (gitWebhookIgnoredRetentionDays > 3650) {
    throw new Error('PLANE_GIT_WEBHOOK_IGNORED_RETENTION_DAYS must be <= 3650')
  }
  if (buildImageKeep > MAX_BUILD_IMAGE_KEEP) {
    throw new Error(`PLANE_BUILD_IMAGE_KEEP must be <= ${MAX_BUILD_IMAGE_KEEP}`)
  }
  if (buildRetentionDays > MAX_BUILD_RETENTION_DAYS) {
    throw new Error(`PLANE_BUILD_RETENTION_DAYS must be <= ${MAX_BUILD_RETENTION_DAYS}`)
  }
  if (auditRetentionDays > 3650) throw new Error('PLANE_AUDIT_RETENTION_DAYS must be <= 3650')
  if (trafficMinuteHours > 24 * 30) {
    throw new Error('PLANE_TRAFFIC_MINUTE_HOURS must be <= 720')
  }
  if (trafficDayDays > 3650) throw new Error('PLANE_TRAFFIC_DAY_DAYS must be <= 3650')
  if (keepPerCell > 10_000) throw new Error('PLANE_PUBLICATION_KEEP must be <= 10000')
  if (sweepMs !== 0 && sweepMs < 60_000) {
    throw new Error('PLANE_RETENTION_SWEEP_MS must be 0 or >= 60000')
  }
  if (budgetMs !== 0 && (budgetMs < 1_000 || budgetMs > MAX_RETENTION_BUDGET_MS)) {
    throw new Error(
      `PLANE_RETENTION_BUDGET_MS must be 0 or between 1000 and ${MAX_RETENTION_BUDGET_MS}`
    )
  }
  return {
    logRetentionDays,
    opsRetentionDays,
    metricsRetentionDays,
    assetRetentionDays,
    keepPerCell,
    versionKeep,
    bundleRetentionDays,
    gitDeploymentKeep,
    gitDeploymentRetentionDays,
    gitWebhookRetentionDays,
    gitWebhookIgnoredRetentionDays,
    buildImageKeep,
    buildRetentionDays,
    sweepMs,
    budgetMs,
    auditRetentionDays,
    trafficMinuteHours,
    trafficDayDays,
  }
}

export interface RetentionReport {
  gitStageLogsDeleted: number
  logsDeleted: number
  d1OpsDeleted: number
  cellOpsDeleted: number
  /** PENDING ops whose dispatch deadline passed (never executed). */
  expiredD1OpsDeleted: number
  expiredCellOpsDeleted: number
  /** Browser Run rows whose sealed runner token was removed before deletion. */
  browserRunTokensScrubbed: number
  resourceHistoryDeleted: number
  metricsDeleted: number
  assetManifestsDeleted: number
  assetObjectsDeleted: number
  /** Store bytes with no asset metadata row, including upload-crash orphans
   * and stale temporary write files. */
  orphanedAssetManifestFilesDeleted: number
  orphanedAssetObjectFilesDeleted: number
  browserArtifactsDeleted: number
  d1TransferArtifactsDeleted: number
  containerUploadsDeleted: number
  containerUploadObjectsDeleted: number
  publicationsDeleted: number
  publicationsTruncated: boolean
  versionsDeleted: number
  bundleObjectsDeleted: number
  gitDeploymentsDeleted: number
  gitWebhookDeliveriesDeleted: number
  d1QueryBucketsDeleted: number
  d1QueryShapesDeleted: number
  /**
   * True when any table stopped because its per-pass time budget (or the
   * publication budget) expired. More expired rows may remain; the next pass
   * continues where this one stopped.
   */
  truncated: boolean
  /** Bounded labels of the tables that hit their budget on this pass. */
  truncatedTables: string[]
  auditEventsDeleted: number
  trafficMinuteDeleted: number
  trafficDayDeleted: number
  /** Build-registry tags deleted by image GC (§12.2). */
  buildImagesDeleted: number
  /** Tags GC found already deleted and recorded as collected. */
  buildImagesAlreadyGone: number
  /** Tag deletions that failed this pass; the next pass retries them. */
  buildImageDeleteFailures: number
  /** Terminal image-build rows deleted past build retention (§12.3). */
  imageBuildsDeleted: number
  /** Stage-log rows deleted with those build rows. */
  buildStageLogsDeleted: number
  /** Expired never-authorized dynamic OAuth client registrations deleted. */
  oauthClientsDeleted: number
  /** Watch events past the 24h/1M-row retention bound. */
  eventsDeleted: number
}

/** An all-zero report. Callers that run a pass under the plane job runner
 * (main.ts) substitute this when the runner skips the pass — overlapping
 * tick, or the leader lock held by another replica — so the retention
 * sweeper sees a quiet no-op pass instead of a failure. */
export function emptyRetentionReport(): RetentionReport {
  return {
    gitStageLogsDeleted: 0,
    logsDeleted: 0,
    d1OpsDeleted: 0,
    cellOpsDeleted: 0,
    expiredD1OpsDeleted: 0,
    expiredCellOpsDeleted: 0,
    browserRunTokensScrubbed: 0,
    resourceHistoryDeleted: 0,
    metricsDeleted: 0,
    assetManifestsDeleted: 0,
    assetObjectsDeleted: 0,
    orphanedAssetManifestFilesDeleted: 0,
    orphanedAssetObjectFilesDeleted: 0,
    browserArtifactsDeleted: 0,
    d1TransferArtifactsDeleted: 0,
    containerUploadsDeleted: 0,
    containerUploadObjectsDeleted: 0,
    publicationsDeleted: 0,
    publicationsTruncated: false,
    versionsDeleted: 0,
    bundleObjectsDeleted: 0,
    gitDeploymentsDeleted: 0,
    gitWebhookDeliveriesDeleted: 0,
    d1QueryBucketsDeleted: 0,
    d1QueryShapesDeleted: 0,
    truncated: false,
    truncatedTables: [],
    auditEventsDeleted: 0,
    trafficMinuteDeleted: 0,
    trafficDayDeleted: 0,
    buildImagesDeleted: 0,
    buildImagesAlreadyGone: 0,
    buildImageDeleteFailures: 0,
    imageBuildsDeleted: 0,
    buildStageLogsDeleted: 0,
    oauthClientsDeleted: 0,
    eventsDeleted: 0,
  }
}

/**
 * Audit events are append-only (a trigger rejects UPDATE/DELETE); the sweep is
 * the one sanctioned deleter and unlocks it per transaction via a local GUC.
 */
export async function pruneAuditEventsBatched(
  pool: Pool,
  days: number,
  opts: BatchedDeleteOptions = {}
): Promise<BatchedDeleteResult> {
  if (days <= 0) return { deleted: 0, truncated: false }
  const { batchSize, deadline, now } = resolveBatchedDeleteOptions(opts)
  let deleted = 0
  for (;;) {
    const client = await pool.connect()
    let count: number
    try {
      await client.query('begin')
      await client.query("select set_config('openflare.audit_prune', 'on', true)")
      const res = await client.query(
        `delete from plane_audit_events where id in (
           select id from plane_audit_events
            where occurred_at < now() - ($1::int * interval '1 day')
            order by id limit $2
         )`,
        [days, batchSize]
      )
      await client.query('commit')
      count = res.rowCount ?? 0
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    deleted += count
    if (count < batchSize) break
    if (now() >= deadline) return { deleted, truncated: true }
  }
  return { deleted, truncated: false }
}

/** Back-compatible wrapper: callers that only need the count keep getting it. */
export async function pruneAuditEvents(
  pool: Pool,
  days: number,
  opts: BatchedDeleteOptions = {}
): Promise<number> {
  return (await pruneAuditEventsBatched(pool, days, opts)).deleted
}

export interface D1QueryInsightsPruneResult {
  bucketsDeleted: number
  shapesDeleted: number
  bucketsTruncated: boolean
  shapesTruncated: boolean
  truncated: boolean
}

/** Query Insights is operationally useful for the 7d product window. Keep a
 * one-day finalization/clock-skew margin, then delete minute rows and orphan
 * shape text independently of the ops-log retention setting. Both deletes are
 * batched under the same time budget as every other retention table, so a
 * heavy install cannot produce one long transaction / large WAL burst here.
 * The orphan-shape pass runs after the bucket pass, which is what makes
 * shapes orphans. */
export async function pruneD1QueryInsights(
  pool: Pool,
  opts: BatchedDeleteOptions = {}
): Promise<D1QueryInsightsPruneResult> {
  const buckets = await deleteBatched(
    pool,
    (limit) => ({
      text: `delete from plane_d1_query_shape_buckets
        where (cell_id, database_id, query_hash, source, bucket_start_ms) in (
          select cell_id, database_id, query_hash, source, bucket_start_ms
            from plane_d1_query_shape_buckets
           where bucket_start_ms < floor(extract(epoch from now() - interval '8 days') * 1000)::bigint
           order by cell_id, database_id, query_hash, source, bucket_start_ms
           limit $1)`,
      values: [limit],
    }),
    opts
  )
  const shapes = await deleteBatched(
    pool,
    (limit) => ({
      text: `delete from plane_d1_query_shapes
        where (database_id, query_hash) in (
          select s.database_id, s.query_hash
            from plane_d1_query_shapes s
           where not exists (
             select 1 from plane_d1_query_shape_buckets b
              where b.database_id = s.database_id and b.query_hash = s.query_hash)
           order by s.database_id, s.query_hash
           limit $1)`,
      values: [limit],
    }),
    opts
  )
  return {
    bucketsDeleted: buckets.deleted,
    shapesDeleted: shapes.deleted,
    bucketsTruncated: buckets.truncated,
    shapesTruncated: shapes.truncated,
    truncated: buckets.truncated || shapes.truncated,
  }
}

/**
 * One counter point per table that hit its budget on a pass. `table` labels
 * come only from the fixed set pruneRetention pushes, so series stay bounded.
 * Emitted through the same best-effort sink as the container-upload points.
 */
export function retentionTruncatedPoints(
  truncatedTables: readonly string[],
  nowMs: number
): Point[] {
  return truncatedTables.map((table) => ({
    metric: 'plane_retention_truncated_total',
    kind: 'counter',
    labels: { cell: 'plane', table },
    ts: nowMs,
    value: 1,
  }))
}

/**
 * One pass at a time per process. The scheduled sweeper and the manual prune
 * endpoint share it, so the unbounded pre-budget deletes and the batched
 * passes never compete for the same rows and locks. A caller whose `key`
 * (the effective retention config) matches the pass in flight joins it and
 * reports its result. A caller with a different key waits for that pass to
 * settle and then runs its own, so a manual prune with tighter windows is
 * never silently answered with the scheduled sweep's report. Callers that
 * arrive after the pass settled start a fresh one.
 */
export function createSingleFlightPass(): <T>(key: string, pass: () => Promise<T>) => Promise<T> {
  let running: { key: string; settled: Promise<unknown> } | null = null
  const run = <T>(key: string, pass: () => Promise<T>): Promise<T> => {
    const current = running
    if (current) {
      if (current.key === key) return current.settled as Promise<T>
      const ignore = (): void => undefined
      return current.settled.then(ignore, ignore).then(() => run(key, pass))
    }
    const entry: { key: string; settled: Promise<unknown> } = { key, settled: Promise.resolve() }
    const settled = Promise.resolve()
      .then(pass)
      .finally(() => {
        if (running === entry) running = null
      })
    entry.settled = settled
    running = entry
    return settled
  }
  return run
}

const runRetentionPass = createSingleFlightPass()

/** Delete rows outside the configured windows. Pending ops are never touched. */
export async function pruneRetention(
  pool: Pool,
  store: OfControlStore,
  cfg: RetentionConfig,
  assets?: AssetStore,
  browserArtifacts?: BrowserRunArtifactStore,
  d1TransferArtifacts?: D1TransferArtifactStore,
  containerUploads?: ContainerUploadStore,
  options: {
    metrics?: ImageBuildMetricsSink
    bundleStore?: BundleStore
    /** First-party build-registry tag GC deps; absent: only build-row retention runs. */
    buildImages?: BuildImageGcDeps
    /** SQLite log store for durable worker-log purge retries; absent leaves
     * queued purges for a sweep that can also clean the logstore. */
    logstore?: Pick<LogStore, 'deleteWorkerRows'>
  } = {}
): Promise<RetentionReport> {
  return runRetentionPass(JSON.stringify(cfg), () =>
    pruneRetentionPass(
      pool,
      store,
      cfg,
      assets,
      browserArtifacts,
      d1TransferArtifacts,
      containerUploads,
      options
    )
  )
}

async function pruneRetentionPass(
  pool: Pool,
  store: OfControlStore,
  cfg: RetentionConfig,
  assets?: AssetStore,
  browserArtifacts?: BrowserRunArtifactStore,
  d1TransferArtifacts?: D1TransferArtifactStore,
  containerUploads?: ContainerUploadStore,
  options: {
    metrics?: ImageBuildMetricsSink
    bundleStore?: BundleStore
    /** First-party build-registry tag GC deps; absent: only build-row retention runs. */
    buildImages?: BuildImageGcDeps
    logstore?: Pick<LogStore, 'deleteWorkerRows'>
  } = {}
): Promise<RetentionReport> {
  // Per-table time budget: one hot table hitting its budget reports truncated
  // and the pass moves on, so logs cannot starve the ops/audit/traffic steps
  // (in particular the traffic-day rollup below) indefinitely.
  const batched: BatchedDeleteOptions = {
    budgetMs: cfg.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
  }
  const truncatedTables: string[] = []
  const noteTruncated = (label: string, result: BatchedDeleteResult): number => {
    if (result.truncated) truncatedTables.push(label)
    return result.deleted
  }
  await pool.query('delete from plane_r2_mounts where temporary_until<=now()')
  // Dead console sessions carry no audit value of their own (sign-in,
  // sign-out and revocation are audit events); keep them 30 days so the
  // sessions list can still explain a recent forced sign-out.
  await pool.query(
    `delete from plane_console_sessions
      where coalesce(revoked_at, least(expires_at, idle_expires_at)) < now() - interval '30 days'`
  )
  // An abandoned TOTP enrollment (never confirmed) stops being usable after
  // ten minutes; drop its sealed secret a day later.
  await pool.query(
    `delete from plane_mfa_totp where confirmed_at is null and created_at < now() - interval '1 day'`
  )
  // WebAuthn challenges live five minutes; one never answered is dead.
  await pool.query(`delete from plane_mfa_challenges where expires_at < now() - interval '1 hour'`)
  await pool.query(
    `delete from plane_passkey_sign_in_challenges where expires_at < now() - interval '1 hour'`
  )
  // Attempt counters only matter while a window or lock is open, except the
  // principal-wide strikes, which stay until a successful check or a reset.
  await pool.query(
    `delete from plane_mfa_attempts
      where coalesce(locked_until, last_failure_at) < now() - interval '1 day'
        and (bucket <> '*' or strikes = 0)`
  )
  const d1Insights = await pruneD1QueryInsights(pool, batched)
  if (d1Insights.bucketsTruncated) truncatedTables.push('plane_d1_query_shape_buckets')
  if (d1Insights.shapesTruncated) truncatedTables.push('plane_d1_query_shapes')
  // OAuth rows are useful audit state after expiry/revocation, but the sealed
  // delegated management credential is not. Clear it independently of the
  // configured retention windows; grant rows themselves remain inspectable.
  await pool.query(
    `update plane_oauth_authorization_codes set principal_credential=null
     where principal_credential is not null and (used_at is not null or expires_at<=now())`
  )
  await pool.query(
    `update plane_oauth_tokens set principal_credential=null
     where principal_credential is not null and (revoked_at is not null or refresh_token_expires_at<=now())`
  )
  // Dynamically registered clients that were never authorized carry an
  // expiry (stamped at registration, cleared when a code is issued); delete
  // the expired ones here. A client with any code or token row is used and
  // is kept even if a stale expiry survived, matching resolveClient.
  const oauthClientsDeleted = noteTruncated(
    'plane_oauth_clients',
    await deleteBatched(
      pool,
      (limit) => ({
        // Predicates repeated as direct quals (see the registration path):
        // a row locked by a concurrent approval is rechecked after the wait
        // and skipped once its expiry has been cleared.
        text: `delete from plane_oauth_clients c
         where c.client_id in (
           select c2.client_id from plane_oauth_clients c2
            where c2.expires_at is not null and c2.expires_at <= now()
              and not exists (select 1 from plane_oauth_tokens t where t.client_id = c2.client_id)
              and not exists (select 1 from plane_oauth_authorization_codes a where a.client_id = c2.client_id)
            order by c2.expires_at limit $1)
            and c.expires_at is not null and c.expires_at <= now()
            and not exists (select 1 from plane_oauth_tokens t where t.client_id = c.client_id)
            and not exists (select 1 from plane_oauth_authorization_codes a where a.client_id = c.client_id)`,
        values: [limit],
      }),
      batched
    )
  )
  // Browser Run ops carry the runner bearer token so the loopback cell can
  // call tenant ingress. Terminal rows lose it on ACK; a PENDING row keeps it
  // only until its dispatch deadline. Scrub independently of the configured
  // ops window so an unacknowledged op cannot retain the secret for days.
  const browserRunTokensScrubbed =
    (
      await pool.query(
        `update plane_cell_ops set payload = payload - 'token'
          where kind='BROWSER_RUN' and payload ? 'token'
            and (status <> 'PENDING' or (expires_at is not null and expires_at <= now()))`
      )
    ).rowCount ?? 0
  let gitStageLogsDeleted = 0
  let logsDeleted = 0
  if (cfg.logRetentionDays > 0) {
    gitStageLogsDeleted = noteTruncated(
      'plane_git_stage_logs',
      await deleteBatched(
        pool,
        (limit) => ({
          text: `delete from plane_git_stage_logs where (deployment_id,attempt,stage) in (
        select deployment_id,attempt,stage from plane_git_stage_logs where created_at < now()-($1::int*interval '1 day') order by created_at limit $2)`,
          values: [cfg.logRetentionDays, limit],
        }),
        batched
      )
    )
    logsDeleted = noteTruncated(
      'plane_logs',
      await deleteBatched(
        pool,
        (limit) => ({
          text: `delete from plane_logs where id in (
               select id from plane_logs
                where created_at < now() - ($1::int * interval '1 day')
                order by id limit $2
             )`,
          values: [cfg.logRetentionDays, limit],
        }),
        batched
      )
    )
  }
  let d1OpsDeleted = 0
  if (cfg.opsRetentionDays > 0) {
    d1OpsDeleted = noteTruncated(
      'plane_d1_ops',
      await deleteBatched(
        pool,
        (limit) => ({
          text: `delete from plane_d1_ops where id in (
               select o.id from plane_d1_ops o
                where o.status <> 'PENDING'
                  and o.created_at < now() - ($1::int * interval '1 day')
                  and not exists (
                    select 1 from plane_d1_takeovers t
                     where t.state in ('PENDING','RUNNING')
                       and (t.takeover_id=o.takeover_id or t.op_id=o.id)
                  )
                order by o.seq limit $2
             )`,
          values: [cfg.opsRetentionDays, limit],
        }),
        batched
      )
    )
  }
  let cellOpsDeleted = 0
  if (cfg.opsRetentionDays > 0) {
    cellOpsDeleted = noteTruncated(
      'plane_cell_ops',
      await deleteBatched(
        pool,
        (limit) => ({
          text: `delete from plane_cell_ops where id in (
               select id from plane_cell_ops
                where status <> 'PENDING'
                  and created_at < now() - ($1::int * interval '1 day')
                order by seq limit $2
             )`,
          values: [cfg.opsRetentionDays, limit],
        }),
        batched
      )
    )
  }
  // Expired PENDING ops normally can never be dispatched. Keep a one-day
  // grace for a late ACK, then reclaim them independently of the terminal-op
  // window. Ops in an active D1 takeover chain are the D1 exception on both
  // paths: their results are the evidence reconciliation uses, and a delivered
  // expired TAKEOVER can still be replayed or resumed by the target. A
  // delivered confirmed Durable Object pre-deploy restore is the generic-cell
  // exception: it stays redeliverable after expiry so the controller can
  // replay a journaled outcome, and deleting it would reopen the duplicate
  // restore window while the host outcome is still unknown.
  const expiredD1OpsDeleted =
    cfg.opsRetentionDays > 0
      ? noteTruncated(
          'plane_d1_ops_expired_pending',
          await deleteBatched(
            pool,
            (limit) => ({
              text: `delete from plane_d1_ops where id in (
                   select o.id from plane_d1_ops o
                    where o.status='PENDING'
                      and o.expires_at is not null
                      and o.expires_at < now() - interval '1 day'
                      and not exists (
                        select 1 from plane_d1_takeovers t
                         where t.state in ('PENDING','RUNNING')
                           and (t.takeover_id=o.takeover_id or t.op_id=o.id)
                      )
                    order by o.seq limit $1
                 )`,
              values: [limit],
            }),
            batched
          )
        )
      : 0
  const expiredCellOpsDeleted =
    cfg.opsRetentionDays > 0
      ? noteTruncated(
          'plane_cell_ops_expired_pending',
          await deleteBatched(
            pool,
            (limit) => ({
              text: `delete from plane_cell_ops where id in (
                   select id from plane_cell_ops
                    where status='PENDING'
                      and expires_at is not null
                      and expires_at < now() - interval '1 day'
                      and not (delivered_at is not null and ${DO_PRE_DEPLOY_CONFIRMED_RESTORE_SQL})
                    order by seq limit $1
                 )`,
              values: [limit],
            }),
            batched
          )
        )
      : 0
  const publications = await store.pruneTerminalPublications({
    keepPerCell: cfg.keepPerCell,
    batchSize: 500,
    maxRows: 5_000,
    deadlineMs: 30_000,
  })
  if (publications.truncated) truncatedTables.push('plane_publications')
  // Version rows and their content-addressed bundles share one live set:
  // versions first, then registry/bytes. A publication that survived the
  // publication prune still authorizes a cell bundle fetch
  // (internal/cellRoutes.ts), so bundle GC reads the remaining envelopes.
  const versions = await pruneVersionHistory(
    pool,
    options.bundleStore,
    { keepPerWorker: cfg.versionKeep, retentionDays: cfg.bundleRetentionDays },
    batched
  )
  if (versions.versionsTruncated) truncatedTables.push('plane_versions')
  if (versions.bundleObjectsTruncated) truncatedTables.push('plane_bundle_objects')
  // Git jobs cascade their events and stage logs; webhook receipts back the
  // redelivery idempotency key, so their window is independent.
  const git = await pruneGitHistory(
    pool,
    {
      deploymentKeep: cfg.gitDeploymentKeep,
      deploymentRetentionDays: cfg.gitDeploymentRetentionDays,
      webhookRetentionDays: cfg.gitWebhookRetentionDays,
      webhookIgnoredRetentionDays: cfg.gitWebhookIgnoredRetentionDays,
    },
    batched
  )
  if (git.gitDeploymentsTruncated) truncatedTables.push('plane_git_deployments')
  if (git.gitWebhookDeliveriesTruncated) truncatedTables.push('plane_git_webhook_deliveries')
  noteTruncated(
    'plane_security_counts',
    await deleteBatched(
      pool,
      (limit) => ({
        text: `delete from plane_security_counts where ctid in (
      select ctid from plane_security_counts where bucket < now()-interval '7 days'
      order by bucket limit $1)`,
        values: [limit],
      }),
      batched
    )
  )
  noteTruncated(
    'plane_security_events',
    await deleteBatched(
      pool,
      (limit) => ({
        text: `delete from plane_security_events where ctid in (
      select ctid from plane_security_events where observed_at < now()-interval '7 days'
      order by observed_at limit $1)`,
        values: [limit],
      }),
      batched
    )
  )
  const auditEventsDeleted = noteTruncated(
    'plane_audit_events',
    await pruneAuditEventsBatched(
      pool,
      cfg.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS,
      batched
    )
  )
  const eventsDeleted = noteTruncated('plane_events', await prunePlaneEvents(pool, batched))
  // Finish indexing pre-upgrade publications before asset retention reads the
  // side table, so fewer rows take its envelope fallback.
  const assetBackfill = await backfillPublicationAssets(pool, {
    budgetMs: cfg.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
  })
  if (!assetBackfill.done) truncatedTables.push('plane_publication_assets')
  const assetsResult = assets
    ? await pruneAssets(pool, assets, cfg.assetRetentionDays)
    : {
        manifestsDeleted: 0,
        objectsDeleted: 0,
        orphanedManifestFilesDeleted: 0,
        orphanedObjectFilesDeleted: 0,
      }
  const browserArtifactsDeleted = browserArtifacts
    ? await pruneBrowserRunArtifacts(pool, browserArtifacts)
    : 0
  // Expired Durable Object export rows go first so their bytes are
  // orphans in the same transfer-artifact sweep.
  if (d1TransferArtifacts) await expireDoExportArtifacts(pool)
  const d1TransferArtifactsDeleted = d1TransferArtifacts
    ? await pruneD1TransferArtifacts(pool, d1TransferArtifacts)
    : 0
  // Roll up the finished UTC day before retention can prune its minutes, then
  // drop traffic data outside the configured windows. When another process
  // holds the rollup lock this pass skips the traffic prune entirely: deleting
  // minute buckets while that rollup is mid-flight could lose rows it still
  // needs to read, and the next pass retries both steps together.
  const rollup = await rollupTrafficDay(pool)
  const traffic = rollup.skipped
    ? { minuteDeleted: 0, dayDeleted: 0, truncated: false, truncatedTables: [] as string[] }
    : await pruneTraffic(
        pool,
        cfg.trafficMinuteHours ?? DEFAULT_TRAFFIC_MINUTE_HOURS,
        cfg.trafficDayDays ?? DEFAULT_TRAFFIC_DAY_DAYS,
        batched
      )
  for (const table of traffic.truncatedTables) truncatedTables.push(table)
  const containerUploadsResult = containerUploads
    ? await pruneContainerUploads(pool, containerUploads)
    : { expiredUploads: 0, objectsDeleted: 0, expiredByCell: {} }
  // Build-image tag GC (§12.2) runs before terminal build-row retention
  // (§12.3) inside pruneBuildImages: the tag pass reads succeeded build
  // rows that the row pass may then delete. Without registry settings the
  // tag pass is skipped and only rows are pruned.
  const buildImages = await pruneBuildImages(
    pool,
    {
      keep: cfg.buildImageKeep ?? DEFAULT_BUILD_IMAGE_KEEP,
      retentionDays: cfg.buildRetentionDays ?? DEFAULT_BUILD_RETENTION_DAYS,
    },
    options.buildImages,
    batched
  )
  if (buildImages.truncated) truncatedTables.push('plane_image_builds')
  // Queued worker-log purges are repair work, not retention-policy decisions:
  // they run even when log retention is disabled and always use both stores.
  // A purge that keeps failing fails the pass, but not before the metrics of
  // the steps that already finished are emitted.
  try {
    if (options.logstore) {
      const queuedPurges = await retryQueuedWorkerLogPurges(
        { pool, logstore: options.logstore },
        batched
      )
      if (queuedPurges.truncated) truncatedTables.push('plane_worker_log_deletions')
    }
  } finally {
    emitImageBuildMetrics(
      options.metrics,
      imageBuildUploadsExpiredByCellPoints(containerUploadsResult.expiredByCell, Date.now())
    )
    emitImageBuildMetrics(options.metrics, retentionTruncatedPoints(truncatedTables, Date.now()))
  }
  return {
    logsDeleted,
    gitStageLogsDeleted,
    d1OpsDeleted,
    cellOpsDeleted,
    expiredD1OpsDeleted,
    expiredCellOpsDeleted,
    browserRunTokensScrubbed,
    // Metrics now live in the sqlite store; the fields stay for API shape.
    metricsDeleted: 0,
    resourceHistoryDeleted: 0,
    assetManifestsDeleted: assetsResult.manifestsDeleted,
    assetObjectsDeleted: assetsResult.objectsDeleted,
    orphanedAssetManifestFilesDeleted: assetsResult.orphanedManifestFilesDeleted,
    orphanedAssetObjectFilesDeleted: assetsResult.orphanedObjectFilesDeleted,
    browserArtifactsDeleted,
    d1TransferArtifactsDeleted,
    containerUploadsDeleted: containerUploadsResult.expiredUploads,
    containerUploadObjectsDeleted: containerUploadsResult.objectsDeleted,
    publicationsDeleted: publications.deletedRows,
    publicationsTruncated: publications.truncated,
    versionsDeleted: versions.versionsDeleted,
    bundleObjectsDeleted: versions.bundleObjectsDeleted,
    gitDeploymentsDeleted: git.gitDeploymentsDeleted,
    gitWebhookDeliveriesDeleted: git.gitWebhookDeliveriesDeleted,
    d1QueryBucketsDeleted: d1Insights.bucketsDeleted,
    d1QueryShapesDeleted: d1Insights.shapesDeleted,
    truncated: truncatedTables.length > 0,
    truncatedTables,
    auditEventsDeleted,
    trafficMinuteDeleted: traffic.minuteDeleted,
    trafficDayDeleted: traffic.dayDeleted,
    buildImagesDeleted: buildImages.buildImagesDeleted,
    buildImagesAlreadyGone: buildImages.buildImagesAlreadyGone,
    buildImageDeleteFailures: buildImages.buildImageDeleteFailures,
    imageBuildsDeleted: buildImages.imageBuildsDeleted,
    buildStageLogsDeleted: buildImages.buildStageLogsDeleted,
    oauthClientsDeleted,
    eventsDeleted,
  }
}

export interface RetentionSweeperOptions {
  /** One retention pass (the caller binds pool/store/config in main). */
  run: () => Promise<RetentionReport>
  /** Periodic interval; 0 disables automatic sweeps (no boot pass either). */
  intervalMs: number
  /** Delay before the first (boot) pass. Default DEFAULT_RETENTION_BOOT_DELAY_MS. */
  bootDelayMs?: number
  log?: (level: 'info' | 'warn', message: string, details: object) => void
  reportError?: (error: unknown) => void
}

export interface RetentionSweeper {
  /** Run one pass now (or join the pass already in flight); resolves undefined after stop/failure. */
  runOnce(): Promise<RetentionReport | undefined>
  stop(): void
}

/**
 * Run one sweep shortly after boot and then every `intervalMs`.
 *
 * The boot pass matters as much as the interval: a plane that restarts (or
 * crash-loops) more often than the sweep interval previously never pruned
 * anything and never computed the daily traffic rollup. The first pass is
 * deferred by `bootDelayMs` (like the TLS/notification loops) so boot-time
 * warmup is not competing with deletes. Passes never overlap; a failed pass
 * is reported and the next one still runs; a pass that hits a table budget
 * is logged at warn with the backlog (`truncatedTables`) so an operator can
 * see ingest is outrunning pruning.
 */
export function startRetentionSweeper(opts: RetentionSweeperOptions): RetentionSweeper {
  const log =
    opts.log ??
    ((level: 'info' | 'warn', message: string, details: object) =>
      logPlaneEvent(level, message, { details: details as Record<string, unknown> }))
  let running: Promise<RetentionReport | undefined> | null = null
  let stopped = false
  const tick = (): Promise<RetentionReport | undefined> => {
    if (running) return running
    if (stopped) return Promise.resolve(undefined)
    running = runWithJobContext('retention-sweep', async () => {
      try {
        const report = await opts.run()
        const totalDeleted = Object.values(report).reduce<number>(
          (sum, value) => sum + (typeof value === 'number' ? value : 0),
          0
        )
        if (report.truncated || totalDeleted > 0) {
          log(report.truncated ? 'warn' : 'info', 'retention sweep', report)
        }
        return report
      } catch (error) {
        if (opts.reportError) opts.reportError(error)
        else {
          log('warn', 'retention sweep failed', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
        return undefined
      }
    }).finally(() => {
      running = null
    })
    return running
  }
  let bootTimer: NodeJS.Timeout | null = null
  let intervalTimer: NodeJS.Timeout | null = null
  if (opts.intervalMs > 0) {
    const bootDelayMs = opts.bootDelayMs ?? DEFAULT_RETENTION_BOOT_DELAY_MS
    bootTimer = setTimeout(
      () => void tick(),
      Number.isFinite(bootDelayMs) && bootDelayMs > 0 ? bootDelayMs : 0
    )
    bootTimer.unref()
    intervalTimer = setInterval(() => void tick(), opts.intervalMs)
    intervalTimer.unref()
  }
  return {
    runOnce: tick,
    stop() {
      stopped = true
      if (bootTimer) clearTimeout(bootTimer)
      if (intervalTimer) clearInterval(intervalTimer)
      bootTimer = null
      intervalTimer = null
    },
  }
}
