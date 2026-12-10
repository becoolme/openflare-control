/** Image-build queue configuration and credential-scope unit tests. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertBuildRunnerTokenIsDistinct, resolveBuildRunnerToken } from './buildRunnerAuth.js'
import {
  defaultImageBuildPushCredentialProvider,
  defaultImageBuildReadCredentialProvider,
  normalizeImageBuildLeaseMs,
} from './imageBuilds.js'
import {
  createImageBuildManifestVerifier,
  validateImageBuildCompletionReference,
} from './imageBuildCompletion.js'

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

  it('fails closed by default until registry credential providers are injected', () => {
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
    expect(
      defaultImageBuildReadCredentialProvider({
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

  it('bounds the operator-configured runner lease', () => {
    expect(normalizeImageBuildLeaseMs(undefined)).toBe(15 * 60_000)
    expect(normalizeImageBuildLeaseMs(30_000)).toBe(30_000)
    expect(() => normalizeImageBuildLeaseMs(29_999)).toThrow('imageBuilds.leaseMs')
    expect(() => normalizeImageBuildLeaseMs(6 * 60 * 60_000 + 1)).toThrow('imageBuilds.leaseMs')
  })
})

describe('image build completion validation and manifest verifier', () => {
  const digest = 'sha256:' + 'a'.repeat(64)
  const coordinates = {
    buildId: 'bld_0123456789abcdef01234567',
    teamId: 'team-a',
    containerName: 'app-one',
    digest,
    imageRef: 'registry.example.test/team-a/app-one:build-bld_0123456789abcdef01234567',
  }
  const verifierInput = {
    buildId: coordinates.buildId,
    deploymentId: 'dep_0123456789abcdef01234567',
    teamId: coordinates.teamId,
    cellId: 'cell-a',
    containerId: 'ctr_0123456789abcdef01234567',
    containerName: coordinates.containerName,
    attempt: 1,
    digest,
    imageRef: coordinates.imageRef,
    registry: 'registry.example.test',
    repository: 'team-a/app-one',
    tag: 'build-bld_0123456789abcdef01234567',
  }

  it('accepts only the exact team repository and build tag', () => {
    expect(validateImageBuildCompletionReference(coordinates)).toEqual({
      registry: 'registry.example.test',
      repository: 'team-a/app-one',
      tag: 'build-bld_0123456789abcdef01234567',
      tagRef: coordinates.imageRef,
      digestRef: `registry.example.test/team-a/app-one@${digest}`,
    })
    for (const [imageRef, code] of [
      [
        'registry.example.test/team-a/other-app:build-bld_0123456789abcdef01234567',
        'OF_BUILD_IMAGE_REPOSITORY_INVALID',
      ],
      ['registry.example.test/team-a/app-one:latest', 'OF_BUILD_IMAGE_TAG_INVALID'],
      [`registry.example.test/team-a/app-one@${digest}`, 'OF_BUILD_IMAGE_TAG_INVALID'],
    ] as const) {
      try {
        validateImageBuildCompletionReference({ ...coordinates, imageRef })
        throw new Error('expected validation to reject')
      } catch (error) {
        // ignore: the test intentionally captures the typed rejection for assertions
        expect(error).toMatchObject({ status: 422, errorCode: code })
      }
    }
  })

  it('resolves the pushed tag with a team-scoped read credential and compares its digest', async () => {
    const seen: { image?: string; credential?: unknown } = {}
    const verifier = createImageBuildManifestVerifier({
      readCredentialProvider: () => ({
        registry: 'registry.example.test',
        username: 'read-user',
        password: 'read-password',
      }),
      resolveImageDigest: async (image, options) => {
        seen.image = image
        seen.credential = options?.credential
        return `registry.example.test/team-a/app-one@${digest}`
      },
    })
    await verifier(verifierInput)
    expect(seen.image).toBe(coordinates.imageRef)
    expect(seen.credential).toEqual({
      registry: 'registry.example.test',
      username: 'read-user',
      password: 'read-password',
      repositoryPrefix: 'team-a/',
    })
  })

  it('fails closed on missing read credentials, resolution failures and digest mismatch', async () => {
    const noCredential = createImageBuildManifestVerifier({
      resolveImageDigest: async () => 'unused',
    })
    await expect(noCredential(verifierInput)).rejects.toMatchObject({
      buildErrorCode: 'BUILD_MANIFEST_UNRESOLVED',
    })

    const issuerFailure = createImageBuildManifestVerifier({
      readCredentialProvider: () => {
        throw new Error('issuer failed with read-password')
      },
      resolveImageDigest: async () => 'unused',
    })
    await expect(issuerFailure(verifierInput)).rejects.toThrow(
      'Team registry read credential is unavailable for the build registry'
    )

    const resolverFailure = createImageBuildManifestVerifier({
      readCredentialProvider: () => ({
        registry: 'registry.example.test',
        username: 'read-user',
        password: 'read-password',
      }),
      resolveImageDigest: async () => {
        throw new Error('manifest missing')
      },
    })
    await expect(resolverFailure(verifierInput)).rejects.toMatchObject({
      buildErrorCode: 'BUILD_MANIFEST_UNRESOLVED',
    })

    const mismatch = createImageBuildManifestVerifier({
      readCredentialProvider: () => ({
        registry: 'registry.example.test',
        username: 'read-user',
        password: 'read-password',
      }),
      resolveImageDigest: async (image) =>
        `${image.replace(/:[^:/]+$/, '')}@sha256:${'b'.repeat(64)}`,
    })
    await expect(mismatch(verifierInput)).rejects.toMatchObject({
      buildErrorCode: 'BUILD_DIGEST_MISMATCH',
    })
  })
})
