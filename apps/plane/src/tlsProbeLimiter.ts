/**
 * Process-wide concurrency gate for TLS probe sessions.
 *
 * Every TLS probe runs under a per-hostname PostgreSQL advisory lock and keeps
 * one pooled connection for its whole critical section, but the critical
 * section includes slow outbound network I/O: up to four resolved addresses
 * with a per-address connect+handshake timeout. Without a bound, N concurrent
 * probes for N distinct hostnames pin N pooled connections for the whole probe,
 * and the default pool of ten is exhausted by ten concurrent on-demand checks.
 *
 * This gate bounds that directly. A probe takes a slot before it asks the pool
 * for a connection, so a refused probe performs no database work at all:
 *
 * - a process-wide cap keeps probe sessions from occupying the shared request
 *   pool (the default leaves six of the default ten connections for ordinary
 *   control-plane work);
 * - a per-team cap keeps one tenant from taking every probe slot, because an
 *   on-demand check is tenant-triggerable;
 * - interactive callers refuse immediately instead of queueing, so a client
 *   cannot accumulate request handlers waiting on network I/O;
 * - background callers (the sweep, post-deploy audits) can wait in a bounded
 *   FIFO queue instead of skipping work.
 *
 * A queued caller is not holding a pooled connection while it waits. The
 * per-team check is skipped for rows without an owning team (legacy rows), and
 * background sweeps pass `maxPerTeam: Infinity` so a single-team fleet still
 * drains its whole backlog in one pass instead of one hostname per cadence.
 */

/** Concurrent probe sessions one process may run. Four matches the sweep's
 * default concurrency and leaves the majority of the default ten-connection
 * pool to ordinary requests while the slowest probe runs. */
export const DEFAULT_TLS_PROBE_MAX_CONCURRENT = 4

/** Concurrent on-demand probe sessions per team. One handshake at a time is
 * already what ACME issuance tolerates well; the sweep overrides this. */
export const DEFAULT_TLS_PROBE_MAX_PER_TEAM = 1

/** Bound on callers waiting for a slot. Background work queues at most one
 * entry per sweep worker or audit, so this only stops a pathological caller. */
export const DEFAULT_TLS_PROBE_MAX_QUEUED = 64

/** A held probe slot. Releasing more than once is a no-op, so callers can
 * release from a `finally` without tracking whether a path already did. */
export interface TlsProbeLease {
  release(): void
}

export interface TlsProbeLimiterOptions {
  /** Process-wide concurrent probe cap (default 4). */
  maxConcurrent?: number
  /** Per-team concurrent probe cap (default 1). */
  maxPerTeam?: number
  /** Maximum callers waiting for a slot (default 64). */
  maxQueued?: number
}

export interface TlsProbeLimiterAcquireOptions {
  /** Owning team to charge. Null/absent charges only the process-wide cap. */
  teamId?: string | null
  /** Overrides the limiter's per-team cap for this call. Infinity disables
   * the per-team check; the process-wide cap still applies. */
  maxPerTeam?: number
  /** When false (default true), a full limiter returns null immediately
   * instead of waiting for the next slot. */
  wait?: boolean
}

export interface TlsProbeLimiter {
  readonly maxConcurrent: number
  readonly maxPerTeam: number
  /** Running probe sessions. */
  readonly running: number
  /** Callers waiting for a slot. */
  readonly queued: number
  /** Take a slot, or wait for one when `wait` is not false. Resolves null when
   * the caller refuses (wait: false) or the wait queue is full. */
  acquire(options?: TlsProbeLimiterAcquireOptions): Promise<TlsProbeLease | null>
}

function limit(name: string, value: number | undefined, fallback: number, allowInfinity = false) {
  const resolved = value ?? fallback
  if (allowInfinity && resolved === Number.POSITIVE_INFINITY) return resolved
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new Error(`TLS probe limiter ${name} must be a positive integer`)
  }
  return resolved
}

interface Waiter {
  teamId: string | null
  teamLimit: number
  grant: (lease: TlsProbeLease) => void
}

export function createTlsProbeLimiter(options: TlsProbeLimiterOptions = {}): TlsProbeLimiter {
  const maxConcurrent = limit(
    'maxConcurrent',
    options.maxConcurrent,
    DEFAULT_TLS_PROBE_MAX_CONCURRENT
  )
  const maxPerTeam = limit('maxPerTeam', options.maxPerTeam, DEFAULT_TLS_PROBE_MAX_PER_TEAM, true)
  const maxQueued = limit('maxQueued', options.maxQueued, DEFAULT_TLS_PROBE_MAX_QUEUED)
  let running = 0
  const runningPerTeam = new Map<string, number>()
  const waiters: Waiter[] = []

  const hasRoom = (teamId: string | null, teamLimit: number): boolean =>
    running < maxConcurrent && (teamId === null || (runningPerTeam.get(teamId) ?? 0) < teamLimit)

  const leaseFor = (teamId: string | null): TlsProbeLease => {
    running += 1
    if (teamId !== null) runningPerTeam.set(teamId, (runningPerTeam.get(teamId) ?? 0) + 1)
    let released = false
    return {
      release() {
        if (released) return
        released = true
        running -= 1
        if (teamId !== null) {
          const next = (runningPerTeam.get(teamId) ?? 1) - 1
          if (next <= 0) runningPerTeam.delete(teamId)
          else runningPerTeam.set(teamId, next)
        }
        // Scan rather than only looking at the head: a waiter blocked solely by
        // its per-team cap must not hold a slot another team could use.
        let index = 0
        while (index < waiters.length) {
          const waiter = waiters[index]!
          if (!hasRoom(waiter.teamId, waiter.teamLimit)) {
            index += 1
            continue
          }
          waiters.splice(index, 1)
          waiter.grant(leaseFor(waiter.teamId))
        }
      },
    }
  }

  return {
    maxConcurrent,
    maxPerTeam,
    get running() {
      return running
    },
    get queued() {
      return waiters.length
    },
    async acquire({
      teamId = null,
      maxPerTeam: teamLimit,
      wait = true,
    }: TlsProbeLimiterAcquireOptions = {}) {
      const teamCap = limit('maxPerTeam', teamLimit, maxPerTeam, true)
      if (hasRoom(teamId, teamCap)) return leaseFor(teamId)
      if (!wait || waiters.length >= maxQueued) return null
      return new Promise<TlsProbeLease>((grant) =>
        waiters.push({ teamId, teamLimit: teamCap, grant })
      )
    },
  }
}
