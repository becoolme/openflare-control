/**
 * Public contracts for the OpenFlare build-cache policy.
 *
 * The module is deliberately pure: it receives identifiers, bytes and already
 * collected filesystem statistics, and returns ids, decisions and plans. A
 * build runner owns the process, directory and network I/O around it.
 */

export const BUILD_CACHE_KEY_VERSION = 1
export const BUILD_CACHE_METADATA_VERSION = 1

export const BUILD_CACHE_SCOPE_DOMAIN = 'of-build-cache-scope-v1'
export const BUILD_CACHE_BUILD_ARGS_DOMAIN = 'of-build-cache-build-args-v1'
export const BUILD_CACHE_SECRET_DOMAIN = 'of-build-cache-secret-v1'
export const BUILD_CACHE_STORAGE_DOMAIN = 'of-build-cache-storage-v1'

export const BUILD_CACHE_NO_SECRETS = 'none'

export const BUILD_CACHE_ERROR_CODES = [
  'INVALID_OWNER',
  'INVALID_DOCKERFILE_PATH',
  'INVALID_TARGET',
  'INVALID_PLATFORM',
  'INVALID_BUILD_ARGS',
  'INVALID_STRATEGY',
  'INVALID_BUILDER',
  'INVALID_RUNNER_KEY',
  'INVALID_SECRETS',
  'INVALID_SCOPE',
  'INVALID_STORAGE_ID',
  'INVALID_CANONICAL_VALUE',
  'INVALID_EVICTION_INPUT',
  'INVALID_METRICS_INPUT',
] as const

export type BuildCacheErrorCode = (typeof BUILD_CACHE_ERROR_CODES)[number]

export class BuildCachePolicyError extends Error {
  readonly code: BuildCacheErrorCode

  constructor(code: BuildCacheErrorCode, message: string) {
    super(message)
    this.name = 'BuildCachePolicyError'
    this.code = code
  }
}

export type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue }

/** The app being built. It is an identifier tuple, never a display name. */
export interface BuildCacheOwner {
  readonly teamId: string
  readonly projectId: string
  readonly environmentId: string
  readonly containerId: string
}

export type BuildCacheStrategyKind = 'dockerfile' | 'generated'

export interface BuildCacheStrategy {
  readonly kind: BuildCacheStrategyKind
  readonly version: string
  /** Required for the generated strategy, ignored for a user Dockerfile. */
  readonly templateId?: string | null
}

export interface BuildCacheBuilder {
  readonly buildkitVersion: string
  readonly frontend: string
}

export interface BuildCacheScopeInput {
  readonly owner: BuildCacheOwner
  readonly dockerfilePath: string
  readonly target: string | null
  readonly platform: string
  readonly buildArgs?: Readonly<Record<string, string>> | null
  readonly strategy: BuildCacheStrategy
  readonly builder: BuildCacheBuilder
}

export interface BuildCacheIdentity {
  /** Public, log-safe SHA-256 over non-secret build inputs. */
  readonly cacheScope: string
  /** SHA-256 over the sorted, per-value hashed public build arguments. */
  readonly buildArgsHash: string
  /** Keyed HMAC of the secret set, or the literal `none`. */
  readonly secretGeneration: string
  /** Opaque state-directory id; never logged or exported. */
  readonly storageId: string
}

export type BuildCacheSecretSet =
  Readonly<Record<string, string>> | readonly (readonly [name: string, value: string])[]

export type BuildCacheMode = 'off' | 'per-project'

export interface BuildCacheConfig {
  readonly mode: BuildCacheMode
  readonly enabled: boolean
  readonly maxPercent: number
  readonly maxBytes: number
  readonly minBytes: number
  readonly ttlHours: number
  readonly ttlMs: number
  readonly targetPercent: number
  readonly perOwnerMaxBytes: number
  /** Retained identities per owner; `0` disables the ceiling. */
  readonly perOwnerMaxEntries: number
  readonly evictionIntervalMs: number
  readonly workerIdleMs: number
  readonly filesystemTotalBytes: number
  /** Hard cap from the absolute override or the percentage with a floor. */
  readonly capBytes: number
  /** Evict down to this share of the cap (hysteresis). */
  readonly targetBytes: number
}

export interface BuildCacheConfigError {
  readonly code: 'BUILD_CACHE_CONFIG_INVALID'
  readonly variable: string | null
  readonly message: string
}

export type BuildCacheConfigResult =
  | { readonly ok: true; readonly config: BuildCacheConfig }
  | { readonly ok: false; readonly error: BuildCacheConfigError }

export interface BuildCacheLease {
  readonly buildId: string
  readonly expiresAt: string
}

export type BuildCacheState = 'idle' | 'evicting' | 'quarantined'

export interface BuildCacheMetadata {
  readonly version: number
  readonly storageId: string
  readonly cacheScope: string
  readonly owner: BuildCacheOwner
  readonly dockerfilePath: string
  readonly target: string | null
  readonly platform: string
  readonly buildArgsHash: string
  readonly strategy: BuildCacheStrategy
  readonly builder: BuildCacheBuilder
  readonly secretGeneration: string
  readonly createdAt: string
  readonly lastUsedAt: string
  readonly lastBuildId: string | null
  readonly lastDeploymentId: string | null
  readonly sizeBytes: number
  readonly state: BuildCacheState
  readonly lease: BuildCacheLease | null
}

export interface BuildCacheMetadataExpectation {
  readonly storageId: string
  readonly cacheScope: string
  readonly owner: BuildCacheOwner
  readonly dockerfilePath: string
  readonly target: string | null
  readonly platform: string
  readonly buildArgsHash: string
  readonly strategy: BuildCacheStrategy
  readonly builder: BuildCacheBuilder
  readonly secretGeneration: string
  readonly buildId: string
}

export const BUILD_CACHE_COLD_REASONS = [
  'missing',
  'scope-mismatch',
  'dockerfile-path-mismatch',
  'target-mismatch',
  'platform-mismatch',
  'build-args-mismatch',
  'strategy-mismatch',
  'builder-mismatch',
  'secret-generation-changed',
  'leased',
  'evicting',
] as const

export type BuildCacheColdReason = (typeof BUILD_CACHE_COLD_REASONS)[number]

export const BUILD_CACHE_QUARANTINE_REASONS = [
  'unreadable',
  'invalid',
  'version-mismatch',
  'storage-mismatch',
  'foreign-owner',
  'quarantined',
  'malformed-lease',
] as const

export type BuildCacheQuarantineReason = (typeof BUILD_CACHE_QUARANTINE_REASONS)[number]

export type BuildCacheMetadataValidation =
  | {
      readonly status: 'attach'
      readonly metadata: BuildCacheMetadata
    }
  | {
      readonly status: 'cold'
      readonly reason: BuildCacheColdReason
      readonly secretGenerationChanged: boolean
      readonly previous: BuildCacheMetadata | null
    }
  | {
      readonly status: 'quarantine'
      readonly reason: BuildCacheQuarantineReason
      readonly metadata: BuildCacheMetadata | null
    }

export interface BuildCacheStatEntry {
  readonly device: number | string
  readonly inode: number | string
  readonly allocatedBytes: number
  /** Directories are skipped; all other node types count their allocated size. */
  readonly kind?: 'file' | 'directory' | 'symlink' | 'other'
}

export interface BuildCacheSizeInput {
  readonly entries: readonly BuildCacheStatEntry[]
  /** A traversal error makes the state unmeasurable. */
  readonly error?: string | null
  /** A bounded traversal that stopped early is not trusted to be small. */
  readonly truncated?: boolean
}

export interface BuildCacheSizeMeasurement {
  readonly sizeBytes: number
  readonly entryCount: number
  readonly uniqueCount: number
  readonly hardlinkSavingsBytes: number
  /** False when the traversal failed, was truncated or contained invalid stats. */
  readonly measurable: boolean
}

export interface BuildCacheEvictionEntry {
  readonly storageId: string
  readonly owner: BuildCacheOwner
  /**
   * Measured allocated bytes. For an unmeasurable entry this is only the
   * observed lower bound, not the state's true size.
   */
  readonly sizeBytes: number
  /** Epoch milliseconds of the last attach or build completion. */
  readonly lastUsedAt: number
  /** False means the directory could not be fully measured. */
  readonly measurable?: boolean
  /**
   * True means the state is corrupt and eviction-eligible when idle,
   * independent of size measurement.
   */
  readonly corrupt?: boolean
  readonly protected?: boolean
}

export type BuildCacheEvictionReason = 'ttl' | 'lru' | 'corrupt'

export interface BuildCacheEviction {
  readonly storageId: string
  readonly owner: BuildCacheOwner
  readonly reason: BuildCacheEvictionReason
  readonly sizeBytes: number
  readonly lastUsedAt: number
}

export interface BuildCacheEvictionInput {
  readonly entries: readonly BuildCacheEvictionEntry[]
  readonly capBytes: number
  readonly targetBytes: number
  readonly ttlMs: number
  /** `0` disables the per-owner ceiling. */
  readonly perOwnerMaxBytes?: number
  /** `0` disables the per-owner identity-count ceiling. */
  readonly perOwnerMaxEntries?: number
  readonly now: number
  readonly protectedStorageIds?: readonly string[]
  /** Queued or building owners from the plane snapshot. */
  readonly queuedOwners?: readonly BuildCacheOwner[]
}

export interface BuildCacheEvictionPlan {
  readonly evictions: readonly BuildCacheEviction[]
  readonly totalBytes: number
  readonly freedBytes: number
  /**
   * Measured bytes retained after the planned deletions; a lower bound while
   * any retained state is unmeasurable.
   */
  readonly remainingBytes: number
  readonly protectedBytes: number
  /** Number of retained states whose true size is unknown. */
  readonly unmeasurableRetainedCount: number
  /**
   * False when an unmeasurable retained state prevents proving capacity or
   * target use.
   */
  readonly capacityEstablished: boolean
  /**
   * Conservative capacity state: true when measured bytes exceed the cap or
   * unknown retained bytes prevent proving otherwise.
   */
  readonly overCapacity: boolean
  readonly admitNewWrites: boolean
  readonly targetMet: boolean
}

export type BuildCacheDeletionTargetResult =
  | {
      readonly ok: true
      readonly target: {
        readonly storageId: string
        readonly stateDirectory: string
        readonly metadataPath: string
      }
    }
  | {
      readonly ok: false
      readonly reason: 'invalid-storage-id' | 'protected'
    }
