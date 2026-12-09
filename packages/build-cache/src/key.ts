import { createHmac } from 'node:crypto'
import { canonicalJson, sha256Hex } from './canonical.js'
import {
  BUILD_CACHE_BUILD_ARGS_DOMAIN,
  BUILD_CACHE_KEY_VERSION,
  BUILD_CACHE_NO_SECRETS,
  BUILD_CACHE_SCOPE_DOMAIN,
  BUILD_CACHE_SECRET_DOMAIN,
  BUILD_CACHE_STORAGE_DOMAIN,
  BuildCachePolicyError,
  type BuildCacheBuilder,
  type BuildCacheIdentity,
  type BuildCacheOwner,
  type BuildCacheScopeInput,
  type BuildCacheSecretSet,
  type BuildCacheStrategy,
  type JsonValue,
} from './types.js'

const HEX_256 = /^[0-9a-f]{64}$/
const BUILD_ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const PLATFORM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const RUNNER_KEY_BYTES = 32

function inputError(
  code: ConstructorParameters<typeof BuildCachePolicyError>[0],
  message: string
): BuildCachePolicyError {
  return new BuildCachePolicyError(code, message)
}

function nonEmptyString(
  value: unknown,
  field: string,
  max: number,
  code: ConstructorParameters<typeof BuildCachePolicyError>[0]
): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0'))
    throw inputError(code, `${field} must be a non-empty string of at most ${max} characters`)
  return value
}

function validateOwner(owner: BuildCacheOwner): BuildCacheOwner {
  if (typeof owner !== 'object' || owner === null)
    throw inputError('INVALID_OWNER', 'owner must be an object')
  return {
    teamId: nonEmptyString(owner.teamId, 'owner.teamId', 256, 'INVALID_OWNER'),
    projectId: nonEmptyString(owner.projectId, 'owner.projectId', 256, 'INVALID_OWNER'),
    environmentId: nonEmptyString(owner.environmentId, 'owner.environmentId', 256, 'INVALID_OWNER'),
    containerId: nonEmptyString(owner.containerId, 'owner.containerId', 256, 'INVALID_OWNER'),
  }
}

function validateDockerfilePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    value.includes('\0') ||
    value.includes('\\') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value)
  )
    throw inputError(
      'INVALID_DOCKERFILE_PATH',
      'dockerfilePath must be a normalized relative path inside the app root'
    )
  const parts = value.split('/')
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..'))
    throw inputError(
      'INVALID_DOCKERFILE_PATH',
      'dockerfilePath must not contain empty, "." or ".." segments'
    )
  return value
}

function validateTarget(value: unknown): string | null {
  if (value === null) return null
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    value.includes('\0') ||
    /[\r\n]/.test(value)
  )
    throw inputError('INVALID_TARGET', 'target must be null or a single-line build stage name')
  return value
}

function validatePlatform(value: unknown): string {
  if (typeof value !== 'string' || !PLATFORM.test(value))
    throw inputError(
      'INVALID_PLATFORM',
      'platform must be an explicit os/arch value such as linux/amd64'
    )
  return value
}

function validateStrategy(strategy: BuildCacheStrategy): BuildCacheStrategy {
  if (typeof strategy !== 'object' || strategy === null)
    throw inputError('INVALID_STRATEGY', 'strategy must be an object')
  if (strategy.kind !== 'dockerfile' && strategy.kind !== 'generated')
    throw inputError('INVALID_STRATEGY', 'strategy.kind must be "dockerfile" or "generated"')
  const version = nonEmptyString(strategy.version, 'strategy.version', 256, 'INVALID_STRATEGY')
  if (strategy.kind === 'generated') {
    const templateId = nonEmptyString(
      strategy.templateId,
      'strategy.templateId',
      256,
      'INVALID_STRATEGY'
    )
    return { kind: 'generated', version, templateId }
  }
  return { kind: 'dockerfile', version }
}

function strategyJson(strategy: BuildCacheStrategy): JsonValue {
  const validated = validateStrategy(strategy)
  if (validated.kind === 'generated')
    return {
      kind: 'generated',
      version: validated.version,
      templateId: validated.templateId ?? '',
    }
  return { kind: 'dockerfile', version: validated.version }
}

function validateBuilder(builder: BuildCacheBuilder): BuildCacheBuilder {
  if (typeof builder !== 'object' || builder === null)
    throw inputError('INVALID_BUILDER', 'builder must be an object')
  return {
    buildkitVersion: nonEmptyString(
      builder.buildkitVersion,
      'builder.buildkitVersion',
      256,
      'INVALID_BUILDER'
    ),
    frontend: nonEmptyString(builder.frontend, 'builder.frontend', 256, 'INVALID_BUILDER'),
  }
}

function sortedBuildArgs(
  buildArgs: Readonly<Record<string, string>> | null | undefined
): readonly (readonly [string, string])[] {
  if (buildArgs === null || buildArgs === undefined) return []
  if (typeof buildArgs !== 'object' || Array.isArray(buildArgs))
    throw inputError('INVALID_BUILD_ARGS', 'buildArgs must be an object')
  const entries = Object.entries(buildArgs)
  for (const [name, value] of entries) {
    if (!BUILD_ARG_NAME.test(name))
      throw inputError('INVALID_BUILD_ARGS', `Invalid build argument name: ${JSON.stringify(name)}`)
    if (typeof value !== 'string' || value.includes('\0') || /[\r\n]/.test(value))
      throw inputError('INVALID_BUILD_ARGS', `Invalid value for build argument ${name}`)
  }
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return entries
}

function hashedBuildArgs(
  buildArgs: Readonly<Record<string, string>> | null | undefined
): readonly (readonly [string, string])[] {
  return sortedBuildArgs(buildArgs).map(([name, value]) => [name, sha256Hex(value)] as const)
}

/**
 * SHA-256 over sorted build-argument names and per-value hashes.
 *
 * The value itself never enters the key input, so a caller cannot accidentally
 * persist a secret by treating a public build argument as a value carrier.
 */
export function hashBuildArgs(
  buildArgs: Readonly<Record<string, string>> | null | undefined
): string {
  return sha256Hex(
    `${BUILD_CACHE_BUILD_ARGS_DOMAIN}\0${canonicalJson(hashedBuildArgs(buildArgs) as JsonValue)}`
  )
}

/** Public cache scope. Safe to log; contains identifiers and hashes only. */
export function buildCacheScope(input: BuildCacheScopeInput): string {
  const owner = validateOwner(input.owner)
  const strategy = validateStrategy(input.strategy)
  const builder = validateBuilder(input.builder)
  const scopeInput: JsonValue = {
    version: BUILD_CACHE_KEY_VERSION,
    owner: {
      teamId: owner.teamId,
      projectId: owner.projectId,
      environmentId: owner.environmentId,
      containerId: owner.containerId,
    },
    dockerfilePath: validateDockerfilePath(input.dockerfilePath),
    target: validateTarget(input.target),
    platform: validatePlatform(input.platform),
    buildArgs: hashedBuildArgs(input.buildArgs) as JsonValue,
    strategy: strategyJson(strategy),
    builder: {
      buildkitVersion: builder.buildkitVersion,
      frontend: builder.frontend,
    },
  }
  return sha256Hex(`${BUILD_CACHE_SCOPE_DOMAIN}\0${canonicalJson(scopeInput)}`)
}

function normalizeSecrets(
  secrets: BuildCacheSecretSet | null | undefined
): readonly (readonly [string, string])[] {
  if (secrets === null || secrets === undefined) return []
  const entries: Array<readonly [string, string]> = []
  if (Array.isArray(secrets)) {
    for (const item of secrets as readonly (readonly [unknown, unknown])[]) {
      if (!Array.isArray(item) || item.length !== 2)
        throw inputError('INVALID_SECRETS', 'secret entries must be [name, value] pairs')
      entries.push([secretName(item[0]), secretValue(item[1])])
    }
  } else if (typeof secrets === 'object') {
    for (const [name, value] of Object.entries(secrets as Readonly<Record<string, string>>))
      entries.push([secretName(name), secretValue(value)])
  } else {
    throw inputError('INVALID_SECRETS', 'secrets must be an object or an array of pairs')
  }

  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  for (let index = 1; index < entries.length; index += 1) {
    if (entries[index - 1]?.[0] === entries[index]?.[0])
      throw inputError('INVALID_SECRETS', 'secret names must be unique')
  }
  return entries
}

function secretName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || value.includes('\0'))
    throw inputError(
      'INVALID_SECRETS',
      'secret names must be non-empty strings of at most 128 characters'
    )
  return value
}

function secretValue(value: unknown): string {
  if (typeof value !== 'string')
    throw inputError('INVALID_SECRETS', 'secret values must be strings')
  return value
}

/**
 * Keyed HMAC over the complete secret set. The runner cache key stays in the
 * runner; callers may store only the returned digest.
 */
export function computeSecretGeneration(
  runnerCacheKey: Uint8Array,
  secrets: BuildCacheSecretSet | null | undefined
): string {
  if (!(runnerCacheKey instanceof Uint8Array) || runnerCacheKey.length !== RUNNER_KEY_BYTES)
    throw inputError('INVALID_RUNNER_KEY', `runnerCacheKey must be ${RUNNER_KEY_BYTES} bytes`)
  const entries = normalizeSecrets(secrets)
  if (entries.length === 0) return BUILD_CACHE_NO_SECRETS
  return createHmac('sha256', runnerCacheKey)
    .update(`${BUILD_CACHE_SECRET_DOMAIN}\0${canonicalJson(entries as JsonValue)}`)
    .digest('hex')
}

export function computeBuildCacheStorageId(cacheScope: string, secretGeneration: string): string {
  if (typeof cacheScope !== 'string' || !HEX_256.test(cacheScope))
    throw inputError('INVALID_SCOPE', 'cacheScope must be a lower-case SHA-256 hex string')
  if (
    secretGeneration !== BUILD_CACHE_NO_SECRETS &&
    (typeof secretGeneration !== 'string' || !HEX_256.test(secretGeneration))
  )
    throw inputError(
      'INVALID_SCOPE',
      'secretGeneration must be "none" or a lower-case SHA-256 hex string'
    )
  return sha256Hex(`${BUILD_CACHE_STORAGE_DOMAIN}\0${cacheScope}\0${secretGeneration}`)
}

/** Derive every cache identity input in one call. */
export function deriveBuildCacheIdentity(
  input: BuildCacheScopeInput,
  runnerCacheKey: Uint8Array,
  secrets: BuildCacheSecretSet | null | undefined
): BuildCacheIdentity {
  const cacheScope = buildCacheScope(input)
  const buildArgsHash = hashBuildArgs(input.buildArgs)
  const secretGeneration = computeSecretGeneration(runnerCacheKey, secrets)
  return {
    cacheScope,
    buildArgsHash,
    secretGeneration,
    storageId: computeBuildCacheStorageId(cacheScope, secretGeneration),
  }
}
