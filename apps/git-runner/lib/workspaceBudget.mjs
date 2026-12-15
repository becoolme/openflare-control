import { lstat, opendir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  fileSystemSpaceExceeded,
  fileSystemSpaceUsageExceeded,
  RunnerError,
} from 'openflare-runner-core'

/**
 * Per-job disk budget for the directories an untrusted checkout or build can
 * write.
 *
 * Build: the production build boundary is a sized per-job Docker tmpfs
 * volume, so the kernel, not these helpers, stops untrusted build writes at
 * the configured byte and inode limits, including bytes held open through an
 * unlinked file. Visible measurement still runs before the build starts so an
 * already-oversized checkout never consumes Docker resources, and the
 * artifact scanner applies the same apparent-or-allocated byte rule before a
 * sparse artifact is materialised on the host. The build script also applies
 * a per-file `RLIMIT_FSIZE` hard limit.
 *
 * Clone: `gitClone.mjs` lets host git write only the job repo and home
 * directories. Plain host directories have no filesystem quota of their own,
 * so the executor measures these roots before, during and after git runs and
 * aborts the job when either the byte or entry budget is crossed. Git runs
 * concurrently with the measurement, so this is a bounded overshoot control
 * rather than an atomic quota: sampling stops a flood close to the configured
 * budget, and the final measurement after git exits rejects any allocation
 * the sampler missed. The directory measurement is paired with
 * filesystem-level allocation deltas since the job baseline and with free
 * block and inode floors. The baseline's visible usage is charged against the
 * same total budget, since those files can also be unlinked while held open.
 * Kernel counters still charge space held through an unlinked open file,
 * which a directory walk cannot see. Filesystem counters are shared rather
 * than per-job, so unrelated writes during the same window are a conservative
 * failure rather than precise attribution; the free-space floor remains the
 * host backstop when unrelated frees move the counters in the other direction.
 */

/** @typedef {{ maxBytes: number, maxEntries: number }} WorkspaceBudgetLimits */

/**
 * @typedef {object} WorkspaceUsage
 * @property {number} bytes apparent or allocated bytes, whichever is larger
 * @property {number} entries directory entries seen (files, directories, links)
 * @property {number} [filesystemBytes] net filesystem-accounted workspace bytes at the sample, including the baseline visible charge
 * @property {number | null} [filesystemEntries] net filesystem-accounted workspace inodes at the sample, including the baseline visible charge
 * @property {'bytes' | 'entries' | import('openflare-runner-core').FileSystemSpaceDimension | null} exceeded dimension that crossed first
 */

/** Default sampling period while an untrusted writer runs. */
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
 * turn the measurement itself into the denial of service. Directories are
 * streamed with `opendir` and counted as entries arrive, so one directory
 * holding millions of names trips the entry budget without ever
 * materialising the full name list in runner memory.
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
    /** @type {Awaited<ReturnType<typeof opendir>>} */
    let handle
    try {
      handle = await opendir(dir)
    } catch (error) {
      if (isMissingPath(error)) continue
      throw error
    }
    try {
      while (true) {
        const entry = await handle.read()
        if (entry === null) break
        entries += 1
        if (entries > limits.maxEntries) return { bytes, entries, exceeded: 'entries' }
        const path = join(dir, entry.name)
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
    } catch (error) {
      // A directory removed mid-stream reports through the read; treat the
      // remainder as gone, exactly like a missing root above.
      if (!isMissingPath(error)) throw error
    } finally {
      try {
        await handle.close()
      } catch {
        // Closing an already-finished stream must never mask the result.
      }
    }
  }
  return { bytes, entries, exceeded: null }
}

/**
 * Combine one visible workspace measurement with filesystem-level counters.
 * The walker must run before the filesystem sample in the caller: a file
 * created, unlinked and kept open during the walk is still charged in the
 * later kernel counters. Two filesystem checks then apply:
 *
 * - net allocation since the job baseline, plus the baseline's
 *   visible workspace usage, must stay within the configured byte and entry
 *   budgets. The baseline charge is an upper bound on pre-existing files that
 *   the writer later unlinks while keeping open; new writes are not counted
 *   twice because the visible walk is not added here.
 * - free space must also stay above those budget-sized floors, bounding the
 *   host impact even when unrelated filesystem noise makes the delta
 *   attribution conservative.
 *
 * The counters are filesystem-wide, so positive unrelated writes can fail a
 * job closed. The security boundary deliberately prefers that conservative
 * failure over missing allocation a directory walk cannot see.
 *
 * @param {WorkspaceUsage} visible current visible measurement
 * @param {import('openflare-runner-core').FileSystemSpaceUsage} filesystemUsage net filesystem allocation at this sample
 * @param {import('openflare-runner-core').FileSystemSpace} filesystem current filesystem free-space measurement
 * @param {WorkspaceBudgetLimits} limits
 * @param {{ bytes: number, entries: number } | null} [baselineVisible] visible usage when the filesystem baseline was taken
 * @returns {WorkspaceUsage}
 */
export function workspaceUsageWithFileSystemSpace(
  visible,
  filesystemUsage,
  filesystem,
  limits,
  baselineVisible = null
) {
  const baselineBytes = baselineVisible?.bytes ?? 0
  const baselineEntries = baselineVisible?.entries ?? 0
  const accountedUsage = {
    usedBytes: filesystemUsage.usedBytes + baselineBytes,
    usedInodes:
      filesystemUsage.usedInodes === null ? null : filesystemUsage.usedInodes + baselineEntries,
  }
  const usageBreach = fileSystemSpaceUsageExceeded(accountedUsage, {
    maxBytes: limits.maxBytes,
    maxEntries: limits.maxEntries,
  })
  const floorBreach = fileSystemSpaceExceeded(filesystem, {
    minFreeBytes: limits.maxBytes,
    minFreeInodes: limits.maxEntries,
  })
  return {
    bytes: visible.bytes,
    entries: visible.entries,
    filesystemBytes: accountedUsage.usedBytes,
    filesystemEntries: accountedUsage.usedInodes,
    exceeded: visible.exceeded ?? usageBreach ?? floorBreach,
  }
}

/**
 * Typed terminal failure for a budget breach. The message and metadata carry
 * only aggregate numbers: never workspace paths, which are host details.
 *
 * @param {WorkspaceUsage} usage
 * @param {WorkspaceBudgetLimits} limits
 * @param {{ code?: string, step?: string, workspace?: string, writer?: string }} [options]
 * @returns {RunnerError}
 */
export function workspaceBudgetFailure(usage, limits, options = {}) {
  const workspace = options.workspace ?? 'build workspace'
  const writer = options.writer ?? 'the untrusted build'
  const filesystemUsageDimension =
    usage.exceeded === 'filesystem-bytes' || usage.exceeded === 'filesystem-entries'
  const filesystemFloorDimension =
    usage.exceeded === 'filesystem-free-bytes' || usage.exceeded === 'filesystem-free-entries'
  const dimension = usage.exceeded === 'entries' ? 'entry' : 'byte'
  const filesystemDimension =
    usage.exceeded === 'filesystem-entries' || usage.exceeded === 'filesystem-free-entries'
      ? 'entry'
      : 'byte'
  const filesystemCount =
    filesystemDimension === 'entry' ? usage.filesystemEntries : usage.filesystemBytes
  const filesystemLimit = filesystemDimension === 'entry' ? limits.maxEntries : limits.maxBytes
  const filesystemDetail =
    typeof filesystemCount === 'number' ? ` (${filesystemCount} of ${filesystemLimit})` : ''
  const message = filesystemUsageDimension
    ? `${workspace} exceeded its filesystem-accounted ${filesystemDimension} budget${filesystemDetail}; ${writer} was stopped before it could fill the runner filesystem`
    : filesystemFloorDimension
      ? `${workspace} exhausted the runner filesystem safety margin; ${writer} was stopped before it could fill the runner filesystem`
      : `${workspace} exceeded its ${dimension} budget (${usage.bytes} of ${limits.maxBytes} bytes, ${usage.entries} of ${limits.maxEntries} entries); ${writer} was stopped before it could fill the runner filesystem`
  return new RunnerError(options.code ?? 'BUILD_LIMIT_EXCEEDED', message, {
    step: options.step ?? 'build',
    metadata: {
      workspaceBudget: {
        dimension: usage.exceeded,
        bytes: usage.bytes,
        entries: usage.entries,
        maxBytes: limits.maxBytes,
        maxEntries: limits.maxEntries,
        ...(usage.filesystemBytes === undefined
          ? {}
          : {
              filesystemBytes: usage.filesystemBytes,
              filesystemEntries: usage.filesystemEntries ?? null,
            }),
      },
    },
  })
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
 * Sample the job workspace while the untrusted writer runs. The first breach
 * calls `onExceeded` (the executor stops the writer) and stops sampling on
 * success; callers read the recorded state after stopping. When the stop
 * action itself fails, sampling continues and the action is retried on each
 * subsequent sample until it succeeds or `stop()` is called, so a failed
 * kill cannot leave an over-budget writer running unwatched.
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
    /** @type {unknown} */
    this.actionError = null
    // Set while a breach (or measurement failure) still needs its stop
    // action; `pendingUsage` is the payload that action receives on retry.
    this.breachActionPending = false
    /** @type {WorkspaceUsage | null} */
    this.pendingUsage = null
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
          if (!this.breachActionPending) {
            this.breachActionPending = true
            this.pendingUsage = null
          }
          if (await this.notifyExceeded(this.pendingUsage)) return
          if (this.stopped) return
          continue
        }
        if (this.stopped) return
        if (usage.exceeded) {
          this.breach = usage
          this.breachActionPending = true
          this.pendingUsage = usage
          if (await this.notifyExceeded(usage)) return
          if (this.stopped) return
          continue
        }
        if (this.breachActionPending && !this.stopped) {
          // The stop action failed earlier and the writer is still
          // unaddressed, even though this sample is back under the budget
          // (for example it deleted files). Keep retrying the action on
          // each sample instead of dropping enforcement here.
          if (await this.notifyExceeded(this.pendingUsage)) return
          if (this.stopped) return
        }
      }
    })()
    return this
  }

  /**
   * @param {WorkspaceUsage | null} usage
   * @returns {Promise<boolean>} true when the stop action ran (or none is configured)
   */
  async notifyExceeded(usage) {
    try {
      await this.onExceeded?.(usage)
      // A successful (retry) clears any earlier failure: the writer has
      // been stopped, so callers must not conclude enforcement failed.
      this.actionError = null
      this.breachActionPending = false
      return true
    } catch (error) {
      // Stopping the writer is best effort per attempt. Record the first
      // failure separately from measurement so the executor does not
      // report a breach as though the writer had definitely been stopped
      // while the action is still pending.
      this.actionError = this.actionError ?? error
      return false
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
      actionError: this.actionError,
    }
  }
}
