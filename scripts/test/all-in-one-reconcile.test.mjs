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
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseDotenv,
  renderTemplate,
  runReconcile,
  tenantHostExclusions,
} from '../all-in-one-reconcile.mjs'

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
