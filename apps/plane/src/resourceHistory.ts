import type { Pool, PoolClient } from 'pg'
import { createHash } from 'node:crypto'
import { OfControlError } from 'openflare-control'
import type { CellReport, CellReportResources } from './cellReport.js'
import { DO_USAGE_FIELDS, ingestCellReport } from './metrics/ingest.js'
import type { MetricsStore } from './metrics/store.js'

/** Same placement-match skew the meter batch route applies — a cell may
 * attribute usage slightly outside a worker's exact tenure, never arbitrarily
 * far. */
const METER_PLACEMENT_SKEW_MS = 120_000

const fiveMinutes = 300_000
const hour = 3_600_000
const periods = new Map([
  ['1h', { window: hour, step: fiveMinutes }],
  ['24h', { window: 24 * hour, step: hour }],
  ['7d', { window: 168 * hour, step: 6 * hour }],
])
type Kind = 'd1' | 'queue' | 'do' | 'workflow' | 'r2'
type Values = Record<string, number | null>
interface Observation {
  kind: Kind
  owner: string
  name: string
  ms: number
  values: Values
  partial: boolean
}

export function observations(resources: CellReportResources): Observation[] {
  const result: Observation[] = []
  const ms = resources.sampledAtMs
  for (const [name, { sizeBytes, pageCount, pageSize, tableCount, indexCount }] of Object.entries(
    resources.d1
  )) {
    result.push({
      kind: 'd1',
      owner: '',
      name,
      ms,
      values: { sizeBytes, pageCount, pageSize, tableCount, indexCount },
      partial: false,
    })
  }
  for (const [name, q] of Object.entries(resources.queues)) {
    const gauge = (value: number) => (value < 0 ? null : value)
    result.push({
      kind: 'queue',
      owner: '',
      name,
      ms,
      partial: false,
      values: {
        backlog: gauge(q.backlog),
        backlogBytes: gauge(q.backlogBytes),
        visible: gauge(q.visible),
        inFlight: gauge(q.inFlight),
        delayed: gauge(q.delayed),
        deadLetterDepth: gauge(q.dead),
        oldestMessageAgeMs:
          q.oldestMessageTimestampMs === null || q.oldestMessageTimestampMs < 0
            ? null
            : Math.max(0, ms - q.oldestMessageTimestampMs),
      },
    })
  }
  for (const [kind, workers] of [
    ['do', resources.durableObjects],
    ['workflow', resources.workflows],
  ] as const) {
    for (const [owner, classes] of Object.entries(workers)) {
      for (const [name, set] of Object.entries(classes)) {
        result.push({
          kind,
          owner,
          name,
          ms: set.sampledAtMs,
          values: { instances: set.instanceCount, storageBytes: set.storageBytes },
          partial: set.truncated,
        })
      }
    }
  }
  return result.filter((row) => Number.isFinite(new Date(row.ms).getTime()))
}

function queryHash(shape: string): string {
  return createHash('sha256').update(shape).digest('hex')
}

/** Idempotently store the explicit opt-in minute buckets. Runtime buckets are
 * cumulative within their minute and keyed by UTC bucket start, so retries or
 * overlapping current-minute samples upsert the newest version of the same
 * bucket rather than double-counting. */
async function storeD1QueryShapes(
  client: PoolClient,
  cellId: string,
  resources: CellReportResources
): Promise<void> {
  for (const [databaseId, stats] of Object.entries(resources.d1)) {
    const capture = stats.queryShapes
    if (!capture?.captureEnabled) continue
    for (const bucket of capture.buckets) {
      for (const shape of bucket.shapes) {
        const hash = queryHash(shape.shape)
        await client.query(
          `insert into plane_d1_query_shapes(database_id,query_hash,shape,last_seen_at)
           values($1,$2,$3,to_timestamp($4::double precision/1000))
           on conflict(database_id,query_hash) do update set
             last_seen_at=greatest(plane_d1_query_shapes.last_seen_at,excluded.last_seen_at)`,
          [databaseId, hash, shape.shape, shape.lastSeenMs]
        )
        await client.query(
          `insert into plane_d1_query_shape_buckets(
             cell_id,database_id,query_hash,source,bucket_start_ms,count,errors,rows_read,rows_written,
             total_seconds,max_seconds,last_seen_ms,latency_buckets,complete,dropped_shapes,updated_at)
           values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,now())
           on conflict(cell_id,database_id,query_hash,source,bucket_start_ms) do update set
             count=excluded.count, errors=excluded.errors, rows_read=excluded.rows_read,
             rows_written=excluded.rows_written, total_seconds=excluded.total_seconds,
             max_seconds=excluded.max_seconds, last_seen_ms=excluded.last_seen_ms,
             latency_buckets=excluded.latency_buckets, complete=excluded.complete,
             dropped_shapes=excluded.dropped_shapes, updated_at=now()`,
          [
            cellId,
            databaseId,
            hash,
            shape.source,
            bucket.bucketStartMs,
            shape.count,
            shape.errors,
            shape.rowsRead,
            shape.rowsWritten,
            shape.totalSeconds,
            shape.maxSeconds,
            shape.lastSeenMs,
            JSON.stringify(shape.latencyBuckets),
            bucket.complete,
            bucket.droppedShapes,
          ]
        )
      }
    }
  }
}

/** Metrics go to the store; Postgres keeps only billing CPU and the latest
 * resource snapshot. Both writes are idempotent and run even for a deduped
 * report, so a retry after a failed Postgres write still lands them. */
export async function storeCellReport(
  pool: Pool,
  store: MetricsStore,
  report: CellReport,
  sampledAt: Date
) {
  const connection = await pool.connect()
  try {
    // #999: the report's team/tenant labels are cell-controlled input, but
    // they end up in series labels that user alert rules match by team and
    // in the billing CPU write. The plane's own records are the only
    // source of truth: derive each container's team from plane_containers
    // and drop tenant usage for teams with nothing serving on this cell —
    // before any store or Postgres write, so every downstream consumer
    // (metrics labels and the plane_usage_report_cpu billing insert alike)
    // sees only honest attribution.
    const ownership = await connection.query(
      `select container_id, team_id from plane_containers where cluster_id=$1`,
      [report.cellId]
    )
    const containerTeams = new Map(
      ownership.rows.map((row) => [String(row.container_id), String(row.team_id)])
    )
    // Tenant validity is time-aware: usage for window [start,end] is honest
    // only when a worker of the team was placed on this cell for that whole
    // window (within the same skew allowance the meter route applies), per
    // the trigger-maintained placement history. plane_workers.cluster_id
    // alone would both forgive forgery after a move and drop honest usage
    // reported just after one.
    const validTeams = new Set<string>()
    for (const row of (
      await connection.query(
        // Derivation mirrors the meter rollup: the worker id embeds the
        // team before its first colon, and the placement row survives the
        // worker's move or deletion — joining plane_workers here would drop
        // exactly the honest end-of-tenure usage placements exist to cover.
        `select distinct split_part(p.worker_id, ':', 1) as team_id
           from plane_worker_placements p
          where p.cell_id = $1
            and strpos(p.worker_id, ':') > 1
            and p.placed_at <= $2
            and (p.removed_at is null or p.removed_at >= $3)`,
        [
          report.cellId,
          new Date(report.sampledAtMs - (report.windowMs || 0) + METER_PLACEMENT_SKEW_MS),
          new Date(report.sampledAtMs - METER_PLACEMENT_SKEW_MS),
        ]
      )
    ).rows) {
      validTeams.add(String(row.team_id))
    }
    for (const pod of report.pods) {
      pod.tenants = pod.tenants.filter((tenant) => validTeams.has(tenant.tenantId))
    }
    if (report.containers) {
      report.containers = report.containers.flatMap((container) => {
        const teamId = containerTeams.get(container.containerId)
        return teamId === undefined ? [] : [{ ...container, teamId }]
      })
    }
    const { deduped } = ingestCellReport(store, report)
    const { resources } = report
    await connection.query('begin')
    await connection.query(
      `insert into plane_team_cpu_usage(team_id,sampled_at,cell_id,cpu_ms)
      select t.team_id,$2,$3,s.cpu_ms from plane_usage_report_cpu($1::jsonb) s
      join plane_teams t on t.team_id=s.team_id and $2>=t.created_at on conflict do nothing`,
      [{ pods: report.pods }, sampledAt, report.cellId]
    )
    if (resources) {
      const resourceAt = new Date(resources.sampledAtMs)
      if (Number.isFinite(resourceAt.getTime())) {
        await connection.query(
          `insert into plane_cell_resources(cell_id,sampled_at,payload)
          values($1,$2,$3) on conflict(cell_id) do update set sampled_at=excluded.sampled_at,
          payload=excluded.payload,updated_at=now() where excluded.sampled_at > plane_cell_resources.sampled_at`,
          [report.cellId, resourceAt, resources]
        )
        await storeD1QueryShapes(connection, report.cellId, resources)
      }
    }
    await connection.query('commit')
    return !deduped
  } catch (error) {
    await connection.query('rollback')
    throw error
  } finally {
    connection.release()
  }
}

const r2Scans = `select
  case when result->'sampledAtMs' is null then floor(extract(epoch from created_at)*1000)::bigint
    when jsonb_typeof(result->'sampledAtMs')='number' and result->'sampledAtMs' between '1'::jsonb and '8640000000000000'::jsonb and (result->>'sampledAtMs') ~ '^[0-9]+$' then (result->>'sampledAtMs')::bigint end as sampled_ms,
  jsonb_build_object('objects',result->'objects','sizeBytes',result->'sizeBytes') as values,
  coalesce(result->'truncated'='true'::jsonb,false) as partial
  from plane_cell_ops where cell_id=$1 and resource_key=$2 and kind='R2_STATS' and status='DONE'
  and created_at >= (select created_at from plane_r2_buckets where cluster_id=$1 and bucket_id=$2)
  and jsonb_typeof(result->'objects')='number' and result->'objects' between '0'::jsonb and '9007199254740991'::jsonb
  and jsonb_typeof(result->'sizeBytes')='number' and result->'sizeBytes' between '0'::jsonb and '9007199254740991'::jsonb
  and (result->>'objects') ~ '^[0-9]+$' and (result->>'sizeBytes') ~ '^[0-9]+$'`

/** Gauge value keys per kind, in the shape `observations` reports them. */
const valueKeys: Record<Exclude<Kind, 'r2'>, string[]> = {
  d1: ['sizeBytes', 'pageCount', 'pageSize', 'tableCount', 'indexCount'],
  queue: [
    'backlog',
    'backlogBytes',
    'visible',
    'inFlight',
    'delayed',
    'deadLetterDepth',
    'oldestMessageAgeMs',
  ],
  do: ['instances', 'storageBytes'],
  workflow: ['instances', 'storageBytes'],
}

/** Counter value keys per kind: window deltas, so a slot reads their sum over
 * the slot rather than the newest sample. Resolved per call because
 * `ingest.ts` imports this module back. */
const counterKeys = (kind: Exclude<Kind, 'r2'>): string[] =>
  kind === 'do' ? DO_USAGE_FIELDS.map(([metric]) => metric) : []

interface Sample {
  sampled_ms: number
  values: Values
  partial: boolean
}

/** Newest observation per slot from the resource bucket. Every observation
 * writes `partial`; a value stored at another instant (or not at all, as a
 * negative queue gauge) was null in that observation. Counters (DO usage) are
 * the slot's sum, null when no observation in the slot reported them. */
function storedSamples(
  metrics: MetricsStore,
  cell: string,
  kind: Exclude<Kind, 'r2'>,
  id: string,
  from: number,
  to: number,
  step: number
): Sample[] {
  const keys = valueKeys[kind]
  const series = metrics.query('resource', {
    metric: [...keys, 'partial'],
    match: { cell, kind, id },
    from,
    to,
    step,
    agg: 'last',
  })
  const byMetric = new Map(series.map((s) => [s.metric, new Map(s.points.map((p) => [p.t, p]))]))
  const counters = counterKeys(kind)
  const sums =
    counters.length === 0
      ? new Map<string, Map<number, number | null>>()
      : new Map(
          metrics
            .query('resource', {
              metric: counters,
              match: { cell, kind, id },
              from,
              to,
              step,
              agg: 'sum',
            })
            .map((s) => [s.metric, new Map(s.points.map((p) => [p.t, p.v]))])
        )
  const samples: Sample[] = []
  for (const p of byMetric.get('partial')?.values() ?? []) {
    if (p.v === null || p.lastTs === undefined) continue
    const values: Values = {}
    for (const key of keys) {
      const point = byMetric.get(key)?.get(p.t)
      values[key] = point && point.lastTs === p.lastTs ? point.v : null
    }
    for (const key of counters) values[key] = sums.get(key)?.get(p.t) ?? null
    samples.push({ sampled_ms: p.lastTs, values, partial: p.v === 1 })
  }
  return samples
}

export async function resourceHistory(
  deps: { pool: Pool; metrics: MetricsStore },
  cell: string,
  kind: Kind,
  id: string,
  createdAt: Date,
  period: string
) {
  const range = periods.get(period)
  if (!range) throw new OfControlError(400, 'history must be 1h, 24h or 7d')
  const untilMs = Date.now()
  const sinceMs = untilMs - range.window
  // Samples from before the resource existed belong to an earlier resource
  // with the same id.
  const fromMs = Math.max(new Date(createdAt).getTime(), sinceMs)
  const rows: Sample[] =
    kind === 'r2'
      ? (
          await deps.pool.query(
            `select distinct on (slot) (sampled_ms/$5::bigint)*$5 as slot,sampled_ms,values,partial
            from (${r2Scans}) s where sampled_ms between $3::bigint and $4::bigint order by slot,sampled_ms desc`,
            [cell, id, fromMs, untilMs, range.step]
          )
        ).rows
      : storedSamples(deps.metrics, cell, kind, id, fromMs, untilMs + 1, range.step)
  const samples = new Map(
    rows.map((r) => [Math.floor(Number(r.sampled_ms) / range.step) * range.step, r])
  )
  const points = []
  for (
    let startMs = Math.floor(sinceMs / range.step) * range.step;
    startMs <= untilMs;
    startMs += range.step
  ) {
    const sample = samples.get(startMs)
    points.push({
      startMs,
      sampledAtMs: sample ? Number(sample.sampled_ms) : null,
      values: sample?.values ?? null,
      partial: sample?.partial ?? null,
    })
  }
  return { period, sinceMs, untilMs, intervalMs: range.step, points }
}
