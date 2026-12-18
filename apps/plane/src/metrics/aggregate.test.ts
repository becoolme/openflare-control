import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMetricsAccumulator, type CellReport, type MetricsAggregate } from '../cellReport.js'
import { latestReportTs, metricsAggregateFromStore } from './aggregate.js'
import { bucketDefaults } from './config.js'
import { ingestCellReport } from './ingest.js'
import { maintainStore } from './maintain.js'
import { MetricsStore } from './store.js'
import type { BucketName } from './types.js'

const MIN = 60_000
const H = 60 * MIN
const D = 24 * H
const NOW = 400 * D // aligned to every tier
const CELL = 'c1'

type Pod = CellReport['pods'][number]
type Worker = Pod['workers'][number]

const hist = (count: number, sumSeconds: number, buckets: Array<[number, number]>) => ({
  count,
  sumSeconds,
  buckets: buckets.map(([le, n]) => ({ le, count: n })),
})

function worker(workerId: string, n: number, over: Partial<Worker> = {}): Worker {
  return {
    workerId,
    requests: n,
    errorRequests: n % 3,
    serverErrors: n % 2,
    exceptions: n % 4,
    requestBytes: 10 * n,
    responseBytes: 100 * n,
    inflight: n % 5,
    requestDuration: hist(n, n * 0.25, [
      [0.01, Math.floor(n / 4)],
      [0.1, Math.ceil((3 * n) / 4)],
      [1, n],
    ]),
    ...over,
  }
}

function pod(podId: string, n: number, over: Partial<Pod> = {}): Pod {
  return {
    podId,
    bootId: `boot-${podId}`,
    windowMs: 30_000,
    firstSample: false,
    reset: false,
    workers: [worker('team:a', n), worker('team:b', n + 3)],
    tenants: [
      { tenantId: 'team', cpuSeconds: n * 0.125, memoryRssBytes: 1000, doStorage: [] },
      {
        tenantId: 'other',
        cpuSeconds: 0.25,
        memoryRssBytes: 2000,
        hibernatedSeconds: n % 2 ? 30 : 0,
        doStorage: [],
      },
    ],
    launches: { ready: n % 2, failed: n % 3 === 0 ? 1 : 0 },
    wakes: { ok: n, failed: 1 },
    wakeSeconds: hist(n, n * 0.5, [[1, n]]),
    ...over,
  }
}

const report = (sampledAtMs: number, pods: Pod[]): CellReport => ({
  schemaVersion: 1,
  cellId: CELL,
  sampledAtMs,
  windowMs: 30_000,
  pods,
})

/** Six reports over two pods: one carries a different histogram layout for
 * team:a, one pod resets midway, one has an empty histogram. */
function reports(base: number): CellReport[] {
  return [
    report(base, [pod('p1', 4), pod('p2', 8)]),
    report(base + 7 * MIN, [pod('p1', 12)]),
    report(base + 14 * MIN, [
      pod('p1', 6),
      pod('p2', 10, {
        workers: [
          worker('team:a', 10, {
            requestDuration: hist(10, 2.5, [
              [0.01, 1],
              [0.5, 6],
              [1, 10],
            ]),
          }),
          worker('team:b', 2),
        ],
      }),
    ]),
    report(base + 21 * MIN, [
      pod('p1', 5),
      pod('p2', 3, { reset: true, firstSample: true, bootId: 'boot-p2b' }),
    ]),
    report(base + 28 * MIN, [
      pod('p1', 0, { workers: [worker('team:a', 0, { requestDuration: hist(0, 0, []) })] }),
      pod('p2', 9),
    ]),
    report(base + 35 * MIN, [pod('p1', 7), pod('p2', 11)]),
  ]
}

const withoutNotes = ({ note: _note, source: _source, ...rest }: MetricsAggregate) => rest

function expected(list: CellReport[], from: number, to: number, workerId?: string) {
  const acc = createMetricsAccumulator(to - from, workerId)
  for (const r of list) acc.add(r)
  return withoutNotes(acc.finish())
}

let dir: string
let store: MetricsStore
let now: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrics-aggregate-'))
  now = NOW
  store = new MetricsStore(dir, { now: () => now, log: () => {} })
  for (const [name, opts] of Object.entries(bucketDefaults({}))) {
    store.registerBucket(name as BucketName, opts)
  }
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('metricsAggregateFromStore', () => {
  it('matches the legacy accumulator for the same reports', () => {
    const list = reports(NOW - 50 * MIN)
    for (const r of list) ingestCellReport(store, r)
    const from = NOW - H
    const to = NOW
    const actual = metricsAggregateFromStore(store, { cell: CELL, from, to })
    expect(withoutNotes(actual)).toEqual(expected(list, from, to))
    // The layout change narrows the merged bounds to {0.01, 1}: without the
    // odd report, le=0.1 would survive and p50 would be 100ms.
    expect(actual.latency).toEqual({ p50: 1000, p99: 1000 })
    expect(actual.workers.map((w) => [w.workerId, w.latency.p50])).toEqual([
      ['team:a', 1000],
      ['team:b', 100],
    ])
    expect(actual.hibernatedTenants).toBe(2)

    for (const workerId of ['team:a', 'team:b', 'team:none']) {
      expect(
        withoutNotes(metricsAggregateFromStore(store, { cell: CELL, workerId, from, to }))
      ).toEqual(expected(list, from, to, workerId))
    }
  })

  it('excludes reports outside the window', () => {
    const list = reports(NOW - 50 * MIN)
    for (const r of list) ingestCellReport(store, r)
    const from = NOW - 40 * MIN
    const to = NOW - 20 * MIN
    const inside = list.filter((r) => r.sampledAtMs >= from && r.sampledAtMs < to)
    expect(inside).toHaveLength(3)
    expect(withoutNotes(metricsAggregateFromStore(store, { cell: CELL, from, to }))).toEqual(
      expected(inside, from, to)
    )
  })

  it('stays equal when the window crosses the 5m rollup watermark', async () => {
    const list = reports(NOW - 50 * MIN)
    const rolledBefore = NOW - 20 * MIN
    now = rolledBefore
    for (const r of list.filter((r) => r.sampledAtMs < rolledBefore)) ingestCellReport(store, r)
    const [rolled] = (await maintainStore(store)).filter((r) => r.bucket === 'worker')
    expect(rolled?.rolled5m).toBeGreaterThan(0)
    now = NOW
    for (const r of list.filter((r) => r.sampledAtMs >= rolledBefore)) ingestCellReport(store, r)
    // > 48h span reads the 5m tier below the watermark and raw above it.
    const from = NOW - 3 * D
    const to = NOW
    expect(withoutNotes(metricsAggregateFromStore(store, { cell: CELL, from, to }))).toEqual(
      expected(list, from, to)
    )
    expect(
      withoutNotes(metricsAggregateFromStore(store, { cell: CELL, workerId: 'team:a', from, to }))
    ).toEqual(expected(list, from, to, 'team:a'))
  })

  it('counts a window of pod-less reports as observed zeros', () => {
    const list = [report(NOW - 10 * MIN, []), report(NOW - 5 * MIN, [])]
    for (const r of list) ingestCellReport(store, r)
    expect(latestReportTs(store, CELL, NOW - H, NOW)).toBe(NOW - 5 * MIN)
    const actual = metricsAggregateFromStore(store, { cell: CELL, from: NOW - H, to: NOW })
    expect(withoutNotes(actual)).toEqual(expected(list, NOW - H, NOW))
    expect(actual).toMatchObject({ requests: 0, cpuMs: 0, coldStarts: 0, source: 'runtime' })
    expect(actual.launches).toEqual({ ready: 0, failed: 0 })
  })

  it('reports sampling freshness from the newest report in the window', () => {
    const older = report(NOW - 10 * MIN, [pod('p1', 4)])
    const newest = { ...report(NOW - 5 * MIN, [pod('p1', 4)]), windowMs: 45_000 }
    for (const r of [older, newest]) ingestCellReport(store, r)
    const actual = metricsAggregateFromStore(store, { cell: CELL, from: NOW - H, to: NOW })
    expect(actual.sampledAt).toBe(new Date(NOW - 5 * MIN).toISOString())
    expect(actual.sampleIntervalMs).toBe(45_000)
    expect(actual.nextExpectedSampleAt).toBe(new Date(NOW - 5 * MIN + 45_000).toISOString())
    // The accumulator agrees, worker-filtered or not.
    expect(expected([older, newest], NOW - H, NOW)).toMatchObject({
      sampledAt: actual.sampledAt,
      sampleIntervalMs: 45_000,
      nextExpectedSampleAt: actual.nextExpectedSampleAt,
    })
    expect(
      metricsAggregateFromStore(store, { cell: CELL, workerId: 'team:a', from: NOW - H, to: NOW })
    ).toMatchObject({ sampledAt: actual.sampledAt, sampleIntervalMs: 45_000 })

    // A first report has no preceding window: sampled, but no cadence yet.
    const first = { ...report(NOW - MIN, [pod('p1', 1)]), windowMs: 0 }
    ingestCellReport(store, first)
    const afterFirst = metricsAggregateFromStore(store, {
      cell: CELL,
      from: NOW - H,
      to: NOW,
    })
    expect(afterFirst.sampledAt).toBe(new Date(NOW - MIN).toISOString())
    expect(afterFirst.sampleIntervalMs).toBeNull()
    expect(afterFirst.nextExpectedSampleAt).toBeNull()
  })

  it('scopes worker traffic, latency and tenant CPU to a team without claiming pod-scoped values', () => {
    const tenant = (tenantId: string, cpuSeconds: number) => ({
      tenantId,
      cpuSeconds,
      memoryRssBytes: 1000,
      hibernatedSeconds: 30,
      doStorage: [],
    })
    const scopedReport = report(NOW - 5 * MIN, [
      pod('p1', 4, {
        workers: [worker('alpha:a', 4), worker('alpha-2:b', 6), worker('beta:c', 8)],
        tenants: [tenant('alpha', 1.5), tenant('alpha-2', 2.5), tenant('beta', 4)],
      }),
    ])
    ingestCellReport(store, scopedReport)
    const from = NOW - H
    const to = NOW

    const scoped = metricsAggregateFromStore(store, { cell: CELL, teamId: 'alpha', from, to })
    const onlyWorker = metricsAggregateFromStore(store, {
      cell: CELL,
      workerId: 'alpha:a',
      from,
      to,
    })
    expect(scoped.requests).toBe(4)
    expect(scoped.durationCount).toBe(4)
    expect(scoped.workers.map((w) => w.workerId)).toEqual(['alpha:a'])
    expect(scoped.latency).toEqual(onlyWorker.latency)
    expect(scoped.cpuMs).toBe(1500)
    expect(scoped.coldStarts).toBeNull()
    expect(scoped.hibernatedTenants).toBeNull()
    expect(scoped.launches).toBeNull()
    expect(scoped.note).toContain('does not attribute them to one team')

    expect(
      metricsAggregateFromStore(store, { cell: CELL, teamId: 'alpha-2', from, to }).workers.map(
        (w) => w.workerId
      )
    ).toEqual(['alpha-2:b'])
    const mismatch = metricsAggregateFromStore(store, {
      cell: CELL,
      workerId: 'beta:c',
      teamId: 'alpha',
      from,
      to,
    })
    expect(mismatch.requests).toBe(0)
    expect(mismatch.workers).toEqual([])
  })

  it('returns zeros and nulls for a cell with no reports', () => {
    const actual = metricsAggregateFromStore(store, { cell: 'none', from: NOW - H, to: NOW })
    expect(withoutNotes(actual)).toEqual(expected([], NOW - H, NOW))
  })
})
