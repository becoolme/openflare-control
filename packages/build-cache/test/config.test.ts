import { describe, expect, it } from 'vitest'
import { parseBuildCacheConfig } from '../src/index.js'

const GIB = 1024 ** 3
const FILESYSTEM = 100 * GIB

function parse(env: Record<string, string | undefined> = {}, total = FILESYSTEM) {
  return parseBuildCacheConfig(env, total)
}

describe('build-cache configuration', () => {
  it('uses the documented defaults', () => {
    const result = parse()
    if (!result.ok) throw new Error(result.error.message)
    expect(result.config).toMatchObject({
      mode: 'per-project',
      enabled: true,
      maxPercent: 20,
      maxBytes: 0,
      minBytes: 2 * GIB,
      ttlHours: 168,
      ttlMs: 168 * 3_600_000,
      targetPercent: 90,
      perOwnerMaxBytes: 0,
      perOwnerMaxEntries: 64,
      evictionIntervalMs: 900_000,
      workerIdleMs: 600_000,
      filesystemTotalBytes: FILESYSTEM,
      capBytes: 20 * GIB,
      targetBytes: 18 * GIB,
    })
  })

  it('applies the minimum floor when the percentage is small', () => {
    const result = parse({ BUILD_CACHE_MAX_PERCENT: '1' }, 100 * GIB)
    if (!result.ok) throw new Error(result.error.message)
    expect(result.config.capBytes).toBe(2 * GIB)
    expect(result.config.targetBytes).toBe(
      Math.floor((2 * GIB * result.config.targetPercent) / 100)
    )
  })

  it('uses the absolute override and never exceeds the filesystem', () => {
    const lower = parse({ BUILD_CACHE_MAX_BYTES: String(5 * GIB) })
    if (!lower.ok) throw new Error(lower.error.message)
    expect(lower.config.capBytes).toBe(5 * GIB)

    const huge = parse({ BUILD_CACHE_MAX_BYTES: String(500 * GIB) })
    if (!huge.ok) throw new Error(huge.error.message)
    expect(huge.config.capBytes).toBe(FILESYSTEM)
  })

  it('supports off and per-project modes', () => {
    const off = parse({ BUILD_CACHE_MODE: 'off' })
    if (!off.ok) throw new Error(off.error.message)
    expect(off.config.enabled).toBe(false)
    expect(off.config.mode).toBe('off')

    const shared = parse({ BUILD_CACHE_MODE: 'shared' })
    expect(shared.ok).toBe(false)
    if (!shared.ok) {
      expect(shared.error.code).toBe('BUILD_CACHE_CONFIG_INVALID')
      expect(shared.error.variable).toBe('BUILD_CACHE_MODE')
    }
  })

  it('accepts explicit values and derives ms durations', () => {
    const result = parse({
      BUILD_CACHE_MODE: 'per-project',
      BUILD_CACHE_MAX_PERCENT: '25',
      BUILD_CACHE_MIN_BYTES: '0',
      BUILD_CACHE_TTL_HOURS: '24',
      BUILD_CACHE_TARGET_PERCENT: '50',
      BUILD_CACHE_PER_OWNER_MAX_BYTES: '1024',
      BUILD_CACHE_PER_OWNER_MAX_ENTRIES: '32',
      BUILD_CACHE_EVICTION_INTERVAL_MS: '5000',
      BUILD_CACHE_WORKER_IDLE_MS: '60000',
    })
    if (!result.ok) throw new Error(result.error.message)
    expect(result.config).toMatchObject({
      maxPercent: 25,
      minBytes: 0,
      ttlHours: 24,
      ttlMs: 24 * 3_600_000,
      targetPercent: 50,
      perOwnerMaxBytes: 1024,
      perOwnerMaxEntries: 32,
      evictionIntervalMs: 5000,
      workerIdleMs: 60_000,
      capBytes: 25 * GIB,
      targetBytes: Math.floor((25 * GIB * 50) / 100),
    })
  })

  it.each([
    ['BUILD_CACHE_MAX_PERCENT', '0'],
    ['BUILD_CACHE_MAX_PERCENT', '101'],
    ['BUILD_CACHE_MAX_PERCENT', '20.5'],
    ['BUILD_CACHE_MAX_PERCENT', ''],
    ['BUILD_CACHE_MAX_BYTES', '-1'],
    ['BUILD_CACHE_MIN_BYTES', 'nope'],
    ['BUILD_CACHE_TTL_HOURS', '0'],
    ['BUILD_CACHE_TARGET_PERCENT', '0'],
    ['BUILD_CACHE_TARGET_PERCENT', '101'],
    ['BUILD_CACHE_PER_OWNER_MAX_BYTES', '-5'],
    ['BUILD_CACHE_PER_OWNER_MAX_ENTRIES', '-1'],
    ['BUILD_CACHE_PER_OWNER_MAX_ENTRIES', '10001'],
    ['BUILD_CACHE_EVICTION_INTERVAL_MS', '10'],
    ['BUILD_CACHE_WORKER_IDLE_MS', '0'],
  ])('rejects %s=%s', (variable, value) => {
    const result = parse({ [variable]: value })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('BUILD_CACHE_CONFIG_INVALID')
      expect(result.error.variable).toBe(variable)
    }
  })

  it('rejects a missing or invalid filesystem size', () => {
    for (const total of [0, -1, Number.NaN, 1.5]) {
      const result = parseBuildCacheConfig({}, total)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.variable).toBe('BUILD_CACHE_FILESYSTEM_TOTAL_BYTES')
    }
  })

  it('never derives a cap above the filesystem even with a giant floor', () => {
    const result = parse({ BUILD_CACHE_MIN_BYTES: String(500 * GIB) })
    if (!result.ok) throw new Error(result.error.message)
    expect(result.config.capBytes).toBe(FILESYSTEM)
  })
})
