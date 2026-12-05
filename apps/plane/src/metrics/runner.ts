import type { Pool } from 'pg'
import { maintainStore, type BucketMaintainReport } from './maintain.js'
import type { MetricsStore } from './store.js'

const DAY_MS = 24 * 60 * 60 * 1000
const SERIES_CLEANUP_KEY = 'last_series_cleanup'

export interface MetricsRunnerDeps {
  store: MetricsStore
  /** Not used by the runner itself; handed to `onRound` consumers' closures. */
  pool: Pool
  intervalMs: number
  /** Runs after every successful round (alert evaluation hooks in here). */
  onRound?: (reports: BucketMaintainReport[]) => Promise<void>
  log: (msg: string, extra?: object) => void
}

/** The daily series-cleanup stamp lives in the first bucket's `meta` table. */
function stampDb(store: MetricsStore) {
  const first = store.bucketNames()[0]
  return first ? store.bucketHandle(first).db : undefined
}

function readStamp(store: MetricsStore): number | null {
  const row = stampDb(store)
    ?.prepare('select value from meta where key = ?')
    .get(SERIES_CLEANUP_KEY) as { value: string } | undefined
  const value = row ? Number(row.value) : NaN
  return Number.isFinite(value) ? value : null
}

function writeStamp(store: MetricsStore, ms: number): void {
  stampDb(store)
    ?.prepare('insert or replace into meta (key, value) values (?, ?)')
    .run(SERIES_CLEANUP_KEY, String(ms))
}

/**
 * Run `maintainStore` now and then every `intervalMs`.
 *
 * `maintainStore` is synchronous (node:sqlite), so a round blocks the event
 * loop for its whole duration; keep each round to exactly one call. A round
 * that throws is logged and the next one runs as scheduled.
 */
export function startMetricsRunner(deps: MetricsRunnerDeps): {
  stop(): void
  runOnce(): Promise<void>
} {
  let running = false

  const runOnce = async (): Promise<void> => {
    if (running) return
    running = true
    try {
      const now = Date.now()
      const last = readStamp(deps.store)
      const seriesCleanup = last === null || now - last >= DAY_MS
      const reports = maintainStore(deps.store, { seriesCleanup })
      if (seriesCleanup) writeStamp(deps.store, now)
      deps.log('metrics maintain', {
        buckets: Object.fromEntries(
          reports.map((r) => [
            r.bucket,
            { rolled5m: r.rolled5m, rolled1h: r.rolled1h, deleted: r.deleted, bytes: r.bytes },
          ])
        ),
      })
      await deps.onRound?.(reports)
    } catch (err) {
      deps.log('metrics maintain failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      running = false
    }
  }

  void runOnce()
  const timer = setInterval(() => void runOnce(), deps.intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer), runOnce }
}
