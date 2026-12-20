/**
 * Plane growth and background-job metrics.
 *
 * Two things let an operator see a scale problem before it becomes an
 * incident: how large the append-only tables have grown, and how long each
 * scheduled job takes (including ticks that overlapped a previous run).
 * Both are written to the existing `host` metrics bucket with `cell=plane,
 * node=plane`, so they use the same retention, alerting and HTTP surface as
 * the rest of the plane's own machine metrics.
 *
 * Labels stay bounded: `table` comes from a fixed allowlist and `job` is a
 * lowercase job name sanitized at the call site.
 */
import type { Point } from './types.js'
import { runWithJobContext } from '../observability.js'

export const PLANE_GROWTH_NODE = 'plane'
export const PLANE_GROWTH_CELL = 'plane'
export const DEFAULT_TABLE_GROWTH_INTERVAL_MS = 300_000
/**
 * Shortest sane sampling interval. The catalog query behind one sample can
 * take seconds on a contended Postgres; allowing sub-minute intervals (the
 * deployment env once permitted 1ms) would hammer the catalog even with
 * single-flight ticks, so anything below this is rejected.
 */
export const MIN_TABLE_GROWTH_INTERVAL_MS = 60_000

/**
 * Append-only or otherwise growth-prone tables worth trend lines. The list is
 * deliberately fixed: a label set derived from every catalog row would make
 * series cardinality follow schema changes.
 */
export const TABLE_GROWTH_TABLES = [
  'plane_audit_events',
  'plane_build_stage_logs',
  'plane_cell_ops',
  'plane_container_deletions',
  'plane_container_migration_events',
  'plane_container_migration_steps',
  'plane_container_migrations',
  'plane_d1_ops',
  'plane_d1_query_shape_buckets',
  'plane_d1_query_shapes',
  'plane_git_deployment_events',
  'plane_git_deployments',
  'plane_git_stage_logs',
  'plane_git_webhook_deliveries',
  'plane_hostnames',
  'plane_image_build_events',
  'plane_image_builds',
  'plane_logs',
  'plane_log_exports',
  'plane_log_export_cursors',
  'plane_meter_batches',
  'plane_notification_deliveries',
  'plane_publications',
  'plane_traffic_country_minute',
  'plane_traffic_day',
  'plane_traffic_minute',
  'plane_traffic_path_day',
  'plane_traffic_path_minute',
  'plane_traffic_visitor_minute',
  'plane_versions',
  'plane_worker_placements',
  'plane_workers',
] as const

const TABLE_GROWTH_SET: ReadonlySet<string> = new Set(TABLE_GROWTH_TABLES)

export interface TableSizeRow {
  table: string
  rows: number
  bytes: number
}

export interface GrowthQueryable {
  query<T extends Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>
}

export interface GrowthSink {
  write(bucket: 'host', points: Point[]): unknown
}

/** `n_live_tup` is an estimate maintained by the stats collector; relation
 * sizes are exact. Both are cheap enough to sample a few dozen tables. */
export async function readTableSizes(
  db: GrowthQueryable,
  tables: readonly string[] = TABLE_GROWTH_TABLES
): Promise<TableSizeRow[]> {
  if (tables.length === 0) return []
  const { rows } = await db.query<{ relname: string; rows: string; bytes: string }>(
    `select relname, n_live_tup::text as rows, pg_total_relation_size(relid)::text as bytes
       from pg_stat_user_tables
      where schemaname = current_schema() and relname = any($1::text[])`,
    [tables]
  )
  return rows
    .filter((row) => TABLE_GROWTH_SET.has(row.relname))
    .map((row) => ({
      table: row.relname,
      rows: Number(row.rows),
      bytes: Number(row.bytes),
    }))
}

export function tableGrowthPoints(rows: readonly TableSizeRow[], nowMs: number): Point[] {
  const points: Point[] = []
  for (const row of rows) {
    if (!TABLE_GROWTH_SET.has(row.table)) continue
    const labels = { cell: PLANE_GROWTH_CELL, node: PLANE_GROWTH_NODE, table: row.table }
    if (Number.isFinite(row.rows) && row.rows >= 0) {
      points.push({ metric: 'plane_table_rows', kind: 'gauge', labels, ts: nowMs, value: row.rows })
    }
    if (Number.isFinite(row.bytes) && row.bytes >= 0) {
      points.push({
        metric: 'plane_table_bytes',
        kind: 'gauge',
        labels,
        ts: nowMs,
        value: row.bytes,
      })
    }
  }
  return points
}

export async function writeTableGrowth(
  db: GrowthQueryable,
  sink: GrowthSink,
  opts: { tables?: readonly string[]; now?: number } = {}
): Promise<number> {
  const rows = await readTableSizes(db, opts.tables)
  const points = tableGrowthPoints(rows, opts.now ?? Date.now())
  if (points.length > 0) sink.write('host', points)
  return rows.length
}

export function startTableGrowthSampler(
  db: GrowthQueryable,
  sink: GrowthSink,
  opts: {
    intervalMs?: number
    tables?: readonly string[]
    log?: (msg: string, extra?: object) => void
    reportError?: (error: unknown) => void
  } = {}
): { stop(): void; runOnce(): Promise<void> } {
  const intervalMs = opts.intervalMs ?? DEFAULT_TABLE_GROWTH_INTERVAL_MS
  if (!Number.isSafeInteger(intervalMs) || intervalMs < MIN_TABLE_GROWTH_INTERVAL_MS) {
    throw new Error(
      `table growth interval must be an integer of at least ${MIN_TABLE_GROWTH_INTERVAL_MS}ms`
    )
  }
  // Single-flight, like the metrics runner: a tick that finds a previous
  // sample still awaiting its catalog query is skipped instead of stacking
  // concurrent queries (and pool connections) on an already degraded
  // Postgres. The slot frees in `finally`, so one failure cannot wedge it.
  let inFlight: Promise<void> | null = null
  let stopped = false
  const tick = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (inFlight) return inFlight
    inFlight = runWithJobContext('table-growth-sampler', async () => {
      try {
        await writeTableGrowth(db, sink, { tables: opts.tables })
      } catch (error) {
        try {
          if (opts.reportError) opts.reportError(error)
          else opts.log?.('table growth sampler failed', { error: String(error) })
        } catch {
          // ignore: a throwing reporter must not reject the tick (the
          // interval discards it, which would surface as an unhandled
          // rejection) or wedge the single-flight slot
        }
      }
    }).finally(() => {
      inFlight = null
    })
    return inFlight
  }
  const timer = setInterval(() => void tick(), intervalMs)
  timer.unref()
  return {
    stop: () => {
      stopped = true
      clearInterval(timer)
    },
    runOnce: tick,
  }
}

/** Fixed cumulative bounds; the first bucket starts below a fast sweep. */
export const JOB_DURATION_BUCKETS_SECONDS: readonly number[] = [
  0.1, 0.5, 1, 5, 10, 30, 60, 120, 300, 600, 1_800, 3_600,
]

/** A job name is a lowercase identifier from a fixed call site in main.ts. */
export function boundedJobName(job: string): string {
  const clean = job
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return clean || 'other'
}

export interface JobRunMetricInput {
  job: string
  durationMs: number
  /** True when this tick started while the same job was still running. */
  overlapped: boolean
}

/** Duration sum/count/cumulative buckets plus an overlap counter for one run. */
export function jobRunPoints(input: JobRunMetricInput, nowMs: number = Date.now()): Point[] {
  const labels = {
    cell: PLANE_GROWTH_CELL,
    node: PLANE_GROWTH_NODE,
    job: boundedJobName(input.job),
  }
  const seconds = Math.max(0, input.durationMs) / 1000
  const points: Point[] = [
    {
      metric: 'plane_job_duration_seconds_sum',
      kind: 'counter',
      labels,
      ts: nowMs,
      value: seconds,
    },
    {
      metric: 'plane_job_duration_seconds_count',
      kind: 'counter',
      labels,
      ts: nowMs,
      value: 1,
    },
  ]
  for (const le of JOB_DURATION_BUCKETS_SECONDS) {
    if (seconds <= le) {
      points.push({
        metric: 'plane_job_duration_seconds_bucket',
        kind: 'counter',
        labels: { ...labels, le: String(le) },
        ts: nowMs,
        value: 1,
      })
    }
  }
  if (input.overlapped) {
    points.push({
      metric: 'plane_job_overlap_total',
      kind: 'counter',
      labels,
      ts: nowMs,
      value: 1,
    })
  }
  return points
}
