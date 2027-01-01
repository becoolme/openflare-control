import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { maintainStore } from './maintain.js'
import { MetricsStore } from './store.js'
import type { BucketOptions, Point } from './types.js'

const MIN = 60_000
const H = 60 * MIN
const D = 24 * H
const START = 400 * D // aligned to every tier

const opts = (over: Partial<BucketOptions> = {}): BucketOptions => ({
  retention: { rawHours: 48, fiveMinDays: 30, hourDays: 365 },
  maxSeries: 1000,
  overflowLabel: 'worker_id',
  ...over,
})

const gauge = (ts: number, value: number, labels: Record<string, string> = { worker_id: 'a' }) =>
  ({ metric: 'inflight', kind: 'gauge', labels, ts, value }) satisfies Point
const counter = (ts: number, value: number, labels: Record<string, string> = { worker_id: 'a' }) =>
  ({ metric: 'requests', kind: 'counter', labels, ts, value }) satisfies Point

let dir: string
let store: MetricsStore
let now: number
let logs: string[]

function open(bucketOpts: BucketOptions = opts()) {
  store = new MetricsStore(dir, { now: () => now, log: (msg) => logs.push(msg) })
  store.registerBucket('worker', bucketOpts)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrics-maintain-'))
  now = START
  logs = []
  open()
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Read the bucket db directly through a second connection. */
function select<T>(sql: string, ...params: Array<string | number>): T[] {
  const db = new DatabaseSync(join(dir, 'worker.db'))
  try {
    return db.prepare(sql).all(...params) as unknown as T[]
  } finally {
    db.close()
  }
}
function exec(sql: string, ...params: Array<string | number>) {
  const db = new DatabaseSync(join(dir, 'worker.db'))
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}
const meta = (key: string) => {
  const [row] = select<{ value: string }>('select value from meta where key = ?', key)
  return row ? Number(row.value) : undefined
}
const rolled = (table: 'samples_5m' | 'samples_1h') =>
  select<Record<string, number>>(
    `select series_id, ts, avg, min, max, last, sum, count from ${table} order by series_id, ts`
  )
const count = (table: string) => select<{ n: number }>(`select count(*) as n from ${table}`)[0]!.n

describe('maintainStore', () => {
  it('rolls raw into 5m and 1h', async () => {
    const base = START - 2 * H
    store.write('worker', [
      gauge(base, 1),
      gauge(base + MIN, 5),
      gauge(base + 2 * MIN, 3),
      gauge(base + 5 * MIN, 10),
      counter(base, 2),
      counter(base + 4 * MIN, 3),
      counter(base + 30 * MIN, 7),
    ])
    const [report] = await maintainStore(store)
    expect(report).toMatchObject({ bucket: 'worker', rolled5m: 4, rolled1h: 2, deleted: 0 })
    expect(meta('rolled_5m')).toBe(START)
    expect(meta('rolled_1h')).toBe(START)

    const fives = rolled('samples_5m')
    const g5 = fives.filter((r) => r.series_id === 1)
    expect(g5).toEqual([
      { series_id: 1, ts: base, avg: 3, min: 1, max: 5, last: 3, sum: 9, count: 3 },
      { series_id: 1, ts: base + 5 * MIN, avg: 10, min: 10, max: 10, last: 10, sum: 10, count: 1 },
    ])
    const c5 = fives.filter((r) => r.series_id === 2)
    expect(c5.map((r) => [r.ts, r.sum, r.count, r.last])).toEqual([
      [base, 5, 2, 3],
      [base + 30 * MIN, 7, 1, 7],
    ])

    expect(rolled('samples_1h')).toEqual([
      { series_id: 1, ts: base, avg: 4.75, min: 1, max: 10, last: 10, sum: 19, count: 4 },
      { series_id: 2, ts: base, avg: 4, min: 2, max: 7, last: 7, sum: 12, count: 3 },
    ])
  })

  it('leaves coarse-tier query results unchanged', async () => {
    for (let m = 0; m < 3 * 60; m++) {
      store.write('worker', [
        gauge(START - 3 * H + m * MIN, m % 11),
        counter(START - 3 * H + m * MIN, m),
      ])
    }
    // Values only: a rolled row's lastTs is its window start, not the sample ts.
    const q = (agg?: 'avg' | 'min' | 'max' | 'last' | 'sum') =>
      store
        .query('worker', {
          metric: ['inflight', 'requests'],
          from: START - 3 * D,
          to: START,
          step: H,
          ...(agg ? { agg } : {}),
        })
        .map((s) => ({ ...s, points: s.points.map(({ t, v }) => ({ t, v })) }))
    const before = [q(), q('min'), q('max'), q('last'), q('sum')]
    await maintainStore(store)
    expect([q(), q('min'), q('max'), q('last'), q('sum')]).toEqual(before)
  })

  it('rerun is idempotent', async () => {
    for (let m = 0; m < 120; m++) store.write('worker', [gauge(START - 3 * H + m * MIN, m)])
    await maintainStore(store)
    const first = { fives: rolled('samples_5m'), hours: rolled('samples_1h') }
    const [again] = await maintainStore(store)
    expect(again).toMatchObject({ rolled5m: 0, rolled1h: 0 })
    expect({ fives: rolled('samples_5m'), hours: rolled('samples_1h') }).toEqual(first)
  })

  it('late sample recomputes its window', async () => {
    const base = START - 2 * H
    store.write('worker', [counter(base + MIN, 4)])
    await maintainStore(store)
    expect(rolled('samples_5m')[0]).toMatchObject({ ts: base, sum: 4, count: 1 })

    now += 10 * MIN
    store.write('worker', [counter(base + 3 * MIN, 6)])
    expect(meta('dirty_5m_min')).toBe(base + 3 * MIN)
    expect(meta('dirty_1h_min')).toBeUndefined()
    await maintainStore(store)
    expect(rolled('samples_5m')[0]).toMatchObject({ ts: base, sum: 10, count: 2, last: 6 })
    expect(rolled('samples_1h')[0]).toMatchObject({ ts: base, sum: 10, count: 2 })
    expect(meta('dirty_5m_min')).toBeUndefined()
    expect(meta('dirty_1h_min')).toBeUndefined()
  })

  it('ignores a late sample older than raw retention', async () => {
    // 48h of minutely data rolled, then a sample from 3 days ago shows up.
    for (let m = 0; m < 47 * 60; m++) store.write('worker', [counter(START - 47 * H + m * MIN, 1)])
    await maintainStore(store)
    now += 5 * MIN
    store.write('worker', [counter(START - 3 * D, 1)])
    expect(meta('dirty_5m_min')).toBeUndefined()
    expect(meta('dirty_1h_min')).toBeUndefined()
    const [report] = await maintainStore(store)
    expect(report).toMatchObject({ rolled5m: 0, rolled1h: 0 })
    expect(meta('dirty_5m_min')).toBeUndefined()
    expect(meta('dirty_1h_min')).toBeUndefined()
  })

  it('a late sample inside raw retention recomputes only from its window', async () => {
    for (let m = 0; m < 47 * 60; m++) store.write('worker', [counter(START - 47 * H + m * MIN, 1)])
    await maintainStore(store)
    now += 5 * MIN
    store.write('worker', [counter(START - 2 * H + MIN, 1)])
    const [report] = await maintainStore(store)
    // The 24 windows from the late one up to START (the newly closed one is empty), 2 hours.
    expect(report).toMatchObject({ rolled5m: 24, rolled1h: 2 })
    expect(meta('dirty_5m_min')).toBeUndefined()
    expect(meta('dirty_1h_min')).toBeUndefined()
  })

  it('catches up after downtime', async () => {
    store.write('worker', [gauge(START - MIN, 1)])
    await maintainStore(store)
    expect(meta('rolled_5m')).toBe(START)

    // Six hours pass with writes but no maintenance.
    for (let m = 0; m < 6 * 60; m++) store.write('worker', [counter(START + m * MIN, 1)])
    now = START + 6 * H
    const [report] = await maintainStore(store)
    expect(report!.rolled5m).toBe(72)
    expect(report!.deleted).toBe(0)
    expect(meta('rolled_5m')).toBe(now)
    expect(meta('rolled_1h')).toBe(now)
    const windows = select<{ ts: number; sum: number }>(
      'select ts, sum from samples_5m where series_id = 2 order by ts'
    )
    expect(windows).toHaveLength(72)
    expect(windows.every((w, i) => w.ts === START + i * 5 * MIN && w.sum === 5)).toBe(true)
    expect(count('samples_raw')).toBe(1 + 6 * 60)
  })

  it('catches up after downtime longer than raw retention without losing unrolled raw', async () => {
    store.close()
    open(opts({ retention: { rawHours: 1, fiveMinDays: 30, hourDays: 365 } }))
    for (let m = 0; m < 6 * 60; m++) store.write('worker', [counter(START + m * MIN, 1)])
    now = START + 6 * H
    const [report] = await maintainStore(store)
    expect(report!.rolled5m).toBe(72)
    // Raw older than 1h (and already rolled) is gone; every window kept its full sum.
    const { total } = select<{ total: number }>('select sum(sum) as total from samples_5m')[0]!
    expect(total).toBe(6 * 60)
    expect(count('samples_raw')).toBe(60)
    expect(report!.deleted).toBe(5 * 60)
  })

  it('resumes from watermark', async () => {
    for (let m = 0; m < 4 * 60; m++) {
      store.write('worker', [
        gauge(START - 4 * H + m * MIN, m % 7),
        counter(START - 4 * H + m * MIN, 1),
      ])
    }
    await maintainStore(store)
    const full = { fives: rolled('samples_5m'), hours: rolled('samples_1h') }

    // Crash half way: rows past the watermark were written but it never advanced.
    store.close()
    exec("update meta set value = ? where key = 'rolled_5m'", String(START - 2 * H - 25 * MIN))
    open()
    await maintainStore(store)
    expect({ fives: rolled('samples_5m'), hours: rolled('samples_1h') }).toEqual(full)
    expect(meta('rolled_5m')).toBe(START)
  })

  it('deletes only rolled data', async () => {
    store.close()
    open(opts({ retention: { rawHours: 0, fiveMinDays: 30, hourDays: 365 } }))
    now = START + 2 * MIN
    store.write('worker', [
      counter(START - 7 * MIN, 1),
      counter(START - 3 * MIN, 1),
      counter(START + MIN, 1),
    ])
    const [report] = await maintainStore(store)
    expect(meta('rolled_5m')).toBe(START)
    expect(report!.deleted).toBe(2)
    expect(select<{ ts: number }>('select ts from samples_raw')).toEqual([{ ts: START + MIN }])
  })

  it('never deletes raw past the watermark even when retention has expired', async () => {
    store.close()
    open(opts({ retention: { rawHours: 0, fiveMinDays: 0, hourDays: 365 } }))
    store.write('worker', [counter(START - 7 * MIN, 1), counter(START - 3 * MIN, 1)])
    exec("insert into meta (key, value) values ('rolled_5m', ?)", String(START - 5 * MIN))
    exec("insert into meta (key, value) values ('rolled_1h', ?)", String(START - H))
    now = START - MIN // the window at START - 5m is not closed yet
    await maintainStore(store)
    expect(select<{ ts: number }>('select ts from samples_raw')).toEqual([{ ts: START - 3 * MIN }])
  })

  it('batches deletes', async () => {
    store.close()
    open(opts({ retention: { rawHours: 0, fiveMinDays: 30, hourDays: 365 } }))
    for (let i = 0; i < 10; i++) store.write('worker', [counter(START - H + i * MIN, 1)])
    const [report] = await maintainStore(store, { batch: 3 })
    expect(report!.deleted).toBe(10)
    expect(count('samples_raw')).toBe(0)
  })

  it('expires 5m and 1h rows by retention', async () => {
    store.close()
    open(opts({ retention: { rawHours: 1, fiveMinDays: 1, hourDays: 2 } }))
    store.write('worker', [counter(START - 3 * D, 1), counter(START - 36 * H, 1)])
    const [report] = await maintainStore(store)
    // raw: both; 5m: both windows; 1h: only the one older than 2d.
    expect(report!.deleted).toBe(2 + 2 + 1)
    expect(rolled('samples_1h').map((r) => r.ts)).toEqual([START - 36 * H])
  })

  it('a failing bucket is logged and does not stop the others', async () => {
    store.registerBucket('tenant', opts({ overflowLabel: 'tenant_id' }))
    store.bucketHandle('worker').db.exec('drop table samples_raw')
    const reports = await maintainStore(store)
    expect(reports.map((r) => r.bucket)).toEqual(['tenant'])
    expect(logs).toContain('metrics maintain failed for bucket')
  })

  it('does nothing on an empty store', async () => {
    const [report] = await maintainStore(store)
    expect(report).toMatchObject({ rolled5m: 0, rolled1h: 0, deleted: 0, trimmedForSize: false })
    expect(report!.bytes).toBeGreaterThan(0)
    expect(meta('rolled_5m')).toBe(START)
    expect(meta('rolled_1h')).toBe(START)
  })

  it('series cleanup drops empty series and old ingested keys', async () => {
    store.write('worker', [counter(START - 3 * D, 1, { worker_id: 'old' })], { dedupeKey: 'k-old' })
    store.write('worker', [counter(START - MIN, 1, { worker_id: 'new' })], { dedupeKey: 'k-new' })
    store.close()
    exec("update ingested set ts = ? where key = 'k-old'", START - 3 * D)
    open(opts({ retention: { rawHours: 1, fiveMinDays: 1, hourDays: 1 } }))

    const [without] = await maintainStore(store)
    expect(without!.seriesDeleted).toBe(0)
    expect(count('series')).toBe(2)

    const [report] = await maintainStore(store, { seriesCleanup: true })
    expect(report!.seriesDeleted).toBe(1)
    expect(select<{ labels: string }>('select labels from series')).toEqual([
      { labels: '{"worker_id":"new"}' },
    ])
    expect(select<{ key: string }>('select key from ingested')).toEqual([{ key: 'k-new' }])
  })

  it('series cleanup scans orphan candidates in bounded batches', async () => {
    for (let i = 0; i < 7; i++) {
      store.write('worker', [counter(START - MIN, 1, { worker_id: `orphan-${i}` })])
    }
    exec('delete from samples_raw')
    let done = false
    let ticks = 0
    const tick = () => {
      if (done) return
      ticks++
      setImmediate(tick)
    }
    setImmediate(tick)
    const round = maintainStore(store, { batch: 3, seriesCleanup: true }).then((reports) => {
      done = true
      return reports
    })
    const [report] = await round
    expect(report!.seriesDeleted).toBe(7)
    expect(count('series')).toBe(0)
    expect(ticks).toBeGreaterThanOrEqual(2)
  })

  it('bounds incremental vacuum work per maintenance round', async () => {
    const db = store.bucketHandle('worker').db
    const original = db.exec.bind(db)
    const statements: string[] = []
    db.exec = ((sql: string) => {
      statements.push(sql)
      return original(sql)
    }) as typeof db.exec
    await maintainStore(store)
    expect(statements).toContain('pragma incremental_vacuum(256)')
    expect(statements).not.toContain('pragma incremental_vacuum')
  })

  it('maxBytes trims oldest raw first', async () => {
    const points: Point[] = []
    for (let i = 0; i < 20_000; i++) {
      points.push(counter(START - 40 * H + i * 6_000, i, { worker_id: `w${i % 20}` }))
    }
    store.write('worker', points)
    const [before] = await maintainStore(store)
    expect(before!.trimmedForSize).toBe(false)
    const rawBefore = count('samples_raw')
    const fivesBefore = count('samples_5m')

    store.close()
    const maxBytes = Math.floor(before!.bytes * 0.8)
    open(opts({ maxBytes }))
    const [report] = await maintainStore(store, { batch: 500 })
    expect(report!.trimmedForSize).toBe(true)
    expect(report!.bytes).toBeLessThanOrEqual(maxBytes)
    expect(count('samples_raw')).toBeLessThan(rawBefore)
    expect(count('samples_5m')).toBe(fivesBefore)
    const { oldest } = select<{ oldest: number }>('select min(ts) as oldest from samples_raw')[0]!
    expect(oldest).toBeGreaterThan(START - 40 * H)
    const { newest } = select<{ newest: number }>('select max(ts) as newest from samples_raw')[0]!
    expect(newest).toBe(START - 40 * H + 19_999 * 6_000)
    expect(logs.some((l) => l.includes('maxBytes'))).toBe(true)
  })

  it('a late write into trimmed raw does not shrink the rolled 5m row', async () => {
    const points: Point[] = []
    for (let i = 0; i < 20_000; i++) {
      points.push(counter(START - 40 * H + i * 6_000, 1, { worker_id: `w${i % 20}` }))
    }
    store.write('worker', points)
    const [before] = await maintainStore(store)
    const slot = START - 40 * H
    const row = () =>
      select<Record<string, number>>(
        `select r.sum, r.count from samples_5m r join series s on s.id = r.series_id
          where s.labels = '{"worker_id":"w0"}' and r.ts = ?`,
        slot
      )[0]
    const rolledBefore = row()
    // w0 reports every 2 minutes: three samples in its first 5m slot.
    expect(rolledBefore).toEqual({ sum: 3, count: 3 })

    store.close()
    open(opts({ maxBytes: Math.floor(before!.bytes * 0.8) }))
    const [trimmed] = await maintainStore(store, { batch: 500 })
    expect(trimmed!.trimmedForSize).toBe(true)
    expect(count('samples_raw')).toBeGreaterThan(0)
    expect(
      select<{ n: number }>(
        'select count(*) as n from samples_raw where ts < ?',
        slot + 5 * MIN
      )[0]!.n
    ).toBe(0)

    // A straggler lands in the trimmed slot: recomputing it from what is left
    // of raw would replace 3 samples with 1.
    store.write('worker', [counter(slot + 1_000, 1, { worker_id: 'w0' })])
    await maintainStore(store, { batch: 500 })
    expect(row()).toEqual(rolledBefore)
  })

  it('yields to the event loop between chunks', async () => {
    // Twelve hours of raw: twelve 1h rollup chunks for the 5m tier.
    for (let m = 0; m < 12 * 60; m++) {
      store.write('worker', [
        counter(START - 12 * H + m * MIN, 1),
        gauge(START - 12 * H + m * MIN, m),
      ])
    }
    let done = false
    let ticks = 0
    const tick = () => {
      if (done) return
      ticks++
      setImmediate(tick)
    }
    setImmediate(tick)
    const round = maintainStore(store).then((r) => {
      done = true
      return r
    })
    const [report] = await round
    expect(report!.rolled5m).toBe(2 * 12 * 12)
    expect(ticks).toBeGreaterThanOrEqual(12)
  })

  it('keeps a late-data marker written while a round is recomputing', async () => {
    for (let m = 0; m < 6 * 60; m++) store.write('worker', [counter(START - 6 * H + m * MIN, 1)])
    await maintainStore(store)
    now += 5 * MIN
    // A late sample 6h back: the next round recomputes six 1h chunks.
    store.write('worker', [counter(START - 6 * H + 2 * MIN, 1)])
    expect(meta('dirty_5m_min')).toBe(START - 6 * H + 2 * MIN)

    // Once the first recompute chunk is committed, another late sample lands
    // in the window that chunk already rebuilt.
    let wrote = false
    const lateWrite = () => {
      const marker = store
        .bucketHandle('worker')
        .db.prepare("select value from meta where key = 'dirty_5m_min'")
        .get() as { value: string } | undefined
      if (marker && Number(marker.value) >= START - 5 * H) {
        store.write('worker', [counter(START - 6 * H + 3 * MIN, 1)])
        wrote = true
        return
      }
      setImmediate(lateWrite)
    }
    setImmediate(lateWrite)
    await maintainStore(store)
    expect(wrote).toBe(true)
    expect(meta('dirty_5m_min')).toBe(START - 6 * H + 3 * MIN)

    await maintainStore(store)
    const [first] = select<{ sum: number }>(
      'select sum from samples_5m where ts = ?',
      START - 6 * H
    )
    expect(first!.sum).toBe(5 + 2)
    expect(meta('dirty_5m_min')).toBeUndefined()
  })
  it('marks 1h dirty as soon as a 5m chunk below its watermark commits', async () => {
    for (let m = 0; m < 6 * 60; m++) store.write('worker', [counter(START - 6 * H + m * MIN, 1)])
    await maintainStore(store)
    expect(meta('rolled_1h')).toBeGreaterThan(START - 6 * H)
    now += 5 * MIN
    store.write('worker', [counter(START - 6 * H + 2 * MIN, 1)])
    expect(meta('dirty_1h_min')).toBeUndefined()

    // After the first 5m recompute chunk commits (and before the 1h tier is
    // rolled), the 1h marker must already cover the rewritten window, so a
    // 1h read falls back to the fresh 5m rows instead of the stale hour.
    let seen: number | undefined
    let hourSum: number | undefined
    const probe = () => {
      const db = store.bucketHandle('worker').db
      const row = (key: string) =>
        db.prepare('select value from meta where key = ?').get(key) as { value: string } | undefined
      const five = row('dirty_5m_min')
      if (five && Number(five.value) >= START - 5 * H) {
        seen = row('dirty_1h_min') ? Number(row('dirty_1h_min')!.value) : -1
        const [s] = store.query('worker', {
          metric: 'requests',
          from: START - 6 * H,
          to: START - 5 * H,
          step: H,
          groupBy: [],
        })
        hourSum = s?.points[0]?.v ?? undefined
        return
      }
      setImmediate(probe)
    }
    setImmediate(probe)
    await maintainStore(store)
    expect(seen).toBe(START - 6 * H)
    expect(hourSum).toBe(61)
    expect(meta('dirty_1h_min')).toBeUndefined()
    const [hour] = select<{ sum: number }>('select sum from samples_1h where ts = ?', START - 6 * H)
    expect(hour!.sum).toBe(61)
  })

  it('an aborted round keeps committed chunks and the next round finishes', async () => {
    for (let m = 0; m < 12 * 60; m++) store.write('worker', [counter(START - 12 * H + m * MIN, 1)])
    const abort = new AbortController()
    const watch = () => {
      if ((meta('rolled_5m') ?? 0) > 0) return abort.abort(new Error('shutdown'))
      setImmediate(watch)
    }
    setImmediate(watch)
    await expect(maintainStore(store, { signal: abort.signal })).rejects.toThrow('shutdown')
    const partial = meta('rolled_5m')!
    expect(partial).toBeGreaterThan(START - 12 * H)
    expect(partial).toBeLessThan(START)
    expect(count('samples_1h')).toBe(0)

    await maintainStore(store)
    const sums = select<{ sum: number }>('select sum from samples_1h order by ts')
    expect(sums.map((r) => r.sum)).toEqual(Array(sums.length).fill(60))
    expect(sums.length).toBeGreaterThan(0)
    expect(meta('rolled_5m')).toBeGreaterThan(partial)
  })
})
