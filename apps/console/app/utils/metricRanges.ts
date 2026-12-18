export interface MetricRange {
  key: '1h' | '24h' | '7d' | '30d'
  label: string
  ms: number
  /** Bucket width asked of the plane; keeps each chart near 60-360 points. */
  stepMs: number
}

export const METRIC_RANGES: readonly MetricRange[] = [
  { key: '1h', label: '1h', ms: 3_600_000, stepMs: 60_000 },
  { key: '24h', label: '24h', ms: 86_400_000, stepMs: 300_000 },
  { key: '7d', label: '7d', ms: 604_800_000, stepMs: 1_800_000 },
  { key: '30d', label: '30d', ms: 2_592_000_000, stepMs: 7_200_000 },
]

export const DEFAULT_METRIC_RANGE: MetricRange['key'] = '24h'

/** `from`/`to`/`step` for a range ending now. */
export function metricWindow(key: MetricRange['key'], now = Date.now()) {
  const range = METRIC_RANGES.find((r) => r.key === key) ?? METRIC_RANGES[1]!
  return { from: now - range.ms, to: now, step: range.stepMs }
}
