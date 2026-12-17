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
    assert.equal(config.cacheMode, 'off')
    assert.equal(config.cacheWorkerIdleMs, 600_000)
    assert.equal(config.cacheLeaseMs, 120_000)
    assert.equal(config.cacheMetricsPort, 9496)
    assert.equal(config.cacheMetricsMaxOwnerLabels, 100)
    assert.match(config.cacheRoot, /openflare-build-cache$/)
    assert.equal(config.networkImage, null)
    assert.deepEqual(config.dnsServers, [...DEFAULT_DNS_SERVERS])
    assert.deepEqual(config.denyCidrs, [])
    assert.equal(config.runtime, 'auto')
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
  assert.equal(config.cacheConfig.workerIdleMs, 5_000)
  assert.equal(config.cacheConfig.capBytes > 0, true)
  assert.equal(config.cacheConfig.targetBytes <= config.cacheConfig.capBytes, true)
})

test('cache metrics settings parse the loopback port and owner-label cap', () => {
  const config = loadConfig({
    BUILD_RUNNER_TOKEN: TOKEN,
    BUILD_CACHE_METRICS_PORT: '19500',
    BUILD_CACHE_METRICS_MAX_OWNER_LABELS: '25',
  })
  assert.equal(config.cacheMetricsPort, 19_500)
  assert.equal(config.cacheMetricsMaxOwnerLabels, 25)
  assert.equal(
    loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_CACHE_METRICS_PORT: '0' }).cacheMetricsPort,
    0
  )
  assert.equal(
    loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_CACHE_METRICS_MAX_OWNER_LABELS: '0' })
      .cacheMetricsMaxOwnerLabels,
    0
  )
  assert.throws(
    () => loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_CACHE_METRICS_PORT: '65536' }),
    /BUILD_CACHE_METRICS_PORT must be between 0 and 65535/
  )
  assert.throws(
    () => loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_CACHE_METRICS_MAX_OWNER_LABELS: '-1' }),
    /BUILD_CACHE_METRICS_MAX_OWNER_LABELS must be an integer/
  )
})

test('cache policy settings parse caps, TTL, per-owner ceiling and interval', () => {
  const config = loadConfig({
    BUILD_RUNNER_TOKEN: TOKEN,
    BUILD_CACHE_MODE: 'per-project',
    BUILD_CACHE_ROOT: '/tmp/of-cache-policy-root',
    BUILD_CACHE_MAX_BYTES: '1048576',
    BUILD_CACHE_MIN_BYTES: '0',
    BUILD_CACHE_TTL_HOURS: '2',
    BUILD_CACHE_TARGET_PERCENT: '50',
    BUILD_CACHE_PER_OWNER_MAX_BYTES: '4096',
    BUILD_CACHE_PER_OWNER_MAX_ENTRIES: '48',
    BUILD_CACHE_EVICTION_INTERVAL_MS: '15000',
  })
  assert.equal(config.cacheConfig.maxBytes, 1_048_576)
  assert.equal(config.cacheConfig.capBytes, 1_048_576)
  assert.equal(config.cacheConfig.targetBytes, 524_288)
  assert.equal(config.cacheConfig.ttlMs, 2 * 3_600_000)
  assert.equal(config.cacheConfig.perOwnerMaxBytes, 4_096)
  assert.equal(config.cacheConfig.perOwnerMaxEntries, 48)
  assert.equal(config.cacheConfig.evictionIntervalMs, 15_000)
})

test('cache configuration rejects bad modes, bad roots and workspace overlap', () => {
  assert.throws(
    () => loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_CACHE_MODE: 'shared' }),
    /BUILD_CACHE_MODE must be "off" or "per-project"/
  )
  assert.throws(
    () => loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_CACHE_WORKER_IDLE_MS: 'soon' }),
    /BUILD_CACHE_WORKER_IDLE_MS must be/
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

test('BUILD_RUNNER_RUNTIME accepts runsc, auto and runc and rejects anything else', () => {
  for (const runtime of ['runsc', 'auto', 'runc']) {
    assert.equal(
      loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_RUNNER_RUNTIME: runtime }).runtime,
      runtime
    )
  }
  for (const invalid of ['', 'kata', 'runsc ']) {
    assert.throws(
      () => loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_RUNNER_RUNTIME: invalid }),
      /BUILD_RUNNER_RUNTIME must be "runsc", "auto" or "runc"/
    )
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

test('registry CA configuration defaults off and requires an existing absolute file', async () => {
  assert.equal(loadConfig({ BUILD_RUNNER_TOKEN: TOKEN }).registryCaFile, null)
  assert.equal(
    loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_RUNNER_REGISTRY_CA_FILE: '' }).registryCaFile,
    null
  )
  const dir = await mkdtemp(join(tmpdir(), 'build-runner-ca-'))
  try {
    const file = join(dir, 'ca.pem')
    await writeFile(file, '-----BEGIN CERTIFICATE-----\n', { mode: 0o600 })
    assert.equal(
      loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_RUNNER_REGISTRY_CA_FILE: file }).registryCaFile,
      file
    )
    assert.throws(
      () =>
        loadConfig({
          BUILD_RUNNER_TOKEN: TOKEN,
          BUILD_RUNNER_REGISTRY_CA_FILE: join(dir, 'missing.pem'),
        }),
      /does not name an existing file/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  for (const value of ['relative/ca.pem', '/tmp/has,comma.pem']) {
    assert.throws(
      () => loadConfig({ BUILD_RUNNER_TOKEN: TOKEN, BUILD_RUNNER_REGISTRY_CA_FILE: value }),
      /absolute path without commas/,
      value
    )
  }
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
