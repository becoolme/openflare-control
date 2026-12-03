import type { Pool } from 'pg'
import { percentile } from './cellReport.js'

interface Interval {
  start_ms: string
  latest_ms: string
  duration_count: string
  mean_ms: string | null
  bounds: [number, number][]
}

/** Merge cumulative counts across pods before taking quantiles. During a
 * bucket layout change only bounds shared by every nonempty histogram are
 * comparable. A zero-count histogram cannot change a quantile. */
export async function workerLatencySeries(
  pool: Pool,
  cell: string,
  workerId: string,
  windowMs: number,
  stepMs: number
) {
  const untilMs = Date.now()
  const sinceMs = untilMs - windowMs
  const { rows } = await pool.query<Interval>(
    `
    with samples as materialized (
      select (floor(extract(epoch from r.sampled_at)*1000/$5::bigint)*$5)::bigint as start_ms,
        r.id,p.ord as pod_ord,w.ord as worker_ord,r.sampled_at,w.sample->'requestDuration' as hist
      from plane_cell_metrics r
      cross join lateral jsonb_array_elements(r.payload->'pods') with ordinality p(sample,ord)
      cross join lateral jsonb_array_elements(p.sample->'workers') with ordinality w(sample,ord)
      where r.cell_id=$1 and r.sampled_at between $3 and $4 and w.sample->>'workerId'=$2
        and jsonb_typeof(w.sample->'requestDuration'->'count')='number'
    ), totals as (
      select start_ms,floor(extract(epoch from max(sampled_at))*1000)::bigint as latest_ms,
        sum((hist->>'count')::numeric) as duration_count,
        sum((hist->>'sumSeconds')::numeric)*1000/nullif(sum((hist->>'count')::numeric),0) as mean_ms,
        count(*) filter(where (hist->>'count')::numeric>0) as contributors
      from samples group by start_ms
    ), per_histogram as (
      select start_ms,id,pod_ord,worker_ord,(b->>'le')::numeric as le,
        max((b->>'count')::numeric) as cumulative
      from samples cross join lateral jsonb_array_elements(hist->'buckets') b
      where (hist->>'count')::numeric>0 and (b->>'le')::numeric>=0
      group by start_ms,id,pod_ord,worker_ord,(b->>'le')::numeric
      having count(*)=1 and max((b->>'count')::numeric)<=max((hist->>'count')::numeric)
    ), bounds as (
      select start_ms,le,sum(cumulative) as cumulative,count(*) as contributors
      from per_histogram group by start_ms,le
    )
    select t.start_ms,t.latest_ms,t.duration_count,t.mean_ms,
      coalesce(jsonb_agg(jsonb_build_array(b.le,b.cumulative) order by b.le)
        filter(where b.le is not null),'[]') as bounds
      from totals t left join bounds b using(start_ms,contributors)
      group by t.start_ms,t.latest_ms,t.duration_count,t.mean_ms
    `,
    [cell, workerId, new Date(sinceMs), new Date(untilMs), stepMs]
  )
  const observed = new Map(rows.map((row) => [Number(row.start_ms), row]))
  const points = []
  for (let startMs = Math.floor(sinceMs / stepMs) * stepMs; startMs <= untilMs; startMs += stepMs) {
    const row = observed.get(startMs)
    const count = row ? Number(row.duration_count) : null
    const buckets = new Map(row?.bounds ?? [])
    points.push({
      startMs,
      sampledAtMs: row ? Number(row.latest_ms) : null,
      count,
      meanMs: row?.mean_ms != null ? Number(row.mean_ms) : null,
      p50Ms: percentile(buckets, count ?? 0, 0.5),
      p99Ms: percentile(buckets, count ?? 0, 0.99),
      largestBoundMs: row?.bounds.length ? row.bounds[row.bounds.length - 1]![0] * 1000 : null,
    })
  }
  return { source: 'runtime' as const, windowMs, stepMs, sinceMs, untilMs, points }
}
