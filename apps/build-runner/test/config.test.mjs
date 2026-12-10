import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import { DEFAULT_DNS_SERVERS } from '../lib/networkPolicy.mjs'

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
    assert.equal(config.networkImage, null)
    assert.deepEqual(config.dnsServers, [...DEFAULT_DNS_SERVERS])
    assert.deepEqual(config.denyCidrs, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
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

test('build-network configuration accepts public resolvers and explicit deny ranges', () => {
  const config = loadConfig({
    BUILD_RUNNER_TOKEN: TOKEN,
    BUILD_RUNNER_DNS_SERVERS: '1.1.1.1,9.9.9.9',
    BUILD_RUNNER_DENY_CIDRS: '10.42.0.0/16,fd00:1234::/64',
    BUILD_RUNNER_NETWORK_IMAGE: 'openflare-build-runner:test',
  })
  assert.deepEqual(config.dnsServers, ['1.1.1.1', '9.9.9.9'])
  assert.deepEqual(config.denyCidrs, ['10.42.0.0/16', 'fd00:1234::/64'])
  assert.equal(config.networkImage, 'openflare-build-runner:test')
})

test('build-network configuration fails closed on private resolvers and bad ranges', () => {
  const base = { BUILD_RUNNER_TOKEN: TOKEN }
  assert.throws(
    () => loadConfig({ ...base, BUILD_RUNNER_DNS_SERVERS: '127.0.0.1' }),
    /not a public resolver/
  )
  assert.throws(
    () => loadConfig({ ...base, BUILD_RUNNER_DNS_SERVERS: '10.0.0.53' }),
    /not a public resolver/
  )
  assert.throws(() => loadConfig({ ...base, BUILD_RUNNER_DENY_CIDRS: 'nope' }), /invalid/)
  assert.throws(
    () => loadConfig({ ...base, BUILD_RUNNER_NETWORK_IMAGE: 'bad image' }),
    /holder image reference is invalid/
  )
})
