import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { percentile } from '../cellReport.js'
import { PRAGMAS, SCHEMA } from './schema.js'
import type {
  Agg,
  BucketName,
  BucketOptions,
  MatchedSeries,
  Point,
  QuantileInput,
  QueryInput,
  QueryResult,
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
/** Most slots one read returns: a year of 1h slots fits. */
export const MAX_SLOTS = 10_000
const LABEL_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

type Tier = 'raw' | '5m' | '1h'
const RESOLUTION: Record<Tier, number> = { raw: RAW_STEP, '5m': FIVE_MIN, '1h': H }

/** @internal What maintenance needs from a bucket. */
export interface BucketHandle {
  db: DatabaseSync
  opts: BucketOptions
  now: () => number
  log: (msg: string, extra?: object) => void
  /** Keep the cached series count and rows in step after maintenance deletes series. */
  seriesDeleted: (rows: Array<{ id: number; metric: string }>) => void
}

type SeriesRow = MatchedSeries

interface SeriesSelection {
  rows: SeriesRow[]
  truncated: boolean
}

/** Optional cancellation for a synchronous query. The check runs between row
 * chunks (and periodically inside one), so a caller can enforce a round clock
 * without waiting for every matching row first. */
export interface QueryExecution {
  shouldStop?: () => boolean
}

export class MetricsQueryAbortedError extends Error {
  constructor() {
    super('metrics query stopped before completion')
    this.name = 'MetricsQueryAbortedError'
  }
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

/** A half-open `[lo, hi)` span of one samples table. */
interface Range {
  table: string
  lo: number
  hi: number
}

interface Bucket {
  name: BucketName
  db: DatabaseSync
  opts: BucketOptions
  seriesCount: number
  /** Every series by metric, loaded on first read and then updated
   * incrementally by write/delete paths, so a query never scans the series
   * table again after warmup. */
  seriesByMetric: Map<string, SeriesRow[]> | null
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

function foldedOverflowLabels(
  labels: Record<string, string>,
  opts: BucketOptions
): Record<string, string> {
  const folded: Record<string, string> = {}
  for (const key of opts.overflowKeepLabels ?? []) {
    const value = labels[key]
    if (value !== undefined) folded[key] = value
  }
  folded[opts.overflowLabel] = OVERFLOW
  return folded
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
      seriesByMetric: null,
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
    const createdSeries: SeriesRow[] = []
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
        let pointLabels = point.labels
        let labels = canonical(pointLabels)
        let found = stmts.findSeries.get(point.metric, labels) as { id: number } | undefined
        if (!found && b.seriesCount + created >= b.opts.maxSeries) {
          pointLabels = foldedOverflowLabels(point.labels, b.opts)
          labels = canonical(pointLabels)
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
          createdSeries.push({
            id,
            metric: point.metric,
            kind: point.kind,
            labels: { ...pointLabels },
          })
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
    if (createdSeries.length > 0 && b.seriesByMetric) {
      for (const row of createdSeries) {
        const list = b.seriesByMetric.get(row.metric) ?? []
        list.push(row)
        b.seriesByMetric.set(row.metric, list)
      }
    }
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

  /** Select matching stored series without reading samples. Bounded readers
   * use the same ordering and limit as `queryDetailed` to derive grouping
   * keys before the sample read. */
  selectSeries(
    bucket: BucketName,
    metric: string | string[],
    match: Record<string, string> = {},
    seriesLimit?: number
  ): Pick<QueryResult, 'inputSeries' | 'inputTruncated'> {
    const metrics = Array.isArray(metric) ? metric : [metric]
    const selected = this.findSeries(this.bucket(bucket), metrics, match, {}, seriesLimit)
    return { inputSeries: selected.rows, inputTruncated: selected.truncated }
  }

  query(bucket: BucketName, q: QueryInput, execution: QueryExecution = {}): Series[] {
    return this.queryDetailed(bucket, q, execution).series
  }

  /** `query` plus the bounded input selection. Internal readers that impose a
   * series cap need both the truncation signal and the limited rows (for
   * example to derive label keys without scanning the whole series table). */
  queryDetailed(bucket: BucketName, q: QueryInput, execution: QueryExecution = {}): QueryResult {
    const b = this.bucket(bucket)
    const metrics = Array.isArray(q.metric) ? q.metric : [q.metric]
    const checkStop = () => {
      if (execution.shouldStop?.() === true) throw new MetricsQueryAbortedError()
    }
    // `last` reports the newest sample's own time (`lastTs`), which a rolled
    // row does not keep, so it never reads coarser than the span needs.
    const { step, slots, ranges } = this.plan(b, q.from, q.to, q.step, q.agg !== 'last')
    const selected = this.findSeries(
      b,
      metrics,
      q.match ?? {},
      q.matchPrefix ?? {},
      q.seriesLimit,
      checkStop
    )
    const series = selected.rows
    if (series.length === 0 || slots.length === 0) {
      return { series: [], inputSeries: series, inputTruncated: selected.truncated }
    }
    checkStop()
    const bySeries = new Map<number, SlotAccumulator>()
    const fold = (row: Row) => {
      let acc = bySeries.get(row.series_id)
      if (!acc) bySeries.set(row.series_id, (acc = new SlotAccumulator(step)))
      acc.add(row)
    }
    // A single `last` slot only needs each series' newest row.
    if (q.agg === 'last' && slots.length === 1) {
      this.eachNewestRow(b, ranges, series, fold, checkStop)
    } else {
      this.eachRow(b, ranges, series, fold, checkStop)
    }

    const groupBy = q.groupBy ?? []
    const groups = new Map<
      string,
      { metric: string; labels: Record<string, string>; merged: Map<number, Cell> }
    >()
    for (const s of series) {
      checkStop()
      const labels = s.labels
      const picked: Record<string, string> = {}
      for (const key of groupBy) if (key in labels) picked[key] = labels[key] as string
      const key = `${s.metric}\u0000${canonical(picked)}`
      let group = groups.get(key)
      if (!group) {
        group = { metric: s.metric, labels: picked, merged: new Map() }
        groups.set(key, group)
      }
      const agg: Agg = q.agg ?? (s.kind === 'counter' ? 'sum' : 'avg')
      const acc = bySeries.get(s.id)
      if (!acc) continue
      for (const [t, cell] of acc.cells(agg)) {
        const prev = group.merged.get(t)
        group.merged.set(t, prev ? mergeCells(prev, cell, agg) : cell)
      }
    }

    const out = [...groups.entries()]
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
    return { series: out, inputSeries: series, inputTruncated: selected.truncated }
  }

  histogramQuantiles(bucket: BucketName, q: QuantileInput): Series[] {
    return this.histogramQuantileSets(bucket, q, [q.groupBy ?? []])[0] ?? []
  }

  /** `histogramQuantiles` for several groupings at once (`q.groupBy` is
   * ignored): the rows are read once and folded into every grouping. */
  histogramQuantileSets(
    bucket: BucketName,
    q: Omit<QuantileInput, 'groupBy'>,
    groupings: string[][]
  ): Series[][] {
    const b = this.bucket(bucket)
    const { step, slots, ranges } = this.plan(b, q.from, q.to, q.step, true)
    const match = q.match ?? {}
    const matchPrefix = q.matchPrefix ?? {}
    const bucketSeries = this.findSeries(b, [`${q.metric}_bucket`], match, matchPrefix).rows
    const countSeries = this.findSeries(b, [`${q.metric}_count`], match, matchPrefix).rows
    const all = [...bucketSeries, ...countSeries]
    const countIds = new Set(countSeries.map((s) => s.id))

    const leOf = new Map<number, number>()
    /** `le="+Inf"` series: the total when no `_count` was written. */
    const infIds = new Set<number>()
    const labelsOf = new Map<number, Record<string, string>>()
    for (const s of all) {
      const labels = s.labels
      labelsOf.set(s.id, labels)
      if (s.metric !== `${q.metric}_bucket`) continue
      // Prometheus writes `+Inf`, which Number() does not parse.
      const le = labels.le === '+Inf' ? Infinity : Number(labels.le)
      if (Number.isFinite(le) && le >= 0) leOf.set(s.id, le)
      else if (le === Infinity) infIds.add(s.id)
    }

    const sets = groupings.map((keys) => {
      const groupBy = keys.filter((key) => key !== 'le')
      /** Group key per series; with no groupBy every series is in group ''. */
      const groups = new Map<string, Record<string, string>>()
      if (groupBy.length === 0) groups.set('', {})
      const groupOf = new Map<number, string>()
      for (const s of all) {
        const labels = labelsOf.get(s.id) ?? {}
        const picked: Record<string, string> = {}
        for (const key of groupBy) if (key in labels) picked[key] = labels[key] as string
        const key = groupBy.length ? canonical(picked) : ''
        if (!groups.has(key)) groups.set(key, picked)
        groupOf.set(s.id, key)
      }
      return { groups, groupOf, perSlot: new Map<string, HistogramSlot>() }
    })

    if (all.length && slots.length) {
      this.eachRow(b, ranges, all, (row) => {
        const t = Math.floor(row.ts / step) * step
        const isCount = countIds.has(row.series_id)
        const isInf = infIds.has(row.series_id)
        const le = leOf.get(row.series_id)
        if (!isCount && !isInf && le === undefined) return
        for (const set of sets) {
          const key = `${set.groupOf.get(row.series_id) ?? ''}\u0000${t}`
          let slot = set.perSlot.get(key)
          if (!slot) {
            slot = {
              cover: new Map(),
              sums: new Map(),
              counted: new Map(),
              total: null,
              inf: null,
            }
            set.perSlot.set(key, slot)
          }
          if (isCount) {
            slot.total = (slot.total ?? 0) + row.sum
            // Every sample of a row with min > 0 counted requests; otherwise at
            // least one did when max > 0. Empty histograms carry no bounds.
            const counted = row.min > 0 ? row.count : row.max > 0 ? 1 : 0
            slot.counted.set(row.ts, (slot.counted.get(row.ts) ?? 0) + counted)
            continue
          }
          if (isInf) {
            slot.inf = (slot.inf ?? 0) + row.sum
            continue
          }
          slot.sums.set(le as number, (slot.sums.get(le as number) ?? 0) + row.sum)
          let cover = slot.cover.get(le as number)
          if (!cover) slot.cover.set(le as number, (cover = new Map()))
          cover.set(row.ts, (cover.get(row.ts) ?? 0) + row.count)
        }
      })
    }

    return sets.map(({ groups, perSlot }) => {
      const cumulative = new Map<string, { bounds: Map<number, number>; total: number }>()
      for (const [key, slot] of perSlot) {
        const c = commonBounds(slot)
        if (c) cumulative.set(key, c)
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
    })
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
    const { where, params } = matchClause(match)
    return this.deleteMatchingSeries(this.bucket(bucket), where, params)
  }

  /** Delete series whose `label` value starts with `prefix` (plus any exact
   * `match` labels). Worker-derived series carry no team label — only the
   * deterministic `<team>:<name>` worker id — so lifecycle purges harvest a
   * deleted team's or worker's series by that prefix instead of an exact id
   * they no longer know once the catalog rows are gone. */
  deleteSeriesByLabelPrefix(
    bucket: BucketName,
    label: string,
    prefix: string,
    match: Record<string, string> = {}
  ): number {
    if (!prefix) throw new Error('deleteSeriesByLabelPrefix requires a non-empty prefix')
    const path = labelPath(label)
    const { where, params } = matchClause(match)
    const clauses = [`substr(json_extract(labels, ?), 1, ?) = ?`]
    const allParams: Array<string | number> = [path, [...prefix].length, prefix]
    if (Object.keys(match).length > 0) {
      clauses.push(where)
      allParams.push(...params)
    }
    return this.deleteMatchingSeries(this.bucket(bucket), clauses.join(' and '), allParams)
  }

  private deleteMatchingSeries(b: Bucket, where: string, params: Array<string | number>): number {
    const ids = `select id from series where ${where}`
    b.db.exec('begin immediate')
    try {
      const deletedRows = this.stmt(b, `select id, metric from series where ${where}`).all(
        ...params
      ) as Array<{ id: number; metric: string }>
      for (const table of ['samples_raw', 'samples_5m', 'samples_1h']) {
        this.stmt(b, `delete from ${table} where series_id in (${ids})`).run(...params)
      }
      const { changes } = this.stmt(b, `delete from series where ${where}`).run(...params)
      b.db.exec('commit')
      b.seriesCount -= Number(changes)
      this.removeCachedSeries(b, deletedRows)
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
      seriesDeleted: (rows) => {
        b.seriesCount -= rows.length
        this.removeCachedSeries(b, rows)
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

  private removeCachedSeries(b: Bucket, rows: Array<{ id: number; metric: string }>): void {
    if (rows.length === 0 || !b.seriesByMetric) return
    const ids = new Set(rows.map((row) => row.id))
    for (const metric of new Set(rows.map((row) => row.metric))) {
      const list = b.seriesByMetric.get(metric)
      if (!list) continue
      const kept = list.filter((row) => !ids.has(row.id))
      if (kept.length === 0) b.seriesByMetric.delete(metric)
      else b.seriesByMetric.set(metric, kept)
    }
  }

  private stmt(b: Bucket, sql: string): StatementSync {
    let stmt = b.dynamic.get(sql)
    if (!stmt) {
      stmt = b.db.prepare(sql)
      b.dynamic.set(sql, stmt)
    }
    return stmt
  }

  /**
   * The tier the span needs (`tierFor`), the step (raised to that tier's
   * resolution), its slots and the table ranges to read. With `coarser`, a
   * coarser tier is read where every one of its windows falls inside a single
   * slot (the step is a multiple of its resolution, or the range is one slot):
   * the result is the same, from far fewer rows.
   */
  private plan(b: Bucket, from: number, to: number, requested?: number, coarser = false) {
    const base = TIERS.indexOf(tierFor(from, to, this.now(), b.opts.retention))
    const resolution = RESOLUTION[TIERS[base] as Tier]
    let step = Math.max(requested ?? resolution, resolution)
    // A tiny step over a wide range would allocate millions of slots: widen
    // it (in whole multiples of the tier's resolution) to at most MAX_SLOTS.
    if ((to - from) / step > MAX_SLOTS) {
      step = Math.ceil((to - from) / MAX_SLOTS / resolution) * resolution
    }
    const slots: number[] = []
    for (let t = Math.floor(from / step) * step; t < to; t += step) slots.push(t)
    let read = base
    if (coarser) {
      const oneSlot = Math.floor(from / step) === Math.floor((to - 1) / step)
      for (let i = TIERS.length - 1; i > base; i--) {
        if (oneSlot || step % RESOLUTION[TIERS[i] as Tier] === 0) {
          read = i
          break
        }
      }
    }
    const ranges =
      read === base
        ? this.tierRanges(b, TIERS[base] as Tier, from, to)
        : this.coarserRanges(b, base, read, from, to, this.freshWatermarks(b))
    return { step, slots, ranges }
  }

  /** Each tier's rollup watermark, pulled back to the window of any late write
   * not yet re-rolled, so a coarser read never misses it. */
  private freshWatermarks(b: Bucket): Record<'5m' | '1h', number> {
    const meta = (key: string) => {
      const row = b.stmts.getMeta.get(key) as { value: string } | undefined
      const value = row ? Number(row.value) : NaN
      return Number.isFinite(value) ? value : null
    }
    const dirty5m = meta('dirty_5m_min')
    const dirty1h = meta('dirty_1h_min')
    let w5m = this.watermark(b, 'rolled_5m')
    let w1h = this.watermark(b, 'rolled_1h')
    if (dirty5m !== null) {
      w5m = Math.min(w5m, Math.floor(dirty5m / FIVE_MIN) * FIVE_MIN)
      w1h = Math.min(w1h, Math.floor(dirty5m / H) * H)
    }
    if (dirty1h !== null) w1h = Math.min(w1h, Math.floor(dirty1h / H) * H)
    return { '5m': w5m, '1h': w1h }
  }

  /** Ranges for `[from, to)` reading tier `TIERS[read]` for its whole windows
   * that are rolled, and the next finer tier (down to `base`) for the rest. */
  private coarserRanges(
    b: Bucket,
    base: number,
    read: number,
    from: number,
    to: number,
    fresh: Record<'5m' | '1h', number>
  ): Range[] {
    if (from >= to) return []
    if (read <= base) return this.tierRanges(b, TIERS[base] as Tier, from, to)
    const tier = TIERS[read] as '5m' | '1h'
    const size = RESOLUTION[tier]
    const lo = Math.ceil(from / size) * size
    const hi = Math.min(Math.floor(to / size) * size, fresh[tier])
    if (lo >= hi) return this.coarserRanges(b, base, read - 1, from, to, fresh)
    return [
      ...this.coarserRanges(b, base, read - 1, from, lo, fresh),
      { table: `samples_${tier}`, lo, hi },
      ...this.coarserRanges(b, base, read - 1, hi, to, fresh),
    ]
  }

  private findSeries(
    b: Bucket,
    metrics: string[],
    match: Record<string, string>,
    matchPrefix: Record<string, string> = {},
    seriesLimit?: number,
    checkStop: () => void = () => {}
  ): SeriesSelection {
    if (seriesLimit !== undefined && (!Number.isSafeInteger(seriesLimit) || seriesLimit <= 0)) {
      throw new Error('seriesLimit must be a positive integer')
    }
    const keys = Object.keys(match)
    const prefixKeys = Object.keys(matchPrefix)
    for (const key of [...keys, ...prefixKeys]) labelPath(key) // validates the key
    if (!b.seriesByMetric) {
      const byMetric = new Map<string, SeriesRow[]>()
      const rows = this.stmt(b, 'select id, metric, kind, labels from series').all() as Array<
        Omit<SeriesRow, 'labels'> & { labels: string }
      >
      for (const r of rows) {
        const list = byMetric.get(r.metric) ?? []
        list.push({ ...r, labels: JSON.parse(r.labels) as Record<string, string> })
        byMetric.set(r.metric, list)
      }
      b.seriesByMetric = byMetric
    }
    const rows: SeriesRow[] = []
    let truncated = false
    // Discovering one match beyond the limit is enough: the caller gets a
    // precise truncation signal without the query materialising the rest.
    let scanned = 0
    outer: for (const metric of new Set(metrics)) {
      for (const s of b.seriesByMetric.get(metric) ?? []) {
        if (scanned++ % 1000 === 0) checkStop()
        if (!keys.every((k) => s.labels[k] === match[k])) continue
        if (!prefixKeys.every((k) => (s.labels[k] ?? '').startsWith(matchPrefix[k] as string)))
          continue
        if (seriesLimit !== undefined && rows.length >= seriesLimit) {
          truncated = true
          break outer
        }
        rows.push(s)
      }
    }
    return { rows, truncated }
  }

  private watermark(b: Bucket, key: string): number {
    const row = b.stmts.getMeta.get(key) as { value: string } | undefined
    const value = row ? Number(row.value) : 0
    return Number.isFinite(value) ? value : 0
  }

  /** Ranges of the chosen tier, with the part at or past that tier's rollup
   * watermark read from the next finer tier (recursively down to raw). */
  private tierRanges(b: Bucket, tier: Tier, from: number, to: number): Range[] {
    const ranges: Range[] = []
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
    return ranges
  }

  /** Each series' newest row in `ranges` (an index seek per series and range,
   * newest range first), passed to `fn`. */
  private eachNewestRow(
    b: Bucket,
    ranges: Range[],
    series: SeriesRow[],
    fn: (row: Row) => void,
    checkStop: () => void = () => {}
  ): void {
    const pending = new Set(series.map((s) => s.id))
    for (const { table, lo, hi } of [...ranges].reverse()) {
      if (lo >= hi || pending.size === 0) continue
      const cols =
        table === 'samples_raw'
          ? 'value as avg, value as min, value as max, value as last, value as sum, 1 as count'
          : 'avg, min, max, last, sum, count'
      const stmt = this.stmt(
        b,
        `select series_id, ts, ${cols} from ${table}
          where series_id = ? and ts >= ? and ts < ? order by ts desc limit 1`
      )
      for (const id of [...pending]) {
        checkStop()
        const row = stmt.get(id, lo, hi) as Row | undefined
        if (!row) continue
        pending.delete(id)
        fn(row)
      }
    }
  }

  /** Stream every row of `series` in `ranges` to `fn`, without collecting them. */
  private eachRow(
    b: Bucket,
    ranges: Range[],
    series: SeriesRow[],
    fn: (row: Row) => void,
    checkStop: () => void = () => {}
  ): void {
    const ids = series.map((s) => s.id)
    let rows = 0
    for (const { table, lo, hi } of ranges) {
      if (lo >= hi) continue
      const cols =
        table === 'samples_raw'
          ? 'value as avg, value as min, value as max, value as last, value as sum, 1 as count'
          : 'avg, min, max, last, sum, count'
      // Chunk ids to stay well below SQLite's bound-parameter limit.
      for (let i = 0; i < ids.length; i += 500) {
        checkStop()
        const chunk = ids.slice(i, i + 500)
        const sql = `select series_id, ts, ${cols} from ${table}
          where series_id in (${chunk.map(() => '?').join(', ')}) and ts >= ? and ts < ?`
        for (const row of this.stmt(b, sql).iterate(...chunk, lo, hi)) {
          // One cheap clock check per thousand rows keeps a dense chunk from
          // running far past a caller's round budget.
          if (rows++ % 1000 === 0) checkStop()
          fn(row as unknown as Row)
        }
      }
    }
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

/** One series' rows folded into slots as they stream in. Raw rows carry
 * count 1, so the rolled-tier formulas reduce to plain aggregation over raw
 * values. */
class SlotAccumulator {
  private readonly acc = new Map<
    number,
    { wsum: number; n: number; min: number; max: number; sum: number; last: number; lastTs: number }
  >()

  constructor(private readonly step: number) {}

  add(r: Row): void {
    const t = Math.floor(r.ts / this.step) * this.step
    const a = this.acc.get(t)
    if (!a) {
      this.acc.set(t, {
        wsum: r.avg * r.count,
        n: r.count,
        min: r.min,
        max: r.max,
        sum: r.sum,
        last: r.last,
        lastTs: r.ts,
      })
      return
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

  cells(agg: Agg): Map<number, Cell> {
    const out = new Map<number, Cell>()
    for (const [t, a] of this.acc) {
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
}

/** Per group and slot of a histogram read: le -> (row ts -> samples covered),
 * le -> sum, row ts -> samples with a nonzero _count (a lower bound on rolled
 * rows), the _count total and the le="+Inf" total. */
interface HistogramSlot {
  cover: Map<number, Map<number, number>>
  sums: Map<number, number>
  counted: Map<number, number>
  total: number | null
  inf: number | null
}

/** A bound is common when, at every sampled instant (raw) or window (rolled)
 * in the slot, it covers as many samples as the fullest bound and as every
 * sample that counted requests. The total is `_count`, else the +Inf bucket;
 * with neither it is unknown (a finite bound would understate the tail), so
 * the slot has no quantiles. */
function commonBounds(slot: HistogramSlot): { bounds: Map<number, number>; total: number } | null {
  const total = slot.total ?? slot.inf
  if (total === null) return null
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
  return { bounds, total }
}

/** Merge two series' values for the same slot: min/max keep their extreme,
 * every other aggregation adds. */
function mergeCells(a: Cell, b: Cell, agg: Agg): Cell {
  const v = agg === 'min' ? Math.min(a.v, b.v) : agg === 'max' ? Math.max(a.v, b.v) : a.v + b.v
  return { v, lastTs: Math.max(a.lastTs, b.lastTs) }
}
