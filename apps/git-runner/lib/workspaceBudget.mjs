import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { RunnerError } from 'openflare-runner-core'

/**
 * Per-job disk budget for the directories an untrusted build can write.
 *
 * `dockerBuild.mjs` bind-mounts the job repo and artifact directories
 * read-write into the build container. Docker bind mounts have no filesystem
 * quota of their own, so a hostile install/build command can otherwise fill
 * the shared runner filesystem and stop deployments for every tenant on that
 * runner. The executor measures these roots before, during and after the
 * container runs and aborts the job when either the byte or entry budget is
 * crossed.
 *
 * A build runs concurrently with the measurement, so this is a bounded
 * overshoot control rather than an atomic quota: sampling stops a flood close
 * to the configured budget, and the final measurement after the container
 * exits rejects any allocation the sampler missed. The build script also
 * applies a per-file `RLIMIT_FSIZE` hard limit, so the single-file flood that
 * the finding describes is stopped by the kernel before the next sample.
 */

/** @typedef {{ maxBytes: number, maxEntries: number }} WorkspaceBudgetLimits */

/**
 * @typedef {object} WorkspaceUsage
 * @property {number} bytes apparent or allocated bytes, whichever is larger
 * @property {number} entries directory entries seen (files, directories, links)
 * @property {'bytes' | 'entries' | null} exceeded dimension that crossed first
 */

/** Default sampling period while an untrusted container runs. */
export const WORKSPACE_MONITOR_INTERVAL_MS = 1000

/**
 * Default byte budget for one job workspace. Generous for a typical worker
 * build; operators may raise it for a large monorepo.
 */
export const DEFAULT_WORKSPACE_LIMIT_BYTES = 2 * 1024 * 1024 * 1024

/**
 * Default entry budget for one job workspace. Bounds inode exhaustion, which
 * drains the runner filesystem as effectively as writing bytes.
 */
export const DEFAULT_WORKSPACE_LIMIT_ENTRIES = 250_000

/** @param {unknown} error */
function isMissingPath(error) {
  if (!(error instanceof Error)) return false
  const code = /** @type {{ code?: unknown }} */ (error).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/**
 * Walk the job-owned roots without following symlinks and aggregate their
 * usage. Each entry counts once, so hard links cannot hide inode pressure;
 * each file counts `max(apparent size, allocated blocks)`, so a sparse file
 * cannot hide the bytes it would consume once read. Missing paths are treated
 * as empty because a concurrent cleanup may remove a subtree mid-walk.
 *
 * The walk returns as soon as a budget is crossed so a hostile tree cannot
 * turn the measurement itself into the denial of service.
 *
 * @param {readonly string[]} roots absolute paths owned by the job
 * @param {WorkspaceBudgetLimits} limits
 * @returns {Promise<WorkspaceUsage>}
 */
export async function measureWorkspaceUsage(roots, limits) {
  let bytes = 0
  let entries = 0
  /** @type {string[]} */
  const pending = [...roots]
  while (pending.length > 0) {
    const dir = /** @type {string} */ (pending.pop())
    /** @type {string[]} */
    let names
    try {
      names = await readdir(dir)
    } catch (error) {
      if (isMissingPath(error)) continue
      throw error
    }
    for (const name of names) {
      entries += 1
      if (entries > limits.maxEntries) return { bytes, entries, exceeded: 'entries' }
      const path = join(dir, name)
      /** @type {Awaited<ReturnType<typeof lstat>>} */
      let info
      try {
        info = await lstat(path)
      } catch (error) {
        if (isMissingPath(error)) continue
        throw error
      }
      // `lstat` never follows a symlink, so this only descends real
      // directories. A repository symlink cannot redirect the walk at a host
      // directory outside the job workspace.
      if (info.isDirectory()) {
        pending.push(path)
        continue
      }
      if (!info.isFile()) continue
      const allocated = info.blocks * 512
      bytes += Math.max(info.size, Number.isFinite(allocated) ? allocated : 0)
      if (bytes > limits.maxBytes) return { bytes, entries, exceeded: 'bytes' }
    }
  }
  return { bytes, entries, exceeded: null }
}

/**
 * Typed terminal failure for a budget breach. The message and metadata carry
 * only aggregate numbers: never workspace paths, which are host details.
 *
 * @param {WorkspaceUsage} usage
 * @param {WorkspaceBudgetLimits} limits
 * @returns {RunnerError}
 */
export function workspaceBudgetFailure(usage, limits) {
  const dimension = usage.exceeded === 'entries' ? 'entry' : 'byte'
  return new RunnerError(
    'BUILD_LIMIT_EXCEEDED',
    `build workspace exceeded its ${dimension} budget (${usage.bytes} of ${limits.maxBytes} bytes, ${usage.entries} of ${limits.maxEntries} entries); the untrusted build was stopped before it could fill the runner filesystem`,
    {
      step: 'build',
      metadata: {
        workspaceBudget: {
          dimension: usage.exceeded,
          bytes: usage.bytes,
          entries: usage.entries,
          maxBytes: limits.maxBytes,
          maxEntries: limits.maxEntries,
        },
      },
    }
  )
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

/**
 * Sample the job workspace while the untrusted container runs. The first
 * breach calls `onExceeded` exactly once (the executor kills the container)
 * and stops sampling; callers read the recorded state after stopping.
 */
export class WorkspaceBudgetWatcher {
  /**
   * @param {{ roots: readonly string[], limits: WorkspaceBudgetLimits, intervalMs?: number, measure?: typeof measureWorkspaceUsage, onExceeded?: (usage: WorkspaceUsage | null) => Promise<void> | void }} options
   */
  constructor(options) {
    this.roots = options.roots
    this.limits = options.limits
    this.intervalMs = options.intervalMs ?? WORKSPACE_MONITOR_INTERVAL_MS
    this.measure = options.measure ?? measureWorkspaceUsage
    this.onExceeded = options.onExceeded
    /** @type {WorkspaceUsage | null} */
    this.breach = null
    /** @type {unknown} */
    this.measurementError = null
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
        /** @type {WorkspaceUsage} */
        let usage
        try {
          usage = await this.measure(this.roots, this.limits)
        } catch (error) {
          if (this.stopped) return
          this.measurementError = error
          await this.notifyExceeded(null)
          return
        }
        if (this.stopped) return
        if (usage.exceeded) {
          this.breach = usage
          await this.notifyExceeded(usage)
          return
        }
      }
    })()
    return this
  }

  /** @param {WorkspaceUsage | null} usage */
  async notifyExceeded(usage) {
    try {
      await this.onExceeded?.(usage)
    } catch (error) {
      // The container kill is best effort. Cleanup still runs and the final
      // measurement still decides the failure, so a kill error is not lost
      // work; record it for the executor's diagnostics.
      this.measurementError = this.measurementError ?? error
    }
  }

  /**
   * Stop sampling and wait for any in-flight measurement. No `onExceeded`
   * call is made after stop begins: the caller's final measurement owns that
   * decision once the container has exited.
   */
  async stop() {
    this.stopped = true
    this.controller.abort()
    await this.finished
    return {
      breach: this.breach,
      measurementError: this.measurementError,
    }
  }
}
