import { isIP } from 'node:net'

/**
 * Failure limiter for the deprecated console HTTP Basic gate
 * (CONSOLE_LEGACY_BASIC_AUTH). The gate compares the admin password locally,
 * so without this a wrong password is an unlimited, unaudited guess that never
 * reaches the plane's sign-in limiter.
 *
 * Each client address counts failures in a sliding window; a full window
 * locks the address (base lock, doubling per strike up to a cap). The strike
 * count resets after a quiet period. IPv6 clients are grouped by their /64
 * (one end site usually holds a whole /64, so per-address keys would be free
 * to rotate); IPv4-mapped IPv6 is the IPv4 address.
 *
 * In-memory and per process: a restart forgets the counters, which only ever
 * errs toward the caller and is bounded by the next window of failures.
 */

/** Expand an IPv6 address to its eight 16-bit groups, or null. */
function ipv6Groups(ip) {
  let text = ip.toLowerCase()
  const v4 = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number)
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const groups = (part) => (part ? part.split(':').map((group) => parseInt(group, 16)) : [])
  const head = groups(halves[0])
  const tail = groups(halves[1])
  const fill = 8 - head.length - tail.length
  if (halves.length === 1 ? fill !== 0 : fill < 0) return null
  const all = [...head, ...new Array(fill).fill(0), ...tail]
  return all.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff) ? null : all
}

/** The limiter's key for a client address. An unknown address shares one
 * `unknown` key. */
export function basicAuthAddress(ip) {
  if (!ip) return 'unknown'
  const bare = String(ip).split('%')[0]
  if (isIP(bare) !== 6) return bare
  const groups = ipv6Groups(bare)
  if (!groups) return bare
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.')
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`
}

/**
 * Create a failure limiter. `retryAfter(key)` is the seconds the key must
 * wait (0 when open); `fail(key)` counts one failure and returns the lockout
 * it started in seconds (0 when none); `succeed(key)` clears the key.
 */
export function createFailureLimiter(options = {}) {
  const maxFailures = options.maxFailures ?? 5
  const windowMs = options.windowMs ?? 5 * 60_000
  const baseLockMs = options.baseLockMs ?? 60_000
  const maxLockMs = options.maxLockMs ?? 3600_000
  const strikeResetMs = options.strikeResetMs ?? 3600_000
  const maxEntries = options.maxEntries ?? 10_000
  const now = options.now ?? Date.now
  const entries = new Map()

  const prune = () => {
    if (entries.size <= maxEntries) return
    // Drop keys that have been quiet past the strike reset first.
    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries) break
      if (entry.lockedUntil <= now() && now() - entry.lastFailure > strikeResetMs)
        entries.delete(key)
    }
    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries) break
      if (entry.lockedUntil <= now()) entries.delete(key)
    }
    // The bound wins over remembering the oldest lockouts.
    for (const [key] of entries) {
      if (entries.size <= maxEntries) break
      entries.delete(key)
    }
  }

  return {
    retryAfter(key) {
      const entry = entries.get(key)
      if (!entry) return 0
      const wait = entry.lockedUntil - now()
      return wait > 0 ? Math.ceil(wait / 1000) : 0
    },

    fail(key) {
      const at = now()
      const entry = entries.get(key) ?? {
        recent: [],
        strikes: 0,
        lockedUntil: 0,
        lastFailure: 0,
      }
      if (at - entry.lastFailure > strikeResetMs) entry.strikes = 0
      entry.lastFailure = at
      entry.recent = entry.recent.filter((failedAt) => at - failedAt < windowMs)
      entry.recent.push(at)
      let started = 0
      if (entry.recent.length >= maxFailures) {
        entry.strikes += 1
        const lockMs = Math.min(maxLockMs, baseLockMs * 2 ** (entry.strikes - 1))
        entry.lockedUntil = at + lockMs
        entry.recent = []
        started = Math.ceil(lockMs / 1000)
      }
      // Re-insert so Map order is least-recently-failed first.
      entries.delete(key)
      entries.set(key, entry)
      prune()
      return started
    },

    succeed(key) {
      entries.delete(key)
    },
  }
}
