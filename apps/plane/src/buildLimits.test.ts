import { describe, expect, it } from 'vitest'
import {
  BUILD_LIMIT_BOUNDS,
  DEFAULT_BUILD_LIMITS,
  buildClaimLimits,
  parseBuildLimits,
} from './buildLimits.js'

describe('per-build limits', () => {
  it('uses the documented platform defaults when no overrides are set', () => {
    expect(parseBuildLimits({})).toEqual(DEFAULT_BUILD_LIMITS)
    expect(DEFAULT_BUILD_LIMITS).toMatchObject({
      cpuCores: 2,
      memoryMb: 2048,
      pidsLimit: 512,
      diskMb: 10_240,
      timeoutMs: 1_200_000,
      outputLimitBytes: 2 * 1024 * 1024,
      maxImageBytes: 5 * 1024 * 1024 * 1024,
    })
  })

  it('accepts an operator lowering each limit', () => {
    expect(
      parseBuildLimits({
        PLANE_BUILD_CPU: '1',
        PLANE_BUILD_MEMORY_MB: '1024',
        PLANE_BUILD_PIDS_LIMIT: '256',
        PLANE_BUILD_DISK_MB: '4096',
        PLANE_BUILD_TIMEOUT_MS: '300000',
        PLANE_BUILD_OUTPUT_LIMIT_BYTES: '1048576',
        PLANE_BUILD_MAX_IMAGE_BYTES: '1073741824',
      })
    ).toEqual({
      cpuCores: 1,
      memoryMb: 1024,
      pidsLimit: 256,
      diskMb: 4096,
      timeoutMs: 300_000,
      outputLimitBytes: 1024 * 1024,
      maxImageBytes: 1024 * 1024 * 1024,
    })
  })

  it('treats an empty value as unset', () => {
    expect(parseBuildLimits({ PLANE_BUILD_CPU: '  ' }).cpuCores).toBe(DEFAULT_BUILD_LIMITS.cpuCores)
  })

  it('rejects a limit outside the hard bounds', () => {
    for (const [key, bound] of Object.entries(BUILD_LIMIT_BOUNDS)) {
      expect(
        () => parseBuildLimits({ [bound.env]: String(bound.max + 1) }),
        `${key} above max`
      ).toThrow(`${bound.env} must be an integer between ${bound.min} and ${bound.max}`)
      expect(
        () => parseBuildLimits({ [bound.env]: String(bound.min - 1) }),
        `${key} below min`
      ).toThrow(`${bound.env} must be an integer between ${bound.min} and ${bound.max}`)
    }
    expect(() => parseBuildLimits({ PLANE_BUILD_CPU: '1.5' })).toThrow(/integer between/)
  })

  it('renders the claim limits block without credentials', () => {
    expect(buildClaimLimits(DEFAULT_BUILD_LIMITS)).toEqual({
      cpus: '2',
      memory: '2g',
      pidsLimit: 512,
      diskMb: 10_240,
      timeoutMs: 1_200_000,
      outputLimitBytes: 2 * 1024 * 1024,
      maxImageBytes: 5 * 1024 * 1024 * 1024,
    })
    expect(
      buildClaimLimits({ ...DEFAULT_BUILD_LIMITS, cpuCores: 1, memoryMb: 1536 })
    ).toMatchObject({ cpus: '1', memory: '1536m' })
  })
})
