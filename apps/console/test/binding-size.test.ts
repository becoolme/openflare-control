import { describe, expect, it } from 'vitest'
import { bindingSizeLabel, bindingSizeTitle } from '../app/utils/bindingSize'

describe('binding size formatting', () => {
  it('formats observed sizes and missing observations', () => {
    expect(bindingSizeLabel({ bytes: 0, sampledAt: null })).toBe('0 B')
    expect(bindingSizeLabel({ bytes: 1536, sampledAt: null })).toBe('1.5 KiB')
    expect(bindingSizeLabel({ bytes: 1048576, sampledAt: null })).toBe('1.0 MiB')
    expect(bindingSizeLabel(null)).toBe('—')
    expect(bindingSizeLabel(undefined)).toBe('—')
  })

  it('keeps the exact byte count and sample time in the tooltip', () => {
    expect(bindingSizeTitle({ bytes: 1536, sampledAt: null })).toBe('1,536 bytes')
    expect(bindingSizeTitle({ bytes: 1, sampledAt: null })).toBe('1 byte')
    expect(bindingSizeTitle({ bytes: 1536, sampledAt: '2026-12-12T10:00:00.000Z' })).toBe(
      '1,536 bytes · sampled 2026-12-12T10:00:00.000Z'
    )
    expect(bindingSizeTitle({ bytes: 1536, sampledAt: 'not-a-date' })).toBe('1,536 bytes')
    expect(bindingSizeTitle(null)).toBeUndefined()
  })
})
