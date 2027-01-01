import { latestReportIntervalMs, sampleFreshness } from './metrics/freshness.js'
import type { MetricsStore } from './metrics/store.js'
import type { Series } from './metrics/types.js'

const METRIC = 'request_duration'

/** Drop float noise from summing fractional seconds (0.08 + 0.4 is not 0.48). */
const decimal = (n: number) => Number(n.toPrecision(12))

/** Points of a series by slot start. */
const bySlot = (s: Series | undefined) => new Map((s?.points ?? []).map((p) => [p.t, p]))

/** Latency per step slot from the worker bucket. The store merges cumulative
 * counts across pods and reports before taking quantiles; during a bucket
 * layout change only bounds shared by every histogram in the slot count.
 * `notBeforeMs` (the owning team's creation time) clamps the read so a
 * recycled deterministic worker id never surfaces a previous incarnation's
 * samples: the slot grid still spans the full requested window, with
 * pre-creation slots reading as empty. */
export function workerLatencySeries(
  store: MetricsStore,
  cell: string,
  workerId: string,
  windowMs: number,
  stepMs: number,
  notBeforeMs?: number
) {
  const untilMs = Date.now()
  const sinceMs = untilMs - windowMs
  const fromMs =
    notBeforeMs !== undefined && Number.isFinite(notBeforeMs)
      ? Math.max(sinceMs, notBeforeMs)
      : sinceMs
  // The window includes `untilMs`; the store reads [from, to).
  const range = {
    match: { cell, worker_id: workerId },
    from: fromMs,
    to: untilMs + 1,
    step: stepMs,
  }

  const sums = new Map(
    store
      .query('worker', { ...range, metric: [`${METRIC}_count`, `${METRIC}_sum`], agg: 'sum' })
      .map((s) => [s.metric, bySlot(s)])
  )
  const counts = sums.get(`${METRIC}_count`) ?? new Map()
  const seconds = sums.get(`${METRIC}_sum`) ?? new Map()
  const [latest] = store.query('worker', { ...range, metric: `${METRIC}_count`, agg: 'last' })
  const sampled = bySlot(latest)
  const quantiles = new Map(
    store
      .histogramQuantiles('worker', { ...range, metric: METRIC, q: [0.5, 0.99] })
      .map((s) => [s.labels.q, bySlot(s)])
  )
  const largest = new Map<number, number>()
  for (const s of store.query('worker', {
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

  const points = []
  for (let startMs = Math.floor(sinceMs / stepMs) * stepMs; startMs <= untilMs; startMs += stepMs) {
    const count = counts.get(startMs)?.v ?? null
    const sum = seconds.get(startMs)?.v ?? null
    const bound = largest.get(startMs)
    points.push({
      startMs,
      sampledAtMs: count !== null ? (sampled.get(startMs)?.lastTs ?? null) : null,
      count,
      meanMs: count && sum !== null ? decimal((sum * 1000) / count) : null,
      p50Ms: quantiles.get('0.5')?.get(startMs)?.v ?? null,
      p99Ms: quantiles.get('0.99')?.get(startMs)?.v ?? null,
      largestBoundMs: count && bound !== undefined ? bound * 1000 : null,
    })
  }
  const sampledAtMs = points.reduce<number | null>(
    (latest, p) =>
      p.sampledAtMs !== null && (latest === null || p.sampledAtMs > latest)
        ? p.sampledAtMs
        : latest,
    null
  )
  return {
    source: 'runtime' as const,
    windowMs,
    stepMs,
    sinceMs,
    untilMs,
    // Same freshness vocabulary as the metrics aggregate: the newest report
    // that contributed a point, its observed cadence, and the due time.
    ...sampleFreshness(
      sampledAtMs,
      sampledAtMs !== null
        ? latestReportIntervalMs(store, cell, fromMs, untilMs + 1, sampledAtMs)
        : null
    ),
    points,
  }
}
