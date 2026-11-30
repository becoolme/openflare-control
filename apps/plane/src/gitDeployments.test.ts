import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  GIT_DEPLOYMENT_STATUSES,
  assertJsonMetadata,
  canTransitionGitDeployment,
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  isValidSecretReference,
  normalizeRootDirectory,
} from './gitDeployments.js'
import { isValidGitHubSignature, resolveGitHubWebhookSecret } from './githubWebhook.js'

describe('git deployment model validation', () => {
  it('pins the exact deployment state vocabulary', () => {
    expect(GIT_DEPLOYMENT_STATUSES).toEqual([
      'QUEUED',
      'CLONING',
      'BUILDING',
      'UPLOADING',
      'DEPLOYING',
      'VERIFYING',
      'SUCCEEDED',
      'FAILED',
      'SUPERSEDED',
      'CANCELED',
    ])
  })

  it('accepts only documented state-machine edges', () => {
    expect(canTransitionGitDeployment('QUEUED', 'CLONING')).toBe(true)
    expect(canTransitionGitDeployment('QUEUED', 'SUPERSEDED')).toBe(true)
    expect(canTransitionGitDeployment('QUEUED', 'CANCELED')).toBe(true)
    expect(canTransitionGitDeployment('CLONING', 'BUILDING')).toBe(true)
    expect(canTransitionGitDeployment('BUILDING', 'UPLOADING')).toBe(true)
    expect(canTransitionGitDeployment('UPLOADING', 'DEPLOYING')).toBe(true)
    expect(canTransitionGitDeployment('DEPLOYING', 'VERIFYING')).toBe(true)
    expect(canTransitionGitDeployment('VERIFYING', 'SUCCEEDED')).toBe(true)
    expect(canTransitionGitDeployment('VERIFYING', 'FAILED')).toBe(true)

    expect(canTransitionGitDeployment('QUEUED', 'BUILDING')).toBe(false)
    expect(canTransitionGitDeployment('CLONING', 'UPLOADING')).toBe(false)
    expect(canTransitionGitDeployment('BUILDING', 'SUCCEEDED')).toBe(false)
    expect(canTransitionGitDeployment('CLONING', 'SUPERSEDED')).toBe(false)
    expect(canTransitionGitDeployment('SUCCEEDED', 'FAILED')).toBe(false)
    expect(canTransitionGitDeployment('FAILED', 'QUEUED')).toBe(false)
    expect(canTransitionGitDeployment('SUPERSEDED', 'QUEUED')).toBe(false)
    expect(canTransitionGitDeployment('CANCELED', 'FAILED')).toBe(false)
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

  it('bounds stored metadata', () => {
    expect(assertJsonMetadata({ ok: true })).toEqual({ ok: true })
    expect(() => assertJsonMetadata({ blob: 'x'.repeat(17 * 1024) })).toThrow(/16 KiB/)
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
