import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import { envSecret } from '../lib/secrets.mjs'
import { testToken } from './helpers.mjs'

/** @param {Record<string, string>} [overrides] */
function baseEnv(overrides = {}) {
  return {
    GIT_RUNNER_TOKEN: testToken,
    GITHUB_APP_ID: '12345',
    GITHUB_APP_PRIVATE_KEY: 'pem-placeholder',
    GIT_BUILDER_IMAGE: 'openflare-git-builder:test',
    ...overrides,
  }
}

test('file-first secrets take precedence over direct environment values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ofgit-config-'))
  try {
    const tokenFile = join(dir, 'runner-token')
    const keyFile = join(dir, 'github-key')
    await writeFile(tokenFile, 'file-runner-token-0123456789abcdef\n')
    await writeFile(keyFile, 'file-private-key\n')
    const config = loadConfig(
      baseEnv({
        GIT_RUNNER_TOKEN: 'env-runner-token-0123456789abcdef',
        GIT_RUNNER_TOKEN_FILE: tokenFile,
        GITHUB_APP_PRIVATE_KEY: 'env-private-key',
        GITHUB_APP_PRIVATE_KEY_FILE: keyFile,
      })
    )
    assert.equal(config.bearerToken, 'file-runner-token-0123456789abcdef')
    assert.equal(config.githubPrivateKey, 'file-private-key')
    assert.equal(config.bearerTokenName, 'GIT_RUNNER_TOKEN')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('secret files fail closed when unreadable or empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ofgit-secret-'))
  try {
    assert.throws(
      () => envSecret('TEST_SECRET', { env: { TEST_SECRET_FILE: join(dir, 'missing') } }),
      /unreadable/
    )
    const empty = join(dir, 'empty')
    await writeFile(empty, '\n')
    assert.throws(
      () => envSecret('TEST_SECRET', { env: { TEST_SECRET_FILE: empty, TEST_SECRET: 'fallback' } }),
      /empty/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('plane admin token is only the documented transitional fallback', () => {
  const admin = 'plane-admin-token-0123456789abcdef'
  const config = loadConfig(
    baseEnv({
      GIT_RUNNER_TOKEN: '',
      PLANE_ADMIN_TOKEN: admin,
    })
  )
  assert.equal(config.bearerToken, admin)
  assert.equal(config.bearerTokenName, 'PLANE_ADMIN_TOKEN')

  assert.throws(() => loadConfig(baseEnv({ GIT_RUNNER_TOKEN: '' })), /TOKEN.*required/)
})

test('the narrow runner token always wins over a simultaneously configured admin token', () => {
  const narrow = 'narrow-runner-token-0123456789abcdef'
  const admin = 'plane-admin-token-0123456789abcdef'
  const config = loadConfig(
    baseEnv({
      GIT_RUNNER_TOKEN: narrow,
      PLANE_ADMIN_TOKEN: admin,
    })
  )
  assert.equal(config.bearerToken, narrow)
  assert.equal(config.bearerTokenName, 'GIT_RUNNER_TOKEN')
})

test('identical runner and admin tokens fail closed without leaking either value', () => {
  const shared = 'shared-credential-0123456789abcdef'
  try {
    loadConfig(
      baseEnv({
        GIT_RUNNER_TOKEN: shared,
        PLANE_ADMIN_TOKEN: shared,
      })
    )
    assert.fail('expected identical credentials to be rejected')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    assert.match(message, /must differ/)
    assert.equal(
      message.includes(shared),
      false,
      'the validation error must never copy credential material'
    )
  }
})

test('identical file-based runner token and env admin token are also rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ofgit-tokens-'))
  try {
    const shared = 'shared-credential-0123456789abcdef'
    const tokenFile = join(dir, 'runner-token')
    await writeFile(tokenFile, `${shared}\n`)
    assert.throws(
      () =>
        loadConfig(
          baseEnv({
            GIT_RUNNER_TOKEN: '',
            GIT_RUNNER_TOKEN_FILE: tokenFile,
            PLANE_ADMIN_TOKEN: shared,
          })
        ),
      /must differ/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('heartbeat interval and lease margin are configurable with bounded validation', () => {
  const config = loadConfig(baseEnv())
  assert.equal(config.heartbeatIntervalMs, 10_000)
  assert.equal(config.leaseMarginMs, 5_000)

  const custom = loadConfig(
    baseEnv({
      GIT_RUNNER_HEARTBEAT_INTERVAL_MS: '2000',
      GIT_RUNNER_LEASE_MARGIN_MS: '1500',
    })
  )
  assert.equal(custom.heartbeatIntervalMs, 2000)
  assert.equal(custom.leaseMarginMs, 1500)

  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_HEARTBEAT_INTERVAL_MS: '100' })),
    /GIT_RUNNER_HEARTBEAT_INTERVAL_MS/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_HEARTBEAT_INTERVAL_MS: '120000' })),
    /GIT_RUNNER_HEARTBEAT_INTERVAL_MS/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_LEASE_MARGIN_MS: '-1' })),
    /GIT_RUNNER_LEASE_MARGIN_MS/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_LEASE_MARGIN_MS: 'abc' })),
    /GIT_RUNNER_LEASE_MARGIN_MS/
  )
})

test('config validates security-relevant build and URL inputs', () => {
  const config = loadConfig(baseEnv())
  assert.equal(config.build.networkEgress, 'internal')
  assert.equal(config.githubApiUrl, 'https://api.github.com')

  assert.throws(() => loadConfig(baseEnv({ GIT_BUILDER_EGRESS: 'host' })), /GIT_BUILDER_EGRESS/)
  assert.throws(() => loadConfig(baseEnv({ PLANE_URL: 'ftp://plane.test' })), /http or https/)
  assert.throws(
    () => loadConfig(baseEnv({ PLANE_URL: 'https://user:pw@plane.test' })),
    /credentials/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GITHUB_API_URL: 'http://github-api.test' })),
    /GITHUB_API_URL.*https/
  )
  assert.equal(
    loadConfig(baseEnv({ GIT_RUNNER_COMMIT_STATUS: 'false' })).commitStatusEnabled,
    false
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_COMMIT_STATUS: 'maybe' })),
    /GIT_RUNNER_COMMIT_STATUS/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_WORKSPACE_ROOT: '/tmp/a,b' })),
    /WORKSPACE_ROOT/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_WORKSPACE_ROOT: '/var/lib/openflare/git-runner' })),
    /must not be inside \/var\/lib\/openflare/
  )
  assert.throws(() => loadConfig(baseEnv({ GIT_BUILDER_IMAGE: '-bad' })), /GIT_BUILDER_IMAGE/)
})
