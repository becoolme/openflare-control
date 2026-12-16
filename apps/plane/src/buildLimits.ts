/**
 * Per-build sandbox limits (docs/image-build-pipeline.md §5.2, §13.2).
 *
 * The documented defaults are the platform policy. Operators may lower a
 * limit for a deployment, never raise it, so each hard upper bound equals the
 * default. The plane validates the values at startup and sends them in the
 * claim `limits` block; the runner refuses a claim whose limits are missing or
 * outside the same bounds.
 */

export interface BuildLimits {
  /** CPU cores for the BuildKit container cgroup. */
  cpuCores: number
  /** Memory cap in MiB. */
  memoryMb: number
  /** Process/thread cap for the BuildKit container cgroup. */
  pidsLimit: number
  /** Scratch disk cap in MiB. */
  diskMb: number
  /** Wall-clock cap; the runner kills the build at the deadline. */
  timeoutMs: number
  /** Captured stdout/stderr cap per stage. */
  outputLimitBytes: number
  /** Largest image accepted after the push. */
  maxImageBytes: number
}

/** Wire shape in the claim payload (§4.2). */
export interface BuildClaimLimits {
  cpus: string
  memory: string
  pidsLimit: number
  diskMb: number
  timeoutMs: number
  outputLimitBytes: number
  maxImageBytes: number
}

export const DEFAULT_BUILD_LIMITS: BuildLimits = {
  cpuCores: 2,
  memoryMb: 2048,
  pidsLimit: 512,
  diskMb: 10_240,
  timeoutMs: 20 * 60_000,
  outputLimitBytes: 2 * 1024 * 1024,
  maxImageBytes: 5 * 1024 * 1024 * 1024,
}

export const BUILD_LIMIT_BOUNDS = {
  cpuCores: { env: 'PLANE_BUILD_CPU', min: 1, max: DEFAULT_BUILD_LIMITS.cpuCores },
  memoryMb: { env: 'PLANE_BUILD_MEMORY_MB', min: 256, max: DEFAULT_BUILD_LIMITS.memoryMb },
  pidsLimit: { env: 'PLANE_BUILD_PIDS_LIMIT', min: 64, max: DEFAULT_BUILD_LIMITS.pidsLimit },
  diskMb: { env: 'PLANE_BUILD_DISK_MB', min: 1024, max: DEFAULT_BUILD_LIMITS.diskMb },
  timeoutMs: { env: 'PLANE_BUILD_TIMEOUT_MS', min: 60_000, max: DEFAULT_BUILD_LIMITS.timeoutMs },
  outputLimitBytes: {
    env: 'PLANE_BUILD_OUTPUT_LIMIT_BYTES',
    min: 64 * 1024,
    max: DEFAULT_BUILD_LIMITS.outputLimitBytes,
  },
  maxImageBytes: {
    env: 'PLANE_BUILD_MAX_IMAGE_BYTES',
    min: 64 * 1024 * 1024,
    max: DEFAULT_BUILD_LIMITS.maxImageBytes,
  },
} as const satisfies Record<keyof BuildLimits, { env: string; min: number; max: number }>

function limitEnv(env: Record<string, string | undefined>, key: keyof BuildLimits): number {
  const { env: name, min, max } = BUILD_LIMIT_BOUNDS[key]
  const raw = env[name]
  const value = raw === undefined || raw.trim() === '' ? DEFAULT_BUILD_LIMITS[key] : Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

/** Parse and validate the operator overrides before the plane starts serving. */
export function parseBuildLimits(env: Record<string, string | undefined>): BuildLimits {
  return {
    cpuCores: limitEnv(env, 'cpuCores'),
    memoryMb: limitEnv(env, 'memoryMb'),
    pidsLimit: limitEnv(env, 'pidsLimit'),
    diskMb: limitEnv(env, 'diskMb'),
    timeoutMs: limitEnv(env, 'timeoutMs'),
    outputLimitBytes: limitEnv(env, 'outputLimitBytes'),
    maxImageBytes: limitEnv(env, 'maxImageBytes'),
  }
}

function memoryWire(memoryMb: number): string {
  return memoryMb % 1024 === 0 ? `${memoryMb / 1024}g` : `${memoryMb}m`
}

/** The runner-facing claim block; no repository or credential is included. */
export function buildClaimLimits(limits: BuildLimits): BuildClaimLimits {
  return {
    cpus: String(limits.cpuCores),
    memory: memoryWire(limits.memoryMb),
    pidsLimit: limits.pidsLimit,
    diskMb: limits.diskMb,
    timeoutMs: limits.timeoutMs,
    outputLimitBytes: limits.outputLimitBytes,
    maxImageBytes: limits.maxImageBytes,
  }
}
