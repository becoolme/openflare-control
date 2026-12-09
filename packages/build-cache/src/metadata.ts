import {
  BUILD_CACHE_METADATA_VERSION,
  BUILD_CACHE_NO_SECRETS,
  type BuildCacheBuilder,
  type BuildCacheColdReason,
  type BuildCacheQuarantineReason,
  type BuildCacheLease,
  type BuildCacheMetadata,
  type BuildCacheMetadataExpectation,
  type BuildCacheMetadataValidation,
  type BuildCacheOwner,
  type BuildCacheState,
  type BuildCacheStrategy,
} from './types.js'

const HEX_256 = /^[0-9a-f]{64}$/
const STATES: readonly BuildCacheState[] = ['idle', 'evicting', 'quarantined']

type ParsedMetadata =
  | { readonly ok: true; readonly metadata: BuildCacheMetadata }
  | { readonly ok: false; readonly reason: 'invalid' | 'version-mismatch' | 'malformed-lease' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isNonEmptyString(value: unknown): value is string {
  return isString(value) && value.length > 0 && !value.includes('\0')
}

function isHex256(value: unknown): value is string {
  return isString(value) && HEX_256.test(value)
}

function isTimestamp(value: unknown): value is string {
  return isString(value) && value.length > 0 && !Number.isNaN(Date.parse(value))
}

function parseOwner(value: unknown): BuildCacheOwner | null {
  if (!isRecord(value)) return null
  if (
    !isNonEmptyString(value.teamId) ||
    !isNonEmptyString(value.projectId) ||
    !isNonEmptyString(value.environmentId) ||
    !isNonEmptyString(value.containerId)
  )
    return null
  return {
    teamId: value.teamId,
    projectId: value.projectId,
    environmentId: value.environmentId,
    containerId: value.containerId,
  }
}

function parseStrategy(value: unknown): BuildCacheStrategy | null {
  if (!isRecord(value)) return null
  if (value.kind !== 'dockerfile' && value.kind !== 'generated') return null
  if (!isNonEmptyString(value.version)) return null
  if (value.kind === 'generated') {
    if (!isNonEmptyString(value.templateId)) return null
    return { kind: 'generated', version: value.version, templateId: value.templateId }
  }
  return { kind: 'dockerfile', version: value.version }
}

function parseBuilder(value: unknown): BuildCacheBuilder | null {
  if (!isRecord(value)) return null
  if (!isNonEmptyString(value.buildkitVersion) || !isNonEmptyString(value.frontend)) return null
  return { buildkitVersion: value.buildkitVersion, frontend: value.frontend }
}

function parseLease(value: unknown): BuildCacheLease | null | 'invalid' {
  if (value === null) return null
  if (!isRecord(value)) return 'invalid'
  if (!isNonEmptyString(value.buildId) || !isTimestamp(value.expiresAt)) return 'invalid'
  return { buildId: value.buildId, expiresAt: value.expiresAt }
}

function parseMetadata(value: unknown): ParsedMetadata {
  if (!isRecord(value)) return { ok: false, reason: 'invalid' }
  if (value.version !== BUILD_CACHE_METADATA_VERSION)
    return { ok: false, reason: 'version-mismatch' }
  if (!isHex256(value.storageId) || !isHex256(value.cacheScope))
    return { ok: false, reason: 'invalid' }

  const owner = parseOwner(value.owner)
  const strategy = parseStrategy(value.strategy)
  const builder = parseBuilder(value.builder)
  const state = value.state
  if (
    owner === null ||
    strategy === null ||
    builder === null ||
    !isNonEmptyString(value.dockerfilePath) ||
    !(value.target === null || isNonEmptyString(value.target)) ||
    !isNonEmptyString(value.platform) ||
    !isHex256(value.buildArgsHash) ||
    !(value.secretGeneration === BUILD_CACHE_NO_SECRETS || isHex256(value.secretGeneration)) ||
    !isTimestamp(value.createdAt) ||
    !isTimestamp(value.lastUsedAt) ||
    !(value.lastBuildId === null || isNonEmptyString(value.lastBuildId)) ||
    !(value.lastDeploymentId === null || isNonEmptyString(value.lastDeploymentId)) ||
    !Number.isSafeInteger(value.sizeBytes) ||
    (value.sizeBytes as number) < 0 ||
    !STATES.includes(state as BuildCacheState)
  )
    return { ok: false, reason: 'invalid' }

  const lease = parseLease(value.lease)
  if (lease === 'invalid') return { ok: false, reason: 'malformed-lease' }

  return {
    ok: true,
    metadata: {
      version: BUILD_CACHE_METADATA_VERSION,
      storageId: value.storageId,
      cacheScope: value.cacheScope,
      owner,
      dockerfilePath: value.dockerfilePath,
      target: value.target as string | null,
      platform: value.platform,
      buildArgsHash: value.buildArgsHash,
      strategy,
      builder,
      secretGeneration: value.secretGeneration,
      createdAt: value.createdAt,
      lastUsedAt: value.lastUsedAt,
      lastBuildId: value.lastBuildId as string | null,
      lastDeploymentId: value.lastDeploymentId as string | null,
      sizeBytes: value.sizeBytes as number,
      state: state as BuildCacheState,
      lease,
    },
  }
}

function sameOwner(left: BuildCacheOwner, right: BuildCacheOwner): boolean {
  return (
    left.teamId === right.teamId &&
    left.projectId === right.projectId &&
    left.environmentId === right.environmentId &&
    left.containerId === right.containerId
  )
}

function sameStrategy(left: BuildCacheStrategy, right: BuildCacheStrategy): boolean {
  if (left.kind !== right.kind || left.version !== right.version) return false
  if (left.kind === 'generated' && right.kind === 'generated')
    return (left.templateId ?? null) === (right.templateId ?? null)
  return true
}

function sameBuilder(left: BuildCacheBuilder, right: BuildCacheBuilder): boolean {
  return left.buildkitVersion === right.buildkitVersion && left.frontend === right.frontend
}

function cold(
  reason: BuildCacheColdReason,
  previous: BuildCacheMetadata | null,
  secretGenerationChanged = false
): BuildCacheMetadataValidation {
  return { status: 'cold', reason, secretGenerationChanged, previous }
}

function quarantine(
  reason: BuildCacheQuarantineReason,
  metadata: BuildCacheMetadata | null
): BuildCacheMetadataValidation {
  return { status: 'quarantine', reason, metadata }
}

/**
 * Validate metadata next to a state directory before attaching it.
 *
 * Corruption, impossible values, a foreign owner and a storage-id mismatch are
 * quarantined. A well-formed state that simply describes different inputs is a
 * cold cache, not a corrupt one.
 */
export function validateBuildCacheMetadata(
  raw: string | null | undefined,
  expected: BuildCacheMetadataExpectation
): BuildCacheMetadataValidation {
  if (raw === null || raw === undefined || raw.length === 0) return cold('missing', null)

  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return quarantine('unreadable', null)
  }

  const parsed = parseMetadata(value)
  if (!parsed.ok) {
    if (parsed.reason === 'malformed-lease') return quarantine('malformed-lease', null)
    return quarantine(parsed.reason, null)
  }
  const metadata = parsed.metadata

  if (metadata.storageId !== expected.storageId) return quarantine('storage-mismatch', metadata)
  if (!sameOwner(metadata.owner, expected.owner)) return quarantine('foreign-owner', metadata)
  if (metadata.state === 'quarantined') return quarantine('quarantined', metadata)
  if (metadata.state === 'evicting') return cold('evicting', metadata)

  if (metadata.cacheScope !== expected.cacheScope) return cold('scope-mismatch', metadata)
  if (metadata.dockerfilePath !== expected.dockerfilePath)
    return cold('dockerfile-path-mismatch', metadata)
  if (metadata.target !== expected.target) return cold('target-mismatch', metadata)
  if (metadata.platform !== expected.platform) return cold('platform-mismatch', metadata)
  if (metadata.buildArgsHash !== expected.buildArgsHash)
    return cold('build-args-mismatch', metadata)
  if (!sameStrategy(metadata.strategy, expected.strategy))
    return cold('strategy-mismatch', metadata)
  if (!sameBuilder(metadata.builder, expected.builder)) return cold('builder-mismatch', metadata)
  if (metadata.secretGeneration !== expected.secretGeneration)
    return cold('secret-generation-changed', metadata, true)

  if (metadata.lease !== null && metadata.lease.buildId !== expected.buildId)
    return cold('leased', metadata)

  return { status: 'attach', metadata }
}
