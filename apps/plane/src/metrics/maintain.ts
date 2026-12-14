import type { DatabaseSync } from 'node:sqlite'
import type { BucketHandle, MetricsStore } from './store.js'
import type { BucketName } from './types.js'

const MIN = 60_000
const H = 60 * MIN
const D = 24 * H
const FIVE_MIN = 5 * MIN
const DEFAULT_BATCH = 5000
/** Series cleanup probes each candidate row in the three sample tables; keep
 * one transaction small even when the caller's row-delete batch is larger. */
const SERIES_CLEANUP_BATCH = 500
/** Free pages reclaimed in one maintenance step (1 MiB at the default page
 * size). Large cleanups make progress over successive rounds instead of one
 * unbounded synchronous vacuum. */
export const METRICS_VACUUM_PAGES_PER_ROUND = 256

export interface BucketMaintainReport {
  bucket: BucketName
  rolled5m: number
  rolled1h: number
  deleted: number
  seriesDeleted: number
  bytes: number
  trimmedForSize: boolean
}

/** One rollup tier: windows of `size` built from `source` into `target`,
 * committed `chunk` at a time so a crash resumes from the watermark. */
interface Tier {
  source: string
  target: string
  size: number
  chunk: number
  watermark: string
  dirty: string
  select: string
  /** The next tier up: a rewrite below its watermark marks it dirty in the
   * same transaction, so a coarser read never serves the stale window. */
  next?: { watermark: string; dirty: string }
}

/** A rolled row's `last` is the source row with the greatest ts in its window. */
const TIER_5M: Tier = {
  source: 'samples_raw',
  target: 'samples_5m',
  size: FIVE_MIN,
  chunk: H,
  watermark: 'rolled_5m',
  dirty: 'dirty_5m_min',
  next: { watermark: 'rolled_1h', dirty: 'dirty_1h_min' },
  select: `select g.series_id, g.w, g.avg, g.min, g.max, s.value, g.sum, g.count
    from (select series_id, ts - ts % ${FIVE_MIN} as w, avg(value) as avg, min(value) as min,
            max(value) as max, sum(value) as sum, count(*) as count, max(ts) as last_ts
          from samples_raw where ts >= ? and ts < ? group by series_id, w) g
    join samples_raw s on s.series_id = g.series_id and s.ts = g.last_ts`,
}

const TIER_1H: Tier = {
  source: 'samples_5m',
  target: 'samples_1h',
  size: H,
  chunk: D,
  watermark: 'rolled_1h',
  dirty: 'dirty_1h_min',
  select: `select g.series_id, g.w, g.wsum / g.count, g.min, g.max, s.last, g.sum, g.count
    from (select series_id, ts - ts % ${H} as w, sum(avg * count) as wsum, min(min) as min,
            max(max) as max, sum(sum) as sum, sum(count) as count, max(ts) as last_ts
          from samples_5m where ts >= ? and ts < ? group by series_id, w) g
    join samples_5m s on s.series_id = g.series_id and s.ts = g.last_ts`,
}

/** Let queued I/O and timers run: a round must never hold the event loop.
 * An aborted round stops here, between two committed steps. */
async function yieldToLoop(signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
  signal?.throwIfAborted()
}

const alignDown = (ts: number, size: number) => Math.floor(ts / size) * size
const alignUp = (ts: number, size: number) => Math.ceil(ts / size) * size

function getMeta(db: DatabaseSync, key: string): number | null {
  const row = db.prepare('select value from meta where key = ?').get(key) as
    { value: string } | undefined
  if (!row) return null
  const value = Number(row.value)
  return Number.isFinite(value) ? value : null
}

function setMeta(db: DatabaseSync, key: string, value: number | null): void {
  if (value === null) db.prepare('delete from meta where key = ?').run(key)
  else db.prepare('insert or replace into meta (key, value) values (?, ?)').run(key, String(value))
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('begin immediate')
  try {
    const out = fn()
    db.exec('commit')
    return out
  } catch (err) {
    db.exec('rollback')
    throw err
  }
}

/**
 * Roll every closed window in `[start, end)` of `tier`, where start is the
 * watermark (a missing one counts as 0) pulled back to a late-data marker.
 * Empty stretches are skipped by jumping to the next source row, so a fresh
 * store starts at its earliest sample and a long gap costs nothing.
 *
 * A late-data recompute never reaches below `floor`: the source rows there
 * may already be deleted, and rolling them again would drop data.
 *
 * The round yields between chunks, so a write can lower the late-data marker
 * in between; each chunk re-reads the marker inside its transaction and keeps
 * any such value, so that window is recomputed by a later round.
 *
 * Returns the rows written and the lowest window rewritten (or null).
 */
async function rollTier(
  db: DatabaseSync,
  tier: Tier,
  end: number,
  floor: number,
  signal?: AbortSignal
): Promise<{ rows: number; lowest: number | null }> {
  const watermark = getMeta(db, tier.watermark) ?? 0
  const dirty = getMeta(db, tier.dirty)
  let cursor = watermark
  if (dirty !== null) cursor = Math.min(watermark, Math.max(alignDown(dirty, tier.size), floor))
  if (dirty === null && cursor >= end) return { rows: 0, lowest: null }

  const nextSource = db.prepare(`select min(ts) as ts from ${tier.source} where ts >= ? and ts < ?`)
  const insert = db.prepare(
    `insert or replace into ${tier.target} (series_id, ts, avg, min, max, last, sum, count)
     ${tier.select}`
  )
  let rows = 0
  let lowest: number | null = null
  /** The marker as this loop last left it, and the lowest one written by others. */
  let marker = dirty
  let concurrent: number | null = null
  do {
    const next = (nextSource.get(cursor, end) as { ts: number | null }).ts
    // Nothing left to roll: settle the watermark at `end` (never move it back).
    const from = next === null ? end : Math.max(cursor, alignDown(next, tier.size))
    const to = next === null ? end : Math.min(from + tier.chunk, end)
    transaction(db, () => {
      if (from < to) {
        rows += Number(insert.run(from, to).changes)
        lowest ??= from
        if (tier.next) {
          const above = getMeta(db, tier.next.watermark)
          if (above !== null && from < above) {
            const dirtyAbove = getMeta(db, tier.next.dirty)
            setMeta(db, tier.next.dirty, Math.min(dirtyAbove ?? from, from))
          }
        }
      }
      const current = getMeta(db, tier.dirty)
      if (current !== null && current !== marker) {
        concurrent = Math.min(concurrent ?? current, current)
      }
      // While recomputing below the watermark, the marker tracks progress.
      const progress = to < watermark ? to : null
      marker =
        progress === null
          ? concurrent
          : concurrent === null
            ? progress
            : Math.min(progress, concurrent)
      setMeta(db, tier.dirty, marker)
      setMeta(db, tier.watermark, Math.max(watermark, to))
    })
    cursor = to
    if (cursor < end) await yieldToLoop(signal)
  } while (cursor < end)
  return { rows, lowest }
}

/** Delete matching rows `batch` at a time, oldest first, each batch its own transaction. */
async function deleteBatched(
  db: DatabaseSync,
  table: string,
  where: string,
  params: number[],
  batch: number,
  signal?: AbortSignal
): Promise<number> {
  const stmt = db.prepare(
    `delete from ${table} where (series_id, ts) in
       (select series_id, ts from ${table} where ${where} order by ts limit ?)`
  )
  let total = 0
  for (;;) {
    const n = transaction(db, () => Number(stmt.run(...params, batch).changes))
    total += n
    if (n < batch) return total
    await yieldToLoop(signal)
  }
}

function dbBytes(db: DatabaseSync): number {
  const { page_count } = db.prepare('pragma page_count').get() as { page_count: number }
  const { page_size } = db.prepare('pragma page_size').get() as { page_size: number }
  return page_count * page_size
}

function reclaim(db: DatabaseSync): void {
  db.exec(`pragma incremental_vacuum(${METRICS_VACUUM_PAGES_PER_ROUND})`)
  db.prepare('pragma wal_checkpoint(TRUNCATE)').get()
}

interface OrphanSeriesBatch {
  scanned: number
  deleted: Array<{ id: number; metric: string }>
  cursor: number
}

/**
 * Delete sample-less series in keyset-ordered batches. The batch itself is
 * selected by primary key before the three anti-existence probes run, so one
 * round never scans or locks the whole series table in a single synchronous
 * statement. Rows created concurrently already have their first sample in the
 * same write transaction and therefore cannot be missed orphans.
 */
function deleteOrphanSeriesBatch(
  db: DatabaseSync,
  cursor: number,
  batch: number
): OrphanSeriesBatch {
  return transaction(db, () => {
    const rows = db
      .prepare(
        `with batch as (
           select id, metric from series where id > ? order by id limit ?
         )
         select id, metric,
                (exists(select 1 from samples_raw where series_id = batch.id)
                 or exists(select 1 from samples_5m where series_id = batch.id)
                 or exists(select 1 from samples_1h where series_id = batch.id)) as has_samples
           from batch order by id`
      )
      .all(cursor, batch) as Array<{ id: number; metric: string; has_samples: number }>
    if (rows.length === 0) return { scanned: 0, deleted: [], cursor }
    const deleted = rows.filter((row) => !row.has_samples).map(({ id, metric }) => ({ id, metric }))
    if (deleted.length > 0) {
      db.prepare(`delete from series where id in (${deleted.map(() => '?').join(', ')})`).run(
        ...deleted.map((row) => row.id)
      )
    }
    return { scanned: rows.length, deleted, cursor: rows[rows.length - 1]!.id }
  })
}

async function deleteOrphanSeries(
  db: DatabaseSync,
  h: BucketHandle,
  batch: number,
  signal?: AbortSignal
): Promise<number> {
  const batchSize = Math.max(1, Math.min(batch, SERIES_CLEANUP_BATCH))
  let total = 0
  let cursor = 0
  for (;;) {
    const out = deleteOrphanSeriesBatch(db, cursor, batchSize)
    cursor = out.cursor
    if (out.deleted.length > 0) h.seriesDeleted(out.deleted)
    total += out.deleted.length
    if (out.scanned < batchSize) return total
    await yieldToLoop(signal)
  }
}

/** Newest sample timestamp a maxBytes trim deleted, per source table. */
const TRIMMED = { samples_raw: 'trimmed_raw_max', samples_5m: 'trimmed_5m_max' } as const

/** The first window of `size` lying wholly after the trimmed rows. */
function trimFloor(db: DatabaseSync, key: string, size: number): number {
  const reach = getMeta(db, key)
  return reach === null ? Number.NEGATIVE_INFINITY : alignDown(reach, size) + size
}

async function maintainBucket(
  name: BucketName,
  h: BucketHandle,
  batch: number,
  seriesCleanup: boolean,
  signal?: AbortSignal
): Promise<BucketMaintainReport> {
  const { db, opts } = h
  const now = h.now()
  const rawCutoff = now - opts.retention.rawHours * H
  const fiveCutoff = now - opts.retention.fiveMinDays * D
  const hourCutoff = now - opts.retention.hourDays * D

  // 1. Rollups. 1h only rolls hours whose 5m windows are all rolled.
  // A 5m rewrite below the 1h watermark marks 1h dirty inside its own chunk.
  // A recompute never reaches a window whose source rows were trimmed for
  // size: rebuilding it from what is left would overwrite the full rollup.
  const five = await rollTier(
    db,
    TIER_5M,
    alignDown(now, FIVE_MIN),
    Math.max(alignUp(rawCutoff, FIVE_MIN), trimFloor(db, TRIMMED.samples_raw, FIVE_MIN)),
    signal
  )
  const rolled5m = getMeta(db, TIER_5M.watermark) ?? 0
  await yieldToLoop(signal)
  const hour = await rollTier(
    db,
    TIER_1H,
    alignDown(rolled5m, H),
    Math.max(alignUp(fiveCutoff, H), trimFloor(db, TRIMMED.samples_5m, H)),
    signal
  )
  await yieldToLoop(signal)

  // 2. Retention: a tier only loses rows the next tier up has already absorbed.
  const w5m = getMeta(db, TIER_5M.watermark) ?? 0
  const w1h = getMeta(db, TIER_1H.watermark) ?? 0
  let deleted = await deleteBatched(
    db,
    'samples_raw',
    'ts < ?',
    [Math.min(rawCutoff, w5m)],
    batch,
    signal
  )
  deleted += await deleteBatched(
    db,
    'samples_5m',
    'ts < ?',
    [Math.min(fiveCutoff, w1h)],
    batch,
    signal
  )
  deleted += await deleteBatched(db, 'samples_1h', 'ts < ?', [hourCutoff], batch, signal)

  // 3. Series without samples in any tier, and dedupe keys past raw retention.
  let seriesDeleted = 0
  if (seriesCleanup) {
    seriesDeleted = await deleteOrphanSeries(db, h, batch, signal)
    const stmt = db.prepare(
      'delete from ingested where key in (select key from ingested where ts < ? limit ?)'
    )
    for (;;) {
      const n = transaction(db, () => Number(stmt.run(rawCutoff, batch).changes))
      if (n < batch) break
      await yieldToLoop(signal)
    }
  }

  // 4. Reclaim free pages and fold the WAL back into the db file.
  reclaim(db)
  let bytes = dbBytes(db)

  // 5. Disk backstop: oldest raw first, ignoring watermarks, then oldest 5m.
  let trimmedForSize = false
  if (opts.maxBytes !== undefined && bytes > opts.maxBytes) {
    const before = bytes
    for (const table of ['samples_raw', 'samples_5m'] as const) {
      const stmt = db.prepare(
        `delete from ${table} where (series_id, ts) in
           (select series_id, ts from ${table} order by ts limit ?)`
      )
      const newest = db.prepare(
        `select max(ts) as ts from (select ts from ${table} order by ts limit ?)`
      )
      while (bytes > opts.maxBytes) {
        const n = transaction(db, () => {
          // Remember how far the trim reached, in the same transaction.
          const reach = (newest.get(batch) as { ts: number | null }).ts
          if (reach !== null) {
            setMeta(db, TRIMMED[table], Math.max(getMeta(db, TRIMMED[table]) ?? reach, reach))
          }
          return Number(stmt.run(batch).changes)
        })
        if (n === 0) break
        deleted += n
        trimmedForSize = true
        reclaim(db)
        bytes = dbBytes(db)
        await yieldToLoop(signal)
      }
    }
    h.log('metrics db over maxBytes: trimmed oldest samples', {
      bucket: name,
      maxBytes: opts.maxBytes,
      before,
      after: bytes,
    })
  }

  return {
    bucket: name,
    rolled5m: five.rows,
    rolled1h: hour.rows,
    deleted,
    seriesDeleted,
    bytes,
    trimmedForSize,
  }
}

/** One maintenance round over every registered bucket: rollup, retention,
 * optional series cleanup, space reclaim and the maxBytes backstop.
 *
 * A bucket that throws is logged and skipped (it has no report), so one bad
 * db cannot starve the others.
 *
 * node:sqlite is synchronous, so the round yields to the event loop between
 * rollup chunks, delete batches and buckets; each step is its own transaction.
 * When `signal` aborts, the round stops at the next yield and rejects with its
 * reason; every committed step stays, and the next round resumes from the
 * watermarks. */
export async function maintainStore(
  store: MetricsStore,
  opts: { batch?: number; seriesCleanup?: boolean; signal?: AbortSignal } = {}
): Promise<BucketMaintainReport[]> {
  const { signal } = opts
  const batch = opts.batch ?? DEFAULT_BATCH
  const reports: BucketMaintainReport[] = []
  for (const [i, name] of store.bucketNames().entries()) {
    if (i > 0) await yieldToLoop(signal)
    const h = store.bucketHandle(name)
    try {
      reports.push(await maintainBucket(name, h, batch, opts.seriesCleanup ?? false, signal))
    } catch (err) {
      if (signal?.aborted) throw err
      h.log('metrics maintain failed for bucket', {
        bucket: name,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return reports
}
