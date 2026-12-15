/**
 * Upgrade hold: keep a request waiting while its upstream cannot be reached.
 *
 * During an update the updater recreates the of-host chain. Until the new
 * of-host has bound its ingress listener, every connect to it fails
 * (ECONNREFUSED while the network namespace exists, ENOTFOUND or
 * EHOSTUNREACH while the container is being replaced). Instead of turning
 * that window into tenant-visible 502s, the proxy parks the request and
 * retries the upstream connect with backoff until it succeeds or the hold
 * deadline passes.
 *
 * Safety rests on the proxy, not on this module: the proxy only asks for a
 * hold after a connect that never completed, and it does not read the client
 * request body before a connect succeeds. No request byte has left the router
 * at that point, so a held request is never delivered twice.
 *
 * The hold is bounded twice: by time (`holdMs`, per request, measured from
 * when the request arrived) and by concurrency (`maxHeld`, across the whole
 * router). Past either bound the request is answered with 503 and
 * Retry-After.
 */

// Connect errors that mean "nobody is listening there right now", as opposed
// to a routing or configuration fault that waiting cannot fix.
const RETRYABLE_CONNECT_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'ETIMEDOUT',
  'ECONNABORTED',
])

/** @param {unknown} error */
export function isRetryableConnectError(error) {
  const code = /** @type {{ code?: unknown } | null | undefined} */ (error)?.code
  return typeof code === 'string' && RETRYABLE_CONNECT_ERRORS.has(code)
}

/** Error used when a single connect attempt runs out of time. Its code makes
 *  it retryable like a refused connect. */
export function connectTimeoutError() {
  return Object.assign(new Error('upstream connect timeout'), { code: 'ETIMEDOUT' })
}

export const HOLD_BACKOFF_INITIAL_MS = 100
export const HOLD_BACKOFF_MAX_MS = 1000
/** Retry-After sent with a 503 when a hold runs out or the hold is full. */
export const HOLD_RETRY_AFTER_SECONDS = 5

/**
 * Shared hold state for one router process. `holdMs = 0` disables holding:
 * a request whose upstream refuses connections fails at once, as before.
 * @param {{ holdMs: number, maxHeld: number }} opts
 */
export function createUpstreamHold({ holdMs, maxHeld }) {
  let held = 0
  return {
    holdMs,
    maxHeld,
    heldCount: () => held,
    /** Take a hold slot. Returns an idempotent release function, or null
     *  when `maxHeld` requests are already held.
     *  @returns {(() => void) | null} */
    tryAcquire() {
      if (held >= maxHeld) return null
      held += 1
      let released = false
      return () => {
        if (released) return
        released = true
        held -= 1
      }
    },
  }
}

/** @typedef {ReturnType<typeof createUpstreamHold>} UpstreamHold */

export const HOLD_DISABLED = createUpstreamHold({ holdMs: 0, maxHeld: 0 })

/**
 * Per-request hold bookkeeping: deadline, backoff, hold slot and the pending
 * retry timer. Create one when the request arrives.
 * @param {UpstreamHold} hold
 * @param {() => number} [now]
 */
export function startHoldSession(hold, now = Date.now) {
  const startedAt = now()
  const deadline = startedAt + hold.holdMs
  const bounded = hold.holdMs > 0
  let backoffMs = HOLD_BACKOFF_INITIAL_MS
  /** @type {(() => void) | null} */
  let release = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let expiryTimer = null
  /** @type {((verdict: { reason: 'expired', heldMs: number }) => void) | null} */
  let expiryCallback = null
  let expired = false
  let ended = false

  const remainingMs = () => (bounded ? Math.max(0, deadline - now()) : Number.POSITIVE_INFINITY)
  const expiryVerdict = () => ({ reason: 'expired', heldMs: now() - startedAt })
  const releaseSlot = () => {
    release?.()
    release = null
  }
  const clearRetryTimer = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  const clearExpiryTimer = () => {
    if (expiryTimer) clearTimeout(expiryTimer)
    expiryTimer = null
  }
  const expire = () => {
    if (!bounded || ended || expired) return
    expired = true
    clearRetryTimer()
    clearExpiryTimer()
    releaseSlot()
    const callback = expiryCallback
    expiryCallback = null
    callback?.(expiryVerdict())
  }
  const expireIfDue = () => {
    if (expired) return true
    if (!bounded || ended) return false
    if (deadline - now() > 0) return false
    expire()
    return true
  }
  const armExpiryTimer = () => {
    if (!bounded || ended || expired || expiryTimer) return
    const left = deadline - now()
    if (left <= 0) {
      expire()
      return
    }
    expiryTimer = setTimeout(() => {
      expiryTimer = null
      expire()
    }, left)
  }

  return {
    /**
     * Every endpoint refused the connect. Schedule `retry` after the next
     * backoff step, or say why the request cannot be held any longer.
     * @param {() => void} retry
     * @returns {null | { reason: 'disabled' | 'expired' | 'full' | 'ended', heldMs: number }}
     *   null when a retry is scheduled
     */
    wait(retry) {
      const heldMs = now() - startedAt
      if (ended) return { reason: 'ended', heldMs }
      if (!bounded) return { reason: 'disabled', heldMs }
      if (expireIfDue()) return { reason: 'expired', heldMs }
      if (!release) {
        release = hold.tryAcquire()
        if (!release) return { reason: 'full', heldMs }
      }
      const left = remainingMs()
      armExpiryTimer()
      timer = setTimeout(
        () => {
          timer = null
          if (ended || expireIfDue()) return
          retry()
        },
        Math.min(backoffMs, left)
      )
      backoffMs = Math.min(backoffMs * 2, HOLD_BACKOFF_MAX_MS)
      return null
    },
    /** Remaining hold budget in milliseconds, or Infinity when holding is disabled. */
    remainingMs,
    /** Expire the session when its deadline has passed. Returns whether it is expired. */
    expireIfDue,
    /** Register the callback run once when the hold deadline expires. */
    onExpiry(callback) {
      if (expired) {
        callback(expiryVerdict())
        return
      }
      expiryCallback = callback
      armExpiryTimer()
    },
    /** Whether the hold deadline has expired. */
    get expired() {
      return expired
    },
    /** Whether the request currently occupies a hold slot. */
    get holding() {
      return release !== null
    },
    /** Give the hold slot back (the connect succeeded, or the request
     *  failed); later retries may take a slot again. */
    releaseSlot,
    /** Stop for good: cancel pending timers and release the slot. Called
     *  when the request finishes or the client goes away. */
    end() {
      ended = true
      clearRetryTimer()
      clearExpiryTimer()
      expiryCallback = null
      releaseSlot()
    },
  }
}
