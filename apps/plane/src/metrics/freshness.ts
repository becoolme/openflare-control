/**
 * Sampling freshness shared by the runtime metrics, meter usage-series and
 * queue-stats read surfaces: `sampledAt` says when the newest sample behind
 * the values was taken, `sampleIntervalMs` is the source's observed
 * reporting cadence, and `nextExpectedSampleAt` is when the next sample is
 * due (`sampledAt + sampleIntervalMs`). Unknowns stay `null` — a first
 * report has no preceding window, and pre-existing stores have no recorded
 * interval — never a fabricated cadence.
 */
import type { MetricsStore } from './store.js'

/**
 * Cell-bucket gauge holding each report's own `windowMs` (the runtime's
 * elapsed time since its previous report), stamped at the report's
 * `sampledAtMs`. Written by ingest, read back here.
 */
export const REPORT_WINDOW_METRIC = 'report_window_ms'

export interface SampleFreshness {
  sampledAt: string | null
  sampleIntervalMs: number | null
  nextExpectedSampleAt: string | null
}

export function sampleFreshness(
  sampledAtMs: number | null,
  sampleIntervalMs: number | null
): SampleFreshness {
  const sampled =
    sampledAtMs !== null && Number.isFinite(sampledAtMs) && sampledAtMs > 0 ? sampledAtMs : null
  const interval =
    sampleIntervalMs !== null && Number.isFinite(sampleIntervalMs) && sampleIntervalMs > 0
      ? Math.trunc(sampleIntervalMs)
      : null
  return {
    sampledAt: sampled !== null ? new Date(sampled).toISOString() : null,
    sampleIntervalMs: interval,
    nextExpectedSampleAt:
      sampled !== null && interval !== null ? new Date(sampled + interval).toISOString() : null,
  }
}

/**
 * The observed cell-report cadence in `[from, to)`: the `windowMs` of the
 * newest report there. With `atMs`, only the report sampled exactly at
 * `atMs` counts (the same newest-report rule the inflight/hibernation
 * gauges use), so a fresher report cannot lend its cadence to older values.
 */
export function latestReportIntervalMs(
  store: MetricsStore,
  cell: string,
  from: number,
  to: number,
  atMs?: number
): number | null {
  const [series] = store.query('cell', {
    metric: REPORT_WINDOW_METRIC,
    match: { cell },
    from,
    to,
    step: Math.max(to, 1),
    agg: 'last',
  })
  const value = series?.points[0]?.v ?? null
  if (value === null || !Number.isFinite(value) || value <= 0) return null
  if (atMs !== undefined && series?.points[0]?.lastTs !== atMs) return null
  return Math.trunc(value)
}
