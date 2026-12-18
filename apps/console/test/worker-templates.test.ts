import { describe, expect, it } from 'vitest'
import { missingTemplateCapabilities } from '~/utils/workerTemplates'

describe('worker template capability gating', () => {
  it('treats unreported capabilities as every required bit missing', () => {
    expect(missingTemplateCapabilities(['cron', 'kv', 'd1'], null)).toEqual(['cron', 'kv', 'd1'])
    expect(missingTemplateCapabilities(['cron'], undefined)).toEqual(['cron'])
  })

  it('keeps the loading state distinct from an unreported cell', () => {
    expect(missingTemplateCapabilities(['cron'], null, false)).toEqual([])
  })

  it('only accepts an explicit true and preserves the plane order', () => {
    expect(
      missingTemplateCapabilities(['cron', 'kv', 'd1'], { cron: true, kv: false, d1: true })
    ).toEqual(['kv'])
    expect(missingTemplateCapabilities([], null)).toEqual([])
  })
})
