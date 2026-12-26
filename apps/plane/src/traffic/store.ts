/**
 * Storage and read side of per-hostname traffic analytics (issue #355).
 *
 * Minute snapshots are pushed by the cell. A snapshot is the complete state
 * of one host-minute, so every write replaces the bucket rather than adding
 * to it: a retried collection produces the same rows. Daily rollups are
 * recomputed from the (complete) minute buckets of the previous UTC day and
 * overwritten, which keeps retries idempotent too.
 */
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { logPlaneEvent } from '../observability.js'
import type { TrafficReport, TrafficWindow } from './schema.js'
import { sqlFragment } from '../sqlFragment.js'

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000

export const STATUS_CLASSES = ['1xx', '2xx', '3xx', '4xx', '5xx'] as const
export const METHODS = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'OTHER',
] as const

export type StatusClass = (typeof STATUS_CLASSES)[number]
export type Method = (typeof METHODS)[number]
export type Granularity = 'minute' | 'hour' | 'day'

const num = (value: unknown): number => {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value !== '') return Number(value)
  if (typeof value === 'bigint') return Number(value)
  return 0
}

const bool = (value: unknown): boolean => value === true || value === 't'

interface HostSettingRow {
  hostname: string
  project_id: string | null
  top_paths_enabled: unknown
  status: string
  claim_id: string
  traffic_start: Date | string
}

interface HostSetting {
  projectId: string | null
  topPathsEnabled: boolean
  status: string
  claimId: string
  trafficStartMs: number
}

interface HostOwnerRow {
  hostname: string
}

const HOST_OWNER_JOINS = `
  left join plane_workers w on w.id = h.worker_id
  left join plane_containers c on c.container_id = h.container_id
  left join plane_project_environments e
    on e.environment_id = coalesce(w.environment_id, c.environment_id)
`

/** Resolve every cell that legitimately owns a hostname through its
 * worker or container. A hostname absent from plane_hostnames — or whose
 * owner row dangles — cannot be serving anywhere, so a report naming it is
 * forged by construction (#986/#994). */
async function hostOwnerCells(
  client: Pool | PoolClient,
  hostnames: string[]
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>()
  if (hostnames.length === 0) return out
  const { rows } = await client.query(
    `select h.hostname, coalesce(w.cluster_id, c.cluster_id) as cluster_id
       from plane_hostnames h
       ${sqlFragment(HOST_OWNER_JOINS)}
      where h.hostname = any($1::text[])`,
    [hostnames]
  )
  for (const row of rows as { hostname: string; cluster_id: string | null }[]) {
    if (row.cluster_id === null) continue
    const cells = out.get(row.hostname) ?? new Set<string>()
    cells.add(row.cluster_id)
    out.set(row.hostname, cells)
  }
  return out
}

async function hostSettings(
  client: Pool | PoolClient,
  hostnames: string[]
): Promise<Map<string, HostSetting>> {
  if (hostnames.length === 0) return new Map()
  const { rows } = await client.query(
    `select h.hostname, e.project_id as project_id,
            coalesce(s.top_paths_enabled, false) as top_paths_enabled,
            h.status, h.id as claim_id,
            greatest(h.claimed_at, coalesce(h.verified_at, h.claimed_at)) as traffic_start
       from plane_hostnames h
       ${sqlFragment(HOST_OWNER_JOINS)}
       left join plane_traffic_settings s on s.project_id = e.project_id
      where h.hostname = any($1::text[])`,
    [hostnames]
  )
  return new Map(
    (rows as HostSettingRow[]).map((row) => [
      row.hostname,
      {
        projectId: row.project_id ?? null,
        topPathsEnabled: bool(row.top_paths_enabled),
        status: row.status,
        claimId: row.claim_id,
        trafficStartMs: new Date(row.traffic_start).getTime(),
      },
    ])
  )
}

/** Hostnames currently attached to a team (worker or standalone container). */
export async function teamHostnames(
  client: Pool | PoolClient,
  teamId: string,
  limit?: number
): Promise<string[]> {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
    throw new Error('teamHostnames limit must be a positive integer')
  }
  const sql = `select distinct h.hostname as hostname
       from plane_hostnames h
       ${HOST_OWNER_JOINS}
      where coalesce(w.team_id, c.team_id, h.team_id) = $1
      order by h.hostname${limit === undefined ? '' : ' limit $2'}`
  const { rows } = await client.query(sql, limit === undefined ? [teamId] : [teamId, limit])
  return (rows as HostOwnerRow[]).map((row) => row.hostname)
}

async function teamHasHostname(
  client: Pool | PoolClient,
  teamId: string,
  hostname: string
): Promise<boolean> {
  const { rowCount } = await client.query(
    `select 1
       from plane_hostnames h
       ${sqlFragment(HOST_OWNER_JOINS)}
      where coalesce(w.team_id, c.team_id, h.team_id) = $1 and h.hostname = $2
      limit 1`,
    [teamId, hostname]
  )
  return (rowCount ?? 0) > 0
}

/** Delete every stored path dimension for a project. Called when Top Paths
 * is turned off: opting out must delete data, not merely hide it. */
export async function deleteProjectPaths(
  client: Pool | PoolClient,
  projectId: string
): Promise<number> {
  const { rows } = await client.query(
    `select distinct h.hostname as hostname
       from plane_hostnames h
       ${sqlFragment(HOST_OWNER_JOINS)}
      where e.project_id = $1`,
    [projectId]
  )
  const hosts = (rows as HostOwnerRow[]).map((row) => row.hostname)
  if (hosts.length === 0) return 0
  const minute = await client.query(
    'delete from plane_traffic_path_minute where hostname = any($1::text[])',
    [hosts]
  )
  const day = await client.query(
    'delete from plane_traffic_path_day where hostname = any($1::text[])',
    [hosts]
  )
  return (minute.rowCount ?? 0) + (day.rowCount ?? 0)
}

function dedupePaths(
  window: TrafficWindow
): Array<{ path: string; requests: number; bytesOut: number }> {
  const byPath = new Map<string, { path: string; requests: number; bytesOut: number }>()
  for (const row of window.paths) {
    const existing = byPath.get(row.path)
    if (existing) {
      existing.requests += row.requests
      existing.bytesOut += row.bytesOut
    } else {
      byPath.set(row.path, { ...row })
    }
  }
  return [...byPath.values()]
}

function dedupeCountries(window: TrafficWindow): Array<{ country: string; requests: number }> {
  const byCountry = new Map<string, { country: string; requests: number }>()
  for (const row of window.countries) {
    const existing = byCountry.get(row.country)
    if (existing) existing.requests += row.requests
    else byCountry.set(row.country, { ...row })
  }
  return [...byCountry.values()]
}

export interface IngestResult {
  windows: number
  windowsDropped: number
  pathsStored: number
  pathsDropped: number
  visitors: number
}

export const TRAFFIC_INGEST_BATCH_SIZE = 100
export const TRAFFIC_INGEST_STATEMENT_TIMEOUT_MS = 30_000
export const TRAFFIC_INGEST_LOCK_TIMEOUT_MS = 10_000

export interface IngestTrafficOptions {
  batchSize?: number
  statementTimeoutMs?: number
  lockTimeoutMs?: number
  /** Clock seam for tests; production uses the plane's wall clock. */
  now?: () => number
}

/** Apply one cell snapshot in bounded per-window batches. A failure rejects
 * the report and the cell replays it; bucket replacement makes that retry
 * idempotent for the batches already committed. */
export async function ingestTraffic(
  pool: Pool,
  cellId: string,
  report: TrafficReport,
  opts: IngestTrafficOptions = {}
): Promise<IngestResult> {
  if (report.cellId !== cellId) {
    throw new OfControlError(
      403,
      'traffic report cellId does not match the authenticated cell',
      'OF_CELL_MISMATCH'
    )
  }
  const batchSize = opts.batchSize ?? TRAFFIC_INGEST_BATCH_SIZE
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error('traffic ingest batchSize must be a positive integer')
  }
  const statementTimeoutMs = opts.statementTimeoutMs ?? TRAFFIC_INGEST_STATEMENT_TIMEOUT_MS
  const lockTimeoutMs = opts.lockTimeoutMs ?? TRAFFIC_INGEST_LOCK_TIMEOUT_MS
  if (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < 0) {
    throw new Error('traffic ingest statementTimeoutMs must be a non-negative integer')
  }
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 0) {
    throw new Error('traffic ingest lockTimeoutMs must be a non-negative integer')
  }
  const now = opts.now ?? Date.now
  const client = await pool.connect()
  try {
    const setTransactionTimeouts = async () => {
      await client.query("select set_config('statement_timeout', $1, true)", [
        String(statementTimeoutMs),
      ])
      await client.query("select set_config('lock_timeout', $1, true)", [String(lockTimeoutMs)])
    }
    // The prefetch can inspect thousands of distinct hostnames for a backlog
    // report, so give it the same local timeout instead of running it as an
    // untimed preface to the write batches.
    await client.query('begin read only')
    await setTransactionTimeouts()
    const distinctHosts = [...new Set(report.windows.map((window) => window.hostname))]
    const [settings, ownerCells] = await Promise.all([
      hostSettings(client, distinctHosts),
      hostOwnerCells(client, distinctHosts),
    ])
    await client.query('commit')
    // Drop — never store — windows whose hostname the authenticated cell
    // does not own. Reads aggregate by hostname alone, so writing a
    // foreign hostname here would poison that tenant's analytics even
    // though the rows carry this cell's id.
    const owned = report.windows.filter((window) => ownerCells.get(window.hostname)?.has(cellId))
    let windows = 0
    let windowsDropped = report.windows.length - owned.length
    let pathsStored = 0
    let pathsDropped = 0
    let visitors = 0
    for (let offset = 0; offset < owned.length; offset += batchSize) {
      const batch = owned.slice(offset, offset + batchSize)
      const rollupMarkers = new Map<string, { hostname: string; day: string; claimId: string }>()
      await client.query('begin')
      await setTransactionTimeouts()
      for (const window of batch) {
        const setting = settings.get(window.hostname)
        const oldestAcceptedMs = utcDayStart(now()) - DAY_MS
        if (
          !setting ||
          setting.status !== 'VERIFIED' ||
          window.bucketStartMs < setting.trafficStartMs ||
          // A day older than yesterday may already have been rolled up and
          // pruned. Accepting one replacement bucket then would let the next
          // recompute overwrite the durable day with only that partial
          // minute set, so the window is dropped instead.
          window.bucketStartMs < oldestAcceptedMs
        ) {
          windowsDropped += 1
          continue
        }
        windows += 1
        const bucket = new Date(window.bucketStartMs)
        const rollupDay = new Date(utcDayStart(window.bucketStartMs)).toISOString().slice(0, 10)
        const markerKey = JSON.stringify([window.hostname, rollupDay, setting.claimId])
        if (!rollupMarkers.has(markerKey)) {
          rollupMarkers.set(markerKey, {
            hostname: window.hostname,
            day: rollupDay,
            claimId: setting.claimId,
          })
        }
        const hashes = [...new Set(window.visitors)]
        visitors += hashes.length
        const status = window.status
        const methods = window.methods
        await client.query(
          `insert into plane_traffic_minute
           (cell_id, hostname, bucket, requests, bytes_in, bytes_out,
            status_1xx, status_2xx, status_3xx, status_4xx, status_5xx,
            method_get, method_head, method_post, method_put, method_patch,
            method_delete, method_options, method_other, visitors, approximate, claim_id, received_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,now())
         on conflict (cell_id, hostname, bucket) do update set
           requests=excluded.requests, bytes_in=excluded.bytes_in,
           bytes_out=excluded.bytes_out,
           status_1xx=excluded.status_1xx, status_2xx=excluded.status_2xx,
           status_3xx=excluded.status_3xx, status_4xx=excluded.status_4xx,
           status_5xx=excluded.status_5xx,
           method_get=excluded.method_get, method_head=excluded.method_head,
           method_post=excluded.method_post, method_put=excluded.method_put,
           method_patch=excluded.method_patch, method_delete=excluded.method_delete,
           method_options=excluded.method_options, method_other=excluded.method_other,
           visitors=excluded.visitors, approximate=excluded.approximate,
           claim_id=excluded.claim_id, received_at=now()`,
          [
            cellId,
            window.hostname,
            bucket,
            window.requests,
            window.bytesIn,
            window.bytesOut,
            status['1xx'],
            status['2xx'],
            status['3xx'],
            status['4xx'],
            status['5xx'],
            methods.GET,
            methods.HEAD,
            methods.POST,
            methods.PUT,
            methods.PATCH,
            methods.DELETE,
            methods.OPTIONS,
            methods.OTHER,
            hashes.length,
            window.approximate,
            setting.claimId,
          ]
        )
        // Replace the optional dimensions, not append: the snapshot is the
        // complete bucket and a retry must not double-count.
        await client.query(
          'delete from plane_traffic_visitor_minute where cell_id=$1 and hostname=$2 and bucket=$3',
          [cellId, window.hostname, bucket]
        )
        if (hashes.length > 0) {
          await client.query(
            `insert into plane_traffic_visitor_minute (cell_id, hostname, bucket, visitor_hash)
           select $1,$2,$3,hash from unnest($4::text[]) as hash`,
            [cellId, window.hostname, bucket, hashes]
          )
        }
        await client.query(
          'delete from plane_traffic_country_minute where cell_id=$1 and hostname=$2 and bucket=$3',
          [cellId, window.hostname, bucket]
        )
        const countries = dedupeCountries(window)
        if (countries.length > 0) {
          await client.query(
            `insert into plane_traffic_country_minute (cell_id, hostname, bucket, country, requests)
           select $1,$2,$3,c.country,c.requests
             from unnest($4::text[], $5::bigint[]) as c(country, requests)`,
            [
              cellId,
              window.hostname,
              bucket,
              countries.map((row) => row.country),
              countries.map((row) => row.requests),
            ]
          )
        }

        const enabled = setting.topPathsEnabled
        if (!enabled) {
          // A setting may have been turned off between ingest requests. Delete
          // any path rows previously collected for this host so "off" cannot
          // leave old data queryable.
          const deleted = await client.query(
            'delete from plane_traffic_path_minute where cell_id=$1 and hostname=$2',
            [cellId, window.hostname]
          )
          pathsDropped += deleted.rowCount ?? 0
          continue
        }
        await client.query(
          'delete from plane_traffic_path_minute where cell_id=$1 and hostname=$2 and bucket=$3',
          [cellId, window.hostname, bucket]
        )
        const paths = dedupePaths(window)
        if (paths.length > 0) {
          await client.query(
            `insert into plane_traffic_path_minute
             (cell_id, hostname, bucket, path, requests, bytes_out)
           select $1,$2,$3,p.path,p.requests,p.bytes_out
             from unnest($4::text[], $5::bigint[], $6::bigint[])
               as p(path, requests, bytes_out)`,
            [
              cellId,
              window.hostname,
              bucket,
              paths.map((row) => row.path),
              paths.map((row) => row.requests),
              paths.map((row) => row.bytesOut),
            ]
          )
          pathsStored += paths.length
        }
      }
      if (rollupMarkers.size > 0) {
        const markers = [...rollupMarkers.values()]
        await client.query(
          `insert into plane_traffic_rollup_dirty (cell_id, hostname, day, claim_id)
           select $1, marker.hostname, marker.day::date, marker.claim_id
             from unnest($2::text[], $3::text[], $4::text[])
               as marker(hostname, day, claim_id)
           on conflict do nothing`,
          [
            cellId,
            markers.map((marker) => marker.hostname),
            markers.map((marker) => marker.day),
            markers.map((marker) => marker.claimId),
          ]
        )
      }
      await client.query('commit')
    }
    return { windows, windowsDropped, pathsStored, pathsDropped, visitors }
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

function utcDayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS
}

/** Hosts rolled up per transaction. Committing per batch (issue #679) keeps
 * one host's failure from discarding the whole day and bounds WAL/lock hold
 * time per transaction instead of one transaction for every host. */
export const TRAFFIC_ROLLUP_BATCH_SIZE = 100
/** Rows deleted per prune statement; mirrors the retention delete batch. */
export const TRAFFIC_PRUNE_BATCH_SIZE = 5_000
/** Default per-table prune budget when the caller supplies none; mirrors
 * DEFAULT_RETENTION_BUDGET_MS (kept local so this module needs no import
 * from retention.ts, which imports this module). */
export const TRAFFIC_PRUNE_DEFAULT_BUDGET_MS = 30_000

export interface RollupTrafficDayOptions {
  batchSize?: number
}

export interface RollupTrafficDayResult {
  hosts: number
  paths: number
  countries: number
  /** True when another replica/process held the rollup lock; nothing ran. */
  skipped?: boolean
}

/**
 * Recompute complete UTC host-days that need it: the previous day (the
 * historical sweep), every day marked dirty by ingest, and older days whose
 * minutes have no rollup row at all. Runs on every maintenance sweep and
 * overwrites each selected day; running it twice yields identical rows.
 * Partial current days are never rolled up.
 *
 * Coordination and transaction shape (issue #679): a session advisory
 * try-lock serializes rollups across replicas without blocking — a loser
 * skips this pass and the next sweep retries. Host-days commit in batches of
 * `batchSize`, so a failure mid-pass keeps the batches already committed
 * (each host-day's delete+insert stays atomic) instead of rolling back the
 * whole pass after one long transaction.
 */
export async function rollupTrafficDay(
  pool: Pool,
  now = new Date(),
  opts: RollupTrafficDayOptions = {}
): Promise<RollupTrafficDayResult> {
  const batchSize = opts.batchSize ?? TRAFFIC_ROLLUP_BATCH_SIZE
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error('traffic rollup batchSize must be a positive integer')
  }
  const today = utcDayStart(now.getTime())
  const yesterday = new Date(today - DAY_MS)
  const endOfYesterday = new Date(today)
  const client = await pool.connect()
  let locked: boolean
  try {
    const res = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(hashtext('plane-traffic-rollup')) as locked"
    )
    locked = res.rows[0]?.locked === true
  } catch (error) {
    // The server may have granted the lock before the error surfaced;
    // destroying the connection guarantees the session lock is dropped.
    client.release(true)
    throw error
  }
  if (!locked) {
    client.release()
    return { hosts: 0, paths: 0, countries: 0, skipped: true }
  }
  try {
    const { rows } = await client.query(
      `select cell_id, hostname, claim_id, day from plane_traffic_rollup_dirty
        where day < $3::date
       union
       select distinct cell_id, hostname, claim_id, (bucket at time zone 'UTC')::date as day
         from plane_traffic_minute
        where bucket >= $1 and bucket < $2
       union
       select cell_id, hostname, claim_id, day from (
         select distinct m.cell_id, m.hostname, m.claim_id,
                (m.bucket at time zone 'UTC')::date as day
           from plane_traffic_minute m
          where m.bucket < $1
       ) days
        where not exists (
          select 1 from plane_traffic_day d
           where d.cell_id = days.cell_id and d.hostname = days.hostname
             and d.day = days.day
        )
       order by day, hostname, cell_id`,
      [yesterday, endOfYesterday, endOfYesterday.toISOString().slice(0, 10)]
    )
    const hosts = rows as Array<{
      cell_id: string
      hostname: string
      claim_id: string
      day: string | Date
    }>
    let paths = 0
    let countries = 0
    for (let offset = 0; offset < hosts.length; offset += batchSize) {
      await client.query('begin')
      try {
        for (const row of hosts.slice(offset, offset + batchSize)) {
          const day = utcDateString(row.day)
          const startMs = Date.parse(`${day}T00:00:00.000Z`)
          const start = new Date(startMs)
          const end = new Date(startMs + DAY_MS)
          // Delete the marker before aggregating, in the same transaction.
          // Because ingest writes the marker and minute rows atomically, a
          // marker visible here means its rows are visible to the aggregate.
          // A concurrent ingest after this delete recreates the marker and
          // is therefore retried by the next sweep.
          await client.query(
            'delete from plane_traffic_rollup_dirty where cell_id=$1 and hostname=$2 and day=$3::date',
            [row.cell_id, row.hostname, day]
          )
          await client.query(
            'delete from plane_traffic_day where cell_id=$1 and hostname=$2 and day=$3::date',
            [row.cell_id, row.hostname, day]
          )
          await client.query(
            `insert into plane_traffic_day
           (cell_id, hostname, day, requests, bytes_in, bytes_out,
            status_1xx, status_2xx, status_3xx, status_4xx, status_5xx,
            method_get, method_head, method_post, method_put, method_patch,
            method_delete, method_options, method_other, visitors, approximate, claim_id)
         select $1,$2,$3::date, sum(requests), sum(bytes_in), sum(bytes_out),
                sum(status_1xx), sum(status_2xx), sum(status_3xx),
                sum(status_4xx), sum(status_5xx),
                sum(method_get), sum(method_head), sum(method_post),
                sum(method_put), sum(method_patch), sum(method_delete),
                sum(method_options), sum(method_other),
                (select count(distinct visitor_hash)
                   from plane_traffic_visitor_minute v
                  where v.cell_id=$1 and v.hostname=$2 and v.bucket >= $4 and v.bucket < $5),
                bool_or(approximate), $6
           from plane_traffic_minute
          where cell_id=$1 and hostname=$2 and bucket >= $4 and bucket < $5
          having count(*) > 0`,
            [row.cell_id, row.hostname, day, start, end, row.claim_id]
          )
          await client.query(
            'delete from plane_traffic_path_day where cell_id=$1 and hostname=$2 and day=$3::date',
            [row.cell_id, row.hostname, day]
          )
          const pathRows = await client.query(
            `insert into plane_traffic_path_day
           (cell_id, hostname, day, path, requests, bytes_out, claim_id)
         select $1,$2,$3::date, path, sum(requests), sum(bytes_out), $6
           from plane_traffic_path_minute
          where cell_id=$1 and hostname=$2 and bucket >= $4 and bucket < $5
          group by path`,
            [row.cell_id, row.hostname, day, start, end, row.claim_id]
          )
          paths += pathRows.rowCount ?? 0
          await client.query(
            'delete from plane_traffic_country_day where cell_id=$1 and hostname=$2 and day=$3::date',
            [row.cell_id, row.hostname, day]
          )
          const countryRows = await client.query(
            `insert into plane_traffic_country_day
           (cell_id, hostname, day, country, requests, claim_id)
         select $1,$2,$3::date, country, sum(requests), $6
           from plane_traffic_country_minute
          where cell_id=$1 and hostname=$2 and bucket >= $4 and bucket < $5
          group by country`,
            [row.cell_id, row.hostname, day, start, end, row.claim_id]
          )
          countries += countryRows.rowCount ?? 0
        }
        await client.query('commit')
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      }
    }
    return { hosts: hosts.length, paths, countries }
  } finally {
    let destroy: boolean
    try {
      const res = await client.query<{ unlocked: boolean }>(
        "select pg_advisory_unlock(hashtext('plane-traffic-rollup')) as unlocked"
      )
      destroy = res.rows[0]?.unlocked !== true
    } catch (error) {
      logPlaneEvent('warn', 'traffic rollup unlock failed', {
        details: { error: error instanceof Error ? error.message : String(error) },
      })
      destroy = true
    }
    client.release(destroy ? true : undefined)
  }
}

function utcDateString(value: string | Date): string {
  if (value instanceof Date) {
    return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()))
      .toISOString()
      .slice(0, 10)
  }
  return value.slice(0, 10)
}

export interface TrafficPruneOptions {
  batchSize?: number
  /** Per-table wall-clock budget; 0 = unbounded. Default 30s. */
  budgetMs?: number
  /** Clock seam for tests; defaults to Date.now. */
  now?: () => number
}

export interface TrafficPruneResult {
  minuteDeleted: number
  dayDeleted: number
  /** True when any table stopped on its time budget; more rows may remain. */
  truncated: boolean
  /** Tables that stopped on the budget (bounded, fixed table names). */
  truncatedTables: string[]
}

interface ResolvedTrafficPruneOptions {
  batchSize: number
  budgetMs: number
  now: () => number
}

function resolveTrafficPruneOptions(opts: TrafficPruneOptions): ResolvedTrafficPruneOptions {
  const batchSize = opts.batchSize ?? TRAFFIC_PRUNE_BATCH_SIZE
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error('traffic prune batchSize must be a positive integer')
  }
  const budgetMs = opts.budgetMs ?? TRAFFIC_PRUNE_DEFAULT_BUDGET_MS
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 0) {
    throw new Error('traffic prune budgetMs must be a non-negative integer')
  }
  return { batchSize, budgetMs, now: opts.now ?? Date.now }
}

/** Delete in bounded batches until no rows qualify or this table's time
 * budget expires. At least one batch always runs so a pass makes progress;
 * a budget stop reports `truncated` so the caller can surface the backlog
 * and the next pass can continue (the shape retention.ts uses for its
 * other tables). */
async function deleteTrafficBatched(
  pool: Pool,
  sql: (limit: number) => { text: string; values: unknown[] },
  opts: ResolvedTrafficPruneOptions
): Promise<{ deleted: number; truncated: boolean }> {
  const deadline = opts.budgetMs > 0 ? opts.now() + opts.budgetMs : Number.POSITIVE_INFINITY
  let deleted = 0
  for (;;) {
    const q = sql(opts.batchSize)
    const res = await pool.query(q.text, q.values)
    const count = res.rowCount ?? 0
    deleted += count
    if (count < opts.batchSize) break
    if (opts.now() >= deadline) return { deleted, truncated: true }
  }
  return { deleted, truncated: false }
}

/** Fixed internal table/key list for the daily tables (never user input). */
const TRAFFIC_DAY_TABLES: Array<{ table: string; keys: string }> = [
  { table: 'plane_traffic_day', keys: 'cell_id, hostname, day' },
  { table: 'plane_traffic_path_day', keys: 'cell_id, hostname, day, path' },
  { table: 'plane_traffic_country_day', keys: 'cell_id, hostname, day, country' },
]

/** Minute rows are kept for `minuteHours`, except that the current and two
 * previous UTC days are always retained until their daily rollup window has
 * closed; daily rollups are kept for `dayDays`. Child dimensions cascade
 * from the minute row. Deletes are batched per table
 * under a per-table time budget (issue #679) instead of one unbounded
 * statement, so a large backlog produces bounded transactions/WAL bursts
 * and a truncated pass is reported rather than silently eating the sweep. */
export async function pruneTraffic(
  pool: Pool,
  minuteHours: number,
  dayDays: number,
  opts: TrafficPruneOptions = {}
): Promise<TrafficPruneResult> {
  const resolved = resolveTrafficPruneOptions(opts)
  const truncatedTables: string[] = []
  let minuteDeleted = 0
  if (minuteHours > 0) {
    const minute = await deleteTrafficBatched(
      pool,
      (limit) => ({
        text: `delete from plane_traffic_minute where (cell_id, hostname, bucket) in (
           select cell_id, hostname, bucket from plane_traffic_minute m
            where bucket < now() - ($1::int * interval '1 hour')
              and not exists (
                select 1 from plane_traffic_rollup_dirty dirty
                 where dirty.cell_id = m.cell_id and dirty.hostname = m.hostname
                   and dirty.day = (m.bucket at time zone 'UTC')::date
              )
              -- Never prune the current or two previous UTC days: a complete
              -- minute set must still exist when late-but-accepted buckets
              -- for yesterday trigger a recompute. The extra day is margin
              -- for an ingest batch that started while that day was still
              -- accepted but commits just after the UTC midnight boundary.
              and (m.bucket at time zone 'UTC')::date < ((now() at time zone 'UTC')::date - 2)
              and exists (
                select 1 from plane_traffic_day d
                 where d.cell_id = m.cell_id and d.hostname = m.hostname
                   and d.day = (m.bucket at time zone 'UTC')::date
              )
            order by bucket limit $2)`,
        values: [minuteHours, limit],
      }),
      resolved
    )
    minuteDeleted = minute.deleted
    if (minute.truncated) truncatedTables.push('plane_traffic_minute')
  }
  let dayDeleted = 0
  if (dayDays > 0) {
    for (const { table, keys } of TRAFFIC_DAY_TABLES) {
      const day = await deleteTrafficBatched(
        pool,
        (limit) => ({
          text: `delete from ${table} where (${keys}) in (
             select ${keys} from ${table}
              where day < (now() - ($1::int * interval '1 day'))::date
              order by day limit $2)`,
          values: [dayDays, limit],
        }),
        resolved
      )
      dayDeleted += day.deleted
      if (day.truncated) truncatedTables.push(table)
    }
  }
  return { minuteDeleted, dayDeleted, truncated: truncatedTables.length > 0, truncatedTables }
}

export interface TrafficPoint {
  t: number
  requests: number
  bytesIn: number
  bytesOut: number
  visitors: number
  status: Record<StatusClass, number>
  methods: Record<Method, number>
  approximate: boolean
}

export interface TrafficBreakdownRow {
  key: string
  requests: number
  bytesOut?: number
}

export interface TrafficHostRow {
  hostname: string
  requests: number
  bytesIn: number
  bytesOut: number
  visitors: number
  approximate: boolean
}

export interface TrafficAnalyticsResult {
  teamId: string
  hostname: string | null
  from: number
  to: number
  granularity: Granularity
  approximate: boolean
  topPathsEnabled: boolean
  totals: {
    requests: number
    bytesIn: number
    bytesOut: number
    visitors: number
    requestsByStatus: Record<StatusClass, number>
    requestsByMethod: Record<Method, number>
  }
  points: TrafficPoint[]
  hosts: TrafficHostRow[]
  topPaths: Array<{ path: string; requests: number; bytesOut: number }>
  topCountries: Array<{ country: string; requests: number }>
}

export interface TrafficQuery {
  teamId: string
  hostname?: string
  from: number
  to: number
  granularity: Granularity
  top: number
}

const EMPTY_STATUS = (): Record<StatusClass, number> => ({
  '1xx': 0,
  '2xx': 0,
  '3xx': 0,
  '4xx': 0,
  '5xx': 0,
})
const EMPTY_METHODS = (): Record<Method, number> => ({
  GET: 0,
  HEAD: 0,
  POST: 0,
  PUT: 0,
  PATCH: 0,
  DELETE: 0,
  OPTIONS: 0,
  OTHER: 0,
})

const addStatus = (target: Record<StatusClass, number>, row: Record<string, unknown>) => {
  for (const key of STATUS_CLASSES) target[key] += num(row[`status_${key}`])
}
const addMethods = (target: Record<Method, number>, row: Record<string, unknown>) => {
  for (const key of METHODS) target[key] += num(row[`method_${key.toLowerCase()}`])
}

const pointStatus = (row: Record<string, unknown>): Record<StatusClass, number> => {
  const out = EMPTY_STATUS()
  addStatus(out, row)
  return out
}
const pointMethods = (row: Record<string, unknown>): Record<Method, number> => {
  const out = EMPTY_METHODS()
  addMethods(out, row)
  return out
}

/** Align a requested range outward to whole buckets. Day granularity is
 * always whole UTC days, which is exactly what the rollup table stores. */
function alignRange(
  from: number,
  to: number,
  granularity: Granularity
): { from: number; to: number } {
  const size = granularity === 'minute' ? MINUTE_MS : granularity === 'hour' ? HOUR_MS : DAY_MS
  const start = Math.floor(from / size) * size
  let end = Math.ceil(to / size) * size
  if (end <= start) end = start + size
  return { from: start, to: end }
}

const STATUS_SELECT = STATUS_CLASSES.map((key) => `status_${key}`).join(', ')
const METHOD_SELECT = METHODS.map((key) => `method_${key.toLowerCase()}`).join(', ')
const STATUS_SUM = STATUS_CLASSES.map((key) => `sum(status_${key}) as status_${key}`).join(', ')
const METHOD_SUM = METHODS.map(
  (key) => `sum(method_${key.toLowerCase()}) as method_${key.toLowerCase()}`
).join(', ')
const STATUS_SUM_M = STATUS_CLASSES.map((key) => `sum(m.status_${key}) as status_${key}`).join(', ')
const METHOD_SUM_M = METHODS.map(
  (key) => `sum(m.method_${key.toLowerCase()}) as method_${key.toLowerCase()}`
).join(', ')

interface MinuteAggregateRow extends Record<string, unknown> {
  t?: Date | string
  day?: Date | string
  requests?: unknown
  bytes_in?: unknown
  bytes_out?: unknown
  visitors?: unknown
  approximate?: unknown
}

function aggregateKey(row: MinuteAggregateRow, granularity: Granularity): number {
  if (granularity === 'day') {
    const value = row.day
    if (value instanceof Date)
      return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate())
    return Date.parse(`${String(value)}T00:00:00.000Z`)
  }
  return new Date(row.t as Date | string).getTime()
}

async function queryMinuteSeries(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number,
  granularity: 'minute' | 'hour'
): Promise<TrafficPoint[]> {
  const interval = granularity === 'minute' ? '1 minute' : '1 hour'
  const { rows } = await client.query(
    `with totals as (
       select date_bin($4::interval, bucket, timestamptz '1970-01-01 00:00:00+00') as t,
              sum(requests) as requests, sum(bytes_in) as bytes_in,
              sum(bytes_out) as bytes_out, ${sqlFragment(STATUS_SUM)},
              ${sqlFragment(METHOD_SUM)}, bool_or(approximate) as approximate
         from plane_traffic_minute
        where hostname = any($1::text[]) and bucket >= $2 and bucket < $3
        group by 1
     ), visitors as (
       select date_bin($4::interval, bucket, timestamptz '1970-01-01 00:00:00+00') as t,
              count(distinct visitor_hash) as visitors
         from plane_traffic_visitor_minute
        where hostname = any($1::text[]) and bucket >= $2 and bucket < $3
        group by 1
     )
     select totals.*, coalesce(visitors.visitors, 0) as visitors
       from totals left join visitors using (t)
      order by totals.t`,
    [hosts, new Date(from), new Date(to), interval]
  )
  return (rows as MinuteAggregateRow[]).map((row) => ({
    t: new Date(row.t as Date | string).getTime(),
    requests: num(row.requests),
    bytesIn: num(row.bytes_in),
    bytesOut: num(row.bytes_out),
    visitors: num(row.visitors),
    status: pointStatus(row),
    methods: pointMethods(row),
    approximate: bool(row.approximate),
  }))
}

async function queryDaySeries(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number
): Promise<TrafficPoint[]> {
  const { rows } = await client.query(
    `with minute_totals as (
       select (m.bucket at time zone 'UTC')::date as day,
              sum(m.requests) as requests, sum(m.bytes_in) as bytes_in,
              sum(m.bytes_out) as bytes_out, ${sqlFragment(STATUS_SUM_M)},
              ${sqlFragment(METHOD_SUM_M)}, bool_or(m.approximate) as approximate
         from plane_traffic_minute m
        where m.hostname = any($1::text[]) and m.bucket >= $2 and m.bucket < $3
          and not exists (
            select 1 from plane_traffic_day d
             where d.cell_id = m.cell_id and d.hostname = m.hostname
               and d.day = (m.bucket at time zone 'UTC')::date
               and d.day < (now() at time zone 'UTC')::date
          )
        group by 1
     ), minute_visitors as (
       select (m.bucket at time zone 'UTC')::date as day,
              count(distinct v.visitor_hash) as visitors
         from plane_traffic_visitor_minute v
         join plane_traffic_minute m
           on m.cell_id = v.cell_id and m.hostname = v.hostname and m.bucket = v.bucket
        where v.hostname = any($1::text[]) and v.bucket >= $2 and v.bucket < $3
          and not exists (
            select 1 from plane_traffic_day d
             where d.cell_id = m.cell_id and d.hostname = m.hostname
               and d.day = (m.bucket at time zone 'UTC')::date
               and d.day < (now() at time zone 'UTC')::date
          )
        group by 1
     ), recent as (
       select minute_totals.day, minute_totals.requests, minute_totals.bytes_in,
              minute_totals.bytes_out, ${sqlFragment(STATUS_SELECT)}, ${sqlFragment(METHOD_SELECT)},
              coalesce(minute_visitors.visitors, 0) as visitors,
              minute_totals.approximate
         from minute_totals left join minute_visitors using (day)
     ), rolled as (
       select d.day, d.requests, d.bytes_in, d.bytes_out, ${sqlFragment(STATUS_SELECT)},
              ${sqlFragment(METHOD_SELECT)}, d.visitors, d.approximate
         from plane_traffic_day d
        where d.hostname = any($1::text[])
          and d.day >= ($2::timestamptz at time zone 'UTC')::date
          and d.day < ($3::timestamptz at time zone 'UTC')::date
          and d.day < (now() at time zone 'UTC')::date
     )
     select day, sum(requests) as requests, sum(bytes_in) as bytes_in,
            sum(bytes_out) as bytes_out, ${sqlFragment(STATUS_CLASSES.map((key) => `sum(status_${key}) as status_${key}`).join(', '))},
            ${sqlFragment(METHODS.map((key) => `sum(method_${key.toLowerCase()}) as method_${key.toLowerCase()}`).join(', '))},
            sum(visitors) as visitors, bool_or(approximate) as approximate
       from (select * from recent union all select * from rolled) allrows
      group by day
      order by day`,
    [hosts, new Date(from), new Date(to)]
  )
  return (rows as MinuteAggregateRow[]).map((row) => ({
    t: aggregateKey(row, 'day'),
    requests: num(row.requests),
    bytesIn: num(row.bytes_in),
    bytesOut: num(row.bytes_out),
    visitors: num(row.visitors),
    status: pointStatus(row),
    methods: pointMethods(row),
    approximate: bool(row.approximate),
  }))
}

/** Minute and hour ranges read the minute buckets over the same aligned
 * interval as the series. A completed day still has its rollup row while
 * those minutes are retained; using the rollup instead would drop a partial
 * day or widen a midnight-crossing window to a whole day. Day ranges pin each
 * complete UTC day to one source: completed rollups, otherwise recent minutes. */
async function queryVisitors(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number,
  granularity: Granularity
): Promise<number> {
  if (granularity !== 'day') {
    const { rows } = await client.query(
      `select count(distinct v.visitor_hash) as visitors
         from plane_traffic_visitor_minute v
        where v.hostname = any($1::text[]) and v.bucket >= $2 and v.bucket < $3`,
      [hosts, new Date(from), new Date(to)]
    )
    const row = (rows[0] ?? {}) as { visitors?: unknown }
    return num(row.visitors)
  }
  const { rows } = await client.query(
    `select
       (select count(distinct v.visitor_hash)
          from plane_traffic_visitor_minute v
          join plane_traffic_minute m
            on m.cell_id = v.cell_id and m.hostname = v.hostname and m.bucket = v.bucket
         where v.hostname = any($1::text[]) and v.bucket >= $2 and v.bucket < $3
           and not exists (
             select 1 from plane_traffic_day d
              where d.cell_id = m.cell_id and d.hostname = m.hostname
                and d.day = (m.bucket at time zone 'UTC')::date
                and d.day < (now() at time zone 'UTC')::date
           )) as recent,
       (select coalesce(sum(visitors), 0) from plane_traffic_day d
         where d.hostname = any($1::text[])
           and d.day >= ($2::timestamptz at time zone 'UTC')::date
           and d.day < ($3::timestamptz at time zone 'UTC')::date
           and d.day < (now() at time zone 'UTC')::date) as rolled`,
    [hosts, new Date(from), new Date(to)]
  )
  const row = (rows[0] ?? {}) as { recent?: unknown; rolled?: unknown }
  return num(row.recent) + num(row.rolled)
}

async function queryHosts(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number,
  granularity: Granularity
): Promise<TrafficHostRow[]> {
  const { rows } =
    granularity !== 'day'
      ? await client.query(
          `with minute_totals as (
             select m.hostname, sum(m.requests) as requests, sum(m.bytes_in) as bytes_in,
                    sum(m.bytes_out) as bytes_out, bool_or(m.approximate) as approximate
               from plane_traffic_minute m
              where m.hostname = any($1::text[]) and m.bucket >= $2 and m.bucket < $3
              group by m.hostname
           ), minute_visitors as (
             select v.hostname, count(distinct v.visitor_hash) as visitors
               from plane_traffic_visitor_minute v
              where v.hostname = any($1::text[]) and v.bucket >= $2 and v.bucket < $3
              group by v.hostname
           )
           select m.hostname, m.requests, m.bytes_in, m.bytes_out,
                  coalesce(v.visitors, 0) as visitors, m.approximate
             from minute_totals m left join minute_visitors v using (hostname)
            order by m.requests desc, m.hostname`,
          [hosts, new Date(from), new Date(to)]
        )
      : await client.query(
          `with minute_totals as (
             select m.hostname, sum(m.requests) as requests, sum(m.bytes_in) as bytes_in,
                    sum(m.bytes_out) as bytes_out, bool_or(m.approximate) as approximate
               from plane_traffic_minute m
              where m.hostname = any($1::text[]) and m.bucket >= $2 and m.bucket < $3
                and not exists (
                  select 1 from plane_traffic_day d
                   where d.cell_id = m.cell_id and d.hostname = m.hostname
                     and d.day = (m.bucket at time zone 'UTC')::date
                     and d.day < (now() at time zone 'UTC')::date
                )
              group by m.hostname
           ), minute_visitors as (
             select m.hostname, count(distinct v.visitor_hash) as visitors
               from plane_traffic_visitor_minute v
               join plane_traffic_minute m
                 on m.cell_id = v.cell_id and m.hostname = v.hostname and m.bucket = v.bucket
              where v.hostname = any($1::text[]) and v.bucket >= $2 and v.bucket < $3
                and not exists (
                  select 1 from plane_traffic_day d
                   where d.cell_id = m.cell_id and d.hostname = m.hostname
                     and d.day = (m.bucket at time zone 'UTC')::date
                     and d.day < (now() at time zone 'UTC')::date
                )
              group by m.hostname
           ), recent as (
             select minute_totals.hostname, minute_totals.requests, minute_totals.bytes_in,
                    minute_totals.bytes_out, coalesce(minute_visitors.visitors, 0) as visitors,
                    minute_totals.approximate
               from minute_totals left join minute_visitors using (hostname)
           ), rolled as (
             select d.hostname, sum(d.requests) as requests, sum(d.bytes_in) as bytes_in,
                    sum(d.bytes_out) as bytes_out, sum(d.visitors) as visitors,
                    bool_or(d.approximate) as approximate
               from plane_traffic_day d
              where d.hostname = any($1::text[])
                and d.day >= ($2::timestamptz at time zone 'UTC')::date
                and d.day < ($3::timestamptz at time zone 'UTC')::date
                and d.day < (now() at time zone 'UTC')::date
              group by d.hostname
           )
           select hostname, sum(requests) as requests, sum(bytes_in) as bytes_in,
                  sum(bytes_out) as bytes_out, sum(visitors) as visitors,
                  bool_or(approximate) as approximate
             from (select * from recent union all select * from rolled) allrows
            group by hostname
            order by requests desc, hostname`,
          [hosts, new Date(from), new Date(to)]
        )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    hostname: String(row.hostname),
    requests: num(row.requests),
    bytesIn: num(row.bytes_in),
    bytesOut: num(row.bytes_out),
    visitors: num(row.visitors),
    approximate: bool(row.approximate),
  }))
}

async function queryPaths(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number,
  top: number,
  granularity: Granularity
): Promise<Array<{ path: string; requests: number; bytesOut: number }>> {
  const { rows } =
    granularity !== 'day'
      ? await client.query(
          `select p.path, sum(p.requests) as requests, sum(p.bytes_out) as bytes_out
             from plane_traffic_path_minute p
            where p.hostname = any($1::text[]) and p.bucket >= $2 and p.bucket < $3
            group by p.path
            order by requests desc, p.path
            limit $4`,
          [hosts, new Date(from), new Date(to), top]
        )
      : await client.query(
          `with recent as (
             select p.path, sum(p.requests) as requests, sum(p.bytes_out) as bytes_out
               from plane_traffic_path_minute p
               join plane_traffic_minute m
                 on m.cell_id = p.cell_id and m.hostname = p.hostname and m.bucket = p.bucket
              where p.hostname = any($1::text[]) and p.bucket >= $2 and p.bucket < $3
                and not exists (
                  select 1 from plane_traffic_day d
                   where d.cell_id = m.cell_id and d.hostname = m.hostname
                     and d.day = (m.bucket at time zone 'UTC')::date
                     and d.day < (now() at time zone 'UTC')::date
                )
              group by p.path
           ), rolled as (
             select p.path, sum(p.requests) as requests, sum(p.bytes_out) as bytes_out
               from plane_traffic_path_day p
              where p.hostname = any($1::text[])
                and p.day >= ($2::timestamptz at time zone 'UTC')::date
                and p.day < ($3::timestamptz at time zone 'UTC')::date
                and p.day < (now() at time zone 'UTC')::date
              group by p.path
           )
           select path, sum(requests) as requests, sum(bytes_out) as bytes_out
             from (select * from recent union all select * from rolled) allrows
            group by path
            order by requests desc, path
            limit $4`,
          [hosts, new Date(from), new Date(to), top]
        )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    path: String(row.path),
    requests: num(row.requests),
    bytesOut: num(row.bytes_out),
  }))
}

async function queryCountries(
  client: Pool | PoolClient,
  hosts: string[],
  from: number,
  to: number,
  top: number,
  granularity: Granularity
): Promise<Array<{ country: string; requests: number }>> {
  const { rows } =
    granularity !== 'day'
      ? await client.query(
          `select c.country, sum(c.requests) as requests
             from plane_traffic_country_minute c
            where c.hostname = any($1::text[]) and c.bucket >= $2 and c.bucket < $3
            group by c.country
            order by requests desc, c.country
            limit $4`,
          [hosts, new Date(from), new Date(to), top]
        )
      : await client.query(
          `with recent as (
             select c.country, sum(c.requests) as requests
               from plane_traffic_country_minute c
               join plane_traffic_minute m
                 on m.cell_id = c.cell_id and m.hostname = c.hostname and m.bucket = c.bucket
              where c.hostname = any($1::text[]) and c.bucket >= $2 and c.bucket < $3
                and not exists (
                  select 1 from plane_traffic_day d
                   where d.cell_id = m.cell_id and d.hostname = m.hostname
                     and d.day = (m.bucket at time zone 'UTC')::date
                     and d.day < (now() at time zone 'UTC')::date
                )
              group by c.country
           ), rolled as (
             select c.country, sum(c.requests) as requests
               from plane_traffic_country_day c
              where c.hostname = any($1::text[])
                and c.day >= ($2::timestamptz at time zone 'UTC')::date
                and c.day < ($3::timestamptz at time zone 'UTC')::date
                and c.day < (now() at time zone 'UTC')::date
              group by c.country
           )
           select country, sum(requests) as requests
             from (select * from recent union all select * from rolled) allrows
            group by country
            order by requests desc, country
            limit $4`,
          [hosts, new Date(from), new Date(to), top]
        )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    country: String(row.country),
    requests: num(row.requests),
  }))
}

async function enabledTopPathHosts(client: Pool | PoolClient, hosts: string[]): Promise<string[]> {
  if (hosts.length === 0) return []
  const settings = await hostSettings(client, hosts)
  return hosts.filter((host) => settings.get(host)?.topPathsEnabled === true)
}

export const TRAFFIC_ANALYTICS_MAX_HOSTS = 100
export const TRAFFIC_ANALYTICS_STATEMENT_TIMEOUT_MS = 5_000

export interface QueryTrafficOptions {
  maxHosts?: number
  statementTimeoutMs?: number
}

export async function queryTraffic(
  pool: Pool,
  query: TrafficQuery,
  opts: QueryTrafficOptions = {}
): Promise<TrafficAnalyticsResult> {
  const maxHosts = opts.maxHosts ?? TRAFFIC_ANALYTICS_MAX_HOSTS
  if (!Number.isSafeInteger(maxHosts) || maxHosts <= 0) {
    throw new Error('traffic analytics maxHosts must be a positive integer')
  }
  const statementTimeoutMs = opts.statementTimeoutMs ?? TRAFFIC_ANALYTICS_STATEMENT_TIMEOUT_MS
  if (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < 0) {
    throw new Error('traffic analytics statementTimeoutMs must be a non-negative integer')
  }
  const range = alignRange(query.from, query.to, query.granularity)
  if (range.to - range.from > 400 * DAY_MS) {
    throw new OfControlError(400, 'Invalid request: analytics range is limited to 400 days')
  }
  if (query.granularity !== 'day' && range.to - range.from > 48 * HOUR_MS) {
    throw new OfControlError(
      400,
      'Invalid request: minute and hour granularity are limited to 48 hours; use day'
    )
  }

  const client = await pool.connect()
  try {
    await client.query('begin read only')
    await client.query("select set_config('statement_timeout', $1, true)", [
      String(statementTimeoutMs),
    ])

    let hosts: string[]
    if (query.hostname) {
      const anyHost = await teamHostnames(client, query.teamId, 1)
      if (anyHost.length === 0) {
        throw new OfControlError(
          404,
          'No hostnames are attached to this team',
          'OF_TRAFFIC_NO_HOSTS'
        )
      }
      if (!(await teamHasHostname(client, query.teamId, query.hostname))) {
        throw new OfControlError(
          404,
          'Hostname is not attached to this team',
          'OF_TRAFFIC_HOST_NOT_FOUND'
        )
      }
      hosts = [query.hostname]
    } else {
      const allHosts = await teamHostnames(client, query.teamId, maxHosts + 1)
      if (allHosts.length === 0) {
        throw new OfControlError(
          404,
          'No hostnames are attached to this team',
          'OF_TRAFFIC_NO_HOSTS'
        )
      }
      if (allHosts.length > maxHosts) {
        throw new OfControlError(
          400,
          `Invalid request: analytics across more than ${maxHosts} hostnames requires a hostname`,
          'OF_TRAFFIC_TOO_MANY_HOSTS'
        )
      }
      hosts = allHosts
    }

    const points =
      query.granularity === 'day'
        ? await queryDaySeries(client, hosts, range.from, range.to)
        : await queryMinuteSeries(
            client,
            hosts,
            range.from,
            range.to,
            query.granularity === 'minute' ? 'minute' : 'hour'
          )
    const totals = {
      requests: 0,
      bytesIn: 0,
      bytesOut: 0,
      visitors: await queryVisitors(client, hosts, range.from, range.to, query.granularity),
      requestsByStatus: EMPTY_STATUS(),
      requestsByMethod: EMPTY_METHODS(),
    }
    let approximate = false
    for (const point of points) {
      totals.requests += point.requests
      totals.bytesIn += point.bytesIn
      totals.bytesOut += point.bytesOut
      for (const key of STATUS_CLASSES) totals.requestsByStatus[key] += point.status[key]
      for (const key of METHODS) totals.requestsByMethod[key] += point.methods[key]
      approximate = approximate || point.approximate
    }
    const [hostRows, topPathHosts] = await Promise.all([
      queryHosts(client, hosts, range.from, range.to, query.granularity),
      enabledTopPathHosts(client, hosts),
    ])
    const topPathsEnabled = topPathHosts.length > 0
    const [topPaths, topCountries] = await Promise.all([
      topPathsEnabled
        ? queryPaths(client, topPathHosts, range.from, range.to, query.top, query.granularity)
        : [],
      queryCountries(client, hosts, range.from, range.to, query.top, query.granularity),
    ])
    const result = {
      teamId: query.teamId,
      hostname: query.hostname ?? null,
      from: range.from,
      to: range.to,
      granularity: query.granularity,
      approximate: approximate || hostRows.some((row) => row.approximate),
      topPathsEnabled,
      totals,
      points,
      hosts: hostRows,
      topPaths,
      topCountries,
    }
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

export interface TrafficSettingsRow {
  projectId: string
  projectName: string
  topPathsEnabled: boolean
  updatedAt: string | null
}

export async function listTrafficSettings(
  client: Pool | PoolClient,
  teamId: string
): Promise<TrafficSettingsRow[]> {
  const { rows } = await client.query(
    `select p.project_id, p.name,
            coalesce(s.top_paths_enabled, false) as top_paths_enabled,
            s.updated_at
       from plane_projects p
       left join plane_traffic_settings s using (project_id)
      where p.team_id = $1
      order by p.name`,
    [teamId]
  )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    projectId: String(row.project_id),
    projectName: String(row.name),
    topPathsEnabled: bool(row.top_paths_enabled),
    updatedAt: row.updated_at ? new Date(row.updated_at as string).toISOString() : null,
  }))
}

export async function setTrafficSetting(
  pool: Pool,
  teamId: string,
  projectId: string,
  topPathsEnabled: boolean
): Promise<{ setting: TrafficSettingsRow; deletedPaths: number }> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const project = await client.query(
      'select name from plane_projects where project_id=$1 and team_id=$2',
      [projectId, teamId]
    )
    if (project.rowCount === 0) {
      throw new OfControlError(404, 'Project not found', 'OF_TRAFFIC_PROJECT_NOT_FOUND')
    }
    const { rows } = await client.query(
      `insert into plane_traffic_settings (project_id, top_paths_enabled, updated_at)
       values ($1,$2,now())
       on conflict (project_id) do update set
         top_paths_enabled=excluded.top_paths_enabled, updated_at=now()
       returning project_id, top_paths_enabled, updated_at`,
      [projectId, topPathsEnabled]
    )
    let deletedPaths = 0
    if (!topPathsEnabled) deletedPaths = await deleteProjectPaths(client, projectId)
    await client.query('commit')
    const row = rows[0] as Record<string, unknown>
    return {
      setting: {
        projectId: String(row.project_id),
        projectName: String((project.rows[0] as { name?: unknown } | undefined)?.name ?? ''),
        topPathsEnabled: bool(row.top_paths_enabled),
        updatedAt: row.updated_at ? new Date(row.updated_at as string).toISOString() : null,
      },
      deletedPaths,
    }
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
