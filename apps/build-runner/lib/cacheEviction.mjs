import { randomBytes } from 'node:crypto'
import { lstat, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  accountBuildCacheSize,
  planBuildCacheEviction,
  validateCacheDeletionTarget,
} from 'openflare-build-cache'
import { systemClock } from 'openflare-runner-core'
import {
  BUILD_CACHE_MEASURE_MAX_ENTRIES,
  buildCacheOwnerFromClaim,
  EVICTION_DIR,
  ensureBuildCacheLayout,
  readBuildCacheMetadataFile,
  validateBuildCacheRoot,
  validateBuildCacheStorageId,
  writeBuildCacheMetadataFile,
} from './cacheSlots.mjs'

/**
 * Periodic and post-build cache eviction (docs/build-cache.md §8.3, §8.4,
 * §8.5).
 *
 * A pass snapshots owner state directories, measures them, plans through the
 * pure policy module and deletes only whole owner state directories. It never
 * runs a builder or engine prune and never touches host images, volumes,
 * networks or entries whose name is not a generated hex storage id.
 *
 * Protection comes from three sources:
 *
 * - an attached cache in this process (an active build slot or running worker);
 * - an unexpired metadata protection lease, plus a short grace period so a
 *   requeued build does not race eviction before its lease is renewed;
 * - the queued-owner snapshot from the latest claim. When no snapshot has
 *   been received the pass protects leases and workers only and reports a
 *   degraded state, as the design allows.
 */

export const DEFAULT_BUILD_CACHE_LEASE_GRACE_MS = 60_000
export const DEFAULT_BUILD_CACHE_MEASURE_MAX_ENTRIES = BUILD_CACHE_MEASURE_MAX_ENTRIES
export const DEFAULT_BUILD_CACHE_MEASURE_TIMEOUT_MS = 10_000

const STORAGE_ID = /^[0-9a-f]{64}$/

/**
 * @typedef {object} BuildCacheEvictionConfig
 * @property {number} capBytes
 * @property {number} targetBytes
 * @property {number} ttlMs
 * @property {number} perOwnerMaxBytes
 * @property {number} [perOwnerMaxEntries]
 * @property {number} evictionIntervalMs
 */

/**
 * @typedef {object} BuildCacheEvictionEntry
 * @property {string} storageId
 * @property {import('./cacheSlots.mjs').BuildCacheOwner} owner
 * @property {number} sizeBytes
 * @property {number} lastUsedAt
 * @property {boolean} measurable
 * @property {boolean} [corrupt]
 * @property {number | null} leaseExpiresAt
 * @property {boolean} metadataValid
 */

/**
 * @typedef {object} BuildCacheEvictionResult
 * @property {'startup' | 'periodic' | 'post-build' | 'manual'} reason
 * @property {import('openflare-build-cache').BuildCacheEvictionPlan} plan
 * @property {number} deleted
 * @property {number} failed
 * @property {number} freedBytes
 * @property {number} remainingBytes
 * @property {boolean} overCapacity
 * @property {boolean} admitNewWrites
 * @property {boolean} capacityEstablished
 * @property {number} unmeasurableRetainedCount
 * @property {boolean} degraded
 * @property {number} enqueuedOwners
 */

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
function nonNegativeInteger(value, field) {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`${field} must be a non-negative safe integer`)
  }
  return Number(value)
}

/**
 * @param {Record<string, unknown>} metadata
 * @param {string} field
 * @returns {number | null}
 */
function timestampField(metadata, field) {
  const value = metadata[field]
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {import('./cacheSlots.mjs').BuildCacheOwner} left
 * @param {import('./cacheSlots.mjs').BuildCacheOwner} right
 * @returns {boolean}
 */
function sameOwner(left, right) {
  return (
    left.teamId === right.teamId &&
    left.projectId === right.projectId &&
    left.environmentId === right.environmentId &&
    left.containerId === right.containerId
  )
}

/**
 * Read the small part of one metadata document that eviction needs. A
 * malformed document is not trusted: the owner is replaced by a per-state
 * placeholder so it can never match queued-owner protection, and the state is
 * marked corrupt so the planner selects it. Size measurability stays
 * independent: a complete scan of corrupt state still establishes its bytes.
 *
 * @param {Record<string, unknown> | null} metadata
 * @param {string} storageId
 * @param {number} now
 * @returns {BuildCacheEvictionEntry | null}
 */
function entryFromMetadata(metadata, storageId, now) {
  if (metadata === null) {
    return {
      storageId,
      owner: {
        teamId: 'corrupt',
        projectId: 'corrupt',
        environmentId: 'corrupt',
        containerId: `corrupt-${storageId}`,
      },
      sizeBytes: 0,
      lastUsedAt: now,
      measurable: true,
      corrupt: true,
      leaseExpiresAt: null,
      metadataValid: false,
    }
  }

  const owner = buildCacheOwnerFromClaim(metadata.owner)
  const lastUsedAt = timestampField(metadata, 'lastUsedAt')
  const state = metadata.state
  const lease = metadata.lease
  /** @type {number | null} */
  let leaseExpiresAt = null
  /** @type {boolean} */
  let leaseValid = lease === null || lease === undefined
  if (isRecord(lease)) {
    leaseExpiresAt = timestampField(lease, 'expiresAt')
    leaseValid =
      typeof lease.buildId === 'string' && lease.buildId.length > 0 && leaseExpiresAt !== null
  } else if (lease !== null && lease !== undefined) {
    leaseValid = false
  }
  const metadataValid =
    metadata.storageId === storageId &&
    owner !== null &&
    lastUsedAt !== null &&
    leaseValid &&
    (state === 'idle' || state === 'evicting' || state === 'quarantined')

  return {
    storageId,
    // A per-storage placeholder keeps corrupt entries from collapsing into
    // one owner group and from ever matching a queued owner.
    owner:
      owner ??
      /** @type {import('./cacheSlots.mjs').BuildCacheOwner} */ ({
        teamId: 'corrupt',
        projectId: 'corrupt',
        environmentId: 'corrupt',
        containerId: `corrupt-${storageId}`,
      }),
    sizeBytes: 0,
    lastUsedAt: lastUsedAt ?? now,
    measurable: true,
    corrupt: !metadataValid || state !== 'idle',
    leaseExpiresAt,
    metadataValid,
  }
}

/**
 * Single-flight, periodic cache eviction for one build runner.
 */
export class BuildCacheEvictionManager {
  /**
   * @param {{
   *   cacheRoot: string,
   *   config: BuildCacheEvictionConfig,
   *   slots?: {
   *     protectedStorageIds?: () => string[],
   *     isStorageAttached?: (storageId: string) => boolean,
   *     withStorageLock?: <T>(storageId: string, task: () => Promise<T>) => Promise<T>,
   *   } | null,
   *   clock?: import('openflare-runner-core').RunnerClock,
   *   logger?: { info(message: string): void, warn(message: string): void, error(message: string): void },
   *   metrics?: import('openflare-build-cache').BuildCacheMetrics | null,
   *   leaseGraceMs?: number,
   *   measureMaxEntries?: number,
   *   measureTimeoutMs?: number,
   * }} options
   */
  constructor(options) {
    this.cacheRoot = validateBuildCacheRoot(options.cacheRoot)
    const config = options.config
    this.capBytes = nonNegativeInteger(config.capBytes, 'capBytes')
    this.targetBytes = nonNegativeInteger(config.targetBytes, 'targetBytes')
    this.ttlMs = nonNegativeInteger(config.ttlMs, 'ttlMs')
    this.perOwnerMaxBytes = nonNegativeInteger(config.perOwnerMaxBytes, 'perOwnerMaxBytes')
    this.perOwnerMaxEntries = nonNegativeInteger(
      config.perOwnerMaxEntries ?? 0,
      'perOwnerMaxEntries'
    )
    this.evictionIntervalMs = nonNegativeInteger(config.evictionIntervalMs, 'evictionIntervalMs')
    if (this.evictionIntervalMs < 1_000) {
      throw new Error('evictionIntervalMs must be at least 1000')
    }
    if (this.targetBytes > this.capBytes) {
      throw new Error('targetBytes must not exceed capBytes')
    }
    this.leaseGraceMs = nonNegativeInteger(
      options.leaseGraceMs ?? DEFAULT_BUILD_CACHE_LEASE_GRACE_MS,
      'leaseGraceMs'
    )
    this.measureMaxEntries = nonNegativeInteger(
      options.measureMaxEntries ?? DEFAULT_BUILD_CACHE_MEASURE_MAX_ENTRIES,
      'measureMaxEntries'
    )
    this.measureTimeoutMs = nonNegativeInteger(
      options.measureTimeoutMs ?? DEFAULT_BUILD_CACHE_MEASURE_TIMEOUT_MS,
      'measureTimeoutMs'
    )
    this.slots = options.slots ?? null
    this.metrics = options.metrics ?? null
    this.clock = options.clock ?? systemClock
    this.logger = options.logger ?? { info: () => {}, warn: () => {}, error: () => {} }

    /** @type {import('./cacheSlots.mjs').BuildCacheOwner[]} */
    this.protectedOwners = []
    this.protectedOwnersAvailable = false
    // No pass has established capacity yet, so admission starts closed.
    this.admitWrites = false
    /** @type {Promise<BuildCacheEvictionResult> | null} */
    this.inFlight = null
    /** @type {unknown} */
    this.timer = null
    this.stopped = false
    /** @type {Promise<Awaited<ReturnType<typeof ensureBuildCacheLayout>>> | null} */
    this.layoutPromise = null
    this.counters = {
      passes: 0,
      singleFlightSkips: 0,
      degradedPasses: 0,
      overCapacityPasses: 0,
      evictions: 0,
      failedDeletions: 0,
      freedBytes: 0,
    }
  }

  /** @returns {Promise<Awaited<ReturnType<typeof ensureBuildCacheLayout>>>} */
  layout() {
    if (this.layoutPromise === null) {
      const promise = ensureBuildCacheLayout(this.cacheRoot)
      this.layoutPromise = promise
      // A transient layout failure must not poison every later pass: clear
      // the cached rejection so the next pass retries the layout.
      promise.catch(() => {
        if (this.layoutPromise === promise) this.layoutPromise = null
      })
    }
    return this.layoutPromise
  }

  /**
   * Record the bounded queued-owner snapshot from a claim. `available` is
   * false when the claim carried no snapshot (legacy plane or no claimed
   * job); eviction then falls back to leases and running workers only.
   *
   * @param {readonly import('./cacheSlots.mjs').BuildCacheOwner[]} owners
   * @param {boolean} available
   */
  updateProtectedOwners(owners, available) {
    if (!available) {
      this.protectedOwners = []
      this.protectedOwnersAvailable = false
      return
    }
    /** @type {import('./cacheSlots.mjs').BuildCacheOwner[]} */
    const validated = []
    for (const owner of owners) {
      const copy = buildCacheOwnerFromClaim(owner)
      if (copy !== null) validated.push(copy)
    }
    this.protectedOwners = validated
    this.protectedOwnersAvailable = true
  }

  /** @returns {boolean} whether a new cache write may be admitted */
  admitNewWrites() {
    return this.admitWrites
  }

  /**
   * Start the periodic pass. Schedule the next pass only after the previous
   * one settles, so passes can never pile up.
   */
  start() {
    if (this.stopped || this.timer !== null) return
    this.scheduleNext()
  }

  scheduleNext() {
    if (this.stopped) return
    const timer = this.clock.setTimeout(() => {
      this.timer = null
      this.run('periodic')
        .then(
          () => undefined,
          (error) => {
            this.logger.warn(`periodic cache eviction failed: ${this.describe(error)}`)
          }
        )
        .finally(() => {
          this.scheduleNext()
        })
    }, this.evictionIntervalMs)
    this.timer = timer
    if (timer !== null && typeof timer === 'object' && 'unref' in timer) {
      ;/** @type {{ unref(): void }} */ (timer).unref()
    }
  }

  /** Stop the periodic timer. A running pass is allowed to finish. */
  stop() {
    this.stopped = true
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** Alias used by the runner lifecycle. */
  async close() {
    this.stop()
    await this.inFlight?.catch(() => {})
  }

  /**
   * Run one pass. Concurrent callers share the in-flight pass (single-flight
   * per runner); the design forbids overlapping eviction passes.
   *
   * @param {'startup' | 'periodic' | 'post-build' | 'manual'} [reason]
   * @returns {Promise<BuildCacheEvictionResult>}
   */
  run(reason = 'manual') {
    if (this.inFlight !== null) {
      this.counters.singleFlightSkips += 1
      return this.inFlight
    }
    const pass = this.runPass(reason).catch((error) => {
      // A scan or deletion-pass error leaves capacity unestablished. Keep the
      // admission gate closed instead of reusing a stale successful result.
      this.admitWrites = false
      throw error
    })
    this.inFlight = pass
    pass
      .then(
        () => undefined,
        () => undefined
      )
      .then(() => {
        if (this.inFlight === pass) this.inFlight = null
      })
    return pass
  }

  /**
   * @param {'startup' | 'periodic' | 'post-build' | 'manual'} reason
   * @returns {Promise<BuildCacheEvictionResult>}
   */
  async runPass(reason) {
    this.counters.passes += 1
    const now = this.clock.now()
    const layout = await this.layout()
    let entries = await this.collectEntries(layout, now)
    let attached = new Set(this.slots?.protectedStorageIds?.() ?? [])
    if (
      reason === 'post-build' &&
      entries.some(
        (entry) =>
          !entry.measurable && (attached.has(entry.storageId) || this.leaseActive(entry, now))
      )
    ) {
      // A live worker can still be changing files as the build finishes.
      // Close admission and take one fresh, bounded snapshot before planning
      // any deletion. Never combine partial totals or reuse stale protections.
      this.admitWrites = false
      this.logger.warn('incomplete post-build cache measurement, checking protected state again')
      entries = await this.collectEntries(layout, now)
      attached = new Set(this.slots?.protectedStorageIds?.() ?? [])
    }
    const protectedStorageIds = entries
      .filter((entry) => attached.has(entry.storageId) || this.leaseActive(entry, now))
      .map((entry) => entry.storageId)
    const deferred = this.protectedOwnersAvailable ? this.protectedOwners : []

    const plan = planBuildCacheEviction({
      entries: entries.map((entry) => ({
        storageId: entry.storageId,
        owner: entry.owner,
        sizeBytes: entry.sizeBytes,
        lastUsedAt: entry.lastUsedAt,
        measurable: entry.measurable,
        corrupt: entry.corrupt,
        protected: protectedStorageIds.includes(entry.storageId),
      })),
      capBytes: this.capBytes,
      targetBytes: this.targetBytes,
      ttlMs: this.ttlMs,
      perOwnerMaxBytes: this.perOwnerMaxBytes,
      perOwnerMaxEntries: this.perOwnerMaxEntries,
      now,
      protectedStorageIds,
      ...(this.protectedOwnersAvailable ? { queuedOwners: deferred } : {}),
    })

    let freedBytes = 0
    let deleted = 0
    let failed = 0
    /** @type {{ reason: import('openflare-build-cache').BuildCacheEvictionMetricReason, sizeBytes: number }[]} */
    const deletedEvictions = []
    /** @type {Set<string>} */
    const deletedStorageIds = new Set()
    for (const eviction of plan.evictions) {
      try {
        const outcome = await this.deleteStorage(eviction.storageId, protectedStorageIds)
        if (outcome.deleted) {
          deleted += 1
          freedBytes += eviction.sizeBytes
          deletedStorageIds.add(eviction.storageId)
          // The planner's ttl/lru/corrupt reasons are the §9.2 reasons.
          deletedEvictions.push({ reason: eviction.reason, sizeBytes: eviction.sizeBytes })
        } else {
          failed += 1
        }
      } catch (error) {
        failed += 1
        this.counters.failedDeletions += 1
        this.logger.warn(`cache eviction could not delete one owner state: ${this.describe(error)}`)
      }
    }

    const remainingEntries = entries.filter((entry) => !deletedStorageIds.has(entry.storageId))
    const unmeasurableRetainedCount = remainingEntries.filter(
      (entry) => entry.measurable === false
    ).length
    const capacityEstablished = unmeasurableRetainedCount === 0
    // Measured bytes are exact for measurable entries but only a lower bound
    // for unmeasurable ones. Deletion outcomes therefore decide capacity from
    // the entries that actually remain, not from the optimistic plan.
    const remainingBytes = plan.totalBytes - freedBytes
    const overCapacity = remainingBytes > this.capBytes || !capacityEstablished
    this.admitWrites = capacityEstablished && remainingBytes < this.capBytes

    const degraded = !this.protectedOwnersAvailable
    this.counters.degradedPasses += degraded ? 1 : 0
    this.counters.overCapacityPasses += overCapacity ? 1 : 0
    this.counters.evictions += deleted
    this.counters.freedBytes += freedBytes

    if (!capacityEstablished) {
      this.logger.warn(
        `build cache capacity cannot be established: ${unmeasurableRetainedCount} retained owner state(s) are unmeasurable; new cache writes are refused`
      )
    } else if (overCapacity) {
      this.logger.warn(
        `build cache is over capacity: at least ${remainingBytes} of ${this.capBytes} bytes retained; new cache writes are refused`
      )
    }
    if (degraded) {
      this.logger.warn(
        'build cache eviction has no queued-owner snapshot; protecting active leases and workers only'
      )
    }
    this.logger.info(
      `cache eviction (${reason}): deleted ${deleted} of ${plan.evictions.length} owner states, ` +
        `freed ${freedBytes} bytes, remaining ${remainingBytes}, protected ${plan.protectedBytes}, ` +
        `unmeasurable retained: ${unmeasurableRetainedCount}, over capacity: ${overCapacity}, degraded: ${degraded}`
    )

    if (this.metrics !== null) {
      try {
        if (deletedEvictions.length > 0) this.metrics.recordEvictions(deletedEvictions)
        if (overCapacity) this.metrics.recordOverCapacityPass()
        // Protection for the gauge mirrors the planner: attached or leased
        // storage ids, plus every remaining state of snapshot-queued owners.
        /** @type {Set<string>} */
        const protectedSnapshotIds = new Set(protectedStorageIds)
        if (this.protectedOwnersAvailable) {
          for (const entry of entries) {
            if (
              !deletedStorageIds.has(entry.storageId) &&
              this.protectedOwners.some((owner) => sameOwner(owner, entry.owner)) &&
              entry.metadataValid
            ) {
              protectedSnapshotIds.add(entry.storageId)
            }
          }
        }
        this.metrics.setSnapshot({
          // Corrupt entries have no trustworthy owner (their placeholder
          // embeds a storage id fragment) and must never become metric
          // labels; they still count towards the total entry gauge.
          entries: remainingEntries
            .filter((entry) => entry.metadataValid)
            .map((entry) => ({
              owner: {
                teamId: entry.owner.teamId,
                projectId: entry.owner.projectId,
                containerId: entry.owner.containerId,
              },
              sizeBytes: entry.sizeBytes,
            })),
          protectedEntries: remainingEntries.filter((entry) =>
            protectedSnapshotIds.has(entry.storageId)
          ).length,
          totalEntries: remainingEntries.length,
        })
      } catch (error) {
        this.logger.warn(`cache eviction metrics could not be recorded: ${this.describe(error)}`)
      }
    }

    return {
      reason,
      plan,
      deleted,
      failed,
      freedBytes,
      remainingBytes,
      overCapacity,
      admitNewWrites: this.admitWrites,
      capacityEstablished,
      unmeasurableRetainedCount,
      degraded,
      enqueuedOwners: this.protectedOwners.length,
    }
  }

  /**
   * @param {BuildCacheEvictionEntry} entry
   * @param {number} now
   * @returns {boolean}
   */
  leaseActive(entry, now) {
    return entry.leaseExpiresAt !== null && entry.leaseExpiresAt + this.leaseGraceMs > now
  }

  /**
   * Snapshot every generated state directory. Non-hex names, symlinks and
   * files are never treated as owner state and are never deleted.
   *
   * @param {Awaited<ReturnType<typeof ensureBuildCacheLayout>>} layout
   * @param {number} now
   * @returns {Promise<BuildCacheEvictionEntry[]>}
   */
  async collectEntries(layout, now) {
    /** @type {BuildCacheEvictionEntry[]} */
    const entries = []
    let dirents
    try {
      dirents = await readdir(layout.stateDir, { withFileTypes: true })
    } catch (error) {
      if (isRecord(error) && /** @type {{ code?: unknown }} */ (error).code === 'ENOENT') {
        return entries
      }
      throw error
    }
    for (const dirent of dirents) {
      if (!STORAGE_ID.test(dirent.name)) continue
      const stateDirectory = join(layout.stateDir, dirent.name)
      if (dirname(stateDirectory) !== layout.stateDir) continue
      // Never follow a symlink: a link named like a storage id is not state.
      // A disappearing entry is a benign race, but any other stat failure
      // means the scan is incomplete and must fail rather than omit usage.
      const stat = await lstat(stateDirectory).catch((error) => {
        if (isRecord(error) && /** @type {{ code?: unknown }} */ (error).code === 'ENOENT') {
          return null
        }
        throw error
      })
      if (stat === null || !stat.isDirectory() || stat.isSymbolicLink()) continue

      const metadataPath = join(layout.metaDir, `${dirent.name}.json`)
      const metadata = await readBuildCacheMetadataFile(metadataPath)
      const entry = entryFromMetadata(metadata, dirent.name, now)
      if (entry === null) continue
      const measurement = await this.measureState(stateDirectory, metadataPath)
      entry.sizeBytes = measurement.sizeBytes
      if (!measurement.measurable) entry.measurable = false
      entries.push(entry)
    }
    return entries
  }

  /**
   * Sum allocated blocks under one state directory, deduplicating hardlinks.
   * A failed or truncated traversal is unmeasurable: eviction must never
   * assume an unmeasured state is small.
   *
   * @param {string} stateDirectory
   * @param {string} metadataPath
   * @returns {Promise<import('openflare-build-cache').BuildCacheSizeMeasurement>}
   */
  async measureState(stateDirectory, metadataPath) {
    /** @type {import('openflare-build-cache').BuildCacheStatEntry[]} */
    const stats = []
    /** @type {string[]} */
    const pending = [stateDirectory]
    const deadline = this.clock.now() + this.measureTimeoutMs
    let truncated = false
    let unreadable = false

    while (pending.length > 0) {
      if (this.clock.now() > deadline) {
        truncated = true
        break
      }
      const directory = pending.pop()
      if (directory === undefined) break
      let dirents
      try {
        dirents = await readdir(directory, { withFileTypes: true })
      } catch {
        unreadable = true
        break
      }
      for (const dirent of dirents) {
        // A single flat directory can hold far more entries than the cap, so
        // the bound must be re-checked inside the directory, not only before
        // it is walked. Directories count toward the traversal budget as well
        // even though accountBuildCacheSize skips them for byte accounting.
        if (stats.length >= this.measureMaxEntries || this.clock.now() > deadline) {
          truncated = true
          break
        }
        const child = join(directory, dirent.name)
        let stat
        try {
          stat = await lstat(child)
        } catch {
          unreadable = true
          break
        }
        stats.push({
          device: String(stat.dev),
          inode: String(stat.ino),
          allocatedBytes: Number(stat.blocks) * 512,
          kind: stat.isDirectory()
            ? 'directory'
            : stat.isSymbolicLink()
              ? 'symlink'
              : stat.isFile()
                ? 'file'
                : 'other',
        })
        if (stat.isDirectory()) pending.push(child)
      }
      if (truncated || unreadable) break
    }

    // Metadata is part of the state's accounting even though it lives in
    // `meta/` (§8.2).
    try {
      const metadataStat = await lstat(metadataPath)
      if (metadataStat.isFile()) {
        stats.push({
          device: String(metadataStat.dev),
          inode: String(metadataStat.ino),
          allocatedBytes: Number(metadataStat.blocks) * 512,
          kind: 'file',
        })
      }
    } catch {
      // A missing metadata file is already treated as corrupt state.
    }

    return accountBuildCacheSize({
      entries: stats,
      error: unreadable ? 'state-directory-unreadable' : null,
      truncated,
    })
  }

  /**
   * Delete one owner state through the only allowed deletion path. The
   * storage id is validated by the policy module; no path, glob or filter is
   * accepted. Deletion runs under the same per-storage lock as slot acquire.
   *
   * @param {string} storageId
   * @param {readonly string[]} protectedStorageIds
   * @returns {Promise<{ deleted: boolean, reason?: string }>}
   */
  async deleteStorage(storageId, protectedStorageIds) {
    validateBuildCacheStorageId(storageId)
    const deleteUnderLock = async () => {
      if (this.slots?.isStorageAttached?.(storageId) === true) {
        return /** @type {{ deleted: boolean, reason?: string }} */ ({
          deleted: false,
          reason: 'attached',
        })
      }
      const metadataPath = join(this.cacheRoot, 'meta', `${storageId}.json`)
      const metadata = await readBuildCacheMetadataFile(metadataPath)
      if (metadata !== null) {
        const entry = entryFromMetadata(metadata, storageId, this.clock.now())
        if (entry !== null && this.leaseActive(entry, this.clock.now())) {
          return /** @type {{ deleted: boolean, reason?: string }} */ ({
            deleted: false,
            reason: 'leased',
          })
        }
        // A claim may have arrived after the pass snapshot and added this
        // owner to the queued snapshot. Re-check before deleting.
        if (
          entry !== null &&
          this.protectedOwnersAvailable &&
          this.protectedOwners.some((owner) => sameOwner(owner, entry.owner))
        ) {
          return /** @type {{ deleted: boolean, reason?: string }} */ ({
            deleted: false,
            reason: 'queued',
          })
        }
      }

      const target = validateCacheDeletionTarget({
        cacheRoot: this.cacheRoot,
        storageId,
        protectedStorageIds,
      })
      if (!target.ok) return { deleted: false, reason: target.reason }

      if (metadata !== null) {
        await writeBuildCacheMetadataFile(target.target.metadataPath, {
          ...metadata,
          state: 'evicting',
          lease: null,
        })
      }

      const temporary = join(
        this.cacheRoot,
        'state',
        `.evict-${storageId}-${randomBytes(8).toString('hex')}`
      )
      if (!EVICTION_DIR.test(basename(temporary))) {
        throw new Error('temporary eviction name is invalid')
      }
      let renamed = false
      try {
        await rename(target.target.stateDirectory, temporary)
        renamed = true
      } catch (error) {
        if (!(isRecord(error) && /** @type {{ code?: unknown }} */ (error).code === 'ENOENT')) {
          throw error
        }
      }
      if (renamed) await rm(temporary, { recursive: true, force: true })
      await rm(target.target.metadataPath, { force: true })
      return { deleted: true }
    }

    return this.slots?.withStorageLock?.(storageId, deleteUnderLock) ?? deleteUnderLock()
  }

  /** @param {unknown} error @returns {string} */
  describe(error) {
    return error instanceof Error ? error.message : 'unknown cache eviction error'
  }
}
