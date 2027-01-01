// @vitest-environment node
import { createHash, timingSafeEqual } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error — plain .mjs module, no types
import { createBearerTokenMatcher } from '../server/adminToken.mjs'

vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>()
  return {
    ...real,
    createHash: vi.fn(real.createHash),
    timingSafeEqual: vi.fn(real.timingSafeEqual),
  }
})

describe('bearer token matcher', () => {
  it('accepts only the exact bearer authorization header', () => {
    const matches = createBearerTokenMatcher(`ofm_${'a'.repeat(64)}`)
    expect(matches(`Bearer ofm_${'a'.repeat(64)}`)).toBe(true)
    expect(matches(`Bearer ofm_${'b'.repeat(64)}`)).toBe(false)
    expect(matches(`bearer ofm_${'a'.repeat(64)}`)).toBe(false)
    expect(matches(`Bearer ofm_${'a'.repeat(63)}`)).toBe(false)
    expect(matches('')).toBe(false)
    expect(matches(undefined)).toBe(false)
  })

  it('hashes both sides and compares the digests with timingSafeEqual', () => {
    vi.mocked(createHash).mockClear()
    vi.mocked(timingSafeEqual).mockClear()
    const matches = createBearerTokenMatcher('expected-token')
    expect(vi.mocked(createHash)).toHaveBeenCalledTimes(1)

    expect(matches('Bearer wrong-token')).toBe(false)
    expect(vi.mocked(createHash)).toHaveBeenCalledTimes(2)
    expect(vi.mocked(createHash)).toHaveBeenCalledWith('sha256')
    expect(vi.mocked(timingSafeEqual)).toHaveBeenCalledTimes(1)
    const [presented, expected] = vi.mocked(timingSafeEqual).mock.calls[0]!
    expect(presented).toHaveLength(32)
    expect(expected).toHaveLength(32)
  })
})
