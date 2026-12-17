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
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureDockerSocketGid,
  ensurePostgresPasswordSecret,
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

function makeFixture({
  edgeMode = 'dns-only',
  trustedIps = '',
  apiHost = 'api.example.com',
  gitDeploy = false,
  webhookHost = 'hooks.example.com',
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-reconcile-test-'))
  const repo = join(dir, 'release')
  const configRoot = join(dir, 'config-root')
  const envFile = join(dir, 'state', '.env')
  mkdirSync(join(repo, 'deploy', 'docker', 'all-in-one', 'traefik'), { recursive: true })
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  mkdirSync(dirname(envFile), { recursive: true })
  for (const file of [
    'traefik.template.yml',
    'edge-routes.template.yml',
    'github-webhook.template.yml',
  ]) {
    copyFileSync(
      join(templateDir, file),
      join(repo, 'deploy', 'docker', 'all-in-one', 'traefik', file)
    )
  }
  writeFileSync(join(repo, 'docker-compose.all-in-one.yml'), 'services: {}\n')

  const staticConfig = join(configRoot, 'config', 'traefik.yml')
  const dynamicDir = join(configRoot, 'config', 'traefik-dynamic')
  mkdirSync(join(configRoot, 'secrets'), { recursive: true })
  chmodSync(configRoot, 0o700)
  chmodSync(join(configRoot, 'secrets'), 0o700)
  for (const name of ['cloudflare_zone_api_token', 'cloudflare_dns_api_token', 'database_url']) {
    writeFileSync(join(configRoot, 'secrets', name), `${name}-fixture`, { mode: 0o600 })
    chmodSync(join(configRoot, 'secrets', name), 0o600)
  }
  writeFileSync(join(configRoot, 'secrets', 'postgres_password'), DB_PASSWORD, { mode: 0o600 })
  chmodSync(join(configRoot, 'secrets', 'postgres_password'), 0o600)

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
    `OPENFLARE_ENABLE_GIT_DEPLOY=${gitDeploy ? 1 : 0}`,
    `OPENFLARE_CLOUDFLARE_EDGE_MODE=${edgeMode}`,
    `OPENFLARE_TRAEFIK_TRUSTED_IPS=${trustedIps}`,
    'WORKERS_DOMAIN=example.com',
    'OPENFLARE_CONSOLE_HOST=console.example.com',
    'CONSOLE_HOST=console.example.com',
  ]
  if (apiHost) {
    lines.push(`OPENFLARE_API_HOST=${apiHost}`, `PLANE_API_HOST=${apiHost}`)
  }
  if (gitDeploy) {
    lines.push(
      `OPENFLARE_GITHUB_WEBHOOK_HOST=${webhookHost}`,
      'OPENFLARE_GITHUB_APP_ID=123456',
      `OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE=${join(configRoot, 'secrets', 'github_app_private_key')}`,
      `OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE=${join(configRoot, 'secrets', 'github_webhook_secret')}`,
      'GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github_app_private_key',
      'GITHUB_WEBHOOK_SECRET_FILE=/run/secrets/github_webhook_secret'
    )
  }
  lines.push(
    'OF_TLS_EMAIL=admin@example.com',
    'PLANE_RESERVED_WORKER_LABELS=console,api,www',
    `COMPOSE_PROFILES=tls${gitDeploy ? ',gitdeploy' : ''}`,
    'CF_ZONE_API_TOKEN_FILE=/run/secrets/cloudflare_zone_api_token',
    'CF_DNS_API_TOKEN_FILE=/run/secrets/cloudflare_dns_api_token',
    'PLANE_ADMIN_TOKEN=plane-admin-token-0123456789abcdef',
    'PLANE_SIGNING_SECRET=plane-signing-secret-0123456789ab',
    'PLANE_SECRETS_KEY=plane-secrets-key-0123456789abcdef',
    'CONSOLE_AUTH_PASSWORD=console-password-0123456789abcdef',
    `POSTGRES_PASSWORD=${DB_PASSWORD}`,
    'REDIS_PASSWORD=redis-password-0123456789abcdef',
    'OPENFLARE_UPDATER_TOKEN=updater-token-0123456789abcdef00',
    'OF_CACHE_PURGE_TOKEN=cache-purge-token-0123456789abcdef',
    'OF_TRAFFIC_ANALYTICS_TOKEN=traffic-analytics-token-0123456789abcdef',
    'OF_R2_ACCESS_KEY=r2-access-key-fixture',
    'OF_R2_SECRET_KEY=r2-secret-key-fixture',
    'OF_R2_BINDING_ACCESS_KEY=r2-binding-access-fixture',
    'OF_R2_BINDING_SECRET_KEY=r2-binding-secret-fixture',
    // Recorded like the installer does, so ordinary tests never consult the
    // host Docker socket. Detection has dedicated tests below.
    'OF_DOCKER_SOCKET_GID=999',
    ''
  )
  writeFileSync(envFile, lines.join('\n'), { mode: 0o600 })
  chmodSync(envFile, 0o600)
  return { dir, repo, configRoot, envFile, staticConfig, dynamicDir }
}

function rewriteFixtureEnv(fixture, replacements) {
  let env = readFileSync(fixture.envFile, 'utf8')
  for (const [from, to] of replacements) {
    if (!env.includes(from)) throw new Error(`fixture env does not contain ${from}`)
    env = env.replace(from, to)
  }
  writeFileSync(fixture.envFile, env, { mode: 0o600 })
  chmodSync(fixture.envFile, 0o600)
}

function composeSpawn(calls, { failOnCall = null, stderr = '', stdout = null } = {}) {
  return (cmd, args, options) => {
    calls.push({ cmd, args, options })
    const call = calls.length
    if (call === failOnCall) {
      return { status: 2, stdout: '', stderr }
    }
    return {
      status: 0,
      stdout:
        stdout ??
        `name: openflare-all-in-one\nservices:\n  plane:\n    image: ghcr.io/becoolme/openflare-plane:${TARGET}\n`,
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

function isTraefikRecreateCall(call) {
  return (
    call?.cmd === 'docker' &&
    call.args.includes('up') &&
    call.args.includes('--force-recreate') &&
    call.args.includes('--no-deps') &&
    call.args.at(-1) === 'traefik'
  )
}

function assertTraefikRecreateCall(call, fixture) {
  assert.equal(isTraefikRecreateCall(call), true, 'expected a targeted traefik force-recreate')
  assert.deepEqual(call.args.slice(-5), ['up', '-d', '--force-recreate', '--no-deps', 'traefik'])
  assert.equal(call.options.env.OPENFLARE_ENV_FILE, fixture.envFile)
  assert.equal(call.options.env.OPENFLARE_CONFIG_ROOT, fixture.configRoot)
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
  assert.equal(result.traefikRecreated, true, 'the first static render is a static content change')
  assert.equal(calls.length, 2, 'first reconcile validates compose and recreates the edge')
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
  assertTraefikRecreateCall(calls[1], fixture)

  const staticRendered = readFileSync(fixture.staticConfig, 'utf8')
  const dynamicRendered = readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8')
  assert.match(staticRendered, /provider: 'cloudflare'/)
  assert.match(
    staticRendered,
    /forwardedHeaders:[\s\S]*?trustedIPs: \[\n\s*\]/,
    'DNS-only reconcile must explicitly trust no forwarding proxy'
  )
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
    'baseline reconcile must not create webhook ingress while gitdeploy is disabled'
  )
  assert.equal(readFileSync(fixture.envFile, 'utf8'), beforeEnv, 'env byte content is untouched')
  assert.equal(fileMode(fixture.envFile), '600')
  assert.equal(fileMode(fixture.staticConfig), '644')
  assert.equal(fileMode(join(fixture.dynamicDir, 'edge-routes.yml')), '644')
})

test('escaped shell parameter expansion in compose output is accepted', () => {
  const fixture = makeFixture()
  const stdout = `name: openflare-all-in-one\nservices:\n  plane:\n    image: ghcr.io/becoolme/openflare-plane:${TARGET}\n  of-container-agent:\n    command:\n      - --platform-allowed-digest "$\${OF_CONTAINER_INTERCEPTOR_IMAGE##*@}"\n`
  const { result } = runFixture(fixture, { stdout })
  assert.equal(result.input.imageTag, TARGET)
})

test('proxied trusted CIDR state is rendered from the external env file', () => {
  const fixture = makeFixture({
    edgeMode: 'proxied',
    trustedIps: '104.16.0.0/13,2400:cb00::/32',
  })
  runFixture(fixture)
  const staticRendered = readFileSync(fixture.staticConfig, 'utf8')
  assert.match(staticRendered, /forwardedHeaders:/)
  assert.match(staticRendered, /'104\.16\.0\.0\/13',/)
  assert.match(staticRendered, /'2400:cb00::\/32',/)
})

test('unchanged and dynamic-only republishes do not recreate traefik', () => {
  const fixture = makeFixture()
  const first = runFixture(fixture)
  assert.equal(first.result.traefikRecreated, true)

  const unchanged = runFixture(fixture)
  assert.equal(unchanged.result.traefikRecreated, false)
  assert.equal(
    unchanged.calls.length,
    2,
    'an existing unchanged render needs only pre/post compose validation'
  )
  assert.equal(unchanged.calls.some(isTraefikRecreateCall), false)

  const staticBeforeDynamicOnly = readFileSync(fixture.staticConfig, 'utf8')
  rewriteFixtureEnv(fixture, [
    ['OPENFLARE_API_HOST=api.example.com\n', ''],
    ['PLANE_API_HOST=api.example.com\n', ''],
  ])
  const dynamicOnly = runFixture(fixture)
  assert.equal(dynamicOnly.result.traefikRecreated, false)
  assert.equal(dynamicOnly.calls.length, 2)
  assert.equal(dynamicOnly.calls.some(isTraefikRecreateCall), false)
  assert.equal(
    readFileSync(fixture.staticConfig, 'utf8'),
    staticBeforeDynamicOnly,
    'the dynamic-only input change leaves the static render byte-identical'
  )
  assert.doesNotMatch(
    readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8'),
    /plane-api:/,
    'the dynamic route did change, proving the negative recreate decision is meaningful'
  )
})

test('static content hash change force-recreates exactly the traefik service', () => {
  const fixture = makeFixture()
  runFixture(fixture)
  rewriteFixtureEnv(fixture, [['TRAEFIK_LOG_LEVEL=WARN', 'TRAEFIK_LOG_LEVEL=INFO']])

  const { result, calls } = runFixture(fixture)
  assert.equal(result.traefikRecreated, true)
  assert.equal(
    calls.length,
    3,
    'existing renders are validated before/after publication, then the edge is recreated'
  )
  assert.equal(calls[0].args.includes('config'), true)
  assert.equal(calls[1].args.includes('config'), true)
  assertTraefikRecreateCall(calls[2], fixture)
  assert.notEqual(
    result.publication.previousStaticSha256,
    result.publication.renderedStaticSha256,
    'the recreate decision is a real hash comparison'
  )
  assert.match(readFileSync(fixture.staticConfig, 'utf8'), /level: 'INFO'/)
})

test('traefik recreate failure is coded, redacted, and explicit about edge state', () => {
  const fixture = makeFixture()
  const calls = []
  const configSpawn = composeSpawn(calls)
  const spawnImpl = (cmd, args, options) => {
    if (args.includes('up')) {
      calls.push({ cmd, args, options })
      return {
        status: 125,
        stdout: '',
        stderr: `daemon failure while POSTGRES_PASSWORD=${DB_PASSWORD}`,
      }
    }
    return configSpawn(cmd, args, options)
  }

  assert.throws(
    () =>
      runReconcile({
        envFile: fixture.envFile,
        configRoot: fixture.configRoot,
        targetVersion: TARGET,
        repo: fixture.repo,
        validateScriptRepo: false,
        spawnImpl,
      }),
    (error) => {
      assert.equal(error.code, 'E_RECONCILE_TRAEFIK_RECREATE')
      assert.match(error.message, /running edge may still use the previous static config/)
      assert.equal(error.message.includes(DB_PASSWORD), false, 'secret leaked into recreate error')
      assert.match(error.message, /\[redacted\]/)
      return true
    }
  )
  assert.equal(calls.length, 2, 'compose validation succeeded before the recreate failure')
  assertTraefikRecreateCall(calls[1], fixture)
  assert.match(
    readFileSync(fixture.staticConfig, 'utf8'),
    /provider: 'cloudflare'/,
    'the post-publish state is not hidden or misreported after the recreate failure'
  )
})

test('compose failure output redacts R2 access-key values, not only classic secret names', () => {
  const fixture = makeFixture()
  const configSpawn = composeSpawn([])
  const spawnImpl = (cmd, args, options) => {
    if (args.includes('up')) {
      return {
        status: 125,
        stdout: '',
        stderr:
          'interpolated failure: access_key=r2-access-key-fixture binding=r2-binding-access-fixture',
      }
    }
    return configSpawn(cmd, args, options)
  }

  assert.throws(
    () =>
      runReconcile({
        envFile: fixture.envFile,
        configRoot: fixture.configRoot,
        targetVersion: TARGET,
        repo: fixture.repo,
        validateScriptRepo: false,
        spawnImpl,
      }),
    (error) => {
      assert.equal(
        error.message.includes('r2-access-key-fixture'),
        false,
        'OF_R2_ACCESS_KEY value leaked into the failure'
      )
      assert.equal(
        error.message.includes('r2-binding-access-fixture'),
        false,
        'OF_R2_BINDING_ACCESS_KEY value leaked into the failure'
      )
      assert.match(error.message, /\[redacted\]/)
      return true
    }
  )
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

test('reconcile materializes a missing postgres_password file without rotating it', () => {
  const fixture = makeFixture()
  const secretPath = join(fixture.configRoot, 'secrets', 'postgres_password')
  rmSync(secretPath)
  const { result } = runFixture(fixture)
  assert.ok(result, 'reconcile succeeded with POSTGRES_PASSWORD present')
  assert.equal(readFileSync(secretPath, 'utf8'), DB_PASSWORD)
  assert.equal(statSync(secretPath).mode & 0o777, 0o600)

  // An existing matching file is accepted and stays untouched.
  const input = { configRoot: fixture.configRoot }
  const values = new Map([['POSTGRES_PASSWORD', DB_PASSWORD]])
  assert.deepEqual(ensurePostgresPasswordSecret(input, values), {
    path: secretPath,
    created: false,
  })

  // A mismatched file fails closed rather than being overwritten.
  writeFileSync(secretPath, 'different-password', { mode: 0o600 })
  chmodSync(secretPath, 0o600)
  assert.throws(
    () => ensurePostgresPasswordSecret(input, values),
    /E_SECRET_ROTATION|automatic secret rotation/
  )
  assert.equal(readFileSync(secretPath, 'utf8'), 'different-password')

  // Group/other-readable files are rejected.
  writeFileSync(secretPath, DB_PASSWORD, { mode: 0o644 })
  chmodSync(secretPath, 0o644)
  assert.throws(() => ensurePostgresPasswordSecret(input, values), /group\/other/)
})

// --- Optional GitHub webhook ingress lifecycle ---
//
// The installer renders github-webhook.yml into the dynamic directory when
// gitdeploy ingress preparation is enabled and removes it when disabled.
// Upgrade-time reconcile must regenerate exactly that state inside the same
// atomic transaction as the mandatory outputs.

test('enabled gitdeploy renders the exact webhook route atomically with the other outputs', () => {
  const fixture = makeFixture({ gitDeploy: true })
  const beforeEnv = readFileSync(fixture.envFile, 'utf8')
  const { result, calls } = runFixture(fixture)

  assert.equal(result.input.gitDeployEnabled, true)
  assert.equal(result.input.githubWebhookHost, 'hooks.example.com')
  assert.equal(result.webhookConfig, join(fixture.dynamicDir, 'github-webhook.yml'))
  assert.equal(calls.length, 2, 'first reconcile validates compose and recreates the edge')
  assertTraefikRecreateCall(calls[1], fixture)
  assert.deepEqual(
    calls[0].args.flatMap((arg, index) => (arg === '--profile' ? [calls[0].args[index + 1]] : [])),
    ['tls', 'gitdeploy'],
    'compose validation runs with the installer-written profiles'
  )

  const webhook = readFileSync(join(fixture.dynamicDir, 'github-webhook.yml'), 'utf8')
  assert.match(
    webhook,
    /rule: 'Host\(`hooks\.example\.com`\) && Path\(`\/api\/integrations\/github\/webhook`\) && Method\(`POST`\)'/
  )
  for (const provider of ['gitlab', 'gitea']) {
    assert.ok(
      webhook.includes(
        `rule: 'Host(\`hooks.example.com\`) && PathRegexp(\`^/api/integrations/${provider}/webhook/gc[a-z0-9]{24}$\`) && Method(\`POST\`)'`
      ),
      `${provider} webhook route is exact-host, connection-path, POST-only`
    )
  }
  assert.match(webhook, /service: plane-github-webhook/)
  assert.match(webhook, /url: 'http:\/\/plane:8787'/)
  assert.equal(webhook.includes('/api/v1'), false, 'webhook render must not expose the plane API')
  assert.equal(webhook.includes('PathPrefix('), false, 'webhook render must not use a prefix')
  assert.equal(webhook.includes('{{'), false, 'webhook render has no unresolved placeholder')
  assert.equal(fileMode(join(fixture.dynamicDir, 'github-webhook.yml')), '644')

  // The tenant wildcard must not swallow the exact webhook host: the exact
  // exclusion is rendered after the console/api exclusions, mirroring the
  // installer exclusion ordering.
  const dynamicRendered = readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8')
  assert.match(dynamicRendered, /&& !Host\(`hooks\.example\.com`\)/)
  const tenantRule = dynamicRendered
    .split('\n')
    .find((line) => line.includes('Host(`*.example.com`)'))
  assert.ok(tenantRule, 'tenant wildcard rule is rendered')
  assert.ok(
    tenantRule.indexOf('!Host(`api.example.com`)') <
      tenantRule.indexOf('!Host(`hooks.example.com`)'),
    'webhook exclusion follows the api exclusion'
  )
  assert.ok(
    tenantRule.indexOf('!Host(`hooks.example.com`)') <
      tenantRule.indexOf('!Host(`www.example.com`)'),
    'webhook exclusion precedes reserved-label exclusions'
  )
  assert.equal(readFileSync(fixture.envFile, 'utf8'), beforeEnv, 'env byte content is untouched')
})

test('disabled gitdeploy removes a stale webhook route inside the transaction', () => {
  const fixture = makeFixture()
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(join(fixture.dynamicDir, 'github-webhook.yml'), 'stale webhook route\n')

  const { result } = runFixture(fixture)
  assert.equal(result.input.gitDeployEnabled, false)
  assert.equal(result.webhookConfig, null)
  assert.equal(
    existsSync(join(fixture.dynamicDir, 'github-webhook.yml')),
    false,
    'stale webhook route is removed when gitdeploy is disabled'
  )
  assert.match(readFileSync(fixture.staticConfig, 'utf8'), /provider: 'cloudflare'/)
})

test('disabled gitdeploy removes a stale symlinked webhook route without following it', () => {
  const fixture = makeFixture()
  mkdirSync(fixture.dynamicDir, { recursive: true })
  const target = join(fixture.dir, 'operator-owned-target.yml')
  writeFileSync(target, 'operator owned content\n')
  symlinkSync(target, join(fixture.dynamicDir, 'github-webhook.yml'))

  runFixture(fixture)
  assert.equal(
    existsSync(join(fixture.dynamicDir, 'github-webhook.yml')),
    false,
    'stale symlink is removed'
  )
  assert.equal(
    lstatSync(join(fixture.dynamicDir, 'github-webhook.yml'), { throwIfNoEntry: false }),
    undefined,
    'the symlink itself is gone'
  )
  assert.equal(
    readFileSync(target, 'utf8'),
    'operator owned content\n',
    'the symlink target is never touched'
  )
})

test('a stale non-file webhook route refuses the removal before any mutation', () => {
  const fixture = makeFixture()
  mkdirSync(join(fixture.dynamicDir, 'github-webhook.yml'), { recursive: true })

  assert.throws(() => runFixture(fixture), /refusing to remove non-file GitHub webhook route/)
  assert.equal(existsSync(fixture.staticConfig), false, 'static config was never written')
  assert.equal(
    existsSync(join(fixture.dynamicDir, 'edge-routes.yml')),
    false,
    'dynamic config was never written'
  )
  assert.ok(
    statSync(join(fixture.dynamicDir, 'github-webhook.yml')).isDirectory(),
    'the directory is left untouched'
  )
})

test('post-publish compose failure rolls the enabled webhook render back with the other outputs', () => {
  const fixture = makeFixture({ gitDeploy: true })
  mkdirSync(dirname(fixture.staticConfig), { recursive: true })
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(fixture.staticConfig, 'old static\n')
  writeFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'old dynamic\n')
  writeFileSync(join(fixture.dynamicDir, 'github-webhook.yml'), 'old webhook\n')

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
      return true
    }
  )
  assert.equal(calls.length, 2, 'pre-existing config gets preflight and post-publish validation')
  assert.equal(readFileSync(fixture.staticConfig, 'utf8'), 'old static\n')
  assert.equal(readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8'), 'old dynamic\n')
  assert.equal(
    readFileSync(join(fixture.dynamicDir, 'github-webhook.yml'), 'utf8'),
    'old webhook\n',
    'webhook route is rolled back byte-for-byte with the other generated files'
  )
})

test('post-publish compose failure restores a removed stale webhook route', () => {
  const fixture = makeFixture()
  mkdirSync(dirname(fixture.staticConfig), { recursive: true })
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(fixture.staticConfig, 'old static\n')
  writeFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'old dynamic\n')
  writeFileSync(join(fixture.dynamicDir, 'github-webhook.yml'), 'stale webhook\n')

  assert.throws(
    () =>
      runFixture(fixture, {
        failOnCall: 2,
        stderr: 'post-publish validation failed',
      }),
    /docker compose config failed/
  )
  assert.equal(
    readFileSync(join(fixture.dynamicDir, 'github-webhook.yml'), 'utf8'),
    'stale webhook\n',
    'the removed stale route is restored because the whole transaction rolls back'
  )
  assert.equal(readFileSync(fixture.staticConfig, 'utf8'), 'old static\n')
  assert.equal(readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8'), 'old dynamic\n')
})

test('post-publish compose failure restores a removed stale webhook symlink', () => {
  const fixture = makeFixture()
  mkdirSync(dirname(fixture.staticConfig), { recursive: true })
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(fixture.staticConfig, 'old static\n')
  writeFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'old dynamic\n')
  const target = join(fixture.dir, 'operator-owned-target.yml')
  writeFileSync(target, 'operator owned content\n')
  symlinkSync(target, join(fixture.dynamicDir, 'github-webhook.yml'))

  assert.throws(
    () =>
      runFixture(fixture, {
        failOnCall: 2,
        stderr: 'post-publish validation failed',
      }),
    /docker compose config failed/
  )
  const restored = lstatSync(join(fixture.dynamicDir, 'github-webhook.yml'))
  assert.equal(restored.isSymbolicLink(), true, 'the removed symlink is restored as a symlink')
  assert.equal(
    readlinkSync(join(fixture.dynamicDir, 'github-webhook.yml')),
    target,
    'the restored symlink points at the original target'
  )
})

test('disabling gitdeploy leaves no stale optional route or tenant exclusion behind', () => {
  const fixture = makeFixture({ gitDeploy: true })
  runFixture(fixture)
  assert.equal(existsSync(join(fixture.dynamicDir, 'github-webhook.yml')), true)
  assert.match(
    readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8'),
    /&& !Host\(`hooks\.example\.com`\)/
  )

  // The operator disables the feature exactly the way the installer would
  // write it: flag flips to 0, the gitdeploy profile and the webhook inputs
  // disappear from the env file.
  rewriteFixtureEnv(fixture, [
    ['OPENFLARE_ENABLE_GIT_DEPLOY=1', 'OPENFLARE_ENABLE_GIT_DEPLOY=0'],
    ['COMPOSE_PROFILES=tls,gitdeploy', 'COMPOSE_PROFILES=tls'],
  ])
  const env = readFileSync(fixture.envFile, 'utf8')
  writeFileSync(
    fixture.envFile,
    env
      .split('\n')
      .filter(
        (line) =>
          !line.startsWith('OPENFLARE_GITHUB_WEBHOOK_HOST=') &&
          !line.startsWith('OPENFLARE_GITHUB_APP_ID=') &&
          !line.startsWith('OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE=') &&
          !line.startsWith('OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE=') &&
          !line.startsWith('GITHUB_APP_PRIVATE_KEY_FILE=') &&
          !line.startsWith('GITHUB_WEBHOOK_SECRET_FILE=')
      )
      .join('\n'),
    { mode: 0o600 }
  )
  chmodSync(fixture.envFile, 0o600)

  const { result } = runFixture(fixture)
  assert.equal(result.webhookConfig, null)
  assert.equal(
    existsSync(join(fixture.dynamicDir, 'github-webhook.yml')),
    false,
    'the optional route does not outlive the feature flag'
  )
  const dynamicRendered = readFileSync(join(fixture.dynamicDir, 'edge-routes.yml'), 'utf8')
  assert.equal(
    dynamicRendered.includes('hooks.example.com'),
    false,
    'the tenant exclusion for the webhook host is gone'
  )
  const dynamicRules = dynamicRendered.split('\n').filter((line) => /^\s*rule:/.test(line))
  assert.equal(
    dynamicRules.some((line) => line.includes('/api/v1')),
    false
  )
})

test('enabled gitdeploy without a webhook host fails closed before any mutation', () => {
  const fixture = makeFixture({ gitDeploy: true })
  rewriteFixtureEnv(fixture, [['OPENFLARE_GITHUB_WEBHOOK_HOST=hooks.example.com', '']])
  assert.throws(() => runFixture(fixture), /OPENFLARE_GITHUB_WEBHOOK_HOST/)
  assert.equal(existsSync(fixture.staticConfig), false)
  assert.equal(existsSync(join(fixture.dynamicDir, 'edge-routes.yml')), false)
  assert.equal(existsSync(join(fixture.dynamicDir, 'github-webhook.yml')), false)
})

test('gitdeploy input validation rejects corrupt flags and conflicting webhook hosts', () => {
  for (const [replacement, pattern] of [
    ['OPENFLARE_ENABLE_GIT_DEPLOY=yes', /must be exactly 0 or 1/],
    ['OPENFLARE_ENABLE_GIT_DEPLOY=', /must be exactly 0 or 1/],
  ]) {
    const fixture = makeFixture()
    rewriteFixtureEnv(fixture, [['OPENFLARE_ENABLE_GIT_DEPLOY=0', replacement]])
    assert.throws(() => runFixture(fixture), pattern)
    assert.equal(existsSync(fixture.staticConfig), false)
  }

  for (const [host, pattern] of [
    ['console.example.com', /must differ from OPENFLARE_CONSOLE_HOST/],
    ['api.example.com', /must differ from OPENFLARE_API_HOST/],
    ['example.com', /must not be the base domain apex|must not be the worker base domain/],
    ['deep.hooks.example.com', /multi-level name below/],
    ['INVALID HOST', /not a normalized lowercase/],
  ]) {
    const fixture = makeFixture({ gitDeploy: true, webhookHost: host })
    assert.throws(() => runFixture(fixture), pattern, `expected ${pattern} for host ${host}`)
    assert.equal(existsSync(fixture.staticConfig), false)
    assert.equal(existsSync(join(fixture.dynamicDir, 'github-webhook.yml')), false)
  }
})

test('enabled gitdeploy fails closed when the target checkout lacks the webhook template', () => {
  const fixture = makeFixture({ gitDeploy: true })
  rmSync(
    join(fixture.repo, 'deploy', 'docker', 'all-in-one', 'traefik', 'github-webhook.template.yml')
  )
  assert.throws(() => runFixture(fixture), /GitHub webhook route template/)
  assert.equal(existsSync(fixture.staticConfig), false)
  assert.equal(existsSync(join(fixture.dynamicDir, 'github-webhook.yml')), false)
})

test('an absent enable key means disabled and still removes the stale route', () => {
  const fixture = makeFixture()
  const env = readFileSync(fixture.envFile, 'utf8')
  writeFileSync(
    fixture.envFile,
    env
      .split('\n')
      .filter((line) => !line.startsWith('OPENFLARE_ENABLE_GIT_DEPLOY='))
      .join('\n'),
    { mode: 0o600 }
  )
  chmodSync(fixture.envFile, 0o600)
  mkdirSync(fixture.dynamicDir, { recursive: true })
  writeFileSync(join(fixture.dynamicDir, 'github-webhook.yml'), 'stale webhook route\n')

  const { result } = runFixture(fixture)
  assert.equal(result.input.gitDeployEnabled, false)
  assert.equal(
    existsSync(join(fixture.dynamicDir, 'github-webhook.yml')),
    false,
    'legacy env files without the key are treated as disabled and cleaned up'
  )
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
  chmodSync(configRoot, 0o700)
  chmodSync(join(configRoot, 'secrets'), 0o700)
  mkdirSync(dirname(envFile), { recursive: true })
  writeFileSync(staticConfig, 'entryPoints: {}\n')
  for (const name of ['cloudflare_zone_api_token', 'cloudflare_dns_api_token', 'database_url']) {
    writeFileSync(join(configRoot, 'secrets', name), `${name}-fixture`, { mode: 0o600 })
    chmodSync(join(configRoot, 'secrets', name), 0o600)
  }
  writeFileSync(join(configRoot, 'secrets', 'postgres_password'), 'postgres-password-fixture', {
    mode: 0o600,
  })
  chmodSync(join(configRoot, 'secrets', 'postgres_password'), 0o600)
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
    ['OF_TLS_EMAIL', 'admin@example.com'],
    ['OPENFLARE_ACME_CA_SERVER', 'https://acme-v02.api.letsencrypt.org/directory'],
    ['TRAEFIK_LOG_LEVEL', 'WARN'],
    ['PLANE_RESERVED_WORKER_LABELS', 'console,api,www'],
    ['COMPOSE_PROFILES', 'tls,update'],
    ['OPENFLARE_ENABLE_GIT_DEPLOY', '0'],
    ['OPENFLARE_CLOUDFLARE_EDGE_MODE', 'dns-only'],
    ['OPENFLARE_TRAEFIK_TRUSTED_IPS', ''],
    ['PLANE_ADMIN_TOKEN', 'plane-admin-token-fixture'],
    ['PLANE_SIGNING_SECRET', 'plane-signing-secret-fixture'],
    ['PLANE_SECRETS_KEY', 'plane-secrets-key-fixture'],
    ['CONSOLE_AUTH_PASSWORD', 'console-password-fixture'],
    ['POSTGRES_PASSWORD', 'postgres-password-fixture'],
    ['REDIS_PASSWORD', 'redis-password-fixture'],
    ['OPENFLARE_UPDATER_TOKEN', 'updater-token-fixture'],
    ['OF_CACHE_PURGE_TOKEN', 'cache-purge-token-fixture'],
    ['OF_TRAFFIC_ANALYTICS_TOKEN', 'traffic-analytics-token-fixture'],
    ['OF_R2_ACCESS_KEY', 'r2-access-key-fixture'],
    ['OF_R2_SECRET_KEY', 'r2-secret-key-fixture'],
    ['OF_R2_BINDING_ACCESS_KEY', 'r2-binding-access-fixture'],
    ['OF_R2_BINDING_SECRET_KEY', 'r2-binding-secret-fixture'],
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
  // Overrides may introduce keys the baseline fixture does not carry at all
  // (for example gitdeploy inputs on top of the disabled baseline).
  for (const [key, value] of Object.entries(overrides)) {
    if (!values.has(key) && !without.includes(key)) values.set(key, value)
  }
  return values
}

function fixtureEnvText(fixture, { without = [], overrides = {} } = {}) {
  const lines = fixture.pairs
    .filter(([key]) => !without.includes(key))
    .map(([key, value]) => `${key}=${overrides[key] ?? value}`)
  const baselineKeys = new Set(fixture.pairs.map(([key]) => key))
  for (const [key, value] of Object.entries(overrides)) {
    if (!baselineKeys.has(key) && !without.includes(key)) lines.push(`${key}=${value}`)
  }
  return `${lines.join('\n')}\n`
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
    activeProfiles: options?.activeProfiles ?? ['tls', 'update'],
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

// A complete gitdeploy installation input set, mirroring exactly what the
// installer writes when the feature is enabled: every nonsecret gitdeploy env
// key plus the three secret files. Tests then vary one dimension at a time.
function gitdeployOverrides(fixture) {
  for (const name of ['github_app_private_key', 'github_webhook_secret', 'git_runner_token']) {
    writeFileSync(join(fixture.configRoot, 'secrets', name), `${name}-fixture`, { mode: 0o600 })
    chmodSync(join(fixture.configRoot, 'secrets', name), 0o600)
  }
  return {
    OPENFLARE_ENABLE_GIT_DEPLOY: '1',
    OPENFLARE_GITHUB_WEBHOOK_HOST: 'hooks.example.com',
    PLANE_GITHUB_WEBHOOK_URL: 'https://hooks.example.com/api/integrations/github/webhook',
    OPENFLARE_GITHUB_APP_ID: '123456',
    OPENFLARE_GIT_RUNNER_TOKEN_SOURCE: join(fixture.configRoot, 'secrets', 'git_runner_token'),
    OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE: join(fixture.dir, 'gitrunner-workspace'),
    PLANE_GIT_RUNNER_TOKEN_FILE: '/run/secrets/git_runner_token',
    GIT_RUNNER_TOKEN_FILE: '/run/secrets/git_runner_token',
    GIT_BUILDER_EGRESS: 'internal',
    GIT_BUILDER_CPUS: '1',
    GIT_BUILDER_MEMORY: '512m',
    GIT_BUILDER_PIDS_LIMIT: '128',
    GIT_BUILDER_TIMEOUT_MS: '600000',
    GIT_RUNNER_VERIFY_PROBE: 'public',
  }
}

test('conditional webhook-host requirement matches the reconcile gitdeploy contract', async () => {
  const fixture = contractFixture()
  const manifest = contractManifest()

  // Probe reconcile empirically: the exact webhook host is required precisely
  // when the enable flag is 1. Disabled — explicit 0 or a legacy env file
  // without the key — never requires it.
  assert.throws(
    () => extractWith(fixture, { overrides: { OPENFLARE_ENABLE_GIT_DEPLOY: '1' } }),
    (error) => {
      assert.match(error.message, /OPENFLARE_GITHUB_WEBHOOK_HOST/)
      return true
    },
    'enabled gitdeploy without the webhook host fails closed'
  )
  const enabledInput = extractWith(fixture, {
    overrides: {
      OPENFLARE_ENABLE_GIT_DEPLOY: '1',
      OPENFLARE_GITHUB_WEBHOOK_HOST: 'hooks.example.com',
    },
  })
  assert.equal(enabledInput.gitDeployEnabled, true)
  assert.equal(enabledInput.githubWebhookHost, 'hooks.example.com')
  assert.ok(
    enabledInput.tenantExclusions.includes(' && !Host(`hooks.example.com`)'),
    'enabled gitdeploy adds the exact webhook host to the tenant exclusions'
  )
  for (const disabled of [{}, { overrides: { OPENFLARE_ENABLE_GIT_DEPLOY: '0' } }]) {
    const input = extractWith(fixture, disabled)
    assert.equal(input.gitDeployEnabled, false)
    assert.equal(input.githubWebhookHost, '')
    assert.equal(
      input.tenantExclusions.includes('hooks.example.com'),
      false,
      'disabled gitdeploy renders no webhook exclusion'
    )
  }
  const legacyInput = extractWith(fixture, { without: ['OPENFLARE_ENABLE_GIT_DEPLOY'] })
  assert.equal(legacyInput.gitDeployEnabled, false, 'absent enable key means disabled')

  // A leftover webhook host key next to an explicit or implicit disabled flag
  // is ignored entirely, mirroring the installer: no exclusion, no requirement.
  const leftover = extractWith(fixture, {
    overrides: {
      OPENFLARE_ENABLE_GIT_DEPLOY: '0',
      OPENFLARE_GITHUB_WEBHOOK_HOST: 'hooks.example.com',
    },
  })
  assert.equal(leftover.githubWebhookHost, '')
  assert.equal(leftover.tenantExclusions.includes('hooks.example.com'), false)

  // The manifest cannot use a `when` condition keyed on the enable flag:
  // the flag is legitimately absent in pre-feature env files, so it is not an
  // unconditional required key on either side. The profile gate is the exact
  // proxy — the installer always writes the gitdeploy profile if and only if
  // it writes OPENFLARE_ENABLE_GIT_DEPLOY=1.
  const entry = manifest.requiredEnv.find(
    (candidate) => candidate.key === 'OPENFLARE_GITHUB_WEBHOOK_HOST'
  )
  assert.ok(entry, 'manifest has an entry for OPENFLARE_GITHUB_WEBHOOK_HOST')
  assert.deepEqual(entry.profiles, ['gitdeploy'])
  assert.equal(entry.secret, false, 'the webhook host is not a secret')
  const unconditional = manifest.requiredEnv
    .filter((candidate) => !candidate.secret && candidate.profiles.length === 0 && !candidate.when)
    .map((candidate) => candidate.key)
  assert.equal(
    unconditional.includes('OPENFLARE_GITHUB_WEBHOOK_HOST'),
    false,
    'the webhook host must not be required unconditionally'
  )
  assert.equal(
    unconditional.includes('OPENFLARE_ENABLE_GIT_DEPLOY'),
    false,
    'the enable flag must not be required unconditionally; absent means disabled'
  )

  // With the gitdeploy profile active the preflight fails closed without the
  // host and passes with it; without the profile the key is never demanded.
  const gitdeployProfiles = ['tls', 'update', 'gitdeploy']
  const complete = gitdeployOverrides(fixture)
  const withoutHost = { ...complete }
  delete withoutHost.OPENFLARE_GITHUB_WEBHOOK_HOST
  const missing = await evaluateManifest(fixture, {
    overrides: withoutHost,
    activeProfiles: gitdeployProfiles,
  })
  assert.ok(
    missing.some((problem) => problem.key === 'OPENFLARE_GITHUB_WEBHOOK_HOST'),
    'manifest fails closed for gitdeploy without the webhook host'
  )
  assert.deepEqual(
    missing.filter((problem) => problem.key !== 'OPENFLARE_GITHUB_WEBHOOK_HOST'),
    [],
    'the webhook host is the only missing input in a complete gitdeploy env'
  )
  assert.deepEqual(
    await evaluateManifest(fixture, {
      overrides: complete,
      activeProfiles: gitdeployProfiles,
    }),
    [],
    'manifest passes once the webhook host is present'
  )
  assert.deepEqual(
    await evaluateManifest(fixture),
    [],
    'without the gitdeploy profile the host is legitimately absent'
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

  const drifted = makeFixture()
  chmodSync(drifted.configRoot, 0o755)
  assert.throws(
    () =>
      ensureRequiredLayout({
        configRoot: drifted.configRoot,
        staticConfig: drifted.staticConfig,
        dynamicDir: drifted.dynamicDir,
      }),
    /never chmods a pre-existing directory/
  )
  assert.equal(statSync(drifted.configRoot).mode & 0o777, 0o755)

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

function fakeDockerSocketStat({ gid = 4242, socket = true } = {}) {
  return () => ({ gid, isSocket: () => socket })
}

test('reconcile records a missing Docker socket group from the mounted socket', () => {
  for (const replacement of ['', 'OF_DOCKER_SOCKET_GID=\n']) {
    const fixture = makeFixture()
    rewriteFixtureEnv(fixture, [['OF_DOCKER_SOCKET_GID=999\n', replacement]])
    const before = readFileSync(fixture.envFile, 'utf8')
    const beforeInfo = statSync(fixture.envFile)
    const logs = []
    const { calls } = runFixture(fixture, {
      runOptions: {
        dockerSocketStatImpl: fakeDockerSocketStat({ gid: 4242 }),
        log: (line) => logs.push(line),
      },
    })
    const after = readFileSync(fixture.envFile, 'utf8')
    assert.deepEqual(after.match(/^OF_DOCKER_SOCKET_GID=.*$/gm), ['OF_DOCKER_SOCKET_GID=4242'])
    assert.equal(
      after.replace('OF_DOCKER_SOCKET_GID=4242\n', ''),
      before.replace('OF_DOCKER_SOCKET_GID=\n', ''),
      'every other env line is preserved byte-for-byte'
    )
    const afterInfo = statSync(fixture.envFile)
    assert.equal(afterInfo.mode & 0o777, beforeInfo.mode & 0o777)
    assert.equal(afterInfo.uid, beforeInfo.uid)
    assert.equal(afterInfo.gid, beforeInfo.gid)
    assert.ok(logs.includes('reconcile: recorded OF_DOCKER_SOCKET_GID=4242 from the Docker socket'))
    assert.ok(calls.length > 0)
  }
})

test('reconcile keeps a recorded Docker socket group without touching the env file', () => {
  const fixture = makeFixture()
  const before = readFileSync(fixture.envFile, 'utf8')
  runFixture(fixture, {
    runOptions: {
      dockerSocketStatImpl: () => {
        throw new Error('the socket must not be consulted')
      },
    },
  })
  assert.equal(readFileSync(fixture.envFile, 'utf8'), before)
})

test('reconcile fails closed when the Docker socket group cannot be determined', () => {
  for (const [statImpl, pattern] of [
    [
      () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      },
      /\/var\/run\/docker\.sock is not accessible/,
    ],
    [fakeDockerSocketStat({ socket: false }), /is not a socket/],
  ]) {
    const fixture = makeFixture()
    rewriteFixtureEnv(fixture, [['OF_DOCKER_SOCKET_GID=999\n', '']])
    const before = readFileSync(fixture.envFile, 'utf8')
    const calls = []
    assert.throws(
      () =>
        runReconcile({
          envFile: fixture.envFile,
          configRoot: fixture.configRoot,
          targetVersion: TARGET,
          repo: fixture.repo,
          validateScriptRepo: false,
          spawnImpl: composeSpawn(calls),
          dockerSocketStatImpl: statImpl,
        }),
      (error) => error.code === 'E_RECONCILE_ENV' && pattern.test(error.message)
    )
    assert.equal(readFileSync(fixture.envFile, 'utf8'), before)
    assert.equal(calls.length, 0, 'nothing is published or recreated')
  }
})

test('reconcile refuses a non-numeric recorded Docker socket group', () => {
  assert.throws(
    () =>
      ensureDockerSocketGid({
        envFile: '/x/.env',
        text: 'OF_DOCKER_SOCKET_GID=docker\n',
        values: new Map([['OF_DOCKER_SOCKET_GID', 'docker']]),
        statImpl: fakeDockerSocketStat(),
      }),
    (error) => error.code === 'E_RECONCILE_ENV' && /not a numeric group id/.test(error.message)
  )
})

test('reconcile accepts the group-enabled config layout used by unprivileged services', () => {
  const fixture = makeFixture()
  chmodSync(fixture.configRoot, 0o770)
  chmodSync(join(fixture.configRoot, 'secrets'), 0o750)
  mkdirSync(join(fixture.configRoot, 'config'), { recursive: true })
  chmodSync(join(fixture.configRoot, 'config'), 0o775)
  const { result, calls } = runFixture(fixture)
  assert.equal(result.ok ?? true, true)
  assert.equal(calls.length, 2)
})

test('Standalone containers layers its overlay after the containers overlay', () => {
  const fixture = makeFixture()
  for (const overlay of [
    'docker-compose.all-in-one.containers.yml',
    'docker-compose.all-in-one.standalone-containers.yml',
  ]) {
    writeFileSync(join(fixture.repo, overlay), 'services: {}\n')
  }
  rewriteFixtureEnv(fixture, [
    [
      'COMPOSE_PROFILES=tls\n',
      'COMPOSE_PROFILES=tls,containers\nOPENFLARE_ENABLE_CONTAINERS=1\nOPENFLARE_ENABLE_STANDALONE_CONTAINERS=1\n',
    ],
  ])
  const { result, calls } = runFixture(fixture)
  assert.equal(result.ok ?? true, true)
  const config = calls.find((call) => call.cmd === 'docker' && call.args.at(-1) === 'config')
  assert.ok(config, 'compose config ran')
  const files = config.args.flatMap((arg, i) => (config.args[i - 1] === '-f' ? [arg] : []))
  assert.deepEqual(files, [
    join(fixture.repo, 'docker-compose.all-in-one.yml'),
    join(fixture.repo, 'docker-compose.all-in-one.containers.yml'),
    join(fixture.repo, 'docker-compose.all-in-one.standalone-containers.yml'),
  ])
})
