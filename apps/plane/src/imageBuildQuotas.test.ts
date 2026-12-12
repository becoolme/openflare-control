import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BUILD_CONCURRENCY,
  DEFAULT_BUILD_MINUTES_MONTH,
  DEFAULT_BUILDS_MONTH,
  DEFAULT_IMAGE_STORAGE_BYTES,
  buildQuotaError,
  effectiveBuildQuotaLimits,
  effectiveImageStorageBytes,
  estimateBuildMinutes,
  evaluateBuildClaimQuota,
  evaluateBuildEnqueueQuota,
  evaluateImageStorageQuota,
} from './imageBuildQuotas.js'

const defaults = {
  concurrency: DEFAULT_BUILD_CONCURRENCY,
  buildsMonth: DEFAULT_BUILDS_MONTH,
  minutesMonth: DEFAULT_BUILD_MINUTES_MONTH,
}

const usage = (
  overrides: Partial<
    Record<'activeBuilds' | 'runningBuilds' | 'buildsThisMonth' | 'minutesThisMonth', number>
  > = {}
) => ({
  activeBuilds: 0,
  runningBuilds: 0,
  buildsThisMonth: 0,
  minutesThisMonth: 0,
  ...overrides,
})

describe('team build quotas', () => {
  it('maps nullable columns to platform defaults and preserves zero as disabled', () => {
    expect(effectiveBuildQuotaLimits(undefined)).toEqual(defaults)
    expect(effectiveBuildQuotaLimits({})).toEqual(defaults)
    expect(
      effectiveBuildQuotaLimits({
        build_concurrency: null,
        builds_month: '40',
        build_minutes_month: 0,
      })
    ).toEqual({ concurrency: 2, buildsMonth: 40, minutesMonth: 0 })
    expect(
      effectiveBuildQuotaLimits({ build_concurrency: 0, builds_month: 0, build_minutes_month: 0 })
    ).toEqual({ concurrency: 0, buildsMonth: 0, minutesMonth: 0 })
  })

  it('estimates whole minutes from the compressed context size', () => {
    expect(estimateBuildMinutes(0)).toBe(1)
    expect(estimateBuildMinutes(1)).toBe(1)
    expect(estimateBuildMinutes(10 * 1024 * 1024)).toBe(1)
    expect(estimateBuildMinutes(10 * 1024 * 1024 + 1)).toBe(2)
    expect(estimateBuildMinutes(100 * 1024 * 1024)).toBe(10)
  })

  it('allows the last free concurrency slot and refuses the next', () => {
    expect(evaluateBuildEnqueueQuota(defaults, usage({ activeBuilds: 1 }), 1).allowed).toBe(true)
    const refused = evaluateBuildEnqueueQuota(defaults, usage({ activeBuilds: 2 }), 1)
    expect(refused).toMatchObject({
      allowed: false,
      dimension: 'buildConcurrency',
      limit: 2,
      used: 2,
    })
    expect(buildQuotaError(refused).status).toBe(429)
    expect(buildQuotaError(refused).errorCode).toBe('OF_BUILD_QUOTA_EXCEEDED')
    expect(buildQuotaError(refused).message).toContain('buildConcurrency')
  })

  it('refuses the monthly build count at the boundary', () => {
    expect(evaluateBuildEnqueueQuota(defaults, usage({ buildsThisMonth: 499 }), 1).allowed).toBe(
      true
    )
    expect(evaluateBuildEnqueueQuota(defaults, usage({ buildsThisMonth: 500 }), 1)).toMatchObject({
      allowed: false,
      dimension: 'buildsMonth',
      limit: 500,
      used: 500,
    })
  })

  it('adds the enqueue estimate to monthly minutes and refuses overshoot', () => {
    expect(evaluateBuildEnqueueQuota(defaults, usage({ minutesThisMonth: 999 }), 1).allowed).toBe(
      true
    )
    expect(evaluateBuildEnqueueQuota(defaults, usage({ minutesThisMonth: 999 }), 2)).toMatchObject({
      allowed: false,
      dimension: 'buildMinutesMonth',
      limit: 1000,
      used: 999,
      estimatedMinutes: 2,
    })
    expect(
      buildQuotaError(evaluateBuildEnqueueQuota(defaults, usage({ minutesThisMonth: 1000 }), 1))
        .message
    ).toContain('buildMinutesMonth')
  })

  it('treats zero in each dimension as disabled', () => {
    for (const [dimension, key] of [
      ['buildConcurrency', 'concurrency'],
      ['buildsMonth', 'buildsMonth'],
      ['buildMinutesMonth', 'minutesMonth'],
    ] as const) {
      const limits = { ...defaults, [key]: 0 }
      expect(evaluateBuildEnqueueQuota(limits, usage(), 0)).toMatchObject({
        allowed: false,
        dimension,
      })
    }
  })

  it('re-checks concurrency before a claim', () => {
    expect(evaluateBuildClaimQuota(defaults, 1).allowed).toBe(true)
    expect(evaluateBuildClaimQuota(defaults, 2)).toMatchObject({
      allowed: false,
      dimension: 'buildConcurrency',
    })
    expect(evaluateBuildClaimQuota({ ...defaults, concurrency: 1 }, 1)).toMatchObject({
      allowed: false,
      dimension: 'buildConcurrency',
    })
  })
})

describe('team image storage quota', () => {
  it('maps a nullable column to the platform default and preserves zero as disabled', () => {
    expect(effectiveImageStorageBytes(undefined)).toBe(DEFAULT_IMAGE_STORAGE_BYTES)
    expect(effectiveImageStorageBytes({})).toBe(DEFAULT_IMAGE_STORAGE_BYTES)
    expect(effectiveImageStorageBytes({ image_storage_bytes: null })).toBe(
      DEFAULT_IMAGE_STORAGE_BYTES
    )
    expect(effectiveImageStorageBytes({ image_storage_bytes: '4096' })).toBe(4096)
    expect(effectiveImageStorageBytes({ image_storage_bytes: 0 })).toBe(0)
    // An invalid platform default falls back to the documented default.
    expect(effectiveImageStorageBytes({}, -1)).toBe(DEFAULT_IMAGE_STORAGE_BYTES)
    expect(effectiveImageStorageBytes({}, 2048)).toBe(2048)
  })

  it('allows a completion that exactly fills the quota and refuses one byte over', () => {
    expect(
      evaluateImageStorageQuota({ quotaBytes: 250, usageBytes: 100, newBytes: 150 })
    ).toMatchObject({ allowed: true, dimension: null })
    const refused = evaluateImageStorageQuota({ quotaBytes: 250, usageBytes: 100, newBytes: 151 })
    expect(refused).toMatchObject({
      allowed: false,
      dimension: 'imageStorageBytes',
      limit: 250,
      used: 251,
    })
    expect(buildQuotaError(refused).status).toBe(429)
    expect(buildQuotaError(refused).errorCode).toBe('OF_BUILD_QUOTA_EXCEEDED')
    expect(buildQuotaError(refused).message).toContain('imageStorageBytes')
    expect(buildQuotaError(refused).message).toContain('251/250')
  })

  it('charges nothing for digests the team already references', () => {
    // The caller derives newBytes from the recorded blobs; a re-push of the
    // same layers adds zero and fits even a full quota.
    expect(
      evaluateImageStorageQuota({ quotaBytes: 100, usageBytes: 100, newBytes: 0 }).allowed
    ).toBe(true)
  })

  it('never refuses a completion that adds no new bytes, even over quota', () => {
    // Usage can exceed the quota after an operator lowers it; a rebuild that
    // reuses only recorded blobs frees nothing by being refused, and the
    // refusal path would delete a manifest the team may already serve.
    expect(
      evaluateImageStorageQuota({ quotaBytes: 100, usageBytes: 500, newBytes: 0 })
    ).toMatchObject({ allowed: true, dimension: null })
  })

  it('treats a zero quota as disabled', () => {
    expect(
      evaluateImageStorageQuota({ quotaBytes: 0, usageBytes: 10_000, newBytes: 10_000 }).allowed
    ).toBe(true)
  })
})
