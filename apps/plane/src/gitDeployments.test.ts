import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  GIT_DEPLOYMENT_STATUSES,
  GIT_ROOT_DIRECTORY_MAX_DEPTH,
  GIT_TARGET_TYPES,
  assertJsonMetadata,
  canTransitionGitDeployment,
  gitTargetTypeValue,
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  isValidSecretReference,
  mapGitRepositoryBinding,
  normalizeGitDeploymentLeaseMs,
  normalizeRootDirectory,
} from './gitDeployments.js'
import { isValidGitHubSignature, resolveGitHubWebhookSecret } from './githubWebhook.js'
import { assertGitRunnerTokenIsDistinct, resolveGitRunnerToken } from './gitRunnerAuth.js'

describe('git deployment model validation', () => {
  it('pins the exact deployment state vocabulary', () => {
    expect(GIT_DEPLOYMENT_STATUSES).toEqual([
      'QUEUED',
      'CLONING',
      'BUILDING',
      'PACKING',
      'UPLOADING',
      'DEPLOYING',
      'VERIFYING',
      'HANDED_OFF',
      'SUCCEEDED',
      'FAILED',
      'SUPERSEDED',
      'CANCELED',
      'SKIPPED',
    ])
  })

  it('pins the binding target vocabulary and legacy worker fallback', () => {
    expect(GIT_TARGET_TYPES).toEqual(['worker', 'app'])
    expect(gitTargetTypeValue(undefined)).toBe('worker')
    expect(gitTargetTypeValue('worker')).toBe('worker')
    expect(gitTargetTypeValue('app')).toBe('app')
    expect(() => gitTargetTypeValue('service')).toThrow(/unknown git deployment target type/)
  })

  it('maps worker and app binding targets without changing legacy worker fields', () => {
    const shared = {
      binding_id: 'gb1234567890123456789012',
      provider: 'github',
      installation_id: '12345',
      connection_id: null,
      team_id: 'team',
      cell_id: 'cell',
      repo_owner: 'openflare-test',
      repo_name: 'demo',
      branch: 'main',
      root_directory: '.',
      watch_paths: [],
      install_command: null,
      build_command: null,
      status: 'ACTIVE',
    }
    const worker = mapGitRepositoryBinding({
      ...shared,
      target_type: 'worker',
      worker_id: 'team:worker',
      worker_name: 'worker',
      container_id: null,
      container_name: null,
    })
    expect(worker).toMatchObject({
      targetType: 'worker',
      target: { type: 'worker', id: 'team:worker', name: 'worker' },
      workerId: 'team:worker',
      workerName: 'worker',
      containerId: null,
      containerName: null,
    })

    const app = mapGitRepositoryBinding({
      ...shared,
      target_type: 'app',
      worker_id: null,
      worker_name: null,
      container_id: 'ctr123',
      container_name: 'web',
    })
    expect(app).toMatchObject({
      targetType: 'app',
      target: { type: 'app', id: 'ctr123', name: 'web' },
      workerId: null,
      workerName: null,
      containerId: 'ctr123',
      containerName: 'web',
    })
  })

  it('accepts only documented state-machine edges', () => {
    expect(canTransitionGitDeployment('QUEUED', 'CLONING')).toBe(true)
    expect(canTransitionGitDeployment('QUEUED', 'SUPERSEDED')).toBe(true)
    expect(canTransitionGitDeployment('QUEUED', 'CANCELED')).toBe(true)
    expect(canTransitionGitDeployment('CLONING', 'BUILDING')).toBe(true)
    expect(canTransitionGitDeployment('BUILDING', 'UPLOADING')).toBe(true)
    expect(canTransitionGitDeployment('UPLOADING', 'DEPLOYING')).toBe(true)
    // DEPLOYING→VERIFYING is fence-only: the runner-driven endpoint must
    // never enter it, or completion coordinates could be fabricated.
    expect(canTransitionGitDeployment('DEPLOYING', 'VERIFYING')).toBe(false)
    expect(canTransitionGitDeployment('VERIFYING', 'SUCCEEDED')).toBe(true)
    expect(canTransitionGitDeployment('VERIFYING', 'FAILED')).toBe(true)
    // Exact cancellation is impossible after the atomic activation fence.
    expect(canTransitionGitDeployment('VERIFYING', 'CANCELED')).toBe(false)

    expect(canTransitionGitDeployment('QUEUED', 'BUILDING')).toBe(false)
    expect(canTransitionGitDeployment('CLONING', 'UPLOADING')).toBe(false)
    expect(canTransitionGitDeployment('BUILDING', 'SUCCEEDED')).toBe(false)
    expect(canTransitionGitDeployment('CLONING', 'SUPERSEDED')).toBe(false)
    expect(canTransitionGitDeployment('SUCCEEDED', 'FAILED')).toBe(false)
    expect(canTransitionGitDeployment('FAILED', 'QUEUED')).toBe(false)
    expect(canTransitionGitDeployment('SUPERSEDED', 'QUEUED')).toBe(false)
    expect(canTransitionGitDeployment('CANCELED', 'FAILED')).toBe(false)
    expect(canTransitionGitDeployment('SKIPPED', 'QUEUED')).toBe(false)
    expect(canTransitionGitDeployment('SKIPPED', 'FAILED')).toBe(false)
  })

  it('accepts secret references but rejects plaintext-shaped values', () => {
    expect(isValidSecretReference('file:/run/secrets/github_app_private_key')).toBe(true)
    expect(isValidSecretReference('env-file:GITHUB_APP_PRIVATE_KEY_FILE')).toBe(true)
    expect(isValidSecretReference('env:GITHUB_APP_PRIVATE_KEY')).toBe(false)
    expect(isValidSecretReference('GITHUB_APP_PRIVATE_KEY')).toBe(false)
    expect(isValidSecretReference('-----BEGIN PRIVATE KEY-----\nabc')).toBe(false)
    expect(isValidSecretReference('file:relative-secret')).toBe(false)
    expect(isValidSecretReference('file:/run/secrets/has space')).toBe(false)
    expect(isValidSecretReference('env-file:lowercase')).toBe(false)
  })

  it('validates GitHub owner and repository shapes', () => {
    expect(isValidGitHubOwner('becoolme')).toBe(true)
    expect(isValidGitHubOwner('org-name')).toBe(true)
    expect(isValidGitHubOwner('-bad')).toBe(false)
    expect(isValidGitHubOwner('bad-')).toBe(false)
    expect(isValidGitHubOwner('bad_name')).toBe(false)
    expect(isValidGitHubRepositoryName('openflare-control')).toBe(true)
    expect(isValidGitHubRepositoryName('repo.name_1')).toBe(true)
    expect(isValidGitHubRepositoryName('.')).toBe(false)
    expect(isValidGitHubRepositoryName('..')).toBe(false)
    expect(isValidGitHubRepositoryName('bad/name')).toBe(false)
  })

  it('validates branch names conservatively', () => {
    expect(isValidGitBranch('main')).toBe(true)
    expect(isValidGitBranch('feature/github-deploy')).toBe(true)
    expect(isValidGitBranch('release-2026.01')).toBe(true)
    expect(isValidGitBranch('')).toBe(false)
    expect(isValidGitBranch('/main')).toBe(false)
    expect(isValidGitBranch('main/')).toBe(false)
    expect(isValidGitBranch('feature//x')).toBe(false)
    expect(isValidGitBranch('feature..x')).toBe(false)
    expect(isValidGitBranch('bad branch')).toBe(false)
    expect(isValidGitBranch('bad~branch')).toBe(false)
    expect(isValidGitBranch('.hidden')).toBe(false)
    expect(isValidGitBranch('topic.lock')).toBe(false)
    expect(isValidGitBranch('@{upstream}')).toBe(false)
  })

  it('validates and normalizes root directories without allowing traversal', () => {
    expect(isValidRootDirectory('.')).toBe(true)
    expect(normalizeRootDirectory('apps/worker')).toBe('apps/worker')
    expect(isValidRootDirectory('apps/worker/')).toBe(false)
    expect(isValidRootDirectory('/apps/worker')).toBe(false)
    expect(isValidRootDirectory('../worker')).toBe(false)
    expect(isValidRootDirectory('apps/../worker')).toBe(false)
    expect(isValidRootDirectory('apps//worker')).toBe(false)
    expect(isValidRootDirectory('apps\\worker')).toBe(false)
    expect(() => normalizeRootDirectory('../worker')).toThrow(/relative POSIX directory/)
  })

  it('bounds the root directory depth so a preview cannot walk unbounded', () => {
    const atCap = Array.from({ length: GIT_ROOT_DIRECTORY_MAX_DEPTH }, (_, i) => `d${i}`)
    const overCap = [...atCap, 'one-too-many']
    expect(GIT_ROOT_DIRECTORY_MAX_DEPTH).toBe(12)
    expect(isValidRootDirectory(atCap.join('/'))).toBe(true)
    expect(isValidRootDirectory(overCap.join('/'))).toBe(false)
    expect(() => normalizeRootDirectory(overCap.join('/'))).toThrow(/relative POSIX directory/)
  })

  it('bounds stored metadata', () => {
    expect(assertJsonMetadata({ ok: true })).toEqual({ ok: true })
    expect(() => assertJsonMetadata({ blob: 'x'.repeat(17 * 1024) })).toThrow(/16 KiB/)
  })

  it('validates the runner lease bounds', () => {
    expect(normalizeGitDeploymentLeaseMs(undefined)).toBe(15 * 60_000)
    expect(normalizeGitDeploymentLeaseMs(30_000)).toBe(30_000)
    expect(normalizeGitDeploymentLeaseMs(6 * 60 * 60_000)).toBe(6 * 60 * 60_000)
    expect(() => normalizeGitDeploymentLeaseMs(29_999)).toThrow(/30000/)
    expect(() => normalizeGitDeploymentLeaseMs(6 * 60 * 60_000 + 1)).toThrow(/21600000/)
    expect(() => normalizeGitDeploymentLeaseMs(30_000.5)).toThrow(/integer/)
  })
})

describe('git runner credential configuration', () => {
  it('resolves PLANE_GIT_RUNNER_TOKEN file-first and preserves explicit emptiness', () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-runner-token-'))
    const path = join(dir, 'token')
    const previousFile = process.env.PLANE_GIT_RUNNER_TOKEN_FILE
    const previousEnv = process.env.PLANE_GIT_RUNNER_TOKEN
    try {
      writeFileSync(path, '  file-mounted-runner-token\n')
      process.env.PLANE_GIT_RUNNER_TOKEN_FILE = path
      process.env.PLANE_GIT_RUNNER_TOKEN = 'direct-env-value'
      expect(resolveGitRunnerToken()).toBe('file-mounted-runner-token')
      expect(resolveGitRunnerToken('injected-value')).toBe('injected-value')
      expect(resolveGitRunnerToken('')).toBeUndefined()
    } finally {
      if (previousFile === undefined) delete process.env.PLANE_GIT_RUNNER_TOKEN_FILE
      else process.env.PLANE_GIT_RUNNER_TOKEN_FILE = previousFile
      if (previousEnv === undefined) delete process.env.PLANE_GIT_RUNNER_TOKEN
      else process.env.PLANE_GIT_RUNNER_TOKEN = previousEnv
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('requires the scoped runner credential to be distinct from admin', () => {
    expect(() =>
      assertGitRunnerTokenIsDistinct({ adminToken: 'same-token', gitRunnerToken: 'same-token' })
    ).toThrow(/distinct/)
    expect(() =>
      assertGitRunnerTokenIsDistinct({ adminToken: 'admin-token', gitRunnerToken: 'runner-token' })
    ).not.toThrow()
  })
})

describe('GitHub webhook signature validation', () => {
  it('resolves the webhook secret through the file-backed env secret convention', () => {
    const dir = mkdtempSync(join(tmpdir(), 'github-webhook-secret-'))
    const path = join(dir, 'secret')
    const previousFile = process.env.GITHUB_WEBHOOK_SECRET_FILE
    const previousEnv = process.env.GITHUB_WEBHOOK_SECRET
    try {
      writeFileSync(path, '  file-mounted-webhook-secret\n')
      process.env.GITHUB_WEBHOOK_SECRET_FILE = path
      process.env.GITHUB_WEBHOOK_SECRET = 'direct-env-value'
      expect(resolveGitHubWebhookSecret()).toBe('file-mounted-webhook-secret')
      expect(resolveGitHubWebhookSecret('injected-value')).toBe('injected-value')
    } finally {
      if (previousFile === undefined) delete process.env.GITHUB_WEBHOOK_SECRET_FILE
      else process.env.GITHUB_WEBHOOK_SECRET_FILE = previousFile
      if (previousEnv === undefined) delete process.env.GITHUB_WEBHOOK_SECRET
      else process.env.GITHUB_WEBHOOK_SECRET = previousEnv
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('accepts the exact raw-body HMAC and rejects mutation or malformed headers', () => {
    const secret = 'webhook-secret'
    const raw = Buffer.from(JSON.stringify({ ref: 'refs/heads/main', after: 'abc' }))
    const hex = createHmac('sha256', secret).update(raw).digest('hex')
    expect(isValidGitHubSignature(secret, raw, `sha256=${hex}`)).toBe(true)
    expect(isValidGitHubSignature('other-secret', raw, `sha256=${hex}`)).toBe(false)
    expect(
      isValidGitHubSignature(secret, Buffer.concat([raw, Buffer.from(' ')]), `sha256=${hex}`)
    ).toBe(false)
    expect(isValidGitHubSignature(secret, raw, `SHA256=${hex}`)).toBe(false)
    expect(isValidGitHubSignature(secret, raw, `sha256=${hex.toUpperCase()}`)).toBe(false)
    expect(isValidGitHubSignature(secret, raw, hex)).toBe(false)
    expect(isValidGitHubSignature(secret, raw, undefined)).toBe(false)
  })
})
