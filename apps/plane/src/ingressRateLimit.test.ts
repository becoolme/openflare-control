/** Unauthenticated ingress rate limiter — no database, no network. */
import { describe, expect, it } from 'vitest'
import {
  CLI_EXCHANGE_GLOBAL_RATE_LIMIT,
  CLI_EXCHANGE_RATE_LIMIT,
  IngressRateLimiter,
  WEBHOOK_GLOBAL_RATE_LIMIT,
  WEBHOOK_RATE_LIMIT,
} from './ingressRateLimit.js'

function clock(start = 1_000_000) {
  let now = start
  return { now: () => now, advance: (ms: number) => (now += ms) }
}

describe('IngressRateLimiter', () => {
  it('admits the limit and refuses the next request with a retry-after', () => {
    const t = clock()
    const limiter = new IngressRateLimiter({ limit: 2, windowMs: 60_000, now: t.now })
    expect(limiter.take(['ip:a'])).toBe(0)
    expect(limiter.take(['ip:a'])).toBe(0)
    expect(limiter.take(['ip:a'])).toBe(60)
    // A different client still has its own budget.
    expect(limiter.take(['ip:b'])).toBe(0)
  })

  it('ends the wait when enough requests have left the window', () => {
    const t = clock()
    const limiter = new IngressRateLimiter({ limit: 2, windowMs: 60_000, now: t.now })
    limiter.take(['ip:a'])
    t.advance(10_000)
    limiter.take(['ip:a'])
    t.advance(10_000)
    expect(limiter.take(['ip:a'])).toBe(50)
    t.advance(50_000)
    expect(limiter.take(['ip:a'])).toBe(0)
  })

  it('refuses when any key is over its limit, including the global key', () => {
    const t = clock()
    const limiter = new IngressRateLimiter({ limit: 2, windowMs: 60_000, now: t.now })
    expect(limiter.take(['ip:a', 'global'])).toBe(0)
    expect(limiter.take(['ip:a', 'global'])).toBe(0)
    // The client key is exhausted even though this is a fresh global slot.
    expect(limiter.take(['ip:a', 'global'])).toBe(60)
    // A different client is refused by the global key it has now filled.
    expect(limiter.take(['ip:b', 'global'])).toBeGreaterThan(0)
  })

  it('bounds the remembered keys without forgetting the current attempt', () => {
    const t = clock()
    const limiter = new IngressRateLimiter({
      limit: 1,
      windowMs: 60_000,
      maxEntries: 3,
      now: t.now,
    })
    limiter.take(['ip:a'])
    t.advance(1_000)
    limiter.take(['ip:b'])
    t.advance(1_000)
    limiter.take(['ip:c'])
    t.advance(1_000)
    limiter.take(['ip:d'])
    // The newest key survives the bound and still carries its request.
    expect(limiter.take(['ip:d'])).toBeGreaterThan(0)
  })

  it('documents limits that admit real delivery volume and refuse a flood', () => {
    for (const limit of [
      WEBHOOK_RATE_LIMIT,
      WEBHOOK_GLOBAL_RATE_LIMIT,
      CLI_EXCHANGE_RATE_LIMIT,
      CLI_EXCHANGE_GLOBAL_RATE_LIMIT,
    ]) {
      expect(limit.limit).toBeGreaterThan(0)
      expect(limit.windowMs).toBe(60_000)
    }
    expect(WEBHOOK_GLOBAL_RATE_LIMIT.limit).toBeGreaterThan(WEBHOOK_RATE_LIMIT.limit)
    expect(CLI_EXCHANGE_GLOBAL_RATE_LIMIT.limit).toBeGreaterThan(CLI_EXCHANGE_RATE_LIMIT.limit)
  })
})
