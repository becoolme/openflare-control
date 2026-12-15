import { describe, expect, it } from 'vitest'
import {
  SESSION_TOKEN,
  SignInLimiter,
  limiterAddress,
  signInInput,
  signInLimiterKeys,
} from './admin/authSessions.js'
import { memberAuthRoute } from './admin/members.js'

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

  it('never evicts a locked key or one still holding strikes', () => {
    const t = clock()
    const limiter = new SignInLimiter({ now: t.now, maxEntries: 100 })
    const size = () => (limiter as unknown as { entries: Map<string, unknown> }).entries.size
    for (let i = 0; i < 5; i++) limiter.fail(['login:victim'])
    for (let i = 0; i < 1000; i++) limiter.fail([`login:flood-${i}`])
    expect(size()).toBe(100)
    expect(limiter.retryAfter(['login:victim'])).toBe(60)
    // Unlocked again, but the strike stays through a second flood: the next
    // lockout doubles instead of starting over.
    t.advance(61_000)
    for (let i = 0; i < 1000; i++) limiter.fail([`login:flood2-${i}`])
    expect(size()).toBe(100)
    let started = 0
    for (let i = 0; i < 5; i++) started = limiter.fail(['login:victim'])
    expect(started).toBe(120)
  })

  it('evicts the earliest-expiring held keys when they exceed the hard bound', () => {
    const t = clock()
    const limiter = new SignInLimiter({ now: t.now, maxEntries: 10 })
    for (let k = 0; k < 20; k++) {
      for (let i = 0; i < 5; i++) limiter.fail([`login:held-${k}`])
      t.advance(1)
    }
    const entries = (limiter as unknown as { entries: Map<string, unknown> }).entries
    expect(entries.size).toBe(10)
    // The cap fails open on the oldest lockouts rather than letting an
    // attacker grow the map by distributing failures across fresh keys.
    for (let k = 0; k < 10; k++) expect(entries.has(`login:held-${k}`)).toBe(false)
    for (let k = 10; k < 20; k++) expect(entries.has(`login:held-${k}`)).toBe(true)
    expect(limiter.retryAfter(['login:held-0'])).toBe(0)
    expect(limiter.retryAfter(['login:held-19'])).toBeGreaterThan(0)
  })

  it("keeps the hard bound even when it is smaller than one attempt's keys", () => {
    const t = clock()
    const limiter = new SignInLimiter({ now: t.now, maxEntries: 1 })
    limiter.fail(['login-at:192.0.2.1 user', 'ip:192.0.2.1', 'login:user'])
    expect((limiter as unknown as { entries: Map<string, unknown> }).entries.size).toBe(1)
  })
})

describe('sign-in limiter keys', () => {
  it('groups IPv6 clients by /64 and unmaps IPv4-mapped addresses', () => {
    expect(limiterAddress('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64')
    expect(limiterAddress('2001:db8:1:2::ffff')).toBe('2001:db8:1:2::/64')
    expect(limiterAddress('2001:DB8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64')
    expect(limiterAddress('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(limiterAddress('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
    expect(limiterAddress('::1')).toBe('0:0:0:0::/64')
    expect(limiterAddress('::ffff:192.0.2.7')).toBe('192.0.2.7')
    expect(limiterAddress('64:ff9b::192.0.2.7')).toBe('64:ff9b:0:0::/64')
    expect(limiterAddress('192.0.2.7')).toBe('192.0.2.7')
    expect(limiterAddress('2001:db8:1:2:3:4:5:6')).toBe(limiterAddress('2001:db8:1:2:ffff::'))
    expect(limiterAddress('2001:db8:1:2::1')).not.toBe(limiterAddress('2001:db8:1:3::1'))
  })

  it('keys the login together with the address, plus the address and the login alone', () => {
    expect(signInLimiterKeys('alice', '2001:db8:1:2::9')).toEqual({
      pair: 'login-at:2001:db8:1:2::/64 alice',
      address: 'ip:2001:db8:1:2::/64',
      login: 'login:alice',
    })
    expect(signInLimiterKeys('alice', null)).toEqual({
      pair: 'login-at: alice',
      address: null,
      login: 'login:alice',
    })
  })
})

describe('member auth routes', () => {
  it('lets a member reach only its own session routes', () => {
    expect(memberAuthRoute('GET', '/api/v1/auth/session')).toBe(true)
    expect(memberAuthRoute('GET', '/api/v1/auth/sessions')).toBe(true)
    expect(memberAuthRoute('DELETE', '/api/v1/auth/sessions/0123456789abcdef')).toBe(true)
    expect(memberAuthRoute('POST', '/api/v1/auth/sessions/revoke-others')).toBe(true)
    expect(memberAuthRoute('POST', '/api/v1/auth/sign-out')).toBe(true)
    expect(memberAuthRoute('POST', '/api/v1/auth/session')).toBe(false)
    expect(memberAuthRoute('GET', '/api/v1/auth/sessions/0123456789abcdef')).toBe(false)
    expect(memberAuthRoute('DELETE', '/api/v1/auth/sessions/a/b')).toBe(false)
    expect(memberAuthRoute('POST', '/api/v1/auth/step-up')).toBe(false)
    expect(memberAuthRoute('GET', '/api/v1/auth/')).toBe(false)
    expect(memberAuthRoute('POST', '/api/v1/auth/sign%2Dout')).toBe(false)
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
