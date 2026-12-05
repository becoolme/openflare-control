import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { percentile } from '../cellReport.js'
import { PRAGMAS, SCHEMA } from './schema.js'
import type {
  Agg,
  BucketName,
  BucketOptions,
  Kind,
  Point,
  QuantileInput,
  QueryInput,
  Retention,
  Series,
  SeriesPoint,
  WriteResult,
} from './types.js'

const MIN = 60_000
const H = 60 * MIN
const D = 24 * H
const RAW_STEP = MIN
const FIVE_MIN = 5 * MIN
const OVERFLOW = '_overflow'
const LABEL_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

type Tier = 'raw' | '5m' | '1h'
const RESOLUTION: Record<Tier, number> = { raw: RAW_STEP, '5m': FIVE_MIN, '1h': H }

/** @internal What maintenance needs from a bucket. */
export interface BucketHandle {
  db: DatabaseSync
  opts: BucketOptions
  now: () => number
  log: (msg: string, extra?: object) => void
  /** Keep the cached series count in step after maintenance deletes series. */
  seriesDeleted: (n: number) => void
}

interface SeriesRow {
  id: number
  metric: string
  kind: Kind
  labels: string
}

/** One contributing row: a raw sample (count 1) or a rolled window. */
interface Row {
  series_id: number
  ts: number
  avg: number
  min: number
  max: number
  last: number
  sum: number
  count: number
}

/** A single series' aggregate over one slot. */
interface Cell {
  v: number
  lastTs: number
}

interface Bucket {
  name: BucketName
  db: DatabaseSync
  opts: BucketOptions
  seriesCount: number
  lastWarnMs: number
  stmts: {
    dedupe: StatementSync
    findSeries: StatementSync
    touchSeries: StatementSync
    insertSeries: StatementSync
    addCounter: StatementSync
    setGauge: StatementSync
    getMeta: StatementSync
    markDirty: StatementSync
  }
  /** Statements whose SQL depends on the shape of a query (metric count, match keys). */
  dynamic: Map<string, StatementSync>
}

function canonical(labels: Record<string, string>): string {
  const sorted: Record<string, string> = {}
  for (const key of Object.keys(labels).sort()) sorted[key] = labels[key] as string
  return JSON.stringify(sorted)
}

function labelPath(key: string): string {
  if (!LABEL_KEY.test(key)) throw new Error(`invalid label key ${JSON.stringify(key)}`)
  return `$.${key}`
}

const TIERS: Tier[] = ['raw', '5m', '1h']

/** The coarser of the span tier (<=48h raw, <=30d 5m, else 1h) and the age
 * tier: a window starting before a tier's retention reads the next tier up. */
function tierFor(from: number, to: number, now: number, retention: Retention): Tier {
  const span = to - from
  const bySpan = span <= 48 * H ? 0 : span <= 30 * D ? 1 : 2
  const byAge =
    from >= now - retention.rawHours * H ? 0 : from >= now - retention.fiveMinDays * D ? 1 : 2
  return TIERS[Math.max(bySpan, byAge)] as Tier
}

export class MetricsStore {
  private readonly buckets = new Map<BucketName, Bucket>()
  private readonly now: () => number
  private readonly log: (msg: string, extra?: object) => void

  constructor(
    private readonly dir: string,
    opts: { now?: () => number; log?: (msg: string, extra?: object) => void } = {}
  ) {
    this.now = opts.now ?? Date.now
    this.log = opts.log ?? ((msg, extra) => console.warn(msg, extra ?? ''))
  }

  registerBucket(name: BucketName, opts: BucketOptions): void {
    if (this.buckets.has(name)) throw new Error(`metrics bucket ${name} already registered`)
    mkdirSync(this.dir, { recursive: true })
    const db = new DatabaseSync(join(this.dir, `${name}.db`))
    for (const pragma of PRAGMAS) db.exec(pragma)
    db.exec(SCHEMA)
    const { n } = db.prepare('select count(*) as n from series').get() as { n: number }
    this.buckets.set(name, {
      name,
      db,
      opts,
      seriesCount: n,
      lastWarnMs: Number.NEGATIVE_INFINITY,
      stmts: {
        dedupe: db.prepare('insert into ingested (key, ts) values (?, ?) on conflict do nothing'),
        findSeries: db.prepare('select id from series where metric = ? and labels = ?'),
        touchSeries: db.prepare(
          'update series set last_seen_ms = max(last_seen_ms, ?) where id = ?'
        ),
        insertSeries: db.prepare(
          'insert into series (metric, kind, labels, last_seen_ms) values (?, ?, ?, ?) returning id'
        ),
        addCounter: db.prepare(
          `insert into samples_raw (series_id, ts, value) values (?, ?, ?)
           on conflict (series_id, ts) do update set value = value + excluded.value`
        ),
        setGauge: db.prepare(
          `insert into samples_raw (series_id, ts, value) values (?, ?, ?)
           on conflict (series_id, ts) do update set value = excluded.value`
        ),
        getMeta: db.prepare('select value from meta where key = ?'),
        markDirty: db.prepare(
          `insert into meta (key, value) values (?, ?)
           on conflict (key) do update
           set value = min(cast(value as integer), cast(excluded.value as integer))`
        ),
      },
      dynamic: new Map(),
    })
  }

  write(bucket: BucketName, points: Point[], opts: { dedupeKey?: string } = {}): WriteResult {
    const b = this.bucket(bucket)
    const { db, stmts } = b
    let written = 0
    let overflowed = 0
    let created = 0
    // Samples older than raw retention can never be re-rolled (their window's
    // raw may be gone), so they do not count as late data.
    const rollable = this.now() - b.opts.retention.rawHours * H
    let minTs = Number.POSITIVE_INFINITY
    db.exec('begin immediate')
    try {
      if (opts.dedupeKey !== undefined) {
        const { changes } = stmts.dedupe.run(opts.dedupeKey, this.now())
        if (Number(changes) === 0) {
          db.exec('rollback')
          return { written: 0, deduped: true, overflowed: 0 }
        }
      }
      for (const point of points) {
        let labels = canonical(point.labels)
        let found = stmts.findSeries.get(point.metric, labels) as { id: number } | undefined
        if (!found && b.seriesCount + created >= b.opts.maxSeries) {
          labels = canonical({ ...point.labels, [b.opts.overflowLabel]: OVERFLOW })
          found = stmts.findSeries.get(point.metric, labels) as { id: number } | undefined
          overflowed++
        }
        let id: number
        if (found) {
          id = found.id
          stmts.touchSeries.run(point.ts, id)
        } else {
          id = (
            stmts.insertSeries.get(point.metric, point.kind, labels, point.ts) as { id: number }
          ).id
          created++
        }
        const insert = point.kind === 'counter' ? stmts.addCounter : stmts.setGauge
        insert.run(id, point.ts, point.value)
        written++
        if (point.ts >= rollable && point.ts < minTs) minTs = point.ts
      }
      // A sample behind the 5m watermark lands in an already-rolled window:
      // leave a marker so maintenance recomputes from there. The 1h tier needs
      // no marker here: rewriting a 5m window below `rolled_1h` marks it.
      if (minTs < this.watermark(b, 'rolled_5m')) {
        stmts.markDirty.run('dirty_5m_min', String(minTs))
      }
      db.exec('commit')
    } catch (err) {
      db.exec('rollback')
      throw err
    }
    b.seriesCount += created
    if (overflowed > 0) {
      const now = this.now()
      if (now - b.lastWarnMs >= MIN) {
        b.lastWarnMs = now
        this.log('metrics series overflow: new series folded into _overflow', {
          bucket,
          maxSeries: b.opts.maxSeries,
          overflowLabel: b.opts.overflowLabel,
          overflowed,
        })
      }
    }
    return { written, deduped: false, overflowed }
  }

  /** The step `query` / `histogramQuantiles` will actually use: the requested
   * one, raised to the chosen tier's resolution. */
  stepFor(bucket: BucketName, from: number, to: number, requested?: number): number {
    return this.plan(this.bucket(bucket), from, to, requested).step
  }

  query(bucket: BucketName, q: QueryInput): Series[] {
    const b = this.bucket(bucket)
    const metrics = Array.isArray(q.metric) ? q.metric : [q.metric]
    const { tier, step, slots } = this.plan(b, q.from, q.to, q.step)
    const series = this.findSeries(b, metrics, q.match ?? {})
    if (series.length === 0 || slots.length === 0) return []
    const rows = this.rows(b, tier, series, q.from, q.to)
    const bySeries = new Map<number, Row[]>()
    for (const row of rows) {
      const list = bySeries.get(row.series_id)
      if (list) list.push(row)
      else bySeries.set(row.series_id, [row])
    }

    const groupBy = q.groupBy ?? []
    const groups = new Map<
      string,
      { metric: string; labels: Record<string, string>; merged: Map<number, Cell> }
    >()
    for (const s of series) {
      const labels = JSON.parse(s.labels) as Record<string, string>
      const picked: Record<string, string> = {}
      for (const key of groupBy) if (key in labels) picked[key] = labels[key] as string
      const key = `${s.metric}\u0000${canonical(picked)}`
      let group = groups.get(key)
      if (!group) {
        group = { metric: s.metric, labels: picked, merged: new Map() }
        groups.set(key, group)
      }
      const agg: Agg = q.agg ?? (s.kind === 'counter' ? 'sum' : 'avg')
      for (const [t, cell] of aggregateSlots(bySeries.get(s.id) ?? [], step, agg)) {
        const prev = group.merged.get(t)
        group.merged.set(t, prev ? mergeCells(prev, cell, agg) : cell)
      }
    }

    return [...groups.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, g]) => ({
        metric: g.metric,
        labels: g.labels,
        points: slots.map((t): SeriesPoint => {
          const cell = g.merged.get(t)
          if (!cell) return { t, v: null }
          return q.agg === 'last' ? { t, v: cell.v, lastTs: cell.lastTs } : { t, v: cell.v }
        }),
      }))
  }

  histogramQuantiles(bucket: BucketName, q: QuantileInput): Series[] {
    const b = this.bucket(bucket)
    const { tier, step, slots } = this.plan(b, q.from, q.to, q.step)
    const match = q.match ?? {}
    const groupBy = (q.groupBy ?? []).filter((key) => key !== 'le')
    const bucketSeries = this.findSeries(b, [`${q.metric}_bucket`], match)
    const countSeries = this.findSeries(b, [`${q.metric}_count`], match)
    const all = [...bucketSeries, ...countSeries]
    const rows = all.length && slots.length ? this.rows(b, tier, all, q.from, q.to) : []

    /** Group key per series; with no groupBy every series is in group ''. */
    const groups = new Map<string, Record<string, string>>()
    if (groupBy.length === 0) groups.set('', {})
    const groupOf = new Map<number, string>()
    const leOf = new Map<number, number>()
    for (const s of all) {
      const labels = JSON.parse(s.labels) as Record<string, string>
      const picked: Record<string, string> = {}
      for (const key of groupBy) if (key in labels) picked[key] = labels[key] as string
      const key = groupBy.length ? canonical(picked) : ''
      if (!groups.has(key)) groups.set(key, picked)
      groupOf.set(s.id, key)
      if (s.metric !== `${q.metric}_bucket`) continue
      const le = Number(labels.le)
      if (Number.isFinite(le) && le >= 0) leOf.set(s.id, le)
    }
    const countIds = new Set(countSeries.map((s) => s.id))
    /** Per group and slot: le -> (row ts -> samples covered), le -> sum, row ts ->
     * samples with a nonzero _count (a lower bound on rolled rows), and _count total. */
    const perSlot = new Map<
      string,
      {
        cover: Map<number, Map<number, number>>
        sums: Map<number, number>
        counted: Map<number, number>
        total: number | null
      }
    >()
    for (const row of rows) {
      const t = Math.floor(row.ts / step) * step
      const key = `${groupOf.get(row.series_id) ?? ''}\u0000${t}`
      let slot = perSlot.get(key)
      if (!slot) {
        slot = { cover: new Map(), sums: new Map(), counted: new Map(), total: null }
        perSlot.set(key, slot)
      }
      if (countIds.has(row.series_id)) {
        slot.total = (slot.total ?? 0) + row.sum
        // Every sample of a row with min > 0 counted requests; otherwise at
        // least one did when max > 0. Empty histograms carry no bounds.
        const counted = row.min > 0 ? row.count : row.max > 0 ? 1 : 0
        slot.counted.set(row.ts, (slot.counted.get(row.ts) ?? 0) + counted)
        continue
      }
      const le = leOf.get(row.series_id)
      if (le === undefined) continue
      slot.sums.set(le, (slot.sums.get(le) ?? 0) + row.sum)
      let cover = slot.cover.get(le)
      if (!cover) slot.cover.set(le, (cover = new Map()))
      cover.set(row.ts, (cover.get(row.ts) ?? 0) + row.count)
    }

    const cumulative = new Map<string, { bounds: Map<number, number>; total: number }>()
    for (const [key, slot] of perSlot) {
      // A bound is common when, at every sampled instant (raw) or window
      // (rolled) in the slot, it covers as many samples as the fullest bound
      // and as every sample that counted requests.
      const fullest = new Map(slot.counted)
      for (const cover of slot.cover.values()) {
        for (const [ts, n] of cover) fullest.set(ts, Math.max(fullest.get(ts) ?? 0, n))
      }
      const bounds = new Map<number, number>()
      for (const [le, cover] of slot.cover) {
        let common = true
        for (const [ts, n] of fullest) {
          if ((cover.get(ts) ?? 0) !== n) {
            common = false
            break
          }
        }
        if (common) bounds.set(le, slot.sums.get(le) ?? 0)
      }
      const total = slot.total ?? Math.max(0, ...bounds.values())
      cumulative.set(key, { bounds, total })
    }

    return [...groups.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .flatMap(([group, labels]) =>
        q.q.map((quantile) => ({
          metric: q.metric,
          labels: { ...labels, q: String(quantile) },
          points: slots.map((t) => {
            const c = cumulative.get(`${group}\u0000${t}`)
            return { t, v: c ? percentile(c.bounds, c.total, quantile) : null }
          }),
        }))
      )
  }

  latestTs(bucket: BucketName, match: Record<string, string>): number | null {
    const b = this.bucket(bucket)
    const { where, params } = matchClause(match)
    const row = this.stmt(b, `select max(last_seen_ms) as ts from series where ${where}`).get(
      ...params
    ) as { ts: number | null }
    return row.ts ?? null
  }

  deleteSeries(bucket: BucketName, match: Record<string, string>): number {
    if (Object.keys(match).length === 0) throw new Error('deleteSeries requires a label match')
    const b = this.bucket(bucket)
    const { where, params } = matchClause(match)
    const ids = `select id from series where ${where}`
    b.db.exec('begin immediate')
    try {
      for (const table of ['samples_raw', 'samples_5m', 'samples_1h']) {
        this.stmt(b, `delete from ${table} where series_id in (${ids})`).run(...params)
      }
      const { changes } = this.stmt(b, `delete from series where ${where}`).run(...params)
      b.db.exec('commit')
      b.seriesCount -= Number(changes)
      return Number(changes)
    } catch (err) {
      b.db.exec('rollback')
      throw err
    }
  }

  /** @internal Registered bucket names, for maintenance. */
  bucketNames(): BucketName[] {
    return [...this.buckets.keys()]
  }

  /** @internal Raw access to a bucket's db for `maintainStore`. */
  bucketHandle(name: BucketName): BucketHandle {
    const b = this.bucket(name)
    return {
      db: b.db,
      opts: b.opts,
      now: this.now,
      log: this.log,
      seriesDeleted: (n) => {
        b.seriesCount -= n
      },
    }
  }

  close(): void {
    for (const b of this.buckets.values()) b.db.close()
    this.buckets.clear()
  }

  private bucket(name: BucketName): Bucket {
    const b = this.buckets.get(name)
    if (!b) throw new Error(`metrics bucket ${name} is not registered`)
    return b
  }

  private stmt(b: Bucket, sql: string): StatementSync {
    let stmt = b.dynamic.get(sql)
    if (!stmt) {
      stmt = b.db.prepare(sql)
      b.dynamic.set(sql, stmt)
    }
    return stmt
  }

  private plan(b: Bucket, from: number, to: number, requested?: number) {
    const tier = tierFor(from, to, this.now(), b.opts.retention)
    const step = Math.max(requested ?? RESOLUTION[tier], RESOLUTION[tier])
    const slots: number[] = []
    for (let t = Math.floor(from / step) * step; t < to; t += step) slots.push(t)
    return { tier, step, slots }
  }

  private findSeries(b: Bucket, metrics: string[], match: Record<string, string>): SeriesRow[] {
    if (metrics.length === 0) return []
    const m = matchClause(match)
    const sql = `select id, metric, kind, labels from series
      where metric in (${metrics.map(() => '?').join(', ')}) and ${m.where}`
    return this.stmt(b, sql).all(...metrics, ...m.params) as unknown as SeriesRow[]
  }

  private watermark(b: Bucket, key: string): number {
    const row = b.stmts.getMeta.get(key) as { value: string } | undefined
    const value = row ? Number(row.value) : 0
    return Number.isFinite(value) ? value : 0
  }

  /** Rows of the chosen tier, with the part at or past that tier's rollup
   * watermark read from the next finer tier (recursively down to raw). */
  private rows(b: Bucket, tier: Tier, series: SeriesRow[], from: number, to: number): Row[] {
    const ranges: Array<{ table: string; lo: number; hi: number }> = []
    if (tier === 'raw') {
      ranges.push({ table: 'samples_raw', lo: from, hi: to })
    } else {
      const w5m = this.watermark(b, 'rolled_5m')
      let rawFrom = Math.max(from, w5m)
      if (tier === '1h') {
        const w1h = this.watermark(b, 'rolled_1h')
        ranges.push({ table: 'samples_1h', lo: from, hi: Math.min(to, w1h) })
        ranges.push({ table: 'samples_5m', lo: Math.max(from, w1h), hi: Math.min(to, w5m) })
        rawFrom = Math.max(rawFrom, w1h)
      } else {
        ranges.push({ table: 'samples_5m', lo: from, hi: Math.min(to, w5m) })
      }
      ranges.push({ table: 'samples_raw', lo: rawFrom, hi: to })
    }
    const ids = series.map((s) => s.id)
    const out: Row[] = []
    for (const { table, lo, hi } of ranges) {
      if (lo >= hi) continue
      const cols =
        table === 'samples_raw'
          ? 'value as avg, value as min, value as max, value as last, value as sum, 1 as count'
          : 'avg, min, max, last, sum, count'
      // Chunk ids to stay well below SQLite's bound-parameter limit.
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500)
        const sql = `select series_id, ts, ${cols} from ${table}
          where series_id in (${chunk.map(() => '?').join(', ')}) and ts >= ? and ts < ?`
        // Append one by one: spreading a large result overflows the call stack.
        for (const row of this.stmt(b, sql).all(...chunk, lo, hi) as unknown as Row[]) {
          out.push(row)
        }
      }
    }
    return out
  }
}

function matchClause(match: Record<string, string>) {
  const keys = Object.keys(match).sort()
  if (keys.length === 0) return { where: '1 = 1', params: [] as string[] }
  return {
    where: keys.map(() => 'json_extract(labels, ?) = ?').join(' and '),
    params: keys.flatMap((k) => [labelPath(k), match[k] as string]),
  }
}

/** Aggregate one series' rows into slots. Raw rows carry count 1, so the
 * rolled-tier formulas reduce to plain aggregation over raw values. */
function aggregateSlots(rows: Row[], step: number, agg: Agg): Map<number, Cell> {
  const acc = new Map<
    number,
    { wsum: number; n: number; min: number; max: number; sum: number; last: number; lastTs: number }
  >()
  for (const r of rows) {
    const t = Math.floor(r.ts / step) * step
    const a = acc.get(t)
    if (!a) {
      acc.set(t, {
        wsum: r.avg * r.count,
        n: r.count,
        min: r.min,
        max: r.max,
        sum: r.sum,
        last: r.last,
        lastTs: r.ts,
      })
      continue
    }
    a.wsum += r.avg * r.count
    a.n += r.count
    a.min = Math.min(a.min, r.min)
    a.max = Math.max(a.max, r.max)
    a.sum += r.sum
    if (r.ts > a.lastTs) {
      a.last = r.last
      a.lastTs = r.ts
    }
  }
  const out = new Map<number, Cell>()
  for (const [t, a] of acc) {
    const v =
      agg === 'avg'
        ? a.n > 0
          ? a.wsum / a.n
          : null
        : agg === 'min'
          ? a.min
          : agg === 'max'
            ? a.max
            : agg === 'last'
              ? a.last
              : a.sum
    if (v !== null) out.set(t, { v, lastTs: a.lastTs })
  }
  return out
}

/** Merge two series' values for the same slot: min/max keep their extreme,
 * every other aggregation adds. */
function mergeCells(a: Cell, b: Cell, agg: Agg): Cell {
  const v = agg === 'min' ? Math.min(a.v, b.v) : agg === 'max' ? Math.max(a.v, b.v) : a.v + b.v
  return { v, lastTs: Math.max(a.lastTs, b.lastTs) }
}
