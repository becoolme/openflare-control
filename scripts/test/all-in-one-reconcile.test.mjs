// Unit tests for the dependency-free all-in-one reconcile hook. Docker is
// mocked; no containers, release tags, Cloudflare tokens, or real secrets are
// involved.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureRequiredLayout,
  extractReconcileConfig,
  parseDotenv,
  renderTemplate,
  runReconcile,
  tenantHostExclusions,
  validateRequiredSecrets,
} from '../all-in-one-reconcile.mjs'
import {
  evaluateReleaseRequirements,
  parseReleaseRequirements,
} from '../../apps/updater/lib/releaseRequirements.mjs'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const templateDir = join(repoRoot, 'deploy', 'docker', 'all-in-one', 'traefik')
const TARGET = 'v1.2.3'
const DB_PASSWORD = 'postgres-secret-0123456789abcdef-never-print'

function makeFixture({ edgeMode = 'dns-only', trustedIps = '', apiHost = 'api.example.com' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-reconcile-test-'))
  const repo = join(dir, 'release')
  const configRoot = join(dir, 'config-root')
  const envFile = join(dir, 'state', '.env')
  mkdirSync(join(repo, 'deploy', 'docker', 'all-in-one', 'traefik'), { recursive: true })
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(dirname(envFile), { recursive: true })
  for (const file of ['traefik.template.yml', 'edge-routes.template.yml']) {
    copyFileSync(
      join(templateDir, file),
      join(repo, 'deploy', 'docker', 'all-in-one', 'traefik', file)
    )
  }
  writeFileSync(join(repo, 'docker-compose.all-in-one.yml'), 'services: {}\n')

  const staticConfig = join(configRoot, 'config', 'traefik.yml')
  const dynamicDir = join(configRoot, 'config', 'traefik-dynamic')
  mkdirSync(join(configRoot, 'secrets'), { recursive: true })
  for (const name of ['cloudflare_zone_api_token', 'cloudflare_dns_api_token']) {
    writeFileSync(join(configRoot, 'secrets', name), `${name}-fixture`, { mode: 0o600 })
    chmodSync(join(configRoot, 'secrets', name), 0o600)
  }

  const lines = [
    '# fixture env',
    `OPENFLARE_IMAGE_TAG=${TARGET}`,
    `OPENFLARE_INSTALL_DIR=${repo}`,
    `OPENFLARE_CONFIG_ROOT=${configRoot}`,
    `OPENFLARE_ENV_FILE=${envFile}`,
    `OPENFLARE_TRAEFIK_STATIC_CONFIG=${staticConfig}`,
    `OPENFLARE_TRAEFIK_DYNAMIC_DIR=${dynamicDir}`,
    'OPENFLARE_BASE_DOMAIN=example.com',
    'OPENFLARE_WORKER_BASE_DOMAIN=example.com',
    'OPENFLARE_PUBLIC_IPV4=8.8.8.8',
    'OPENFLARE_ACME_EMAIL=admin@example.com',
    'OPENFLARE_ACME_CA_SERVER=https://acme-v02.api.letsencrypt.org/directory',
    'TRAEFIK_LOG_LEVEL=WARN',
    'OPENFLARE_CREATE_DNS_RECORDS=0',
    'OPENFLARE_ENABLE_UPDATER=0',
    'OPENFLARE_ENABLE_GIT_DEPLOY=0',
    `OPENFLARE_CLOUDFLARE_EDGE_MODE=${edgeMode}`,
    `OPENFLARE_TRAEFIK_TRUSTED_IPS=${trustedIps}`,
    'WORKERS_DOMAIN=example.com',
    'OPENFLARE_CONSOLE_HOST=console.example.com',
    'CONSOLE_HOST=console.example.com',
  ]
  if (apiHost) {
    lines.push(`OPENFLARE_API_HOST=${apiHost}`, `PLANE_API_HOST=${apiHost}`)
  }
  lines.push(
    'VRT_TLS_EMAIL=admin@example.com',
    'PLANE_RESERVED_WORKER_LABELS=console,api,www',
    'COMPOSE_PROFILES=tls',
    'CF_ZONE_API_TOKEN_FILE=/run/secrets/cloudflare_zone_api_token',
    'CF_DNS_API_TOKEN_FILE=/run/secrets/cloudflare_dns_api_token',
    'PLANE_ADMIN_TOKEN=plane-admin-token-0123456789abcdef',
    'PLANE_SIGNING_SECRET=plane-signing-secret-0123456789ab',
    'PLANE_SECRETS_KEY=plane-secrets-key-0123456789abcdef',
    'CONSOLE_AUTH_PASSWORD=console-password-0123456789abcdef',
    `POSTGRES_PASSWORD=${DB_PASSWORD}`,
    'REDIS_PASSWORD=redis-password-0123456789abcdef',
    'OPENFLARE_UPDATER_TOKEN=updater-token-0123456789abcdef00',
    'VRT_CACHE_PURGE_TOKEN=cache-purge-token-0123456789abcdef',
    'VRT_R2_ACCESS_KEY=r2-access-key-fixture',
    'VRT_R2_SECRET_KEY=r2-secret-key-fixture',
    'VRT_R2_BINDING_ACCESS_KEY=r2-binding-access-fixture',
    'VRT_R2_BINDING_SECRET_KEY=r2-binding-secret-fixture',
    ''
  )
  writeFileSync(envFile, lines.join('\n'), { mode: 0o600 })
  chmodSync(envFile, 0o600)
  return { dir, repo, configRoot, envFile, staticConfig, dynamicDir }
}

function composeSpawn(calls, { failOnCall = null, stderr = '' } = {}) {
  return (cmd, args, options) => {
    calls.push({ cmd, args, options })
    const call = calls.length
    if (call === failOnCall) {
      return { status: 2, stdout: '', stderr }
    }
    return {
      status: 0,
      stdout: `name: openflare-all-in-one\nservices:\n  plane:\n    image: ghcr.io/becoolme/openflare-plane:${TARGET}\n`,
      stderr: '',
    }
  }
}

function runFixture(fixture, extra = {}) {
  const calls = []
  const result = runReconcile({
    envFile: fixture.envFile,
    configRoot: fixture.configRoot,
    targetVersion: TARGET,
    repo: fixture.repo,
    validateScriptRepo: false,
    spawnImpl: composeSpawn(calls, extra),
    ...extra.runOptions,
  })
  return { result, calls }
}

function fileMode(path) {
  return (statSync(path).mode & 0o777).toString(8)
}

test('CLI invocation matches the updater hook contract inside the target checkout', () => {
  const fixture = makeFixture()
  copyFileSync(
    join(repoRoot, 'scripts', 'all-in-one-reconcile.mjs'),
    join(fixture.repo, 'scripts', 'all-in-one-reconcile.mjs')
  )
  const bin = join(fixture.dir, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, 'docker'),
    '#!/bin/sh\nprintf \'%s\\n\' "services:" "  plane:" "    image: ghcr.io/becoolme/openflare-plane:v1.2.3"\n',
    { mode: 0o755 }
  )
  chmodSync(join(bin, 'docker'), 0o755)
  const beforeEnv = readFileSync(fixture.envFile, 'utf8')

  const result = spawnSync(
    process.execPath,
    [
      join(fixture.repo, 'scripts', 'all-in-one-reconcile.mjs'),
      '--env-file',
      fixture.envFile,
      '--config-root',
      fixture.configRoot,
      '--target-version',
      TARGET,
    ],
    {
      cwd: fixture.repo,
      encoding: 'utf8',
      env: {
        PATH: bin,
        HOME: fixture.dir,
        OPENFLARE_REPO_DIR: fixture.repo,
        OPENFLARE_TARGET_VERSION: TARGET,
      },
    }
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /docker compose config validated/)
  assert.equal(readFileSync(fixture.envFile, 'utf8'), beforeEnv)
  assert.match(readFileSync(fixture.staticConfig, 'utf8'), /provider: 'cloudflare'/)
})

test('dotenv parser and template exclusion/rendering primitives are strict', () => {
  const parsed = parseDotenv('A=one\nexport B=two\n# C=no\n', 'fixture')
  assert.equal(parsed.get('A'), 'one')
  assert.equal(parsed.get('B'), 'two')
  assert.throws(() => parseDotenv('A=1\nA=2\n'), /duplicate active A/)
  assert.equal(
    tenantHostExclusions({
      consoleHost: 'console.example.com',
      apiHost: 'api.example.com',
      workerBaseDomain: 'example.com',
      reservedWorkerLabels: ['www'],
    }),
    ' && !Host(`console.example.com`) && !Host(`api.example.com`) && !Host(`www.example.com`)'
  )
  assert.equal(renderTemplate("x: '{{A}}'\n", { A: "o'clock" }), "x: 'o''clock'\n")
  assert.throws(() => renderTemplate("x: '{{A}}'\n", {}), /missing template value/)
})

test('reconcile renders Traefik config, validates compose, and preserves the env byte-for-byte', () => {
  const fixture = makeFixture()
  const beforeEnv = readFileSync(fixture.envFile, 'utf8')
  const { result, calls } = runFixture(fixture)

  assert.equal(result.input.edgeMode, 'dns-only')
  assert.equal(calls.length, 1, 'first reconcile has only post-publish compose validation')
  assert.equal(calls[0].cmd, 'docker')
  assert.ok(calls[0].args.includes('compose'))
  assert.ok(calls[0].args.includes('--env-file'))
  assert.equal(calls[0].args[calls[0].args.indexOf('--env-file') + 1], fixture.envFile)
  assert.deepEqual(
    calls[0].args.flatMap((arg, index) => (arg === '--profile' ? [calls[0].args[index + 1]] : [])),
    ['tls']
  )
  assert.equal(calls[0].options.env.OPENFLARE_IMAGE_TAG, undefined)
  assert.equal(calls[0].options.env.OPENFLARE_ENV_FILE, fixture.envFile)

  const staticRendered = readFileSync(fixture.staticConfig, 'utf8')
  const dynamicRendered = readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8')
  assert.match(staticRendered, /provider: 'cloudflare'/)
  assert.doesNotMatch(staticRendered, /forwardedHeaders/)
  assert.match(dynamicRendered, /Host\(`console\.example\.com`\)/)
  assert.match(dynamicRendered, /Host`\*\.example\.com`|Host\(`\*\.example\.com`\)/)
  assert.match(dynamicRendered, /PathPrefix\(`\/api\/internal\/`\)/)
  const dynamicRules = dynamicRendered.split('\n').filter((line) => /^\s*rule:/.test(line))
  assert.equal(
    dynamicRules.some((line) => line.includes('/api/integrations/github/webhook')),
    false,
    'baseline reconcile must not emit webhook ingress'
  )
  assert.equal(
    dynamicRules.some((line) => line.includes('/api/v1')),
    false,
    'no rendered router may expose the plane management API'
  )
  assert.equal(
    existsSync(join(fixture.dynamicDir, 'github-webhook.yml')),
    false,
    'baseline reconcile must not create webhook ingress while gitdeploy end-to-end is unavailable'
  )
  assert.equal(readFileSync(fixture.envFile, 'utf8'), beforeEnv, 'env byte content is untouched')
  assert.equal(fileMode(fixture.envFile), '600')
  assert.equal(fileMode(fixture.staticConfig), '644')
  assert.equal(fileMode(join(fixture.dynamicDir, 'edge-routes.yml')), '644')
})

test('proxied trusted CIDR state is rendered from the external env file', () => {
  const fixture = makeFixture({
    edgeMode: 'proxied',
    trustedIps: '104.16.0.0/13,2400:cb00::/32',
  })
  runFixture(fixture)
  const staticRendered = readFileSync(fixture.staticConfig, 'utf8')
  assert.match(staticRendered, /forwardedHeaders:/)
  assert.match(staticRendered, /- '104\.16\.0\.0\/13'/)
  assert.match(staticRendered, /- '2400:cb00::\/32'/)
})

test('target-version mismatch fails before any generated file is written', () => {
  const fixture = makeFixture()
  const beforeEnv = readFileSync(fixture.envFile, 'utf8')
  assert.throws(
    () =>
      runReconcile({
        envFile: fixture.envFile,
        configRoot: fixture.configRoot,
        targetVersion: 'v9.9.9',
        repo: fixture.repo,
        validateScriptRepo: false,
        spawnImpl: composeSpawn([]),
      }),
    /does not match updater target/
  )
  assert.equal(existsSync(fixture.staticConfig), false)
  assert.equal(existsSync(join(fixture.dynamicDir, 'edge-routes.yml')), false)
  assert.equal(readFileSync(fixture.envFile, 'utf8'), beforeEnv)
})

test('renderer/input failure leaves no partial generated files', () => {
  const fixture = makeFixture()
  const env = readFileSync(fixture.envFile, 'utf8').replace(
    'OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only',
    'OPENFLARE_CLOUDFLARE_EDGE_MODE=proxied'
  )
  writeFileSync(fixture.envFile, env, { mode: 0o600 })
  chmodSync(fixture.envFile, 0o600)
  assert.throws(() => runFixture(fixture), /TRAEFIK_TRUSTED_IPS is required/)
  assert.equal(existsSync(fixture.staticConfig), false)
  assert.equal(existsSync(join(fixture.dynamicDir, 'edge-routes.yml')), false)
})

test('post-publish compose failure rolls both generated files back byte-for-byte', () => {
  const fixture = makeFixture()
  mkdirSync(dirname(fixture.staticConfig), { recursive: true })
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(fixture.staticConfig, 'old static\n')
  writeFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'old dynamic\n')

  const calls = []
  assert.throws(
    () =>
      runReconcile({
        envFile: fixture.envFile,
        configRoot: fixture.configRoot,
        targetVersion: TARGET,
        repo: fixture.repo,
        validateScriptRepo: false,
        spawnImpl: composeSpawn(calls, {
          failOnCall: 2,
          stderr: `compose failed while reading POSTGRES_PASSWORD=${DB_PASSWORD}`,
        }),
      }),
    (error) => {
      assert.equal(error.code, 'E_RECONCILE_COMPOSE')
      assert.equal(error.message.includes(DB_PASSWORD), false, 'secret leaked into compose error')
      assert.match(error.message, /\[redacted\]/)
      return true
    }
  )
  assert.equal(calls.length, 2, 'pre-existing config gets preflight and post-publish validation')
  assert.equal(readFileSync(fixture.staticConfig, 'utf8'), 'old static\n')
  assert.equal(readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8'), 'old dynamic\n')
})

test('pre-publish compose failure does not mutate existing generated files', () => {
  const fixture = makeFixture()
  mkdirSync(dirname(fixture.staticConfig), { recursive: true })
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(fixture.staticConfig, 'old static\n')
  writeFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'old dynamic\n')

  assert.throws(
    () =>
      runReconcile({
        envFile: fixture.envFile,
        configRoot: fixture.configRoot,
        targetVersion: TARGET,
        repo: fixture.repo,
        validateScriptRepo: false,
        spawnImpl: composeSpawn([], { failOnCall: 1, stderr: 'preflight failed' }),
      }),
    /docker compose config failed/
  )
  assert.equal(readFileSync(fixture.staticConfig, 'utf8'), 'old static\n')
  assert.equal(readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8'), 'old dynamic\n')
})

test('missing secrets fail before rendering or publication and never create replacement secrets', () => {
  const fixture = makeFixture()
  const env = readFileSync(fixture.envFile, 'utf8').replace(
    /^PLANE_ADMIN_TOKEN=.*$/m,
    'PLANE_ADMIN_TOKEN='
  )
  writeFileSync(fixture.envFile, env, { mode: 0o600 })
  chmodSync(fixture.envFile, 0o600)
  assert.throws(() => runFixture(fixture), /never creates or rotates secrets/)
  assert.equal(existsSync(fixture.staticConfig), false)
  assert.match(readFileSync(fixture.envFile, 'utf8'), /^PLANE_ADMIN_TOKEN=$/m)
})

// --- Machine-checked updater manifest versus reconcile contract coverage ---
//
// The updater evaluates apps/updater/release-requirements.json before touching
// the checkout; the reconcile hook then re-validates the real contract after
// checkout. These tests never hand-copy the contract: they probe the reconcile
// implementation itself and compare it against the checked-in manifest, so a
// future change on either side fails here instead of drifting open.

function contractManifest() {
  return parseReleaseRequirements(
    readFileSync(join(repoRoot, 'apps', 'updater', 'release-requirements.json'), 'utf8')
  )
}

function contractFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-contract-test-'))
  const configRoot = join(dir, 'config-root')
  const envFile = join(dir, 'state', '.env')
  const staticConfig = join(configRoot, 'config', 'traefik.yml')
  const dynamicDir = join(configRoot, 'config', 'traefik-dynamic')
  mkdirSync(dynamicDir, { recursive: true })
  mkdirSync(join(configRoot, 'secrets'), { recursive: true })
  mkdirSync(dirname(envFile), { recursive: true })
  writeFileSync(staticConfig, 'entryPoints: {}\n')
  for (const name of ['cloudflare_zone_api_token', 'cloudflare_dns_api_token']) {
    writeFileSync(join(configRoot, 'secrets', name), `${name}-fixture`, { mode: 0o600 })
    chmodSync(join(configRoot, 'secrets', name), 0o600)
  }
  const pairs = [
    ['OPENFLARE_IMAGE_TAG', TARGET],
    ['OPENFLARE_CONFIG_ROOT', configRoot],
    ['OPENFLARE_ENV_FILE', envFile],
    ['OPENFLARE_TRAEFIK_STATIC_CONFIG', staticConfig],
    ['OPENFLARE_TRAEFIK_DYNAMIC_DIR', dynamicDir],
    ['OPENFLARE_BASE_DOMAIN', 'example.com'],
    ['OPENFLARE_WORKER_BASE_DOMAIN', 'example.com'],
    ['WORKERS_DOMAIN', 'example.com'],
    ['OPENFLARE_CONSOLE_HOST', 'console.example.com'],
    ['CONSOLE_HOST', 'console.example.com'],
    ['OPENFLARE_ACME_EMAIL', 'admin@example.com'],
    ['VRT_TLS_EMAIL', 'admin@example.com'],
    ['OPENFLARE_ACME_CA_SERVER', 'https://acme-v02.api.letsencrypt.org/directory'],
    ['TRAEFIK_LOG_LEVEL', 'WARN'],
    ['PLANE_RESERVED_WORKER_LABELS', 'console,api,www'],
    ['COMPOSE_PROFILES', 'tls,update'],
    ['OPENFLARE_CLOUDFLARE_EDGE_MODE', 'dns-only'],
    ['OPENFLARE_TRAEFIK_TRUSTED_IPS', ''],
    ['PLANE_ADMIN_TOKEN', 'plane-admin-token-fixture'],
    ['PLANE_SIGNING_SECRET', 'plane-signing-secret-fixture'],
    ['PLANE_SECRETS_KEY', 'plane-secrets-key-fixture'],
    ['CONSOLE_AUTH_PASSWORD', 'console-password-fixture'],
    ['POSTGRES_PASSWORD', 'postgres-password-fixture'],
    ['REDIS_PASSWORD', 'redis-password-fixture'],
    ['OPENFLARE_UPDATER_TOKEN', 'updater-token-fixture'],
  ]
  const envText = `${pairs.map(([key, value]) => `${key}=${value}`).join('\n')}\n`
  writeFileSync(envFile, envText, { mode: 0o600 })
  chmodSync(envFile, 0o600)
  return { dir, configRoot, envFile, staticConfig, dynamicDir, pairs, envText }
}

function fixtureValues(fixture, { without = [], overrides = {} } = {}) {
  const values = new Map()
  for (const [key, value] of fixture.pairs) {
    if (!without.includes(key)) values.set(key, overrides[key] ?? value)
  }
  return values
}

function fixtureEnvText(fixture, { without = [], overrides = {} } = {}) {
  return `${fixture.pairs
    .filter(([key]) => !without.includes(key))
    .map(([key, value]) => `${key}=${overrides[key] ?? value}`)
    .join('\n')}\n`
}

function extractWith(fixture, options) {
  return extractReconcileConfig({
    values: fixtureValues(fixture, options),
    envFile: fixture.envFile,
    configRoot: fixture.configRoot,
    targetVersion: null,
  })
}

function evaluateManifest(fixture, options) {
  return evaluateReleaseRequirements(contractManifest(), {
    envText: fixtureEnvText(fixture, options),
    envFile: fixture.envFile,
    configRoot: fixture.configRoot,
    activeProfiles: ['tls', 'update'],
  })
}

function probeMissingEnvKeys() {
  try {
    extractReconcileConfig({
      values: new Map(),
      envFile: '/probe/.env',
      configRoot: '/probe',
      targetVersion: null,
    })
    assert.fail('extractReconcileConfig must fail closed with empty values')
  } catch (error) {
    const match = error.message.match(/^missing required non-empty env value\(s\): (.+)$/)
    assert.ok(match, `unexpected probe failure shape: ${error.message}`)
    return match[1].split(', ')
  }
}

function probeMissingSecrets(profiles) {
  try {
    validateRequiredSecrets(new Map(), profiles)
    return []
  } catch (error) {
    const match = error.message.match(/^missing required secret env value\(s\): ([^;]+)/)
    assert.ok(match, `unexpected secret probe failure shape: ${error.message}`)
    return match[1].split(', ')
  }
}

const sorted = (items) => [...items].sort()

test('manifest covers exactly the env keys reconcile requires unconditionally', () => {
  const probed = probeMissingEnvKeys()
  // Sanity pin: the probe must extract the real contract, not an empty artifact.
  assert.ok(probed.length >= 10, 'probe extracted the reconcile contract')
  for (const key of [
    'OPENFLARE_TRAEFIK_STATIC_CONFIG',
    'OPENFLARE_TRAEFIK_DYNAMIC_DIR',
    'OPENFLARE_CLOUDFLARE_EDGE_MODE',
    'OPENFLARE_WORKER_BASE_DOMAIN',
    'OPENFLARE_CONSOLE_HOST',
    'OPENFLARE_ACME_EMAIL',
  ]) {
    assert.ok(probed.includes(key), `reconcile requires ${key}`)
  }

  // Reconcile hard-requires the tls profile, so every one of these keys is
  // de facto unconditional: the manifest must not hide them behind profiles
  // or conditions, or a broken COMPOSE_PROFILES would skip the preflight.
  const manifest = contractManifest()
  const covered = manifest.requiredEnv
    .filter((entry) => !entry.secret && entry.profiles.length === 0 && !entry.when)
    .map((entry) => entry.key)
  assert.deepEqual(sorted(covered), sorted(probed))
})

test('every reconcile-required env key fails manifest evaluation when absent', async () => {
  const fixture = contractFixture()
  const manifest = contractManifest()
  assert.deepEqual(await evaluateManifest(fixture), [], 'fixture satisfies the baseline manifest')
  extractWith(fixture)

  // Non-secret inputs are enforced by extractReconcileConfig; secrets are
  // enforced separately by validateRequiredSecrets. Probe each key against
  // the part of the reconcile contract that actually owns it.
  const cases = [
    ...probeMissingEnvKeys().map((key) => ({
      key,
      reconcileFails: (group) => {
        assert.throws(
          () => extractWith(fixture, { without: group }),
          (error) => {
            assert.match(error.message, new RegExp(key))
            return true
          },
          `reconcile agrees that ${key} is required`
        )
      },
    })),
    ...probeMissingSecrets(['update']).map((key) => ({
      key,
      reconcileFails: () => {
        assert.throws(
          () => validateRequiredSecrets(fixtureValues(fixture, { without: [key] }), ['update']),
          (error) => {
            assert.match(error.message, new RegExp(key))
            return true
          },
          `reconcile agrees that ${key} is required`
        )
      },
    })),
  ]
  for (const { key, reconcileFails } of cases) {
    const entry = manifest.requiredEnv.find((candidate) => candidate.key === key)
    assert.ok(entry, `manifest has an entry for ${key}`)
    // Removing the primary key alone must not be enough when a legacy alias
    // still satisfies the contract — remove the whole group, exactly what an
    // operator breaking the installation would do.
    const group = [key, ...entry.aliases]
    const problems = await evaluateManifest(fixture, { without: group })
    assert.ok(
      problems.some((problem) => problem.key === key || problem.message.includes(key)),
      `manifest evaluation fails closed for missing ${key}: ${problems.map((p) => p.message).join(' | ')}`
    )
    reconcileFails(group)
  }
})

test('legacy aliases satisfy both sides of the contract consistently', async () => {
  const fixture = contractFixture()
  const manifest = contractManifest()
  const aliased = manifest.requiredEnv.filter((entry) => entry.aliases.length > 0)
  assert.deepEqual(sorted(aliased.map((entry) => entry.key)), [
    'OPENFLARE_ACME_EMAIL',
    'OPENFLARE_CONSOLE_HOST',
    'OPENFLARE_WORKER_BASE_DOMAIN',
  ])
  for (const entry of aliased) {
    // Primary absent, legacy alias present: neither side may complain.
    assert.deepEqual(
      await evaluateManifest(fixture, { without: [entry.key] }),
      [],
      `manifest accepts ${entry.aliases.join(',')} in place of ${entry.key}`
    )
    extractWith(fixture, { without: [entry.key] })

    // Neither key anywhere: both sides fail closed on the primary key name.
    const problems = await evaluateManifest(fixture, { without: [entry.key, ...entry.aliases] })
    assert.ok(problems.some((problem) => problem.key === entry.key))
    assert.throws(() => extractWith(fixture, { without: [entry.key, ...entry.aliases] }), {
      message: new RegExp(entry.key),
    })
  }
})

test('conditional trusted-IP requirement matches the reconcile edge-mode contract', async () => {
  const fixture = contractFixture()
  const manifest = contractManifest()

  // Probe reconcile empirically: which edge modes require trusted proxy CIDRs?
  const requiredFor = []
  for (const mode of ['dns-only', 'proxied', 'mixed']) {
    let complains = false
    try {
      extractWith(fixture, {
        without: ['OPENFLARE_TRAEFIK_TRUSTED_IPS'],
        overrides: { OPENFLARE_CLOUDFLARE_EDGE_MODE: mode },
      })
    } catch (error) {
      complains = /TRAEFIK_TRUSTED_IPS/.test(error.message)
    }
    if (complains) requiredFor.push(mode)
  }
  assert.deepEqual(sorted(requiredFor), ['mixed', 'proxied'])

  const conditionals = manifest.requiredEnv.filter((entry) => entry.when)
  assert.equal(conditionals.length, 1, 'exactly one conditional requirement exists')
  assert.equal(conditionals[0].key, 'OPENFLARE_TRAEFIK_TRUSTED_IPS')
  assert.equal(conditionals[0].when.key, 'OPENFLARE_CLOUDFLARE_EDGE_MODE')
  assert.deepEqual(sorted(conditionals[0].when.in), sorted(requiredFor))

  for (const mode of ['proxied', 'mixed']) {
    const problems = await evaluateManifest(fixture, {
      without: ['OPENFLARE_TRAEFIK_TRUSTED_IPS'],
      overrides: { OPENFLARE_CLOUDFLARE_EDGE_MODE: mode },
    })
    assert.ok(
      problems.some((problem) => problem.key === 'OPENFLARE_TRAEFIK_TRUSTED_IPS'),
      `manifest fails closed for ${mode} without trusted CIDRs`
    )
  }
  assert.deepEqual(
    await evaluateManifest(fixture, {
      without: ['OPENFLARE_TRAEFIK_TRUSTED_IPS'],
      overrides: { OPENFLARE_CLOUDFLARE_EDGE_MODE: 'dns-only' },
    }),
    [],
    'dns-only legitimately omits trusted CIDRs'
  )
})

test('manifest covers exactly the secrets and secret files reconcile requires', async () => {
  const fixture = contractFixture()
  const manifest = contractManifest()

  const unconditionalSecrets = probeMissingSecrets([])
  assert.ok(unconditionalSecrets.length >= 5, 'probe extracted the secret contract')
  const manifestSecrets = manifest.requiredEnv
    .filter((entry) => entry.secret && entry.profiles.length === 0)
    .map((entry) => entry.key)
  assert.deepEqual(sorted(manifestSecrets), sorted(unconditionalSecrets))

  const withUpdate = probeMissingSecrets(['update'])
  assert.deepEqual(sorted(withUpdate.filter((key) => !unconditionalSecrets.includes(key))), [
    'OPENFLARE_UPDATER_TOKEN',
  ])
  const updaterEntry = manifest.requiredEnv.find((entry) => entry.key === 'OPENFLARE_UPDATER_TOKEN')
  assert.equal(updaterEntry.secret, true)
  assert.deepEqual(updaterEntry.profiles, ['update'])

  // Probe the required secret files iteratively: reconcile must name exactly
  // the two Cloudflare token files and then pass.
  const layoutInput = {
    configRoot: fixture.configRoot,
    staticConfig: fixture.staticConfig,
    dynamicDir: fixture.dynamicDir,
  }
  const zoneToken = join(fixture.configRoot, 'secrets', 'cloudflare_zone_api_token')
  const dnsToken = join(fixture.configRoot, 'secrets', 'cloudflare_dns_api_token')
  rmSync(zoneToken, { force: true })
  rmSync(dnsToken, { force: true })
  assert.throws(() => ensureRequiredLayout(layoutInput), /cloudflare_zone_api_token/)
  writeFileSync(zoneToken, 'zone-token', { mode: 0o600 })
  chmodSync(zoneToken, 0o600)
  assert.throws(() => ensureRequiredLayout(layoutInput), /cloudflare_dns_api_token/)
  writeFileSync(dnsToken, 'dns-token', { mode: 0o600 })
  chmodSync(dnsToken, 0o600)
  ensureRequiredLayout(layoutInput)

  for (const path of ['secrets/cloudflare_zone_api_token', 'secrets/cloudflare_dns_api_token']) {
    const entry = manifest.requiredFiles.find((candidate) => candidate.path === path)
    assert.ok(entry, `manifest requires ${path}`)
    assert.equal(entry.secret, true)
    assert.deepEqual(entry.profiles, [], `${path} must not be profile-gated`)
  }

  assert.deepEqual(await evaluateManifest(fixture), [], 'restored layout passes cleanly')
  rmSync(zoneToken)
  const problems = await evaluateManifest(fixture)
  assert.ok(
    problems.some((problem) => problem.path?.endsWith('cloudflare_zone_api_token')),
    'manifest evaluation fails closed for a missing secret file'
  )
})
