import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { RunnerError } from 'openflare-runner-core'

/**
 * Per-job workspace budget helpers.
 *
 * The production build boundary is a sized per-job Docker tmpfs volume: the
 * kernel, not these helpers, stops untrusted writes at the configured byte and
 * inode limits. Visible measurement still matters before the build starts so
 * an already-oversized checkout never consumes Docker resources, and the
 * artifact scanner applies the same apparent-or-allocated byte rule before a
 * sparse artifact is materialised on the host.
 *
 * These helpers never re-enter the hard enforcement path for a running build:
 * sampling a host directory cannot see bytes held open through an unlinked
 * file, which is exactly why the writable workspace is memory-backed and
 * kernel-sized instead of bind-mounted from the runner filesystem.
 */

/** @typedef {{ maxBytes: number, maxEntries: number }} WorkspaceBudgetLimits */

/**
 * @typedef {object} WorkspaceUsage
 * @property {number} bytes apparent or allocated bytes, whichever is larger
 * @property {number} entries directory entries seen (files, directories, links)
 * @property {'bytes' | 'entries' | null} exceeded dimension that crossed first
 */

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
