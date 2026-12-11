import { conciseText, PlaneApiError, RunnerError } from './errors.mjs'

/**
 * @typedef {object} RunnerClock
 * @property {() => number} now epoch milliseconds
 * @property {(fn: () => void, ms: number) => unknown} setTimeout
 * @property {(handle: unknown) => void} clearTimeout
 */

/** Real-time clock used in production; tests inject a manual clock. */
export const systemClock = {
  now: () => Date.now(),
  /**
   * @param {() => void} fn
   * @param {number} ms
   */
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  /** @param {unknown} handle */
  clearTimeout: (handle) => clearTimeout(/** @type {number} */ (handle)),
}

/**
 * Exact machine code the plane requires for acknowledging an operator
 * cancellation. Reporting it turns the job terminally CANCELED; the plane
 * rejects it when no cancellation was actually requested, so it may only be
 * used after cancelRequestedAt was observed in a plane response.
 */
export const CANCELED_ERROR_CODE = 'CANCELED'

/**
 * Exact machine code a build runner reports when the plane asks it to stop
 * because a newer build for the same app superseded this one. The terminal
 * plane mutation stays authoritative; the runner only proves it stopped.
 */
export const SUPERSEDED_ERROR_CODE = 'SUPERSEDED'

/**
 * Runner-observed lease/ownership loss. Distinct from the plane's own
 * RUNNER_LEASE_EXPIRED reconciliation code: this is the runner fencing itself
 * because it can no longer prove lease ownership.
 */
export const LEASE_LOST_ERROR_CODE = 'RUNNER_LEASE_LOST'

/**
 * A heartbeat rejection is definite — the lease is provably lost — when the
 * plane itself answered with a fencing response: authentication/authorization
 * failure, missing job, or any conflict (runner mismatch, expired lease, or a
 * no-longer-executing state). 5xx responses, network errors, and timeouts are
 * transient because the plane never had a chance to fence the lease.
 *
 * @param {unknown} error heartbeat failure
 * @returns {boolean}
 */
export function isDefiniteHeartbeatRejection(error) {
  if (!(error instanceof PlaneApiError)) return false
  return (
    error.status === 401 || error.status === 403 || error.status === 404 || error.status === 409
  )
}

/**
 * Per-job lease supervision. While a job executes, a heartbeat timer keeps
 * the plane lease alive even though clone/build/upload/deploy phases are
 * long-running child-process awaits. The supervisor is the runner's only
 * fencing input:
 *
 * - `cancelRequestedAt` observed in any heartbeat/state response aborts the
 *   job's shared AbortController, so in-flight child processes are terminated
 *   promptly instead of running to completion.
 * - `supersedeRequested` observed in any heartbeat/state response aborts the
 *   same way. Build queues use it when a newer build for the same app must
 *   replace work that is already running.
 * - A definite heartbeat rejection (ownership mismatch, expired lease,
 *   no-longer-executing job, auth failure) declares the lease lost and aborts
 *   the work: continuing could race a replacement claim by another runner.
 * - Transient heartbeat failures are tolerated until the last known lease
 *   deadline (minus the configured safety margin) passes without a successful
 *   renewal; at that point the lease is conservatively declared lost.
 *
 * The supervisor never declares success or failure of the job itself — the
 * terminal plane mutation (complete/fail) is the authoritative fence. It only
 * guarantees the runner stops work instead of reporting a false outcome once
 * cancellation or lease loss is observed.
 *
 * Clock skew note: lease deadlines are plane-generated timestamps compared
 * against the runner clock. Runner and plane are expected to share a clock
 * domain (same host or NTP-synced overlay network); the safety margin absorbs
 * ordinary skew.
 */
export class LeaseSupervisor {
  /**
   * @param {{
   *   planeClient: { heartbeatJob(jobId: string, runnerId: string): Promise<unknown> },
   *   jobId: string,
   *   runnerId: string,
   *   intervalMs: number,
   *   marginMs: number,
   *   abortController: AbortController,
   *   logger: { info(message: string): void, warn(message: string): void, error(message: string): void },
   *   clock?: RunnerClock,
   *   jobLabel?: string,
   * }} options
   */
  constructor(options) {
    this.planeClient = options.planeClient
    this.jobId = options.jobId
    this.runnerId = options.runnerId
    this.intervalMs = options.intervalMs
    this.marginMs = options.marginMs
    this.abortController = options.abortController
    this.logger = options.logger
    this.clock = options.clock ?? systemClock
    this.jobLabel = options.jobLabel ?? 'deployment'
    /** @type {string | null} ISO timestamp of the first observed cancellation request */
    this.cancelRequestedAt = null
    /** @type {string | null} ISO timestamp of the first observed supersede request */
    this.supersedeRequestedAt = null
    /** @type {number | null} epoch milliseconds of the last known lease deadline */
    this.leaseExpiresAtMs = null
    /** @type {{ reason: 'rejected' | 'deadline', message: string } | null} */
    this.leaseLost = null
    this.stopped = false
    this.inFlight = false
    this.transientFailures = 0
    /** @type {unknown} */
    this.timer = null
  }

  /**
   * Feed any job DTO returned by the plane (claim, heartbeat, state, complete,
   * fail). Defensive parsing: a malformed or partial DTO must never crash the
   * supervision path, it simply yields no new information.
   *
   * @param {unknown} job decoded plane job DTO
   */
  observe(job) {
    if (job === null || typeof job !== 'object' || Array.isArray(job)) return
    const record = /** @type {Record<string, unknown>} */ (job)
    const lease = record.leaseExpiresAt
    if (typeof lease === 'string' && lease !== '') {
      const parsed = Date.parse(lease)
      if (Number.isFinite(parsed)) this.leaseExpiresAtMs = parsed
    }
    const cancel = record.cancelRequestedAt
    if (typeof cancel === 'string' && cancel !== '' && this.cancelRequestedAt === null) {
      this.cancelRequestedAt = cancel
      this.logger.warn(`${this.jobLabel} ${this.jobId}: cancellation requested by operator`)
      this.abortController.abort()
    } else if (record.cancelRequested === true && this.cancelRequestedAt === null) {
      // The build queue reports cancellation as a boolean rather than a
      // timestamp. The exact time is owned by the plane; the runner only needs
      // proof that the request was observed.
      this.cancelRequestedAt = 'requested'
      this.logger.warn(`${this.jobLabel} ${this.jobId}: cancellation requested by operator`)
      this.abortController.abort()
    }
    const supersede = record.supersedeRequestedAt
    if (typeof supersede === 'string' && supersede !== '' && this.supersedeRequestedAt === null) {
      this.supersedeRequestedAt = supersede
      this.logger.warn(`${this.jobLabel} ${this.jobId}: superseded by a newer build`)
      this.abortController.abort()
    } else if (record.supersedeRequested === true && this.supersedeRequestedAt === null) {
      this.supersedeRequestedAt = 'requested'
      this.logger.warn(`${this.jobLabel} ${this.jobId}: superseded by a newer build`)
      this.abortController.abort()
    }
  }

  /** Start the periodic heartbeat timer. Idempotent. */
  start() {
    if (this.stopped || this.timer !== null) return
    this.timer = this.clock.setTimeout(() => this.onTimer(), this.intervalMs)
  }

  /** Stop the timer. Heartbeats already in flight settle harmlessly. Idempotent. */
  stop() {
    this.stopped = true
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer)
      this.timer = null
    }
  }

  onTimer() {
    this.timer = null
    void this.beat()
      .catch(() => {})
      .then(() => {
        if (!this.stopped && this.timer === null) {
          this.timer = this.clock.setTimeout(() => this.onTimer(), this.intervalMs)
        }
      })
  }

  /**
   * One heartbeat round. Never throws: outcomes are recorded in supervisor
   * state. Serialized through `inFlight` so a slow plane cannot overlap
   * heartbeats for the same job.
   */
  async beat() {
    if (this.stopped || this.inFlight) return
    this.inFlight = true
    try {
      const job = await this.planeClient.heartbeatJob(this.jobId, this.runnerId)
      if (this.transientFailures > 0) {
        this.logger.info(`${this.jobLabel} ${this.jobId}: heartbeat recovered`)
      }
      this.transientFailures = 0
      this.observe(job)
    } catch (error) {
      this.onHeartbeatFailure(error)
    } finally {
      this.inFlight = false
    }
  }

  /** @param {unknown} error heartbeat failure */
  onHeartbeatFailure(error) {
    // Once the lease is declared lost the decision is final: late successes
    // would still leave the work aborted, and flip-flopping is worse than a
    // conservative failure.
    if (this.leaseLost) return
    const definite = isDefiniteHeartbeatRejection(error)
    const deadlinePassed =
      this.leaseExpiresAtMs !== null && this.clock.now() + this.marginMs >= this.leaseExpiresAtMs
    if (!definite && !deadlinePassed) {
      this.transientFailures += 1
      const detail =
        error instanceof Error ? conciseText(error.message, 200) : 'unknown heartbeat error'
      this.logger.warn(`${this.jobLabel} ${this.jobId}: transient heartbeat failure: ${detail}`)
      return
    }
    const reason = definite ? 'rejected' : 'deadline'
    const message = definite
      ? 'plane rejected the lease heartbeat; ownership is no longer provable'
      : 'plane unreachable and the execution lease deadline passed; ownership is no longer provable'
    this.leaseLost = { reason, message }
    this.logger.error(`${this.jobLabel} ${this.jobId}: ${message}`)
    this.abortController.abort()
  }

  /**
   * True when the last known lease deadline is within the safety margin. Only
   * meaningful when heartbeats have stopped renewing the lease; a renewing
   * lease continuously pushes the deadline forward.
   *
   * @returns {boolean}
   */
  deadlineWithinMargin() {
    return (
      this.leaseExpiresAtMs !== null && this.clock.now() + this.marginMs >= this.leaseExpiresAtMs
    )
  }

  /**
   * Throw at phase boundaries when cancellation or lease loss has been
   * observed — or when the lease deadline is already inside the safety margin,
   * in which case the lease is conservatively declared lost as well.
   *
   * @param {string} step runner step for error context
   */
  assertActive(step) {
    if (this.cancelRequestedAt !== null) {
      throw new RunnerError(CANCELED_ERROR_CODE, `${this.jobLabel} canceled by operator`, { step })
    }
    if (this.supersedeRequestedAt !== null) {
      throw new RunnerError(
        SUPERSEDED_ERROR_CODE,
        `${this.jobLabel} was superseded by a newer build`,
        { step }
      )
    }
    if (!this.leaseLost && this.deadlineWithinMargin()) {
      this.leaseLost = {
        reason: 'deadline',
        message:
          'execution lease deadline entered the safety margin without renewal; ownership is no longer provable',
      }
      this.logger.error(`${this.jobLabel} ${this.jobId}: ${this.leaseLost.message}`)
      this.abortController.abort()
    }
    if (this.leaseLost) {
      throw new RunnerError(LEASE_LOST_ERROR_CODE, this.leaseLost.message, { step })
    }
  }
}
