import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CellReport } from './cellReport.js'
import { d1QuerySeries, d1QueryTotals } from './d1QueryMetrics.js'
import { bucketDefaults } from './metrics/config.js'
import { ingestCellReport, reportToPoints } from './metrics/ingest.js'
import { MetricsStore } from './metrics/store.js'
import type { BucketName } from './metrics/types.js'

const MIN = 60_000
const H = 60 * MIN
const NOW = 400 * 24 * H + 30_000 // not aligned: the first slot starts before `since`
const CELL = 'c1'
const DB = '01jqqm3b4y6zq8f0v2w5x7k9ae'

type Resources = NonNullable<CellReport['resources']>
type Queries = NonNullable<Resources['d1'][string]['queries']>

const zeroErrors = () => ({ constraint: 0, syntax: 0, timeout: 0, busy: 0, other: 0 })

function queries(over: Partial<Queries> = {}): Queries {
  return {
    reads: 0,
    writes: 0,
    rowsRead: 0,
    rowsWritten: 0,
    errors: zeroErrors(),
    latency: { count: 0, sumSeconds: 0, buckets: [] },
    ...over,
  }
}

/** The runtime's fixed latency layout, cumulative-across-le, here with every
 * statement inside the `le` bucket upper bound given in seconds. */
function layout(count: number, sumSeconds: number, upperSeconds: number): Queries['latency'] {
  const bounds = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1.0, 5.0]
  return {
    count,
    sumSeconds,
    buckets: bounds.map((le) => ({ le, count: le >= upperSeconds ? count : 0 })),
  }
}

function report(sampledAtMs: number, q: Queries | null, id: string = DB): CellReport {
  return {
    schemaVersion: 1,
    cellId: CELL,
    sampledAtMs,
    windowMs: 30_000,
    pods: [],
    resources: {
      sampledAtMs,
      d1: {
        [id]: {
          sizeBytes: 16384,
          pageCount: 4,
          pageSize: 4096,
          tableCount: 1,
          tables: ['t'],
          indexCount: 0,
          userVersion: 0,
          ...(q ? { queries: q } : {}),
        },
      },
      queues: {},
      workflows: {},
      durableObjects: {},
      errors: [],
    },
  }
}

let dir: string
let store: MetricsStore

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  dir = mkdtempSync(join(tmpdir(), 'd1-query-metrics-'))
  store = new MetricsStore(dir, { now: () => NOW, log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({}))) {
    store.registerBucket(name as BucketName, opts)
  }
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

describe('reportToPoints d1 query counters', () => {
  it('emits window deltas as counter points on the resource labels', () => {
    const out = reportToPoints(
      report(NOW, {
        ...queries({
          reads: 7,
          writes: 3,
          rowsRead: 70,
          rowsWritten: 4,
          errors: { ...zeroErrors(), constraint: 2 },
        }),
        latency: layout(10, 0.5, 0.1),
      })
    )
    const res = out.find((b) => b.bucket === 'resource')?.points ?? []
    const labels = { cell: CELL, kind: 'd1', id: DB }
    const get = (metric: string, extra: Record<string, string> = {}) =>
      res.filter(
        (p) =>
          p.metric === metric &&
          Object.entries({ ...labels, ...extra }).every(([k, v]) => p.labels[k] === v)
      )
    expect(get('queryReads')).toMatchObject([{ kind: 'counter', value: 7 }])
    expect(get('queryWrites')).toMatchObject([{ kind: 'counter', value: 3 }])
    expect(get('rowsRead')).toMatchObject([{ value: 70 }])
    expect(get('rowsWritten')).toMatchObject([{ value: 4 }])
    expect(get('queryErrors', { class: 'constraint' })).toMatchObject([{ value: 2 }])
    expect(get('queryErrors', { class: 'syntax' })).toMatchObject([{ value: 0 }])
    expect(get('queryLatency_count')).toMatchObject([{ value: 10 }])
    expect(get('queryLatency_sum')).toMatchObject([{ value: 0.5 }])
    // cumulative-across-le buckets plus the implicit +Inf total
    expect(get('queryLatency_bucket', { le: '0.1' })).toMatchObject([{ value: 10 }])
    expect(get('queryLatency_bucket', { le: '0.001' })).toMatchObject([{ value: 0 }])
    expect(get('queryLatency_bucket', { le: '+Inf' })).toMatchObject([{ value: 10 }])
  })

  it('emits nothing when the runtime does not report queries', () => {
    const out = reportToPoints(report(NOW, null))
    const res = out.find((b) => b.bucket === 'resource')?.points ?? []
    expect(res.filter((p) => p.metric.startsWith('query'))).toEqual([])
    expect(res.filter((p) => p.metric.startsWith('rows'))).toEqual([])
    // the size gauges still ride the same entry
    expect(res.filter((p) => p.metric === 'sizeBytes')).toHaveLength(1)
  })
})

describe('d1QuerySeries', () => {
  it('slots window deltas and quantizes latency per slot', () => {
    // three reports inside one 5m slot, one slow statement (300ms -> le 0.5)
    const slow = layout(1, 0.3, 0.5)
    const fast = layout(9, 0.09, 0.01)
    ingestCellReport(
      store,
      report(NOW - 4 * MIN, {
        ...queries({ reads: 5, writes: 1, rowsRead: 50, rowsWritten: 2 }),
        latency: fast,
      })
    )
    ingestCellReport(
      store,
      report(NOW - 3 * MIN, {
        ...queries({ reads: 3, writes: 2, rowsRead: 30, rowsWritten: 3 }),
        latency: slow,
      })
    )
    ingestCellReport(
      store,
      report(NOW - 2 * MIN, {
        ...queries({
          reads: 2,
          writes: 0,
          rowsRead: 20,
          rowsWritten: 0,
          errors: { ...zeroErrors(), syntax: 1, busy: 2 },
        }),
        latency: layout(0, 0, 0.001),
      })
    )
    const series = d1QuerySeries(store, CELL, DB, H, 5 * MIN)
    const slot = series.points.find((p) => p.sampledAtMs !== null)
    expect(slot).toBeDefined()
    expect(slot!.reads).toBe(10)
    expect(slot!.writes).toBe(3)
    expect(slot!.rowsRead).toBe(100)
    expect(slot!.rowsWritten).toBe(5)
    expect(slot!.errors).toEqual({ constraint: 0, syntax: 1, timeout: 0, busy: 2, other: 0 })
    expect(slot!.latencyCount).toBe(10)
    // 10 statements: 9 fast in le=0.01, 1 slow in le=0.5 — the p50 falls in
    // the fast bucket, the p99 in the slow one (bucket upper bounds in ms).
    expect(slot!.p50Ms).toBe(10)
    expect(slot!.p99Ms).toBe(500)
    expect(slot!.largestBoundMs).toBe(5000)
    expect(slot!.meanMs).toBeCloseTo(((0.09 + 0.3) * 1000) / 10, 6)
    // slots without samples are null, never zero
    const empty = series.points.filter((p) => p.sampledAtMs === null)
    expect(empty.length).toBeGreaterThan(0)
    for (const p of empty) {
      expect(p.reads).toBeNull()
      expect(p.errors).toBeNull()
      expect(p.p50Ms).toBeNull()
    }
  })

  it('never produces negative rates across a runtime restart', () => {
    // The cell differences counters, so a restart arrives as smaller deltas —
    // but even a zero-delta window is a sample, not an absence.
    ingestCellReport(store, report(NOW - 4 * MIN, queries({ reads: 100 })))
    ingestCellReport(store, report(NOW - 3 * MIN, queries({ reads: 0 })))
    const series = d1QuerySeries(store, CELL, DB, H, 5 * MIN)
    const slot = series.points.find((p) => p.sampledAtMs !== null)
    expect(slot!.reads).toBe(100)
    expect(slot!.reads).toBeGreaterThanOrEqual(0)
  })

  it('keeps databases apart by id', () => {
    const OTHER = '02jqqm3b4y6zq8f0v2w5x7k9ae'
    ingestCellReport(store, report(NOW - 2 * MIN, queries({ reads: 5 }), DB))
    const series = d1QuerySeries(store, CELL, OTHER, H, 5 * MIN)
    expect(series.points.every((p) => p.sampledAtMs === null)).toBe(true)
  })
})

describe('d1QueryTotals', () => {
  it('sums the whole window exactly and quantizes across it', () => {
    ingestCellReport(
      store,
      report(NOW - 23 * H, {
        ...queries({ reads: 40, writes: 4 }),
        latency: layout(44, 0.44, 0.01),
      })
    )
    ingestCellReport(
      store,
      report(NOW - 2 * H, { ...queries({ reads: 60, writes: 6 }), latency: layout(66, 6.6, 0.1) })
    )
    // older than the window: excluded
    ingestCellReport(store, report(NOW - 25 * H, queries({ reads: 999 })))
    const totals = d1QueryTotals(store, CELL, DB, 24 * H)
    expect(totals).not.toBeNull()
    expect(totals!.reads).toBe(100)
    expect(totals!.writes).toBe(10)
    expect(totals!.latencyCount).toBe(110)
    // 44 statements at <=10ms, 66 at <=100ms: the median (55th of 110) lands
    // in the slow bucket — the quantile is the whole-window distribution,
    // not a per-slot peak.
    expect(totals!.p50Ms).toBe(100)
  })

  it('is null when nothing was reported in the window', () => {
    ingestCellReport(store, report(NOW - 30 * H, queries({ reads: 5 })))
    expect(d1QueryTotals(store, CELL, DB, 24 * H)).toBeNull()
    expect(d1QueryTotals(store, CELL, '02jqqm3b4y6zq8f0v2w5x7k9ae', 24 * H)).toBeNull()
  })
})
