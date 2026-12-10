/** Image-build queue configuration and credential-scope unit tests. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertBuildRunnerTokenIsDistinct, resolveBuildRunnerToken } from './buildRunnerAuth.js'
import {
  AUTO_IMAGE_BUILD_STRATEGY_VERSION,
  DEFAULT_IMAGE_BUILD_CACHE_POLICY,
  IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES,
  IMAGE_BUILD_PROTECTED_OWNERS_LIMIT,
  defaultImageBuildPushCredentialProvider,
  imageBuildCacheOwner,
  imageBuildStrategyVersionForPreference,
  imageBuildStrategyVersionForResolved,
  normalizeEffectiveDockerfile,
  normalizeImageBuildCachePolicy,
  normalizeImageBuildDetection,
  normalizeImageBuildLeaseMs,
  normalizeProtectedOwners,
} from './imageBuilds.js'

describe('image build runner configuration', () => {
  const previousFile = process.env.PLANE_BUILD_RUNNER_TOKEN_FILE
  const previousEnv = process.env.PLANE_BUILD_RUNNER_TOKEN
  const temporary: string[] = []

  afterEach(() => {
    if (previousFile === undefined) delete process.env.PLANE_BUILD_RUNNER_TOKEN_FILE
    else process.env.PLANE_BUILD_RUNNER_TOKEN_FILE = previousFile
    if (previousEnv === undefined) delete process.env.PLANE_BUILD_RUNNER_TOKEN
    else process.env.PLANE_BUILD_RUNNER_TOKEN = previousEnv
    for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
  })

  it('resolves PLANE_BUILD_RUNNER_TOKEN file-first and preserves explicit emptiness', () => {
    const dir = mkdtempSync(join(tmpdir(), 'image-build-token-'))
    temporary.push(dir)
    const path = join(dir, 'token')
    writeFileSync(path, 'file-backed-build-token\n')
    process.env.PLANE_BUILD_RUNNER_TOKEN_FILE = path
    process.env.PLANE_BUILD_RUNNER_TOKEN = 'direct-env-value'
    expect(resolveBuildRunnerToken()).toBe('file-backed-build-token')
    expect(resolveBuildRunnerToken('')).toBeUndefined()
    expect(resolveBuildRunnerToken('explicit')).toBe('explicit')
  })

  it('requires a distinct build-runner credential', () => {
    const same = 'same-build-runner-token-0123456789abcdef'
    expect(() =>
      assertBuildRunnerTokenIsDistinct({
        adminToken: same,
        buildRunnerToken: same,
      })
    ).toThrow('PLANE_BUILD_RUNNER_TOKEN must be distinct from PLANE_ADMIN_TOKEN')
    expect(() =>
      assertBuildRunnerTokenIsDistinct({
        gitRunnerToken: same,
        buildRunnerToken: same,
      })
    ).toThrow('PLANE_BUILD_RUNNER_TOKEN must be distinct from PLANE_GIT_RUNNER_TOKEN')
    expect(() =>
      assertBuildRunnerTokenIsDistinct({
        adminToken: 'admin-token-0123456789abcdef0123456789',
        gitRunnerToken: 'git-token-0123456789abcdef0123456789ab',
        buildRunnerToken: 'build-token-0123456789abcdef0123456789',
      })
    ).not.toThrow()
  })

  it('fails closed by default until a push credential provider is injected', () => {
    expect(
      defaultImageBuildPushCredentialProvider({
        buildId: 'bld_000000000000000000000000',
        deploymentId: 'dep_00000000000000000000',
        teamId: 'team',
        cellId: 'cell',
        containerId: 'ctr_00000000000000000000',
        containerName: 'app',
        attempt: 1,
      })
    ).toBeNull()
  })

  it('maps strategy preferences and resolved strategies to version strings', () => {
    expect(imageBuildStrategyVersionForPreference('dockerfile')).toBe('dockerfile-v1')
    expect(imageBuildStrategyVersionForPreference('generated')).toBe('generated-v1')
    expect(imageBuildStrategyVersionForPreference('auto')).toBe(AUTO_IMAGE_BUILD_STRATEGY_VERSION)
    expect(imageBuildStrategyVersionForResolved('dockerfile')).toBe('dockerfile-v1')
    expect(imageBuildStrategyVersionForResolved('generated')).toBe('generated-v1')
  })

  it('canonicalizes a runner detection result to the bounded stored shape', () => {
    const detection = normalizeImageBuildDetection({
      framework: 'next',
      confidence: 'high',
      evidence: ['package.json depends on next@^15', 'pnpm-lock.yaml present'],
      packageManager: 'pnpm',
      packageManagerVersion: '9.0.0',
      runtimeVersion: '22',
      install: 'pnpm install --frozen-lockfile',
      build: 'pnpm run build',
      start: 'pnpm start',
      outputDir: '.next',
      port: 3000,
      templateId: 'next@1',
      outputMode: 'standalone',
      lockfile: 'pnpm-lock.yaml',
      manifestFiles: ['package.json', 'pnpm-lock.yaml'],
      hasPublicDir: false,
      unexpected: 'dropped',
    })
    expect(detection).toEqual({
      framework: 'next',
      confidence: 'high',
      evidence: ['package.json depends on next@^15', 'pnpm-lock.yaml present'],
      packageManager: 'pnpm',
      packageManagerVersion: '9.0.0',
      runtimeVersion: '22',
      install: 'pnpm install --frozen-lockfile',
      build: 'pnpm run build',
      start: 'pnpm start',
      outputDir: '.next',
      port: 3000,
      templateId: 'next@1',
      outputMode: 'standalone',
      lockfile: 'pnpm-lock.yaml',
      manifestFiles: ['package.json', 'pnpm-lock.yaml'],
      hasPublicDir: false,
    })
    expect(
      normalizeImageBuildDetection({ framework: null, evidence: [], manifestFiles: [] }).framework
    ).toBeNull()
  })

  it('rejects malformed runner detection with a typed error', () => {
    const invalid: unknown[] = [
      null,
      'next',
      { framework: 'rails' },
      { confidence: 'medium' },
      { evidence: 'package.json' },
      { evidence: ['x'.repeat(513)] },
      { packageManager: 'bun' },
      { port: 70000 },
      { port: 1.5 },
      { outputMode: 'dev-server' },
      { manifestFiles: 'package.json' },
      { templateId: 'bad id' },
      { templateId: '-next' },
    ]
    for (const value of invalid) {
      expect(() => normalizeImageBuildDetection(value)).toThrowError(
        expect.objectContaining({ errorCode: 'OF_BUILD_DETECTION_INVALID' })
      )
    }
    // 32 evidence entries of 512 bytes each still exceeds the 16 KiB column cap.
    expect(() =>
      normalizeImageBuildDetection({
        framework: 'next',
        evidence: Array.from({ length: 32 }, () => 'e'.repeat(512)),
        manifestFiles: [],
      })
    ).toThrowError(expect.objectContaining({ errorCode: 'OF_BUILD_DETECTION_TOO_LARGE' }))
  })

  it('caps the effective Dockerfile at the storage byte limit', () => {
    expect(normalizeEffectiveDockerfile('FROM scratch\n')).toBe('FROM scratch\n')
    expect(
      normalizeEffectiveDockerfile('x'.repeat(IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES))
    ).toHaveLength(IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES)
    expect(() =>
      normalizeEffectiveDockerfile('x'.repeat(IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES + 1))
    ).toThrowError(
      expect.objectContaining({ errorCode: 'OF_BUILD_EFFECTIVE_DOCKERFILE_TOO_LARGE' })
    )
    expect(() => normalizeEffectiveDockerfile('FROM\0scratch')).toThrowError(
      expect.objectContaining({ errorCode: 'OF_BUILD_OVERRIDES_INVALID' })
    )
  })

  it('records the cache policy as off until the per-owner worker exists', () => {
    expect(DEFAULT_IMAGE_BUILD_CACHE_POLICY).toEqual({ mode: 'off' })
    expect(normalizeImageBuildCachePolicy(undefined)).toEqual({ mode: 'off' })
    expect(normalizeImageBuildCachePolicy(null)).toEqual({ mode: 'off' })
    expect(normalizeImageBuildCachePolicy('per-project')).toEqual({ mode: 'off' })
    expect(normalizeImageBuildCachePolicy({})).toEqual({ mode: 'off' })
    expect(normalizeImageBuildCachePolicy({ mode: 'bogus' })).toEqual({ mode: 'off' })
    expect(normalizeImageBuildCachePolicy({ mode: 'per-project' })).toEqual({
      mode: 'per-project',
    })
    // Only the mode is ever carried into a claim, even from a recorded block
    // that somehow gained extra fields.
    const normalized = normalizeImageBuildCachePolicy({
      mode: 'per-project',
      secret: 'must-not-survive',
    })
    expect(normalized).toEqual({ mode: 'per-project' })
    expect(Object.keys(normalized)).toEqual(['mode'])
  })

  it('builds a cache owner only from four complete identifiers', () => {
    const owner = {
      teamId: 'team-a',
      projectId: 'prj_1',
      environmentId: 'env_1',
      containerId: 'ctr_1',
    }
    expect(imageBuildCacheOwner(owner)).toEqual(owner)
    expect(imageBuildCacheOwner({ ...owner, projectId: null })).toBeNull()
    expect(imageBuildCacheOwner({ ...owner, environmentId: '' })).toBeNull()
    expect(imageBuildCacheOwner({ ...owner, containerId: undefined })).toBeNull()
  })

  it('bounds and deduplicates the protected-owner snapshot to identifier tuples', () => {
    const owner = (index: number) => ({
      teamId: 'team-a',
      projectId: 'prj_1',
      environmentId: 'env_1',
      containerId: `ctr_${index}`,
    })
    const snapshot = normalizeProtectedOwners([
      owner(2),
      owner(1),
      owner(1),
      { teamId: 'team-a', projectId: 'prj_1', environmentId: 'env_1', containerId: '' },
      { teamId: null, projectId: 'prj_1', environmentId: 'env_1', containerId: 'ctr_9' },
    ])
    expect(snapshot).toEqual([owner(1), owner(2)])

    // Extra fields on an input row can never leak into the snapshot: only the
    // four identifier fields are copied into each entry.
    const withExtras = normalizeProtectedOwners([
      {
        ...owner(3),
        buildArgs: { TOKEN: 'secret-derived-value' },
        password: 'secret-derived-value',
      } as unknown as ReturnType<typeof owner>,
    ])
    expect(withExtras).toEqual([owner(3)])
    expect(JSON.stringify(withExtras)).not.toContain('secret-derived-value')
    for (const entry of withExtras) {
      expect(Object.keys(entry).sort()).toEqual([
        'containerId',
        'environmentId',
        'projectId',
        'teamId',
      ])
    }

    const many = Array.from({ length: IMAGE_BUILD_PROTECTED_OWNERS_LIMIT + 44 }, (_, index) =>
      owner(index)
    )
    const bounded = normalizeProtectedOwners(many)
    expect(bounded).toHaveLength(IMAGE_BUILD_PROTECTED_OWNERS_LIMIT)
    expect(normalizeProtectedOwners(many, 3)).toHaveLength(3)
    expect(normalizeProtectedOwners(many, 0)).toHaveLength(IMAGE_BUILD_PROTECTED_OWNERS_LIMIT)
  })

  it('bounds the operator-configured runner lease', () => {
    expect(normalizeImageBuildLeaseMs(undefined)).toBe(15 * 60_000)
    expect(normalizeImageBuildLeaseMs(30_000)).toBe(30_000)
    expect(() => normalizeImageBuildLeaseMs(29_999)).toThrow('imageBuilds.leaseMs')
    expect(() => normalizeImageBuildLeaseMs(6 * 60 * 60_000 + 1)).toThrow('imageBuilds.leaseMs')
  })
})
