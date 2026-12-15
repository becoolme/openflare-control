import { describe, expect, it } from 'vitest'
import { normalizeBodyBase64, r2CellPayload } from './r2.js'

const bytes = Buffer.from([0xfb, 0xff, 0xfe, 0x00, 0x01, 0x61])
const standard = bytes.toString('base64')

describe('R2_PUT bodyBase64 normalization', () => {
  it('accepts standard padded base64 unchanged (the GET round-trip form)', () => {
    expect(normalizeBodyBase64(standard)).toBe(standard)
    expect(normalizeBodyBase64('')).toBe('')
    expect(r2CellPayload('R2_PUT', { key: 'k', bodyBase64: standard })).toEqual({
      key: 'k',
      bodyBase64: standard,
    })
  })

  it('accepts unpadded standard base64', () => {
    expect(normalizeBodyBase64(standard.replace(/=+$/, ''))).toBe(standard)
    expect(normalizeBodyBase64('aGVsbG8')).toBe('aGVsbG8=')
  })

  it('accepts base64url with and without padding', () => {
    const url = bytes.toString('base64url')
    expect(url).toMatch(/[-_]/)
    expect(normalizeBodyBase64(url)).toBe(standard)
    expect(normalizeBodyBase64(url.replace(/=+$/, ''))).toBe(standard)
    expect(r2CellPayload('R2_PUT', { key: 'k', bodyBase64: url }).bodyBase64).toBe(standard)
  })

  it('rejects garbage with a message naming the expected encoding', () => {
    for (const bad of ['???', 'a b=', 'ab=c', 'a', '=', '==', '====', 'ab===']) {
      expect(() => normalizeBodyBase64(bad), bad).toThrowError(/expected standard padded base64/)
    }
  })

  it('rejects non-canonical trailing bits that decode leniently', () => {
    // `AB==` decodes to the same zero byte as `AA==`, but the unused bits
    // are set, so the round-trip re-encoding differs and it must not pass.
    expect(() => normalizeBodyBase64('AB==')).toThrowError(/expected standard padded base64/)
  })

  it('still enforces the 4 MiB cap on the decoded bytes', () => {
    const oversized = Buffer.alloc(4 * 1024 * 1024 + 1, 0x61).toString('base64url')
    expect(() => r2CellPayload('R2_PUT', { key: 'k', bodyBase64: oversized })).toThrowError(
      /Maximum object size is 4 MiB/
    )
  })
})
