// Shared harness for the all-in-one reconcile unit tests: the fixture
// release checkout, env file and docker-compose spawn mock every lifecycle
// test builds on. Extracted so each optional ingress feature can keep its
// own test file inside the file-size budget. Docker is mocked; no
// containers, release tags, Cloudflare tokens, or real secrets are involved.

import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runReconcile } from '../all-in-one-reconcile.mjs'

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const templateDir = join(repoRoot, 'deploy', 'docker', 'all-in-one', 'traefik')
export const TARGET = 'v1.2.3'
export const DB_PASSWORD = 'postgres-secret-0123456789abcdef-never-print'

export function makeFixture({
  edgeMode = 'dns-only',
  trustedIps = '',
  apiHost = 'api.example.com',
  gitDeploy = false,
  webhookHost = 'hooks.example.com',
  builds = false,
  buildRegistryHost = 'registry.example.com',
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
    'build-registry.template.yml',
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
  if (builds) {
    lines.push(
      'OPENFLARE_ENABLE_BUILDS=1',
      'PLANE_IMAGE_BUILDS=1',
      `PLANE_BUILD_REGISTRY_HOST=${buildRegistryHost}`,
      `PLANE_BUILD_REGISTRY_HOSTNAME=${buildRegistryHost}`
    )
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
    `COMPOSE_PROFILES=tls${gitDeploy ? ',gitdeploy' : ''}${builds ? ',builds' : ''}`,
    'CF_ZONE_API_TOKEN_FILE=/run/secrets/cloudflare_zone_api_token',
    'CF_DNS_API_TOKEN_FILE=/run/secrets/cloudflare_dns_api_token',
    'PLANE_ADMIN_TOKEN=plane-admin-token-0123456789abcdef',
    'PLANE_SIGNING_SECRET=plane-signing-secret-0123456789ab',
    'PLANE_SECRETS_KEY=plane-secrets-key-0123456789abcdef',
    'CONSOLE_AUTH_PASSWORD=console-password-0123456789abcdef',
    `POSTGRES_PASSWORD=${DB_PASSWORD}`,
    'REDIS_PASSWORD=redis-password-0123456789abcdef',
    'OPENFLARE_UPDATER_TOKEN=updater-token-0123456789abcdef00',
    'PLANE_BACKUP_TOKEN=plane-backup-token-0123456789abcdef',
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

export function rewriteFixtureEnv(fixture, replacements) {
  let env = readFileSync(fixture.envFile, 'utf8')
  for (const [from, to] of replacements) {
    if (!env.includes(from)) throw new Error(`fixture env does not contain ${from}`)
    env = env.replace(from, to)
  }
  writeFileSync(fixture.envFile, env, { mode: 0o600 })
  chmodSync(fixture.envFile, 0o600)
}

export function composeSpawn(calls, { failOnCall = null, stderr = '', stdout = null } = {}) {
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

export function runFixture(fixture, extra = {}) {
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

export function isTraefikRecreateCall(call) {
  return (
    call?.cmd === 'docker' &&
    call.args.includes('up') &&
    call.args.includes('--force-recreate') &&
    call.args.includes('--no-deps') &&
    call.args.at(-1) === 'traefik'
  )
}

export function assertTraefikRecreateCall(call, fixture) {
  assert.equal(isTraefikRecreateCall(call), true, 'expected a targeted traefik force-recreate')
  assert.deepEqual(call.args.slice(-5), ['up', '-d', '--force-recreate', '--no-deps', 'traefik'])
  assert.equal(call.options.env.OPENFLARE_ENV_FILE, fixture.envFile)
  assert.equal(call.options.env.OPENFLARE_CONFIG_ROOT, fixture.configRoot)
}

export function fileMode(path) {
  return (statSync(path).mode & 0o777).toString(8)
}
