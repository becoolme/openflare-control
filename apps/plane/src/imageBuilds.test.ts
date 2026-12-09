/** Image-build queue configuration and credential-scope unit tests. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertBuildRunnerTokenIsDistinct, resolveBuildRunnerToken } from './buildRunnerAuth.js'
import {
  DEFAULT_IMAGE_BUILD_LIMITS,
  defaultImageBuildPushCredentialProvider,
  normalizeImageBuildLeaseMs,
  normalizeImageBuildLimits,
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

  it('bounds the operator-configured lease and runner limits', () => {
    expect(normalizeImageBuildLeaseMs(undefined)).toBe(15 * 60_000)
    expect(normalizeImageBuildLeaseMs(30_000)).toBe(30_000)
    expect(() => normalizeImageBuildLeaseMs(29_999)).toThrow('imageBuilds.leaseMs')
    expect(() => normalizeImageBuildLeaseMs(6 * 60 * 60_000 + 1)).toThrow('imageBuilds.leaseMs')
    expect(normalizeImageBuildLimits(undefined)).toEqual(DEFAULT_IMAGE_BUILD_LIMITS)
    expect(
      normalizeImageBuildLimits({ cpus: '1.5', memory: '1536m', timeoutMs: 600_000 })
    ).toMatchObject({
      cpus: '1.5',
      memory: '1536m',
      timeoutMs: 600_000,
    })
    expect(() => normalizeImageBuildLimits({ outputLimitBytes: 2 * 1024 * 1024 + 1 })).toThrow(
      'outputLimitBytes'
    )
    expect(() => normalizeImageBuildLimits({ memory: '0g' })).toThrow('memory')
  })
})
