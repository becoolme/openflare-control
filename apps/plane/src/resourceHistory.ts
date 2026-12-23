import type { Pool, PoolClient } from 'pg'
import { createHash } from 'node:crypto'
import { OfControlError } from 'openflare-control'
import type { CellReport, CellReportResources } from './cellReport.js'
import { scopeCellReport, type CellReportDrops } from './cellReportScope.js'
import { DO_USAGE_FIELDS, ingestCellReportAsync } from './metrics/ingest.js'
import type { MetricsStore } from './metrics/store.js'
import { sqlFragment } from './sqlFragment.js'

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
        messageRetentionMs: q.messageRetentionMs ?? null,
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

/** Latest bytes used per container volume, from the scoped report. Only a
 * live volume on the reporting cell (`cluster_id`) for the container the
 * entry names is updated, and an older sample never overwrites a newer one. */
async function storeVolumeUsage(
  connection: PoolClient,
  cellId: string,
  report: CellReport,
  sampledAt: Date
): Promise<void> {
  const latest = new Map<string, { container_id: string; volume_id: string; used_bytes: number }>()
  for (const container of report.containers ?? []) {
    for (const volume of container.volumes ?? []) {
      const key = `${container.containerId}\u0000${volume.volumeId}`
      const seen = latest.get(key)
      // Replicas can share a volume; keep the largest reading of this report.
      if (!seen || volume.usedBytes > seen.used_bytes) {
        latest.set(key, {
          container_id: container.containerId,
          volume_id: volume.volumeId,
          used_bytes: volume.usedBytes,
        })
      }
    }
  }
  if (latest.size === 0) return
  await connection.query(
    `update plane_container_volumes v set used_bytes=u.used_bytes, used_bytes_at=$2
       from jsonb_to_recordset($1::jsonb) as u(container_id text, volume_id text, used_bytes bigint)
      where v.volume_id=u.volume_id and v.container_id=u.container_id and v.cluster_id=$3
        and v.deleted_at is null and (v.used_bytes_at is null or v.used_bytes_at < $2)`,
    [JSON.stringify([...latest.values()]), sampledAt, cellId]
  )
}

export interface StoredCellReport {
  stored: boolean
  dropped: CellReportDrops
}

/** Metrics go to the store; Postgres keeps only billing CPU and the latest
 * resource snapshot. Both writes are idempotent and run even for a deduped
 * report, so a retry after a failed Postgres write still lands them. Ownership
 * scoping is part of this boundary, before any write, so callers cannot persist
 * identities the reporting cell does not own. */
export async function storeCellReport(
  pool: Pool,
  store: MetricsStore,
  report: CellReport,
  sampledAt: Date
): Promise<StoredCellReport> {
  const scoped = await scopeCellReport(pool, report.cellId, report)
  // Chunked and yielding: a schema-bounded but large report must not block
  // the plane's event loop in one synchronous store write.
  const { deduped } = await ingestCellReportAsync(store, scoped.report)
  const { resources } = scoped.report
  const connection = await pool.connect()
  let releaseError: Error | undefined
  try {
    await connection.query('begin')
    await connection.query(
      `insert into plane_team_cpu_usage(team_id,sampled_at,cell_id,cpu_ms)
      select t.team_id,$2,$3,s.cpu_ms from plane_usage_report_cpu($1::jsonb) s
      join plane_teams t on t.team_id=s.team_id and $2>=t.created_at on conflict do nothing`,
      [{ pods: scoped.report.pods }, sampledAt, report.cellId]
    )
    await storeVolumeUsage(connection, report.cellId, scoped.report, sampledAt)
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
    return { stored: !deduped, dropped: scoped.dropped }
  } catch (error) {
    try {
      await connection.query('rollback')
    } catch (rollbackError) {
      // ignore: destroy the client via release(error) instead of pooling a
      // broken/still-in-transaction connection; the original error wins
      releaseError =
        rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError))
    }
    throw error
  } finally {
    connection.release(releaseError)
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
    'messageRetentionMs',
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
            from (${sqlFragment(r2Scans)}) s where sampled_ms between $3::bigint and $4::bigint order by slot,sampled_ms desc`,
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
