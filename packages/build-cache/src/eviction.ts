import { dirname, resolve } from 'node:path'
import {
  BuildCachePolicyError,
  type BuildCacheDeletionTargetResult,
  type BuildCacheEviction,
  type BuildCacheEvictionEntry,
  type BuildCacheEvictionInput,
  type BuildCacheEvictionPlan,
  type BuildCacheEvictionReason,
  type BuildCacheOwner,
} from './types.js'

const STORAGE_ID = /^[0-9a-f]{64}$/

interface State {
  readonly entry: BuildCacheEvictionEntry
  readonly protected: boolean
  deleted: boolean
}

function evictionInputError(message: string): BuildCachePolicyError {
  return new BuildCachePolicyError('INVALID_EVICTION_INPUT', message)
}

function requireNonNegativeSafeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw evictionInputError(`${field} must be a non-negative safe integer`)
  return value as number
}

function ownerKey(owner: BuildCacheOwner): string {
  return JSON.stringify([owner.teamId, owner.projectId, owner.environmentId, owner.containerId])
}

function olderFirst(left: State, right: State): number {
  if (left.entry.lastUsedAt !== right.entry.lastUsedAt)
    return left.entry.lastUsedAt - right.entry.lastUsedAt
  return left.entry.storageId < right.entry.storageId
    ? -1
    : left.entry.storageId > right.entry.storageId
      ? 1
      : 0
}

function sumBytes(states: readonly State[]): number {
  return states.reduce((total, state) => total + state.entry.sizeBytes, 0)
}

/**
 * Plan one eviction pass. Never selects an attached or queued entry.
 *
 * Order: TTL-expired oldest-first, corrupt or unmeasurable idle states, the
 * optional per-owner byte and identity-count ceilings, then global LRU down to
 * the target. If protected state alone exceeds the hard cap, the plan refuses
 * new cache writes instead of deleting it.
 *
 * The measured size of an unmeasurable state is only a lower bound. When such
 * a state is retained (normally because it is protected), capacity and target
 * use cannot be proven from that lower bound, so the plan fails closed until a
 * later pass measures the state completely or deletes it.
 */
export function planBuildCacheEviction(input: BuildCacheEvictionInput): BuildCacheEvictionPlan {
  const now = requireNonNegativeSafeInteger(input.now, 'now')
  const capBytes = requireNonNegativeSafeInteger(input.capBytes, 'capBytes')
  const targetBytes = requireNonNegativeSafeInteger(input.targetBytes, 'targetBytes')
  const ttlMs = requireNonNegativeSafeInteger(input.ttlMs, 'ttlMs')
  const perOwnerMaxBytes = requireNonNegativeSafeInteger(
    input.perOwnerMaxBytes ?? 0,
    'perOwnerMaxBytes'
  )
  const perOwnerMaxEntries = requireNonNegativeSafeInteger(
    input.perOwnerMaxEntries ?? 0,
    'perOwnerMaxEntries'
  )
  if (targetBytes > capBytes) throw evictionInputError('targetBytes must not exceed capBytes')

  const protectedIds = new Set(input.protectedStorageIds ?? [])
  const queuedOwners = new Set((input.queuedOwners ?? []).map((owner) => ownerKey(owner)))
  const seenStorageIds = new Set<string>()

  const states: State[] = input.entries.map((entry) => {
    if (typeof entry.storageId !== 'string' || entry.storageId.length === 0)
      throw evictionInputError('entry.storageId must be a non-empty string')
    if (seenStorageIds.has(entry.storageId))
      throw evictionInputError(`duplicate storageId in eviction snapshot: ${entry.storageId}`)
    seenStorageIds.add(entry.storageId)
    requireNonNegativeSafeInteger(entry.sizeBytes, `sizeBytes for ${entry.storageId}`)
    requireNonNegativeSafeInteger(entry.lastUsedAt, `lastUsedAt for ${entry.storageId}`)
    if (typeof entry.owner !== 'object' || entry.owner === null)
      throw evictionInputError(`owner is missing for ${entry.storageId}`)
    return {
      entry,
      protected:
        entry.protected === true ||
        protectedIds.has(entry.storageId) ||
        queuedOwners.has(ownerKey(entry.owner)),
      deleted: false,
    }
  })

  const totalBytes = sumBytes(states)
  const evictions: BuildCacheEviction[] = []

  const evict = (state: State, reason: BuildCacheEvictionReason): void => {
    if (state.deleted || state.protected)
      throw evictionInputError('refusing to evict a deleted or protected cache entry')
    state.deleted = true
    evictions.push({
      storageId: state.entry.storageId,
      owner: state.entry.owner,
      reason,
      sizeBytes: state.entry.sizeBytes,
      lastUsedAt: state.entry.lastUsedAt,
    })
  }

  const cutoff = now - ttlMs
  const expired = states
    .filter((state) => !state.deleted && !state.protected && state.entry.lastUsedAt < cutoff)
    .sort(olderFirst)
  for (const state of expired) evict(state, 'ttl')

  const corrupt = states
    .filter(
      (state) =>
        !state.deleted &&
        !state.protected &&
        (state.entry.corrupt === true || state.entry.measurable === false)
    )
    .sort(olderFirst)
  for (const state of corrupt) evict(state, 'corrupt')

  if (perOwnerMaxBytes > 0 || perOwnerMaxEntries > 0) {
    const groups = new Map<string, State[]>()
    for (const state of states) {
      if (state.deleted) continue
      const key = ownerKey(state.entry.owner)
      const group = groups.get(key)
      if (group === undefined) groups.set(key, [state])
      else group.push(state)
    }
    for (const key of [...groups.keys()].sort()) {
      const group = groups.get(key)
      if (!group) continue
      // Order eligible entries once per owner; the byte and identity ceilings
      // consume the same oldest-first prefix, leaving protected state in place.
      const ordered = group.filter((state) => !state.deleted && !state.protected).sort(olderFirst)
      let nextVictim = 0
      if (perOwnerMaxBytes > 0) {
        let total = sumBytes(group.filter((state) => !state.deleted))
        while (total > perOwnerMaxBytes && nextVictim < ordered.length) {
          const victim = ordered[nextVictim]
          if (!victim) break
          nextVictim += 1
          evict(victim, 'lru')
          total -= victim.entry.sizeBytes
        }
      }
      // A per-owner identity ceiling keeps the number of retained metadata
      // documents finite even when each one is too small to trip a byte cap.
      // Protected state counts as retained but is never selected.
      if (perOwnerMaxEntries > 0) {
        let retained = group.filter((state) => !state.deleted).length
        while (retained > perOwnerMaxEntries && nextVictim < ordered.length) {
          const victim = ordered[nextVictim]
          if (!victim) break
          nextVictim += 1
          evict(victim, 'lru')
          retained -= 1
        }
      }
    }
  }

  let remainingBytes = sumBytes(states.filter((state) => !state.deleted))
  if (remainingBytes > targetBytes) {
    for (const victim of states
      .filter((state) => !state.deleted && !state.protected)
      .sort(olderFirst)) {
      if (remainingBytes <= targetBytes) break
      evict(victim, 'lru')
      remainingBytes -= victim.entry.sizeBytes
    }
  }

  remainingBytes = sumBytes(states.filter((state) => !state.deleted))
  const protectedBytes = sumBytes(states.filter((state) => state.protected && !state.deleted))
  const unmeasurableRetainedCount = states.filter(
    (state) => !state.deleted && state.entry.measurable === false
  ).length
  const capacityEstablished = unmeasurableRetainedCount === 0
  const overCapacity = remainingBytes > capBytes || !capacityEstablished

  return {
    evictions,
    totalBytes,
    freedBytes: totalBytes - remainingBytes,
    remainingBytes,
    protectedBytes,
    unmeasurableRetainedCount,
    capacityEstablished,
    overCapacity,
    admitNewWrites: capacityEstablished && remainingBytes < capBytes,
    targetMet: capacityEstablished && remainingBytes <= targetBytes,
  }
}

/**
 * Validate the only allowed deletion entry point: one hex storage id whose
 * state directory resolves directly under `<cacheRoot>/state`.
 *
 * Callers pass an id, never a path, glob, project name or filter.
 */
export function validateCacheDeletionTarget(input: {
  readonly cacheRoot: string
  readonly storageId: string
  readonly protectedStorageIds?: readonly string[]
}): BuildCacheDeletionTargetResult {
  if (typeof input.storageId !== 'string' || !STORAGE_ID.test(input.storageId))
    return { ok: false, reason: 'invalid-storage-id' }
  if ((input.protectedStorageIds ?? []).includes(input.storageId))
    return { ok: false, reason: 'protected' }
  if (
    typeof input.cacheRoot !== 'string' ||
    input.cacheRoot.length === 0 ||
    input.cacheRoot.includes('\0')
  )
    throw evictionInputError('cacheRoot must be a non-empty path string')

  const stateRoot = resolve(input.cacheRoot, 'state')
  const stateDirectory = resolve(stateRoot, input.storageId)
  if (dirname(stateDirectory) !== stateRoot) return { ok: false, reason: 'invalid-storage-id' }

  return {
    ok: true,
    target: {
      storageId: input.storageId,
      stateDirectory,
      metadataPath: resolve(input.cacheRoot, 'meta', `${input.storageId}.json`),
    },
  }
}
