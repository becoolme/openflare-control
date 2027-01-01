import { randomUUID } from 'node:crypto'
import { isR2DataScope } from './r2Scope.js'

/** The subset of a pg client this observer needs; tests can pass a fake. */
export interface ObservationQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

export interface R2ObservationReport {
  enqueued: number
  scanned: number
  /** Buckets whose stored identity the cell runtime cannot address. */
  unsupported: number
  /** Stale buckets held back by a failed scan that is not due yet. */
  suppressed: number
}

export interface R2ObservationOptions {
  /** A completed observation younger than this is reused. */
  staleMs: number
  /** Upper bound for one pass, keeping a large catalog from flooding cells. */
  limit?: number
  now?: number
  /**
   * When this plane process started. An authentication or scope failure on a
   * non-mounted bucket is retried after a restart, because deployment
   * credentials are only changed by a new process.
   */
  processStartedAtMs?: number
}

/** Module load is close enough to process start to re-arm default-backend
 * credential failures on a restart. */
const OBSERVER_STARTED_AT_MS = Date.now()

interface R2Candidate {
  cell_id: string
  bucket_id: string
  team_id: string
  mounted: boolean
  mount_checked_at: unknown
  last_status: string | null
  last_error: string | null
  last_created_at: unknown
}

export interface R2StatsObservationState {
  status: string
  error: string | null
  createdAtMs: number
  mounted: boolean
  mountCheckedAtMs: number | null
}

export interface R2ObservationGate {
  now: number
  staleMs: number
  processStartedAtMs: number
}

/**
 * Failures that cannot heal by retrying the same request. `R2_PROVIDER_AUTH`
 * needs a credential change, while an invalid scope is a plane or legacy
 * identity bug; retrying either only grows the op table. `R2_PROVIDER_*`
 * availability errors and expired dispatches stay retryable.
 */
export function isPermanentR2StatsFailure(error: string | null): boolean {
  return (
    error !== null &&
    /^(?:R2_PROVIDER_AUTH|invalid bucket scope|invalid mount id|invalid mount probe|malformed payload|R2_INVALID_OPTIONS)(?::|$)/.test(
      error
    )
  )
}

function timeMs(value: unknown): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string' || typeof value === 'number') return new Date(value).getTime()
  return Number.NaN
}

/**
 * Whether a bucket needs another periodic scan. A permanent failure re-arms
 * only after the configuration it depends on changes: a mount probe after the
 * failure for mounted buckets, or a plane restart for the deployment default.
 */
export function shouldObserveR2Stats(
  last: R2StatsObservationState | null,
  gate: R2ObservationGate
): boolean {
  if (!last) return true
  if (!Number.isFinite(last.createdAtMs)) return true
  if (last.status !== 'FAILED' || !isPermanentR2StatsFailure(last.error)) {
    return gate.now - last.createdAtMs >= gate.staleMs
  }
  if (last.mounted) {
    return last.mountCheckedAtMs !== null && last.mountCheckedAtMs > last.createdAtMs
  }
  return gate.processStartedAtMs > last.createdAtMs
}

/**
 * Enqueue the existing bounded `R2_STATS` cell op for buckets whose last
 * completed observation is stale or missing. This is the periodic source of
 * the R2 size shown next to bindings; page loads only read the result and
 * never scan a bucket. Pending and fresh observations are skipped, so
 * overlapping passes or concurrent refreshes coalesce.
 *
 * A failed scan is retried only when it can plausibly succeed. Permanent
 * provider or identity failures stay suppressed until their configuration
 * changes, and the caller's ack path keeps at most one failure row per bucket
 * so a long outage cannot grow the op table without bound.
 */
export async function observeR2StatsOnce(
  db: ObservationQueryable,
  options: R2ObservationOptions
): Promise<R2ObservationReport> {
  const staleMs = Math.max(1, Math.trunc(options.staleMs))
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 200), 1), 1000)
  const now = options.now ?? Date.now()
  const processStartedAtMs = options.processStartedAtMs ?? OBSERVER_STARTED_AT_MS
  const candidates = await db.query(
    `select b.cluster_id as cell_id, b.bucket_id, b.team_id,
            m.bucket_id is not null as mounted, m.checked_at as mount_checked_at,
            last.status as last_status, last.error as last_error,
            last.created_at as last_created_at
       from plane_r2_buckets b
       join plane_cells c on c.cell_id=b.cluster_id
       left join plane_r2_mounts m using(bucket_id)
       left join lateral (
         select o.status, o.error, o.created_at
           from plane_cell_ops o
          where o.cell_id=b.cluster_id and o.resource_key=b.bucket_id and o.kind='R2_STATS'
          order by o.seq desc limit 1
       ) last on true
      where c.capabilities @> '{"r2": true}'::jsonb
        and b.team_id ~ '^[A-Za-z0-9_-]{1,191}$'
        and (
          b.bucket_id ~ '^of-[A-Za-z0-9_-]{1,125}$'
          or b.bucket_id ~ '^ofp-[0-9a-fA-F]{26}$'
          or b.bucket_id ~ '^ofp_probe_[0-9a-fA-F]{26}$'
        )
        and (m.bucket_id is null or (m.initialized and m.detach_op is null))
        -- Unsupported identities and permanently failing buckets are filtered
        -- here so the scan limit is spent on work that can actually progress.
        and not coalesce(
          last.status='FAILED'
          and last.error ~ '^(R2_PROVIDER_AUTH|invalid bucket scope|invalid mount id|invalid mount probe|malformed payload|R2_INVALID_OPTIONS)(:|$)'
          and (
            (m.bucket_id is not null and (m.checked_at is null or m.checked_at <= last.created_at))
            or (m.bucket_id is null and to_timestamp($3::double precision/1000) <= last.created_at)
          ),
          false
        )
        and not exists (
          select 1 from plane_cell_ops o
           where o.cell_id=b.cluster_id and o.resource_key=b.bucket_id and o.kind='R2_STATS'
             and (
               (o.status='PENDING' and (o.expires_at is null or o.expires_at > now()))
               or (o.status='DONE' and o.created_at > to_timestamp($1::double precision/1000))
             )
        )
      order by b.created_at, b.bucket_id
      limit $2`,
    [now - staleMs, limit, processStartedAtMs]
  )
  let enqueued = 0
  let unsupported = 0
  let suppressed = 0
  for (const row of candidates.rows as unknown as R2Candidate[]) {
    const cellId = String(row.cell_id)
    const bucketId = String(row.bucket_id)
    const teamId = String(row.team_id)
    if (!isR2DataScope(teamId, bucketId)) {
      unsupported++
      continue
    }
    const last = row.last_status
      ? {
          status: row.last_status,
          error: row.last_error,
          createdAtMs: timeMs(row.last_created_at),
          mounted: row.mounted === true,
          mountCheckedAtMs: row.mount_checked_at == null ? null : timeMs(row.mount_checked_at),
        }
      : null
    if (!shouldObserveR2Stats(last, { now, staleMs, processStartedAtMs })) {
      suppressed++
      continue
    }
    const inserted = await db.query(
      `insert into plane_cell_ops
         (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id,
          submitter_kind, submitter_id, submitter_label)
       values ($1,$2,'',$3,'R2_STATS',$4,now()+interval '30 seconds',$5,
               'system','r2-stats-observation','R2 stats observation')
       on conflict (id) do nothing`,
      [randomUUID(), cellId, bucketId, { tenantId: teamId, bucketId }, teamId]
    )
    if ((inserted as { rowCount?: number }).rowCount !== 0) enqueued++
  }
  return { scanned: candidates.rows.length, enqueued, unsupported, suppressed }
}
