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

async function hostSettings(
  client: Pool | PoolClient,
  hostnames: string[]
): Promise<Map<string, { projectId: string | null; topPathsEnabled: boolean }>> {
  if (hostnames.length === 0) return new Map()
  const { rows } = await client.query(
    `select h.hostname, e.project_id as project_id,
            coalesce(s.top_paths_enabled, false) as top_paths_enabled
       from plane_hostnames h
       ${HOST_OWNER_JOINS}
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
      },
    ])
  )
}

/** Per-hostname claim floors for a team's current attachments: the earliest
 * moment the team's present claim generation can have produced traffic.
 * Rows predate the claimed_at column stay null, and a hostname keeps a null
 * floor while ANY of its rows is legacy — such rows prove ownership
 * continuous since before the column existed, so filtering them would hide
 * the team's own history. New claims after a release always carry a fresh
 * timestamp, which is what bars the next owner from the previous tenant's
 * rows. */
async function hostnameClaimFloors(
  client: Pool,
  teamId: string,
  hosts: string[]
): Promise<Array<Date | null>> {
  if (hosts.length === 0) return []
  const { rows } = await client.query(
    `select h.hostname,
            case when bool_or(h.claimed_at is null) then null
                 else min(h.claimed_at) end as floor
       from plane_hostnames h
       ${HOST_OWNER_JOINS}
      where coalesce(w.team_id, c.team_id, h.team_id) = $1
        and h.hostname = any($2::text[])
      group by h.hostname`,
    [teamId, hosts]
  )
  const byHost = new Map(
    (rows as Array<Record<string, unknown>>).map((row) => [
      String(row.hostname),
      row.floor == null ? null : new Date(row.floor as string | Date),
    ])
  )
  return hosts.map((host) => byHost.get(host) ?? null)
}

/** Hostnames currently attached to a team (worker or standalone container). */
export async function teamHostnames(client: Pool | PoolClient, teamId: string): Promise<string[]> {
  const { rows } = await client.query(
    `select distinct h.hostname as hostname
       from plane_hostnames h
       ${HOST_OWNER_JOINS}
      where coalesce(w.team_id, c.team_id, h.team_id) = $1
      order by h.hostname`,
    [teamId]
  )
  return (rows as HostOwnerRow[]).map((row) => row.hostname)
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
       ${HOST_OWNER_JOINS}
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
  pathsStored: number
  pathsDropped: number
  visitors: number
}

/** Apply one cell snapshot. Runs as a single transaction so a retry observes
 * either the previous complete snapshot or the new complete one. */
export async function ingestTraffic(
  pool: Pool,
  cellId: string,
  report: TrafficReport
): Promise<IngestResult> {
  if (report.cellId !== cellId) {
    throw new OfControlError(
      403,
      'traffic report cellId does not match the authenticated cell',
      'OF_CELL_MISMATCH'
    )
  }
  const client = await pool.connect()
  try {
    await client.query('begin')
    const settings = await hostSettings(client, [
      ...new Set(report.windows.map((window) => window.hostname)),
    ])
    let pathsStored = 0
    let pathsDropped = 0
    let visitors = 0
    for (const window of report.windows) {
      const bucket = new Date(window.bucketStartMs)
      const hashes = [...new Set(window.visitors)]
      visitors += hashes.length
      const status = window.status
      const methods = window.methods
      await client.query(
        `insert into plane_traffic_minute
           (cell_id, hostname, bucket, requests, bytes_in, bytes_out,
            status_1xx, status_2xx, status_3xx, status_4xx, status_5xx,
            method_get, method_head, method_post, method_put, method_patch,
            method_delete, method_options, method_other, visitors, approximate, received_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,now())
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
           received_at=now()`,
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

      const enabled = settings.get(window.hostname)?.topPathsEnabled === true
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
    await client.query('commit')
    return { windows: report.windows.length, pathsStored, pathsDropped, visitors }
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
 * Recompute the previous UTC day's rollups from complete minute buckets.
 * Runs on every maintenance sweep and overwrites the day; running it twice
 * yields identical rows. Only yesterday is touched, so partial days are
 * never rolled up and partially pruned buckets never overwrite a complete
 * rollup.
 *
 * Coordination and transaction shape (issue #679): a session advisory
 * try-lock serializes rollups across replicas without blocking — a loser
 * skips this pass and the next sweep retries. Hosts commit in batches of
 * `batchSize`, so a failure mid-day keeps the batches already committed
 * (each host's delete+insert stays atomic) instead of rolling back the
 * whole day after one long transaction.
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
  const start = new Date(today - DAY_MS)
  const end = new Date(today)
  const day = start.toISOString().slice(0, 10)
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
      `select distinct cell_id, hostname
         from plane_traffic_minute
        where bucket >= $1 and bucket < $2`,
      [start, end]
    )
    const hosts = rows as Array<{ cell_id: string; hostname: string }>
    let paths = 0
    let countries = 0
    for (let offset = 0; offset < hosts.length; offset += batchSize) {
      await client.query('begin')
      try {
        for (const row of hosts.slice(offset, offset + batchSize)) {
          await client.query(
            'delete from plane_traffic_day where cell_id=$1 and hostname=$2 and day=$3',
            [row.cell_id, row.hostname, day]
          )
          await client.query(
            `insert into plane_traffic_day
           (cell_id, hostname, day, requests, bytes_in, bytes_out,
            status_1xx, status_2xx, status_3xx, status_4xx, status_5xx,
            method_get, method_head, method_post, method_put, method_patch,
            method_delete, method_options, method_other, visitors, approximate)
         select $1,$2,$3::date, sum(requests), sum(bytes_in), sum(bytes_out),
                sum(status_1xx), sum(status_2xx), sum(status_3xx),
                sum(status_4xx), sum(status_5xx),
                sum(method_get), sum(method_head), sum(method_post),
                sum(method_put), sum(method_patch), sum(method_delete),
                sum(method_options), sum(method_other),
                (select count(distinct visitor_hash)
                   from plane_traffic_visitor_minute v
                  where v.cell_id=$1 and v.hostname=$2 and v.bucket >= $4 and v.bucket < $5),
                bool_or(approximate)
           from plane_traffic_minute
          where cell_id=$1 and hostname=$2 and bucket >= $4 and bucket < $5`,
            [row.cell_id, row.hostname, day, start, end]
          )
          await client.query(
            'delete from plane_traffic_path_day where cell_id=$1 and hostname=$2 and day=$3',
            [row.cell_id, row.hostname, day]
          )
          const pathRows = await client.query(
            `insert into plane_traffic_path_day
           (cell_id, hostname, day, path, requests, bytes_out)
         select $1,$2,$3::date, path, sum(requests), sum(bytes_out)
           from plane_traffic_path_minute
          where cell_id=$1 and hostname=$2 and bucket >= $4 and bucket < $5
          group by path`,
            [row.cell_id, row.hostname, day, start, end]
          )
          paths += pathRows.rowCount ?? 0
          await client.query(
            'delete from plane_traffic_country_day where cell_id=$1 and hostname=$2 and day=$3',
            [row.cell_id, row.hostname, day]
          )
          const countryRows = await client.query(
            `insert into plane_traffic_country_day (cell_id, hostname, day, country, requests)
         select $1,$2,$3::date, country, sum(requests)
           from plane_traffic_country_minute
          where cell_id=$1 and hostname=$2 and bucket >= $4 and bucket < $5
          group by country`,
            [row.cell_id, row.hostname, day, start, end]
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
    let destroy = false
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

/** Minute rows are kept for `minuteHours`; daily rollups for `dayDays`. Child
 * dimensions cascade from the minute row. Deletes are batched per table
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
           select cell_id, hostname, bucket from plane_traffic_minute
            where bucket < now() - ($1::int * interval '1 hour')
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
  client: Pool,
  hosts: string[],
  floors: Array<Date | null>,
  from: number,
  to: number,
  granularity: 'minute' | 'hour'
): Promise<TrafficPoint[]> {
  const interval = granularity === 'minute' ? '1 minute' : '1 hour'
  const { rows } = await client.query(
    `with host_floor as (
       select * from unnest($1::text[], $5::timestamptz[]) as u(hostname, floor)
     ), totals as (
       select date_bin($4::interval, bucket, timestamptz '1970-01-01 00:00:00+00') as t,
              sum(requests) as requests, sum(bytes_in) as bytes_in,
              sum(bytes_out) as bytes_out, ${STATUS_SUM},
              ${METHOD_SUM}, bool_or(approximate) as approximate
         from plane_traffic_minute m
         join host_floor hf on hf.hostname = m.hostname
        where m.bucket >= greatest($2, coalesce(hf.floor, '-infinity'::timestamptz)) and m.bucket < $3
        group by 1
     ), visitors as (
       select date_bin($4::interval, bucket, timestamptz '1970-01-01 00:00:00+00') as t,
              count(distinct visitor_hash) as visitors
         from plane_traffic_visitor_minute v
         join host_floor hf on hf.hostname = v.hostname
        where v.bucket >= greatest($2, coalesce(hf.floor, '-infinity'::timestamptz)) and v.bucket < $3
        group by 1
     )
     select totals.*, coalesce(visitors.visitors, 0) as visitors
       from totals left join visitors using (t)
      order by totals.t`,
    [hosts, new Date(from), new Date(to), interval, floors]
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
  client: Pool,
  hosts: string[],
  floors: Array<Date | null>,
  from: number,
  to: number
): Promise<TrafficPoint[]> {
  const { rows } = await client.query(
    `with host_floor as (
       select * from unnest($1::text[], $4::timestamptz[]) as u(hostname, floor)
     ), minute_totals as (
       select (m.bucket at time zone 'UTC')::date as day,
              sum(m.requests) as requests, sum(m.bytes_in) as bytes_in,
              sum(m.bytes_out) as bytes_out, ${STATUS_SUM_M},
              ${METHOD_SUM_M}, bool_or(m.approximate) as approximate
         from plane_traffic_minute m
         join host_floor hf on hf.hostname = m.hostname
        where m.bucket >= greatest($2, coalesce(hf.floor, '-infinity'::timestamptz)) and m.bucket < $3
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
         join host_floor hf on hf.hostname = v.hostname
        where v.bucket >= greatest($2, coalesce(hf.floor, '-infinity'::timestamptz)) and v.bucket < $3
          and not exists (
            select 1 from plane_traffic_day d
             where d.cell_id = m.cell_id and d.hostname = m.hostname
               and d.day = (m.bucket at time zone 'UTC')::date
               and d.day < (now() at time zone 'UTC')::date
          )
        group by 1
     ), recent as (
       select minute_totals.day, minute_totals.requests, minute_totals.bytes_in,
              minute_totals.bytes_out, ${STATUS_SELECT}, ${METHOD_SELECT},
              coalesce(minute_visitors.visitors, 0) as visitors,
              minute_totals.approximate
         from minute_totals left join minute_visitors using (day)
     ), rolled as (
       select d.day, d.requests, d.bytes_in, d.bytes_out, ${STATUS_SELECT},
              ${METHOD_SELECT}, d.visitors, d.approximate
         from plane_traffic_day d
         join host_floor hf on hf.hostname = d.hostname
        where d.day >= greatest(($2::timestamptz at time zone 'UTC')::date,
                                coalesce(((hf.floor at time zone 'UTC') + interval '1 day')::date, '-infinity'::date))
          and d.day < ($3::timestamptz at time zone 'UTC')::date
          and d.day < (now() at time zone 'UTC')::date
     )
     select day, sum(requests) as requests, sum(bytes_in) as bytes_in,
            sum(bytes_out) as bytes_out, ${STATUS_CLASSES.map((key) => `sum(status_${key}) as status_${key}`).join(', ')},
            ${METHODS.map((key) => `sum(method_${key.toLowerCase()}) as method_${key.toLowerCase()}`).join(', ')},
            sum(visitors) as visitors, bool_or(approximate) as approximate
       from (select * from recent union all select * from rolled) allrows
      group by day
      order by day`,
    [hosts, new Date(from), new Date(to), floors]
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

/** Distinct visitors across the whole range: minute hashes while retained,
 * daily per-host counts for older days. Because the salt rotates daily, a
 * hash cannot match across days, so summing day-level counts is the exact
 * "one visitor per UTC day" answer. */
async function queryVisitors(
  client: Pool,
  hosts: string[],
  floors: Array<Date | null>,
  from: number,
  to: number
): Promise<number> {
  const { rows } = await client.query(
    `with host_floor as (
       select * from unnest($1::text[], $4::timestamptz[]) as u(hostname, floor)
     )
     select
       (select count(distinct v.visitor_hash)
          from plane_traffic_visitor_minute v
          join plane_traffic_minute m
            on m.cell_id = v.cell_id and m.hostname = v.hostname and m.bucket = v.bucket
          join host_floor hf on hf.hostname = v.hostname
         where v.bucket >= greatest($2, coalesce(hf.floor, '-infinity'::timestamptz)) and v.bucket < $3
           and not exists (
             select 1 from plane_traffic_day d
              where d.cell_id = m.cell_id and d.hostname = m.hostname
                and d.day = (m.bucket at time zone 'UTC')::date
                and d.day < (now() at time zone 'UTC')::date
           )) as recent,
       (select coalesce(sum(visitors), 0) from plane_traffic_day d
         join host_floor hf on hf.hostname = d.hostname
         where d.day >= greatest(($2::timestamptz at time zone 'UTC')::date,
                                 coalesce(((hf.floor at time zone 'UTC') + interval '1 day')::date, '-infinity'::date))
           and d.day < ($3::timestamptz at time zone 'UTC')::date
           and d.day < (now() at time zone 'UTC')::date) as rolled`,
    [hosts, new Date(from), new Date(to), floors]
  )
  const row = (rows[0] ?? {}) as { recent?: unknown; rolled?: unknown }
  return num(row.recent) + num(row.rolled)
}

async function queryHosts(
  client: Pool,
  hosts: string[],
  floors: Array<Date | null>,
  from: number,
  to: number
): Promise<TrafficHostRow[]> {
  const { rows } = await client.query(
    `with host_floor as (
       select * from unnest($1::text[], $4::timestamptz[]) as u(hostname, floor)
     ), minute_totals as (
       select m.hostname, sum(m.requests) as requests, sum(m.bytes_in) as bytes_in,
              sum(m.bytes_out) as bytes_out, bool_or(m.approximate) as approximate
         from plane_traffic_minute m
         join host_floor hf on hf.hostname = m.hostname
        where m.bucket >= greatest($2, coalesce(hf.floor, '-infinity'::timestamptz)) and m.bucket < $3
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
         join host_floor hf on hf.hostname = v.hostname
        where v.bucket >= greatest($2, coalesce(hf.floor, '-infinity'::timestamptz)) and v.bucket < $3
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
         join host_floor hf on hf.hostname = d.hostname
        where d.day >= greatest(($2::timestamptz at time zone 'UTC')::date,
                                coalesce(((hf.floor at time zone 'UTC') + interval '1 day')::date, '-infinity'::date))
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
    [hosts, new Date(from), new Date(to), floors]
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
  client: Pool,
  hosts: string[],
  floors: Array<Date | null>,
  from: number,
  to: number,
  top: number
): Promise<Array<{ path: string; requests: number; bytesOut: number }>> {
  const { rows } = await client.query(
    `with host_floor as (
       select * from unnest($1::text[], $5::timestamptz[]) as u(hostname, floor)
     ), recent as (
       select p.path, sum(p.requests) as requests, sum(p.bytes_out) as bytes_out
         from plane_traffic_path_minute p
         join plane_traffic_minute m
           on m.cell_id = p.cell_id and m.hostname = p.hostname and m.bucket = p.bucket
         join host_floor hf on hf.hostname = p.hostname
        where p.bucket >= greatest($2, coalesce(hf.floor, '-infinity'::timestamptz)) and p.bucket < $3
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
         join host_floor hf on hf.hostname = p.hostname
        where p.day >= greatest(($2::timestamptz at time zone 'UTC')::date,
                                coalesce(((hf.floor at time zone 'UTC') + interval '1 day')::date, '-infinity'::date))
          and p.day < ($3::timestamptz at time zone 'UTC')::date
          and p.day < (now() at time zone 'UTC')::date
        group by p.path
     )
     select path, sum(requests) as requests, sum(bytes_out) as bytes_out
       from (select * from recent union all select * from rolled) allrows
      group by path
      order by requests desc, path
      limit $4`,
    [hosts, new Date(from), new Date(to), top, floors]
  )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    path: String(row.path),
    requests: num(row.requests),
    bytesOut: num(row.bytes_out),
  }))
}

async function queryCountries(
  client: Pool,
  hosts: string[],
  floors: Array<Date | null>,
  from: number,
  to: number,
  top: number
): Promise<Array<{ country: string; requests: number }>> {
  const { rows } = await client.query(
    `with host_floor as (
       select * from unnest($1::text[], $5::timestamptz[]) as u(hostname, floor)
     ), recent as (
       select c.country, sum(c.requests) as requests
         from plane_traffic_country_minute c
         join plane_traffic_minute m
           on m.cell_id = c.cell_id and m.hostname = c.hostname and m.bucket = c.bucket
         join host_floor hf on hf.hostname = c.hostname
        where c.bucket >= greatest($2, coalesce(hf.floor, '-infinity'::timestamptz)) and c.bucket < $3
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
         join host_floor hf on hf.hostname = c.hostname
        where c.day >= greatest(($2::timestamptz at time zone 'UTC')::date,
                                coalesce(((hf.floor at time zone 'UTC') + interval '1 day')::date, '-infinity'::date))
          and c.day < ($3::timestamptz at time zone 'UTC')::date
          and c.day < (now() at time zone 'UTC')::date
        group by c.country
     )
     select country, sum(requests) as requests
       from (select * from recent union all select * from rolled) allrows
      group by country
      order by requests desc, country
      limit $4`,
    [hosts, new Date(from), new Date(to), top, floors]
  )
  return (rows as Array<Record<string, unknown>>).map((row) => ({
    country: String(row.country),
    requests: num(row.requests),
  }))
}

async function enabledTopPathHosts(client: Pool, hosts: string[]): Promise<string[]> {
  if (hosts.length === 0) return []
  const settings = await hostSettings(client, hosts)
  return hosts.filter((host) => settings.get(host)?.topPathsEnabled === true)
}

export async function queryTraffic(
  pool: Pool,
  query: TrafficQuery
): Promise<TrafficAnalyticsResult> {
  const allHosts = await teamHostnames(pool, query.teamId)
  if (allHosts.length === 0) {
    throw new OfControlError(404, 'No hostnames are attached to this team', 'OF_TRAFFIC_NO_HOSTS')
  }
  if (query.hostname && !allHosts.includes(query.hostname)) {
    throw new OfControlError(
      404,
      'Hostname is not attached to this team',
      'OF_TRAFFIC_HOST_NOT_FOUND'
    )
  }
  const hosts = query.hostname ? [query.hostname] : allHosts
  // Claim floors restrict every read to buckets at or after the team's
  // current claim generation: rows a hostname accumulated under a previous
  // owner stay invisible to its new owner instead of leaking across.
  const floors = await hostnameClaimFloors(pool, query.teamId, hosts)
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
  const points =
    query.granularity === 'day'
      ? await queryDaySeries(pool, hosts, floors, range.from, range.to)
      : await queryMinuteSeries(
          pool,
          hosts,
          floors,
          range.from,
          range.to,
          query.granularity === 'minute' ? 'minute' : 'hour'
        )
  const totals = {
    requests: 0,
    bytesIn: 0,
    bytesOut: 0,
    visitors: await queryVisitors(pool, hosts, floors, range.from, range.to),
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
    queryHosts(pool, hosts, floors, range.from, range.to),
    enabledTopPathHosts(pool, hosts),
  ])
  const topPathsEnabled = topPathHosts.length > 0
  // floors are positional over hosts; realign them onto the top-path subset
  const floorByHost = new Map(hosts.map((host, i) => [host, floors[i] ?? null]))
  const topPathFloors = topPathHosts.map((host) => floorByHost.get(host) ?? null)
  const [topPaths, topCountries] = await Promise.all([
    topPathsEnabled
      ? queryPaths(pool, topPathHosts, topPathFloors, range.from, range.to, query.top)
      : [],
    queryCountries(pool, hosts, floors, range.from, range.to, query.top),
  ])
  return {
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
