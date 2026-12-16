/** Process-wide TLS probe limiter — no database, no network. */
import { describe, expect, it } from 'vitest'
import {
  createTlsProbeLimiter,
  DEFAULT_TLS_PROBE_MAX_CONCURRENT,
  DEFAULT_TLS_PROBE_MAX_PER_TEAM,
} from './tlsProbeLimiter.js'

describe('createTlsProbeLimiter', () => {
  it('exposes the documented defaults', () => {
    const limiter = createTlsProbeLimiter()
    expect(limiter.maxConcurrent).toBe(DEFAULT_TLS_PROBE_MAX_CONCURRENT)
    expect(limiter.maxPerTeam).toBe(DEFAULT_TLS_PROBE_MAX_PER_TEAM)
    expect(limiter.running).toBe(0)
    expect(limiter.queued).toBe(0)
  })

  it('caps concurrent probes process-wide and admits a queued caller on release', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 2 })
    const first = await limiter.acquire()
    const second = await limiter.acquire()
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(limiter.running).toBe(2)

    let admitted: unknown = null
    const waiting = limiter.acquire().then((lease) => {
      admitted = lease
      return lease
    })
    await Promise.resolve()
    expect(admitted).toBeNull()
    expect(limiter.queued).toBe(1)

    first!.release()
    const third = await waiting
    expect(third).not.toBeNull()
    expect(limiter.running).toBe(2)
    second!.release()
    third!.release()
    expect(limiter.running).toBe(0)
    expect(limiter.queued).toBe(0)
  })

  it('refuses instead of queueing when the caller asks not to wait', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 1 })
    const held = await limiter.acquire()
    const refused = await limiter.acquire({ wait: false })
    expect(refused).toBeNull()
    expect(limiter.queued).toBe(0)
    held!.release()
  })

  it('charges the per-team cap and leaves room for other teams', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 4, maxPerTeam: 1 })
    const teamA = await limiter.acquire({ teamId: 'team-a' })
    const sameTeam = await limiter.acquire({ teamId: 'team-a', wait: false })
    expect(sameTeam).toBeNull()
    const teamB = await limiter.acquire({ teamId: 'team-b', wait: false })
    expect(teamB).not.toBeNull()
    expect(limiter.running).toBe(2)

    teamA!.release()
    const again = await limiter.acquire({ teamId: 'team-a', wait: false })
    expect(again).not.toBeNull()
    again!.release()
    teamB!.release()
    expect(limiter.running).toBe(0)
  })

  it('charges rows without an owning team only against the process-wide cap', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 2, maxPerTeam: 1 })
    const first = await limiter.acquire({ teamId: null })
    const second = await limiter.acquire({ teamId: null, wait: false })
    expect(second).not.toBeNull()
    first!.release()
    second!.release()
  })

  it('lets background work override the per-team cap without escaping the process cap', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 2, maxPerTeam: 1 })
    const interactive = await limiter.acquire({ teamId: 'team-a' })
    const background = await limiter.acquire({
      teamId: 'team-a',
      maxPerTeam: Number.POSITIVE_INFINITY,
      wait: false,
    })
    expect(background).not.toBeNull()
    const capped = await limiter.acquire({
      teamId: 'team-a',
      maxPerTeam: Number.POSITIVE_INFINITY,
      wait: false,
    })
    expect(capped).toBeNull()
    interactive!.release()
    background!.release()
  })

  it('does not let a per-team-blocked waiter hold a slot another team can use', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 2, maxPerTeam: 1 })
    const teamA = await limiter.acquire({ teamId: 'team-a' })
    const teamC = await limiter.acquire({ teamId: 'team-c' })

    let teamAAdmitted = false
    const waitingA = limiter.acquire({ teamId: 'team-a' }).then((lease) => {
      teamAAdmitted = true
      return lease
    })
    const waitingB = limiter.acquire({ teamId: 'team-b' })
    await Promise.resolve()
    expect(limiter.queued).toBe(2)

    // Releasing team-c gives room for exactly one probe. team-a is still at
    // its per-team cap, so the scan must admit team-b instead of blocking on
    // the queue head.
    teamC!.release()
    const teamB = await waitingB
    expect(teamB).not.toBeNull()
    expect(teamAAdmitted).toBe(false)
    expect(limiter.queued).toBe(1)

    teamB!.release()
    // team-a still holds its one slot, so the queued team-a check stays
    // blocked until that holder releases.
    await Promise.resolve()
    expect(teamAAdmitted).toBe(false)
    teamA!.release()
    const teamALease = await waitingA
    expect(teamALease).not.toBeNull()
    teamALease!.release()
    expect(limiter.running).toBe(0)
  })

  it('bounds the wait queue instead of growing without limit', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 1, maxQueued: 1 })
    const held = await limiter.acquire()
    const waiting = limiter.acquire()
    const refused = await limiter.acquire()
    expect(refused).toBeNull()
    expect(limiter.queued).toBe(1)
    held!.release()
    const admitted = await waiting
    expect(admitted).not.toBeNull()
    admitted!.release()
  })

  it('treats a second release as a no-op', async () => {
    const limiter = createTlsProbeLimiter({ maxConcurrent: 1 })
    const lease = await limiter.acquire()
    lease!.release()
    lease!.release()
    expect(limiter.running).toBe(0)
    const again = await limiter.acquire({ wait: false })
    expect(again).not.toBeNull()
    again!.release()
  })

  it('rejects invalid limits instead of silently running unbounded', () => {
    expect(() => createTlsProbeLimiter({ maxConcurrent: 0 })).toThrow('maxConcurrent')
    expect(() => createTlsProbeLimiter({ maxPerTeam: 0 })).toThrow('maxPerTeam')
    expect(() => createTlsProbeLimiter({ maxQueued: 1.5 })).toThrow('maxQueued')
  })
})
