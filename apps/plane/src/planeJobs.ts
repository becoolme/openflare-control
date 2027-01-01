/**
 * Periodic plane jobs (issue #679).
 *
 * `runPlaneJob` used to be a bare context/error wrapper around
 * `setInterval(() => void job())` ticks: a pass longer than its interval
 * overlapped itself in the same process, and every plane replica ran every
 * sweep independently, multiplying background database load per replica.
 *
 * This runner adds the two guards those loops need:
 *
 * 1. A per-job in-process single-flight. A tick that arrives while the
 *    previous pass for the same job is still running is skipped and counted
 *    (`plane_job_skipped_total`, reason `overlap`) instead of stacking a
 *    second concurrent pass that fights for pool connections and row locks.
 * 2. Cross-replica leadership per job. Before running, the pass tries to
 *    take a session-scoped PostgreSQL advisory lock
 *    (`pg_try_advisory_lock(hashtextextended('plane-job:<name>', 0))`) on a
 *    dedicated pooled client and holds it for the whole pass. Only the
 *    replica that wins the try-lock runs the sweep; the others skip the
 *    tick (`reason: 'leader'`) and try again on the next interval. There is
 *    no waiting: a loser never pins a pooled connection behind the winner.
 *
 * Every pass that runs records its duration (`plane_job_duration_ms`
 * gauge), a `plane_job_duration_to_interval_ratio` gauge when the caller
 * supplies the job interval, and a `plane_job_runs_total` counter by
 * outcome. A pass that exceeds its interval is logged at warn so an
 * operator can see the sweep is approaching its cadence (renewal, for
 * example, must finish well inside the publication TTL window).
 *
 * Errors keep the previous contract: a failing pass is reported and the
 * runner resolves `undefined` instead of throwing into a timer callback.
 * Callers that need the value (retention) treat `undefined` as "did not
 * run" and substitute their own empty result.
 *
 * The leader client is held for the pass, so the work itself must not need
 * the *last* pool connection. A pool configured with `max: 1` cannot take a
 * leader lock at all; the runner then falls back to the in-process guard
 * only (and says so once per pass-attempt in the log). Test doubles without
 * pool options are treated as lock-capable.
 */
import type { Pool, PoolClient } from 'pg'
import {
  logPlaneEvent,
  reportError as reportObservabilityError,
  runWithJobContext,
} from './observability.js'
import type { Point } from './metrics/types.js'

export type PlaneJobOutcome = 'success' | 'failed'

export interface PlaneJobMetricsSink {
  write(bucket: 'host', points: Point[]): unknown
}

export interface PlaneJobStats {
  started: number
  succeeded: number
  failed: number
  skippedOverlap: number
  skippedLeader: number
  skippedLockError: number
  lastDurationMs: number | null
}

export interface PlaneJobRunnerDeps {
  /** Pool used for the session leader lock. Omit to run without leadership. */
  pool?: Pool
  /** Metrics sink for duration/skip points; omit to emit nothing. */
  metrics?: PlaneJobMetricsSink
  /** Error reporter for failed passes and lock failures. */
  reportError?: (error: unknown) => void
  log?: (level: 'info' | 'warn', message: string, details: Record<string, unknown>) => void
  /** Clock seam for tests; defaults to Date.now. */
  now?: () => number
}

export interface RunPlaneJobOptions {
  /** The job's own interval; enables the duration-ratio gauge and the overrun warn. */
  intervalMs?: number
}

export interface PlaneJobRunner {
  run<T>(jobName: string, work: () => Promise<T>, opts?: RunPlaneJobOptions): Promise<T | undefined>
  isRunning(jobName: string): boolean
  /** Snapshot of one job's counters, or of every known job when omitted. */
  stats(jobName?: string): PlaneJobStats | Record<string, PlaneJobStats>
}

const emptyStats = (): PlaneJobStats => ({
  started: 0,
  succeeded: 0,
  failed: 0,
  skippedOverlap: 0,
  skippedLeader: 0,
  skippedLockError: 0,
  lastDurationMs: null,
})

/** Metric points for one pass or one skip. Pure so the shape is testable
 * without a store. `job` values are the fixed job names wired in main.ts,
 * so the label set stays bounded. */
export function planeJobPoints(input: {
  job: string
  outcome: PlaneJobOutcome | 'skipped_overlap' | 'skipped_leader' | 'skipped_lock_error'
  durationMs?: number
  intervalMs?: number
  ts: number
}): Point[] {
  const labels = { cell: 'plane', node: 'plane', job: input.job, outcome: input.outcome }
  if (input.outcome.startsWith('skipped')) {
    return [{ metric: 'plane_job_skipped_total', kind: 'counter', labels, ts: input.ts, value: 1 }]
  }
  const points: Point[] = [
    { metric: 'plane_job_runs_total', kind: 'counter', labels, ts: input.ts, value: 1 },
  ]
  if (typeof input.durationMs === 'number') {
    points.push({
      metric: 'plane_job_duration_ms',
      kind: 'gauge',
      labels,
      ts: input.ts,
      value: input.durationMs,
    })
    if (typeof input.intervalMs === 'number' && input.intervalMs > 0) {
      points.push({
        metric: 'plane_job_duration_to_interval_ratio',
        kind: 'gauge',
        labels,
        ts: input.ts,
        value: input.durationMs / input.intervalMs,
      })
    }
  }
  return points
}

export function planeJobLockKey(jobName: string): string {
  return `plane-job:${jobName}`
}

export function createPlaneJobRunner(deps: PlaneJobRunnerDeps = {}): PlaneJobRunner {
  const pool = deps.pool
  const metrics = deps.metrics
  const reportError = deps.reportError ?? ((error: unknown) => reportObservabilityError(error))
  const log =
    deps.log ??
    ((level, message, details) => {
      logPlaneEvent(level, message, { details })
    })
  const now = deps.now ?? Date.now
  const running = new Set<string>()
  const allStats = new Map<string, PlaneJobStats>()

  const statsFor = (jobName: string): PlaneJobStats => {
    let entry = allStats.get(jobName)
    if (!entry) {
      entry = emptyStats()
      allStats.set(jobName, entry)
    }
    return entry
  }

  const emit = (points: Point[]): void => {
    if (!metrics || points.length === 0) return
    try {
      metrics.write('host', points)
    } catch (error) {
      logPlaneEvent('warn', 'plane job metrics write failed', {
        details: { error: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  const poolCanLead = (): boolean => {
    if (!pool) return false
    const max = (pool as { options?: { max?: unknown } }).options?.max
    // A one-connection pool can never both hold the leader client and run
    // the pass. Anything else (including test doubles) may try.
    return max !== 1
  }

  type LockAttempt =
    | { kind: 'acquired'; client: PoolClient }
    | { kind: 'held-by-other'; client: PoolClient }
    | { kind: 'unavailable' }

  const tryAcquireLeader = async (jobName: string): Promise<LockAttempt> => {
    if (!pool || !poolCanLead()) return { kind: 'unavailable' }
    let client: PoolClient
    try {
      client = await pool.connect()
    } catch (error) {
      reportError(error)
      return { kind: 'unavailable' }
    }
    let locked: boolean
    try {
      const res = await client.query<{ locked: boolean }>(
        'select pg_try_advisory_lock(hashtextextended($1, 0)) as locked',
        [planeJobLockKey(jobName)]
      )
      locked = res.rows[0]?.locked === true
    } catch (error) {
      // The server may have granted the lock before the error surfaced.
      // Destroying the connection ends the session and with it any session
      // lock, so it can never return to the pool still holding leadership.
      client.release(true)
      reportError(error)
      return { kind: 'unavailable' }
    }
    return locked ? { kind: 'acquired', client } : { kind: 'held-by-other', client }
  }

  const releaseLeader = async (client: PoolClient, jobName: string): Promise<void> => {
    let destroy: boolean
    try {
      const res = await client.query<{ unlocked: boolean }>(
        'select pg_advisory_unlock(hashtextextended($1, 0)) as unlocked',
        [planeJobLockKey(jobName)]
      )
      destroy = res.rows[0]?.unlocked !== true
    } catch (error) {
      logPlaneEvent('warn', 'plane job leader unlock failed', {
        details: {
          job: jobName,
          error: error instanceof Error ? error.message : String(error),
        },
      })
      destroy = true
    }
    client.release(destroy ? true : undefined)
  }

  const run = async <T>(
    jobName: string,
    work: () => Promise<T>,
    opts: RunPlaneJobOptions = {}
  ): Promise<T | undefined> => {
    if (!jobName.trim()) throw new Error('plane job name must not be empty')
    const stats = statsFor(jobName)
    if (running.has(jobName)) {
      stats.skippedOverlap += 1
      emit(planeJobPoints({ job: jobName, outcome: 'skipped_overlap', ts: now() }))
      log('warn', 'plane job skipped: previous pass still running', {
        job: jobName,
        intervalMs: opts.intervalMs ?? null,
      })
      return undefined
    }
    // Claim synchronously, before any await, so two ticks in the same turn
    // cannot both pass the check.
    running.add(jobName)
    let leaderClient: PoolClient | undefined
    try {
      if (pool && poolCanLead()) {
        const attempt = await tryAcquireLeader(jobName)
        if (attempt.kind === 'held-by-other') {
          attempt.client.release()
          stats.skippedLeader += 1
          emit(planeJobPoints({ job: jobName, outcome: 'skipped_leader', ts: now() }))
          log('info', 'plane job skipped: leader held by another replica', { job: jobName })
          return undefined
        }
        if (attempt.kind === 'unavailable') {
          // Lock infrastructure failed (already reported). Running unlocked
          // would silently restore the duplicate-work bug, so skip this tick;
          // the next interval retries.
          stats.skippedLockError += 1
          emit(planeJobPoints({ job: jobName, outcome: 'skipped_lock_error', ts: now() }))
          return undefined
        }
        leaderClient = attempt.client
      } else if (pool) {
        log('warn', 'plane job leader lock unavailable for pool max 1; in-process guard only', {
          job: jobName,
        })
      }
      stats.started += 1
      const startedMs = now()
      let outcome: PlaneJobOutcome = 'success'
      let value: T | undefined
      try {
        value = await runWithJobContext(jobName, work)
      } catch (error) {
        outcome = 'failed'
        stats.failed += 1
        reportError(error)
      }
      const durationMs = Math.max(0, now() - startedMs)
      if (outcome === 'success') stats.succeeded += 1
      stats.lastDurationMs = durationMs
      emit(
        planeJobPoints({
          job: jobName,
          outcome,
          durationMs,
          intervalMs: opts.intervalMs,
          ts: now(),
        })
      )
      if (opts.intervalMs !== undefined && opts.intervalMs > 0 && durationMs > opts.intervalMs) {
        log('warn', 'plane job exceeded its interval', {
          job: jobName,
          durationMs,
          intervalMs: opts.intervalMs,
        })
      }
      return outcome === 'success' ? value : undefined
    } finally {
      try {
        if (leaderClient) await releaseLeader(leaderClient, jobName)
      } finally {
        running.delete(jobName)
      }
    }
  }

  return {
    run,
    isRunning: (jobName) => running.has(jobName),
    stats: (jobName) => {
      if (jobName !== undefined) return { ...statsFor(jobName) }
      return Object.fromEntries(
        [...allStats.entries()].map(([name, entry]) => [name, { ...entry }])
      )
    },
  }
}
