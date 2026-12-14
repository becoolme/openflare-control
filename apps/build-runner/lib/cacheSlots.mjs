import { createHash, randomBytes } from 'node:crypto'
import { chmod, link, lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  accountBuildCacheSize,
  validateBuildCacheMetadata,
  validateCacheDeletionTarget,
} from 'openflare-build-cache'
import { hasControlCharacters, RunnerError, systemClock } from 'openflare-runner-core'

/**
 * Per-owner BuildKit worker slots, cache state directories, protection
 * leases and the startup sweep (docs/build-cache.md §4.2, §8.4, §8.5).
 *
 * Layout under the configured cache root:
 *
 * - `state/<storage-id>/` — the rootless BuildKit state root for one cache
 *   identity. The directory name is a 64-character lower-case hex storage id;
 *   no user-controlled name ever becomes a path component.
 * - `meta/<storage-id>.json` — cache metadata, including the protection
 *   lease. Writes are atomic: a synced temporary file in the same directory
 *   is renamed over the target, so a crash cannot leave a torn document.
 * - `work/<build-hex>/` — transient per-build files. Removed on release and
 *   by the startup sweep.
 *
 * One slot exists per cache owner. Builds for one owner are serialized
 * through the slot queue; different owners run concurrently and never share
 * a state directory. A worker that stays idle for `workerIdleMs` is stopped
 * without deleting its state, so the next build for the same identity
 * restarts it against the same directory.
 *
 * Attach validation (§4.3, §5.4) happens before a worker is reused or a
 * lease is written. Foreign, corrupt or impossible metadata is quarantined by
 * removing exactly that one storage id through the scoped deletion path; the
 * build then starts with a fresh empty state. Well-formed input mismatches
 * are cold caches and are never attached as reusable state.
 */

/**
 * @typedef {object} BuildCacheOwner
 * @property {string} teamId
 * @property {string} projectId
 * @property {string} environmentId
 * @property {string} containerId
 */

/**
 * Identity fields the caller derived for one cache state (§5.3, §5.4). The
 * storage id is the only value turned into a path component, so it is
 * re-validated here before any filesystem work happens.
 *
 * @typedef {object} BuildCacheSlotMetadataInput
 * @property {string} cacheScope
 * @property {string} dockerfilePath
 * @property {string | null} target
 * @property {string} platform
 * @property {string} buildArgsHash
 * @property {{ kind: 'dockerfile' | 'generated', version: string, templateId?: string | null }} strategy
 * @property {{ buildkitVersion: string, frontend: string }} builder
 * @property {string} secretGeneration
 */

/**
 * @typedef {object} BuildCacheSlotContext
 * @property {BuildCacheOwner} owner
 * @property {string} ownerKey
 * @property {string} storageId
 * @property {string} cacheRoot
 * @property {string} stateDir
 * @property {string} metadataPath
 * @property {string} workDir
 */

/**
 * @typedef {object} BuildCacheSlotHandle
 * @property {BuildCacheOwner} owner
 * @property {string} storageId
 * @property {string} buildId
 * @property {string | null} deploymentId
 * @property {string} cacheRoot
 * @property {string} stateDir
 * @property {string} metadataPath
 * @property {string} workDir
 * @property {unknown} worker opaque value returned by the worker factory
 * @property {BuildCacheAttachmentInfo} cacheValidation attach decision made before the lease write
 * @property {() => Promise<boolean>} renewLease extend the protection lease
 * @property {() => Promise<void>} release release the slot; idempotent
 */

export const BUILD_CACHE_METADATA_VERSION = 1
/** Default protection-lease lifetime when the runner does not configure one. */
export const DEFAULT_BUILD_CACHE_LEASE_MS = 120_000
export const BUILD_CACHE_RUNNER_KEY_BYTES = 32

/**
 * Maximum metadata documents one acquire reads and parses to compare secret
 * generations. Metadata is one small file per cache identity and a tenant can
 * retain many identities within the TTL, so the directory walk must stay
 * bounded: a shared runner may not pay an unbounded per-build read for
 * another tenant's metadata history.
 */
export const DEFAULT_BUILD_CACHE_METADATA_SCAN_MAX_ENTRIES = 256
export const BUILD_CACHE_MEASURE_MAX_ENTRIES = 200_000

/**
 * Retry delay for a failed idle worker stop: the first retry waits the base
 * delay, every later one doubles, and no retry waits longer than the cap.
 * Without a retry the container would stay up until its owner builds again.
 */
export const IDLE_STOP_RETRY_BASE_MS = 5_000
export const IDLE_STOP_RETRY_MAX_MS = 60_000

/**
 * Attach decision exposed to the executor for redacted build-log reporting.
 * It deliberately contains no storage id or secret generation.
 *
 * @typedef {object} BuildCacheAttachmentInfo
 * @property {boolean} attached whether pre-existing matching metadata was attached
 * @property {string | null} coldReason cold-cache reason when not attached
 * @property {string | null} quarantinedReason quarantine reason when metadata was removed
 * @property {boolean} secretGenerationChanged compared with the newest readable metadata for this owner scope
 */

const STORAGE_ID = /^[0-9a-f]{64}$/
const BUILD_ID = /^bld_[0-9a-f]{24}$/
const BUILD_HEX = /^[0-9a-f]{24}$/
const META_FILE = /^([0-9a-f]{64})\.json$/
const TEMP_META_PREFIX = '.tmp-'
/** Temporary file used only while one process publishes the runner key. */
const TEMP_KEY_PREFIX = '.tmp-runner-key-'
/** Temporary name used only while one eviction renames a state directory. */
export const EVICTION_DIR = /^\.evict-[0-9a-f]{64}-[0-9a-f]{16}$/
const RUNNER_KEY_FILE = 'runner-cache.key'

/**
 * @param {string} code
 * @param {string} message
 * @param {unknown} [cause]
 * @returns {RunnerError}
 */
function cacheError(code, message, cause) {
  return new RunnerError(code, message, { step: 'build', cause })
}

/**
 * Settle with `promise`, or reject with BUILD_ABORTED as soon as `signal`
 * aborts. The underlying promise keeps running; callers that can be left
 * holding a result after an abort must clean it up themselves.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<T>}
 */
function untilAborted(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(cacheError('BUILD_ABORTED', 'cache slot acquisition was aborted'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(cacheError('BUILD_ABORTED', 'cache slot acquisition was aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

/**
 * Validate and copy one cache owner tuple. Only the four identifier fields
 * survive, so no other claim value can ride into a path or metadata file.
 *
 * @param {unknown} value
 * @returns {BuildCacheOwner}
 */
export function validateBuildCacheOwner(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw cacheError('BUILD_CACHE_OWNER_INVALID', 'cache owner must be an identifier object')
  }
  const record = /** @type {Record<string, unknown>} */ (value)
  /**
   * @param {string} field
   * @returns {string}
   */
  const part = (field) => {
    const partValue = record[field]
    if (
      typeof partValue !== 'string' ||
      partValue.length === 0 ||
      partValue.length > 256 ||
      partValue.includes('\0') ||
      /[\r\n]/.test(partValue)
    ) {
      throw cacheError('BUILD_CACHE_OWNER_INVALID', `cache owner field ${field} is invalid`)
    }
    return partValue
  }
  return {
    teamId: part('teamId'),
    projectId: part('projectId'),
    environmentId: part('environmentId'),
    containerId: part('containerId'),
  }
}

/**
 * @param {unknown} value
 * @returns {BuildCacheOwner | null} the tuple when complete, otherwise null
 */
export function buildCacheOwnerFromClaim(value) {
  try {
    return validateBuildCacheOwner(value)
  } catch {
    return null
  }
}

/** @param {BuildCacheOwner} owner @returns {string} */
export function buildCacheOwnerKey(owner) {
  return JSON.stringify([owner.teamId, owner.projectId, owner.environmentId, owner.containerId])
}

/**
 * Validate one storage id before it becomes a path component. Anything that
 * is not exactly 64 lower-case hex characters is refused, which rejects
 * paths, globs, traversal segments and display names by construction.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function validateBuildCacheStorageId(value) {
  if (typeof value !== 'string' || !STORAGE_ID.test(value)) {
    throw cacheError('BUILD_CACHE_STORAGE_ID_INVALID', 'cache storage id must be 64 hex characters')
  }
  return value
}

/**
 * @param {unknown} buildId
 * @returns {string} the hex part of a validated build id
 */
function buildHexFromId(buildId) {
  if (typeof buildId !== 'string' || !BUILD_ID.test(buildId)) {
    throw cacheError('BUILD_CACHE_BUILD_ID_INVALID', 'cache work directory needs a valid build id')
  }
  return buildId.slice(4)
}

/**
 * Resolve and validate the cache root the same way the workspace root is
 * validated: no commas (the state directory becomes a Docker mount CSV
 * value), no control characters, and never inside a platform directory.
 *
 * @param {string} value
 * @returns {string}
 */
export function validateBuildCacheRoot(value) {
  const absolute = resolve(value)
  if (absolute.length === 0 || absolute.includes(',') || hasControlCharacters(absolute)) {
    throw new Error('BUILD_CACHE_ROOT must not contain control characters or commas')
  }
  for (const forbidden of ['/opt/openflare', '/var/lib/openflare', '/var/run/docker.sock']) {
    if (absolute === forbidden || absolute.startsWith(`${forbidden}/`)) {
      throw new Error(`BUILD_CACHE_ROOT must not be inside ${forbidden}`)
    }
  }
  return absolute
}

/**
 * @param {string} cacheRoot
 * @returns {{ cacheRoot: string, stateDir: string, metaDir: string, workDir: string }}
 */
export function buildCacheLayoutPaths(cacheRoot) {
  return {
    cacheRoot,
    stateDir: join(cacheRoot, 'state'),
    metaDir: join(cacheRoot, 'meta'),
    workDir: join(cacheRoot, 'work'),
  }
}

/**
 * Create the cache root and its `state`/`meta`/`work` directories with
 * owner-only modes. `mkdir` modes are subject to the process umask, so every
 * directory is chmodded to `0700` after creation as well (§4.2).
 *
 * @param {string} cacheRoot
 * @returns {Promise<ReturnType<typeof buildCacheLayoutPaths>>}
 */
export async function ensureBuildCacheLayout(cacheRoot) {
  const layout = buildCacheLayoutPaths(cacheRoot)
  for (const directory of [layout.cacheRoot, layout.stateDir, layout.metaDir, layout.workDir]) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await chmod(directory, 0o700)
  }
  return layout
}

/**
 * @param {string} path
 * @returns {Promise<void>} fsync a directory when the platform allows it
 */
async function syncDirectory(path) {
  let handle
  try {
    handle = await open(path, 'r')
    await handle.sync()
  } catch {
    // Directory fsync is unsupported on some filesystems; the rename has
    // already happened, so a failed directory sync only weakens durability.
  } finally {
    await handle?.close().catch(() => {})
  }
}

/**
 * Atomically replace a metadata file: write a synced `0600` temporary file
 * in the same directory, rename it over the target and sync the directory.
 * Readers only ever see the old or the new complete document, and the sweep
 * removes any `.tmp-` file a crash leaves behind.
 *
 * @param {string} path
 * @param {unknown} value JSON-serializable metadata document
 * @returns {Promise<void>}
 */
export async function writeBuildCacheMetadataFile(path, value) {
  const directory = dirname(path)
  const temporary = join(
    directory,
    `${TEMP_META_PREFIX}${path.split('/').pop()}-${randomBytes(8).toString('hex')}`
  )
  try {
    const handle = await open(temporary, 'w', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
      await handle.chmod(0o600)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
    await syncDirectory(directory)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read metadata while distinguishing a missing file from an unreadable one.
 * Both unreadable bytes and invalid JSON are quarantine cases; a genuinely
 * absent file is the only cold-missing case.
 *
 * @param {string} path
 * @returns {Promise<{ kind: 'missing' } | { kind: 'present', text: string } | { kind: 'unreadable' }>}
 */
async function readBuildCacheMetadataText(path) {
  try {
    return { kind: 'present', text: await readFile(path, 'utf8') }
  } catch (error) {
    const code = isRecord(error) ? /** @type {{ code?: unknown }} */ (error).code : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' }
    return { kind: 'unreadable' }
  }
}

/**
 * Read one metadata document without judging it. `null` means the file is
 * missing, unreadable or not a JSON object; callers that must distinguish
 * those cases use `readBuildCacheMetadataText` or read the file themselves.
 *
 * @param {string} path
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function readBuildCacheMetadataFile(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return null
  }
  try {
    const decoded = JSON.parse(text)
    return isRecord(decoded) ? decoded : null
  } catch {
    return null
  }
}

/**
 * @param {Record<string, unknown> | null} metadata
 * @param {string} field
 * @returns {string | null}
 */
function metadataString(metadata, field) {
  if (!metadata) return null
  const value = metadata[field]
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Measure one cache state directory without following symlinks. Allocated
 * blocks (`stat.blocks * 512`) are preferred over logical sizes because the
 * cache cap is a disk policy. Traversal is bounded; a truncated or failed
 * traversal remains measurable=false rather than looking deceptively small.
 *
 * @param {string} stateDir
 * @param {{ maxEntries?: number }} [options]
 * @returns {Promise<ReturnType<typeof accountBuildCacheSize>>}
 */
export async function measureBuildCacheStateSize(stateDir, options = {}) {
  const maxEntries = options.maxEntries ?? BUILD_CACHE_MEASURE_MAX_ENTRIES
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw cacheError('BUILD_CACHE_CONFIG_INVALID', 'cache size traversal limit is invalid')
  }
  /** @type {import('openflare-build-cache').BuildCacheStatEntry[]} */
  const entries = []
  /** @type {string | null} */
  let traversalError = null
  let truncated = false

  /** @param {string} directory */
  const visit = async (directory) => {
    if (truncated || traversalError !== null) return
    /** @type {import('node:fs/promises').Dirent[]} */
    let children
    try {
      children = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      traversalError = error instanceof Error ? error.message : 'readdir failed'
      return
    }
    for (const child of children) {
      if (entries.length >= maxEntries) {
        truncated = true
        return
      }
      const path = join(directory, child.name)
      let stat
      try {
        stat = await lstat(path)
      } catch (error) {
        traversalError = error instanceof Error ? error.message : 'lstat failed'
        return
      }
      const kind = stat.isDirectory()
        ? 'directory'
        : stat.isFile()
          ? 'file'
          : stat.isSymbolicLink()
            ? 'symlink'
            : 'other'
      entries.push({
        device: stat.dev,
        inode: stat.ino,
        allocatedBytes:
          typeof stat.blocks === 'number' && Number.isSafeInteger(stat.blocks)
            ? stat.blocks * 512
            : stat.size,
        kind,
      })
      if (stat.isDirectory()) await visit(path)
      if (truncated || traversalError !== null) return
    }
  }

  await visit(stateDir)
  return accountBuildCacheSize({ entries, error: traversalError, truncated })
}

/**
 * Load the runner cache key (§5.3): created once with mode `0600` directly
 * under the cache root — outside every owner state — and never rotated by
 * an ordinary restart. A key file of the wrong length fails closed instead
 * of silently minting a replacement that would orphan secret-bearing
 * caches without an operator-visible error.
 *
 * @param {string} cacheRoot
 * @returns {Promise<Uint8Array>}
 */
export async function ensureBuildCacheRunnerKey(cacheRoot) {
  const layout = await ensureBuildCacheLayout(cacheRoot)
  const keyPath = join(layout.cacheRoot, RUNNER_KEY_FILE)
  /** @type {Buffer | null} */
  let existing = null
  try {
    existing = await readFile(keyPath)
  } catch (error) {
    if (!isRecord(error) || /** @type {{ code?: unknown }} */ (error).code !== 'ENOENT') throw error
  }
  if (existing !== null) {
    if (existing.byteLength !== BUILD_CACHE_RUNNER_KEY_BYTES) {
      throw cacheError(
        'BUILD_CACHE_RUNNER_KEY_INVALID',
        'runner cache key file does not hold a 32-byte key'
      )
    }
    return Uint8Array.from(existing)
  }
  const key = randomBytes(BUILD_CACHE_RUNNER_KEY_BYTES)
  // Publish the key through an already-synced temporary file: the key path
  // only appears once its 32 bytes are durable, so a crash cannot leave an
  // empty or short key that every later start refuses as invalid.
  const temporary = join(layout.cacheRoot, `${TEMP_KEY_PREFIX}${randomBytes(8).toString('hex')}`)
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(key)
      await handle.chmod(0o600)
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      // `link` publishes the inode without replacing a key another start
      // created first; both processes then agree on one durable key.
      await link(temporary, keyPath)
    } catch (error) {
      if (isRecord(error) && /** @type {{ code?: unknown }} */ (error).code === 'EEXIST') {
        const raced = await readFile(keyPath)
        if (raced.byteLength !== BUILD_CACHE_RUNNER_KEY_BYTES) {
          throw cacheError(
            'BUILD_CACHE_RUNNER_KEY_INVALID',
            'runner cache key file does not hold a 32-byte key'
          )
        }
        return Uint8Array.from(raced)
      }
      throw error
    }
    await syncDirectory(layout.cacheRoot)
    return Uint8Array.from(key)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

/**
 * Startup sweep (§8.5): remove abandoned per-build work directories,
 * metadata temp files and temporary eviction directories, and clear only
 * expired protection leases. Valid state directories, metadata with a live
 * lease, the runner cache key and any entry whose name is not a generated hex
 * id are left untouched, so a sweep can never widen into a cache prune.
 *
 * The sweep is best-effort cleanup: one entry that cannot be removed (for
 * example a leftover read-only or mounted tree) is skipped and logged, and
 * the remaining entries are still swept. Otherwise a single undeletable
 * entry would make the runner exit on every restart.
 *
 * @param {string} cacheRoot
 * @param {{ now?: number, logger?: { warn(message: string): void } }} [options]
 * @returns {Promise<{ removedWorkDirs: number, removedTempFiles: number, removedEvictionDirs: number, clearedLeases: number, keptLiveLeases: number, skippedEntries: number }>}
 */
export async function sweepBuildCacheRoot(cacheRoot, options = {}) {
  const now = options.now ?? Date.now()
  const logger = options.logger ?? { warn: () => {} }
  const layout = await ensureBuildCacheLayout(cacheRoot)
  const summary = {
    removedWorkDirs: 0,
    removedTempFiles: 0,
    removedEvictionDirs: 0,
    clearedLeases: 0,
    keptLiveLeases: 0,
    skippedEntries: 0,
  }

  /**
   * Count one entry the sweep could not clean. The error code is logged
   * without its message or path: state directory names are storage ids,
   * which must stay out of logs (§5.3).
   *
   * @param {unknown} error
   */
  const skipEntry = (error) => {
    summary.skippedEntries += 1
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'unknown error'
    logger.warn(`cache sweep skipped one entry it could not clean (${code})`)
  }

  // A crash between the state-directory rename and its removal leaves a
  // temporary eviction directory behind. Only the exact generated pattern is
  // removed; everything else in `state/` is a real owner directory.
  for (const entry of await readdir(layout.stateDir, { withFileTypes: true })) {
    if (!EVICTION_DIR.test(entry.name)) continue
    const path = join(layout.stateDir, entry.name)
    if (!entry.isDirectory()) {
      summary.skippedEntries += 1
      continue
    }
    try {
      await rm(path, { recursive: true, force: true })
      summary.removedEvictionDirs += 1
    } catch (error) {
      skipEntry(error)
    }
  }

  for (const entry of await readdir(layout.workDir, { withFileTypes: true })) {
    if (!BUILD_HEX.test(entry.name)) {
      summary.skippedEntries += 1
      continue
    }
    const path = join(layout.workDir, entry.name)
    if (dirname(path) !== layout.workDir) {
      summary.skippedEntries += 1
      continue
    }
    // Entries are removed only when they really are a directory. Symlinks
    // and files with a generated-looking name are left for an operator.
    const stat = await lstat(path).catch(() => null)
    if (stat === null || !stat.isDirectory()) {
      summary.skippedEntries += 1
      continue
    }
    try {
      await rm(path, { recursive: true, force: true })
      summary.removedWorkDirs += 1
    } catch (error) {
      skipEntry(error)
    }
  }

  for (const entry of await readdir(layout.metaDir, { withFileTypes: true })) {
    const path = join(layout.metaDir, entry.name)
    if (entry.name.startsWith(TEMP_META_PREFIX)) {
      if (entry.isFile()) {
        try {
          await rm(path, { force: true })
          summary.removedTempFiles += 1
        } catch (error) {
          skipEntry(error)
        }
      } else {
        summary.skippedEntries += 1
      }
      continue
    }
    const match = META_FILE.exec(entry.name)
    if (!match || !entry.isFile()) {
      summary.skippedEntries += 1
      continue
    }
    const metadata = await readBuildCacheMetadataFile(path)
    const lease = metadata?.lease
    if (metadata === null || metadata.storageId !== match[1] || lease === undefined) {
      // Corrupt or foreign metadata is not this sweep's business; clearing a
      // lease in a document we cannot trust could unlink the wrong state.
      summary.skippedEntries += 1
      continue
    }
    if (lease === null) continue
    if (
      !isRecord(lease) ||
      typeof lease.buildId !== 'string' ||
      typeof lease.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(lease.expiresAt))
    ) {
      summary.skippedEntries += 1
      continue
    }
    if (Date.parse(lease.expiresAt) > now) {
      summary.keptLiveLeases += 1
      continue
    }
    try {
      await writeBuildCacheMetadataFile(path, { ...metadata, lease: null })
      summary.clearedLeases += 1
    } catch (error) {
      skipEntry(error)
    }
  }

  // A crash while publishing the runner key leaves only its temporary file;
  // the key path itself is created atomically from a synced file.
  for (const entry of await readdir(layout.cacheRoot, { withFileTypes: true })) {
    if (!entry.name.startsWith(TEMP_KEY_PREFIX)) continue
    const path = join(layout.cacheRoot, entry.name)
    if (!entry.isFile()) {
      summary.skippedEntries += 1
      continue
    }
    try {
      await rm(path, { force: true })
      summary.removedTempFiles += 1
    } catch (error) {
      skipEntry(error)
    }
  }

  return summary
}

/**
 * @typedef {object} BuildCacheSlotInternal
 * @property {BuildCacheOwner} owner
 * @property {string} ownerKey
 * @property {string} storageId
 * @property {Promise<void>} chain serialization queue tail
 * @property {number} pending queued or running chain tasks
 * @property {unknown} worker running worker value, or null
 * @property {string | null} workerKey factory key the worker was started with
 * @property {((context: BuildCacheSlotContext) => Promise<void>) | null} stopWorker
 * @property {BuildCacheSlotHandle | null} activeHandle
 * @property {Promise<void> | null} activeDone resolves when the active
 *   handle's release cleanup has finished; queued acquires wait on it
 * @property {unknown} idleTimer
 * @property {Promise<boolean> | null} stopping in-flight worker stop
 * @property {number} idleStopFailures failed idle stops since the last
 *   successful stop or acquire, used for the retry backoff
 */

/**
 * @param {BuildCacheSlotMetadataInput} value
 * @returns {BuildCacheSlotMetadataInput}
 */
function validateSlotMetadataInput(value) {
  if (!isRecord(value)) {
    throw cacheError('BUILD_CACHE_METADATA_INVALID', 'cache metadata identity is missing')
  }
  const candidate = /** @type {Record<string, unknown>} */ (value)
  const requiredString = (/** @type {string} */ field) => {
    const fieldValue = candidate[field]
    if (typeof fieldValue !== 'string' || fieldValue.length === 0 || fieldValue.includes('\0')) {
      throw cacheError('BUILD_CACHE_METADATA_INVALID', `cache metadata field ${field} is invalid`)
    }
    return String(fieldValue)
  }
  if (!STORAGE_ID.test(requiredString('cacheScope'))) {
    throw cacheError('BUILD_CACHE_METADATA_INVALID', 'cache metadata field cacheScope is invalid')
  }
  if (!isRecord(candidate.strategy) || !isRecord(candidate.builder)) {
    throw cacheError(
      'BUILD_CACHE_METADATA_INVALID',
      'cache metadata strategy and builder are invalid'
    )
  }
  if (candidate.target !== null && typeof candidate.target !== 'string') {
    throw cacheError('BUILD_CACHE_METADATA_INVALID', 'cache metadata field target is invalid')
  }
  return {
    cacheScope: requiredString('cacheScope'),
    dockerfilePath: requiredString('dockerfilePath'),
    target: /** @type {string | null} */ (candidate.target),
    platform: requiredString('platform'),
    buildArgsHash: requiredString('buildArgsHash'),
    strategy: /** @type {BuildCacheSlotMetadataInput['strategy']} */ (candidate.strategy),
    builder: /** @type {BuildCacheSlotMetadataInput['builder']} */ (candidate.builder),
    secretGeneration: requiredString('secretGeneration'),
  }
}

/**
 * One rootless worker slot per cache owner, with serialized builds per
 * owner. The worker itself is supplied by the caller's factory callbacks,
 * which keeps this module testable with a fake BuildKit and lets the real
 * executor own every docker/buildctl process.
 */
export class BuildCacheSlotManager {
  /**
   * @param {{
   *   cacheRoot: string,
   *   workerIdleMs?: number,
   *   leaseMs?: number,
   *   metadataScanMaxEntries?: number,
   *   readMetadataFile?: (path: string) => Promise<Record<string, unknown> | null>,
   *   clock?: import('openflare-runner-core').RunnerClock,
   *   logger?: { info(message: string): void, warn(message: string): void, error(message: string): void },
   * }} options
   */
  constructor(options) {
    this.cacheRoot = validateBuildCacheRoot(options.cacheRoot)
    this.workerIdleMs = options.workerIdleMs ?? 600_000
    if (!Number.isSafeInteger(this.workerIdleMs) || this.workerIdleMs < 0) {
      throw cacheError(
        'BUILD_CACHE_CONFIG_INVALID',
        'worker idle timeout must be a non-negative integer'
      )
    }
    this.leaseMs = options.leaseMs ?? DEFAULT_BUILD_CACHE_LEASE_MS
    if (!Number.isSafeInteger(this.leaseMs) || this.leaseMs <= 0) {
      throw cacheError(
        'BUILD_CACHE_CONFIG_INVALID',
        'cache lease lifetime must be a positive integer'
      )
    }
    this.metadataScanMaxEntries =
      options.metadataScanMaxEntries ?? DEFAULT_BUILD_CACHE_METADATA_SCAN_MAX_ENTRIES
    if (!Number.isSafeInteger(this.metadataScanMaxEntries) || this.metadataScanMaxEntries < 1) {
      throw cacheError(
        'BUILD_CACHE_CONFIG_INVALID',
        'metadata scan limit must be a positive integer'
      )
    }
    this.metadataScanTruncated = false
    this.readMetadataFile = options.readMetadataFile ?? readBuildCacheMetadataFile
    this.clock = options.clock ?? systemClock
    this.logger = options.logger ?? { info: () => {}, warn: () => {}, error: () => {} }
    /** @type {Map<string, BuildCacheSlotInternal>} */
    this.slots = new Map()
    /** @type {Map<string, Promise<void>>} per-storage lock tails */
    this.storageLocks = new Map()
    this.closed = false
    /** @type {Promise<ReturnType<typeof buildCacheLayoutPaths>> | null} */
    this.layoutPromise = null
  }

  /** @returns {Promise<ReturnType<typeof buildCacheLayoutPaths>>} */
  layout() {
    if (this.layoutPromise === null) {
      const attempt = ensureBuildCacheLayout(this.cacheRoot)
      this.layoutPromise = attempt
      // A transient mkdir/chmod failure (a briefly unavailable mount, EACCES
      // during setup) must not be cached for the life of the process: once
      // this attempt rejects, the next caller retries the layout.
      attempt.catch(() => {
        if (this.layoutPromise === attempt) this.layoutPromise = null
      })
    }
    return this.layoutPromise
  }

  /**
   * Serialize work on one state directory across slots and eviction. A build
   * takes this lock while it creates the state directory and writes its
   * protection lease; eviction takes it while it re-checks protection and
   * deletes. That ordering means an acquire either sees a deleted state and
   * starts cold, or eviction sees the new lease and skips the state.
   *
   * @template T
   * @param {string} storageId
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  withStorageLock(storageId, task) {
    validateBuildCacheStorageId(storageId)
    const previous = this.storageLocks.get(storageId) ?? Promise.resolve()
    const run = previous.then(() => task())
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.storageLocks.set(storageId, tail)
    tail.then(() => {
      if (this.storageLocks.get(storageId) === tail) this.storageLocks.delete(storageId)
    })
    return run
  }

  /**
   * Prepare the cache root at startup: create the layout, run the startup
   * sweep and load or create the runner cache key. Returns the key so the
   * caller can derive cache identities without touching the file again.
   *
   * @returns {Promise<{ runnerCacheKey: Uint8Array, sweep: Awaited<ReturnType<typeof sweepBuildCacheRoot>> }>}
   */
  async initialize() {
    await this.layout()
    const sweep = await sweepBuildCacheRoot(this.cacheRoot, {
      now: this.clock.now(),
      logger: this.logger,
    })
    const runnerCacheKey = await ensureBuildCacheRunnerKey(this.cacheRoot)
    return { runnerCacheKey, sweep }
  }

  /**
   * @param {BuildCacheSlotInternal} slot
   * @param {() => Promise<void>} task
   * @returns {Promise<void>}
   */
  enqueue(slot, task) {
    slot.pending += 1
    const run = slot.chain.then(task)
    slot.chain = run.then(
      () => undefined,
      () => undefined
    )
    const settled = () => {
      slot.pending -= 1
      // An acquire that never attached a worker (for example one aborted
      // before it started) must not leave an empty slot in the map.
      if (slot.pending === 0) this.releaseIdleSlot(slot)
    }
    run.then(settled, settled)
    return run
  }

  /**
   * @param {BuildCacheSlotInternal} slot
   */
  cancelIdleTimer(slot) {
    if (slot.idleTimer !== null) {
      this.clock.clearTimeout(slot.idleTimer)
      slot.idleTimer = null
    }
  }

  /**
   * Stop the slot worker without deleting any state. Errors are logged and
   * reported to the caller: an idle stop must never fail a completed build,
   * but a failed idle stop has to be retried by its caller.
   *
   * @param {BuildCacheSlotInternal} slot
   * @param {BuildCacheSlotContext} context
   * @returns {Promise<boolean>} true when no worker is left running for this
   *   stop attempt
   */
  async stopWorker(slot, context) {
    const stop = slot.stopWorker
    const worker = slot.worker
    if (worker === null || stop === null) return true
    const stopping = (async () => {
      try {
        await stop(context)
      } catch (error) {
        this.logger.warn(
          `cache worker for owner ${slot.ownerKey} could not be stopped: ${this.describe(error)}`
        )
        return false
      }
      if (slot.worker === worker) {
        slot.worker = null
        slot.workerKey = null
        slot.stopWorker = null
      }
      return true
    })()
    slot.stopping = stopping
    try {
      return await stopping
    } finally {
      if (slot.stopping === stopping) slot.stopping = null
    }
  }

  /**
   * Run one idle stop and, when it fails, arm a bounded-backoff retry. A
   * worker whose stop failed once must not be leaked until the owner builds
   * again: the retry repeats until the stop succeeds, the slot is
   * reacquired (which cancels the timer) or the manager closes.
   *
   * @param {BuildCacheSlotInternal} slot
   * @param {BuildCacheSlotContext} context
   * @returns {Promise<void>}
   */
  async stopIdleWorker(slot, context) {
    const worker = slot.worker
    const stopped = await this.stopWorker(slot, context)
    if (stopped) {
      slot.idleStopFailures = 0
      this.releaseIdleSlot(slot)
      return
    }
    if (this.closed || slot.activeHandle !== null || slot.worker !== worker) return
    slot.idleStopFailures += 1
    this.scheduleIdleStop(slot, context)
  }

  /**
   * @param {unknown} error
   * @returns {string}
   */
  describe(error) {
    return error instanceof Error ? error.message : 'unknown cache slot error'
  }

  /**
   * Validate the metadata beside the target state before attaching it. The
   * pure policy module owns every field comparison; this method only handles
   * filesystem reads. An unreadable file is represented as invalid JSON so it
   * takes the same quarantine path as corrupt bytes.
   *
   * @param {BuildCacheSlotContext} context
   * @param {BuildCacheSlotMetadataInput} metadata
   * @param {string} buildId
   * @returns {Promise<import('openflare-build-cache').BuildCacheMetadataValidation>}
   */
  async validateAttachment(context, metadata, buildId) {
    const read = await readBuildCacheMetadataText(context.metadataPath)
    const raw =
      read.kind === 'missing'
        ? null
        : read.kind === 'unreadable' || read.text.length === 0
          ? '{'
          : read.text
    return validateBuildCacheMetadata(raw, {
      storageId: context.storageId,
      cacheScope: metadata.cacheScope,
      owner: context.owner,
      dockerfilePath: metadata.dockerfilePath,
      target: metadata.target,
      platform: metadata.platform,
      buildArgsHash: metadata.buildArgsHash,
      strategy: metadata.strategy,
      builder: metadata.builder,
      secretGeneration: metadata.secretGeneration,
      buildId,
    })
  }

  /**
   * Delete exactly one invalid cache state through the scoped deletion
   * entry point. The id has already been validated as hex; the policy module
   * proves again that both paths are directly under the cache root. There is
   * no path-, owner- or glob-based deletion anywhere in the runner.
   *
   * @param {string} storageId
   * @returns {Promise<void>}
   */
  async removeStorageState(storageId) {
    const target = validateCacheDeletionTarget({ cacheRoot: this.cacheRoot, storageId })
    if (!target.ok) {
      throw cacheError(
        'BUILD_CACHE_INTERNAL',
        'validated cache storage id was rejected for deletion'
      )
    }
    await rm(target.target.stateDirectory, { recursive: true, force: true })
    await rm(target.target.metadataPath, { force: true })
  }

  /**
   * Quarantine the cache state used by one build. A leaked image layer may
   * already be in this state, so it must never be attached again. The worker
   * is stopped first (deleting a mounted state root is undefined behaviour)
   * and then exactly this storage id is removed through the scoped one-id
   * deletion path. Older states for the same owner are not touched.
   *
   * @param {BuildCacheSlotHandle} handle
   * @returns {Promise<void>}
   */
  async quarantineStorageState(handle) {
    const storageId = validateBuildCacheStorageId(handle.storageId)
    const ownerKey = buildCacheOwnerKey(handle.owner)
    const slot = this.slots.get(ownerKey)
    if (slot) {
      this.cancelIdleTimer(slot)
      const layout = await this.layout()
      await this.stopWorkerForReset(slot, {
        owner: handle.owner,
        ownerKey,
        storageId,
        cacheRoot: this.cacheRoot,
        stateDir: join(layout.stateDir, storageId),
        metadataPath: join(layout.metaDir, `${storageId}.json`),
        workDir: handle.workDir,
      })
    }
    await this.withStorageLock(storageId, () => this.removeStorageState(storageId))
  }

  /**
   * Stop the worker attached to one live build without deleting its cache
   * state. Safety stops use the same serialized worker reference as a reset
   * so the slot never points at a container that has already been removed;
   * the next acquire simply starts a fresh worker on the preserved state.
   *
   * @param {BuildCacheSlotHandle} handle
   * @returns {Promise<boolean>} true when a running worker was stopped
   */
  async stopWorkerForBuild(handle) {
    const storageId = validateBuildCacheStorageId(handle.storageId)
    const ownerKey = buildCacheOwnerKey(handle.owner)
    const slot = this.slots.get(ownerKey)
    if (!slot || slot.storageId !== storageId || slot.worker === null) return false
    this.cancelIdleTimer(slot)
    const layout = await this.layout()
    await this.stopWorkerForReset(slot, {
      owner: handle.owner,
      ownerKey,
      storageId,
      cacheRoot: this.cacheRoot,
      stateDir: join(layout.stateDir, storageId),
      metadataPath: join(layout.metaDir, `${storageId}.json`),
      workDir: handle.workDir,
    })
    return true
  }

  /**
   * Stop a running worker before its state is reset. Unlike the best-effort
   * idle stop this is fail-closed: deleting a state directory while its
   * BuildKit process still has it mounted would not be a cold cache, it
   * would be undefined behaviour.
   *
   * @param {BuildCacheSlotInternal} slot
   * @param {BuildCacheSlotContext} context
   * @returns {Promise<void>}
   */
  async stopWorkerForReset(slot, context) {
    if (slot.stopping !== null) await slot.stopping
    if (slot.worker === null || slot.storageId !== context.storageId) return
    const stop = slot.stopWorker
    if (stop === null) {
      throw cacheError(
        'BUILD_CACHE_WORKER_UNAVAILABLE',
        'cache state cannot be reset while its worker has no stop callback'
      )
    }
    await stop(context)
    slot.worker = null
    slot.workerKey = null
    slot.stopWorker = null
  }

  /**
   * Compare the new secret generation with the newest readable metadata for
   * the same owner and public cache scope. Generations never leave this
   * method; callers receive only the boolean required by the redacted build
   * summary. Corrupt, foreign-owner or quarantined documents cannot vote.
   *
   * The walk is bounded to `metadataScanMaxEntries` documents per acquire and
   * visits a deterministic (name-sorted) subset, so one tenant's retained
   * identity history cannot make every later build pay for the whole
   * directory. When the directory is larger than the bound the flag may miss
   * a document outside the subset; it stays a redacted diagnostic only and
   * never affects cache attachment.
   *
   * @param {BuildCacheOwner} owner
   * @param {BuildCacheSlotMetadataInput} metadata
   * @param {string} currentStorageId
   * @returns {Promise<boolean>}
   */
  async secretGenerationChanged(owner, metadata, currentStorageId) {
    const layout = await this.layout()
    /** @type {import('node:fs/promises').Dirent[]} */
    let entries
    try {
      entries = await readdir(layout.metaDir, { withFileTypes: true })
    } catch {
      return false
    }
    const ownerKey = buildCacheOwnerKey(owner)
    let latestTime = -1
    let latestIsCurrent = false
    /** @type {string | null} */
    let latestGeneration = null
    const candidates = entries
      .filter((entry) => entry.isFile() && META_FILE.test(entry.name))
      .map((entry) => entry.name)
      .sort()
    let examined = 0
    for (const name of candidates) {
      if (examined >= this.metadataScanMaxEntries) {
        this.noteMetadataScanTruncated(candidates.length)
        break
      }
      examined += 1
      const stored = await this.readMetadataFile(join(layout.metaDir, name))
      if (stored === null || stored.cacheScope !== metadata.cacheScope) continue
      if (stored.state === 'quarantined') continue
      /** @type {BuildCacheOwner | null} */
      let storedOwner = null
      try {
        storedOwner = validateBuildCacheOwner(stored.owner)
      } catch {
        continue
      }
      if (buildCacheOwnerKey(storedOwner) !== ownerKey) continue
      if (typeof stored.secretGeneration !== 'string' || typeof stored.lastUsedAt !== 'string') {
        continue
      }
      const usedAt = Date.parse(stored.lastUsedAt)
      if (!Number.isFinite(usedAt) || usedAt < latestTime) continue
      const isCurrent = name === `${currentStorageId}.json`
      if (usedAt === latestTime && latestIsCurrent && !isCurrent) continue
      latestTime = usedAt
      latestIsCurrent = isCurrent
      latestGeneration = stored.secretGeneration
    }
    return latestGeneration !== null && latestGeneration !== metadata.secretGeneration
  }

  /**
   * Warn once per process when a metadata directory exceeds the per-acquire
   * scan bound, so a large cache is visible without logging on every build.
   *
   * @param {number} candidateCount
   */
  noteMetadataScanTruncated(candidateCount) {
    if (this.metadataScanTruncated) return
    this.metadataScanTruncated = true
    this.logger.warn(
      `cache metadata holds ${candidateCount} documents; each acquire compares at most ` +
        `${this.metadataScanMaxEntries} of them`
    )
  }

  /**
   * Record post-build provenance and measured state size while the build
   * lease is still held. Returns false instead of rewriting a file that no
   * longer belongs to this build or cannot be trusted.
   *
   * @param {BuildCacheSlotHandle} handle
   * @param {{ sizeBytes?: number }} input
   * @returns {Promise<boolean>}
   */
  async recordBuildCompletion(handle, input = {}) {
    if (
      input.sizeBytes !== undefined &&
      (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0)
    ) {
      throw cacheError('BUILD_CACHE_METADATA_INVALID', 'cache completion size is invalid')
    }
    const existing = await readBuildCacheMetadataFile(handle.metadataPath)
    if (existing === null || existing.storageId !== handle.storageId) return false
    const lease = existing.lease
    if (!isRecord(lease) || lease.buildId !== handle.buildId) return false
    const document = {
      ...existing,
      ...(input.sizeBytes === undefined ? {} : { sizeBytes: input.sizeBytes }),
      lastUsedAt: new Date(this.clock.now()).toISOString(),
      lastBuildId: handle.buildId,
      lastDeploymentId: handle.deploymentId ?? existing.lastDeploymentId ?? null,
      state: 'idle',
    }
    await writeBuildCacheMetadataFile(handle.metadataPath, document)
    return true
  }

  /**
   * Arm the idle timer for a slot whose build has finished. Firing stops
   * the worker and then drops the slot itself; the state directory and
   * metadata stay for reuse. A failed stop is retried by `stopIdleWorker`
   * with bounded backoff.
   *
   * @param {BuildCacheSlotInternal} slot
   * @param {BuildCacheSlotContext} context
   */
  scheduleIdleStop(slot, context) {
    this.cancelIdleTimer(slot)
    const delay =
      slot.idleStopFailures === 0
        ? this.workerIdleMs
        : Math.min(
            IDLE_STOP_RETRY_MAX_MS,
            IDLE_STOP_RETRY_BASE_MS * 2 ** (slot.idleStopFailures - 1)
          )
    const timer = this.clock.setTimeout(() => {
      slot.idleTimer = null
      if (this.closed || slot.activeHandle !== null || slot.worker === null) return
      void this.stopIdleWorker(slot, context).catch((error) => {
        this.logger.warn(
          `cache idle stop for owner ${slot.ownerKey} failed unexpectedly: ${this.describe(error)}`
        )
      })
    }, delay)
    slot.idleTimer = timer
    // An idle timer must never hold the runner process open at shutdown.
    if (timer !== null && typeof timer === 'object' && 'unref' in timer) {
      ;/** @type {{ unref(): void }} */ (timer).unref()
    }
  }

  /**
   * Drop a slot that has no active build, no running worker and no queued or
   * in-flight chain work. A long-running runner serves an unbounded sequence
   * of owners (the owner tuple includes the container id, which rotates per
   * deployment), so keeping every idle slot in the map would grow memory and
   * lengthen every protected-set scan. The state directory and metadata stay
   * on disk: the next acquire for this owner recreates the slot and attaches
   * them normally.
   *
   * @param {BuildCacheSlotInternal} slot
   */
  releaseIdleSlot(slot) {
    if (slot.activeHandle !== null || slot.worker !== null || slot.pending > 0) return
    if (this.slots.get(slot.ownerKey) !== slot) return
    this.cancelIdleTimer(slot)
    this.slots.delete(slot.ownerKey)
  }

  /**
   * Acquire the owner slot for one build. The returned promise resolves
   * only when this owner's previous build has released the slot and the
   * worker for the requested state is running. Builds for other owners are
   * never blocked by this queue.
   *
   * @param {{
   *   owner: BuildCacheOwner,
   *   storageId: string,
   *   buildId: string,
   *   deploymentId?: string | null,
   *   metadata: BuildCacheSlotMetadataInput,
   *   workerKey?: string | null,
   *   startWorker?: (context: BuildCacheSlotContext) => Promise<unknown>,
   *   stopWorker?: (context: BuildCacheSlotContext) => Promise<void>,
   *   signal?: AbortSignal,
   * }} input
   * @returns {Promise<BuildCacheSlotHandle>}
   */
  async acquire(input) {
    if (this.closed) {
      throw cacheError('BUILD_CACHE_CLOSED', 'cache worker slots are shut down')
    }
    const owner = validateBuildCacheOwner(input.owner)
    const storageId = validateBuildCacheStorageId(input.storageId)
    const buildHex = buildHexFromId(input.buildId)
    const metadataInput = validateSlotMetadataInput(input.metadata)
    const ownerKey = buildCacheOwnerKey(owner)

    let slot = this.slots.get(ownerKey)
    if (!slot) {
      slot = {
        owner,
        ownerKey,
        storageId,
        chain: Promise.resolve(),
        pending: 0,
        worker: null,
        workerKey: null,
        stopWorker: null,
        activeHandle: null,
        activeDone: null,
        idleTimer: null,
        stopping: null,
        idleStopFailures: 0,
      }
      this.slots.set(ownerKey, slot)
    }

    /** @type {{ handle: BuildCacheSlotHandle | null }} */
    const acquired = { handle: null }
    const queued = this.enqueue(slot, async () => {
      if (input.signal?.aborted) {
        throw cacheError('BUILD_ABORTED', 'cache slot acquisition was aborted')
      }
      acquired.handle = await this.acquireLocked(slot, {
        owner,
        ownerKey,
        storageId,
        buildHex,
        buildId: input.buildId,
        deploymentId: input.deploymentId ?? null,
        metadata: metadataInput,
        workerKey: input.workerKey ?? null,
        startWorker: input.startWorker,
        stopWorker: input.stopWorker,
        signal: input.signal,
      })
    })
    try {
      // A queued acquire rejects as soon as its build is aborted, rather
      // than after every earlier holder of this owner's slot has finished.
      await untilAborted(queued, input.signal)
    } catch (error) {
      // If the abort raced a lease that was still being taken, hand it
      // back once taking it finishes so the slot is not left held.
      queued
        .then(
          () => acquired.handle?.release(),
          () => undefined
        )
        .catch((releaseError) => {
          this.logger.warn(
            `cache slot for owner ${ownerKey} could not be released after abort: ${this.describe(releaseError)}`
          )
        })
      throw error
    }
    if (acquired.handle === null) {
      throw cacheError('BUILD_CACHE_INTERNAL', 'cache slot acquisition produced no handle')
    }
    return acquired.handle
  }

  /**
   * @param {BuildCacheSlotInternal} slot
   * @param {{
   *   owner: BuildCacheOwner,
   *   ownerKey: string,
   *   storageId: string,
   *   buildHex: string,
   *   buildId: string,
   *   deploymentId: string | null,
   *   metadata: BuildCacheSlotMetadataInput,
   *   workerKey: string | null,
   *   startWorker?: (context: BuildCacheSlotContext) => Promise<unknown>,
   *   stopWorker?: (context: BuildCacheSlotContext) => Promise<void>,
   *   signal?: AbortSignal,
   * }} input
   * @returns {Promise<BuildCacheSlotHandle>}
   */
  async acquireLocked(slot, input) {
    // Serialized per owner: a queued acquire waits for the previous
    // holder's release cleanup, not just for its place in the chain.
    // Release cleanup runs outside the chain, so waiting here cannot
    // deadlock against it.
    if (slot.activeHandle !== null && slot.activeDone !== null) {
      await untilAborted(slot.activeDone, input.signal)
    }
    if (input.signal?.aborted) {
      throw cacheError('BUILD_ABORTED', 'cache slot acquisition was aborted')
    }
    this.cancelIdleTimer(slot)
    // A cancelled idle timer does not cancel a stop that already started.
    // Wait for it so this acquire never reuses or replaces a worker that is
    // being stopped right now.
    if (slot.stopping !== null) await slot.stopping
    slot.idleStopFailures = 0
    const layout = await this.layout()
    const stateDir = join(layout.stateDir, input.storageId)
    if (dirname(stateDir) !== layout.stateDir) {
      throw cacheError(
        'BUILD_CACHE_STORAGE_ID_INVALID',
        'cache storage id must be 64 hex characters'
      )
    }
    const workDir = join(layout.workDir, input.buildHex)
    if (dirname(workDir) !== layout.workDir) {
      throw cacheError(
        'BUILD_CACHE_BUILD_ID_INVALID',
        'cache work directory needs a valid build id'
      )
    }
    const metadataPath = join(layout.metaDir, `${input.storageId}.json`)
    /** @type {BuildCacheSlotContext} */
    const context = {
      owner: input.owner,
      ownerKey: input.ownerKey,
      storageId: input.storageId,
      cacheRoot: this.cacheRoot,
      stateDir,
      metadataPath,
      workDir,
    }

    // Validate before reusing a worker or writing this build's lease. A
    // foreign/corrupt document is quarantined through the one-id deletion
    // path. Missing metadata cannot prove provenance for existing state, so
    // it is reset too; a first build has nothing to lose. Well-formed input
    // mismatches are impossible for a correctly derived storage id, but if
    // one is ever present resetting that exact id is the only way the build
    // can be cold rather than accidentally warm.
    const validation = await this.validateAttachment(context, input.metadata, input.buildId)
    const resetsState =
      validation.status === 'quarantine' ||
      (validation.status === 'cold' && validation.reason !== 'leased')
    if (resetsState) {
      await this.stopWorkerForReset(slot, context)
      await this.removeStorageState(input.storageId)
      if (validation.status === 'quarantine') {
        this.logger.warn(
          `cache metadata for owner ${input.ownerKey} was quarantined (${validation.reason}); the build starts cold`
        )
      }
    }
    // This comparison must happen before the lease write updates lastUsedAt:
    // afterwards the newly written current document would always be newest.
    const generationChanged = await this.secretGenerationChanged(
      input.owner,
      input.metadata,
      input.storageId
    )
    /** @type {BuildCacheAttachmentInfo} */
    const cacheValidation = {
      attached: validation.status === 'attach',
      coldReason: validation.status === 'cold' ? validation.reason : null,
      quarantinedReason: validation.status === 'quarantine' ? validation.reason : null,
      secretGenerationChanged: generationChanged,
    }

    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    await chmod(stateDir, 0o700)
    await rm(workDir, { recursive: true, force: true })
    await mkdir(workDir, { recursive: true, mode: 0o700 })
    await chmod(workDir, 0o700)

    let leased = false
    try {
      // Creating the state directory and writing the protection lease is one
      // critical section against eviction for this storage id. Eviction that
      // runs after this sees the lease and skips; eviction that runs before
      // makes this build start from a fresh, cold state.
      await this.withStorageLock(input.storageId, async () => {
        await mkdir(stateDir, { recursive: true, mode: 0o700 })
        await chmod(stateDir, 0o700)
        await this.writeLease(slot, {
          ...context,
          buildId: input.buildId,
          deploymentId: input.deploymentId,
          metadata: input.metadata,
        })
        leased = true
      })

      const reusable =
        slot.worker !== null &&
        slot.storageId === input.storageId &&
        slot.workerKey === input.workerKey
      if (!reusable) {
        if (slot.worker !== null) {
          const previous = {
            ...context,
            storageId: slot.storageId,
            stateDir: join(layout.stateDir, slot.storageId),
            metadataPath: join(layout.metaDir, `${slot.storageId}.json`),
          }
          const stopping = slot.stopWorker
          if (stopping !== null) {
            await stopping(previous)
          } else {
            this.logger.warn(
              `cache worker for owner ${slot.ownerKey} has no stop callback; dropping its reference`
            )
          }
          slot.worker = null
          slot.workerKey = null
          slot.stopWorker = null
        }
        if (typeof input.startWorker !== 'function') {
          throw cacheError(
            'BUILD_CACHE_WORKER_UNAVAILABLE',
            'cache slot needs a worker factory to start its worker'
          )
        }
        const worker = await input.startWorker(context)
        slot.worker = worker ?? {}
        slot.workerKey = input.workerKey
        slot.stopWorker = input.stopWorker ?? null
        slot.storageId = input.storageId
      }

      let released = false
      /** @type {Promise<void> | null} */
      let releasePromise = null
      /** @type {() => void} */
      let resolveDone = () => {}
      /** @type {Promise<void>} */
      const done = new Promise((resolve) => {
        resolveDone = /** @type {() => void} */ (resolve)
      })
      /** @type {BuildCacheSlotHandle} */
      const handle = {
        owner: input.owner,
        storageId: input.storageId,
        buildId: input.buildId,
        deploymentId: input.deploymentId,
        cacheRoot: this.cacheRoot,
        stateDir,
        metadataPath,
        workDir,
        worker: slot.worker,
        cacheValidation,
        renewLease: async () => {
          if (released) return false
          return this.renewLease(slot, {
            ...context,
            buildId: input.buildId,
            deploymentId: input.deploymentId,
            metadata: input.metadata,
          })
        },
        release: () => {
          if (releasePromise !== null) return releasePromise
          released = true
          // Release cleanup runs inline, not through the slot queue: a
          // queued acquire waits on `done` above, and queueing the cleanup
          // behind that acquire would deadlock the owner slot.
          releasePromise = (async () => {
            try {
              await this.clearLease(slot, {
                ...context,
                buildId: input.buildId,
                deploymentId: input.deploymentId,
                metadata: input.metadata,
              }).catch((error) => {
                this.logger.warn(
                  `cache lease for build ${input.buildId} could not be cleared: ${this.describe(error)}`
                )
              })
              await rm(workDir, { recursive: true, force: true }).catch((error) => {
                this.logger.warn(
                  `cache work directory for build ${input.buildId} could not be removed: ${this.describe(error)}`
                )
              })
            } finally {
              if (slot.activeHandle === handle) {
                slot.activeHandle = null
                slot.activeDone = null
              }
              if (slot.activeHandle === null) {
                if (slot.worker !== null) this.scheduleIdleStop(slot, context)
                // A build whose worker was stopped for a safety reset (for
                // example secret-leak quarantine) leaves an empty slot that
                // nothing else would drop.
                else this.releaseIdleSlot(slot)
              }
              resolveDone()
            }
          })()
          return releasePromise
        },
      }
      slot.activeHandle = handle
      slot.activeDone = done
      slot.storageId = input.storageId
      return handle
    } catch (error) {
      if (leased) {
        await this.clearLease(slot, {
          ...context,
          buildId: input.buildId,
          deploymentId: input.deploymentId,
          metadata: input.metadata,
        }).catch(() => {})
      }
      await rm(workDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  /**
   * Build the metadata document for one lease write, preserving the
   * creation time and recorded size of the document already stored for this
   * storage id. Lease-only rewrites (renewal, release) go through the same
   * builder so no field ever appears or disappears accidentally.
   *
   * @param {Record<string, unknown> | null} existing
   * @param {{
   *   owner: BuildCacheOwner,
   *   storageId: string,
   *   buildId: string,
   *   deploymentId: string | null,
   *   metadata: BuildCacheSlotMetadataInput,
   *   lease: { buildId: string, expiresAt: string } | null,
   * }} input
   * @returns {Record<string, unknown>}
   */
  metadataDocument(existing, input) {
    const now = new Date(this.clock.now()).toISOString()
    const created = metadataString(existing, 'createdAt')
    const sizeBytes =
      existing && Number.isSafeInteger(existing.sizeBytes) && Number(existing.sizeBytes) >= 0
        ? Number(existing.sizeBytes)
        : 0
    return {
      version: BUILD_CACHE_METADATA_VERSION,
      storageId: input.storageId,
      cacheScope: input.metadata.cacheScope,
      owner: input.owner,
      dockerfilePath: input.metadata.dockerfilePath,
      target: input.metadata.target,
      platform: input.metadata.platform,
      buildArgsHash: input.metadata.buildArgsHash,
      strategy: input.metadata.strategy,
      builder: input.metadata.builder,
      secretGeneration: input.metadata.secretGeneration,
      createdAt: created ?? now,
      lastUsedAt: now,
      lastBuildId: input.buildId,
      lastDeploymentId: input.deploymentId,
      sizeBytes,
      state: 'idle',
      lease: input.lease,
    }
  }

  /**
   * @param {BuildCacheSlotInternal} slot
   * @param {BuildCacheSlotContext & { buildId: string, deploymentId: string | null, metadata: BuildCacheSlotMetadataInput }} input
   * @param {boolean} [renew]
   * @returns {Promise<boolean>}
   */
  async writeLease(slot, input, renew = false) {
    const existing = await readBuildCacheMetadataFile(input.metadataPath)
    if (renew) {
      const lease = existing?.lease
      if (!isRecord(lease) || lease.buildId !== input.buildId) return false
    }
    const document = this.metadataDocument(existing, {
      owner: input.owner,
      storageId: input.storageId,
      buildId: input.buildId,
      deploymentId: input.deploymentId,
      metadata: input.metadata,
      lease: {
        buildId: input.buildId,
        expiresAt: new Date(this.clock.now() + this.leaseMs).toISOString(),
      },
    })
    await writeBuildCacheMetadataFile(input.metadataPath, document)
    return true
  }

  /**
   * @param {BuildCacheSlotInternal} slot
   * @param {BuildCacheSlotContext & { buildId: string, deploymentId: string | null, metadata: BuildCacheSlotMetadataInput }} input
   * @returns {Promise<boolean>}
   */
  async renewLease(slot, input) {
    return this.writeLease(slot, input, true)
  }

  /**
   * @param {BuildCacheSlotInternal} slot
   * @param {BuildCacheSlotContext & { buildId: string, deploymentId: string | null, metadata: BuildCacheSlotMetadataInput }} input
   * @returns {Promise<void>}
   */
  async clearLease(slot, input) {
    const existing = await readBuildCacheMetadataFile(input.metadataPath)
    if (existing === null) return
    const lease = existing.lease
    if (!isRecord(lease) || lease.buildId !== input.buildId) return
    const document = this.metadataDocument(existing, {
      owner: input.owner,
      storageId: input.storageId,
      buildId: input.buildId,
      deploymentId: input.deploymentId,
      metadata: input.metadata,
      lease: null,
    })
    // Clearing a lease is not a use: keep the recorded lastUsedAt intact.
    document.lastUsedAt = metadataString(existing, 'lastUsedAt') ?? document.lastUsedAt
    await writeBuildCacheMetadataFile(input.metadataPath, document)
  }

  /**
   * Stop every running worker and every idle timer. State and metadata stay
   * on disk for the next start; this is the shutdown counterpart of the
   * idle stop, not a deletion.
   *
   * @returns {Promise<void>}
   */
  async close() {
    this.closed = true
    const slots = [...this.slots.values()]
    for (const slot of slots) this.cancelIdleTimer(slot)
    await Promise.all(slots.map((slot) => slot.chain))
    // An idle stop may already be running outside the chain; finish it
    // before the shutdown stop so a worker is never stopped twice at once.
    await Promise.all(slots.map((slot) => slot.stopping ?? Promise.resolve()))
    await Promise.all(
      slots.map(async (slot) => {
        if (slot.worker === null || slot.stopWorker === null) return
        const layout = buildCacheLayoutPaths(this.cacheRoot)
        await this.stopWorker(slot, {
          owner: slot.owner,
          ownerKey: slot.ownerKey,
          storageId: slot.storageId,
          cacheRoot: this.cacheRoot,
          stateDir: join(layout.stateDir, slot.storageId),
          metadataPath: join(layout.metaDir, `${slot.storageId}.json`),
          workDir: layout.workDir,
        })
      })
    )
    this.slots.clear()
  }

  /**
   * Number of slots that currently hold a running worker. Exposed for
   * tests and for the eviction step's protected-set accounting.
   *
   * @returns {number}
   */
  runningWorkerCount() {
    let count = 0
    for (const slot of this.slots.values()) {
      if (slot.worker !== null) count += 1
    }
    return count
  }

  /**
   * Storage ids that are attached in this process: a live build holds the
   * slot, or its worker is still running. Eviction never selects these.
   *
   * @returns {string[]}
   */
  protectedStorageIds() {
    const ids = new Set()
    for (const slot of this.slots.values()) {
      if (slot.activeHandle !== null || slot.worker !== null) ids.add(slot.storageId)
    }
    return [...ids]
  }

  /**
   * @param {string} storageId
   * @returns {boolean} true when a live build or a running worker protects
   *   this storage id in this process
   */
  isStorageAttached(storageId) {
    for (const slot of this.slots.values()) {
      if (slot.storageId !== storageId) continue
      if (slot.activeHandle !== null || slot.worker !== null) return true
    }
    return false
  }
}

/**
 * Stable local daemon name for one cache slot. The name hashes the owner
 * tuple and the storage id instead of embedding either, so `docker ps`
 * output never carries the storage id that must stay out of logs (§5.3).
 *
 * @param {BuildCacheOwner} owner
 * @param {string} storageId
 * @returns {string}
 */
export function buildCacheSlotContainerName(owner, storageId) {
  const validatedOwner = validateBuildCacheOwner(owner)
  const validatedStorageId = validateBuildCacheStorageId(storageId)
  const digest = createHash('sha256')
    .update(`${buildCacheOwnerKey(validatedOwner)}\0${validatedStorageId}`)
    .digest('hex')
  return `ofbk-${digest.slice(0, 24)}`
}
