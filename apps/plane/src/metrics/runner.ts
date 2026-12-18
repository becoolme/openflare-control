import type { Pool } from 'pg'
import { maintainStore, type BucketMaintainReport } from './maintain.js'
import type { MetricsStore } from './store.js'
import { runWithJobContext } from '../observability.js'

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
  reportError?: (error: unknown) => void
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
 * Run `maintainStore` shortly after boot and then every `intervalMs`.
 *
 * The first round is deferred to a timer so it never runs during startup, and
 * a round yields to the event loop between its steps. Only one round runs at a
 * time: a tick that finds one in flight is skipped. A round that throws is
 * logged and the next one runs as scheduled. `stop` aborts the round in flight
 * at its next yield (committed steps stay) and resolves once it has unwound,
 * so the store can be closed after it.
 */
export function startMetricsRunner(deps: MetricsRunnerDeps): {
  stop(): Promise<void>
  runOnce(): Promise<void>
} {
  let current: Promise<void> | null = null
  const abort = new AbortController()

  const round = async (): Promise<void> => {
    let reports: BucketMaintainReport[]
    try {
      const now = Date.now()
      const last = readStamp(deps.store)
      const seriesCleanup = last === null || now - last >= DAY_MS
      reports = await maintainStore(deps.store, { seriesCleanup, signal: abort.signal })
      // A bucket that failed maintenance has no report. Do not stamp cleanup
      // for that round: its orphan series would otherwise wait a full day for
      // a retry while still counting against the bucket's series cap.
      if (seriesCleanup && reports.length === deps.store.bucketNames().length) {
        writeStamp(deps.store, now)
      }
      deps.log('metrics maintain', {
        buckets: Object.fromEntries(
          reports.map((r) => [
            r.bucket,
            { rolled5m: r.rolled5m, rolled1h: r.rolled1h, deleted: r.deleted, bytes: r.bytes },
          ])
        ),
      })
    } catch (err) {
      if (abort.signal.aborted) {
        deps.log('metrics maintain aborted for shutdown')
        return
      }
      if (deps.reportError) deps.reportError(err)
      else {
        deps.log('metrics maintain failed', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return
    }
    try {
      await deps.onRound?.(reports)
    } catch (err) {
      if (deps.reportError) deps.reportError(err)
      else {
        deps.log('metric alerts failed', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  const runOnce = (): Promise<void> => {
    if (current) return current
    if (abort.signal.aborted) return Promise.resolve()
    current = runWithJobContext('metrics-maintenance', () => round()).finally(() => {
      current = null
    })
    return current
  }

  const first = setTimeout(() => void runOnce(), 0)
  first.unref()
  const timer = setInterval(() => void runOnce(), deps.intervalMs)
  timer.unref()
  return {
    stop: async () => {
      clearTimeout(first)
      clearInterval(timer)
      abort.abort()
      await current
    },
    runOnce,
  }
}
