import type { MetricsStore } from './metrics/store.js'
import type { Series } from './metrics/types.js'

const METRIC = 'queryLatency'

/** Drop float noise from summing fractional seconds (0.08 + 0.4 is not 0.48). */
const decimal = (n: number) => Number(n.toPrecision(12))

/** Points of a series by slot start. */
const bySlot = (s: Series | undefined) => new Map((s?.points ?? []).map((p) => [p.t, p]))

const ERROR_CLASSES = ['constraint', 'syntax', 'timeout', 'busy', 'other'] as const
type ErrorClass = (typeof ERROR_CLASSES)[number]
export type D1QueryErrors = Record<ErrorClass, number>

const zeroErrors = (): D1QueryErrors => ({
  constraint: 0,
  syntax: 0,
  timeout: 0,
  busy: 0,
  other: 0,
})

export interface D1QuerySlot {
  startMs: number
  /** Newest contributing sample in the slot; null when nothing was reported. */
  sampledAtMs: number | null
  /** Window-delta counts summed over the slot: statements SQLite's readonly
   * verdict split into reads/writes. Null when the slot has no samples —
   * never a fabricated zero. */
  reads: number | null
  writes: number | null
  /** Rows materialized into result sets (not rows examined) / `total_changes`. */
  rowsRead: number | null
  rowsWritten: number | null
  /** Errored statements by primary result-code class. Errors carry no latency
   * sample: the statement did not complete. */
  errors: D1QueryErrors | null
  latencyCount: number | null
  meanMs: number | null
  /** Bucket upper bound in ms — the exact value inside a bucket is unknown.
   * Null when the quantile falls beyond the last finite bucket (a tail the
   * layout cannot bound), never an understated guess. */
  p50Ms: number | null
  p99Ms: number | null
  largestBoundMs: number | null
}

interface SeriesRead {
  counts: Map<string, Map<number, { t: number; v: number | null; lastTs?: number }>>
  errors: Map<string, Map<number, { t: number; v: number | null; lastTs?: number }>>
  sampled: Map<number, { t: number; v: number | null; lastTs?: number }>
  quantiles: Map<string, Map<number, { t: number; v: number | null; lastTs?: number }>>
  largest: Map<number, number>
  latencyCount: Map<number, { t: number; v: number | null; lastTs?: number }>
  latencySum: Map<number, { t: number; v: number | null; lastTs?: number }>
}

function readSeries(
  store: MetricsStore,
  cell: string,
  databaseId: string,
  sinceMs: number,
  untilMs: number,
  stepMs: number
): SeriesRead {
  // The window includes `untilMs`; the store reads [from, to).
  const range = {
    match: { cell, kind: 'd1', id: databaseId },
    from: sinceMs,
    to: untilMs + 1,
    step: stepMs,
  }
  const counts = new Map(
    store
      .query('resource', {
        ...range,
        metric: ['queryReads', 'queryWrites', 'rowsRead', 'rowsWritten'],
        agg: 'sum',
      })
      .map((s) => [s.metric, bySlot(s)])
  )
  const errors = new Map(
    store
      .query('resource', {
        ...range,
        metric: 'queryErrors',
        agg: 'sum',
        groupBy: ['class'],
      })
      .map((s) => [s.labels.class ?? '', bySlot(s)])
  )
  const [latest] = store.query('resource', {
    ...range,
    metric: 'queryLatency_count',
    agg: 'last',
  })
  const latency = new Map(
    store
      .query('resource', {
        ...range,
        metric: [`${METRIC}_count`, `${METRIC}_sum`],
        agg: 'sum',
      })
      .map((s) => [s.metric, bySlot(s)])
  )
  const quantiles = new Map(
    store
      .histogramQuantiles('resource', { ...range, metric: METRIC, q: [0.5, 0.99] })
      .map((s) => [s.labels.q ?? '', bySlot(s)])
  )
  const largest = new Map<number, number>()
  for (const s of store.query('resource', {
    ...range,
    metric: `${METRIC}_bucket`,
    agg: 'sum',
    groupBy: ['le'],
  })) {
    const le = Number(s.labels.le)
    if (!Number.isFinite(le)) continue
    for (const p of s.points) {
      if (p.v !== null) largest.set(p.t, Math.max(largest.get(p.t) ?? -Infinity, le))
    }
  }
  return {
    counts,
    errors,
    sampled: bySlot(latest),
    quantiles,
    largest,
    latencyCount: latency.get(`${METRIC}_count`) ?? new Map(),
    latencySum: latency.get(`${METRIC}_sum`) ?? new Map(),
  }
}

function slotAt(read: SeriesRead, startMs: number): D1QuerySlot {
  const get = (metric: string) => read.counts.get(metric)?.get(startMs)?.v ?? null
  const count = read.latencyCount.get(startMs)?.v ?? null
  const sum = read.latencySum.get(startMs)?.v ?? null
  const sampled = count !== null ? (read.sampled.get(startMs)?.lastTs ?? null) : null
  let errors: D1QueryErrors | null = null
  if (sampled !== null) {
    errors = zeroErrors()
    for (const cls of ERROR_CLASSES) {
      errors[cls] = read.errors.get(cls)?.get(startMs)?.v ?? 0
    }
  }
  const bound = read.largest.get(startMs)
  return {
    startMs,
    sampledAtMs: sampled,
    reads: get('queryReads'),
    writes: get('queryWrites'),
    rowsRead: get('rowsRead'),
    rowsWritten: get('rowsWritten'),
    errors,
    latencyCount: count,
    meanMs: count && sum !== null ? decimal((sum * 1000) / count) : null,
    p50Ms: read.quantiles.get('0.5')?.get(startMs)?.v ?? null,
    p99Ms: read.quantiles.get('0.99')?.get(startMs)?.v ?? null,
    largestBoundMs: count && bound !== undefined ? bound * 1000 : null,
  }
}

/** Query-rate and latency series for one D1 database, per step slot. The
 * store merges window deltas before slotting them; because the cell reports
 * deltas (never cumulative counters), a runtime restart cannot produce a
 * negative rate and a retried report dedupes exactly once. */
export function d1QuerySeries(
  store: MetricsStore,
  cell: string,
  databaseId: string,
  windowMs: number,
  stepMs: number
) {
  const untilMs = Date.now()
  const sinceMs = untilMs - windowMs
  const read = readSeries(store, cell, databaseId, sinceMs, untilMs, stepMs)
  const points: D1QuerySlot[] = []
  for (let startMs = Math.floor(sinceMs / stepMs) * stepMs; startMs <= untilMs; startMs += stepMs) {
    points.push(slotAt(read, startMs))
  }
  return { source: 'runtime' as const, windowMs, stepMs, sinceMs, untilMs, points }
}

/** Whole-window totals for the overview cards, exact over [now-windowMs,
 * now]: the single-slot window trick (`step = to`) puts every row in slot 0,
 * the same read `metricsAggregateFromStore` uses. Null when the runtime
 * never reported query counters in the window (too old to count, or no
 * traffic since creation — indistinguishable at series level, so the console
 * words it as "not reported"). Quantiles cover every completed statement in
 * the window, not a per-slot peak. */
export function d1QueryTotals(
  store: MetricsStore,
  cell: string,
  databaseId: string,
  windowMs: number
) {
  const to = Date.now() + 1
  const from = to - 1 - windowMs
  // Slots align to floor(ts/step)*step; a step of `to` puts the whole window
  // in slot 0 and the store reads only rows in [from, to).
  const range = {
    match: { cell, kind: 'd1', id: databaseId },
    from,
    to,
    step: Math.max(to, 1),
  }
  const totals = new Map(
    store
      .query('resource', {
        ...range,
        metric: [
          'queryReads',
          'queryWrites',
          'rowsRead',
          'rowsWritten',
          `${METRIC}_count`,
          `${METRIC}_sum`,
        ],
        agg: 'sum',
      })
      .map((s) => [s.metric, s.points[0]?.v ?? 0])
  )
  const [latest] = store.query('resource', {
    ...range,
    metric: 'queryLatency_count',
    agg: 'last',
  })
  if (latest?.points[0]?.lastTs === undefined || latest?.points[0]?.lastTs === null) return null
  const errors = zeroErrors()
  for (const s of store.query('resource', {
    ...range,
    metric: 'queryErrors',
    agg: 'sum',
    groupBy: ['class'],
  })) {
    const cls = s.labels.class as ErrorClass | undefined
    if (cls && cls in errors) errors[cls] = s.points[0]?.v ?? 0
  }
  const quantiles = new Map(
    store
      .histogramQuantiles('resource', { ...range, metric: METRIC, q: [0.5, 0.99] })
      .map((s) => [s.labels.q, s.points[0]?.v ?? null])
  )
  let largest: number | undefined
  for (const s of store.query('resource', {
    ...range,
    metric: `${METRIC}_bucket`,
    agg: 'sum',
    groupBy: ['le'],
  })) {
    const le = Number(s.labels.le)
    if (!Number.isFinite(le) || s.points[0]?.v === null) continue
    largest = Math.max(largest ?? -Infinity, le)
  }
  const count = totals.get(`${METRIC}_count`) ?? 0
  const sum = totals.get(`${METRIC}_sum`) ?? 0
  return {
    windowMs,
    reads: totals.get('queryReads') ?? 0,
    writes: totals.get('queryWrites') ?? 0,
    rowsRead: totals.get('rowsRead') ?? 0,
    rowsWritten: totals.get('rowsWritten') ?? 0,
    errors,
    latencyCount: count,
    meanMs: count && sum > 0 ? decimal((sum * 1000) / count) : null,
    p50Ms: quantiles.get('0.5') ?? null,
    p99Ms: quantiles.get('0.99') ?? null,
    largestBoundMs: count && largest !== undefined ? largest * 1000 : null,
  }
}
