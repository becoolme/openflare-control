import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../lib/config.mjs'

const TOKEN = 'build-runner-token-0123456789abcdef'

test('configuration has safe defaults and reads the scoped token file first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'build-runner-config-'))
  try {
    const file = join(dir, 'token')
    await writeFile(file, `${TOKEN}\n`, { mode: 0o600 })
    const config = loadConfig({ BUILD_RUNNER_TOKEN_FILE: file })
    assert.equal(config.bearerToken, TOKEN)
    assert.equal(config.planeUrl, 'http://plane:8787')
    assert.equal(config.pollIntervalMs, 2000)
    assert.equal(config.heartbeatIntervalMs, 10_000)
    assert.equal(config.leaseMarginMs, 5000)
    assert.equal(config.planeTimeoutMs, 10_000)
    assert.equal(config.shutdownGraceMs, 30_000)
    assert.match(config.runnerId, /^build-runner-/)
    assert.equal(config.workspaceRoot.includes('openflare-build-runner-'), true)
    assert.equal(config.cacheMode, 'off')
    assert.equal(config.cacheWorkerIdleMs, 600_000)
    assert.equal(config.cacheLeaseMs, 120_000)
    assert.match(config.cacheRoot, /openflare-build-cache$/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache configuration reads the documented environment variables', () => {
  const config = loadConfig({
    BUILD_RUNNER_TOKEN: TOKEN,
    BUILD_CACHE_MODE: 'per-project',
    BUILD_CACHE_ROOT: '/tmp/of-cache-root',
    BUILD_CACHE_WORKER_IDLE_MS: '5000',
    BUILD_CACHE_LEASE_TTL_MS: '30000',
  })
  assert.equal(config.cacheMode, 'per-project')
  assert.equal(config.cacheRoot, '/tmp/of-cache-root')
  assert.equal(config.cacheWorkerIdleMs, 5_000)
  assert.equal(config.cacheLeaseMs, 30_000)
})

test('cache configuration rejects bad modes, bad roots and workspace overlap', () => {
  assert.throws(
    () => loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_CACHE_MODE: 'shared' }),
    /BUILD_CACHE_MODE must be "off" or "per-project"/
  )
  assert.throws(
    () => loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_CACHE_WORKER_IDLE_MS: 'soon' }),
    /BUILD_CACHE_WORKER_IDLE_MS must be an integer/
  )
  assert.throws(
    () => loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_CACHE_ROOT: '/tmp/has,comma' }),
    /BUILD_CACHE_ROOT must not contain control characters or commas/
  )
  assert.throws(
    () =>
      loadConfig({
        BUILD_RUNNER_TOKEN: TOKEN,
        BUILD_RUNNER_WORKSPACE_ROOT: '/tmp/of-workspace',
        BUILD_CACHE_ROOT: '/tmp/of-workspace/cache',
      }),
    /BUILD_CACHE_ROOT must not overlap BUILD_RUNNER_WORKSPACE_ROOT/
  )
})

test('configuration rejects missing or weak credentials', () => {
  assert.throws(() => loadConfig({}), /BUILD_RUNNER_TOKEN_FILE\/BUILD_RUNNER_TOKEN is required/)
  assert.throws(
    () => loadConfig({ BUILD_RUNNER_TOKEN: 'too-short' }),
    /BUILD_RUNNER_TOKEN must be at least 32 characters/
  )
})

test('configuration rejects credential-bearing plane URLs and unsafe workspace roots', () => {
  const base = { BUILD_RUNNER_TOKEN: TOKEN }
  assert.throws(
    () => loadConfig({ ...base, BUILD_RUNNER_PLANE_URL: 'http://user:pass@plane.test' }),
    /must not contain credentials/
  )
  assert.throws(
    () => loadConfig({ ...base, BUILD_RUNNER_WORKSPACE_ROOT: '/var/run/docker.sock/builds' }),
    /must not be inside/
  )
  assert.throws(
    () => loadConfig({ ...base, BUILD_RUNNER_ID: 'bad id' }),
    /BUILD_RUNNER_ID has an invalid shape/
  )
  assert.throws(
    () => loadConfig({ ...base, BUILD_RUNNER_SHUTDOWN_GRACE_MS: 'soon' }),
    /BUILD_RUNNER_SHUTDOWN_GRACE_MS must be an integer/
  )
})
