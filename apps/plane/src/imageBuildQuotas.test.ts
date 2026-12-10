import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BUILD_CONCURRENCY,
  DEFAULT_BUILD_MINUTES_MONTH,
  DEFAULT_BUILDS_MONTH,
  buildQuotaError,
  effectiveBuildQuotaLimits,
  estimateBuildMinutes,
  evaluateBuildClaimQuota,
  evaluateBuildEnqueueQuota,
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
