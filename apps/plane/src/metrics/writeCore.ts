import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { BucketOptions, MatchedSeries, Point, WriteResult } from './types.js'

const H = 60 * 60_000
const OVERFLOW = '_overflow'

export function canonicalLabels(labels: Record<string, string>): string {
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

export interface MetricsWriteStatements {
  dedupe: StatementSync
  findSeries: StatementSync
  touchSeries: StatementSync
  insertSeries: StatementSync
  addCounter: StatementSync
  setGauge: StatementSync
  getMeta: StatementSync
  markDirty: StatementSync
  countSeries: StatementSync
}

export function prepareMetricsWriteStatements(db: DatabaseSync): MetricsWriteStatements {
  return {
    dedupe: db.prepare('insert into ingested (key, ts) values (?, ?) on conflict do nothing'),
    findSeries: db.prepare('select id from series where metric = ? and labels = ?'),
    touchSeries: db.prepare('update series set last_seen_ms = max(last_seen_ms, ?) where id = ?'),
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
    countSeries: db.prepare('select count(*) as n from series'),
  }
}

export interface MetricsWriteContext {
  db: DatabaseSync
  opts: BucketOptions
  now: () => number
  stmts: MetricsWriteStatements
}

export interface MetricsWriteCoreResult extends WriteResult {
  createdSeries: MatchedSeries[]
}

function watermark(stmts: MetricsWriteStatements, key: string): number {
  const row = stmts.getMeta.get(key) as { value: string } | undefined
  const value = row ? Number(row.value) : 0
  return Number.isFinite(value) ? value : 0
}

/**
 * Transactional write half of the metrics store. Both the inline store method
 * and the ingest worker run this exact implementation against their own
 * connection. The max-series decision reads the count inside the immediate
 * transaction when a new series first appears, so separate reader/writer
 * connections cannot race the cardinality cap.
 */
export function writeMetricsPoints(
  context: MetricsWriteContext,
  points: Point[],
  opts: { dedupeKey?: string } = {}
): MetricsWriteCoreResult {
  const { db, stmts } = context
  let written = 0
  let overflowed = 0
  let created = 0
  let storedSeries: number | null = null
  const createdSeries: MatchedSeries[] = []
  // Samples older than raw retention can never be re-rolled (their window's
  // raw may be gone), so they do not count as late data.
  const rollable = context.now() - context.opts.retention.rawHours * H
  let minTs = Number.POSITIVE_INFINITY
  db.exec('begin immediate')
  try {
    if (opts.dedupeKey !== undefined) {
      const { changes } = stmts.dedupe.run(opts.dedupeKey, context.now())
      if (Number(changes) === 0) {
        db.exec('rollback')
        return { written: 0, deduped: true, overflowed: 0, createdSeries: [] }
      }
    }
    for (const point of points) {
      let pointLabels = point.labels
      let labels = canonicalLabels(pointLabels)
      let found = stmts.findSeries.get(point.metric, labels) as { id: number } | undefined
      if (!found) {
        if (storedSeries === null) {
          storedSeries = Number((stmts.countSeries.get() as { n: number }).n)
        }
        if (storedSeries + created >= context.opts.maxSeries) {
          pointLabels = foldedOverflowLabels(point.labels, context.opts)
          labels = canonicalLabels(pointLabels)
          found = stmts.findSeries.get(point.metric, labels) as { id: number } | undefined
          overflowed++
        }
      }
      let id: number
      if (found) {
        id = found.id
        stmts.touchSeries.run(point.ts, id)
      } else {
        id = (stmts.insertSeries.get(point.metric, point.kind, labels, point.ts) as { id: number })
          .id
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
    if (minTs < watermark(stmts, 'rolled_5m')) {
      stmts.markDirty.run('dirty_5m_min', String(minTs))
    }
    db.exec('commit')
  } catch (err) {
    db.exec('rollback')
    throw err
  }
  return { written, deduped: false, overflowed, createdSeries }
}
