import type { Pool } from 'pg'
import { VrtControlError } from 'openflare-control'
import type { CellReport, CellReportResources } from './cellReport.js'
import { ingestCellReport } from './metrics/ingest.js'
import type { MetricsStore } from './metrics/store.js'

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

/** Metrics go to the store; Postgres keeps only billing CPU and the latest
 * resource snapshot. Both writes are idempotent and run even for a deduped
 * report, so a retry after a failed Postgres write still lands them. */
export async function storeCellReport(
  pool: Pool,
  store: MetricsStore,
  report: CellReport,
  sampledAt: Date
) {
  const { deduped } = ingestCellReport(store, report)
  const { resources } = report
  const connection = await pool.connect()
  try {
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

export async function resourceHistory(
  pool: Pool,
  cell: string,
  kind: Kind,
  id: string,
  createdAt: Date,
  period: string
) {
  const range = periods.get(period)
  if (!range) throw new VrtControlError(400, 'history must be 1h, 24h or 7d')
  const untilMs = Date.now()
  const sinceMs = untilMs - range.window
  const source =
    kind === 'r2'
      ? r2Scans
      : `select sampled_ms,values,partial from plane_resource_history
    where cell_id=$1 and resource_id=$2 and kind=$6 and bucket_ms >= ($3::bigint/${fiveMinutes})*${fiveMinutes} and bucket_ms <= $4`
  const args: (string | number)[] = [
    cell,
    id,
    Math.max(new Date(createdAt).getTime(), sinceMs),
    untilMs,
    range.step,
  ]
  if (kind !== 'r2') args.push(kind)
  const { rows } = await pool.query(
    `select distinct on (slot) (sampled_ms/$5::bigint)*$5 as slot,sampled_ms,values,partial
    from (${source}) s where sampled_ms between $3::bigint and $4::bigint order by slot,sampled_ms desc`,
    args
  )
  const samples = new Map(rows.map((r) => [Number(r.slot), r]))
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
