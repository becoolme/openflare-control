/**
 * Process-wide concurrency gate for container-upload detection previews.
 *
 * A preview streams a stored gzip tar through gunzip on the plane: the
 * compressed upload is capped at the configured upload size, but its
 * decompressed form may expand to the detector's 1 GiB cap, so one small
 * highly-compressible context can keep a libuv threadpool worker and a CPU
 * busy for as long as the decompression takes. Without a bound, N parallel
 * previews of the same stored object (which lives for the upload TTL) would
 * multiply that work without limit and starve every other tenant sharing the
 * plane process.
 *
 * This gate bounds that directly, in the style of the MCP sandbox limiter
 * and the TLS probe limiter:
 *
 * - a process-wide cap bounds total inflation work in this process;
 * - a per-principal cap keeps one credential (operator token, API key and
 *   member identity are distinguished by `opSubmitter`) from taking every
 *   process-wide slot;
 * - a per-team cap keeps one team — including one rotating through several
 *   of its own keys — from monopolising the slots either;
 * - admission is a synchronous try-acquire: an interactive preview refuses
 *   immediately (the handler answers 429) instead of queueing HTTP handlers
 *   behind CPU-bound work.
 *
 * The counts live in this closure, so a limiter built per route registration
 * bounds that registration's app; the plane process registers the routes
 * once, which makes the bound process-wide there.
 */

/** Concurrent detection previews one process may run. Four matches the MCP
 * sandbox and TLS probe defaults. */
export const DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT = 4

/** Concurrent detection previews per authenticated principal. */
export const DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_PRINCIPAL = 2

/** Concurrent detection previews per team. */
export const DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_TEAM = 2

/** Deadline for one detection preview, in milliseconds. The preview is
 * advisory and interactive, so it gets far less than a build-context fetch;
 * 30 seconds still leaves a right-sized context ample time on a loaded
 * plane while keeping one inflation from occupying a slot indefinitely. */
export const DEFAULT_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS = 30_000

/** Longest deadline the preview accepts, in milliseconds — above this a
 * misconfigured value would silently turn the bound into a no-op. */
export const MAX_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS = 3_600_000

export interface ContainerUploadDetectionLimiterOptions {
  /** Process-wide concurrent preview cap (default 4). */
  maxConcurrent?: number
  /** Concurrent previews per authenticated principal (default 2). */
  maxPerPrincipal?: number
  /** Concurrent previews per team (default 2). */
  maxPerTeam?: number
}

export interface ContainerUploadDetectionLease {
  /** Give the slot back. Releasing more than once is a no-op, so callers can
   * release from a `finally` without tracking whether a path already did. */
  release(): void
}

export interface ContainerUploadDetectionLimiter {
  readonly maxConcurrent: number
  readonly maxPerPrincipal: number
  readonly maxPerTeam: number
  /** Running previews across every principal and team. */
  readonly running: number
  /** Take a slot for `principal` in `team`, or return null when any of the
   * process-wide, per-principal or per-team caps is already full. Never
   * waits: the caller refuses the request instead of queueing it. */
  tryAcquire(input: { principal: string; team: string }): ContainerUploadDetectionLease | null
}

function limit(name: string, value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > 128) {
    throw new Error(
      `container upload detection limiter ${name} must be an integer between 1 and 128`
    )
  }
  return resolved
}

export function createContainerUploadDetectionLimiter(
  options: ContainerUploadDetectionLimiterOptions = {}
): ContainerUploadDetectionLimiter {
  const maxConcurrent = limit(
    'maxConcurrent',
    options.maxConcurrent,
    DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT
  )
  const maxPerPrincipal = limit(
    'maxPerPrincipal',
    options.maxPerPrincipal,
    DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_PRINCIPAL
  )
  const maxPerTeam = limit(
    'maxPerTeam',
    options.maxPerTeam,
    DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_TEAM
  )
  if (maxPerPrincipal > maxConcurrent) {
    throw new Error(
      'container upload detection limiter maxPerPrincipal must not exceed maxConcurrent'
    )
  }
  if (maxPerTeam > maxConcurrent) {
    throw new Error('container upload detection limiter maxPerTeam must not exceed maxConcurrent')
  }

  let running = 0
  const runningPerPrincipal = new Map<string, number>()
  const runningPerTeam = new Map<string, number>()

  const charge = (counts: Map<string, number>, key: string): void => {
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const discharge = (counts: Map<string, number>, key: string): void => {
    const next = (counts.get(key) ?? 1) - 1
    if (next <= 0) counts.delete(key)
    else counts.set(key, next)
  }

  return {
    maxConcurrent,
    maxPerPrincipal,
    maxPerTeam,
    get running() {
      return running
    },
    tryAcquire({ principal, team }) {
      if (running >= maxConcurrent) return null
      if ((runningPerPrincipal.get(principal) ?? 0) >= maxPerPrincipal) return null
      if ((runningPerTeam.get(team) ?? 0) >= maxPerTeam) return null
      running += 1
      charge(runningPerPrincipal, principal)
      charge(runningPerTeam, team)
      let released = false
      return {
        release() {
          if (released) return
          released = true
          running -= 1
          discharge(runningPerPrincipal, principal)
          discharge(runningPerTeam, team)
        },
      }
    },
  }
}

/** Validate a configured preview deadline once, at wiring time, so a bad
 * value fails startup instead of silently disabling the bound per request. */
export function assertContainerUploadDetectionTimeoutMs(timeoutMs: number): void {
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS
  ) {
    throw new Error(
      `container upload detection timeout must be an integer between 1 and ${MAX_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS}`
    )
  }
}
