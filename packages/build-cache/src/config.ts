import type { BuildCacheConfig, BuildCacheConfigResult, BuildCacheMode } from './types.js'

export const BUILD_CACHE_CONFIG_DEFAULTS = {
  mode: 'per-project',
  maxPercent: 20,
  maxBytes: 0,
  minBytes: 2 * 1024 ** 3,
  ttlHours: 168,
  targetPercent: 90,
  perOwnerMaxBytes: 0,
  // Every distinct cache identity a tenant can retain costs a metadata read
  // on each later build for the whole shared runner, and byte-based eviction
  // never selects these tiny files. Keep the per-owner identity count finite
  // by default so TTL alone never bounds it.
  perOwnerMaxEntries: 64,
  evictionIntervalMs: 900_000,
  workerIdleMs: 600_000,
} as const

export const BUILD_CACHE_CONFIG_LIMITS = {
  maxPercent: 100,
  ttlHours: 24 * 365,
  perOwnerMaxEntries: 10_000,
  evictionIntervalMs: { min: 1_000, max: 86_400_000 },
  workerIdleMs: { min: 1_000, max: 86_400_000 },
} as const

type Env = Readonly<Record<string, string | undefined>>

interface IntegerRule {
  readonly min: number
  readonly max: number
}

function failure(variable: string | null, message: string): BuildCacheConfigResult {
  return {
    ok: false,
    error: { code: 'BUILD_CACHE_CONFIG_INVALID', variable, message },
  }
}

function readInteger(
  env: Env,
  variable: string,
  fallback: number,
  rule: IntegerRule
):
  { readonly ok: true; readonly value: number } | { readonly ok: false; readonly message: string } {
  const raw = env[variable]
  if (raw === undefined) return { ok: true, value: fallback }
  if (raw.trim().length === 0) return { ok: false, message: `${variable} must not be empty` }
  if (!/^[0-9]+$/.test(raw.trim()))
    return { ok: false, message: `${variable} must be a non-negative integer` }
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < rule.min || value > rule.max)
    return {
      ok: false,
      message: `${variable} must be an integer between ${rule.min} and ${rule.max}`,
    }
  return { ok: true, value }
}

function readMode(env: Env):
  | { readonly ok: true; readonly value: BuildCacheMode }
  | {
      readonly ok: false
      readonly message: string
    } {
  const raw = env.BUILD_CACHE_MODE
  if (raw === undefined) return { ok: true, value: BUILD_CACHE_CONFIG_DEFAULTS.mode }
  if (raw === 'off' || raw === 'per-project') return { ok: true, value: raw }
  return { ok: false, message: 'BUILD_CACHE_MODE must be "off" or "per-project"' }
}

/**
 * Parse the documented `BUILD_CACHE_*` settings and derive the effective cap
 * from the filesystem that contains the cache root.
 *
 * A misconfiguration fails closed with a typed error instead of silently
 * allowing unbounded growth. The cap is never larger than the filesystem.
 */
export function parseBuildCacheConfig(
  env: Env,
  filesystemTotalBytes: number
): BuildCacheConfigResult {
  if (!Number.isSafeInteger(filesystemTotalBytes) || filesystemTotalBytes <= 0)
    return failure(
      'BUILD_CACHE_FILESYSTEM_TOTAL_BYTES',
      'filesystemTotalBytes must be a positive safe integer'
    )

  const mode = readMode(env)
  if (!mode.ok) return failure('BUILD_CACHE_MODE', mode.message)

  const maxPercent = readInteger(
    env,
    'BUILD_CACHE_MAX_PERCENT',
    BUILD_CACHE_CONFIG_DEFAULTS.maxPercent,
    {
      min: 1,
      max: BUILD_CACHE_CONFIG_LIMITS.maxPercent,
    }
  )
  if (!maxPercent.ok) return failure('BUILD_CACHE_MAX_PERCENT', maxPercent.message)

  const maxBytes = readInteger(env, 'BUILD_CACHE_MAX_BYTES', BUILD_CACHE_CONFIG_DEFAULTS.maxBytes, {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  })
  if (!maxBytes.ok) return failure('BUILD_CACHE_MAX_BYTES', maxBytes.message)

  const minBytes = readInteger(env, 'BUILD_CACHE_MIN_BYTES', BUILD_CACHE_CONFIG_DEFAULTS.minBytes, {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  })
  if (!minBytes.ok) return failure('BUILD_CACHE_MIN_BYTES', minBytes.message)

  const ttlHours = readInteger(env, 'BUILD_CACHE_TTL_HOURS', BUILD_CACHE_CONFIG_DEFAULTS.ttlHours, {
    min: 1,
    max: BUILD_CACHE_CONFIG_LIMITS.ttlHours,
  })
  if (!ttlHours.ok) return failure('BUILD_CACHE_TTL_HOURS', ttlHours.message)

  const targetPercent = readInteger(
    env,
    'BUILD_CACHE_TARGET_PERCENT',
    BUILD_CACHE_CONFIG_DEFAULTS.targetPercent,
    { min: 1, max: 100 }
  )
  if (!targetPercent.ok) return failure('BUILD_CACHE_TARGET_PERCENT', targetPercent.message)

  const perOwnerMaxBytes = readInteger(
    env,
    'BUILD_CACHE_PER_OWNER_MAX_BYTES',
    BUILD_CACHE_CONFIG_DEFAULTS.perOwnerMaxBytes,
    { min: 0, max: Number.MAX_SAFE_INTEGER }
  )
  if (!perOwnerMaxBytes.ok)
    return failure('BUILD_CACHE_PER_OWNER_MAX_BYTES', perOwnerMaxBytes.message)

  const perOwnerMaxEntries = readInteger(
    env,
    'BUILD_CACHE_PER_OWNER_MAX_ENTRIES',
    BUILD_CACHE_CONFIG_DEFAULTS.perOwnerMaxEntries,
    { min: 0, max: BUILD_CACHE_CONFIG_LIMITS.perOwnerMaxEntries }
  )
  if (!perOwnerMaxEntries.ok)
    return failure('BUILD_CACHE_PER_OWNER_MAX_ENTRIES', perOwnerMaxEntries.message)

  const evictionIntervalMs = readInteger(
    env,
    'BUILD_CACHE_EVICTION_INTERVAL_MS',
    BUILD_CACHE_CONFIG_DEFAULTS.evictionIntervalMs,
    {
      min: BUILD_CACHE_CONFIG_LIMITS.evictionIntervalMs.min,
      max: BUILD_CACHE_CONFIG_LIMITS.evictionIntervalMs.max,
    }
  )
  if (!evictionIntervalMs.ok)
    return failure('BUILD_CACHE_EVICTION_INTERVAL_MS', evictionIntervalMs.message)

  const workerIdleMs = readInteger(
    env,
    'BUILD_CACHE_WORKER_IDLE_MS',
    BUILD_CACHE_CONFIG_DEFAULTS.workerIdleMs,
    {
      min: BUILD_CACHE_CONFIG_LIMITS.workerIdleMs.min,
      max: BUILD_CACHE_CONFIG_LIMITS.workerIdleMs.max,
    }
  )
  if (!workerIdleMs.ok) return failure('BUILD_CACHE_WORKER_IDLE_MS', workerIdleMs.message)

  const percentCap = Math.floor((filesystemTotalBytes * maxPercent.value) / 100)
  const requestedCap = maxBytes.value > 0 ? maxBytes.value : Math.max(minBytes.value, percentCap)
  const capBytes = Math.min(Math.max(requestedCap, 0), filesystemTotalBytes)
  const targetBytes = Math.floor((capBytes * targetPercent.value) / 100)

  const config: BuildCacheConfig = {
    mode: mode.value,
    enabled: mode.value !== 'off',
    maxPercent: maxPercent.value,
    maxBytes: maxBytes.value,
    minBytes: minBytes.value,
    ttlHours: ttlHours.value,
    ttlMs: ttlHours.value * 3_600_000,
    targetPercent: targetPercent.value,
    perOwnerMaxBytes: perOwnerMaxBytes.value,
    perOwnerMaxEntries: perOwnerMaxEntries.value,
    evictionIntervalMs: evictionIntervalMs.value,
    workerIdleMs: workerIdleMs.value,
    filesystemTotalBytes,
    capBytes,
    targetBytes,
  }

  return { ok: true, config }
}
