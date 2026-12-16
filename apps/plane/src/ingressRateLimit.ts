/**
 * Per-key request-rate limit for unauthenticated ingress.
 *
 * Git provider webhooks and the CLI login exchange are reachable without a
 * credential. Each request used to resolve a database secret and buffer a
 * body (up to 4 MiB for a webhook) before any check could refuse it, so an
 * internet flood of invalid requests could saturate the pool, memory and
 * database lookups that legitimate deliveries and deployments need.
 *
 * The route charges the request against a per-client key and a process-wide
 * key before any of that work. Over either limit the answer is 429 with
 * `Retry-After`; the caller must not resolve secrets, read the body or open a
 * transaction. A sliding window keeps at most `limit * 2` timestamps per key,
 * and the map drops idle keys first, so the limiter itself has a hard memory
 * bound. In-memory and per process: a restart forgets the counters, which only
 * errs toward the caller and is bounded by the next window.
 */
import { limiterAddress } from './requestAddress.js'

export interface IngressRateLimitOptions {
  /** Requests admitted per key per window. */
  limit: number
  windowMs: number
  /** Hard bound on remembered keys; the oldest idle key goes first. */
  maxEntries?: number
  now?: () => number
}

export class IngressRateLimiter {
  private readonly entries = new Map<string, number[]>()

  constructor(private readonly options: IngressRateLimitOptions) {
    if (!Number.isInteger(options.limit) || options.limit < 1)
      throw new Error('ingress rate limit must be a positive integer')
    if (!Number.isInteger(options.windowMs) || options.windowMs < 1)
      throw new Error('ingress rate limit window must be a positive integer')
  }

  private get now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** Charge one request to every key. Returns 0 when admitted, otherwise the
   * seconds until the busiest key admits again. */
  take(keys: readonly string[]): number {
    const now = this.now
    const windowMs = this.options.windowMs
    const limit = this.options.limit
    let wait = 0
    for (const key of keys) {
      const recent = (this.entries.get(key) ?? []).filter((at) => now - at < windowMs)
      recent.push(now)
      if (recent.length > limit) {
        // The oldest requests age out first. The next admitted request also
        // takes a slot, so the wait ends when one more than `limit` has left.
        const leaving = recent[recent.length - limit]
        if (leaving !== undefined) wait = Math.max(wait, leaving + windowMs - now)
      }
      this.entries.delete(key)
      this.entries.set(key, recent.slice(-limit * 2))
    }
    this.prune(now, keys)
    return wait > 0 ? Math.ceil(wait / 1000) : 0
  }

  /** Drop idle keys, then the least recently charged ones, until the map is
   * back under `maxEntries`. Keys charged by this request are the last to go,
   * so one attempt is never lost to the bound. */
  private prune(now: number, current: readonly string[]): void {
    const max = this.options.maxEntries ?? 10_000
    if (this.entries.size <= max) return
    const windowMs = this.options.windowMs
    for (const [key, stamps] of this.entries) {
      if (this.entries.size <= max) break
      const last = stamps.at(-1) ?? 0
      if (!current.includes(key) && now - last >= windowMs) this.entries.delete(key)
    }
    for (const [key] of this.entries) {
      if (this.entries.size <= max) break
      if (!current.includes(key)) this.entries.delete(key)
    }
    for (const [key] of this.entries) {
      if (this.entries.size <= max) break
      this.entries.delete(key)
    }
  }
}

/** Per-client and process-wide limits for git provider webhook ingress. The
 * per-client cap stops one host from streaming multi-MiB invalid deliveries;
 * the global cap bounds the whole process no matter how many addresses an
 * attacker rotates through. Both are generous next to real delivery volume.
 * Behind a reverse proxy, set PLANE_TRUST_PROXY so the per-client key is the
 * real client instead of the proxy: without it every delivery shares one
 * key, and the per-client cap becomes the effective total. */
export const WEBHOOK_RATE_LIMIT = { limit: 300, windowMs: 60_000 } as const
export const WEBHOOK_GLOBAL_RATE_LIMIT = { limit: 1_200, windowMs: 60_000 } as const

/** The CLI login exchange is one request per `of login` run. */
export const CLI_EXCHANGE_RATE_LIMIT = { limit: 30, windowMs: 60_000 } as const
export const CLI_EXCHANGE_GLOBAL_RATE_LIMIT = { limit: 300, windowMs: 60_000 } as const

/** A CLI registers one pending login request per `of login` run, before it
 * opens the browser. Registration grants nothing, but it writes a row. */
export const CLI_REGISTER_RATE_LIMIT = { limit: 30, windowMs: 60_000 } as const
export const CLI_REGISTER_GLOBAL_RATE_LIMIT = { limit: 300, windowMs: 60_000 } as const

export interface IngressLimit {
  /** Charge one request from `ip` (null when the address is unknown).
   * Returns 0 when admitted, else the seconds to wait. */
  take(ip: string | null): number
}

/** One per client and one process-wide limiter over the same request. */
export function createIngressLimit(
  clientOptions: IngressRateLimitOptions,
  globalOptions: IngressRateLimitOptions
): IngressLimit {
  const client = new IngressRateLimiter(clientOptions)
  const global = new IngressRateLimiter(globalOptions)
  return {
    take(ip) {
      // Charge the global key first so a refused client request still counts
      // toward the process bound.
      const globalWait = global.take(['global'])
      const clientWait = ip ? client.take([`ip:${limiterAddress(ip)}`]) : 0
      return Math.max(globalWait, clientWait)
    },
  }
}
