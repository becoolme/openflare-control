/**
 * The cell / worker metrics view (`MetricsAggregate`) computed from the
 * metrics store instead of replaying raw cell reports.
 */
import type { LatencySummary, MetricsAggregate, WorkerMetrics } from '../cellReport.js'
import { latestReportIntervalMs, sampleFreshness } from './freshness.js'
import type { MetricsStore } from './store.js'
import type { Series } from './types.js'

const COUNTERS = {
  requests: 'requests',
  errors: 'error_requests',
  serverErrors: 'server_errors',
  exceptions: 'exceptions',
  requestBytes: 'request_bytes',
  responseBytes: 'response_bytes',
  durationCount: 'request_duration_count',
  durationSumSeconds: 'request_duration_sum',
} as const
type Counter = keyof typeof COUNTERS
const COUNTER_OF = new Map<string, Counter>(
  Object.entries(COUNTERS).map(([k, m]) => [m, k as Counter])
)

interface Window {
  from: number
  to: number
  /** Slots are aligned to `floor(ts/step)*step`; a step of `to` puts the whole
   * window in the single slot 0, and the store reads only rows in [from, to). */
  step: number
}

const windowOf = (from: number, to: number): Window => ({ from, to, step: Math.max(to, 1) })

const valueOf = (s: Series | undefined) => s?.points[0]?.v ?? null
const lastTsOf = (s: Series | undefined) => s?.points[0]?.lastTs ?? null

/** Time of the cell's newest report inside [from, to), or null.
 * Every such report writes cell-bucket counters (zeros included). */
export function latestReportTs(
  store: MetricsStore,
  cell: string,
  from: number,
  to: number
): number | null {
  const [s] = store.query('cell', {
    metric: 'wakes_ok',
    match: { cell },
    ...windowOf(from, to),
    agg: 'last',
  })
  return lastTsOf(s)
}

function zeros(): Record<Counter, number> {
  return {
    requests: 0,
    errors: 0,
    serverErrors: 0,
    exceptions: 0,
    requestBytes: 0,
    responseBytes: 0,
    durationCount: 0,
    durationSumSeconds: 0,
  }
}

/** p50/p99 per quantile series, keyed by the `worker_id` label ('' ungrouped). */
function latencies(series: Series[]): Map<string, LatencySummary> {
  const out = new Map<string, LatencySummary>()
  for (const s of series) {
    const key = s.labels.worker_id ?? ''
    const summary = out.get(key) ?? { p50: null, p99: null }
    if (s.labels.q === '0.5') summary.p50 = valueOf(s)
    if (s.labels.q === '0.99') summary.p99 = valueOf(s)
    out.set(key, summary)
  }
  return out
}

/** Counters are window sums. Gauges (inflight, hibernated tenants) come from
 * the newest report in the window: a series whose last sample is older did not
 * appear in that report and contributes nothing. */
export function metricsAggregateFromStore(
  store: MetricsStore,
  args: { cell: string; workerId?: string; teamId?: string; from: number; to: number }
): MetricsAggregate {
  const { cell, workerId, teamId, from, to } = args
  const window = windowOf(from, to)
  const match: Record<string, string> = workerId ? { cell, worker_id: workerId } : { cell }
  const teamFilter = teamId ? { matchPrefix: { worker_id: `${teamId}:` } } : {}
  const reportTs = latestReportTs(store, cell, from, to)

  const byWorker = new Map<string, Record<Counter, number>>()
  const total = zeros()
  for (const s of store.query('worker', {
    metric: Object.values(COUNTERS),
    match,
    ...teamFilter,
    ...window,
    agg: 'sum',
    groupBy: ['worker_id'],
  })) {
    const key = COUNTER_OF.get(s.metric)
    const id = s.labels.worker_id
    if (!key || id === undefined) continue
    const counters = byWorker.get(id) ?? zeros()
    const v = valueOf(s) ?? 0
    counters[key] += v
    total[key] += v
    byWorker.set(id, counters)
  }

  const inflight = new Map<string, number>()
  for (const s of store.query('worker', {
    metric: 'inflight',
    match,
    ...teamFilter,
    ...window,
    agg: 'last',
    groupBy: ['worker_id'],
  })) {
    const id = s.labels.worker_id
    if (id !== undefined && reportTs !== null && lastTsOf(s) === reportTs)
      inflight.set(id, valueOf(s) ?? 0)
  }

  // One read of the histogram rows yields both the per-worker and the overall quantiles.
  const [perWorker = [], overall = []] = store.histogramQuantileSets(
    'worker',
    { metric: 'request_duration', match, ...teamFilter, ...window, q: [0.5, 0.99] },
    [['worker_id'], []]
  )
  const workerLatency = latencies(perWorker)
  const latency = latencies(overall).get('') ?? { p50: null, p99: null }

  const workers: WorkerMetrics[] = [...byWorker.entries()]
    .map(([id, c]) => ({
      workerId: id,
      requests: c.requests,
      errors: c.errors,
      serverErrors: c.serverErrors,
      exceptions: c.exceptions,
      requestBytes: c.requestBytes,
      responseBytes: c.responseBytes,
      latency: workerLatency.get(id) ?? { p50: null, p99: null },
      inflight: inflight.get(id) ?? 0,
    }))
    .sort((a, b) => a.workerId.localeCompare(b.workerId))

  let cellView: Pick<MetricsAggregate, 'cpuMs' | 'coldStarts' | 'hibernatedTenants' | 'launches'> =
    { cpuMs: null, coldStarts: null, hibernatedTenants: null, launches: null }
  if (!workerId) {
    const sums = new Map(
      teamId
        ? []
        : store
            .query('cell', {
              metric: ['wakes_ok', 'launches_ready', 'launches_failed'],
              match: { cell },
              ...window,
              agg: 'sum',
            })
            .map((s) => [s.metric, valueOf(s) ?? 0])
    )
    const [cpu] = store.query('tenant', {
      metric: 'cpu_seconds',
      match: teamId ? { cell, tenant_id: teamId } : { cell },
      ...window,
      agg: 'sum',
    })
    const [asleep] = teamId
      ? [undefined]
      : store.query('cell', {
          metric: 'hibernated_tenants',
          match: { cell },
          ...window,
          agg: 'last',
        })
    cellView = {
      cpuMs: Math.round((valueOf(cpu) ?? 0) * 1000),
      coldStarts: teamId ? null : (sums.get('wakes_ok') ?? 0),
      hibernatedTenants:
        !teamId && reportTs !== null && lastTsOf(asleep) === reportTs ? valueOf(asleep) : null,
      launches: teamId
        ? null
        : {
            ready: sums.get('launches_ready') ?? 0,
            failed: sums.get('launches_failed') ?? 0,
          },
    }
  }

  // `latestTs` is exact even on rolled tiers; it only overshoots for a window
  // that ends before the cell's newest report.
  const newest = store.latestTs('cell', { cell })
  const lastEventMs = newest !== null && newest >= from && newest < to ? newest : reportTs

  return {
    windowMs: to - from,
    requests: total.requests,
    errors: total.errors,
    serverErrors: total.serverErrors,
    exceptions: total.exceptions,
    requestBytes: total.requestBytes,
    responseBytes: total.responseBytes,
    durationCount: total.durationCount,
    durationSumSeconds: total.durationSumSeconds,
    latency,
    inflight: [...inflight.values()].reduce((n, v) => n + v, 0),
    workers,
    ...cellView,
    lastEventAt: lastEventMs !== null ? new Date(lastEventMs).toISOString() : null,
    // Freshness anchors on the newest report in the window, and only that
    // report's own window counts as the cadence (mirrors the accumulator).
    ...sampleFreshness(
      reportTs,
      reportTs !== null ? latestReportIntervalMs(store, cell, from, to, reportTs) : null
    ),
    source: 'runtime',
    note: workerId
      ? 'Per-worker CPU and cold starts are not currently attributed (CPU is reported per tenant and cold starts per pod), so both are null here.'
      : teamId
        ? "CPU sums this team's tenant CPU. Cold starts, launches and hibernated tenants are pod/cell-scoped and are null because the runtime does not attribute them to one team."
        : 'CPU sums tenant CPU. Cold starts count successful scale-to-zero wakes.',
  }
}
