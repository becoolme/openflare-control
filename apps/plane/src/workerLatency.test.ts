import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeBounds, percentile, type CellReport } from './cellReport.js'
import { bucketDefaults } from './metrics/config.js'
import { ingestCellReport } from './metrics/ingest.js'
import { MetricsStore } from './metrics/store.js'
import type { BucketName } from './metrics/types.js'
import { workerLatencySeries } from './workerLatency.js'

const MIN = 60_000
const H = 60 * MIN
const NOW = 400 * 24 * H + 30_000 // not aligned: the first slot starts before `since`
const CELL = 'c1'
const WORKER = 'team:a'

type Pod = CellReport['pods'][number]
type Histogram = Pod['workers'][number]['requestDuration']

const hist = (count: number, sumSeconds: number, buckets: Array<[number, number]>): Histogram => ({
  count,
  sumSeconds,
  buckets: buckets.map(([le, n]) => ({ le, count: n })),
})

function pod(podId: string, histograms: Record<string, Histogram>): Pod {
  return {
    podId,
    bootId: `boot-${podId}`,
    windowMs: 30_000,
    firstSample: false,
    reset: false,
    workers: Object.entries(histograms).map(([workerId, requestDuration]) => ({
      workerId,
      requests: requestDuration.count,
      errorRequests: 0,
      serverErrors: 0,
      exceptions: 0,
      requestBytes: 0,
      responseBytes: 0,
      inflight: 0,
      requestDuration,
    })),
    tenants: [],
    launches: { ready: 0, failed: 0 },
    wakes: { ok: 0, failed: 0 },
    wakeSeconds: hist(0, 0, []),
  }
}

const report = (sampledAtMs: number, pods: Pod[]): CellReport => ({
  schemaVersion: 1,
  cellId: CELL,
  sampledAtMs,
  windowMs: 30_000,
  pods,
})

const stable = (n: number) =>
  hist(n, n * 0.04, [
    [0.01, Math.floor(n / 4)],
    [0.05, Math.ceil(n / 2)],
    [0.5, n - 1],
    [1, n],
  ])

/** The rule of the replaced SQL: per step slot, merge every pod's and every
 * report's histogram for the worker with `mergeBounds`, then take quantiles. */
function expected(list: CellReport[], windowMs: number, stepMs: number) {
  const untilMs = NOW
  const sinceMs = untilMs - windowMs
  const points = []
  for (let startMs = Math.floor(sinceMs / stepMs) * stepMs; startMs <= untilMs; startMs += stepMs) {
    let bounds: Map<number, number> | undefined
    let count: number | null = null
    let sum = 0
    let sampledAtMs: number | null = null
    for (const r of list) {
      if (r.sampledAtMs < sinceMs || r.sampledAtMs > untilMs) continue
      if (Math.floor(r.sampledAtMs / stepMs) * stepMs !== startMs) continue
      for (const p of r.pods) {
        for (const w of p.workers) {
          if (w.workerId !== WORKER) continue
          count = (count ?? 0) + w.requestDuration.count
          sum += w.requestDuration.sumSeconds
          sampledAtMs = Math.max(sampledAtMs ?? 0, r.sampledAtMs)
          bounds = mergeBounds(bounds, w.requestDuration)
        }
      }
    }
    const merged = bounds ?? new Map<number, number>()
    const les = [...merged.keys()].sort((a, b) => a - b)
    points.push({
      startMs,
      sampledAtMs,
      count,
      meanMs: count ? Number(((sum * 1000) / count).toPrecision(12)) : null,
      p50Ms: percentile(merged, count ?? 0, 0.5),
      p99Ms: percentile(merged, count ?? 0, 0.99),
      largestBoundMs: les.length ? les[les.length - 1]! * 1000 : null,
    })
  }
  const topSampledAtMs = points.reduce<number | null>(
    (latest, p) =>
      p.sampledAtMs !== null && (latest === null || p.sampledAtMs > latest)
        ? p.sampledAtMs
        : latest,
    null
  )
  const interval =
    list
      .filter(
        (r) =>
          r.sampledAtMs === topSampledAtMs &&
          r.pods.some((p) => p.workers.some((w) => w.workerId === WORKER))
      )
      .map((r) => r.windowMs)
      .find((w) => w > 0) ?? null
  return {
    source: 'runtime',
    windowMs,
    stepMs,
    sinceMs,
    untilMs,
    sampledAt: topSampledAtMs !== null ? new Date(topSampledAtMs).toISOString() : null,
    sampleIntervalMs: interval,
    nextExpectedSampleAt:
      topSampledAtMs !== null && interval !== null
        ? new Date(topSampledAtMs + interval).toISOString()
        : null,
    points,
  }
}

let dir: string
let store: MetricsStore

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  dir = mkdtempSync(join(tmpdir(), 'worker-latency-'))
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

describe('workerLatencySeries', () => {
  it('matches merged histograms per slot when bounds are stable', () => {
    const list = [
      report(NOW - 70 * MIN, [pod('p1', { [WORKER]: stable(100) })]), // before the window
      report(NOW - 59 * MIN - 50_000, [pod('p1', { [WORKER]: stable(8) })]), // first slot, before since
      report(NOW - 59 * MIN, [
        pod('p1', { [WORKER]: stable(4) }),
        pod('p2', { [WORKER]: stable(12) }),
      ]),
      report(NOW - 58 * MIN - 40_000, [pod('p1', { [WORKER]: stable(6) })]),
      report(NOW - 30 * MIN, [
        pod('p1', { [WORKER]: stable(10), 'team:b': hist(5, 50, [[60, 5]]) }),
        pod('p2', { [WORKER]: hist(0, 0, []) }),
      ]),
      report(NOW - 10 * MIN, [pod('p1', { 'team:b': stable(3) })]), // other worker only
      report(NOW - 2 * MIN, [
        pod('p1', {
          [WORKER]: hist(3, 9, [
            [0.01, 0],
            [0.05, 0],
            [0.5, 0],
            [1, 0],
          ]),
        }),
      ]),
      report(NOW, [pod('p2', { [WORKER]: stable(20) })]), // the inclusive end
    ]
    for (const r of list) ingestCellReport(store, r)
    const want = expected(list, H, MIN)
    expect(want.points.filter((p) => p.count !== null)).toHaveLength(5)
    expect(workerLatencySeries(store, CELL, WORKER, H, MIN)).toEqual(want)
  })

  it('keeps hourly slots equal over a day', () => {
    const list = Array.from({ length: 12 }, (_, i) =>
      report(NOW - i * 2 * H - 7 * MIN, [
        pod('p1', { [WORKER]: stable(i + 2) }),
        pod('p2', { [WORKER]: stable(3 * i + 1) }),
      ])
    )
    for (const r of list) ingestCellReport(store, r)
    expect(workerLatencySeries(store, CELL, WORKER, 24 * H, H)).toEqual(expected(list, 24 * H, H))
  })

  it('clamps the read to notBeforeMs so an earlier incarnation is invisible', () => {
    const list = [
      report(NOW - 30 * MIN, [pod('p1', { [WORKER]: stable(10) })]),
      report(NOW - 5 * MIN, [pod('p1', { [WORKER]: stable(10) })]),
    ]
    for (const r of list) ingestCellReport(store, r)
    const notBefore = NOW - 10 * MIN
    const actual = workerLatencySeries(store, CELL, WORKER, H, MIN, notBefore)
    // The full window grid is preserved; pre-creation slots read empty and
    // no returned point is sampled before the clamp.
    expect(actual.windowMs).toBe(H)
    expect(actual.sinceMs).toBe(NOW - H)
    for (const p of actual.points) {
      if (p.sampledAtMs !== null) expect(p.sampledAtMs).toBeGreaterThanOrEqual(notBefore)
    }
    const earlySlot = Math.floor((NOW - 30 * MIN) / MIN) * MIN
    expect(actual.points.find((p) => p.startMs === earlySlot)?.count).toBeNull()
    expect(actual.points.find((p) => p.sampledAtMs === NOW - 5 * MIN)?.count).toBe(10)
    // A clamp past the window end reads empty instead of throwing.
    const future = workerLatencySeries(store, CELL, WORKER, H, MIN, NOW + MIN)
    expect(future.points.every((p) => p.count === null)).toBe(true)
  })

  it('returns finite quantiles or null when bounds change inside a slot', () => {
    const list = [
      report(NOW - 20 * MIN, [pod('p1', { [WORKER]: stable(10) })]),
      report(NOW - 19 * MIN - 30_000, [
        pod('p1', {
          [WORKER]: hist(10, 1, [
            [0.02, 4],
            [0.5, 9],
            [1, 10],
          ]),
        }),
      ]),
      report(NOW - 5 * MIN, [pod('p1', { [WORKER]: hist(10, 100, [[0.02, 0]]) })]),
    ]
    for (const r of list) ingestCellReport(store, r)
    const actual = workerLatencySeries(store, CELL, WORKER, H, MIN)
    const want = expected(list, H, MIN)
    expect(actual.points.map((p) => [p.startMs, p.count])).toEqual(
      want.points.map((p) => [p.startMs, p.count])
    )
    for (const p of actual.points) {
      for (const v of [p.p50Ms, p.p99Ms]) expect(v === null || Number.isFinite(v)).toBe(true)
    }
  })
})
