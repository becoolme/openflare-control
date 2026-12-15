import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { percentile } from '../cellReport.js'
import { bucketDefaults } from './config.js'
import { maintainStore } from './maintain.js'
import { MAX_SLOTS, MetricsQueryAbortedError, MetricsStore } from './store.js'
import type { BucketOptions, Point } from './types.js'

const MIN = 60_000
const H = 60 * MIN
const D = 24 * H
const NOW = 400 * D // aligned to every tier

const opts = (over: Partial<BucketOptions> = {}): BucketOptions => ({
  retention: { rawHours: 48, fiveMinDays: 30, hourDays: 365 },
  maxSeries: 1000,
  overflowLabel: 'worker_id',
  ...over,
})

const counter = (labels: Record<string, string>, ts: number, value: number, metric = 'requests') =>
  ({ metric, kind: 'counter', labels, ts, value }) satisfies Point
const gauge = (labels: Record<string, string>, ts: number, value: number, metric = 'inflight') =>
  ({ metric, kind: 'gauge', labels, ts, value }) satisfies Point

let dir: string
let store: MetricsStore
let logs: string[]

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrics-store-'))
  logs = []
  store = new MetricsStore(dir, { now: () => NOW, log: (msg) => logs.push(msg) })
  store.registerBucket('worker', opts())
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Seed rolled-tier rows and watermarks directly: the rollup job is Task 2. */
function seed(sql: string, ...params: Array<string | number>) {
  const db = new DatabaseSync(join(dir, 'worker.db'))
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}
const seriesId = (metric: string, labels: Record<string, string>) => {
  const db = new DatabaseSync(join(dir, 'worker.db'))
  try {
    const row = db
      .prepare('select id from series where metric = ? and labels = ?')
      .get(metric, JSON.stringify(labels)) as { id: number }
    return row.id
  } finally {
    db.close()
  }
}
const setMeta = (key: string, value: number) =>
  seed('insert or replace into meta (key, value) values (?, ?)', key, String(value))

describe('MetricsStore', () => {
  it('dedupes a batch by key', () => {
    const points = [counter({ worker_id: 'a' }, NOW - MIN, 5)]
    expect(store.write('worker', points, { dedupeKey: 'cell-1:1' })).toEqual({
      written: 1,
      deduped: false,
      overflowed: 0,
    })
    expect(store.write('worker', points, { dedupeKey: 'cell-1:1' })).toEqual({
      written: 0,
      deduped: true,
      overflowed: 0,
    })
    const [s] = store.query('worker', {
      metric: 'requests',
      from: NOW - MIN,
      to: NOW,
      agg: 'sum',
    })
    expect(s?.points).toEqual([{ t: NOW - MIN, v: 5 }])
  })

  it('counter same ts adds, gauge overwrites', () => {
    const ts = NOW - MIN
    store.write('worker', [counter({ worker_id: 'a' }, ts, 2), gauge({ worker_id: 'a' }, ts, 7)])
    store.write('worker', [counter({ worker_id: 'a' }, ts, 3), gauge({ worker_id: 'a' }, ts, 4)])
    const q = { from: ts, to: NOW }
    expect(store.query('worker', { ...q, metric: 'requests' })[0]?.points[0]?.v).toBe(5)
    expect(store.query('worker', { ...q, metric: 'inflight' })[0]?.points[0]?.v).toBe(4)
  })

  it('query picks tier by span', () => {
    store.write('worker', [counter({ worker_id: 'a' }, NOW - 2 * H, 9)])
    const raw = store.query('worker', { metric: 'requests', from: NOW - 47 * H, to: NOW })
    expect(raw[0]?.points.length).toBe(47 * 60)
    expect(raw[0]?.points.find((p) => p.v !== null)).toEqual({ t: NOW - 2 * H, v: 9 })

    // Only the 5m row exists for this window; the raw tier would read nothing.
    const id = seriesId('requests', { worker_id: 'a' })
    const ts = NOW - 3 * D
    seed(
      'insert into samples_5m (series_id, ts, avg, min, max, last, sum, count) values (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      ts,
      4,
      1,
      7,
      7,
      40,
      10
    )
    setMeta('rolled_5m', NOW - 2 * D)
    const [s] = store.query('worker', { metric: 'requests', from: NOW - 7 * D, to: NOW })
    expect(s?.points.length).toBe((7 * D) / (5 * MIN))
    expect(s?.points.find((p) => p.t === ts)?.v).toBe(40)
    const avg = store.query('worker', {
      metric: 'requests',
      from: NOW - 7 * D,
      to: NOW,
      agg: 'avg',
    })
    expect(avg[0]?.points.find((p) => p.t === ts)?.v).toBe(4)
  })

  it('uses the 1h tier beyond 30 days and floors step to the tier resolution', () => {
    store.write('worker', [counter({ worker_id: 'a' }, NOW - H, 1)])
    const id = seriesId('requests', { worker_id: 'a' })
    seed(
      'insert into samples_1h (series_id, ts, avg, min, max, last, sum, count) values (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      NOW - 40 * D,
      2,
      1,
      3,
      3,
      24,
      12
    )
    setMeta('rolled_1h', NOW - 31 * D)
    setMeta('rolled_5m', NOW - 31 * D)
    const [s] = store.query('worker', { metric: 'requests', from: NOW - 60 * D, to: NOW, step: 1 })
    expect(s?.points.length).toBe(60 * 24)
    expect(s?.points.find((p) => p.t === NOW - 40 * D)?.v).toBe(24)
    expect(s?.points.find((p) => p.t === NOW - H)?.v).toBe(1)
  })

  it('returns null for empty slots', () => {
    store.write('worker', [gauge({ worker_id: 'a' }, NOW - 2 * MIN + 5_000, 3)])
    const [s] = store.query('worker', { metric: 'inflight', from: NOW - 3 * MIN, to: NOW })
    expect(s?.points.map((p) => p.v)).toEqual([null, 3, null])
  })

  it('groupBy merges other labels', () => {
    const ts = NOW - MIN
    store.write('worker', [counter({ worker_id: 'a' }, ts, 2), counter({ worker_id: 'b' }, ts, 3)])
    const merged = store.query('worker', { metric: 'requests', from: ts, to: NOW })
    expect(merged).toEqual([{ metric: 'requests', labels: {}, points: [{ t: ts, v: 5 }] }])
    const grouped = store.query('worker', {
      metric: 'requests',
      from: ts,
      to: NOW,
      groupBy: ['worker_id'],
    })
    expect(grouped).toEqual([
      { metric: 'requests', labels: { worker_id: 'a' }, points: [{ t: ts, v: 2 }] },
      { metric: 'requests', labels: { worker_id: 'b' }, points: [{ t: ts, v: 3 }] },
    ])
    const max = store.query('worker', { metric: 'requests', from: ts, to: NOW, agg: 'max' })
    expect(max[0]?.points[0]?.v).toBe(3)
    const only = store.query('worker', {
      metric: 'requests',
      from: ts,
      to: NOW,
      match: { worker_id: 'b' },
    })
    expect(only[0]?.points[0]?.v).toBe(3)
  })

  it('reports lastTs for agg last', () => {
    store.write('worker', [
      gauge({ worker_id: 'a' }, NOW - 4 * MIN, 1),
      gauge({ worker_id: 'a' }, NOW - 2 * MIN, 6),
    ])
    const [s] = store.query('worker', {
      metric: 'inflight',
      from: NOW - 5 * MIN,
      to: NOW,
      step: 5 * MIN,
      agg: 'last',
    })
    expect(s?.points).toEqual([{ t: NOW - 5 * MIN, v: 6, lastTs: NOW - 2 * MIN }])
  })

  it('stitches unrolled tail', () => {
    const id = (() => {
      store.write('worker', [counter({ worker_id: 'a' }, NOW - 8 * MIN, 3)])
      store.write('worker', [counter({ worker_id: 'a' }, NOW - 3 * MIN, 4)])
      return seriesId('requests', { worker_id: 'a' })
    })()
    seed(
      'insert into samples_5m (series_id, ts, avg, min, max, last, sum, count) values (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      NOW - 15 * MIN,
      1,
      1,
      1,
      1,
      2,
      2
    )
    setMeta('rolled_5m', NOW - 10 * MIN)
    const [s] = store.query('worker', { metric: 'requests', from: NOW - 7 * D, to: NOW })
    expect(s?.points.slice(-3)).toEqual([
      { t: NOW - 15 * MIN, v: 2 },
      { t: NOW - 10 * MIN, v: 3 },
      { t: NOW - 5 * MIN, v: 4 },
    ])
  })

  it('steps up a tier when the window starts before raw retention', () => {
    store.write('worker', [counter({ worker_id: 'a' }, NOW - MIN, 1)])
    const ts = NOW - 3 * D - 30 * MIN
    seed(
      'insert into samples_5m (series_id, ts, avg, min, max, last, sum, count) values (?, ?, 1, 1, 1, 1, 6, 6)',
      seriesId('requests', { worker_id: 'a' }),
      ts
    )
    setMeta('rolled_5m', NOW - D)
    const [s] = store.query('worker', {
      metric: 'requests',
      from: NOW - 3 * D - H,
      to: NOW - 3 * D,
    })
    expect(s?.points.length).toBe(12)
    expect(s?.points.find((p) => p.t === ts)?.v).toBe(6)
  })

  it('queries many dense series without overflowing the stack', () => {
    const points: Point[] = []
    for (let w = 0; w < 50; w++) {
      for (let i = 1; i <= 2880; i++) points.push(counter({ worker_id: `w${w}` }, NOW - i * MIN, 1))
    }
    store.write('worker', points)
    const [s] = store.query('worker', { metric: 'requests', from: NOW - 48 * H, to: NOW })
    expect(s?.points.length).toBe(2880)
    expect(s?.points.every((p) => p.v === 50)).toBe(true)
  })

  it('histogram quantiles use common bounds', () => {
    const t1 = NOW - 4 * MIN
    const t2 = NOW - 2 * MIN
    const labels = (le: string) => ({ worker_id: 'a', le })
    const b = (le: string, ts: number, v: number) =>
      counter(labels(le), ts, v, 'request_duration_bucket')
    store.write('worker', [
      b('0.005', t1, 5),
      b('0.05', t1, 10),
      counter({ worker_id: 'a' }, t1, 10, 'request_duration_count'),
      b('0.005', t2, 1),
      b('0.05', t2, 4),
      b('5', t2, 4),
      counter({ worker_id: 'a' }, t2, 4, 'request_duration_count'),
    ])
    const out = store.histogramQuantiles('worker', {
      metric: 'request_duration',
      from: NOW - 5 * MIN,
      to: NOW,
      step: 5 * MIN,
      q: [0.5, 0.99],
    })
    const merged = new Map([
      [0.005, 6],
      [0.05, 14],
    ])
    expect(out).toEqual([
      {
        metric: 'request_duration',
        labels: { q: '0.5' },
        points: [{ t: NOW - 5 * MIN, v: percentile(merged, 14, 0.5) }],
      },
      {
        metric: 'request_duration',
        labels: { q: '0.99' },
        points: [{ t: NOW - 5 * MIN, v: percentile(merged, 14, 0.99) }],
      },
    ])
    expect(out[0]?.points[0]?.v).toBe(50)

    const empty = store.histogramQuantiles('worker', {
      metric: 'request_duration',
      from: NOW - 10 * MIN,
      to: NOW - 5 * MIN,
      step: 5 * MIN,
      q: [0.5],
    })
    expect(empty[0]?.points).toEqual([{ t: NOW - 10 * MIN, v: null }])
  })

  it('histogram quantiles drop a bound one series lacks at the same ts', () => {
    const ts = NOW - 2 * MIN
    const b = (worker_id: string, le: string, v: number) =>
      counter({ worker_id, le }, ts, v, 'lat_bucket')
    store.write('worker', [
      b('a', '0.1', 1),
      b('a', '1', 4),
      b('b', '0.1', 2),
      b('b', '5', 2),
      counter({ worker_id: 'a' }, ts, 4, 'lat_count'),
      counter({ worker_id: 'b' }, ts, 2, 'lat_count'),
    ])
    const [p60] = store.histogramQuantiles('worker', {
      metric: 'lat',
      from: NOW - 5 * MIN,
      to: NOW,
      step: 5 * MIN,
      q: [0.6],
    })
    // Only le=0.1 is on both workers; with le=1 kept, p60 would be 1000.
    expect(p60?.points[0]?.v).toBe(percentile(new Map([[0.1, 3]]), 6, 0.6))
    expect(p60?.points[0]?.v).toBeNull()
  })

  it('reads only samples at or after from, even inside the first aligned slot', () => {
    const b = (le: string, ts: number, v: number) =>
      counter({ worker_id: 'a', le }, ts, v, 'lat_bucket')
    store.write('worker', [
      counter({ worker_id: 'a' }, NOW - 4 * MIN, 7),
      counter({ worker_id: 'a' }, NOW - 2 * MIN, 3),
      b('0.1', NOW - 4 * MIN, 9),
      counter({ worker_id: 'a' }, NOW - 4 * MIN, 9, 'lat_count'),
      b('1', NOW - 2 * MIN, 1),
      counter({ worker_id: 'a' }, NOW - 2 * MIN, 1, 'lat_count'),
    ])
    const from = NOW - 3 * MIN
    const [s] = store.query('worker', { metric: 'requests', from, to: NOW, step: 5 * MIN })
    expect(s?.points).toEqual([{ t: NOW - 5 * MIN, v: 3 }])
    const [p50] = store.histogramQuantiles('worker', {
      metric: 'lat',
      from,
      to: NOW,
      step: 5 * MIN,
      q: [0.5],
    })
    expect(p50?.points).toEqual([{ t: NOW - 5 * MIN, v: 1000 }])
  })

  it('histogram quantiles group by labels', () => {
    const ts = NOW - 2 * MIN
    const b = (worker_id: string, le: string, v: number) =>
      counter({ worker_id, le }, ts, v, 'lat_bucket')
    store.write('worker', [
      b('a', '0.1', 4),
      b('a', '1', 4),
      b('b', '0.1', 0),
      b('b', '5', 2),
      counter({ worker_id: 'a' }, ts, 4, 'lat_count'),
      counter({ worker_id: 'b' }, ts, 2, 'lat_count'),
    ])
    const out = store.histogramQuantiles('worker', {
      metric: 'lat',
      from: NOW - 5 * MIN,
      to: NOW,
      step: 5 * MIN,
      q: [0.5],
      groupBy: ['worker_id'],
    })
    expect(out).toEqual([
      {
        metric: 'lat',
        labels: { worker_id: 'a', q: '0.5' },
        points: [{ t: NOW - 5 * MIN, v: 100 }],
      },
      {
        metric: 'lat',
        labels: { worker_id: 'b', q: '0.5' },
        points: [{ t: NOW - 5 * MIN, v: 5000 }],
      },
    ])
  })

  it('histogram quantiles drop bounds missing from a counted sample', () => {
    // At t2 worker b counts requests but reports no finite bound, and at t1
    // worker a and c disagree on every bound: nothing is comparable.
    const t1 = NOW - 4 * MIN
    const t2 = NOW - 2 * MIN
    store.write('worker', [
      counter({ worker_id: 'a', le: '0.1' }, t1, 4, 'lat_bucket'),
      counter({ worker_id: 'c', le: '1' }, t1, 2, 'lat_bucket'),
      counter({ worker_id: 'a' }, t1, 4, 'lat_count'),
      counter({ worker_id: 'c' }, t1, 2, 'lat_count'),
      counter({ worker_id: 'a', le: '0.1' }, t2, 4, 'lat_bucket'),
      counter({ worker_id: 'a' }, t2, 4, 'lat_count'),
      counter({ worker_id: 'b', le: '+Inf' }, t2, 3, 'lat_bucket'),
      counter({ worker_id: 'b' }, t2, 3, 'lat_count'),
      counter({ worker_id: 'z' }, t2, 0, 'lat_count'), // empty histograms count nothing
    ])
    const at = (from: number, to: number) =>
      store.histogramQuantiles('worker', { metric: 'lat', from, to, step: 5 * MIN, q: [0.5] })[0]
        ?.points[0]?.v
    expect(at(t1, t1 + 1)).toBeNull()
    expect(at(t2, t2 + 1)).toBeNull()
    const a = store.histogramQuantiles('worker', {
      metric: 'lat',
      match: { worker_id: 'a' },
      from: NOW - 5 * MIN,
      to: NOW,
      step: 5 * MIN,
      q: [0.5],
    })
    expect(a[0]?.points[0]?.v).toBe(100)
  })

  it('histogram quantiles on a rolled tier keep bounds with full count', () => {
    store.write('worker', [
      counter({ worker_id: 'a', le: '0.1' }, NOW - MIN, 1, 'lat_bucket'),
      counter({ worker_id: 'a', le: '1' }, NOW - MIN, 1, 'lat_bucket'),
      counter({ worker_id: 'a', le: '+Inf' }, NOW - MIN, 1, 'lat_bucket'),
    ])
    const ts = NOW - 3 * D
    const row = (le: string, sum: number, count: number) =>
      seed(
        'insert into samples_5m (series_id, ts, avg, min, max, last, sum, count) values (?, ?, ?, ?, ?, ?, ?, ?)',
        seriesId('lat_bucket', { le, worker_id: 'a' }),
        ts,
        sum / count,
        0,
        sum,
        sum,
        sum,
        count
      )
    row('0.1', 3, 10)
    row('1', 8, 5) // missing from half the samples in the window: dropped
    row('+Inf', 6, 10)
    setMeta('rolled_5m', NOW - D)
    const [p50] = store.histogramQuantiles('worker', {
      metric: 'lat',
      from: NOW - 7 * D,
      to: NOW,
      step: 5 * MIN,
      q: [0.5],
    })
    // No _count series: the total comes from +Inf (6); p50 lands in le=0.1.
    expect(p50?.points.find((p) => p.t === ts)?.v).toBe(100)
  })

  it('overflow folds new series', () => {
    store.close()
    store = new MetricsStore(dir, { now: () => NOW, log: (msg) => logs.push(msg) })
    store.registerBucket('tenant', opts({ maxSeries: 2, overflowLabel: 'worker_id' }))
    const ts = NOW - MIN
    const r = store.write('tenant', [
      counter({ worker_id: 'a', team: 't' }, ts, 1),
      counter({ worker_id: 'b', team: 't' }, ts, 2),
      counter({ worker_id: 'c', team: 't' }, ts, 4),
      counter({ worker_id: 'd', team: 't' }, ts, 8),
    ])
    expect(r).toEqual({ written: 4, deduped: false, overflowed: 2 })
    const grouped = store.query('tenant', {
      metric: 'requests',
      from: ts,
      to: NOW,
      groupBy: ['worker_id'],
    })
    expect(grouped.map((s) => [s.labels, s.points[0]?.v])).toEqual([
      [{ worker_id: '_overflow' }, 12],
      [{ worker_id: 'a' }, 1],
      [{ worker_id: 'b' }, 2],
    ])
    expect(store.query('tenant', { metric: 'requests', from: ts, to: NOW })[0]?.points[0]?.v).toBe(
      15
    )
    // Existing series keep writing normally.
    expect(
      store.write('tenant', [counter({ worker_id: 'a', team: 't' }, NOW - 2 * MIN, 1)])
    ).toEqual({ written: 1, deduped: false, overflowed: 0 })
    expect(logs.filter((m) => m.includes('overflow'))).toHaveLength(1)
  })

  it('overflow strips co-varying labels and keeps stable grouping labels', () => {
    store.close()
    store = new MetricsStore(dir, { now: () => NOW, log: (msg) => logs.push(msg) })
    store.registerBucket(
      'container',
      opts({ maxSeries: 1, overflowLabel: 'container_id', overflowKeepLabels: ['cell'] })
    )
    const ts = NOW - MIN
    const point = (n: number) =>
      counter(
        { cell: 'cell-1', container_id: `c${n}`, team_id: `t${n}`, instance: `i${n}` },
        ts,
        1,
        'cpu_seconds'
      )
    expect(
      store.write(
        'container',
        Array.from({ length: 50 }, (_, n) => point(n))
      )
    ).toEqual({
      written: 50,
      deduped: false,
      overflowed: 49,
    })
    expect(
      store.write(
        'container',
        Array.from({ length: 25 }, (_, n) => point(n + 50))
      )
    ).toEqual({ written: 25, deduped: false, overflowed: 25 })

    const rows = store
      .bucketHandle('container')
      .db.prepare('select labels from series order by id')
      .all() as Array<{ labels: string }>
    expect(rows.map((row) => JSON.parse(row.labels))).toEqual([
      { cell: 'cell-1', container_id: 'c0', instance: 'i0', team_id: 't0' },
      { cell: 'cell-1', container_id: '_overflow' },
    ])

    const grouped = store.query('container', {
      metric: 'cpu_seconds',
      match: { cell: 'cell-1' },
      from: ts,
      to: NOW,
      groupBy: ['container_id'],
    })
    const overflow = grouped.find((s) => s.labels.container_id === '_overflow')
    expect(overflow?.points[0]?.v).toBe(74)
  })

  it('latestTs returns the newest sample of matching series', () => {
    expect(store.latestTs('worker', { worker_id: 'a' })).toBeNull()
    store.write('worker', [
      counter({ worker_id: 'a' }, NOW - 3 * MIN, 1),
      counter({ worker_id: 'a' }, NOW - 5 * MIN, 1),
      counter({ worker_id: 'b' }, NOW - MIN, 1),
    ])
    expect(store.latestTs('worker', { worker_id: 'a' })).toBe(NOW - 3 * MIN)
    expect(store.latestTs('worker', {})).toBe(NOW - MIN)
  })

  it('deleteSeries removes series and samples in all tiers', () => {
    store.write('worker', [
      counter({ worker_id: 'a' }, NOW - MIN, 1),
      gauge({ worker_id: 'a' }, NOW - MIN, 1),
      counter({ worker_id: 'b' }, NOW - MIN, 1),
    ])
    const id = seriesId('requests', { worker_id: 'a' })
    for (const table of ['samples_5m', 'samples_1h']) {
      seed(
        `insert into ${table} (series_id, ts, avg, min, max, last, sum, count) values (?, ?, 1, 1, 1, 1, 1, 1)`,
        id,
        NOW - 40 * D
      )
    }
    expect(store.deleteSeries('worker', { worker_id: 'a' })).toBe(2)
    const db = new DatabaseSync(join(dir, 'worker.db'))
    try {
      for (const table of ['samples_raw', 'samples_5m', 'samples_1h']) {
        const row = db.prepare(`select count(*) n from ${table} where series_id = ?`).get(id) as {
          n: number
        }
        expect(row.n).toBe(0)
      }
      const left = db.prepare('select labels from series').all() as Array<{ labels: string }>
      expect(left.map((r) => r.labels)).toEqual(['{"worker_id":"b"}'])
    } finally {
      db.close()
    }
    expect(() => store.deleteSeries('worker', {})).toThrow()
  })

  it('deleteSeriesByLabelPrefix deletes only the prefixed series, honoring extra matches', () => {
    store.write('worker', [
      counter({ cell: 'c1', worker_id: 'dead:api' }, NOW - MIN, 1),
      gauge({ cell: 'c1', worker_id: 'dead:api' }, NOW - MIN, 1),
      counter({ cell: 'c1', worker_id: 'dead:web' }, NOW - MIN, 1),
      counter({ cell: 'c2', worker_id: 'dead:api' }, NOW - MIN, 1),
      counter({ cell: 'c1', worker_id: 'dead-b:api' }, NOW - MIN, 1),
      counter({ cell: 'c1', worker_id: 'alive:api' }, NOW - MIN, 1),
    ])
    const workers = () =>
      store
        .query('worker', {
          metric: 'requests',
          from: NOW - 5 * MIN,
          to: NOW,
          groupBy: ['cell', 'worker_id'],
        })
        .map((s) => `${s.labels.cell}/${s.labels.worker_id}`)
        .sort()
    // The colon in the prefix keeps `dead-b:` out of a `dead:` sweep.
    expect(store.deleteSeriesByLabelPrefix('worker', 'worker_id', 'dead:', { cell: 'c1' })).toBe(3)
    expect(workers()).toEqual(['c1/alive:api', 'c1/dead-b:api', 'c2/dead:api'])
    // Without the extra match the sweep crosses cells.
    expect(store.deleteSeriesByLabelPrefix('worker', 'worker_id', 'dead:')).toBe(1)
    expect(workers()).toEqual(['c1/alive:api', 'c1/dead-b:api'])
    expect(() => store.deleteSeriesByLabelPrefix('worker', 'worker_id', '')).toThrow()
    expect(() => store.deleteSeriesByLabelPrefix('worker', 'bad-label', 'dead:')).toThrow()
  })

  it('histogram quantiles fall back to the +Inf bucket when _count is missing', () => {
    const t = NOW - 2 * MIN
    const b = (le: string, v: number) =>
      counter({ worker_id: 'a', le }, t, v, 'request_duration_bucket')
    store.write('worker', [b('0.005', 5), b('0.05', 10), b('+Inf', 20)])
    const q = (metric: string) =>
      store.histogramQuantiles('worker', {
        metric,
        from: NOW - 5 * MIN,
        to: NOW,
        step: 5 * MIN,
        q: [0.25, 0.99],
      })
    // Total 20 from +Inf: p25 is in the first bucket, p99 past the last finite one.
    expect(q('request_duration').map((s) => s.points[0]?.v)).toEqual([5, null])

    // Neither _count nor +Inf: no total to rank against, so no quantile.
    store.write('worker', [
      counter({ worker_id: 'a', le: '0.005' }, t, 5, 'other_bucket'),
      counter({ worker_id: 'a', le: '0.05' }, t, 10, 'other_bucket'),
    ])
    expect(q('other').map((s) => s.points[0]?.v)).toEqual([null, null])
  })

  it('caps the slot count for a tiny step over a wide range', () => {
    store.write('worker', [counter({ worker_id: 'a' }, NOW - MIN, 1)])
    const from = NOW - 5 * 365 * D
    const step = store.stepFor('worker', from, NOW, 1000)
    expect(step % H).toBe(0)
    expect((NOW - from) / step).toBeLessThanOrEqual(MAX_SLOTS)
    const [s] = store.query('worker', { metric: 'requests', from, to: NOW, step: 1000 })
    expect(s!.points.length).toBeLessThanOrEqual(MAX_SLOTS)
  })

  it('sees series created or deleted after an earlier query', () => {
    store.write('worker', [counter({ worker_id: 'a' }, NOW - MIN, 1)])
    const ids = () =>
      store
        .query('worker', {
          metric: 'requests',
          from: NOW - 5 * MIN,
          to: NOW,
          groupBy: ['worker_id'],
        })
        .map((s) => s.labels.worker_id)
        .sort()
    expect(ids()).toEqual(['a'])
    store.write('worker', [counter({ worker_id: 'b' }, NOW - MIN, 1)])
    expect(ids()).toEqual(['a', 'b'])
    store.deleteSeries('worker', { worker_id: 'a' })
    expect(ids()).toEqual(['b'])
    expect(
      store.query('worker', {
        metric: 'requests',
        match: { worker_id: 'b' },
        from: NOW - 5 * MIN,
        to: NOW,
      })
    ).toHaveLength(1)
  })

  it('pragmas', () => {
    const db = new DatabaseSync(join(dir, 'worker.db'))
    try {
      expect(db.prepare('pragma journal_mode').get()).toEqual({ journal_mode: 'wal' })
      expect(db.prepare('pragma auto_vacuum').get()).toEqual({ auto_vacuum: 2 })
      expect(db.prepare("select value from meta where key = 'schema_version'").get()).toEqual({
        value: '1',
      })
    } finally {
      db.close()
    }
  })

  it('bounds the input series selection before sample accumulation', () => {
    const ts = NOW - MIN
    store.write('worker', [
      counter({ worker_id: 'a' }, ts, 1),
      counter({ worker_id: 'b' }, ts, 2),
      counter({ worker_id: 'c' }, ts, 3),
    ])
    const limited = store.queryDetailed('worker', {
      metric: 'requests',
      from: ts,
      to: NOW,
      groupBy: ['worker_id'],
      seriesLimit: 2,
    })
    expect(limited.inputTruncated).toBe(true)
    expect(limited.inputSeries).toHaveLength(2)
    expect(limited.series.length).toBeLessThanOrEqual(2)
    const complete = store.queryDetailed('worker', {
      metric: 'requests',
      from: ts,
      to: NOW,
      groupBy: ['worker_id'],
    })
    expect(complete.inputTruncated).toBe(false)
    expect(complete.inputSeries).toHaveLength(3)
  })

  it('interrupts synchronous row accumulation when the caller budget expires', () => {
    const ts = NOW - MIN
    store.write('worker', [counter({ worker_id: 'a' }, ts, 1)])
    expect(() =>
      store.queryDetailed(
        'worker',
        { metric: 'requests', from: ts, to: NOW },
        { shouldStop: () => true }
      )
    ).toThrow(MetricsQueryAbortedError)
  })

  it('updates a warm series cache incrementally when a write creates a series', () => {
    const ts = NOW - MIN
    store.write('worker', [counter({ worker_id: 'a' }, ts, 1)])
    store.query('worker', { metric: 'requests', from: ts, to: NOW })
    const bucket = (
      store as unknown as {
        buckets: Map<string, { seriesByMetric: Map<string, unknown[]> | null }>
      }
    ).buckets.get('worker')!
    const cached = bucket.seriesByMetric?.get('requests')
    expect(cached).toHaveLength(1)
    store.write('worker', [counter({ worker_id: 'b' }, ts, 2)])
    expect(bucket.seriesByMetric?.get('requests')).toBe(cached)
    expect(bucket.seriesByMetric?.get('requests')).toHaveLength(2)
  })

  it('caches folded overflow labels rather than the rejected original labels', () => {
    store.close()
    store = new MetricsStore(dir, { now: () => NOW, log: (msg) => logs.push(msg) })
    store.registerBucket(
      'worker',
      opts({ maxSeries: 1, overflowLabel: 'worker_id', overflowKeepLabels: ['cell'] })
    )
    const ts = NOW - MIN
    store.write('worker', [counter({ worker_id: 'a' }, ts, 1)])
    store.query('worker', { metric: 'requests', from: ts, to: NOW })
    store.write('worker', [counter({ worker_id: 'b', cell: 'cell-1' }, ts, 2)])
    const bucket = (
      store as unknown as {
        buckets: Map<
          string,
          { seriesByMetric: Map<string, Array<{ labels: Record<string, string> }>> | null }
        >
      }
    ).buckets.get('worker')!
    const cached = bucket.seriesByMetric?.get('requests')
    expect(cached).toHaveLength(2)
    expect(cached?.[1]?.labels).toEqual({ cell: 'cell-1', worker_id: '_overflow' })
    expect(
      store.query('worker', {
        metric: 'requests',
        match: { worker_id: 'b' },
        from: ts,
        to: NOW,
      })
    ).toEqual([])
  })

  it('rejects unregistered buckets and unsafe label keys', () => {
    expect(() => store.query('host', { metric: 'x', from: 0, to: 1 })).toThrow(/not registered/)
    expect(() =>
      store.query('worker', { metric: 'x', from: 0, to: MIN, match: { "a'b": '1' } })
    ).toThrow(/label key/)
  })
})

describe('coarser reads when the step allows', () => {
  it('reads a whole rolled window for a single-slot window inside raw span', () => {
    store.write('worker', [counter({ worker_id: 'a' }, NOW - MIN, 1)])
    const id = seriesId('requests', { worker_id: 'a' })
    // A rolled 5m row whose raw rows are gone: only a coarser read sees it.
    seed(
      'insert into samples_5m (series_id, ts, avg, min, max, last, sum, count) values (?, ?, 1, 1, 1, 1, 5, 5)',
      id,
      NOW - 30 * MIN
    )
    setMeta('rolled_5m', NOW - 5 * MIN)
    const [one] = store.query('worker', { metric: 'requests', from: NOW - H, to: NOW, step: NOW })
    expect(one?.points).toEqual([{ t: 0, v: 6 }])
    // A 5m step reads the 5m tier too; a 1m step stays on raw.
    const [five] = store.query('worker', {
      metric: 'requests',
      from: NOW - H,
      to: NOW,
      step: 5 * MIN,
    })
    expect(five?.points.find((p) => p.t === NOW - 30 * MIN)?.v).toBe(5)
    const [raw] = store.query('worker', { metric: 'requests', from: NOW - H, to: NOW, step: MIN })
    expect(raw?.points.find((p) => p.t === NOW - 30 * MIN)?.v).toBeNull()
    // `last` keeps the sample's own time, so it never reads a rolled row.
    const [last] = store.query('worker', {
      metric: 'requests',
      from: NOW - H,
      to: NOW - 10 * MIN,
      step: NOW,
      agg: 'last',
    })
    expect(last?.points).toEqual([{ t: 0, v: null }])
  })

  it('answers exactly as an unrolled store, across unaligned edges and late writes', async () => {
    const refDir = mkdtempSync(join(tmpdir(), 'metrics-store-ref-'))
    const ref = new MetricsStore(refDir, { now: () => NOW, log: () => {} })
    ref.registerBucket('worker', opts())
    const both = (points: Point[]) => {
      store.write('worker', points)
      ref.write('worker', points)
    }
    try {
      const hist = (ts: number, i: number): Point[] => {
        const n = i % 7
        const at = (le: string, v: number) =>
          counter({ worker_id: `w${i % 3}`, le }, ts, v, 'request_duration_bucket')
        return [
          counter({ worker_id: `w${i % 3}` }, ts, n, 'request_duration_count'),
          at('0.01', Math.floor(n / 3)),
          at('0.1', Math.floor(n / 2)),
          // Bound 1 appears in only part of the samples: it must drop out alike.
          ...(i % 11 === 0 ? [] : [at('1', n)]),
          at('+Inf', n),
        ]
      }
      for (let i = 0; i < 6 * 60; i++) {
        const ts = NOW - 6 * H + i * MIN
        both([
          counter({ worker_id: `w${i % 3}` }, ts, (i * 7) % 13),
          gauge({ worker_id: `w${i % 3}` }, ts, (i * 5) % 9),
          ...hist(ts, i),
        ])
      }
      await maintainStore(store)
      // A late write below both watermarks, not yet re-rolled.
      both([counter({ worker_id: 'w1' }, NOW - 3 * H + 2 * MIN, 100)])

      const windows: Array<[number, number, number]> = [
        [NOW - 5 * H - 7 * MIN + 13_000, NOW - 11_000, NOW], // one slot, unaligned
        [NOW - 6 * H, NOW, NOW], // one slot, aligned
        [NOW - 6 * H, NOW, H], // hourly slots
        [NOW - 5 * H - 3 * MIN, NOW - 2 * MIN, 5 * MIN], // 5m slots, unaligned
      ]
      for (const [from, to, step] of windows) {
        for (const agg of ['sum', 'avg', 'min', 'max', 'last'] as const) {
          for (const metric of ['requests', 'inflight']) {
            const q = { metric, from, to, step, agg, groupBy: ['worker_id'] }
            const got = store.query('worker', q)
            const want = ref.query('worker', q)
            expect(got.map((s) => s.labels)).toEqual(want.map((s) => s.labels))
            got.forEach((s, i) =>
              s.points.forEach((p, j) => {
                const w = want[i]?.points[j]
                expect(p.t).toBe(w?.t)
                if (w?.v === null) expect(p.v).toBeNull()
                else expect(p.v).toBeCloseTo(w?.v as number, 9)
                expect(p.lastTs).toBe(w?.lastTs)
              })
            )
          }
        }
        const quantiles = { metric: 'request_duration', from, to, step, q: [0.5, 0.9] }
        const sets = [['worker_id'], []]
        expect(store.histogramQuantileSets('worker', quantiles, sets)).toEqual(
          ref.histogramQuantileSets('worker', quantiles, sets)
        )
        for (const groupBy of sets) {
          expect(store.histogramQuantiles('worker', { ...quantiles, groupBy })).toEqual(
            ref.histogramQuantiles('worker', { ...quantiles, groupBy })
          )
        }
      }
    } finally {
      ref.close()
      rmSync(refDir, { recursive: true, force: true })
    }
  })
})

describe('bucketDefaults', () => {
  it('applies defaults and env overrides', () => {
    const d = bucketDefaults({
      PLANE_METRICS_WORKER_RAW_HOURS: '12',
      PLANE_METRICS_HOST_5M_DAYS: '7',
      PLANE_METRICS_TENANT_1H_DAYS: '90',
      PLANE_METRICS_CELL_MAX_SERIES: '10',
      PLANE_METRICS_CONTAINER_MAX_BYTES: '1000000',
    })
    expect(d.worker).toEqual({
      retention: { rawHours: 12, fiveMinDays: 30, hourDays: 365 },
      maxSeries: 200_000,
      overflowLabel: 'worker_id',
      overflowKeepLabels: ['cell'],
    })
    expect(d.host.retention.fiveMinDays).toBe(7)
    expect(d.tenant.retention.hourDays).toBe(90)
    expect(d.cell.maxSeries).toBe(10)
    expect(d.container.maxBytes).toBe(1_000_000)
    expect(d.resource.maxSeries).toBe(50_000)
    expect(Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.overflowLabel]))).toEqual({
      worker: 'worker_id',
      tenant: 'tenant_id',
      cell: 'cell',
      resource: 'id',
      host: 'node',
      container: 'container_id',
    })
    expect(
      Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.overflowKeepLabels]))
    ).toEqual({
      worker: ['cell'],
      tenant: ['cell'],
      cell: [],
      resource: ['cell'],
      host: ['cell'],
      container: ['cell'],
    })
    expect(() => bucketDefaults({ PLANE_METRICS_WORKER_RAW_HOURS: 'abc' })).toThrow()
  })
})
