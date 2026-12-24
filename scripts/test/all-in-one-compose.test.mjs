// Static validation of docker-compose.all-in-one.yml against the one-click
// file-provider TLS contract in docs/one-click-installation.zh-CN.md.
// Runs `docker compose config` renders with fixture env files — no containers
// are started and no real secrets are involved. Skips when Docker Compose is
// unavailable.
//
//   node --test scripts/test/all-in-one-compose.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  statSync,
  readdirSync,
  truncateSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { parse as parseToml } from 'smol-toml'
import {
  clientIpTemplateValues,
  renderClientIpTemplate,
  trustedCidrsWithEdgeRouter,
} from '../../deploy/docker/all-in-one/client-ip-config.mjs'
import {
  renderScaleZeroTemplate,
  scaleZeroTemplateValues,
} from '../../deploy/docker/all-in-one/scale-zero-config.mjs'
import {
  fileUsable,
  writeFileAtomic,
  writeOnce,
} from '../../deploy/docker/all-in-one/atomic-write.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const composeFile = join(root, 'docker-compose.all-in-one.yml')
const containersComposeFile = join(root, 'docker-compose.all-in-one.containers.yml')
const standaloneComposeFile = join(root, 'docker-compose.all-in-one.standalone-containers.yml')
const devComposeFile = join(root, 'docker-compose.all-in-one.dev.yml')

const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0
const skipCompose = !hasCompose && 'docker compose unavailable'

// Sentinel token values: they must reach containers exclusively as mounted
// files, so their contents may never appear in the rendered compose model.
const ZONE_TOKEN_SENTINEL = 'zone-token-sentinel-7f3a9c1e-never-in-config'
const DNS_TOKEN_SENTINEL = 'dns-token-sentinel-2b8d4f6a-never-in-config'
const GITHUB_KEY_SENTINEL = 'github-private-key-sentinel-6d2b4f8a-never-in-config'
const GITHUB_WEBHOOK_SENTINEL = 'github-webhook-secret-sentinel-1c3e5a7b-never-in-config'
const GIT_RUNNER_TOKEN_SENTINEL = 'git-runner-token-sentinel-9e8d7c6b-never-in-config'
const BUILD_RUNNER_TOKEN_SENTINEL = 'build-runner-token-sentinel-4b5c6d7e-never-in-config'
const BUILD_REGISTRY_SECRET_SENTINEL = 'build-registry-secret-sentinel-5c6d7e8f-never-in-config'
const BUILD_REGISTRY_TLS_CERT_SENTINEL = 'build-registry-tls-cert-sentinel-6d7e8f9a-never-in-config'
const BUILD_REGISTRY_TLS_KEY_SENTINEL = 'build-registry-tls-key-sentinel-7e8f9a0b-never-in-config'
// The installer assembles the plane database URL from the persisted
// POSTGRES_PASSWORD; the sentinel rides inside the fixture secret file and
// must never leak into the rendered compose model.
const DATABASE_URL_SENTINEL =
  'postgresql://of:database-url-sentinel-4c5e6f7a-never-in-config@postgres:5432/of_plane'
const POSTGRES_PASSWORD_SENTINEL = 'postgres-password-sentinel-8a6c4e2f-never-in-config'

function writeFixture({
  withRenderedFiles = true,
  gitDeploy = false,
  builds = false,
  edgeMode = 'dns-only',
  trustedIps = '',
  scaleZero = null,
  scaleZeroIdleMs = null,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-compose-test-'))
  const configRoot = join(dir, 'config-root')
  mkdirSync(join(configRoot, 'secrets'), { recursive: true })
  writeFileSync(join(configRoot, 'secrets', 'cloudflare_zone_api_token'), ZONE_TOKEN_SENTINEL)
  writeFileSync(join(configRoot, 'secrets', 'cloudflare_dns_api_token'), DNS_TOKEN_SENTINEL)
  writeFileSync(join(configRoot, 'secrets', 'github_app_private_key'), GITHUB_KEY_SENTINEL)
  writeFileSync(join(configRoot, 'secrets', 'github_webhook_secret'), GITHUB_WEBHOOK_SENTINEL)
  writeFileSync(join(configRoot, 'secrets', 'git_runner_token'), GIT_RUNNER_TOKEN_SENTINEL)
  writeFileSync(join(configRoot, 'secrets', 'build_runner_token'), BUILD_RUNNER_TOKEN_SENTINEL)
  writeFileSync(
    join(configRoot, 'secrets', 'build_registry_credential_secret'),
    BUILD_REGISTRY_SECRET_SENTINEL
  )
  writeFileSync(
    join(configRoot, 'secrets', 'build_registry_tls_cert'),
    BUILD_REGISTRY_TLS_CERT_SENTINEL
  )
  writeFileSync(
    join(configRoot, 'secrets', 'build_registry_tls_key'),
    BUILD_REGISTRY_TLS_KEY_SENTINEL
  )
  writeFileSync(join(configRoot, 'secrets', 'database_url'), DATABASE_URL_SENTINEL)
  writeFileSync(join(configRoot, 'secrets', 'postgres_password'), POSTGRES_PASSWORD_SENTINEL)

  const staticConfig = join(configRoot, 'config', 'traefik.yml')
  const dynamicDir = join(configRoot, 'config', 'traefik-dynamic')
  if (withRenderedFiles) {
    mkdirSync(dynamicDir, { recursive: true })
    writeFileSync(staticConfig, '# fixture static config placeholder\n')
    writeFileSync(join(dynamicDir, 'edge-routes.yml'), '# fixture routes placeholder\n')
  }

  const envFile = join(dir, 'env')
  const envLines = [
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
    `OPENFLARE_CLOUDFLARE_EDGE_MODE=${edgeMode}`,
    `OPENFLARE_TRAEFIK_TRUSTED_IPS=${trustedIps}`,
  ]
  if (scaleZero !== null) envLines.push(`OPENFLARE_SCALE_TO_ZERO=${scaleZero}`)
  if (scaleZeroIdleMs !== null) envLines.push(`OPENFLARE_SCALE_TO_ZERO_IDLE_MS=${scaleZeroIdleMs}`)
  if (gitDeploy) {
    envLines.push(
      'OPENFLARE_ENABLE_GIT_DEPLOY=1',
      `OPENFLARE_GITHUB_APP_PRIVATE_KEY_SOURCE=${join(configRoot, 'secrets', 'github_app_private_key')}`,
      `OPENFLARE_GITHUB_WEBHOOK_SECRET_SOURCE=${join(configRoot, 'secrets', 'github_webhook_secret')}`,
      'GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github_app_private_key',
      'GITHUB_WEBHOOK_SECRET_FILE=/run/secrets/github_webhook_secret',
      `OPENFLARE_GIT_RUNNER_TOKEN_SOURCE=${join(configRoot, 'secrets', 'git_runner_token')}`,
      'OPENFLARE_GIT_RUNNER_WORKSPACE_SOURCE=/var/lib/openflare-gitrunner/workspace',
      'GIT_RUNNER_WORKSPACE_ROOT=/var/lib/openflare-gitrunner/workspace',
      'PLANE_GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token',
      'GIT_RUNNER_TOKEN_FILE=/run/secrets/git_runner_token',
      'OPENFLARE_GITHUB_APP_ID=123456',
      'GIT_BUILDER_EGRESS=internal',
      'GIT_BUILDER_CPUS=1',
      'GIT_BUILDER_MEMORY=512m',
      'GIT_BUILDER_PIDS_LIMIT=128',
      'GIT_BUILDER_TIMEOUT_MS=600000'
    )
  }
  if (builds) {
    envLines.push(
      'PLANE_IMAGE_BUILDS=1',
      'PLANE_BUILD_REGISTRY_HOST=registry.example.com',
      'PLANE_BUILD_RUNNER_TOKEN_FILE=/run/secrets/build_runner_token',
      'PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE=/run/secrets/build_registry_credential_secret',
      `OPENFLARE_BUILD_RUNNER_TOKEN_SOURCE=${join(configRoot, 'secrets', 'build_runner_token')}`,
      `OPENFLARE_BUILD_REGISTRY_CREDENTIAL_SECRET_SOURCE=${join(configRoot, 'secrets', 'build_registry_credential_secret')}`,
      `OPENFLARE_BUILD_REGISTRY_TLS_CERT_SOURCE=${join(configRoot, 'secrets', 'build_registry_tls_cert')}`,
      `OPENFLARE_BUILD_REGISTRY_TLS_KEY_SOURCE=${join(configRoot, 'secrets', 'build_registry_tls_key')}`,
      'BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES=2147483648',
      'OF_DOCKER_SOCKET_GID=998',
      'BUILD_RUNNER_ID=fixture-builds',
      'BUILD_RUNNER_RUNTIME=runsc'
    )
  }
  writeFileSync(envFile, `${envLines.join('\n')}\n`)
  return { dir, envFile, configRoot, staticConfig, dynamicDir }
}

function renderCompose(envFile, profiles = [], overlayFiles = []) {
  const args = ['compose', '--env-file', envFile, '-f', composeFile]
  for (const file of overlayFiles) args.push('-f', file)
  for (const profile of profiles) args.push('--profile', profile)
  args.push('config')
  const result = spawnSync('docker', args, { encoding: 'utf8' })
  assert.equal(result.status, 0, `compose config failed:\n${result.stderr}`)
  return { text: result.stdout, model: parseYaml(result.stdout) }
}

const forbiddenPatterns = [
  [/api\.invalid/, 'api.invalid placeholder TLD'],
  [/docker-socket-proxy/, 'docker-socket-proxy service'],
  [/socketproxy/, 'socketproxy network'],
  [/--providers\.docker/, 'docker provider CLI flag'],
  [/--entrypoints\./, 'entrypoint CLI flags (static config owns them)'],
  [/--certificatesresolvers\./, 'certresolver CLI flags (static config owns them)'],
  [/--log\.level/, 'log CLI flag (static config owns it)'],
  [/--api=/, 'api CLI flag'],
  [/tlschallenge/i, 'TLS-ALPN challenge (DNS-01 is the only challenge)'],
  [/PathPrefix\(`\/`\)/, 'tenant catch-all route'],
  [/Host\(`localhost`\)/, 'localhost hostname fallback'],
]

test('of-host client-IP rendering matches the runtime edge-mode contract', () => {
  const template = readFileSync(
    join(root, 'deploy', 'docker', 'all-in-one', 'config', 'of-host.toml'),
    'utf8'
  )
  const trustedProxyCidr = '172.31.42.250/32'
  const cloudflareCidrs = '104.16.0.0/13,2400:cb00::/32'

  const dnsOnly = renderScaleZeroTemplate(
    renderClientIpTemplate(template, {
      edgeMode: 'dns-only',
      trustedProxyCidr,
      cloudflareCidrs: '',
    }),
    { enabled: '', idleMs: '' }
  )
  assert.match(
    dnsOnly,
    /\[ingress\.clientIp\]\nmode = "trusted-xff"\ntrustedCidrs = \["172\.31\.42\.250\/32"\]/
  )
  assert.equal(dnsOnly.includes('cloudflareCidrs'), false)
  assert.equal(dnsOnly.includes('__CLIENT_IP_MODE__'), false)
  assert.deepEqual(
    { ...parseToml(dnsOnly).ingress.clientIp },
    {
      mode: 'trusted-xff',
      trustedCidrs: [trustedProxyCidr],
    }
  )

  for (const edgeMode of ['proxied', 'mixed']) {
    const rendered = renderScaleZeroTemplate(
      renderClientIpTemplate(template, {
        edgeMode,
        trustedProxyCidr,
        cloudflareCidrs,
      }),
      { enabled: '', idleMs: '' }
    )
    assert.match(
      rendered,
      /\[ingress\.clientIp\]\nmode = "cloudflare"\ntrustedCidrs = \["172\.31\.42\.250\/32"\]\ncloudflareCidrs = \["104\.16\.0\.0\/13", "2400:cb00::\/32"\]/
    )
    assert.equal(rendered.includes('__CLOUDFLARE_CIDRS_TOML__'), false)
    assert.deepEqual(
      { ...parseToml(rendered).ingress.clientIp },
      {
        mode: 'cloudflare',
        trustedCidrs: [trustedProxyCidr],
        cloudflareCidrs: ['104.16.0.0/13', '2400:cb00::/32'],
      }
    )
  }

  assert.deepEqual(
    clientIpTemplateValues({ edgeMode: 'proxied', trustedProxyCidr, cloudflareCidrs }),
    {
      mode: 'cloudflare',
      cloudflareCidrsToml: 'cloudflareCidrs = ["104.16.0.0/13", "2400:cb00::/32"]',
    }
  )
  for (const [input, pattern] of [
    [
      { edgeMode: 'dns-only', trustedProxyCidr, cloudflareCidrs },
      /must be empty when OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only/,
    ],
    [
      { edgeMode: 'proxied', trustedProxyCidr, cloudflareCidrs: '' },
      /OPENFLARE_TRAEFIK_TRUSTED_IPS is required/,
    ],
    [
      { edgeMode: 'mixed', trustedProxyCidr, cloudflareCidrs: '' },
      /OPENFLARE_TRAEFIK_TRUSTED_IPS is required/,
    ],
    [
      { edgeMode: 'unknown', trustedProxyCidr, cloudflareCidrs: '' },
      /must be dns-only, proxied, or mixed/,
    ],
    [{ edgeMode: 'proxied', trustedProxyCidr, cloudflareCidrs: '10.0.0.0/7' }, /over-broad CIDR/],
    [
      { edgeMode: 'proxied', trustedProxyCidr, cloudflareCidrs: '2400:cb00::/15' },
      /over-broad CIDR/,
    ],
    [
      { edgeMode: 'proxied', trustedProxyCidr, cloudflareCidrs: '0.0.0.0/0' },
      /must not trust every address/,
    ],
    [
      { edgeMode: 'proxied', trustedProxyCidr, cloudflareCidrs: '::/0' },
      /must not trust every address/,
    ],
    [{ edgeMode: 'proxied', trustedProxyCidr, cloudflareCidrs: 'not-a-cidr' }, /invalid CIDR/],
    [
      { edgeMode: 'proxied', trustedProxyCidr, cloudflareCidrs: '104.16.0.0/13,' },
      /empty list item/,
    ],
    [
      { edgeMode: 'dns-only', trustedProxyCidr: '0.0.0.0/0', cloudflareCidrs: '' },
      /OF_TRUSTED_CIDR must not trust every address/,
    ],
    [
      { edgeMode: 'proxied', trustedProxyCidr, cloudflareCidrs: '104.16.0.0/13, 2400:cb00::/32' },
      /must not contain whitespace/,
    ],
  ]) {
    assert.throws(() => clientIpTemplateValues(input), pattern)
  }
})

test('cell-init trusts the pinned cell-router hop next to the configured proxies', () => {
  assert.equal(
    trustedCidrsWithEdgeRouter('172.31.42.250/32', '172.31.42.248'),
    '172.31.42.250/32,172.31.42.248/32'
  )
  // Re-rendering on upgrade must not duplicate an operator-listed router.
  assert.equal(
    trustedCidrsWithEdgeRouter('172.31.42.250/32,172.31.42.248/32', '172.31.42.248'),
    '172.31.42.250/32,172.31.42.248/32'
  )
  assert.equal(
    trustedCidrsWithEdgeRouter('fd00::250/128', 'fd00::248'),
    'fd00::250/128,fd00::248/128'
  )
  assert.equal(trustedCidrsWithEdgeRouter('172.31.42.250/32', ''), '172.31.42.250/32')
  assert.throws(
    () => trustedCidrsWithEdgeRouter('172.31.42.250/32', '172.31.42.0/24'),
    /OF_CELL_ROUTER_IP must be a single IP address/
  )

  const template = readFileSync(
    join(root, 'deploy', 'docker', 'all-in-one', 'config', 'of-host.toml'),
    'utf8'
  )
  const rendered = renderScaleZeroTemplate(
    renderClientIpTemplate(template, {
      edgeMode: 'proxied',
      trustedProxyCidr: trustedCidrsWithEdgeRouter('172.31.42.250/32', '172.31.42.248'),
      cloudflareCidrs: '104.16.0.0/13',
    }),
    { enabled: '', idleMs: '' }
  )
  assert.deepEqual(parseToml(rendered).ingress.clientIp.trustedCidrs, [
    '172.31.42.250/32',
    '172.31.42.248/32',
  ])
})

test('of-host scale-to-zero rendering defaults on and validates explicit values', () => {
  const template = readFileSync(
    join(root, 'deploy', 'docker', 'all-in-one', 'config', 'of-host.toml'),
    'utf8'
  )
  const clientIpRendered = renderClientIpTemplate(template, {
    edgeMode: 'dns-only',
    trustedProxyCidr: '172.31.42.250/32',
    cloudflareCidrs: '',
  })
  const renderedDefault = renderScaleZeroTemplate(clientIpRendered, { enabled: '', idleMs: '' })
  assert.equal(renderedDefault.includes('__SCALE_TO_ZERO_'), false)
  assert.deepEqual(
    { ...parseToml(renderedDefault).scaleToZero },
    {
      enabled: true,
      idleMs: 600000,
      minResidencyMs: 120000,
      maxConcurrentWakes: 4,
      maxWakeQueue: 256,
      drainTimeoutMs: 30000,
      wakeDeadlineMs: 30000,
      alarmWakeGraceMs: 60000,
    }
  )

  const renderedDisabled = renderScaleZeroTemplate(clientIpRendered, {
    enabled: '0',
    idleMs: '300000',
  })
  assert.equal(parseToml(renderedDisabled).scaleToZero.enabled, false)
  assert.equal(parseToml(renderedDisabled).scaleToZero.idleMs, 300000)
  assert.deepEqual(scaleZeroTemplateValues({ enabled: '1', idleMs: '1000' }), {
    enabled: true,
    idleMs: 1000,
  })
  for (const [input, pattern] of [
    [{ enabled: 'true', idleMs: '' }, /OPENFLARE_SCALE_TO_ZERO must be 1 or 0/],
    [{ enabled: '', idleMs: 'abc' }, /must be an integer/],
    [{ enabled: '', idleMs: '999' }, /must be 1000\.\.604800000/],
    [{ enabled: '', idleMs: '604800001' }, /must be 1000\.\.604800000/],
  ]) {
    assert.throws(() => scaleZeroTemplateValues(input), pattern)
  }
})

test(
  'cell-init receives the persisted edge mode and Cloudflare CIDRs',
  { skip: skipCompose },
  () => {
    const proxied = writeFixture({
      edgeMode: 'proxied',
      trustedIps: '104.16.0.0/13,2400:cb00::/32',
    })
    const { model } = renderCompose(proxied.envFile, ['tls'])
    const environment = model.services['cell-init'].environment
    assert.equal(environment.OPENFLARE_CLOUDFLARE_EDGE_MODE, 'proxied')
    assert.equal(environment.OPENFLARE_TRAEFIK_TRUSTED_IPS, '104.16.0.0/13,2400:cb00::/32')
    assert.equal(environment.OF_TRUSTED_CIDR, '172.31.42.250/32')
    assert.equal(environment.OF_CELL_ROUTER_IP, '172.31.42.248')
    assert.equal(
      model.services['cell-router'].networks.default.ipv4_address,
      environment.OF_CELL_ROUTER_IP
    )
    assert.equal(environment.OPENFLARE_SCALE_TO_ZERO, '1')
    assert.equal(environment.OPENFLARE_SCALE_TO_ZERO_IDLE_MS, '600000')

    const persisted = writeFixture({ scaleZero: '0', scaleZeroIdleMs: '300000' })
    const { model: persistedModel } = renderCompose(persisted.envFile, ['tls'])
    assert.equal(persistedModel.services['cell-init'].environment.OPENFLARE_SCALE_TO_ZERO, '0')
    assert.equal(
      persistedModel.services['cell-init'].environment.OPENFLARE_SCALE_TO_ZERO_IDLE_MS,
      '300000'
    )

    const dnsOnly = writeFixture()
    const { model: dnsOnlyModel } = renderCompose(dnsOnly.envFile, ['tls'])
    assert.equal(
      dnsOnlyModel.services['cell-init'].environment.OPENFLARE_CLOUDFLARE_EDGE_MODE,
      'dns-only'
    )
    assert.equal(dnsOnlyModel.services['cell-init'].environment.OPENFLARE_TRAEFIK_TRUSTED_IPS, '')
  }
)

test(
  'tls render contains no legacy Docker-provider or catch-all artifacts',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    const { text } = renderCompose(fixture.envFile, ['tls'])
    for (const [pattern, label] of forbiddenPatterns) {
      assert.equal(pattern.test(text), false, `rendered compose contains ${label}`)
    }
    assert.equal(text.includes('/var/run/docker.sock'), false, 'no Docker socket anywhere')
  }
)

test('tls render token contents never appear in the compose model', { skip: skipCompose }, () => {
  const fixture = writeFixture()
  const { text } = renderCompose(fixture.envFile, ['tls'])
  assert.equal(text.includes(ZONE_TOKEN_SENTINEL), false, 'zone token content leaked into config')
  assert.equal(text.includes(DNS_TOKEN_SENTINEL), false, 'dns token content leaked into config')
})

test('traefik service shape matches the file-provider contract', { skip: skipCompose }, () => {
  const fixture = writeFixture()
  const { model } = renderCompose(fixture.envFile, ['tls'])
  const traefik = model.services.traefik
  assert.ok(traefik, 'traefik service missing from tls render')

  assert.equal(
    traefik.image,
    'traefik:v3.7.20@sha256:8301d6f60957a422f98918aacf2b01482abde3e74ead3719aabdb7c64045fe28',
    'default image pin'
  )
  assert.deepEqual(
    traefik.command,
    ['--configFile=/etc/traefik/traefik.yml'],
    'exactly one static-config flag'
  )

  assert.equal(
    traefik.environment?.CF_ZONE_API_TOKEN_FILE,
    '/run/secrets/cloudflare_zone_api_token'
  )
  assert.equal(traefik.environment?.CF_DNS_API_TOKEN_FILE, '/run/secrets/cloudflare_dns_api_token')
  assert.equal(
    Object.keys(traefik.environment).length,
    2,
    'no other environment entries on the edge'
  )

  const secretTargets = (traefik.secrets ?? []).map((secret) => secret.target).sort()
  assert.deepEqual(secretTargets, [
    '/run/secrets/cloudflare_dns_api_token',
    '/run/secrets/cloudflare_zone_api_token',
  ])

  const binds = Object.fromEntries((traefik.volumes ?? []).map((volume) => [volume.target, volume]))
  const staticMount = binds['/etc/traefik/traefik.yml']
  assert.ok(staticMount, 'static config mount missing')
  assert.equal(staticMount.type, 'bind')
  assert.equal(staticMount.source, fixture.staticConfig)
  assert.equal(staticMount.read_only, true)

  const dynamicMount = binds['/dynamic']
  assert.ok(dynamicMount, 'dynamic dir mount missing')
  assert.equal(dynamicMount.type, 'bind')
  assert.equal(dynamicMount.source, fixture.dynamicDir)
  assert.equal(dynamicMount.read_only, true)

  const acmeCaMount = binds['/acme-ca']
  assert.ok(acmeCaMount, 'custom ACME CA certificate dir mount missing')
  assert.equal(acmeCaMount.type, 'bind')
  assert.equal(acmeCaMount.source, join(fixture.configRoot, 'acme-ca'))
  assert.equal(acmeCaMount.read_only, true)

  const acmeMount = binds['/acme']
  assert.ok(acmeMount, 'ACME storage mount missing')
  assert.equal(acmeMount.type, 'volume')
  assert.equal(acmeMount.source, 'traefik-acme')

  assert.equal(
    (traefik.volumes ?? []).some((volume) => String(volume.source).includes('docker.sock')),
    false,
    'traefik must not mount the Docker socket'
  )
  assert.equal(traefik.labels, undefined, 'file-provider edge carries no Docker labels')

  const dependsOn = Object.keys(traefik.depends_on ?? {})
  assert.deepEqual(dependsOn.sort(), ['console', 'of-host'], 'no socket-proxy dependency')

  assert.ok(traefik.healthcheck, 'traefik listener healthcheck missing')
  assert.equal(traefik.healthcheck.test?.[0], 'CMD-SHELL')
  assert.match(String(traefik.healthcheck.test?.[1]), /:0050/)
  assert.match(String(traefik.healthcheck.test?.[1]), /:01BB/)

  const networks = Object.keys(traefik.networks ?? {})
  assert.deepEqual(networks, ['default'], 'no socketproxy network attachment')
})

test(
  'tls-materializer stays inside the tls profile and follows the cell id',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    writeFileSync(
      fixture.envFile,
      `${readFileSync(fixture.envFile, 'utf8')}OF_CELL_ID=fixture-cell\n`
    )
    const { model } = renderCompose(fixture.envFile, ['tls'])
    const materializer = model.services['tls-materializer']
    assert.ok(materializer, 'tls-materializer missing from tls render')
    assert.deepEqual(materializer.profiles, ['tls'])
    assert.equal(materializer.environment?.OF_CELL_ID, 'fixture-cell')
    assert.equal(materializer.environment?.TRAEFIK_DYNAMIC_DIR, '/dynamic-out')
    assert.equal(materializer.environment?.TRAEFIK_DYNAMIC_CONTAINER_DIR, '/dynamic')
    // A failed route render must surface as unhealthy, not pass silently.
    const marker = materializer.environment?.TLS_MATERIALIZER_FAILURE_FILE
    assert.equal(marker, '/tmp/openflare-tls-materializer.failed')
    assert.ok(
      materializer.healthcheck?.test?.join(' ').includes(`test ! -e ${marker}`),
      'tls-materializer healthcheck must fail while the render-failure marker exists'
    )
  }
)

test(
  'file-backed Cloudflare secrets resolve under OPENFLARE_CONFIG_ROOT',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    const { model } = renderCompose(fixture.envFile, ['tls'])
    const zone = model.secrets?.cloudflare_zone_api_token
    const dns = model.secrets?.cloudflare_dns_api_token
    assert.equal(zone?.file, join(fixture.configRoot, 'secrets', 'cloudflare_zone_api_token'))
    assert.equal(dns?.file, join(fixture.configRoot, 'secrets', 'cloudflare_dns_api_token'))
    assert.equal(zone?.environment, undefined, 'zone token must not be environment-backed')
    assert.equal(dns?.environment, undefined, 'dns token must not be environment-backed')
  }
)

test(
  'plane database URL is file-backed only, with no env credential pass',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    const { text, model } = renderCompose(fixture.envFile, ['tls'])
    const plane = model.services.plane

    // The file-secret mechanism is the only credential path. The old
    // backward-compat DATABASE_URL env pass for images up to v0.7.4 is gone:
    // this compose file supports only plane images that read the mounted file.
    assert.equal(
      plane.environment?.DATABASE_URL,
      undefined,
      'plane must not receive DATABASE_URL through its environment'
    )
    for (const [key, value] of Object.entries(plane.environment ?? {})) {
      assert.equal(
        String(value).includes('fixture-postgres-password'),
        false,
        `postgres password leaked into plane env key ${key}`
      )
    }
    assert.equal(plane.environment?.DATABASE_URL_FILE, '/run/secrets/database_url')
    assert.ok(
      (plane.secrets ?? []).some((secret) => String(secret.source ?? secret) === 'database_url'),
      'plane must mount the database_url compose secret'
    )

    // File-backed from the config-root secrets directory, never
    // environment-backed, and the assembled URL never enters the render.
    const databaseUrl = model.secrets?.database_url
    assert.equal(databaseUrl?.file, join(fixture.configRoot, 'secrets', 'database_url'))
    assert.equal(databaseUrl?.environment, undefined, 'database_url must not be environment-backed')
    assert.equal(
      text.includes(DATABASE_URL_SENTINEL),
      false,
      'database URL content leaked into the compose model'
    )
    // The raw password still reaches the postgres service environment because
    // the upstream image requires it, but no plane or active-profile service
    // may assemble it into a second database URL.
    assert.equal(
      text.includes('fixture-postgres-password@postgres'),
      false,
      'composite database credential must not appear in the compose model'
    )
  }
)

test(
  'backup-runner reads the Postgres password from a file secret, never PGPASSWORD env',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    const { text, model } = renderCompose(fixture.envFile, ['tls'])
    const runner = model.services['backup-runner']

    assert.equal(runner.environment?.PGPASSWORD, undefined, 'PGPASSWORD must not be in env')
    assert.equal(
      JSON.stringify(runner.environment ?? {}).includes('fixture-postgres-password'),
      false,
      'backup-runner env must not carry the Postgres password'
    )
    assert.equal(runner.environment?.BACKUP_PG_PASSWORD_FILE, '/run/secrets/postgres_password')
    assert.ok(
      (runner.secrets ?? []).some(
        (secret) => String(secret.source ?? secret) === 'postgres_password'
      ),
      'backup-runner must mount the postgres_password compose secret'
    )

    const secret = model.secrets?.postgres_password
    assert.equal(secret?.file, join(fixture.configRoot, 'secrets', 'postgres_password'))
    assert.equal(secret?.environment, undefined, 'postgres_password must not be environment-backed')
    assert.equal(
      text.includes(POSTGRES_PASSWORD_SENTINEL),
      false,
      'postgres password secret content leaked into the compose model'
    )

    const source = parseYaml(readFileSync(composeFile, 'utf8'))
    const sourceSecret = source.secrets.postgres_password
    assert.ok(sourceSecret, 'postgres_password compose secret missing from source')
    assert.match(
      sourceSecret.file,
      /^\$\{OPENFLARE_CONFIG_ROOT:-[^}]*\}\/secrets\/postgres_password$/,
      'postgres_password is file-backed from the config-root secrets directory'
    )
    assert.equal(sourceSecret.environment, undefined)
    const sourceEnv = source.services['backup-runner'].environment ?? {}
    assert.equal(sourceEnv.PGPASSWORD, undefined)
    assert.equal(sourceEnv.BACKUP_PG_PASSWORD_FILE, '/run/secrets/postgres_password')
    assert.ok(
      (source.services['backup-runner'].secrets ?? []).includes('postgres_password'),
      'backup-runner source secrets must include postgres_password'
    )
  }
)

test(
  'GitHub secret files stay disabled behind a zero-byte placeholder by default',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    const { text, model } = renderCompose(fixture.envFile, ['tls'])
    const plane = model.services.plane

    assert.equal(
      plane.environment?.GITHUB_APP_PRIVATE_KEY_FILE,
      '',
      'plane reads the App private key only when gitdeploy is enabled'
    )
    assert.equal(plane.environment?.GITHUB_WEBHOOK_SECRET_FILE, '')
    // Both GitHub secrets stay file-backed. The checked-in zero-byte
    // placeholder is mounted into the plane as well: the plane reads the App
    // key itself for detection preview, push compare and binding checks, so a
    // missing mount must not pass as "not configured".
    for (const name of ['github_app_private_key', 'github_webhook_secret']) {
      const source = model.secrets?.[name]?.file
      assert.ok(source, `${name} compose secret missing`)
      assert.ok(
        source.endsWith(join('scripts', 'install', 'gitdeploy-disabled-empty-secret')),
        `${name} must use the checked-in disabled placeholder by default`
      )
      assert.equal(statSync(source).size, 0, `${name} placeholder must be empty`)
      assert.equal(model.secrets?.[name]?.environment, undefined, `${name} must be file-backed`)
    }
    assert.ok(plane.secrets?.some((secret) => secret.source === 'github_webhook_secret'))
    assert.ok(
      plane.secrets?.some((secret) => secret.source === 'github_app_private_key'),
      'plane must mount the GitHub App private key placeholder'
    )
    assert.equal(text.includes(GITHUB_KEY_SENTINEL), false, 'GitHub key content leaked into config')
    assert.equal(
      text.includes(GITHUB_WEBHOOK_SENTINEL),
      false,
      'GitHub webhook secret content leaked into config'
    )
    assert.equal(
      text.includes(GIT_RUNNER_TOKEN_SENTINEL),
      false,
      'runner token content leaked into config'
    )
    assert.equal(
      model.services['git-runner'],
      undefined,
      'git-runner stays absent without the gitdeploy profile'
    )
    assert.equal(plane.environment?.PLANE_GIT_RUNNER_TOKEN_FILE, '')
    const runnerPlaceholder = model.secrets?.git_runner_token?.file
    assert.ok(runnerPlaceholder, 'git_runner_token compose secret missing')
    assert.ok(
      runnerPlaceholder.endsWith(join('scripts', 'install', 'gitdeploy-disabled-empty-secret'))
    )
    assert.equal(statSync(runnerPlaceholder).size, 0)
    assert.equal(model.secrets?.git_runner_token?.environment, undefined)
  }
)

test(
  'gitdeploy env binds GitHub secrets from the external config root without exposing values',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture({ gitDeploy: true })
    const { text, model } = renderCompose(fixture.envFile, ['tls', 'gitdeploy'])
    const plane = model.services.plane

    assert.equal(
      plane.environment?.GITHUB_APP_PRIVATE_KEY_FILE,
      '/run/secrets/github_app_private_key',
      'plane must be able to read the App key for detection preview and compare'
    )
    assert.equal(
      (plane.secrets ?? []).some(
        (secret) => String(secret.source ?? secret) === 'github_app_private_key'
      ),
      true,
      'plane must mount the GitHub App private key with gitdeploy enabled'
    )
    assert.equal(
      plane.environment?.GITHUB_WEBHOOK_SECRET_FILE,
      '/run/secrets/github_webhook_secret'
    )
    assert.equal(
      model.secrets?.github_app_private_key?.file,
      join(fixture.configRoot, 'secrets', 'github_app_private_key')
    )
    assert.equal(
      model.secrets?.github_webhook_secret?.file,
      join(fixture.configRoot, 'secrets', 'github_webhook_secret')
    )
    assert.equal(model.secrets?.github_app_private_key?.environment, undefined)
    assert.equal(model.secrets?.github_webhook_secret?.environment, undefined)
    assert.equal(text.includes(GITHUB_KEY_SENTINEL), false, 'GitHub key content leaked into config')
    assert.equal(
      text.includes(GITHUB_WEBHOOK_SENTINEL),
      false,
      'GitHub webhook secret content leaked into config'
    )

    assert.equal(
      text.includes(GIT_RUNNER_TOKEN_SENTINEL),
      false,
      'runner token content leaked into config'
    )

    const runner = model.services['git-runner']
    assert.ok(runner, 'git-runner missing from gitdeploy render')
    assert.equal(runner.image, 'ghcr.io/becoolme/openflare-git-runner:v0.19.5')
    assert.equal(runner.ports, undefined, 'git-runner must not be publicly exposed')
    assert.equal(runner.environment?.GIT_RUNNER_TOKEN_FILE, '/run/secrets/git_runner_token')
    assert.equal(plane.environment?.PLANE_GIT_RUNNER_TOKEN_FILE, '/run/secrets/git_runner_token')
    assert.equal(
      model.secrets?.git_runner_token?.file,
      join(fixture.configRoot, 'secrets', 'git_runner_token')
    )
    assert.equal(model.secrets?.git_runner_token?.environment, undefined)
    assert.equal(runner.environment?.GIT_RUNNER_PLANE_URL, 'http://plane:8787')
    assert.equal(
      runner.environment?.GIT_BUILDER_IMAGE,
      'ghcr.io/becoolme/openflare-git-builder:v0.19.5'
    )
    assert.equal(runner.environment?.GIT_RUNNER_WORKER_BASE_DOMAIN, 'example.com')
    assert.equal(runner.environment?.GIT_BUILDER_EGRESS, 'internal')
    assert.equal(runner.environment?.GIT_BUILDER_MEMORY, '512m')
    assert.equal(runner.environment?.GIT_RUNNER_VERIFY_PROBE, 'public')
    assert.equal(
      runner.environment?.GITHUB_APP_PRIVATE_KEY_FILE,
      '/run/secrets/github_app_private_key',
      'the runner reads the GitHub App private key for clone and commit status'
    )
    assert.deepEqual(Object.keys(runner.networks ?? {}), ['gitdeploy'])
    assert.ok(
      (plane.networks ?? {}).gitdeploy !== undefined,
      'plane joins the narrow runner network'
    )
    assert.ok(
      (runner.volumes ?? []).some((volume) => String(volume.source) === '/var/run/docker.sock'),
      'runner keeps the only gitdeploy Docker socket mount'
    )
    assert.ok(
      (runner.volumes ?? []).some(
        (volume) =>
          volume.source === '/var/lib/openflare-gitrunner/workspace' &&
          volume.target === '/var/lib/openflare-gitrunner/workspace'
      ),
      'runner workspace volume missing'
    )
    assert.equal(runner.deploy?.resources?.limits?.pids, 256)
    for (const [name, service] of Object.entries(model.services)) {
      if (name !== 'git-runner') {
        assert.equal(
          (service.volumes ?? []).some((volume) => String(volume.source).includes('docker.sock')),
          false,
          `${name} must not mount the Docker socket in the tls+gitdeploy profile`
        )
      }
    }
  }
)

test('builds profile stays absent from the default render', { skip: skipCompose }, () => {
  const fixture = writeFixture()
  const { text, model } = renderCompose(fixture.envFile, ['tls'])
  for (const name of ['build-registry', 'build-registry-upstream', 'build-runner']) {
    assert.equal(
      model.services[name],
      undefined,
      `${name} must be absent without the builds profile`
    )
  }
  const plane = model.services.plane
  assert.equal(plane.environment?.PLANE_IMAGE_BUILDS, '0', 'image builds default off')
  assert.equal(
    plane.environment?.PLANE_BUILD_RUNNER_TOKEN_FILE,
    '',
    'build-runner token stays unmounted while builds are disabled'
  )
  assert.equal(plane.environment?.PLANE_BUILD_REGISTRY_HOST, '')
  assert.equal(plane.environment?.PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE, '')
  assert.equal(text.includes(BUILD_RUNNER_TOKEN_SENTINEL), false)
  assert.equal(text.includes(BUILD_REGISTRY_SECRET_SENTINEL), false)
})

test(
  'custom build-runner host sources keep the same absolute paths inside the runner',
  { skip: skipCompose },
  () => {
    // Cache-mode BuildKit workers bind-mount `<BUILD_CACHE_ROOT>/state/<id>`
    // through the host engine, which resolves that path on the host. A
    // custom host source must therefore move the in-container root with it,
    // or the daemon is handed a path that only exists inside the runner.
    const fixture = writeFixture({ builds: true })
    const workspace = join(fixture.dir, 'runner-workspace')
    const cache = join(fixture.dir, 'runner-cache')
    writeFileSync(
      fixture.envFile,
      `${readFileSync(fixture.envFile, 'utf8')}OPENFLARE_BUILD_RUNNER_WORKSPACE_SOURCE=${workspace}\nOPENFLARE_BUILD_RUNNER_CACHE_SOURCE=${cache}\n`
    )
    const runner = renderCompose(fixture.envFile, ['tls', 'builds']).model.services['build-runner']
    assert.equal(runner.environment?.BUILD_RUNNER_WORKSPACE_ROOT, workspace)
    assert.equal(runner.environment?.BUILD_CACHE_ROOT, cache)
    for (const path of [workspace, cache]) {
      assert.ok(
        (runner.volumes ?? []).some((volume) => volume.source === path && volume.target === path),
        `${path} is bound at the same absolute path`
      )
    }
  }
)

test(
  'manual containers, standalone and builds compose path renders together',
  { skip: skipCompose },
  (t) => {
    const fixture = writeFixture({ builds: true })
    t.after(() => rmSync(fixture.dir, { recursive: true, force: true }))
    const workspace = join(fixture.dir, 'runner-workspace')
    const cache = join(fixture.dir, 'runner-cache')
    mkdirSync(workspace)
    mkdirSync(cache)
    const caFile = join(fixture.configRoot, 'build-registry-ca.crt')
    writeFileSync(caFile, 'fixture CA bundle\n')
    const overrideFile = join(fixture.dir, 'docker-compose.build-ca.local.yml')
    writeFileSync(
      overrideFile,
      [
        'services:',
        '  plane:',
        '    environment:',
        '      NODE_EXTRA_CA_CERTS: ${BUILD_RUNNER_REGISTRY_CA_FILE}',
        '    volumes:',
        '      - ${BUILD_RUNNER_REGISTRY_CA_FILE}:${BUILD_RUNNER_REGISTRY_CA_FILE}:ro',
        '  build-runner:',
        '    volumes:',
        '      - ${BUILD_RUNNER_REGISTRY_CA_FILE}:${BUILD_RUNNER_REGISTRY_CA_FILE}:ro',
        '',
      ].join('\n')
    )
    const interceptor =
      'cloudflare/proxy-everything@sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608'
    const env = readFileSync(fixture.envFile, 'utf8').replace(
      'PLANE_BUILD_REGISTRY_HOST=registry.example.com',
      'PLANE_BUILD_REGISTRY_HOST=registry.openflare.test:5000'
    )
    writeFileSync(
      fixture.envFile,
      `${env}${[
        'COMPOSE_PROFILES=containers,builds',
        'OPENFLARE_ENABLE_CONTAINERS=1',
        'OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1',
        `OF_CONTAINER_INTERCEPTOR_IMAGE=${interceptor}`,
        'OF_CONTAINER_RUNTIME=runsc',
        'OPENFLARE_TRUST_MODE=single-owner',
        'OF_STANDALONE_RUNTIME=runsc',
        'OF_STANDALONE_ENFORCE_DISK_QUOTA=0',
        'PLANE_BUILD_REGISTRY_HOSTNAME=registry.openflare.test',
        `OPENFLARE_BUILD_RUNNER_WORKSPACE_SOURCE=${workspace}`,
        `OPENFLARE_BUILD_RUNNER_CACHE_SOURCE=${cache}`,
        `BUILD_RUNNER_REGISTRY_CA_FILE=${caFile}`,
        '',
      ].join('\n')}`
    )

    // No --profile arguments: COMPOSE_PROFILES in the env file is part of the
    // documented manual invocation, and the local CA overlay mirrors the
    // containers guide verbatim.
    const { model } = renderCompose(
      fixture.envFile,
      [],
      [containersComposeFile, standaloneComposeFile, overrideFile]
    )
    for (const service of [
      'plane',
      'build-registry',
      'build-runner',
      'of-container-agent',
      'of-container-runner',
    ]) {
      assert.ok(model.services[service], `${service} missing from combined render`)
    }
    assert.equal(model.services.plane.environment?.NODE_EXTRA_CA_CERTS, caFile)
    assert.equal(model.services['build-runner'].environment?.BUILD_RUNNER_REGISTRY_CA_FILE, caFile)
    for (const service of ['plane', 'build-runner']) {
      assert.ok(
        (model.services[service].volumes ?? []).some(
          (volume) => volume.source === caFile && volume.target === caFile && volume.read_only
        ),
        `${service} does not bind the CA at the same absolute path`
      )
    }
    assert.ok(
      (model.services.plane.volumes ?? []).some((volume) => volume.target === '/data/bundles'),
      'the local CA mount must merge with rather than replace the plane volumes'
    )
    assert.ok(
      (model.services['build-runner'].volumes ?? []).some(
        (volume) => volume.target === '/var/run/docker.sock'
      ),
      'the local CA mount must merge with rather than replace the runner volumes'
    )
    assert.deepEqual(model.services['build-registry'].networks?.builds?.aliases, [
      'registry.openflare.test:5000',
      'registry.openflare.test',
    ])
    assert.equal(model.services['cell-init'].environment?.OPENFLARE_ENABLE_CONTAINERS, '1')
    assert.equal(
      model.services['cell-init'].environment?.OPENFLARE_ENABLE_STANDALONE_CONTAINERS,
      '1'
    )
    assert.equal(
      model.services['of-container-runner'].environment?.OPENFLARE_TRUST_MODE,
      'single-owner'
    )
  }
)

test(
  'builds profile starts the registry, auth shim and build-runner from fail-closed secrets',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture({ builds: true })
    const { text, model } = renderCompose(fixture.envFile, ['tls', 'builds'])
    const { configRoot } = fixture

    // Upstream Distribution registry: digest-pinned, unpublished, and only
    // reachable from the shim on the internal two-member network.
    const upstream = model.services['build-registry-upstream']
    assert.ok(upstream, 'build-registry-upstream missing from builds render')
    assert.deepEqual(upstream.profiles, ['builds'])
    assert.equal(
      upstream.image,
      'distribution/distribution:3.0.0@sha256:4ba3adf47f5c866e9a29288c758c5328ef03396cb8f5f6454463655fa8bc83e2'
    )
    assert.equal(upstream.ports, undefined, 'upstream registry must not publish a port')
    assert.deepEqual(Object.keys(upstream.networks ?? {}), ['builds-registry'])
    assert.equal(model.networks?.['builds-registry']?.internal, true)
    assert.ok(
      (upstream.volumes ?? []).some(
        (volume) => volume.source === 'build-registry-data' && volume.target === '/var/lib/registry'
      ),
      'upstream gets the dedicated registry volume'
    )

    // Auth shim: plane-image sidecar with the registry env contract and the
    // registry volume mounted read-only for the quota scan.
    const shim = model.services['build-registry']
    assert.ok(shim, 'build-registry missing from builds render')
    assert.deepEqual(shim.profiles, ['builds'])
    assert.equal(shim.image, 'ghcr.io/becoolme/openflare-plane:v0.19.5')
    assert.deepEqual(shim.entrypoint, ['node', '/app/dist/buildRegistryProxy.js'])
    assert.equal(
      shim.environment?.BUILD_REGISTRY_UPSTREAM_URL,
      'http://build-registry-upstream:5000'
    )
    assert.equal(
      shim.environment?.BUILD_REGISTRY_CREDENTIAL_SECRET_FILE,
      '/run/secrets/build_registry_credential_secret'
    )
    assert.equal(shim.environment?.BUILD_REGISTRY_PLANE_URL, 'http://plane:8787')
    assert.equal(
      shim.depends_on?.plane?.condition,
      'service_healthy',
      'shim waits for the plane revision endpoint'
    )
    assert.equal(shim.environment?.BUILD_REGISTRY_HOSTNAME, 'registry.example.com')
    assert.equal(shim.environment?.BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES, '2147483648')
    assert.equal(
      shim.environment?.BUILD_REGISTRY_TLS_CERT_FILE,
      '/run/secrets/build_registry_tls_cert'
    )
    assert.equal(shim.environment?.BUILD_REGISTRY_ALLOW_INSECURE_HTTP, '0')
    assert.deepEqual(Object.keys(shim.networks ?? {}).sort(), ['builds', 'builds-registry'])
    // In-network clients dial the bare host on 443 (see the compose comment).
    assert.deepEqual(shim.networks?.builds?.aliases, ['registry.example.com', 'build-registry'])
    assert.equal(shim.environment?.BUILD_REGISTRY_ADDITIONAL_LISTEN_PORTS, '443')
    assert.equal(String(shim.sysctls?.['net.ipv4.ip_unprivileged_port_start']), '443')
    const shimMount = (shim.volumes ?? []).find((volume) => volume.target === '/var/lib/registry')
    assert.ok(shimMount, 'shim mounts the registry volume for the quota scan')
    assert.equal(shimMount.source, 'build-registry-data')
    assert.equal(shimMount.read_only, true, 'shim must never write registry storage')
    assert.ok(
      (shim.ports ?? []).some((port) => port.host_ip === '127.0.0.1' && port.published === '5000'),
      'shim published on loopback by default'
    )
    assert.equal(
      (shim.secrets ?? []).some((secret) => String(secret.source ?? secret) === 'database_url'),
      false,
      'shim must not mount the control-plane database credential'
    )
    for (const name of [
      'build_registry_credential_secret',
      'build_registry_tls_cert',
      'build_registry_tls_key',
    ]) {
      assert.ok(
        (shim.secrets ?? []).some((secret) => String(secret.source ?? secret) === name),
        `shim must mount ${name}`
      )
      assert.equal(model.secrets?.[name]?.environment, undefined, `${name} must be file-backed`)
    }
    assert.equal(
      model.secrets?.build_registry_credential_secret?.file,
      join(configRoot, 'secrets', 'build_registry_credential_secret')
    )

    // Build runner: dedicated token, plane on the builds network, and the
    // same-absolute-path workspace/cache binds cache mode depends on.
    const runner = model.services['build-runner']
    assert.ok(runner, 'build-runner missing from builds render')
    assert.deepEqual(runner.profiles, ['builds'])
    assert.equal(runner.image, 'ghcr.io/becoolme/openflare-build-runner:v0.19.5')
    assert.equal(runner.environment?.BUILD_RUNNER_TOKEN_FILE, '/run/secrets/build_runner_token')
    assert.equal(runner.environment?.BUILD_RUNNER_PLANE_URL, 'http://plane:8787')
    assert.equal(runner.environment?.BUILD_RUNNER_ID, 'fixture-builds')
    assert.equal(runner.environment?.BUILD_RUNNER_RUNTIME, 'runsc')
    assert.equal(
      runner.environment?.BUILD_RUNNER_WORKSPACE_ROOT,
      '/var/lib/openflare-buildrunner/workspace'
    )
    assert.equal(runner.environment?.BUILD_CACHE_ROOT, '/var/lib/openflare-buildrunner/cache')
    assert.equal(runner.environment?.BUILD_RUNNER_SHUTDOWN_GRACE_MS, '30000')
    assert.equal(runner.environment?.BUILD_RUNNER_REGISTRY_CA_FILE, '')
    assert.deepEqual(Object.keys(runner.networks ?? {}), ['builds'])
    assert.equal(
      runner.depends_on?.['build-registry']?.condition,
      'service_healthy',
      'runner waits for the registry shim'
    )
    assert.ok(
      (runner.volumes ?? []).some((volume) => String(volume.source).includes('docker.sock')),
      'runner keeps the host engine socket'
    )
    assert.ok(
      (runner.volumes ?? []).some(
        (volume) =>
          volume.source === '/var/lib/openflare-buildrunner/workspace' &&
          volume.target === '/var/lib/openflare-buildrunner/workspace'
      ),
      'workspace bind keeps the same absolute path on both sides'
    )
    assert.ok(
      (runner.volumes ?? []).some(
        (volume) =>
          volume.source === '/var/lib/openflare-buildrunner/cache' &&
          volume.target === '/var/lib/openflare-buildrunner/cache'
      ),
      'cache bind keeps the same absolute path on both sides'
    )
    assert.equal(
      model.secrets?.build_runner_token?.file,
      join(configRoot, 'secrets', 'build_runner_token')
    )

    // The plane joins the builds network and reads its gated settings.
    const plane = model.services.plane
    assert.equal(plane.environment?.PLANE_IMAGE_BUILDS, '1')
    assert.equal(
      plane.environment?.PLANE_BUILD_RUNNER_TOKEN_FILE,
      '/run/secrets/build_runner_token'
    )
    assert.equal(plane.environment?.PLANE_BUILD_REGISTRY_HOST, 'registry.example.com')
    assert.equal(
      plane.environment?.PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET_FILE,
      '/run/secrets/build_registry_credential_secret'
    )
    assert.ok(
      (plane.secrets ?? []).some(
        (secret) =>
          (typeof secret === 'string' ? secret : secret.source) ===
          'build_registry_credential_secret'
      ),
      'plane mounts the shared registry credential secret'
    )
    assert.ok((plane.networks ?? {}).builds !== undefined, 'plane joins the builds network')

    // No secret value may reach the rendered model.
    for (const sentinel of [
      BUILD_RUNNER_TOKEN_SENTINEL,
      BUILD_REGISTRY_SECRET_SENTINEL,
      BUILD_REGISTRY_TLS_CERT_SENTINEL,
      BUILD_REGISTRY_TLS_KEY_SENTINEL,
    ]) {
      assert.equal(text.includes(sentinel), false, 'builds secret content leaked into config')
    }
  }
)

test('builds compose source pins the registry and fails closed on placeholder secrets', () => {
  const source = parseYaml(readFileSync(composeFile, 'utf8'))

  const upstream = source.services['build-registry-upstream']
  assert.ok(upstream, 'build-registry-upstream missing from compose source')
  assert.deepEqual(upstream.profiles, ['builds'])
  assert.match(
    upstream.image,
    /^distribution\/distribution:3\.0\.0@sha256:[0-9a-f]{64}$/,
    'upstream registry must be digest-pinned'
  )
  assert.equal(upstream.ports, undefined)

  const runner = source.services['build-runner']
  assert.deepEqual(runner.profiles, ['builds'])
  assert.equal(runner.environment?.BUILD_RUNNER_RUNTIME, '${BUILD_RUNNER_RUNTIME:-auto}')
  // The runner releases its in-flight lease after BUILD_RUNNER_SHUTDOWN_GRACE_MS
  // (default 30 s); the stop timeout must exceed grace plus release request.
  assert.equal(runner.stop_grace_period, '45s')
  assert.deepEqual(runner.group_add, ['${OF_DOCKER_SOCKET_GID:-999}'])

  for (const name of [
    'build_runner_token',
    'build_registry_credential_secret',
    'build_registry_tls_cert',
    'build_registry_tls_key',
  ]) {
    const secret = source.secrets?.[name]
    assert.ok(secret, `${name} compose secret missing`)
    assert.equal(secret.environment, undefined, `${name} must be file-backed`)
    assert.match(
      secret.file,
      /^\$\{OPENFLARE_[A-Z_]+_SOURCE:-\.\/scripts\/install\/builds-disabled-empty-secret\}$/,
      `${name} must default to the fail-closed empty placeholder`
    )
    assert.equal(statSync(join(root, secret.file.split(':-')[1].replace(/\}$/, ''))).size, 0)
  }
})

test(
  'plane/console keep env-backed secrets and drop Docker provider labels',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    const { model } = renderCompose(fixture.envFile, ['tls'])

    for (const serviceName of ['plane', 'console']) {
      const service = model.services[serviceName]
      const labelKeys = Object.keys(service.labels ?? {})
      assert.equal(
        labelKeys.some((key) => key.startsWith('traefik')),
        false,
        `${serviceName} must not carry traefik labels`
      )
    }

    assert.equal(model.secrets?.plane_admin_token?.environment, 'PLANE_ADMIN_TOKEN')
    assert.equal(model.secrets?.console_auth_password?.environment, 'CONSOLE_AUTH_PASSWORD')
    assert.equal(model.secrets?.plane_admin_token?.file, undefined)
    assert.ok(model.services.plane.secrets?.some((secret) => secret.source === 'plane_admin_token'))
  }
)

test(
  'worker base domain stays aligned through the single WORKERS_DOMAIN variable',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    const { model } = renderCompose(fixture.envFile, ['tls'])
    assert.equal(model.services.plane.environment?.PLANE_DEFAULT_WORKER_DOMAIN, 'example.com')
    assert.equal(model.services['worker-dns'].environment?.WORKERS_DOMAIN, 'example.com')
    assert.equal(
      model.services.plane.environment?.PLANE_RESERVED_WORKER_LABELS,
      'console,api,hooks'
    )
  }
)

test('every service drops all capabilities and forbids privilege escalation', () => {
  // Services that deliberately cannot carry no-new-privileges, with the reason.
  // The base file has no exceptions; overlay-only production services and the
  // dev fixture are checked here so a new service cannot silently skip the
  // hardening anchor.
  const NO_NEW_PRIVILEGES_EXCEPTIONS = {
    'of-container-gateway':
      'the gateway binary relies on a file capability (NET_BIND_SERVICE) in the image',

    'of-container-agent':
      'the unprivileged supervisor gets NET_ADMIN from iptables/nft file capabilities in the image',
    'of-container-runner':
      'the unprivileged runner gets NET_ADMIN from iptables/nft file capabilities in the image',
  }
  const base = parseYaml(readFileSync(composeFile, 'utf8'), { merge: true })
  const anchor = base['x-hardened']
  assert.deepEqual(anchor?.cap_drop, ['ALL'], 'x-hardened anchor must drop ALL capabilities')
  assert.ok(
    (anchor?.security_opt ?? []).some((option) =>
      String(option).replace(/\s+/g, '').toLowerCase().startsWith('no-new-privileges:')
    ),
    'x-hardened anchor must set no-new-privileges'
  )
  const serviceSources = Object.entries(base.services).map(([name, service]) => ({
    name,
    service,
    source: 'docker-compose.all-in-one.yml',
  }))
  const known = new Set(Object.keys(base.services))
  for (const file of [containersComposeFile, standaloneComposeFile, devComposeFile]) {
    const overlay = parseYaml(readFileSync(file, 'utf8'), { merge: true })
    for (const [name, service] of Object.entries(overlay.services ?? {})) {
      if (known.has(name)) continue
      serviceSources.push({ name, service, source: file })
    }
    for (const name of Object.keys(overlay.services ?? {})) known.add(name)
  }
  for (const name of Object.keys(NO_NEW_PRIVILEGES_EXCEPTIONS)) {
    assert.ok(
      NO_NEW_PRIVILEGES_EXCEPTIONS[name].trim().length > 0,
      `${name} no-new-privileges exception needs a reason`
    )
    assert.ok(
      serviceSources.some((entry) => entry.name === name),
      `${name} exception references a missing service`
    )
  }
  const failures = []
  for (const { name, service, source } of serviceSources) {
    const capDrop = Array.isArray(service.cap_drop)
      ? service.cap_drop
      : service.cap_drop === 'ALL'
        ? ['ALL']
        : []
    if (!capDrop.includes('ALL')) failures.push(`${source}:${name}: cap_drop must include ALL`)
    const securityOpt = Array.isArray(service.security_opt)
      ? service.security_opt
      : service.security_opt
        ? [service.security_opt]
        : []
    const noNewPrivileges = securityOpt.some(
      (option) => String(option).replace(/\s+/g, '').toLowerCase() === 'no-new-privileges:true'
    )
    if (!noNewPrivileges && !NO_NEW_PRIVILEGES_EXCEPTIONS[name]) {
      failures.push(`${source}:${name}: missing no-new-privileges:true`)
    }
  }
  assert.deepEqual(failures, [])
})

test('stateless services use a read-only rootfs with a bounded /tmp tmpfs', () => {
  const source = parseYaml(readFileSync(composeFile, 'utf8'), { merge: true })
  // Stateless process roots must set read_only plus a bounded /tmp tmpfs.
  // Services that intentionally keep a writable rootfs are listed with why;
  // a new service must join one of the two lists.
  const stateless = [
    'build-registry',
    'build-registry-upstream',
    'build-runner',
    'cell-controller',
    'cell-router',
    'git-runner',
    'of-host',
    'of-provider',
    'of-sql',
    'of-sql-follower',
    'plane-loopback',
    'redis',
    'silo',
    'storage-init',
    'traefik',
    'worker-dns',
  ]
  const writableRootfs = {
    'cell-init': 'one-shot root bootstrap writes the shared volumes at container start',
    postgres: 'upstream image initializes /run/postgresql and the data directory',
    'silo-init': 'one-shot mc client writes its configuration home',
    updater: 'creates host-path alias symlinks on the container root filesystem',
  }
  // Compose (non-swarm) materializes environment-sourced secrets by copying
  // them into the container filesystem, which a read-only rootfs rejects.
  for (const name of ['backup-runner', 'console', 'plane', 'tls-materializer']) {
    writableRootfs[name] = 'receives environment-sourced compose secrets'
  }
  const known = new Set([...stateless, ...Object.keys(writableRootfs)])
  assert.deepEqual(
    Object.keys(source.services)
      .filter((name) => !known.has(name))
      .sort(),
    [],
    'classify each compose service as stateless or document why its rootfs is writable'
  )
  for (const [name, reason] of Object.entries(writableRootfs)) {
    const service = source.services[name]
    assert.ok(service, `${name} writable-rootfs entry references a missing service`)
    assert.ok(reason.trim().length > 0, `${name} writable-rootfs entry needs a reason`)
    assert.notEqual(service.read_only, true, `${name} is listed writable but sets read_only`)
  }
  for (const name of stateless) {
    const service = source.services[name]
    assert.ok(service, `${name} service missing`)
    assert.equal(service.read_only, true, `${name} must set read_only: true`)
    const tmpfs = Array.isArray(service.tmpfs)
      ? service.tmpfs
      : service.tmpfs
        ? [service.tmpfs]
        : []
    assert.ok(
      tmpfs.some(
        (entry) => /^\/tmp:/.test(String(entry)) && /(^|,)size=\d+[kmg]?($|,)/i.test(String(entry))
      ),
      `${name} must mount a bounded /tmp tmpfs`
    )
  }
})

test(
  'rendered compose model keeps cap_drop and no-new-privileges on every profile service',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture({ gitDeploy: true, builds: true })
    const { model } = renderCompose(fixture.envFile, ['tls', 'update', 'gitdeploy', 'builds'])
    for (const [name, service] of Object.entries(model.services)) {
      assert.deepEqual(service.cap_drop, ['ALL'], `${name} cap_drop`)
      assert.ok(
        (service.security_opt ?? []).some((option) =>
          String(option).startsWith('no-new-privileges:')
        ),
        `${name} missing no-new-privileges`
      )
    }
    // Without swarm, Compose copies environment/content-sourced secrets into
    // the container filesystem and refuses to start a read_only service that
    // consumes one; only file-backed secrets can reach a read-only rootfs.
    for (const [name, service] of Object.entries(model.services)) {
      if (service.read_only !== true) continue
      const copied = (service.secrets ?? [])
        .map((entry) => (typeof entry === 'string' ? entry : entry.source))
        .filter((secret) => {
          const definition = model.secrets?.[secret] ?? {}
          return definition.environment !== undefined || definition.content !== undefined
        })
      assert.deepEqual(copied, [], `${name} is read_only but consumes copied secrets`)
    }
    const stateless = ['cell-router', 'git-runner', 'build-runner', 'traefik']
    for (const name of stateless) {
      const service = model.services[name]
      assert.ok(service, `${name} missing from rendered model`)
      assert.equal(service.read_only, true, `${name} read_only`)
      assert.ok(JSON.stringify(service.tmpfs ?? null).includes('/tmp'), `${name} /tmp tmpfs`)
    }
  }
)

test('every long-running service carries a healthcheck or a documented skip', () => {
  // The updater convergence gate and the e2e strict health gate read Docker
  // health off every long-running service; a missing healthcheck silently
  // degrades the gate to the weak "running" signal. Pin the inventory so a
  // new service without a probe fails here and forces a conscious decision.
  const source = parseYaml(readFileSync(composeFile, 'utf8'))
  const missing = Object.entries(source.services)
    .filter(([, service]) => service.healthcheck === undefined)
    .map(([name]) => name)
    .sort()
  // Documented skips:
  //   cell-init, silo-init, storage-init — one-shot init tasks; their
  //     contract is service_completed_successfully / exit-0, health is
  //     meaningless.
  //   worker-dns — the coredns image is distroless: the server binary is the
  //     only executable inside, so no probe command could exec at all.
  //   build-registry-upstream — the Distribution image is scratch-based (the
  //     registry binary is the only executable inside); the auth shim's
  //     /healthz probes it over HTTP instead.
  assert.deepEqual(missing, [
    'build-registry-upstream',
    'cell-init',
    'silo-init',
    'storage-init',
    'worker-dns',
  ])
})

test('console and git-runner probes match their serving contracts', () => {
  const source = parseYaml(readFileSync(composeFile, 'utf8'))

  // console serves the unauthenticated /console-healthz liveness endpoint on
  // PORT 8788 (apps/console/server/main.mjs); the probe must expect a 2xx.
  const consoleProbe = (source.services.console.healthcheck?.test ?? [])
    .map((part) => String(part))
    .join(' ')
  assert.match(consoleProbe, /127\.0\.0\.1:8788\/console-healthz/)
  assert.match(consoleProbe, /r\.ok/, 'console probe must require a 2xx liveness response')
  assert.equal(source.services.console.environment.PORT, '8788', 'probe port tracks PORT')

  // git-runner's only listener is the HMAC-authenticated catalog API on
  // 0.0.0.0:8791 — no unauthenticated 200 exists by design, so the probe
  // must accept ANY HTTP response (the 401 included) as proof the node
  // event loop still answers. Pin that it never requires r.ok, which the
  // authenticated endpoint could never satisfy.
  const runnerProbe = (source.services['git-runner'].healthcheck?.test ?? [])
    .map((part) => String(part))
    .join(' ')
  assert.match(runnerProbe, /127\.0\.0\.1:8791\/catalog/)
  assert.equal(runnerProbe.includes('r.ok'), false, 'the catalog 401 must still count as alive')
  assert.equal(
    source.services['git-runner'].environment.GIT_RUNNER_CATALOG_PORT,
    '8791',
    'probe port tracks GIT_RUNNER_CATALOG_PORT'
  )
})

test('console receives the updater opt-in signals for its auth-state flag', () => {
  const source = parseYaml(readFileSync(composeFile, 'utf8'))
  const env = source.services.console.environment
  // The URL/token defaults are present on every install, so the console's
  // `updaterConfigured` auth-state field needs the opt-in signals instead:
  // the installer's switch (default off here, so the loopback shell does
  // not poll a sidecar that never runs) and the manual COMPOSE_PROFILES.
  assert.equal(env.OPENFLARE_ENABLE_UPDATER, '${OPENFLARE_ENABLE_UPDATER:-0}')
  assert.equal(env.COMPOSE_PROFILES, '${COMPOSE_PROFILES:-}')
})

test('compose source never interpolates render-time host variables', () => {
  const source = readFileSync(composeFile, 'utf8')
  assert.equal(
    source.includes('${PLANE_API_HOST'),
    false,
    'PLANE_API_HOST is render-time only — no compose interpolation, no api.invalid fallback'
  )
  assert.equal(
    source.includes('${CONSOLE_HOST'),
    false,
    'CONSOLE_HOST is render-time only — no compose interpolation, no localhost fallback'
  )
  assert.equal(source.includes('${OF_TLS_EMAIL'), false, 'ACME email renders into the template')
  assert.equal(
    source.includes('deploy/docker/all-in-one/traefik:/dynamic'),
    false,
    'the raw template source directory must never be mounted'
  )
})

test('compose source declares fail-closed mounts and file-backed secrets', () => {
  // These attributes are asserted on the compose source rather than the
  // rendered model: create_host_path is honored at container-create time
  // across compose v2/v5 but older compose v2 releases do not serialize it
  // back into `config` output (verified against v2.32.4 and v5.1.2).
  const source = parseYaml(readFileSync(composeFile, 'utf8'))
  const volumes = source.services.traefik.volumes
  const byTarget = Object.fromEntries(volumes.map((volume) => [volume.target, volume]))

  for (const target of ['/etc/traefik/traefik.yml', '/dynamic', '/acme-ca']) {
    const mount = byTarget[target]
    assert.ok(mount, `${target} mount missing from compose source`)
    assert.equal(mount.type, 'bind')
    assert.equal(mount.read_only, true)
    assert.equal(mount.bind?.create_host_path, false, `${target} must fail closed when absent`)
  }
  assert.match(
    byTarget['/acme-ca'].source,
    /^\$\{OPENFLARE_CONFIG_ROOT:-[^}]*\}\/acme-ca$/,
    'custom ACME CA dir source is derived from the config root'
  )
  assert.match(
    byTarget['/etc/traefik/traefik.yml'].source,
    /^\$\{OPENFLARE_TRAEFIK_STATIC_CONFIG:-/,
    'static config source is the external host path with a render-safe default'
  )
  assert.match(
    byTarget['/dynamic'].source,
    /^\$\{OPENFLARE_TRAEFIK_DYNAMIC_DIR:-/,
    'dynamic dir source is the external host path with a render-safe default'
  )

  const zone = source.secrets.cloudflare_zone_api_token
  const dns = source.secrets.cloudflare_dns_api_token
  assert.match(
    zone.file,
    /^\$\{OPENFLARE_CONFIG_ROOT:-[^}]*\}\/secrets\/cloudflare_zone_api_token$/
  )
  assert.match(dns.file, /^\$\{OPENFLARE_CONFIG_ROOT:-[^}]*\}\/secrets\/cloudflare_dns_api_token$/)
  assert.equal(zone.environment, undefined)
  assert.equal(dns.environment, undefined)

  // The plane database credential follows the same config-root file-backed
  // contract: the compose source never interpolates POSTGRES_PASSWORD into a
  // plane environment value.
  const databaseUrl = source.secrets.database_url
  assert.ok(databaseUrl, 'database_url compose secret missing from source')
  assert.match(
    databaseUrl.file,
    /^\$\{OPENFLARE_CONFIG_ROOT:-[^}]*\}\/secrets\/database_url$/,
    'database_url is file-backed from the config-root secrets directory'
  )
  assert.equal(databaseUrl.environment, undefined)
  const planeEnv = source.services.plane.environment ?? {}
  // Only the file path may select the credential. The old backward-compat
  // env pass assembled POSTGRES_PASSWORD into a second database URL and is
  // no longer part of the supported image set.
  assert.equal(planeEnv.DATABASE_URL, undefined, 'compose source plane must not set DATABASE_URL')
  assert.equal(
    JSON.stringify(planeEnv).includes('POSTGRES_PASSWORD'),
    false,
    'compose source plane environment must not interpolate POSTGRES_PASSWORD'
  )
  assert.equal(planeEnv.DATABASE_URL_FILE, '/run/secrets/database_url')
  assert.ok(
    (source.services.plane.secrets ?? []).includes('database_url'),
    'plane source secrets must include database_url'
  )

  for (const name of ['github_app_private_key', 'github_webhook_secret']) {
    assert.match(
      source.secrets[name].file,
      /^\$\{OPENFLARE_GITHUB_[A-Z_]+_SOURCE:-\.\/scripts\/install\/gitdeploy-disabled-empty-secret\}$/,
      `${name} must default to the fail-closed empty placeholder and allow an external source override`
    )
    assert.equal(source.secrets[name].environment, undefined)
  }

  assert.ok(
    source.services['git-runner'],
    'git-runner service is wired behind the gitdeploy profile'
  )
  assert.deepEqual(source.services['git-runner'].profiles, ['gitdeploy'])
  for (const [key, expansion] of [
    ['GIT_RUNNER_DNS_SERVERS', '${GIT_RUNNER_DNS_SERVERS:-}'],
    ['GIT_RUNNER_DENY_CIDRS', '${GIT_RUNNER_DENY_CIDRS:-}'],
    ['GIT_RUNNER_NETWORK_IMAGE', '${GIT_RUNNER_NETWORK_IMAGE:-}'],
  ]) {
    assert.equal(
      source.services['git-runner'].environment?.[key],
      expansion,
      `git-runner must receive optional ${key} with empty meaning defaults`
    )
  }
  assert.equal(
    source.services['git-builder'],
    undefined,
    'git-builder is an ephemeral image, never a compose service'
  )
  assert.equal(source.services['docker-socket-proxy'], undefined)
  assert.equal(source.networks.socketproxy, undefined)
  assert.deepEqual(source.services.traefik.command, ['--configFile=/etc/traefik/traefik.yml'])
  assert.match(source.services.traefik.image, /traefik:v3\.7\.20/)
})

test(
  'non-tls render keeps loopback dev mode working without any TLS material',
  { skip: skipCompose },
  () => {
    // No rendered files at all — even the config root is missing — and the
    // default profile still renders: profile-inactive services are pruned
    // before mount/secret resolution.
    const fixture = writeFixture({ withRenderedFiles: false })
    const { text, model } = renderCompose(fixture.envFile)
    assert.equal(model.services.traefik, undefined, 'traefik must be inactive without the profile')
    assert.equal(model.secrets?.cloudflare_zone_api_token, undefined)
    assert.equal(model.secrets?.cloudflare_dns_api_token, undefined)
    for (const [pattern, label] of forbiddenPatterns) {
      assert.equal(pattern.test(text), false, `non-tls render contains ${label}`)
    }

    const plane = model.services.plane
    assert.ok(
      (plane.ports ?? []).some((port) => port.host_ip === '127.0.0.1'),
      'plane loopback bind'
    )
    const consoleService = model.services.console
    assert.ok(
      (consoleService.ports ?? []).some((port) => port.host_ip === '127.0.0.1'),
      'console loopback bind'
    )
    const host = model.services['of-host']
    assert.ok(
      (host.ports ?? []).some((port) => port.host_ip === '127.0.0.1'),
      'ingress loopback bind'
    )
  }
)

test(
  'tls render succeeds even before the rendered files exist (installer pre-validation)',
  { skip: skipCompose },
  () => {
    // `docker compose config` is a pure model render: it must not stat the
    // bind/secret sources, so the installer can statically validate before
    // or after rendering. `compose up` is the fail-closed gate instead.
    const fixture = writeFixture({ withRenderedFiles: false })
    const result = spawnSync(
      'docker',
      [
        'compose',
        '--env-file',
        fixture.envFile,
        '-f',
        composeFile,
        '--profile',
        'tls',
        'config',
        '-q',
      ],
      { encoding: 'utf8' }
    )
    assert.equal(result.status, 0, `config render failed:\n${result.stderr}`)
  }
)

test(
  'tls+update profiles render together with the external-state updater',
  { skip: skipCompose },
  () => {
    const fixture = writeFixture()
    const { model } = renderCompose(fixture.envFile, ['tls', 'update'])
    const updater = model.services.updater
    assert.ok(updater, 'updater missing from update profile render')
    assert.equal(model.secrets?.openflare_updater_token?.environment, 'OPENFLARE_UPDATER_TOKEN')
    // The updater is the only service that may touch the Docker socket. It
    // also receives the external env/config contract at the same absolute
    // path so atomic env-file replacement remains visible.
    assert.ok(
      (updater.volumes ?? []).some((volume) => String(volume.source).includes('docker.sock')),
      'updater keeps its existing docker socket mount'
    )
    assert.equal(updater.environment?.OPENFLARE_ENV_FILE, fixture.envFile)
    assert.equal(updater.environment?.OPENFLARE_CONFIG_ROOT, fixture.configRoot)
    assert.ok(
      (updater.volumes ?? []).some(
        (volume) => volume.source === fixture.configRoot && volume.target === fixture.configRoot
      ),
      'updater mounts config root at the same absolute path'
    )
    assert.equal(
      model.services.traefik.image,
      'traefik:v3.7.20@sha256:8301d6f60957a422f98918aacf2b01482abde3e74ead3719aabdb7c64045fe28'
    )
  }
)

test('redis password never appears in the redis-server command argv', { skip: skipCompose }, () => {
  const fixture = writeFixture()
  const { model } = renderCompose(fixture.envFile, ['tls'])
  const redis = model.services.redis
  assert.ok(redis, 'redis service missing')
  const argv = (redis.command ?? []).map((part) => String(part))
  assert.ok(argv.length >= 3, 'redis command is the entrypoint shell shape')

  // The one true secret value must not survive into ANY argv element. The
  // world-readable /proc/pid/cmdline exposure was the original finding: a
  // `sh -c` wrapper only references the variable name and the conf path —
  // the value itself expands inside the shell, never on a command line.
  for (const part of argv) {
    assert.equal(
      part.includes('fixture-redis-password'),
      false,
      'redis password value leaked into command argv'
    )
    assert.equal(part.includes('--requirepass'), false, 'requirepass must not be an argv flag')
  }

  const script = argv[2]
  // Startup execs redis-server with only the rendered conf path — the exec
  // replaces the shell so this is the process argv for the container's
  // whole lifetime.
  assert.match(script, /exec redis-server \/tmp\/redis\.conf\s*$/)
  // The conf carries every setting the argv form used to pass, as redis
  // config directives: requirepass (valid config directive), appendonly,
  // and the snapshot-disabling empty save rule.
  assert.match(script, /printf 'requirepass %s\\nappendonly yes\\nsave ""\\n'/)
  // Conf is written through umask 077 — 0600, not world-readable inside the
  // container either.
  assert.match(script, /umask 077/)
  // The charset guard fails closed before rendering: installer-managed
  // secrets are [A-Za-z0-9._~-] so a hand-edited value with whitespace,
  // quotes or a newline (config-line injection) can never reach the conf.
  assert.match(script, /\*\[!A-Za-z0-9\._~-\]\*\|''\)/)
  assert.match(script, /exit 1/)
})

test('redis env exposure is the deliberate owner-only tradeoff', { skip: skipCompose }, () => {
  const fixture = writeFixture()
  const { model } = renderCompose(fixture.envFile, ['tls'])
  const redis = model.services.redis
  // Unlike argv, /proc/pid/environ is owner-only — the same accepted
  // upstream-image tradeoff as POSTGRES_PASSWORD. The healthcheck keeps
  // working because redis-cli reads REDISCLI_AUTH, and both variables must
  // interpolate the same value or auth would drift.
  assert.equal(redis.environment?.REDIS_PASSWORD, 'fixture-redis-password')
  assert.equal(redis.environment?.REDISCLI_AUTH, 'fixture-redis-password')
  const healthcheck = (redis.healthcheck?.test ?? []).map((part) => String(part)).join(' ')
  assert.equal(healthcheck.includes('fixture-redis-password'), false, 'healthcheck argv is clean')
  assert.equal(healthcheck.includes('-a'), false, 'healthcheck must not pass -a')
})

test('compose source never passes the redis password as a server argv flag', () => {
  const source = readFileSync(composeFile, 'utf8')
  assert.equal(
    source.includes('--requirepass'),
    false,
    'requirepass as an argv flag is the world-readable-cmdline finding — it must not return'
  )
  const redisSource = parseYaml(source).services.redis
  assert.deepEqual(redisSource.command.slice(0, 2), ['sh', '-c'])
  // The rendered conf must collect every directive the argv form carried.
  const script = redisSource.command[2]
  for (const directive of ['requirepass', 'appendonly yes', 'save ""']) {
    assert.ok(script.includes(directive), `rendered redis.conf is missing ${directive}`)
  }
})

// Short-syntax volume entry → { source, target, readOnly }.
function parseShortVolume(entry) {
  if (typeof entry !== 'string') {
    return { source: entry.source, target: entry.target, readOnly: entry.read_only === true }
  }
  const [source, target, mode = ''] = entry.split(':')
  return { source, target, readOnly: mode.split(',').includes('ro') }
}

test('backup-runner defaults to requiring encryption and maps the explicit opt-out', () => {
  // The runner refuses to write an artifact without an age recipient. Compose
  // must therefore pass an empty recipient list through and default the
  // plaintext override to 0, so an unconfigured stack fails closed instead of
  // silently producing an artifact that carries PLANE_SECRETS_KEY.
  const source = parseYaml(readFileSync(composeFile, 'utf8'))
  const env = source.services['backup-runner'].environment
  assert.equal(env.BACKUP_AGE_RECIPIENTS, '${OPENFLARE_BACKUP_AGE_RECIPIENTS:-}')
  assert.equal(env.BACKUP_ALLOW_PLAINTEXT, '${OPENFLARE_BACKUP_ALLOW_PLAINTEXT:-0}')
  assert.equal(env.BACKUP_PG_DUMP_TIMEOUT_MS, '${OPENFLARE_BACKUP_PG_DUMP_TIMEOUT_MS:-3600000}')
  assert.equal(env.BACKUP_ARCHIVE_TIMEOUT_MS, '${OPENFLARE_BACKUP_ARCHIVE_TIMEOUT_MS:-21600000}')
  assert.equal(env.BACKUP_PG_CONNECT_TIMEOUT_MS, '${OPENFLARE_BACKUP_PG_CONNECT_TIMEOUT_MS:-30000}')
  assert.equal(env.BACKUP_PG_LOCK_TIMEOUT_MS, '${OPENFLARE_BACKUP_PG_LOCK_TIMEOUT_MS:-300000}')
  assert.equal(env.BACKUP_JOB_TIMEOUT_MS, '${OPENFLARE_BACKUP_JOB_TIMEOUT_MS:-28800000}')
})

test('plane mounts the backup-runner artifact volume at PLANE_BACKUP_DIR (read-only)', () => {
  // The console "download" link hits GET /api/v1/backups/:id/download on the
  // plane, which stats `${PLANE_BACKUP_DIR}/<artifact>`. The runner writes
  // artifacts to its own volume; unless the plane mounts that same volume at
  // PLANE_BACKUP_DIR every download is a 409 OF_BACKUP_FILE_MISSING.
  const source = parseYaml(readFileSync(composeFile, 'utf8'))
  const { plane, 'backup-runner': runner } = source.services
  const planeDir = plane.environment.PLANE_BACKUP_DIR
  const runnerDir = runner.environment.BACKUP_DIR
  assert.ok(planeDir, 'plane must set PLANE_BACKUP_DIR')
  assert.ok(runnerDir, 'backup-runner must set BACKUP_DIR')

  const runnerMount = runner.volumes.map(parseShortVolume).find((v) => v.target === runnerDir)
  assert.ok(runnerMount, `backup-runner has no volume mounted at ${runnerDir}`)
  assert.ok(source.volumes[runnerMount.source] !== undefined, 'runner backup volume is named')

  const planeMount = plane.volumes.map(parseShortVolume).find((v) => v.target === planeDir)
  assert.ok(planeMount, `plane has no volume mounted at PLANE_BACKUP_DIR (${planeDir})`)
  assert.equal(planeMount.source, runnerMount.source, 'plane must read the runner’s backup volume')
  assert.equal(planeMount.readOnly, true, 'plane only serves artifacts; the mount stays read-only')
})

test('writeFileAtomic writes content with mode and ownership in one shot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-atomic-write-'))
  const target = join(dir, 'cell-token')
  await writeFileAtomic(target, 'deadbeef\n', {
    mode: 0o600,
    uid: process.getuid(),
    gid: process.getgid(),
  })
  assert.equal(readFileSync(target, 'utf8'), 'deadbeef\n')
  assert.equal(statSync(target).mode & 0o777, 0o600)
  assert.equal(statSync(target).uid, process.getuid())
  // No tmp debris: the rename is the only visible end state.
  assert.deepEqual(readdirSync(dir), ['cell-token'])
})

test('writeOnce never rotates a complete existing file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-write-once-'))
  const target = join(dir, 'of-sql-auth-secret')
  writeFileSync(target, 'original-complete-secret-content-here\n')
  const written = await writeOnce(target, 'original-complete-secret-content-here\n', {
    mode: 0o600,
  })
  assert.equal(written, false, 'a complete file must be left untouched')
  assert.equal(readFileSync(target, 'utf8'), 'original-complete-secret-content-here\n')

  const absent = join(dir, 'cursor-secret')
  const created = await writeOnce(absent, 'fresh-secret\n', { mode: 0o600 })
  assert.equal(created, true)
  assert.equal(readFileSync(absent, 'utf8'), 'fresh-secret\n')
  assert.equal(statSync(absent).mode & 0o777, 0o600)
})

test('writeOnce rewrites a pre-existing zero-byte file (crash recovery self-heals)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-write-once-zero-'))
  for (const name of ['cell-token', 'of-sql-auth-secret', 'render-inputs.json']) {
    const target = join(dir, name)
    writeFileSync(target, '')
    assert.equal(statSync(target).size, 0)
    const content = 'recovered-content-that-is-long-enough\n'
    const written =
      name === 'render-inputs.json'
        ? await writeOnce(target, content, { mode: 0o600, minBytes: 1 })
        : await writeOnce(target, content, { mode: 0o600 })
    assert.equal(written, true, `${name}: zero-byte file must be treated as absent`)
    assert.equal(readFileSync(target, 'utf8'), content)
  }
})

test('writeOnce rewrites truncated files under the byte-length floor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-write-once-truncated-'))
  const target = join(dir, 'of-sql-bookmark-secret')
  const content = `${'a'.repeat(64)}\n` // 65 bytes, the hex-secret shape
  // 64 of 65 bytes: a one-byte truncation is still never a valid credential.
  writeFileSync(target, content.slice(0, -1))
  const written = await writeOnce(target, content, { mode: 0o600 })
  assert.equal(written, true, 'a file shorter than the content floor is rewritten')
  assert.equal(readFileSync(target, 'utf8'), content)

  // Exactly at the floor: plausible complete content, never rotated.
  writeFileSync(target, content)
  const rotated = await writeOnce(target, `${'b'.repeat(64)}\n`, { mode: 0o600 })
  assert.equal(rotated, false)
  assert.equal(readFileSync(target, 'utf8'), content)
})

test('writeOnce minBytes 1 keeps non-empty controller-owned seeds untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-write-once-seed-'))
  const target = join(dir, 'pg-credentials.json')
  // Simulated controller-populated content smaller than the seed: init must
  // not clobber it — after the first pull the file is the controller's.
  writeFileSync(target, '{}')
  const written = await writeOnce(target, '{"vars":{},"secrets":{}}', { mode: 0o600, minBytes: 1 })
  assert.equal(written, false, 'non-empty controller content is never clobbered')
  assert.equal(readFileSync(target, 'utf8'), '{}')
})

test('concurrent atomic writes to one path never expose mixed content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-atomic-race-'))
  const target = join(dir, 'secret')
  const alpha = `${'a'.repeat(4096)}\n`
  const beta = `${'b'.repeat(2048)}\n`
  await Promise.all([
    writeFileAtomic(target, alpha, { mode: 0o600 }),
    writeFileAtomic(target, beta, { mode: 0o600 }),
  ])
  const final = readFileSync(target, 'utf8')
  assert.ok(
    final === alpha || final === beta,
    'final content must be one complete write, never an interleave'
  )
  assert.deepEqual(readdirSync(dir), ['secret'], 'no tmp debris after racing renames')
})

test('writeFileAtomic orders write/fsync/rename/dirsync and leaves no partial state on failure', async () => {
  // Behavioral ordering proof is the race test above; this pins the syscall
  // ordering contract itself against regressions: content is fsynced before
  // the rename, and the directory is fsynced after it.
  const source = readFileSync(
    join(root, 'deploy', 'docker', 'all-in-one', 'atomic-write.mjs'),
    'utf8'
  )
  const bodyStart = source.indexOf('export const writeFileAtomic')
  const bodyEnd = source.indexOf('export const fileUsable')
  assert.ok(bodyStart >= 0 && bodyEnd > bodyStart, 'writeFileAtomic body located')
  const body = source.slice(bodyStart, bodyEnd)
  const writeIdx = body.indexOf('handle.writeFile')
  const syncIdx = body.indexOf('handle.sync()')
  const renameIdx = body.indexOf('rename(tmp, path)')
  const dirsyncIdx = body.indexOf('await fsyncParentDir(path)')
  for (const [label, idx] of [
    ['write', writeIdx],
    ['fsync', syncIdx],
    ['rename', renameIdx],
    ['directory fsync', dirsyncIdx],
  ]) {
    assert.ok(idx >= 0, `atomic-write.mjs is missing its ${label} step`)
  }
  assert.ok(
    writeIdx < syncIdx && syncIdx < renameIdx && renameIdx < dirsyncIdx,
    'write -> fsync -> rename -> directory-fsync ordering must hold'
  )
  assert.match(source, /open\(tmp, 'wx'/, 'tmp creation is exclusive')
  assert.match(source, /\.write-tmp-/, 'tmp files are recognizably transient')

  // Failure before the rename leaves no partial file at the final path and
  // no tmp debris: write into a directory that does not exist.
  const dir = mkdtempSync(join(tmpdir(), 'openflare-atomic-fail-'))
  await assert.rejects(writeFileAtomic(join(dir, 'missing', 'secret'), 'x', { mode: 0o600 }))
  assert.deepEqual(readdirSync(dir), [])
})

test('fileUsable floors and regular-file semantics', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-file-usable-'))
  const target = join(dir, 'cell-token')
  assert.equal(await fileUsable(target, 1), false, 'missing file is never usable')
  writeFileSync(target, 'x'.repeat(64))
  assert.equal(await fileUsable(target, 65), false, 'one byte under the floor is unusable')
  assert.equal(await fileUsable(target, 64), true, 'at the floor exactly is usable')
  truncateSync(target, 0)
  assert.equal(await fileUsable(target, 1), false, 'zero-byte is unusable at any positive floor')
  assert.equal(await fileUsable(dir, 1), false, 'a directory is not a usable secret file')
})
