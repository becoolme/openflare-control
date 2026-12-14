import { lstat, statfs } from 'node:fs/promises'

/**
 * Filesystem-level free-space counters for the filesystems beneath a set of
 * roots. Unlike a directory walk, these counters charge blocks and inodes
 * held by an unlinked file while a process still has it open.
 *
 * When the roots span several filesystems each free dimension is the minimum
 * across them: a write path is only safe when every backing filesystem is
 * above its floor. No device id or path is included in the result because
 * measurements can influence tenant-visible failures.
 *
 * @typedef {object} FileSystemSpace
 * @property {number} freeBytes minimum bytes available to unprivileged writers
 * @property {number | null} freeInodes minimum free inodes, or null when every filesystem uses dynamic inode allocation
 * @property {number} filesystems number of distinct filesystems sampled
 */

/**
 * Allocation since a baseline sample, derived only from free-space counters.
 * Positive unrelated work is deliberately not subtracted: the counters are
 * filesystem-wide, so the enforcement is conservative when the backing
 * filesystem is shared.
 *
 * @typedef {object} FileSystemSpaceUsage
 * @property {number} usedBytes bytes no longer available since the baseline
 * @property {number | null} usedInodes inodes no longer available since the baseline, or null when inode accounting is unavailable
 */

/**
 * @typedef {'filesystem-bytes' | 'filesystem-entries' | 'filesystem-free-bytes' | 'filesystem-free-entries'} FileSystemSpaceDimension
 */

/** @typedef {{ minFreeBytes: number, minFreeInodes?: number | null }} FileSystemSpaceLimits */

/** @typedef {{ maxBytes: number, maxEntries?: number | null }} FileSystemSpaceUsageLimits */

/**
 * @param {number} value
 * @param {string} field
 * @returns {number}
 */
function safeNonNegative(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`filesystem ${field} is not a non-negative safe integer`)
  }
  return value
}

/**
 * Sample free blocks and inodes for every distinct filesystem containing one
 * of `roots`. Roots on the same filesystem are deduplicated by device id.
 * `bavail` rather than `bfree` is used because the untrusted writer is an
 * unprivileged user and cannot consume blocks reserved for root.
 *
 * Missing or unreadable roots are errors, not zero measurements: this helper
 * is part of a fail-closed enforcement boundary, and a caller must not treat
 * an unmeasurable filesystem as having unlimited space.
 *
 * @param {readonly string[]} roots absolute paths to inspect
 * @returns {Promise<FileSystemSpace>}
 */
export async function sampleFileSystemSpace(roots) {
  let freeBytes = 0
  /** @type {number | null} */
  let freeInodes = null
  let filesystems = 0
  /** @type {Set<number>} */
  const devices = new Set()
  for (const root of roots) {
    const info = await lstat(root)
    if (devices.has(info.dev)) continue
    devices.add(info.dev)
    const stats = await statfs(root)
    const blockBytes = safeNonNegative(
      Number.isSafeInteger(stats.frsize) && stats.frsize > 0 ? stats.frsize : stats.bsize,
      'block size'
    )
    if (blockBytes === 0) throw new Error('filesystem block size is zero')
    const availableBlocks = safeNonNegative(stats.bavail, 'available block count')
    if (availableBlocks > Math.floor(Number.MAX_SAFE_INTEGER / blockBytes)) {
      throw new Error('filesystem available bytes are not a safe integer')
    }
    const available = availableBlocks * blockBytes
    freeBytes = filesystems === 0 ? available : Math.min(freeBytes, available)

    safeNonNegative(stats.files, 'inode count')
    const freeFiles = safeNonNegative(stats.ffree, 'free inode count')
    // Copy-on-write filesystems can report no fixed inode table at all. They
    // do not have a separate inode-exhaustion failure mode, so the byte floor
    // is the meaningful filesystem measurement there.
    if (stats.files !== 0 || stats.ffree !== 0) {
      freeInodes = freeInodes === null ? freeFiles : Math.min(freeInodes, freeFiles)
    }
    filesystems += 1
  }
  if (!Number.isSafeInteger(freeBytes)) {
    throw new Error('filesystem available byte total is not a safe integer')
  }
  return { freeBytes, freeInodes, filesystems }
}

/**
 * Return the filesystem safety dimension exhausted by `space`, if any. A
 * zero-sample result is treated as exhausted rather than as unlimited space.
 *
 * @param {FileSystemSpace} space
 * @param {FileSystemSpaceLimits} limits
 * @returns {FileSystemSpaceDimension | null}
 */
export function fileSystemSpaceExceeded(space, limits) {
  if (
    !Number.isSafeInteger(limits.minFreeBytes) ||
    limits.minFreeBytes < 1 ||
    (limits.minFreeInodes !== undefined &&
      limits.minFreeInodes !== null &&
      (!Number.isSafeInteger(limits.minFreeInodes) || limits.minFreeInodes < 1))
  ) {
    throw new Error('filesystem free-space limits are invalid')
  }
  if (space.filesystems === 0 || space.freeBytes < limits.minFreeBytes) {
    return 'filesystem-free-bytes'
  }
  if (
    limits.minFreeInodes !== undefined &&
    limits.minFreeInodes !== null &&
    space.freeInodes !== null &&
    space.freeInodes < limits.minFreeInodes
  ) {
    return 'filesystem-free-entries'
  }
  return null
}

/**
 * Stateful high-watermark usage tracker for one enforcement window. If
 * unrelated work frees space while the writer runs, that free space must not
 * become extra budget for the writer. The tracker therefore measures from the
 * highest free-space watermark observed since the trusted baseline. This is
 * intentionally conservative on a shared filesystem: later consumption is
 * charged even when some of it belonged to unrelated work.
 */
export class FileSystemSpaceUsageTracker {
  /** @param {FileSystemSpace} baseline */
  constructor(baseline) {
    if (baseline.filesystems !== 1) {
      throw new Error('filesystem usage deltas require exactly one backing filesystem')
    }
    this.peakFreeBytes = baseline.freeBytes
    this.peakFreeInodes = baseline.freeInodes
  }

  /**
   * @param {FileSystemSpace} current
   * @returns {FileSystemSpaceUsage}
   */
  observe(current) {
    if (current.filesystems !== 1) {
      throw new Error('filesystem usage deltas require exactly one backing filesystem')
    }
    this.peakFreeBytes = Math.max(this.peakFreeBytes, current.freeBytes)
    if (this.peakFreeInodes !== null && current.freeInodes !== null) {
      this.peakFreeInodes = Math.max(this.peakFreeInodes, current.freeInodes)
    } else {
      this.peakFreeInodes = null
    }
    return {
      usedBytes: Math.max(0, this.peakFreeBytes - current.freeBytes),
      usedInodes:
        this.peakFreeInodes === null || current.freeInodes === null
          ? null
          : Math.max(0, this.peakFreeInodes - current.freeInodes),
    }
  }
}

/**
 * Return the filesystem-accounted usage dimension that crossed its budget.
 *
 * @param {FileSystemSpaceUsage} usage
 * @param {FileSystemSpaceUsageLimits} limits
 * @returns {FileSystemSpaceDimension | null}
 */
export function fileSystemSpaceUsageExceeded(usage, limits) {
  if (
    !Number.isSafeInteger(limits.maxBytes) ||
    limits.maxBytes < 1 ||
    (limits.maxEntries !== undefined &&
      limits.maxEntries !== null &&
      (!Number.isSafeInteger(limits.maxEntries) || limits.maxEntries < 1))
  ) {
    throw new Error('filesystem usage limits are invalid')
  }
  if (usage.usedBytes > limits.maxBytes) return 'filesystem-bytes'
  if (
    limits.maxEntries !== undefined &&
    limits.maxEntries !== null &&
    usage.usedInodes !== null &&
    usage.usedInodes > limits.maxEntries
  ) {
    return 'filesystem-entries'
  }
  return null
}

/**
 * Resolve after `ms`, or as soon as `signal` aborts.
 *
 * @param {number} ms
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

/** Default filesystem sampling period while an untrusted build runs. */
export const FILESYSTEM_MONITOR_INTERVAL_MS = 1000

/**
 * Poll filesystem counters while an untrusted build runs. The first breach
 * calls `onExceeded` exactly once and stops sampling; callers read the
 * recorded state after stopping. Measurement errors are terminal as well: a
 * runner that cannot prove headroom must not continue the untrusted write.
 *
 * `limits` are absolute free-space floors. When `baseline` and `usageLimits`
 * are present, allocation since that baseline is also enforced, which is the
 * part that counts space hidden from a directory walk by an unlinked open
 * file. The watcher deliberately keeps both checks: the delta enforces the
 * configured write budget on a quiet filesystem, while the floor still bounds
 * the host impact when unrelated work makes filesystem-wide attribution
 * noisy.
 */
export class FileSystemSpaceWatcher {
  /**
   * @param {{ roots: readonly string[], limits: FileSystemSpaceLimits, baseline?: FileSystemSpace | null, usageLimits?: FileSystemSpaceUsageLimits | null, intervalMs?: number, sample?: typeof sampleFileSystemSpace, onExceeded?: (dimension: FileSystemSpaceDimension | null) => Promise<void> | void }} options
   */
  constructor(options) {
    this.roots = options.roots
    this.limits = options.limits
    this.usageTracker =
      options.baseline === undefined || options.baseline === null
        ? null
        : new FileSystemSpaceUsageTracker(options.baseline)
    this.usageLimits = options.usageLimits ?? null
    this.intervalMs = options.intervalMs ?? FILESYSTEM_MONITOR_INTERVAL_MS
    this.sample = options.sample ?? sampleFileSystemSpace
    this.onExceeded = options.onExceeded
    /** @type {FileSystemSpaceDimension | null} */
    this.breach = null
    /** @type {FileSystemSpaceUsage | null} */
    this.usage = null
    /** @type {unknown} */
    this.measurementError = null
    /** @type {unknown} */
    this.actionError = null
    this.stopped = false
    this.controller = new AbortController()
    /** @type {Promise<void> | null} */
    this.finished = null
  }

  /** @returns {this} */
  start() {
    const signal = this.controller.signal
    this.finished = (async () => {
      while (true) {
        await delay(this.intervalMs, signal)
        if (this.stopped) return
        try {
          const space = await this.sample(this.roots)
          let breach = fileSystemSpaceExceeded(space, this.limits)
          if (breach === null && this.usageTracker !== null && this.usageLimits !== null) {
            const usage = this.usageTracker.observe(space)
            this.usage = usage
            breach = fileSystemSpaceUsageExceeded(usage, this.usageLimits)
          }
          if (this.stopped) return
          if (breach !== null) {
            this.breach = breach
            await this.notifyExceeded(breach)
            return
          }
        } catch (error) {
          if (this.stopped) return
          this.measurementError = error
          await this.notifyExceeded(null)
          return
        }
      }
    })()
    return this
  }

  /** @param {FileSystemSpaceDimension | null} dimension */
  async notifyExceeded(dimension) {
    try {
      await this.onExceeded?.(dimension)
    } catch (error) {
      // Stopping the writer is best effort. Record a failure separately from
      // measurement: when the writer cannot be stopped the caller must not
      // report the simpler budget breach as though enforcement had succeeded.
      this.actionError = this.actionError ?? error
    }
  }

  /**
   * Stop sampling and wait for any in-flight measurement. No `onExceeded`
   * call is made after stop begins: the caller's final measurement owns that
   * decision once the writer has exited.
   */
  async stop() {
    this.stopped = true
    this.controller.abort()
    await this.finished
    return {
      breach: this.breach,
      usage: this.usage,
      measurementError: this.measurementError,
      actionError: this.actionError,
    }
  }
}
