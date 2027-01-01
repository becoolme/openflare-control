import { formatUnit } from './format'

export interface MetricRange {
  key: '1h' | '24h' | '7d' | '30d'
  ms: number
  /** Bucket width asked of the plane; keeps each chart near 60-360 points. */
  stepMs: number
}

export const METRIC_RANGES: readonly MetricRange[] = [
  { key: '1h', ms: 3_600_000, stepMs: 60_000 },
  { key: '24h', ms: 86_400_000, stepMs: 300_000 },
  { key: '7d', ms: 604_800_000, stepMs: 1_800_000 },
  { key: '30d', ms: 2_592_000_000, stepMs: 7_200_000 },
]

export const DEFAULT_METRIC_RANGE: MetricRange['key'] = '24h'

/** Compact range label in the active console locale (`24h` in English, the localized hour unit in zh-CN). */
export function metricRangeLabel(key: MetricRange['key']): string {
  return key === '1h'
    ? formatUnit(1, 'hour', { unitDisplay: 'narrow' })
    : key === '24h'
      ? formatUnit(24, 'hour', { unitDisplay: 'narrow' })
      : formatUnit(key === '7d' ? 7 : 30, 'day', { unitDisplay: 'narrow' })
}

/** `from`/`to`/`step` for a range ending now. */
export function metricWindow(key: MetricRange['key'], now = Date.now()) {
  const range = METRIC_RANGES.find((r) => r.key === key) ?? METRIC_RANGES[1]!
  return { from: now - range.ms, to: now, step: range.stepMs }
}
