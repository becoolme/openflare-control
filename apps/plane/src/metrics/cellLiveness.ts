/**
 * Cell report liveness shared by the operator-facing cell API and the
 * `cell_silent` alert. The cadence comes from the report's own `windowMs`;
 * without one, the newest report spacing and then the historic one-minute
 * default are used.
 */
import { latestReportIntervalMs } from './freshness.js'
import type { MetricsStore } from './store.js'

const MIN = 60_000
export const DEFAULT_CELL_REPORT_PERIOD_MS = MIN
export const DEFAULT_CELL_SILENT_PERIODS = 3

export type CellHealth = 'healthy' | 'stale' | 'silent'

export interface CellLiveness {
  health: CellHealth
  lastHeartbeatMs: number | null
  periodMs: number
  silentMs: number | null
}

function legacyObservedCellReportPeriodMs(store: MetricsStore, cell: string, latest: number) {
  const recent = store
    .query('cell', {
      metric: 'launches_ready',
      match: { cell },
      from: latest - 60 * MIN,
      to: latest + 1,
      agg: 'last',
    })
    .flatMap((series) => series.points.flatMap((p) => (p.v === null ? [] : [p.lastTs ?? p.t])))
    .sort((a, b) => a - b)
  const [prev, last] = recent.slice(-2)
  return prev !== undefined && last !== undefined && last > prev ? last - prev : null
}

/** Reporting cadence recorded on the newest report. A pre-upgrade report
 * without the cadence gauge falls back to the spacing of the newest two
 * reports, then to the historic one-minute default for a first report. This
 * deliberately matches the alert rule: the console health state and the
 * alert use one definition of how many reports were missed. */
export function observedCellReportPeriodMs(
  store: MetricsStore,
  cell: string,
  latest: number
): number {
  return (
    latestReportIntervalMs(store, cell, latest - 60 * MIN, latest + 1, latest) ??
    legacyObservedCellReportPeriodMs(store, cell, latest) ??
    DEFAULT_CELL_REPORT_PERIOD_MS
  )
}

/** `healthy` means the latest report is within one observed period. After
 * that the cell is `stale` until the same missed-report count at which the
 * `cell_silent` alert fires; beyond it the cell is `silent`. A registered
 * cell that has never reported is `silent` rather than implicitly healthy. */
export function cellLiveness(
  store: MetricsStore,
  cell: string,
  now: number,
  silentPeriods = DEFAULT_CELL_SILENT_PERIODS
): CellLiveness {
  const latest = store.latestTs('cell', { cell })
  if (latest === null) {
    return {
      health: 'silent',
      lastHeartbeatMs: null,
      periodMs: DEFAULT_CELL_REPORT_PERIOD_MS,
      silentMs: null,
    }
  }
  const periodMs = observedCellReportPeriodMs(store, cell, latest)
  const silentMs = now - latest
  const health: CellHealth =
    silentMs <= periodMs ? 'healthy' : silentMs <= silentPeriods * periodMs ? 'stale' : 'silent'
  return { health, lastHeartbeatMs: latest, periodMs, silentMs }
}
