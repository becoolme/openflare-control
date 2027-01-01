import { describe, expect, it } from 'vitest'
import { basicAuthAddress, createFailureLimiter } from '../server/basicAuthLimiter.mjs'

function clock(start = 1_000_000) {
  let now = start
  return { now: () => now, advance: (ms: number) => (now += ms) }
}

describe('basicAuthAddress', () => {
  it('groups IPv6 clients by their /64 and keeps IPv4 as is', () => {
    expect(basicAuthAddress('192.0.2.7')).toBe('192.0.2.7')
    expect(basicAuthAddress('::ffff:192.0.2.7')).toBe('192.0.2.7')
    expect(basicAuthAddress('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
    expect(basicAuthAddress('2001:db8:1:2:aaaa::9')).toBe('2001:db8:1:2::/64')
    expect(basicAuthAddress('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64')
    expect(basicAuthAddress('')).toBe('unknown')
  })
})

describe('createFailureLimiter', () => {
  it('locks an address after the failure limit and reports the wait', () => {
    const t = clock()
    const limiter = createFailureLimiter({ now: t.now })
    for (let attempt = 1; attempt < 5; attempt++) expect(limiter.fail('ip')).toBe(0)
    expect(limiter.retryAfter('ip')).toBe(0)
    expect(limiter.fail('ip')).toBe(60)
    expect(limiter.retryAfter('ip')).toBe(60)
    // Another address is unaffected.
    expect(limiter.retryAfter('other')).toBe(0)
  })

  it('doubles the lock per strike up to an hour and resets after quiet', () => {
    const t = clock()
    const limiter = createFailureLimiter({ now: t.now, baseLockMs: 60_000, maxLockMs: 3600_000 })
    const lock = () => {
      for (let attempt = 1; attempt < 5; attempt++) limiter.fail('ip')
      return limiter.fail('ip')
    }
    expect(lock()).toBe(60)
    t.advance(60_000)
    expect(lock()).toBe(120)
    t.advance(120_000)
    expect(lock()).toBe(240)
    t.advance(240_000)
    expect(lock()).toBe(480)
    // After an hour without failures the strike count resets.
    t.advance(3_601_000)
    expect(lock()).toBe(60)
  })

  it('clears the key on a successful sign-in', () => {
    const t = clock()
    const limiter = createFailureLimiter({ now: t.now })
    for (let attempt = 0; attempt < 4; attempt++) limiter.fail('ip')
    limiter.succeed('ip')
    for (let attempt = 0; attempt < 4; attempt++) expect(limiter.fail('ip')).toBe(0)
  })

  it('keeps the current attempt even when the address bound is tiny', () => {
    const t = clock()
    const limiter = createFailureLimiter({ now: t.now, maxEntries: 1 })
    for (let attempt = 1; attempt < 5; attempt++) limiter.fail('ip')
    expect(limiter.fail('ip')).toBe(60)
  })
})
