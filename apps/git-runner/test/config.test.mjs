import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_DNS_SERVERS } from 'openflare-runner-core'
import { loadConfig } from '../lib/config.mjs'
import { envSecret } from '../lib/secrets.mjs'
import { testToken } from './helpers.mjs'

/** @param {Record<string, string>} [overrides] */
function baseEnv(overrides = {}) {
  return {
    GIT_RUNNER_TOKEN: testToken,
    GIT_RUNNER_ID: 'runner-test',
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

test('runner identity is required explicitly and keeps its validated shape', () => {
  assert.equal(loadConfig(baseEnv()).runnerId, 'runner-test')
  assert.equal(
    loadConfig(baseEnv({ GIT_RUNNER_ID: 'runner:colo-1_a' })).runnerId,
    'runner:colo-1_a'
  )
  assert.equal(loadConfig(baseEnv({ GIT_RUNNER_ID: 'a'.repeat(128) })).runnerId, 'a'.repeat(128))

  const missing = { ...baseEnv(), GIT_RUNNER_ID: undefined }
  assert.throws(() => loadConfig(missing), /GIT_RUNNER_ID is required.*stable/)
  assert.throws(() => loadConfig(baseEnv({ GIT_RUNNER_ID: '' })), /GIT_RUNNER_ID is required/)
  for (const runnerId of ['-runner', 'runner name', 'runner/name', 'a'.repeat(129)]) {
    assert.throws(
      () => loadConfig(baseEnv({ GIT_RUNNER_ID: runnerId })),
      /GIT_RUNNER_ID has an invalid shape/,
      `runner id ${runnerId} must be rejected`
    )
  }
})

test('a runner without a mounted GitHub App key uses plane-issued tokens', () => {
  const config = loadConfig(baseEnv({ GITHUB_APP_ID: '', GITHUB_APP_PRIVATE_KEY: '' }))
  assert.equal(config.githubAppId, '')
  assert.equal(config.githubPrivateKey, '')
  assert.throws(
    () => loadConfig(baseEnv({ GITHUB_APP_ID: '12345', GITHUB_APP_PRIVATE_KEY: '' })),
    /must be set together/
  )
})

test('the plane admin token is never used as the runner credential', () => {
  const admin = 'plane-admin-token-0123456789abcdef'
  try {
    loadConfig(baseEnv({ GIT_RUNNER_TOKEN: '', PLANE_ADMIN_TOKEN: admin }))
    assert.fail('expected a runner without GIT_RUNNER_TOKEN to fail closed')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    assert.match(message, /GIT_RUNNER_TOKEN.*required/)
    assert.equal(message.includes(admin), false, 'the error must never copy credential material')
  }
  assert.throws(() => loadConfig(baseEnv({ GIT_RUNNER_TOKEN: '' })), /GIT_RUNNER_TOKEN.*required/)
})

test('the narrow runner token is used alongside a distinct admin token', () => {
  const narrow = 'narrow-runner-token-0123456789abcdef'
  const admin = 'plane-admin-token-0123456789abcdef'
  const config = loadConfig(
    baseEnv({
      GIT_RUNNER_TOKEN: narrow,
      PLANE_ADMIN_TOKEN: admin,
    })
  )
  assert.equal(config.bearerToken, narrow)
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
  assert.equal(config.networkImage, null)
  assert.deepEqual(config.dnsServers, [...DEFAULT_DNS_SERVERS])
  assert.deepEqual(config.denyCidrs, [])
  assert.equal(config.githubApiUrl, 'https://api.github.com')

  const network = loadConfig(
    baseEnv({
      GIT_RUNNER_NETWORK_IMAGE: 'openflare-git-runner:test',
      GIT_RUNNER_DNS_SERVERS: '1.1.1.1, 2606:4700:4700::1111',
      GIT_RUNNER_DENY_CIDRS: '203.0.113.0/24,2001:db8:42::/48',
    })
  )
  assert.equal(network.networkImage, 'openflare-git-runner:test')
  assert.deepEqual(network.dnsServers, ['1.1.1.1', '2606:4700:4700::1111'])
  assert.deepEqual(network.denyCidrs, ['203.0.113.0/24', '2001:db8:42::/48'])
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_DNS_SERVERS: '10.0.0.1' })),
    /GIT_RUNNER_DNS_SERVERS.*public resolver/
  )
  assert.deepEqual(
    loadConfig(baseEnv({ GIT_RUNNER_DNS_SERVERS: '' })).dnsServers,
    [...DEFAULT_DNS_SERVERS],
    'an empty compose expansion means the defaults rather than a validation failure'
  )
  assert.deepEqual(loadConfig(baseEnv({ GIT_RUNNER_DENY_CIDRS: '' })).denyCidrs, [])
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_DENY_CIDRS: '10.0.0.0' })),
    /invalid build-network CIDR/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_NETWORK_IMAGE: '-bad' })),
    /network holder image/
  )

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
  assert.equal(
    loadConfig(baseEnv({ GIT_RUNNER_WORKSPACE_ROOT: '/tmp/a,b' })).workspaceRoot,
    '/tmp/a,b',
    'docker cp passes host transfer paths as discrete argv, so commas remain valid'
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_WORKSPACE_ROOT: '/var/lib/openflare/git-runner' })),
    /must not be inside \/var\/lib\/openflare/
  )
  assert.throws(() => loadConfig(baseEnv({ GIT_BUILDER_IMAGE: '-bad' })), /GIT_BUILDER_IMAGE/)
})

test('builder memory is bounded by the 16g ceiling', () => {
  assert.equal(loadConfig(baseEnv({ GIT_BUILDER_MEMORY: '16g' })).build.memory, '16g')
  assert.equal(loadConfig(baseEnv({ GIT_BUILDER_MEMORY: '16384m' })).build.memory, '16384m')
  assert.equal(loadConfig(baseEnv({ GIT_BUILDER_MEMORY: '16777216k' })).build.memory, '16777216k')
  assert.throws(() => loadConfig(baseEnv({ GIT_BUILDER_MEMORY: '17g' })), /GIT_BUILDER_MEMORY/)
  assert.throws(() => loadConfig(baseEnv({ GIT_BUILDER_MEMORY: '16385m' })), /GIT_BUILDER_MEMORY/)
  assert.throws(
    () => loadConfig(baseEnv({ GIT_BUILDER_MEMORY: '16777217k' })),
    /GIT_BUILDER_MEMORY/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_BUILDER_MEMORY: '999999999999999g' })),
    /GIT_BUILDER_MEMORY/
  )
})

test('trusted verifier binary must be an unambiguous absolute printable path', () => {
  const config = loadConfig(baseEnv())
  assert.equal(config.ofBinary, '/usr/local/bin/of')
  assert.equal(
    loadConfig(baseEnv({ GIT_RUNNER_OF_BIN: '/opt/openflare/bin/of' })).ofBinary,
    '/opt/openflare/bin/of'
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_OF_BIN: 'of' })),
    /GIT_RUNNER_OF_BIN.*absolute/
  )
  assert.throws(() => loadConfig(baseEnv({ GIT_RUNNER_OF_BIN: 'bin/of' })), /GIT_RUNNER_OF_BIN/)
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_OF_BIN: '/opt/of bin/of' })),
    /GIT_RUNNER_OF_BIN/
  )
})

test('worker base domain normalization and validation feed only the probe', () => {
  assert.equal(loadConfig(baseEnv()).workerBaseDomain, null)
  assert.equal(
    loadConfig(baseEnv({ GIT_RUNNER_WORKER_BASE_DOMAIN: 'Workers.Example.COM' })).workerBaseDomain,
    'workers.example.com'
  )
  assert.equal(
    loadConfig(baseEnv({ GIT_RUNNER_WORKER_BASE_DOMAIN: 'workers.example.com.' })).workerBaseDomain,
    'workers.example.com'
  )
  // Single-label zones are valid for local/dev parity with the plane.
  assert.equal(
    loadConfig(baseEnv({ GIT_RUNNER_WORKER_BASE_DOMAIN: 'internal' })).workerBaseDomain,
    'internal'
  )
  for (const bad of [
    'https://workers.example.com',
    'workers.example.com:443',
    'workers.example.com/path',
    'workers..example.com',
    '-workers.example.com',
    'workers.example.com-',
    '192.168.0.1',
    'bad label.example.com',
    `${'a'.repeat(64)}.example.com`,
  ]) {
    assert.throws(
      () => loadConfig(baseEnv({ GIT_RUNNER_WORKER_BASE_DOMAIN: bad })),
      /GIT_RUNNER_WORKER_BASE_DOMAIN/
    )
  }
})

test('verify and probe timeouts are bounded integers with safe defaults', () => {
  const config = loadConfig(baseEnv())
  assert.equal(config.artifactVerifyTimeoutMs, 120_000)
  assert.equal(config.verifyProbeTimeoutMs, 5000)
  assert.equal(config.verifyProbeWindowMs, 60_000)
  const custom = loadConfig(
    baseEnv({
      GIT_RUNNER_ARTIFACT_VERIFY_TIMEOUT_MS: '30000',
      GIT_RUNNER_VERIFY_PROBE_TIMEOUT_MS: '1000',
      GIT_RUNNER_VERIFY_PROBE_WINDOW_MS: '0',
    })
  )
  assert.equal(custom.artifactVerifyTimeoutMs, 30_000)
  assert.equal(custom.verifyProbeTimeoutMs, 1000)
  assert.equal(custom.verifyProbeWindowMs, 0)
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_ARTIFACT_VERIFY_TIMEOUT_MS: '100' })),
    /GIT_RUNNER_ARTIFACT_VERIFY_TIMEOUT_MS/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_VERIFY_PROBE_TIMEOUT_MS: '60000' })),
    /GIT_RUNNER_VERIFY_PROBE_TIMEOUT_MS/
  )
  assert.throws(
    () => loadConfig(baseEnv({ GIT_RUNNER_VERIFY_PROBE_WINDOW_MS: '600001' })),
    /GIT_RUNNER_VERIFY_PROBE_WINDOW_MS/
  )
})

test('verify probe mode defaults to public, accepts off, and rejects anything else', () => {
  assert.equal(loadConfig(baseEnv()).verifyProbeMode, 'public')
  assert.equal(loadConfig(baseEnv({ GIT_RUNNER_VERIFY_PROBE: 'off' })).verifyProbeMode, 'off')
  assert.equal(loadConfig(baseEnv({ GIT_RUNNER_VERIFY_PROBE: 'public' })).verifyProbeMode, 'public')
  assert.equal(loadConfig(baseEnv({ GIT_RUNNER_VERIFY_PROBE: '' })).verifyProbeMode, 'public')
  for (const bad of ['disabled', 'none', 'true', '0', 'OFF', 'internal']) {
    assert.throws(
      () => loadConfig(baseEnv({ GIT_RUNNER_VERIFY_PROBE: bad })),
      /GIT_RUNNER_VERIFY_PROBE must be public or off/
    )
  }
})

test('builds run as an unprivileged uid:gid by default and the override is numeric only', () => {
  assert.equal(loadConfig(baseEnv()).build.user, '1000:1000')
  assert.equal(loadConfig(baseEnv({ GIT_BUILDER_USER: '' })).build.user, '1000:1000')
  // A bare uid gets the matching gid instead of Docker's root-group fallback.
  assert.equal(loadConfig(baseEnv({ GIT_BUILDER_USER: '2000' })).build.user, '2000:2000')
  assert.equal(loadConfig(baseEnv({ GIT_BUILDER_USER: '2000:3000' })).build.user, '2000:3000')
  assert.equal(loadConfig(baseEnv({ GIT_BUILDER_USER: '0:0' })).build.user, '0:0')
  for (const value of ['root', 'node', '1000:node', '-1', '1000:1000:1', '99999999999']) {
    assert.throws(() => loadConfig(baseEnv({ GIT_BUILDER_USER: value })), /GIT_BUILDER_USER/, value)
  }
})

test('writable build workspace always has finite byte and entry budgets', () => {
  const defaults = loadConfig(baseEnv()).build
  assert.equal(defaults.workspaceLimitBytes, 2 * 1024 * 1024 * 1024)
  assert.equal(defaults.workspaceLimitEntries, 250_000)
  assert.equal(
    loadConfig(baseEnv({ GIT_BUILDER_WORKSPACE_LIMIT_BYTES: '' })).build.workspaceLimitBytes,
    defaults.workspaceLimitBytes
  )
  assert.equal(
    loadConfig(baseEnv({ GIT_BUILDER_WORKSPACE_LIMIT_BYTES: '8388608' })).build.workspaceLimitBytes,
    8 * 1024 * 1024
  )
  assert.equal(
    loadConfig(baseEnv({ GIT_BUILDER_WORKSPACE_LIMIT_ENTRIES: '5000' })).build
      .workspaceLimitEntries,
    5000
  )
  for (const [name, value] of [
    ['GIT_BUILDER_WORKSPACE_LIMIT_BYTES', '1048575'],
    ['GIT_BUILDER_WORKSPACE_LIMIT_BYTES', '1099511627777'],
    ['GIT_BUILDER_WORKSPACE_LIMIT_BYTES', 'unbounded'],
    ['GIT_BUILDER_WORKSPACE_LIMIT_ENTRIES', '999'],
    ['GIT_BUILDER_WORKSPACE_LIMIT_ENTRIES', '10000001'],
    ['GIT_BUILDER_WORKSPACE_LIMIT_ENTRIES', 'many'],
  ]) {
    assert.throws(
      () => loadConfig(baseEnv({ [name]: value })),
      new RegExp(name),
      `${name}=${value}`
    )
  }
})
