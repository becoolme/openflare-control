import { describe, expect, it } from 'vitest'
import { ifNoneMatchMatches } from './httpCache.js'

describe('ifNoneMatchMatches', () => {
  it('matches exact, weak and list validators for GET revalidation', () => {
    expect(ifNoneMatchMatches('"one"', '"one"')).toBe(true)
    expect(ifNoneMatchMatches('W/"one"', '"one"')).toBe(true)
    expect(ifNoneMatchMatches('"other", "one"', '"one"')).toBe(true)
    expect(ifNoneMatchMatches('*', '"one"')).toBe(true)
    expect(ifNoneMatchMatches('"other"', '"one"')).toBe(false)
    expect(ifNoneMatchMatches(undefined, '"one"')).toBe(false)
  })
})
