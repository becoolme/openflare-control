import { describe, expect, it } from 'vitest'
import { jsonbTextByteLength } from './jsonbText.js'

describe('jsonbTextByteLength', () => {
  it('matches the jsonb text rendering of objects, arrays and scalars', () => {
    expect(jsonbTextByteLength({ b: 1, a: [1, 2, 3], cc: 'x\ty' })).toBe(38)
    expect(jsonbTextByteLength([])).toBe(2)
    expect(jsonbTextByteLength({})).toBe(2)
    expect(jsonbTextByteLength(null)).toBe(4)
    expect(jsonbTextByteLength(undefined)).toBe(4)
    expect(jsonbTextByteLength(true)).toBe(4)
    expect(jsonbTextByteLength(false)).toBe(5)
    expect(jsonbTextByteLength('日本')).toBe(8)
    expect(jsonbTextByteLength('\u0001')).toBe(8)
    expect(jsonbTextByteLength({ a: undefined, b: 1 })).toBe(8)
    expect(jsonbTextByteLength(new Date(0))).toBe(26)
    expect(jsonbTextByteLength(1n)).toBe(3)
    expect(jsonbTextByteLength(() => {})).toBe(4)
    expect(jsonbTextByteLength(Number.POSITIVE_INFINITY)).toBe(4)
  })

  it('expands numeric exponents the way numeric_out does', () => {
    // `select '1e300'::jsonb::text` is a 301-digit integer.
    expect(jsonbTextByteLength(1e300)).toBe(301)
    expect(jsonbTextByteLength(1e21)).toBe(22)
    expect(jsonbTextByteLength(1.5e21)).toBe(22)
    expect(jsonbTextByteLength(1.5e-7)).toBe(10)
    expect(jsonbTextByteLength(Number.MAX_VALUE)).toBe(309)
    expect(jsonbTextByteLength(-1e21)).toBe(23)
  })
})
