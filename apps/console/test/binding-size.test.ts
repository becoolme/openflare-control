import { describe, expect, it } from 'vitest'
import { bindingSizeLabel, bindingSizeTitle } from '../app/utils/bindingSize'
import { translate } from '../app/composables/useI18n'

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

  it('localizes the sampled wording when given a translator', () => {
    const zh = (key: string, params?: Record<string, string | number>) =>
      translate('zh-CN', key, params)
    expect(bindingSizeTitle({ bytes: 1536, sampledAt: '2026-12-12T10:00:00.000Z' }, zh)).toBe(
      '1,536 bytes · \u91c7\u6837\u4e8e 2026-12-12T10:00:00.000Z'
    )
  })
})
