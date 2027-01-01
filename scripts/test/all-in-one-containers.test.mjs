// Opt-in Containers for the all-in-one install: rendering contract of
// deploy/docker/all-in-one/containers-config.mjs and the shape of
// docker-compose.all-in-one.containers.yml. The compose checks render the
// model with `docker compose config` and skip when Compose is unavailable.
//
//   node --test scripts/test/all-in-one-containers.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseToml } from 'smol-toml'
import {
  CONTAINER_AGENT_DIRS,
  cellIngressEndpoint,
  containersSettings,
  renderContainersCellController,
  renderContainersOfHost,
  renderStandaloneCellController,
  renderStandaloneOfHost,
  STANDALONE_DELIVERY_DIR,
  STANDALONE_GATEWAY_MAP_DIR,
  STANDALONE_NETWORK_INGRESS_DIR,
  STANDALONE_RUNTIME_DIR,
  standaloneSettings,
  validDigestImageReference,
} from '../../deploy/docker/all-in-one/containers-config.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const configDir = join(root, 'deploy', 'docker', 'all-in-one', 'config')
const ofHostTemplate = readFileSync(join(configDir, 'of-host.toml'), 'utf8')
const cellControllerTemplate = readFileSync(join(configDir, 'cell-controller.toml'), 'utf8')

const INTERCEPTOR =
  'cloudflare/proxy-everything@sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608'
const enabledEnv = {
  OPENFLARE_ENABLE_CONTAINERS: '1',
  OF_CONTAINER_INTERCEPTOR_IMAGE: INTERCEPTOR,
}

// Placeholder substitution as init-cell does it, so smol-toml can parse.
function fillPlaceholders(text) {
  // Whole-line placeholders expand to TOML blocks; others are string values.
  return text
    .replace(/^\s*__[A-Z0-9_]+__\s*$/gm, '')
    .replaceAll('__ALLOW_INSECURE_HTTP__', 'true')
    .replaceAll('__SCALE_TO_ZERO_ENABLED__', 'true')
    .replaceAll('__SCALE_TO_ZERO_IDLE_MS__', '600000')
    .replace(/__[A-Z0-9_]+__/g, 'placeholder')
}

test('of-host lets a tenant burst to 2 GiB while the machine has free memory', () => {
  const settings = containersSettings(enabledEnv)
  for (const text of [ofHostTemplate, renderContainersOfHost(ofHostTemplate, settings)]) {
    const { limits } = parseToml(fillPlaceholders(text))
    assert.equal(limits.maxRssBytes, 512 * 1024 ** 2)
    assert.equal(limits.rssBurst.maxBytes, 2 * 1024 ** 3)
    assert.equal(limits.rssBurst.reserveBytes, 512 * 1024 ** 2)
  }
})

test('disabled Containers renders byte-identical configs and endpoint', () => {
  for (const env of [
    {},
    { OPENFLARE_ENABLE_CONTAINERS: '0' },
    { OPENFLARE_ENABLE_CONTAINERS: 'false' },
  ]) {
    // Other keys are ignored while the feature is off, even invalid ones.
    const settings = containersSettings({ ...env, OF_CONTAINER_INTERCEPTOR_IMAGE: 'nope:latest' })
    assert.deepEqual(settings, { enabled: false })
    assert.equal(renderContainersOfHost(ofHostTemplate, settings), ofHostTemplate)
    assert.equal(
      renderContainersCellController(cellControllerTemplate, settings),
      cellControllerTemplate
    )
    assert.equal(cellIngressEndpoint(settings, {}), 'of-host:8080')
  }
})

test('enabled Containers renders the of-host agent keys and gateway ingress', () => {
  const settings = containersSettings(enabledEnv)
  assert.deepEqual(settings, {
    enabled: true,
    image: INTERCEPTOR,
    hostAddr: '172.31.42.1',
    ingressPort: 18080,
  })
  const rendered = parseToml(fillPlaceholders(renderContainersOfHost(ofHostTemplate, settings)))
  assert.equal(rendered.listenAddr, '172.31.42.1:18080')
  assert.equal(rendered.render.containerAgentDir, CONTAINER_AGENT_DIRS.sockets)
  assert.equal(rendered.render.containerAgentDescriptorDir, CONTAINER_AGENT_DIRS.descriptors)
  assert.equal(rendered.render.containerAgentSecretDir, CONTAINER_AGENT_DIRS.secrets)
  assert.equal(rendered.render.containerEgressInterceptorImage, INTERCEPTOR)
  const dirs = [
    rendered.render.containerAgentDir,
    rendered.render.containerAgentDescriptorDir,
    rendered.render.containerAgentSecretDir,
  ]
  assert.equal(new Set(dirs).size, 3, 'agent dirs must be distinct')
  for (const dir of dirs) assert.ok(dir.startsWith('/'), `${dir} must be absolute`)

  const controller = parseToml(
    fillPlaceholders(renderContainersCellController(cellControllerTemplate, settings))
  )
  assert.equal(controller.containers, true, 'containers must be a top-level key')
  assert.equal(cellIngressEndpoint(settings), '172.31.42.1:18080')
})

test('enabled Containers honours a custom gateway and ingress port', () => {
  const settings = containersSettings({
    ...enabledEnv,
    OF_CONTAINERS_HOST_ADDR: '10.77.0.1',
    OF_CONTAINERS_HOST_PORT: '28080',
  })
  assert.equal(cellIngressEndpoint(settings), '10.77.0.1:28080')
  assert.match(
    renderContainersOfHost(ofHostTemplate, settings),
    /^listenAddr = "10\.77\.0\.1:28080"$/m
  )
})

test('enabled Containers fails closed on bad input', () => {
  const bad = [
    [{ OPENFLARE_ENABLE_CONTAINERS: 'yes' }, /0\/1\/true\/false/],
    [{ ...enabledEnv, OF_CONTAINER_INTERCEPTOR_IMAGE: '' }, /digest-pinned/],
    [
      { ...enabledEnv, OF_CONTAINER_INTERCEPTOR_IMAGE: 'cloudflare/proxy-everything:latest' },
      /digest-pinned/,
    ],
    [
      {
        ...enabledEnv,
        OF_CONTAINER_INTERCEPTOR_IMAGE: `x$(id>/tmp/pwn)@sha256:${'a'.repeat(64)}`,
      },
      /digest-pinned/,
    ],
    [
      {
        ...enabledEnv,
        OF_CONTAINER_INTERCEPTOR_IMAGE: `x;id>/tmp/pwn;@sha256:${'a'.repeat(64)}`,
      },
      /digest-pinned/,
    ],
    [{ ...enabledEnv, OF_CONTAINERS_HOST_ADDR: '127.0.0.1' }, /bridge gateway/],
    [{ ...enabledEnv, OF_CONTAINERS_HOST_ADDR: '0.0.0.0' }, /bridge gateway/],
    [{ ...enabledEnv, OF_CONTAINERS_HOST_ADDR: 'of-host' }, /IPv4/],
    [{ ...enabledEnv, OF_CONTAINERS_HOST_PORT: '0' }, /TCP port/],
    [{ ...enabledEnv, OF_CONTAINERS_HOST_PORT: '70000' }, /TCP port/],
  ]
  for (const [env, message] of bad) {
    assert.throws(() => containersSettings(env), message, JSON.stringify(env))
  }
})

test('digest validation mirrors the runtime contract', () => {
  const hex = 'a'.repeat(64)
  for (const ok of [
    `repo@sha256:${hex}`,
    `ghcr.io/org/img@sha256:${hex}`,
    `r.example:5000/img@sha256:${hex}`,
    `localhost:5000/img@sha256:${hex}`,
    `docker.io/library/nginx@sha256:${hex}`,
    `my_repo/img-1.2@sha256:${hex}`,
    `a/b_c-d.e@sha256:${hex}`,
    // 'repo:tag@sha256:...' is what docker inspect/pull print.
    `ghcr.io/org/img:v1@sha256:${hex}`,
    `nginx:1.2@sha256:${hex}`,
    `r.example:5000/org/img:1.0-rc_1@sha256:${hex}`,
  ]) {
    assert.equal(validDigestImageReference(ok), true, ok)
  }
  for (const no of [
    '',
    'repo:latest',
    `@sha256:${hex}`,
    `repo@sha256:${'A'.repeat(64)}`,
    `repo@sha256:${hex.slice(1)}`,
    `repo@sha512:${hex}`,
    `repo@x@sha256:${hex}`,
    `https://r.example/img@sha256:${hex}`,
    `repo @sha256:${hex}`,
    `re"po@sha256:${hex}`,
    `${'r'.repeat(512)}@sha256:${hex}`,
    undefined,
    // Env-file shell metacharacters must never reach a sourced .env file.
    `x$(id>/tmp/pwn)@sha256:${hex}`,
    `x;id>/tmp/pwn;@sha256:${hex}`,
    'x`id`@sha256:' + hex,
    `x|id@sha256:${hex}`,
    `x&id@sha256:${hex}`,
    `x>id@sha256:${hex}`,
    `x<id@sha256:${hex}`,
    `x'id@sha256:${hex}`,
    `x\\id@sha256:${hex}`,
    'x${id}@sha256:' + hex,
    // Docker reference grammar: lowercase components, no empty segments,
    // no leading/trailing separators, numeric in-range registry port only.
    `Repo@sha256:${hex}`,
    `GHCR.IO/org/img@sha256:${hex}`,
    `ghcr.io//org/img@sha256:${hex}`,
    `/ghcr.io/org/img@sha256:${hex}`,
    `ghcr.io/org/img/@sha256:${hex}`,
    `-repo/img@sha256:${hex}`,
    `repo-/img@sha256:${hex}`,
    `r.example:0/img@sha256:${hex}`,
    `r.example:99999/img@sha256:${hex}`,
    `r.example:abc/img@sha256:${hex}`,
    `r.example:/img@sha256:${hex}`,
    `ghcr.io/org/img:@sha256:${hex}`,
    `img:-bad@sha256:${hex}`,
    `img:v1:v2@sha256:${hex}`,
    `img:$(id)@sha256:${hex}`,
    `repo@sha256:${hex}\n`,
    `repo@sha256:${hex}\nINJECTED=1`,
  ]) {
    assert.equal(validDigestImageReference(no), false, String(no))
  }
})

test('rendering refuses templates it cannot place keys into', () => {
  const settings = containersSettings(enabledEnv)
  assert.throws(() => renderContainersOfHost('[render]\n', settings), /listenAddr/)
  assert.throws(
    () => renderContainersOfHost('listenAddr = "0.0.0.0:8080"\n', settings),
    /\[render\]/
  )
  assert.throws(() => renderContainersCellController('[x]\n', settings), /cell_id/)
})

// ---- compose overlay --------------------------------------------------------

const BASE = 'docker-compose.all-in-one.yml'
const OVERLAY = 'docker-compose.all-in-one.containers.yml'

test('Containers platform requirements are written where developers look', () => {
  const overlay = readFileSync(join(root, OVERLAY), 'utf8')
  assert.match(overlay, /Linux Docker host capability/)
  assert.match(overlay, /macOS are not supported/)
  assert.match(overlay, /OF_CONTAINER_ALLOW_RUNC_DEV=1/)
  assert.ok(overlay.includes(INTERCEPTOR), 'overlay header must name the exact interceptor')

  const quickstart = readFileSync(
    join(root, 'docs-site', 'src', 'content', 'docs', 'getting-started', 'quickstart.md'),
    'utf8'
  )
  assert.match(quickstart, /Containers are not part of the macOS loopback path/)
  assert.match(quickstart, /macOS loopback\/dev path/)
  assert.match(quickstart, /NET_ADMIN/)
  assert.match(quickstart, /\/var\/run\/docker\.sock/)
  assert.match(quickstart, /--enable-standalone-containers/)
  assert.ok(
    quickstart.indexOf(':::caution[Containers are not part of the macOS loopback path]') <
      quickstart.indexOf('## Prerequisites'),
    'quickstart warning must appear before the setup steps'
  )

  const manualCompose = readFileSync(
    join(root, 'docs-site', 'src', 'content', 'docs', 'docker', 'manual-compose.md'),
    'utf8'
  )
  assert.match(manualCompose, /Containers overlays are Linux-only/)
  assert.match(manualCompose, /not supported on macOS Docker services/)
  assert.ok(
    manualCompose.indexOf(':::caution[Containers overlays are Linux-only]') <
      manualCompose.indexOf('## Step 4: start the stack'),
    'manual Compose warning must appear before the start command'
  )

  const guide = readFileSync(
    join(root, 'docs-site', 'src', 'content', 'docs', 'guides', 'containers.md'),
    'utf8'
  )
  assert.match(guide, /## Platform constraints before enabling either feature/)
  assert.match(guide, /### Manual Compose overlay on a Linux development host/)
  assert.ok(
    guide.indexOf('## Platform constraints before enabling either feature') <
      guide.indexOf('### Manual Compose overlay on a Linux development host'),
    'containers guide must state platform constraints before manual overlay steps'
  )
  assert.match(guide, /Linux host networking/)
  assert.match(guide, /NET_ADMIN/)
  assert.match(guide, /OF_CONTAINER_ALLOW_RUNC_DEV=1/)
  assert.match(guide, /OF_STANDALONE_RUNTIME=runc/)
  assert.match(guide, /runsc install -- --network=host/)
  assert.ok(guide.includes(INTERCEPTOR), 'guide must name the exact interceptor')
})

const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0
const skipCompose = !hasCompose && 'docker compose unavailable'

function writeEnv(extra = []) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-containers-test-'))
  const configRoot = join(dir, 'config-root')
  mkdirSync(join(configRoot, 'secrets'), { recursive: true })
  for (const name of [
    'cloudflare_zone_api_token',
    'cloudflare_dns_api_token',
    'database_url',
    'postgres_password',
  ]) {
    writeFileSync(join(configRoot, 'secrets', name), 'fixture')
  }
  const staticConfig = join(configRoot, 'config', 'traefik.yml')
  const dynamicDir = join(configRoot, 'config', 'traefik-dynamic')
  mkdirSync(dynamicDir, { recursive: true })
  writeFileSync(staticConfig, '# fixture\n')
  const envFile = join(dir, 'env')
  writeFileSync(
    envFile,
    `${[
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
      'CONSOLE_HOST=console.example.com',
      'OF_TLS_EMAIL=admin@example.com',
      `CF_ZONE_API_TOKEN_SOURCE=${join(configRoot, 'secrets', 'cloudflare_zone_api_token')}`,
      `CF_DNS_API_TOKEN_SOURCE=${join(configRoot, 'secrets', 'cloudflare_dns_api_token')}`,
      `DATABASE_URL_SOURCE=${join(configRoot, 'secrets', 'database_url')}`,
      ...extra,
    ].join('\n')}\n`
  )
  return envFile
}

function composeConfig(envFile, files, profiles) {
  const args = ['compose', '--env-file', envFile]
  for (const file of files) args.push('-f', join(root, file))
  for (const profile of profiles) args.push('--profile', profile)
  args.push('config', '--format', 'json')
  return spawnSync('docker', args, { encoding: 'utf8' })
}

test('default compose model has no Containers services', { skip: skipCompose }, () => {
  const result = composeConfig(writeEnv(), [BASE], ['tls', 'containers'])
  assert.equal(result.status, 0, result.stderr)
  const model = JSON.parse(result.stdout)
  assert.equal(model.services['of-container-agent'], undefined)
  assert.equal(model.services['of-ingress-loopback'], undefined)
  assert.notEqual(model.services['of-host'].network_mode, 'host')
  for (const service of Object.values(model.services)) {
    for (const volume of service.volumes ?? []) {
      assert.notEqual(volume.source, '/var/run/docker.sock', 'no docker.sock by default')
    }
  }
})

test(
  'Containers overlay requires a digest-pinned interceptor and socket gid',
  { skip: skipCompose },
  () => {
    const result = composeConfig(writeEnv(), [BASE, OVERLAY], ['tls', 'containers'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /OF_CONTAINER_INTERCEPTOR_IMAGE|OF_DOCKER_SOCKET_GID/)
  }
)

test(
  'Containers overlay isolates the docker socket and NET_ADMIN to the supervisor',
  { skip: skipCompose },
  () => {
    const envFile = writeEnv([
      'OPENFLARE_ENABLE_CONTAINERS=1',
      `OF_CONTAINER_INTERCEPTOR_IMAGE=${INTERCEPTOR}`,
      'OF_DOCKER_SOCKET_GID=998',
    ])
    const result = composeConfig(envFile, [BASE, OVERLAY], ['tls', 'containers'])
    assert.equal(result.status, 0, result.stderr)
    const model = JSON.parse(result.stdout)
    const agent = model.services['of-container-agent']
    assert.ok(agent, 'supervisor service present')
    assert.equal(agent.network_mode, 'host')
    assert.deepEqual(agent.cap_drop, ['ALL'])
    assert.deepEqual(agent.cap_add, ['NET_ADMIN'])
    assert.deepEqual(agent.group_add, ['998'])
    assert.equal(agent.read_only, true)
    assert.equal(
      (agent.security_opt ?? []).some((o) => o.startsWith('no-new-privileges')),
      false,
      'no-new-privileges would disable the iptables/nft file capabilities'
    )
    assert.equal(agent.environment.OF_CONTAINER_RUNTIME, 'runsc')
    assert.equal(agent.environment.OF_CONTAINER_INTERCEPTOR_IMAGE, INTERCEPTOR)
    const script = agent.command.join('\n')
    assert.match(script, /--policy-runtime "\$\$OF_CONTAINER_RUNTIME"/)
    assert.match(script, /--platform-allowed-digest "\$\$\{OF_CONTAINER_INTERCEPTOR_IMAGE##\*@\}"/)

    for (const [name, service] of Object.entries(model.services)) {
      const hasSocket = (service.volumes ?? []).some((v) => v.source === '/var/run/docker.sock')
      const hasNetAdmin = (service.cap_add ?? []).includes('NET_ADMIN')
      if (name === 'of-container-agent') continue
      // updater/git-runner own their own documented socket mounts behind their
      // profiles; neither is enabled here.
      assert.equal(hasSocket, false, `${name} must not mount the docker socket`)
      assert.equal(hasNetAdmin, false, `${name} must not hold NET_ADMIN`)
    }

    for (const name of ['of-host', 'cell-controller', 'of-provider']) {
      assert.equal(model.services[name].network_mode, 'host', `${name} joins the host netns`)
    }
    assert.deepEqual(model.services['of-host'].ports ?? [], [])
    assert.equal(model.services['plane-loopback'], undefined, 'plane-loopback is retired')
    assert.equal(model.services['cell-init'].environment.OPENFLARE_ENABLE_CONTAINERS, '1')
    const ingressLoopback = model.services['of-ingress-loopback']
    assert.equal(ingressLoopback.network_mode, 'host')
    assert.deepEqual(ingressLoopback.cap_drop, ['ALL'])
    assert.ok((ingressLoopback.security_opt ?? []).some((o) => o.startsWith('no-new-privileges')))
    assert.equal(ingressLoopback.read_only, true)
  }
)

// ---- standalone containers ---------------------------------------------------

const STANDALONE_OVERLAY = 'docker-compose.all-in-one.standalone-containers.yml'

test('disabled Standalone leaves cell-controller.toml byte-identical', () => {
  for (const flag of [undefined, '', '0', 'false']) {
    const env = { ...enabledEnv, OPENFLARE_ENABLE_STANDALONE_CONTAINERS: flag }
    const settings = standaloneSettings(env)
    assert.deepEqual(settings, { enabled: false })
    assert.equal(
      renderStandaloneCellController(cellControllerTemplate, settings),
      cellControllerTemplate
    )
    assert.equal(renderStandaloneOfHost(ofHostTemplate, settings), ofHostTemplate)
  }
})

test('enabled Standalone renders the [standalone] delivery dir', () => {
  const settings = standaloneSettings({
    ...enabledEnv,
    OPENFLARE_ENABLE_STANDALONE_CONTAINERS: '1',
  })
  assert.deepEqual(settings, {
    enabled: true,
    deliveryDir: STANDALONE_DELIVERY_DIR,
    runtimeDir: STANDALONE_RUNTIME_DIR,
    gatewayMapDir: STANDALONE_GATEWAY_MAP_DIR,
    networkIngressDir: STANDALONE_NETWORK_INGRESS_DIR,
    publicTcpDir: '/run/openflare/public-tcp',
    publicTcpStatusDir: '/run/openflare/public-tcp-status',
    publicTcp: null,
  })
  const containers = containersSettings(enabledEnv)
  const text = renderStandaloneCellController(
    renderContainersCellController(cellControllerTemplate, containers),
    settings
  )
  const rendered = parseToml(fillPlaceholders(text))
  assert.equal(rendered.containers, true)
  assert.deepEqual(
    { ...rendered.standalone },
    { dir: '/run/openflare/standalone', volume_backup: true }
  )
  // Every pre-existing table survives untouched.
  const base = parseToml(fillPlaceholders(cellControllerTemplate))
  for (const key of Object.keys(base)) assert.deepEqual(rendered[key], base[key], key)
  assert.throws(
    () => renderStandaloneCellController(text, settings),
    /already contains a \[standalone\] table/
  )
})

test('enabled Standalone renders of-host networkIngressDir', () => {
  const settings = standaloneSettings({
    ...enabledEnv,
    OPENFLARE_ENABLE_STANDALONE_CONTAINERS: '1',
  })
  const containers = renderContainersOfHost(ofHostTemplate, containersSettings(enabledEnv))
  const text = renderStandaloneOfHost(containers, settings)
  const rendered = parseToml(fillPlaceholders(text))
  assert.equal(rendered.render.networkIngressDir, '/run/openflare/network-ingress')
  const before = parseToml(fillPlaceholders(containers))
  assert.deepEqual(
    { ...rendered.render, networkIngressDir: undefined },
    { ...before.render, networkIngressDir: undefined }
  )
  for (const key of Object.keys(before)) {
    if (key !== 'render') assert.deepEqual(rendered[key], before[key], key)
  }
  assert.throws(() => renderStandaloneOfHost(text, settings), /already sets networkIngressDir/)
})

test(
  'Standalone overlay carries shared trust runtime and quota proof',
  { skip: skipCompose },
  () => {
    const result = composeConfig(
      standaloneEnv([
        'OPENFLARE_TRUST_MODE=shared',
        'OF_STANDALONE_RUNTIME=runsc',
        'OF_STANDALONE_ENFORCE_DISK_QUOTA=1',
      ]),
      [BASE, OVERLAY, STANDALONE_OVERLAY],
      ['tls', 'containers']
    )
    assert.equal(result.status, 0, result.stderr)
    const runner = JSON.parse(result.stdout).services['of-container-runner']
    assert.equal(runner.environment.OPENFLARE_TRUST_MODE, 'shared')
    assert.equal(runner.environment.OF_STANDALONE_RUNTIME, 'runsc')
    assert.equal(runner.environment.OF_STANDALONE_ENFORCE_DISK_QUOTA, '1')
  }
)

test('Standalone public TCP is off unless an address is set', () => {
  const containers = containersSettings(enabledEnv)
  const base = { ...enabledEnv, OPENFLARE_ENABLE_STANDALONE_CONTAINERS: '1' }
  for (const address of [undefined, '', '  ', 'off']) {
    const settings = standaloneSettings({ ...base, OF_STANDALONE_PUBLIC_TCP_ADDRESS: address })
    assert.equal(settings.publicTcp, null)
    const text = renderStandaloneCellController(cellControllerTemplate, settings)
    assert.doesNotMatch(text, /public_tcp/)
  }
  const settings = standaloneSettings({ ...base, OF_STANDALONE_PUBLIC_TCP_ADDRESS: '203.0.113.10' })
  assert.deepEqual(settings.publicTcp, {
    address: '203.0.113.10',
    portMin: 20000,
    portMax: 20999,
  })
  const text = renderStandaloneCellController(
    renderContainersCellController(cellControllerTemplate, containers),
    settings
  )
  const rendered = parseToml(fillPlaceholders(text))
  assert.deepEqual(
    { ...rendered.standalone, public_tcp: { ...rendered.standalone.public_tcp } },
    {
      dir: '/run/openflare/standalone',
      volume_backup: true,
      public_tcp: { address: '203.0.113.10', port_min: 20000, port_max: 20999 },
    }
  )
  assert.deepEqual(
    standaloneSettings({
      ...base,
      OF_STANDALONE_PUBLIC_TCP_ADDRESS: 'db.example.com',
      OF_STANDALONE_PUBLIC_TCP_PORTS: '30000-30099',
    }).publicTcp,
    { address: 'db.example.com', portMin: 30000, portMax: 30099 }
  )
  for (const address of ['203.0.113.10:5432', 'http://x', 'a b', '-x.example']) {
    assert.throws(
      () => standaloneSettings({ ...base, OF_STANDALONE_PUBLIC_TCP_ADDRESS: address }),
      /OF_STANDALONE_PUBLIC_TCP_ADDRESS/,
      address
    )
  }
  for (const ports of ['20000', '80-90', '30000-20000', '20000-70000', '20000-30000']) {
    assert.throws(
      () =>
        standaloneSettings({
          ...base,
          OF_STANDALONE_PUBLIC_TCP_ADDRESS: '203.0.113.10',
          OF_STANDALONE_PUBLIC_TCP_PORTS: ports,
        }),
      /OF_STANDALONE_PUBLIC_TCP_PORTS/,
      ports
    )
  }
})

test('Standalone requires Containers and a boolean flag', () => {
  assert.throws(
    () => standaloneSettings({ OPENFLARE_ENABLE_STANDALONE_CONTAINERS: '1' }),
    /requires OPENFLARE_ENABLE_CONTAINERS=1/
  )
  assert.throws(
    () => standaloneSettings({ ...enabledEnv, OPENFLARE_ENABLE_STANDALONE_CONTAINERS: 'yes' }),
    /must be 0\/1\/true\/false/
  )
})

function standaloneEnv(extra = []) {
  return writeEnv([
    'OPENFLARE_ENABLE_CONTAINERS=1',
    'OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1',
    `OF_CONTAINER_INTERCEPTOR_IMAGE=${INTERCEPTOR}`,
    'OF_DOCKER_SOCKET_GID=998',
    ...extra,
  ])
}

test(
  'Standalone overlay confines docker.sock and NET_ADMIN to the agent and runner',
  { skip: skipCompose },
  () => {
    const result = composeConfig(
      standaloneEnv(),
      [BASE, OVERLAY, STANDALONE_OVERLAY],
      ['tls', 'containers']
    )
    assert.equal(result.status, 0, result.stderr)
    const model = JSON.parse(result.stdout)
    const runner = model.services['of-container-runner']
    assert.ok(runner, 'runner service present')
    assert.equal(
      runner.image,
      model.services['of-container-agent'].image,
      'ships in the agent image'
    )
    assert.equal(runner.network_mode, 'host')
    assert.deepEqual(runner.cap_drop, ['ALL'])
    assert.deepEqual(runner.cap_add, ['NET_ADMIN'])
    assert.deepEqual(runner.group_add, ['998'])
    assert.equal(runner.read_only, true)
    assert.equal(
      (runner.security_opt ?? []).some((o) => o.startsWith('no-new-privileges')),
      false,
      'no-new-privileges would disable the iptables/nft file capabilities'
    )
    assert.equal(runner.user, '10001:10001')
    assert.deepEqual(runner.ports ?? [], [], 'runner publishes no host port')
    assert.equal(runner.environment.OF_STANDALONE_RUNTIME, 'runsc')
    assert.equal(runner.environment.OPENFLARE_TRUST_MODE, 'single-owner')
    assert.equal(runner.environment.OF_STANDALONE_ENFORCE_DISK_QUOTA, '0')
    const script = runner.command.join('\n')
    assert.match(script, /exec \/usr\/local\/bin\/of-container-runner/)
    assert.match(script, /--assignment-dir \/run\/openflare\/standalone/)
    assert.match(script, /--runtime-dir \/run\/openflare\/containers/)
    assert.match(script, /--render-inputs-dir \/run\/of\/render-inputs/)
    assert.match(script, /OPENFLARE_TRUST_MODE/)
    assert.match(script, /--allow-runc-single-owner/)
    assert.match(script, /--enforce-disk-quota/)
    assert.match(script, /runc is forbidden in shared trust mode/)
    assert.match(script, /shared trust mode requires enforced disk quotas/)

    const mounts = (name) =>
      Object.fromEntries(
        (model.services[name].volumes ?? []).map((v) => [
          v.target,
          { source: v.source, ro: !!v.read_only },
        ])
      )
    const runnerMounts = mounts('of-container-runner')
    assert.deepEqual(runnerMounts['/run/openflare/standalone'], {
      source: 'cell-standalone',
      ro: false,
    })
    assert.deepEqual(runnerMounts['/run/openflare/containers'], {
      source: 'cell-standalone-sockets',
      ro: false,
    })
    assert.deepEqual(
      runnerMounts['/run/of'],
      { source: 'cell-run', ro: true },
      'render-inputs read-only'
    )
    assert.deepEqual(mounts('of-host')['/run/openflare/containers'], {
      source: 'cell-standalone-sockets',
      ro: true,
    })
    assert.deepEqual(mounts('cell-controller')['/run/openflare/standalone'], {
      source: 'cell-standalone',
      ro: false,
    })
    assert.equal(
      model.services['cell-init'].environment.OPENFLARE_ENABLE_STANDALONE_CONTAINERS,
      '1'
    )
    assert.match(script, /--gateway-map-dir \/run\/openflare\/gateway/)
    assert.deepEqual(runnerMounts['/run/openflare/gateway'], {
      source: 'cell-standalone-gateway',
      ro: false,
    })
    assert.deepEqual(mounts('of-host')['/run/openflare/network-ingress'], {
      source: 'cell-standalone-network-ingress',
      ro: false,
    })

    // Project gateway: host netns, only NET_BIND_SERVICE, read-only views of
    // the map and the ingress sockets, no Docker socket.
    const gateway = model.services['of-container-gateway']
    assert.ok(gateway, 'gateway service present')
    assert.equal(gateway.image, runner.image, 'ships in the agent image')
    assert.equal(gateway.network_mode, 'host')
    assert.deepEqual(gateway.cap_drop, ['ALL'])
    assert.deepEqual(gateway.cap_add, ['NET_BIND_SERVICE'])
    assert.equal(gateway.read_only, true)
    assert.equal(gateway.user, '10001:10001')
    assert.deepEqual(gateway.ports ?? [], [])
    assert.equal(
      (gateway.security_opt ?? []).some((o) => o.startsWith('no-new-privileges')),
      false,
      'no-new-privileges would disable the binary file capability'
    )
    assert.deepEqual(gateway.entrypoint, [
      '/usr/local/bin/of-container-gateway',
      '--map-dir',
      '/run/openflare/gateway',
      '--ingress-dir',
      '/run/openflare/network-ingress',
    ])
    assert.deepEqual(mounts('of-container-gateway'), {
      '/run/openflare/gateway': { source: 'cell-standalone-gateway', ro: true },
      '/run/openflare/network-ingress': {
        source: 'cell-standalone-network-ingress',
        ro: true,
      },
    })

    // Public TCP: the runner writes the map and reads the ingress status;
    // of-tcp-ingress holds no capability at all (pool >= 1024).
    assert.match(script, /--public-tcp-dir \/run\/openflare\/public-tcp/)
    assert.match(
      script,
      /--public-tcp-status-file \/run\/openflare\/public-tcp-status\/public-tcp-status\.json/
    )
    assert.deepEqual(runnerMounts['/run/openflare/public-tcp'], {
      source: 'cell-standalone-public-tcp',
      ro: false,
    })
    assert.deepEqual(runnerMounts['/run/openflare/public-tcp-status'], {
      source: 'cell-standalone-public-tcp-status',
      ro: true,
    })
    const ingress = model.services['of-tcp-ingress']
    assert.ok(ingress, 'tcp ingress service present')
    assert.equal(ingress.image, runner.image, 'ships in the agent image')
    assert.equal(ingress.network_mode, 'host')
    assert.deepEqual(ingress.cap_drop, ['ALL'])
    assert.deepEqual(ingress.cap_add ?? [], [])
    assert.equal(ingress.read_only, true)
    assert.equal(ingress.user, '10001:10001')
    assert.ok((ingress.security_opt ?? []).some((o) => o.startsWith('no-new-privileges')))
    assert.deepEqual(ingress.entrypoint, [
      '/usr/local/bin/of-tcp-ingress',
      '--map-dir',
      '/run/openflare/public-tcp',
      '--status-dir',
      '/run/openflare/public-tcp-status',
    ])
    assert.deepEqual(mounts('of-tcp-ingress'), {
      // Accepted public TCP connections splice to the runner's per-port unix
      // sockets. Without this shared read-only mount the listener reports
      // listening but every upstream connect fails with ENOENT.
      '/run/openflare/containers': { source: 'cell-standalone-sockets', ro: true },
      '/run/openflare/public-tcp': { source: 'cell-standalone-public-tcp', ro: true },
      '/run/openflare/public-tcp-status': {
        source: 'cell-standalone-public-tcp-status',
        ro: false,
      },
    })
    // Off by default: cell-init gets an empty address.
    assert.equal(model.services['cell-init'].environment.OF_STANDALONE_PUBLIC_TCP_ADDRESS, '')
    assert.equal(
      model.services['cell-init'].environment.OF_STANDALONE_PUBLIC_TCP_PORTS,
      '20000-20999'
    )

    for (const [name, service] of Object.entries(model.services)) {
      if (name === 'of-container-agent' || name === 'of-container-runner') continue
      const hasSocket = (service.volumes ?? []).some((v) => v.source === '/var/run/docker.sock')
      assert.equal(hasSocket, false, `${name} must not mount the docker socket`)
      assert.equal(
        (service.cap_add ?? []).includes('NET_ADMIN'),
        false,
        `${name} must not hold NET_ADMIN`
      )
      if (name !== 'of-container-runner') {
        const sockets = (service.volumes ?? []).find((v) => v.source === 'cell-standalone-sockets')
        if (sockets && name !== 'cell-init')
          assert.equal(sockets.read_only, true, `${name} sockets ro`)
      }
    }
  }
)

test('Standalone overlay honours the single-owner runc opt-in', { skip: skipCompose }, () => {
  const result = composeConfig(
    standaloneEnv(['OF_STANDALONE_RUNTIME=runc']),
    [BASE, OVERLAY, STANDALONE_OVERLAY],
    ['tls', 'containers']
  )
  assert.equal(result.status, 0, result.stderr)
  const model = JSON.parse(result.stdout)
  assert.equal(model.services['of-container-runner'].environment.OF_STANDALONE_RUNTIME, 'runc')
})

test('Containers overlay alone has no standalone runner', { skip: skipCompose }, () => {
  const result = composeConfig(standaloneEnv(), [BASE, OVERLAY], ['tls', 'containers'])
  assert.equal(result.status, 0, result.stderr)
  const model = JSON.parse(result.stdout)
  assert.equal(model.services['of-container-runner'], undefined)
  assert.equal(model.services['of-container-gateway'], undefined)
  assert.equal(model.services['of-tcp-ingress'], undefined)
  assert.equal(model.volumes?.['cell-standalone'], undefined)
})
