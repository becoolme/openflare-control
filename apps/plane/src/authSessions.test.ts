import { describe, expect, it } from 'vitest'
import { SESSION_TOKEN, SignInLimiter, signInInput } from './admin/authSessions.js'

function clock(start = 1_000_000) {
  let now = start
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('SignInLimiter', () => {
  it('locks a key on the fifth failure inside the window', () => {
    const t = clock()
    const limiter = new SignInLimiter({ now: t.now })
    for (let i = 0; i < 4; i++) {
      expect(limiter.fail(['login:a'])).toBe(0)
      expect(limiter.retryAfter(['login:a'])).toBe(0)
    }
    expect(limiter.fail(['login:a'])).toBe(60)
    expect(limiter.retryAfter(['login:a'])).toBe(60)
    expect(limiter.retryAfter(['login:b'])).toBe(0)
    t.advance(30_000)
    expect(limiter.retryAfter(['login:a'])).toBe(30)
    t.advance(30_000)
    expect(limiter.retryAfter(['login:a'])).toBe(0)
  })

  it('forgets failures older than the window', () => {
    const t = clock()
    const limiter = new SignInLimiter({ now: t.now })
    for (let i = 0; i < 4; i++) limiter.fail(['login:a'])
    t.advance(5 * 60_000)
    expect(limiter.fail(['login:a'])).toBe(0)
  })

  it('doubles each repeated lockout up to the cap, and resets after a quiet hour', () => {
    const t = clock()
    const limiter = new SignInLimiter({ now: t.now, maxLockMs: 4 * 60_000 })
    const lockOnce = () => {
      let started = 0
      for (let i = 0; i < 5; i++) started = limiter.fail(['ip:192.0.2.1'])
      t.advance(started * 1000)
      return started
    }
    expect(lockOnce()).toBe(60)
    expect(lockOnce()).toBe(120)
    expect(lockOnce()).toBe(240)
    expect(lockOnce()).toBe(240)
    t.advance(3600_001)
    expect(lockOnce()).toBe(60)
  })

  it('a lock on any key blocks the attempt; success clears only the login key', () => {
    const t = clock()
    const limiter = new SignInLimiter({ now: t.now })
    for (let i = 0; i < 5; i++) limiter.fail([`login:u${i}`, 'ip:198.51.100.1'])
    expect(limiter.retryAfter(['login:other', 'ip:198.51.100.1'])).toBe(60)
    expect(limiter.retryAfter(['login:other', 'ip:198.51.100.2'])).toBe(0)
    for (let i = 0; i < 3; i++) limiter.fail(['login:x'])
    limiter.succeed('login:x')
    for (let i = 0; i < 4; i++) expect(limiter.fail(['login:x'])).toBe(0)
    limiter.succeed('login:other')
    expect(limiter.retryAfter(['ip:198.51.100.1'])).toBe(60)
  })

  it('stays bounded under a flood of distinct keys', () => {
    const t = clock()
    const limiter = new SignInLimiter({ now: t.now, maxEntries: 100 })
    for (let i = 0; i < 1000; i++) limiter.fail([`login:flood-${i}`])
    expect((limiter as unknown as { entries: Map<string, unknown> }).entries.size).toBe(100)
  })
})

describe('sign-in input', () => {
  it('accepts only login and password', () => {
    expect(signInInput.safeParse({ login: 'admin', password: 'x' }).success).toBe(true)
    expect(signInInput.safeParse({ login: 'admin', password: 'x', extra: 1 }).success).toBe(false)
    expect(signInInput.safeParse({ login: '', password: 'x' }).success).toBe(false)
    expect(signInInput.safeParse({ login: 'admin', password: 'x'.repeat(1025) }).success).toBe(
      false
    )
  })

  it('session tokens have a fixed shape', () => {
    expect(SESSION_TOKEN.test('ofs_' + 'a'.repeat(64))).toBe(true)
    expect(SESSION_TOKEN.test('ofm_' + 'a'.repeat(64))).toBe(false)
    expect(SESSION_TOKEN.test('ofs_' + 'A'.repeat(64))).toBe(false)
  })
})
