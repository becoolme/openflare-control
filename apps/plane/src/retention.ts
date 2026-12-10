/**
 * Retention policy for operator-visible data. Deployment decides how long the
 * plane keeps logs (the source of request/error metrics), terminal D1/cell ops
 * (the source of op stats) and publication history.
 *
 *   PLANE_LOG_RETENTION_DAYS=7       # 0 = keep forever
 *   PLANE_OPS_RETENTION_DAYS=30      # terminal ops only; pending is never deleted
 *   PLANE_METRICS_RETENTION_DAYS=14  # DEPRECATED, ignored: see PLANE_METRICS_<BUCKET>_* in metrics/config.ts
 *   PLANE_ASSET_RETENTION_DAYS=7     # unreferenced asset manifests/objects
 *   PLANE_PUBLICATION_KEEP=20        # rows per cell (existing prune semantics)
 *   PLANE_AUDIT_RETENTION_DAYS=365   # audit log (plane_audit_events); 0 = keep forever
 *   PLANE_RETENTION_SWEEP_MS=21600000
 */
import type { Pool } from 'pg'
import type { OfControlStore } from 'openflare-control'
import type { AssetStore } from './assetStore.js'
import { pruneAssets } from './assetRetention.js'
import { pruneBrowserRunArtifacts, type BrowserRunArtifactStore } from './browserRunArtifacts.js'
import { pruneD1TransferArtifacts, type D1TransferArtifactStore } from './d1TransferArtifacts.js'
import { pruneTraffic, rollupTrafficDay } from './traffic/store.js'
import { pruneContainerUploads, type ContainerUploadStore } from './containerUploadStore.js'
import {
  emitImageBuildMetrics,
  imageBuildUploadsExpiredByCellPoints,
  type ImageBuildMetricsSink,
} from './metrics/imageBuilds.js'

export interface RetentionConfig {
  logRetentionDays: number
  opsRetentionDays: number
  metricsRetentionDays: number
  assetRetentionDays: number
  keepPerCell: number
  sweepMs: number
  /** Audit-log window in days; 0 keeps events forever. Undefined = 365. */
  auditRetentionDays?: number
  /** Per-hostname traffic minute buckets, hours; 0 keeps forever. */
  trafficMinuteHours?: number
  /** Per-hostname traffic daily rollups, days; 0 keeps forever. */
  trafficDayDays?: number
}

export const DEFAULT_AUDIT_RETENTION_DAYS = 365
export const DEFAULT_TRAFFIC_MINUTE_HOURS = 48
export const DEFAULT_TRAFFIC_DAY_DAYS = 400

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
  const sweepMs = int(env.PLANE_RETENTION_SWEEP_MS, 6 * 60 * 60 * 1000)
  const auditRetentionDays = int(env.PLANE_AUDIT_RETENTION_DAYS, DEFAULT_AUDIT_RETENTION_DAYS)
  const trafficMinuteHours = int(env.PLANE_TRAFFIC_MINUTE_HOURS, DEFAULT_TRAFFIC_MINUTE_HOURS)
  const trafficDayDays = int(env.PLANE_TRAFFIC_DAY_DAYS, DEFAULT_TRAFFIC_DAY_DAYS)
  if (logRetentionDays > 365) throw new Error('PLANE_LOG_RETENTION_DAYS must be <= 365')
  if (opsRetentionDays > 3650) throw new Error('PLANE_OPS_RETENTION_DAYS must be <= 3650')
  if (assetRetentionDays > 3650) throw new Error('PLANE_ASSET_RETENTION_DAYS must be <= 3650')
  if (auditRetentionDays > 3650) throw new Error('PLANE_AUDIT_RETENTION_DAYS must be <= 3650')
  if (trafficMinuteHours > 24 * 30) {
    throw new Error('PLANE_TRAFFIC_MINUTE_HOURS must be <= 720')
  }
  if (trafficDayDays > 3650) throw new Error('PLANE_TRAFFIC_DAY_DAYS must be <= 3650')
  if (keepPerCell > 10_000) throw new Error('PLANE_PUBLICATION_KEEP must be <= 10000')
  if (sweepMs !== 0 && sweepMs < 60_000) {
    throw new Error('PLANE_RETENTION_SWEEP_MS must be 0 or >= 60000')
  }
  return {
    logRetentionDays,
    opsRetentionDays,
    metricsRetentionDays,
    assetRetentionDays,
    keepPerCell,
    sweepMs,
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
  browserArtifactsDeleted: number
  d1TransferArtifactsDeleted: number
  containerUploadsDeleted: number
  containerUploadObjectsDeleted: number
  publicationsDeleted: number
  publicationsTruncated: boolean
  auditEventsDeleted: number
  trafficMinuteDeleted: number
  trafficDayDeleted: number
}

async function deleteBatched(
  pool: Pool,
  sql: (limit: number) => { text: string; values: unknown[] }
): Promise<number> {
  let deleted = 0
  for (let round = 0; round < 20; round++) {
    const q = sql(5_000)
    const res = await pool.query(q.text, q.values)
    deleted += res.rowCount ?? 0
    if ((res.rowCount ?? 0) < 5_000) break
  }
  return deleted
}

/**
 * Audit events are append-only (a trigger rejects UPDATE/DELETE); the sweep is
 * the one sanctioned deleter and unlocks it per transaction via a local GUC.
 */
export async function pruneAuditEvents(pool: Pool, days: number): Promise<number> {
  if (days <= 0) return 0
  let deleted = 0
  for (let round = 0; round < 20; round++) {
    const client = await pool.connect()
    let count = 0
    try {
      await client.query('begin')
      await client.query("select set_config('openflare.audit_prune', 'on', true)")
      const res = await client.query(
        `delete from plane_audit_events where id in (
           select id from plane_audit_events
            where occurred_at < now() - ($1::int * interval '1 day')
            order by id limit 5000
         )`,
        [days]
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
    if (count < 5_000) break
  }
  return deleted
}

/** Query Insights is operationally useful for the 7d product window. Keep a
 * one-day finalization/clock-skew margin, then delete minute rows and orphan
 * shape text independently of the ops-log retention setting. */
export async function pruneD1QueryInsights(pool: Pool): Promise<void> {
  await pool.query(
    `delete from plane_d1_query_shape_buckets
      where bucket_start_ms < floor(extract(epoch from now() - interval '8 days') * 1000)::bigint`
  )
  await pool.query(
    `delete from plane_d1_query_shapes s
      where not exists (
        select 1 from plane_d1_query_shape_buckets b
         where b.database_id=s.database_id and b.query_hash=s.query_hash
      )`
  )
}

/** Delete rows outside the configured windows. Pending ops are never touched. */
export async function pruneRetention(
  pool: Pool,
  store: OfControlStore,
  cfg: RetentionConfig,
  assets?: AssetStore,
  browserArtifacts?: BrowserRunArtifactStore,
  d1TransferArtifacts?: D1TransferArtifactStore,
  containerUploads?: ContainerUploadStore,
  options: { metrics?: ImageBuildMetricsSink } = {}
): Promise<RetentionReport> {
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
  // Attempt counters only matter while a window or lock is open, except the
  // principal-wide strikes, which stay until a successful check or a reset.
  await pool.query(
    `delete from plane_mfa_attempts
      where coalesce(locked_until, last_failure_at) < now() - interval '1 day'
        and (bucket <> '*' or strikes = 0)`
  )
  await pruneD1QueryInsights(pool)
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
    gitStageLogsDeleted = await deleteBatched(pool, (limit) => ({
      text: `delete from plane_git_stage_logs where (deployment_id,attempt,stage) in (
        select deployment_id,attempt,stage from plane_git_stage_logs where created_at < now()-($1::int*interval '1 day') order by created_at limit $2)`,
      values: [cfg.logRetentionDays, limit],
    }))
    logsDeleted = await deleteBatched(pool, (limit) => ({
      text: `delete from plane_logs where id in (
               select id from plane_logs
                where created_at < now() - ($1::int * interval '1 day')
                order by id limit $2
             )`,
      values: [cfg.logRetentionDays, limit],
    }))
  }
  let d1OpsDeleted = 0
  if (cfg.opsRetentionDays > 0) {
    d1OpsDeleted = await deleteBatched(pool, (limit) => ({
      text: `delete from plane_d1_ops where id in (
               select id from plane_d1_ops
                where status <> 'PENDING'
                  and created_at < now() - ($1::int * interval '1 day')
                order by seq limit $2
             )`,
      values: [cfg.opsRetentionDays, limit],
    }))
  }
  let cellOpsDeleted = 0
  if (cfg.opsRetentionDays > 0) {
    cellOpsDeleted = await deleteBatched(pool, (limit) => ({
      text: `delete from plane_cell_ops where id in (
               select id from plane_cell_ops
                where status <> 'PENDING'
                  and created_at < now() - ($1::int * interval '1 day')
                order by seq limit $2
             )`,
      values: [cfg.opsRetentionDays, limit],
    }))
  }
  // Expired PENDING ops can never be dispatched. Keep a one-day grace for a
  // late ACK, then reclaim them independently of the terminal-op window.
  const expiredD1OpsDeleted =
    cfg.opsRetentionDays > 0
      ? await deleteBatched(pool, (limit) => ({
          text: `delete from plane_d1_ops where id in (
                   select id from plane_d1_ops
                    where status='PENDING'
                      and expires_at is not null
                      and expires_at < now() - interval '1 day'
                    order by seq limit $1
                 )`,
          values: [limit],
        }))
      : 0
  const expiredCellOpsDeleted =
    cfg.opsRetentionDays > 0
      ? await deleteBatched(pool, (limit) => ({
          text: `delete from plane_cell_ops where id in (
                   select id from plane_cell_ops
                    where status='PENDING'
                      and expires_at is not null
                      and expires_at < now() - interval '1 day'
                    order by seq limit $1
                 )`,
          values: [limit],
        }))
      : 0
  const publications = await store.pruneTerminalPublications({
    keepPerCell: cfg.keepPerCell,
    batchSize: 500,
    maxRows: 5_000,
    deadlineMs: 30_000,
  })
  const auditEventsDeleted = await pruneAuditEvents(
    pool,
    cfg.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS
  )
  const assetsResult = assets
    ? await pruneAssets(pool, assets, cfg.assetRetentionDays)
    : { manifestsDeleted: 0, objectsDeleted: 0 }
  const browserArtifactsDeleted = browserArtifacts
    ? await pruneBrowserRunArtifacts(pool, browserArtifacts)
    : 0
  const d1TransferArtifactsDeleted = d1TransferArtifacts
    ? await pruneD1TransferArtifacts(pool, d1TransferArtifacts)
    : 0
  // Roll up the finished UTC day before retention can prune its minutes, then
  // drop traffic data outside the configured windows.
  await rollupTrafficDay(pool)
  const traffic = await pruneTraffic(
    pool,
    cfg.trafficMinuteHours ?? DEFAULT_TRAFFIC_MINUTE_HOURS,
    cfg.trafficDayDays ?? DEFAULT_TRAFFIC_DAY_DAYS
  )
  const containerUploadsResult = containerUploads
    ? await pruneContainerUploads(pool, containerUploads)
    : { expiredUploads: 0, objectsDeleted: 0, expiredByCell: {} }
  emitImageBuildMetrics(
    options.metrics,
    imageBuildUploadsExpiredByCellPoints(containerUploadsResult.expiredByCell, Date.now())
  )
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
    browserArtifactsDeleted,
    d1TransferArtifactsDeleted,
    containerUploadsDeleted: containerUploadsResult.expiredUploads,
    containerUploadObjectsDeleted: containerUploadsResult.objectsDeleted,
    publicationsDeleted: publications.deletedRows,
    publicationsTruncated: publications.truncated,
    auditEventsDeleted,
    trafficMinuteDeleted: traffic.minuteDeleted,
    trafficDayDeleted: traffic.dayDeleted,
  }
}
