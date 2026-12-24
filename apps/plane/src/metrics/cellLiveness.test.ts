import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cellLiveness, observedCellReportPeriodMs } from './cellLiveness.js'
import { bucketDefaults } from './config.js'
import { MetricsStore } from './store.js'
import type { BucketName, Point } from './types.js'

const MIN = 60_000
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0)

let dir: string
let store: MetricsStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cell-liveness-'))
  store = new MetricsStore(dir, { now: () => NOW, log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({}))) {
    store.registerBucket(name as BucketName, opts)
  }
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function writeReport(cell: string, ts: number, windowMs = 0): void {
  const points: Point[] = [
    { metric: 'launches_ready', kind: 'counter', labels: { cell }, ts, value: 0 },
  ]
  if (windowMs > 0) {
    points.push({
      metric: 'report_window_ms',
      kind: 'gauge',
      labels: { cell },
      ts,
      value: windowMs,
    })
  }
  store.write('cell', points)
}

describe('cellLiveness', () => {
  it('treats a registered cell with no report as silent without a heartbeat', () => {
    expect(cellLiveness(store, 'new-cell', NOW)).toEqual({
      health: 'silent',
      lastHeartbeatMs: null,
      periodMs: MIN,
      silentMs: null,
    })
  })

  it('uses the one-minute fallback for a first report and keeps exact alert boundaries', () => {
    writeReport('c1', NOW)
    expect(cellLiveness(store, 'c1', NOW + MIN).health).toBe('healthy')
    expect(cellLiveness(store, 'c1', NOW + MIN + 1).health).toBe('stale')
    expect(cellLiveness(store, 'c1', NOW + 3 * MIN).health).toBe('stale')
    expect(cellLiveness(store, 'c1', NOW + 3 * MIN + 1).health).toBe('silent')
  })

  it('does not lend an older report window to a newest report that has none', () => {
    store.write('cell', [
      {
        metric: 'launches_ready',
        kind: 'counter',
        labels: { cell: 'c1' },
        ts: NOW - 10_000,
        value: 0,
      },
      {
        metric: 'report_window_ms',
        kind: 'gauge',
        labels: { cell: 'c1' },
        ts: NOW - 10_000,
        value: 30_000,
      },
      { metric: 'launches_ready', kind: 'counter', labels: { cell: 'c1' }, ts: NOW, value: 0 },
    ])
    expect(observedCellReportPeriodMs(store, 'c1', NOW)).toBe(10_000)
  })

  it('falls back to the spacing of pre-upgrade reports without a cadence gauge', () => {
    writeReport('c1', NOW - 30_000)
    writeReport('c1', NOW)
    expect(observedCellReportPeriodMs(store, 'c1', NOW)).toBe(30_000)
    expect(cellLiveness(store, 'c1', NOW + 90_000).health).toBe('stale')
    expect(cellLiveness(store, 'c1', NOW + 90_001).health).toBe('silent')
  })

  it('uses the newest report window as the observed cadence', () => {
    writeReport('c1', NOW - 30_000, 30_000)
    writeReport('c1', NOW, 30_000)
    expect(observedCellReportPeriodMs(store, 'c1', NOW)).toBe(30_000)
    expect(cellLiveness(store, 'c1', NOW + 30_000).health).toBe('healthy')
    expect(cellLiveness(store, 'c1', NOW + 30_001).health).toBe('stale')
    expect(cellLiveness(store, 'c1', NOW + 90_000).health).toBe('stale')
    expect(cellLiveness(store, 'c1', NOW + 90_001).health).toBe('silent')
  })

  it('follows the configured missed-report count', () => {
    writeReport('c1', NOW, 30_000)
    expect(cellLiveness(store, 'c1', NOW + 30_000, 1).health).toBe('healthy')
    expect(cellLiveness(store, 'c1', NOW + 30_001, 1).health).toBe('silent')
  })
})
