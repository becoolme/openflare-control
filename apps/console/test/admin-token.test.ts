// @vitest-environment node
import { describe, expect, it } from 'vitest'
// @ts-expect-error — plain .mjs module, no types
import { createBearerTokenMatcher } from '../server/adminToken.mjs'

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
})
