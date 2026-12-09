import type {
  BuildCacheBuilder,
  BuildCacheIdentity,
  BuildCacheMetadata,
  BuildCacheMetadataExpectation,
  BuildCacheOwner,
  BuildCacheScopeInput,
  BuildCacheStrategy,
} from '../src/index.js'

export const RUNNER_KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
export const OTHER_RUNNER_KEY = Uint8Array.from({ length: 32 }, (_, index) => 255 - index)

export const OWNER: BuildCacheOwner = {
  teamId: 'team_1',
  projectId: 'prj_1',
  environmentId: 'env_1',
  containerId: 'ctr_1',
}

export const OTHER_OWNER: BuildCacheOwner = {
  teamId: 'team_1',
  projectId: 'prj_1',
  environmentId: 'env_1',
  containerId: 'ctr_2',
}

export const STRATEGY: BuildCacheStrategy = {
  kind: 'dockerfile',
  version: 'dockerfile-v1',
}

export const BUILDER: BuildCacheBuilder = {
  buildkitVersion: 'v0.19.0',
  frontend: 'dockerfile.v0',
}

export interface ScopeOverride {
  readonly owner?: BuildCacheOwner
  readonly dockerfilePath?: string
  readonly target?: string | null
  readonly platform?: string
  readonly buildArgs?: Readonly<Record<string, string>> | null
  readonly strategy?: BuildCacheStrategy
  readonly builder?: BuildCacheBuilder
}

export function scopeInput(overrides: ScopeOverride = {}): BuildCacheScopeInput {
  return {
    owner: overrides.owner ?? OWNER,
    dockerfilePath: overrides.dockerfilePath ?? 'Dockerfile',
    target: overrides.target === undefined ? null : overrides.target,
    platform: overrides.platform ?? 'linux/amd64',
    buildArgs: overrides.buildArgs ?? { NODE_ENV: 'production' },
    strategy: overrides.strategy ?? STRATEGY,
    builder: overrides.builder ?? BUILDER,
  }
}

export const IDENTITY: BuildCacheIdentity = {
  cacheScope: 'a'.repeat(64),
  buildArgsHash: 'b'.repeat(64),
  secretGeneration: 'c'.repeat(64),
  storageId: 'd'.repeat(64),
}

export function expectationFor(
  identity: BuildCacheIdentity,
  overrides: Partial<BuildCacheMetadataExpectation> = {}
): BuildCacheMetadataExpectation {
  return {
    storageId: identity.storageId,
    cacheScope: identity.cacheScope,
    owner: OWNER,
    dockerfilePath: 'Dockerfile',
    target: null,
    platform: 'linux/amd64',
    buildArgsHash: identity.buildArgsHash,
    strategy: STRATEGY,
    builder: BUILDER,
    secretGeneration: identity.secretGeneration,
    buildId: 'bld_1',
    ...overrides,
  }
}

export function metadataFor(
  identity: BuildCacheIdentity,
  overrides: Partial<BuildCacheMetadata> = {}
): BuildCacheMetadata {
  return {
    version: 1,
    storageId: identity.storageId,
    cacheScope: identity.cacheScope,
    owner: OWNER,
    dockerfilePath: 'Dockerfile',
    target: null,
    platform: 'linux/amd64',
    buildArgsHash: identity.buildArgsHash,
    strategy: STRATEGY,
    builder: BUILDER,
    secretGeneration: identity.secretGeneration,
    createdAt: '2026-12-08T00:00:00.000Z',
    lastUsedAt: '2026-12-08T01:00:00.000Z',
    lastBuildId: 'bld_1',
    lastDeploymentId: 'dep_1',
    sizeBytes: 1024,
    state: 'idle',
    lease: null,
    ...overrides,
  }
}
