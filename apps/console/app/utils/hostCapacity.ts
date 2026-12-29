import type { MetricSeries } from '../composables/useConsoleApi'

/**
 * Looks up the machine capacity (CPU count, memory or disk bytes) sampled with
 * a usage series: same cell, node and mount, same bucket. `null` where the
 * host did not report it (older runtimes, older samples), never a guess.
 */
export function capacityAt(
  usage: MetricSeries,
  totals: readonly MetricSeries[]
): (t: number) => number | null {
  const match = totals.find((s) =>
    ['cell', 'node', 'mount'].every((label) => s.labels[label] === usage.labels[label])
  )
  const at = new Map(match?.points.map((p) => [p.t, p.v]))
  return (t) => {
    const total = at.get(t)
    return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : null
  }
}
