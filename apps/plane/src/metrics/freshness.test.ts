import { describe, expect, it } from 'vitest'
import { sampleFreshness } from './freshness.js'

describe('sampleFreshness', () => {
  it('derives the next expected sample from the observed interval', () => {
    expect(sampleFreshness(100_000, 30_000)).toEqual({
      sampledAt: new Date(100_000).toISOString(),
      sampleIntervalMs: 30_000,
      nextExpectedSampleAt: new Date(130_000).toISOString(),
    })
  })

  it('keeps unknown cadences null instead of fabricating them', () => {
    expect(sampleFreshness(100_000, null)).toEqual({
      sampledAt: new Date(100_000).toISOString(),
      sampleIntervalMs: null,
      nextExpectedSampleAt: null,
    })
    expect(sampleFreshness(null, 60_000)).toEqual({
      sampledAt: null,
      sampleIntervalMs: 60_000,
      nextExpectedSampleAt: null,
    })
    expect(sampleFreshness(100_000, 0).sampleIntervalMs).toBeNull()
    expect(sampleFreshness(Number.NaN, 30_000).sampledAt).toBeNull()
    expect(sampleFreshness(0, 30_000).sampledAt).toBeNull()
  })
})
