// Static and rendered validation of per-service Compose resource limits.
// Mirrors the defaults in scripts/install/lib/args.sh and verifies each
// service can be overridden through the installer env contract.
//
//   node --test scripts/test/all-in-one-resource-limits.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const composeFile = join(root, 'docker-compose.all-in-one.yml')
const containersComposeFile = join(root, 'docker-compose.all-in-one.containers.yml')
const standaloneComposeFile = join(root, 'docker-compose.all-in-one.standalone-containers.yml')

const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0
const skipCompose = !hasCompose && 'docker compose unavailable'

function writeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-limits-test-'))
  const configRoot = join(dir, 'config-root')
  const secrets = join(configRoot, 'secrets')
  mkdirSync(secrets, { recursive: true })
  for (const name of [
    'cloudflare_zone_api_token',
    'cloudflare_dns_api_token',
    'github_app_private_key',
    'github_webhook_secret',
    'git_runner_token',
    'build_runner_token',
    'build_registry_credential_secret',
    'build_registry_tls_cert',
    'build_registry_tls_key',
    'database_url',
    'postgres_password',
  ]) {
    writeFileSync(join(secrets, name), 'fixture\n')
  }
  const staticConfig = join(configRoot, 'config', 'traefik.yml')
  const dynamicDir = join(configRoot, 'config', 'traefik-dynamic')
  mkdirSync(dynamicDir, { recursive: true })
  writeFileSync(staticConfig, '# fixture static config placeholder\n')
  writeFileSync(join(dynamicDir, 'edge-routes.yml'), '# fixture routes placeholder\n')
  const envFile = join(dir, 'env')
  writeFileSync(
    envFile,
    [
      'PLANE_ADMIN_TOKEN=fixture-admin-token-0123456789abcdef',
      'PLANE_SIGNING_SECRET=fixture-signing-secret-0123456789ab',
      'PLANE_SECRETS_KEY=fixture-secrets-key-0123456789abcdef',
      'CONSOLE_AUTH_PASSWORD=fixture-console-password',
      'POSTGRES_PASSWORD=fixture-postgres-password',
      'REDIS_PASSWORD=fixture-redis-password',
      'OF_CACHE_PURGE_TOKEN=fixture-purge-token',
      'OF_TRAFFIC_ANALYTICS_TOKEN=fixture-traffic-token',
      'OF_R2_ACCESS_KEY=fixture-r2-access',
      'OF_R2_SECRET_KEY=fixture-r2-secret',
      'OF_R2_BINDING_ACCESS_KEY=fixture-r2-binding-access',
      'OF_R2_BINDING_SECRET_KEY=fixture-r2-binding-secret',
      'OPENFLARE_UPDATER_TOKEN=fixture-updater-token-0123456789ab',
      `OPENFLARE_CONFIG_ROOT=${configRoot}`,
      `OPENFLARE_ENV_FILE=${envFile}`,
      `OPENFLARE_TRAEFIK_STATIC_CONFIG=${staticConfig}`,
      `OPENFLARE_TRAEFIK_DYNAMIC_DIR=${dynamicDir}`,
      'WORKERS_DOMAIN=example.com',
      'PLANE_RESERVED_WORKER_LABELS=console,api,hooks',
      'CONSOLE_HOST=console.example.com',
      'OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only',
      'OPENFLARE_TRAEFIK_TRUSTED_IPS=',
      'OPENFLARE_ENABLE_GIT_DEPLOY=1',
      `OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE=${join(secrets, 'github_app_private_key')}`,
      `OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE=${join(secrets, 'github_webhook_secret')}`,
      'GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github_app_private_key',
      'GITHUB_WEBHOOK_SECRET_FILE=/run/secrets/github_webhook_secret',
      `OPENFLARE_GIT_RUNNER_TOKEN_SOURCE=${join(secrets, 'git_runner_token')}`,
      'OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE=/var/lib/openflare-gitrunner/workspace',
      'GIT_RUNNER_WORKSPACE_ROOT=/var/lib/openflare-gitrunner/workspace',
      'PLANE_GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token',
      'GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token',
      'OPENFLARE_GITHUB_APP_ID=123456',
      'GIT_BUILDER_EGRESS=internal',
      'GIT_BUILDER_CPUS=1',
      'GIT_BUILDER_MEMORY=512m',
      'GIT_BUILDER_PIDS_LIMIT=128',
      'GIT_BUILDER_TIMEOUT_MS=600000',
      'PLANE_IMAGE_BUILDS=1',
      'PLANE_BUILD_REGISTRY_HOST=registry.example.com',
      'PLANE_BUILD_RUNNER_TOKEN_FILE=/run/secrets/build_runner_token',
      'PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE=/run/secrets/build_registry_credential_secret',
      `OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE=${join(secrets, 'build_runner_token')}`,
      `OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE=${join(secrets, 'build_registry_credential_secret')}`,
      `OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE=${join(secrets, 'build_registry_tls_cert')}`,
      `OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE=${join(secrets, 'build_registry_tls_key')}`,
      'BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES=2147483648',
      'OF_DOCKER_SOCKET_GID=998',
      'BUILD_RUNNER_ID=fixture-builds',
      'BUILD_RUNNER_RUNTIME=runsc',
      '',
    ].join('\n')
  )
  return { envFile }
}

function renderCompose(envFile, profiles = []) {
  const args = ['compose', '--env-file', envFile, '-f', composeFile]
  for (const profile of profiles) args.push('--profile', profile)
  args.push('config')
  const result = spawnSync('docker', args, { encoding: 'utf8' })
  assert.equal(result.status, 0, `compose config failed:\n${result.stderr}`)
  return { model: parseYaml(result.stdout) }
}

test('every compose service declares overridable resource limits matching the installer defaults', () => {
  const files = [composeFile, containersComposeFile, standaloneComposeFile]
  const argsSh = readFileSync(join(root, 'scripts/install/lib/args.sh'), 'utf8')
  const installerDefaults = new Map(
    [...argsSh.matchAll(/^ {2}'([A-Z0-9_]+)\|([^|']+)\|([^|']+)\|([^']+)'$/gm)].map((match) => [
      match[1],
      { cpus: match[2], memory: match[3], pids: match[4] },
    ])
  )
  assert.ok(installerDefaults.size >= 29, 'expected the installer limit table')
  const seen = new Set()
  const check = (file, name, service) => {
    const limits = service.deploy?.resources?.limits
    assert.ok(limits, `${file}: ${name} is missing deploy.resources.limits`)
    const envPrefix = `OPENFLARE_${name.toUpperCase().replaceAll('-', '_')}`
    const defaults = installerDefaults.get(name.toUpperCase().replaceAll('-', '_'))
    assert.ok(defaults, `${file}: ${name} has no installer limit defaults`)
    for (const [field, suffix] of [
      ['cpus', 'CPUS'],
      ['memory', 'MEMORY'],
      ['pids', 'PIDS_LIMIT'],
    ]) {
      const value = String(limits[field] ?? '')
      const match = new RegExp(`^\\$\\{${envPrefix}_${suffix}:-([^}]+)\\}$`).exec(value)
      assert.ok(
        match,
        `${file}: ${name}.deploy.resources.limits.${field} must be overridable via ${envPrefix}_${suffix}`
      )
      assert.equal(
        match[1],
        defaults[field],
        `${file}: ${name} ${field} default drifted from scripts/install/lib/args.sh`
      )
    }
  }
  for (const file of files) {
    const source = parseYaml(readFileSync(file, 'utf8'), { merge: true })
    for (const [name, service] of Object.entries(source.services)) {
      if (seen.has(name)) continue
      seen.add(name)
      check(file, name, service)
    }
  }
  assert.equal(
    seen.size,
    installerDefaults.size,
    'every installer limit default must name a service in the compose files'
  )
})

test(
  'service resource limits render conservatively and honour env overrides',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    const envText = readFileSync(fixture.envFile, 'utf8')
    writeFileSync(
      fixture.envFile,
      `${envText}OPENFLARE_PLANE_CPUS=2.5\nOPENFLARE_PLANE_MEMORY=3G\nOPENFLARE_PLANE_PIDS_LIMIT=1024\n`
    )
    const { model } = renderCompose(fixture.envFile, ['tls', 'update', 'gitdeploy', 'builds'])
    const memoryBytes = (value) => {
      if (typeof value === 'number' || /^[0-9]+$/.test(String(value))) return Number(value)
      const match = /^([0-9]+)([bkmg])$/i.exec(String(value))
      assert.ok(match, `unparseable memory limit ${value}`)
      const multiplier = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[match[2].toLowerCase()]
      return Number(match[1]) * multiplier
    }
    const gib = 1024 ** 3
    // of-host runs every tenant Worker and Durable Object: Compose omits its
    // zero CPU and memory defaults so a container OOM kill cannot take every
    // tenant down while the host still has free memory.
    const uncapped = new Set(['of-host'])
    for (const [name, service] of Object.entries(model.services)) {
      const limits = service.deploy?.resources?.limits
      assert.ok(limits, `${name} lost its resource limits in the rendered model`)
      assert.ok(Number(limits.pids) >= 32, `${name} pids limit`)
      if (uncapped.has(name)) continue
      assert.ok(Number(limits.cpus) > 0, `${name} cpus limit`)
      assert.ok(memoryBytes(limits.memory) > 0, `${name} memory limit`)
    }
    assert.equal(Number(model.services.plane.deploy.resources.limits.cpus), 2.5)
    assert.equal(memoryBytes(model.services.plane.deploy.resources.limits.memory), 3 * gib)
    assert.equal(Number(model.services.plane.deploy.resources.limits.pids), 1024)
    assert.equal(Number(model.services.postgres.deploy.resources.limits.cpus), 1)
    assert.equal(memoryBytes(model.services.postgres.deploy.resources.limits.memory), gib)
    assert.equal(model.services['of-host'].deploy.resources.limits.cpus, undefined)
    assert.equal(model.services['of-host'].deploy.resources.limits.memory, undefined)
    assert.equal(Number(model.services['of-host'].deploy.resources.limits.pids), 1024)
    assert.equal(Number(model.services['git-runner'].deploy.resources.limits.pids), 256)
  }
)
