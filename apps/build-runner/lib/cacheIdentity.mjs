import { deriveBuildCacheIdentity } from 'openflare-build-cache'
import { RunnerError } from 'openflare-runner-core'
import { buildCacheOwnerFromClaim, validateBuildCacheOwner } from './cacheSlots.mjs'

/**
 * Cache identity derivation for one claimed build (docs/build-cache.md
 * §4.1, §5.1, §5.3). The scope key, secret generation and storage id come
 * from the pure `openflare-build-cache` policy module so the runner and the
 * policy tests can never drift apart; this module only maps claim fields
 * onto that policy input and decides whether caching applies at all.
 *
 * A claim whose owner tuple is incomplete, or whose recorded cache policy
 * is not `per-project`, is a cache-off build (§12): the runner never
 * invents an owner. Validating already-stored metadata against this
 * identity before attaching it is the next build-cache step (§15 step 4)
 * and is deliberately not done here.
 */

/** The one platform phase 1 builds for (§5.1 keeps it explicit regardless). */
export const BUILD_CACHE_PLATFORM = 'linux/amd64'
export const BUILD_CACHE_FRONTEND = 'dockerfile.v0'

/**
 * @typedef {object} DerivedCacheIdentity
 * @property {import('./cacheSlots.mjs').BuildCacheOwner} owner
 * @property {string} storageId
 * @property {import('./cacheSlots.mjs').BuildCacheSlotMetadataInput} metadata
 */

/**
 * The complete cache owner of a claim, or null when any identifier is
 * missing. Null is the cache-off signal, never an error.
 *
 * @param {import('./claim.mjs').BuildClaim} claim
 * @returns {import('./cacheSlots.mjs').BuildCacheOwner | null}
 */
export function cacheOwnerForClaim(claim) {
  return buildCacheOwnerFromClaim({
    teamId: claim.teamId,
    projectId: claim.projectId,
    environmentId: claim.environmentId,
    containerId: claim.containerId,
  })
}

/**
 * Whether this claim may use a per-owner cache worker: a complete owner
 * tuple plus a recorded `per-project` policy. Anything else keeps the
 * current clean-state per-build behaviour.
 *
 * @param {import('./claim.mjs').BuildClaim} claim
 * @returns {boolean}
 */
export function claimCacheEnabled(claim) {
  if (claim.cachePolicy?.mode !== 'per-project') return false
  return cacheOwnerForClaim(claim) !== null
}

/**
 * Derive the cache identity for one claim. `buildkitVersion` is the pinned
 * executor image reference, so a builder upgrade selects a new scope
 * instead of silently reusing incompatible state (§5.1).
 *
 * @param {import('./claim.mjs').BuildClaim} claim
 * @param {Uint8Array} runnerCacheKey 32-byte local runner key (§5.3)
 * @param {string} buildkitVersion pinned BuildKit image reference
 * @returns {DerivedCacheIdentity}
 */
export function deriveCacheIdentityForClaim(claim, runnerCacheKey, buildkitVersion) {
  const owner = validateBuildCacheOwner({
    teamId: claim.teamId,
    projectId: claim.projectId,
    environmentId: claim.environmentId,
    containerId: claim.containerId,
  })
  /** @type {import('openflare-build-cache').BuildCacheStrategy} */
  const strategy =
    claim.strategy === 'generated'
      ? {
          kind: 'generated',
          version: claim.strategyVersion,
          templateId: claim.templateId ?? '',
        }
      : { kind: 'dockerfile', version: claim.strategyVersion }
  const builder = { buildkitVersion, frontend: BUILD_CACHE_FRONTEND }
  /** @type {import('openflare-build-cache').BuildCacheSecretSet} */
  const secrets = claim.buildEnvironment.map(
    (variable) => /** @type {readonly [string, string]} */ ([variable.name, variable.value])
  )
  try {
    const identity = deriveBuildCacheIdentity(
      {
        owner,
        dockerfilePath: claim.dockerfile,
        target: claim.target,
        platform: BUILD_CACHE_PLATFORM,
        buildArgs: claim.buildArgs,
        strategy,
        builder,
      },
      runnerCacheKey,
      secrets
    )
    return {
      owner,
      storageId: identity.storageId,
      metadata: {
        cacheScope: identity.cacheScope,
        dockerfilePath: claim.dockerfile,
        target: claim.target,
        platform: BUILD_CACHE_PLATFORM,
        buildArgsHash: identity.buildArgsHash,
        strategy:
          /** @type {import('./cacheSlots.mjs').BuildCacheSlotMetadataInput['strategy']} */ (
            strategy
          ),
        builder,
        secretGeneration: identity.secretGeneration,
      },
    }
  } catch (error) {
    if (error instanceof RunnerError) throw error
    throw new RunnerError(
      'BUILD_CACHE_IDENTITY_INVALID',
      'claimed build does not carry a usable build-cache identity',
      { cause: error, step: 'build' }
    )
  }
}
