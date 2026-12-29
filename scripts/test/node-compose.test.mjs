// Structural validation of deploy/docker/node/docker-compose.yml — the
// remote-node half of the multi-server milestone. Renders `docker compose
// config` against fixture env, no containers started. Skips when Docker
// Compose is unavailable.
//
// The invariants pinned here are the operator-facing contracts of
// scripts/install-node.sh: state lives exclusively under
// OPENFLARE_NODE_ROOT, exactly one port is published, secrets ride in
// owner-only env (never argv), and every variable the compose file
// requires is one the installer actually persists — the drift case that
// would otherwise surface as an unbootable node at operator re-up time.
//
//   node --test scripts/test/node-compose.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { NODE_UPGRADE_SERVICES } from '../../apps/updater/lib/nodeUpgrade.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const composeFile = join(root, 'deploy', 'docker', 'node', 'docker-compose.yml')
const installer = readFileSync(join(root, 'scripts', 'install-node.sh'), 'utf8')

const hasCompose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0
const skipCompose = !hasCompose && 'docker compose unavailable'

const NODE_ROOT = '/fixture/node-root-sentinel'
const REDIS_SENTINEL = 'fixture-redis-password-never-in-argv'

function writeFixtureEnv(includeBind = true) {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-node-compose-test-'))
  const envFile = join(dir, 'env')
  // Exactly the contract install-node.sh persists into .env — no more, no
  // less. If this fixture ever needs a variable the installer does not
  // write, the installer is broken for operator re-ups, not the test.
  writeFileSync(
    envFile,
    [
      'OPENFLARE_NODE_ROOT=/fixture/node-root-sentinel',
      ...(includeBind ? ['OF_BIND=192.0.2.10'] : []),
      'OF_PORT=18080',
      `REDIS_PASSWORD=${REDIS_SENTINEL}`,
      'OF_R2_ACCESS_KEY=fixture-r2-access',
      'OF_R2_SECRET_KEY=fixture-r2-secret',
      'OF_R2_BINDING_ACCESS_KEY=fixture-r2-binding-access',
      'OF_R2_BINDING_SECRET_KEY=fixture-r2-binding-secret',
      'OF_CACHE_PURGE_TOKEN=fixture-purge-token',
      'OF_TRAFFIC_ANALYTICS_TOKEN=fixture-traffic-token',
      'OF_R2_BUCKET=of-r2',
      '',
    ].join('\n')
  )
  return envFile
}

function renderCompose(envFile) {
  const result = spawnSync(
    'docker',
    ['compose', '--env-file', envFile, '-f', composeFile, 'config'],
    { encoding: 'utf8' }
  )
  assert.equal(result.status, 0, `config render failed:\n${result.stderr}`)
  return { model: parseYaml(result.stdout), raw: result.stdout }
}

function renderUpdateProfile(envFile) {
  const result = spawnSync(
    'docker',
    ['compose', '--env-file', envFile, '-f', composeFile, '--profile', 'update', 'config'],
    { encoding: 'utf8' }
  )
  assert.equal(result.status, 0, `update profile render failed:\n${result.stderr}`)
  return { model: parseYaml(result.stdout), raw: result.stdout }
}

test(
  'the compose file renders with exactly the env contract install-node.sh persists',
  {
    skip: skipCompose,
  },
  () => {
    const { model } = renderCompose(writeFixtureEnv())
    assert.ok(model.services, 'no services in rendered model')
  }
)

test(
  'exactly the cell services — no control plane, no edge, no dev conveniences',
  {
    skip: skipCompose,
  },
  () => {
    const { model } = renderCompose(writeFixtureEnv())
    assert.deepEqual(
      Object.keys(model.services).sort(),
      ['cell-controller', 'of-host', 'of-provider', 'of-sql', 'redis', 'silo', 'silo-init'].sort()
    )
    for (const absent of [
      'postgres',
      'plane',
      'console',
      'traefik',
      'cell-router',
      'updater',
      'git-runner',
      'worker-dns',
      'cell-init',
      'plane-loopback',
      'of-sql-follower',
    ]) {
      assert.equal(model.services[absent], undefined, `${absent} must not exist on a node`)
    }
  }
)

test('every bind mount source lives under OPENFLARE_NODE_ROOT', { skip: skipCompose }, () => {
  const { model } = renderCompose(writeFixtureEnv())
  for (const [name, service] of Object.entries(model.services)) {
    for (const volume of service.volumes ?? []) {
      if (volume.type !== 'bind') continue
      assert.ok(
        volume.source === NODE_ROOT || volume.source.startsWith(`${NODE_ROOT}/`),
        `${name}: bind mount ${volume.source} escapes the node state root — ` +
          'operator inspection/backup/migration depends on this containment'
      )
    }
  }
})

test(
  'exactly one published port: of-host ingress on the fixture bind, nothing else',
  {
    skip: skipCompose,
  },
  () => {
    const { model } = renderCompose(writeFixtureEnv())
    for (const [name, service] of Object.entries(model.services)) {
      const ports = service.ports ?? []
      if (name === 'of-host') {
        assert.equal(ports.length, 1, 'of-host publishes exactly one port')
        assert.equal(ports[0].host_ip, '192.0.2.10')
        assert.equal(String(ports[0].published), '18080')
        assert.equal(ports[0].target, 8080)
      } else {
        assert.deepEqual(
          ports,
          [],
          `${name} publishes ports — node reachability is the ingress alone, ` +
            'firewalled to the management egress'
        )
      }
    }
  }
)

test(
  'cell-controller and of-provider share the of-host network namespace, others do not',
  {
    skip: skipCompose,
  },
  () => {
    const { model } = renderCompose(writeFixtureEnv())
    for (const name of ['cell-controller', 'of-provider']) {
      assert.equal(
        model.services[name].network_mode,
        'service:of-host',
        `${name}: readyz/loopback plumbing requires the shared netns`
      )
    }
    for (const name of ['of-host', 'of-sql', 'redis', 'silo', 'silo-init']) {
      assert.equal(
        model.services[name].network_mode,
        undefined,
        `${name} must keep its own network namespace`
      )
    }
  }
)

test(
  'node upgrade recreates every shared-netns service after its host',
  {
    skip: skipCompose,
  },
  () => {
    const { model } = renderCompose(writeFixtureEnv())
    for (const [name, service] of Object.entries(model.services)) {
      const shared = /^service:(.+)$/.exec(service.network_mode ?? '')
      if (!shared) continue
      const hostIndex = NODE_UPGRADE_SERVICES.indexOf(shared[1])
      const dependentIndex = NODE_UPGRADE_SERVICES.indexOf(name)
      assert.ok(
        hostIndex >= 0,
        `${name} shares ${shared[1]} netns, which node upgrade never recreates`
      )
      assert.ok(
        dependentIndex > hostIndex,
        `${name} shares ${shared[1]} netns and must be recreated after it`
      )
    }
  }
)

test(
  'of-sql keeps the exact svc alias the d1sql endpoint validator requires',
  {
    skip: skipCompose,
  },
  () => {
    const { model } = renderCompose(writeFixtureEnv())
    const aliases = model.services['of-sql'].networks?.default?.aliases ?? []
    assert.ok(
      aliases.includes('of-sql.openflare.svc'),
      `of-sql aliases ${JSON.stringify(aliases)} — the endpoint validator accepts only ` +
        'loopback or <svc>.<ns>.svc[.cluster.local]'
    )
  }
)

test(
  "cell-controller sees of-host's data read-only at the [objstore] fs root",
  { skip: skipCompose },
  () => {
    // cell-controller.toml [objstore.fs] root = /host-data/objstore, which must be
    // of-host's /data/objstore. Without the mount the controller cannot open
    // the store and disables AE_QUERY on every remote node.
    const toml = readFileSync(
      join(root, 'deploy', 'docker', 'all-in-one', 'config', 'cell-controller.toml'),
      'utf8'
    )
    assert.match(toml, /\[objstore\.fs\]\nroot = "\/host-data\/objstore"/)
    const { model } = renderCompose(writeFixtureEnv())
    const hostData = model.services['of-host'].volumes.find((v) => v.target === '/data')
    const mount = model.services['cell-controller'].volumes.find((v) => v.target === '/host-data')
    assert.ok(mount, 'cell-controller does not mount /host-data')
    assert.equal(mount.source, hostData.source, '/host-data must be of-host /data')
    assert.equal(mount.read_only, true, '/host-data must be read-only')
  }
)

test('config mounts are read-only on every cell service', { skip: skipCompose }, () => {
  const { model } = renderCompose(writeFixtureEnv())
  for (const name of ['of-host', 'cell-controller', 'of-provider', 'of-sql']) {
    const configMount = (model.services[name].volumes ?? []).find((v) => v.target === '/etc/of')
    assert.ok(configMount, `${name} does not mount /etc/of`)
    assert.equal(configMount.read_only, true, `${name}: /etc/of must be read-only`)
  }
})

test(
  'redis password never appears in any container argv or healthcheck',
  {
    skip: skipCompose,
  },
  () => {
    const { model } = renderCompose(writeFixtureEnv())
    for (const [name, service] of Object.entries(model.services)) {
      const argv = [...(service.command ?? []), ...(service.entrypoint ?? [])].map(String).join(' ')
      assert.equal(
        argv.includes(REDIS_SENTINEL),
        false,
        `${name}: redis password in argv is world-readable via /proc/pid/cmdline`
      )
      const healthcheck = (service.healthcheck?.test ?? []).map(String).join(' ')
      assert.equal(
        healthcheck.includes(REDIS_SENTINEL),
        false,
        `${name}: redis password in healthcheck argv`
      )
    }
    // The env exposure is the deliberate owner-only tradeoff (same as the
    // all-in-one): /proc/pid/environ is owner-only, and OF_KVROCKS_URL
    // inlines the password into a redis URL by design.
    const redis = model.services.redis
    assert.equal(redis.environment?.REDIS_PASSWORD, REDIS_SENTINEL)
    assert.match(
      String(model.services['cell-controller'].environment?.OF_KVROCKS_URL),
      new RegExp(`redis://:${REDIS_SENTINEL}@redis:6379`),
      'OF_KVROCKS_URL must inline the password — if this drifts to a file reference the cell loses KV'
    )
  }
)

test('every compose-required variable is persisted or generated by install-node.sh', () => {
  // A `${VAR:?...}` in the compose file means the project refuses to render
  // without it. The installer's .env is the operator's re-up contract — a
  // required variable the installer never writes is a node that breaks on
  // the first operator-run `docker compose up` after a manual edit or
  // upgrade. Extract both sides and diff them.
  const source = readFileSync(composeFile, 'utf8')
  const required = new Set()
  for (const match of source.matchAll(/\$\{([A-Z0-9_]+):\?/g)) {
    required.add(match[1])
  }
  assert.ok(required.size > 0, 'no required variables found — extraction regex broken?')
  for (const name of required) {
    const generated = installer.includes(`env_or_generate ${name}`)
    const persisted =
      installer.includes(`persist_env ${name}`) ||
      new RegExp(`^${name}=`, 'm').test(installer) ||
      installer.includes(`grep -qE '^${name}='`)
    assert.ok(
      generated || persisted,
      `${name} is compose-required but install-node.sh never writes it to .env — ` +
        'operator re-ups would fail with a variable-required error'
    )
  }
})

test('the ingress bind has no wildcard fallback in the compose source', () => {
  const source = readFileSync(composeFile, 'utf8')
  assert.doesNotMatch(
    source,
    /OF_BIND:-0\.0\.0\.0/,
    'a missing OF_BIND must never publish on 0.0.0.0'
  )
  assert.match(source, /\$\{OF_BIND:\?/, 'OF_BIND must be a required interpolation')
})

test(
  'rendering without OF_BIND fails closed instead of publishing the wildcard',
  { skip: skipCompose },
  () => {
    const result = spawnSync(
      'docker',
      ['compose', '--env-file', writeFixtureEnv(false), '-f', composeFile, 'config'],
      { encoding: 'utf8' }
    )
    assert.notEqual(result.status, 0, 'config must refuse to render without OF_BIND')
    assert.match(
      `${result.stdout}\n${result.stderr}`,
      /OF_BIND/,
      'error must name the missing bind'
    )
  }
)

test('the node root default matches between compose interpolation and the installer', () => {
  const source = readFileSync(composeFile, 'utf8')
  assert.match(source, /\$\{OPENFLARE_NODE_ROOT:-\/var\/lib\/openflare-node\}/)
  assert.match(installer, /CONFIG_ROOT='\/var\/lib\/openflare-node'/)
})

test(
  'the opt-in update profile adds only the socket-mounted node updater with no published port',
  { skip: skipCompose },
  () => {
    const envFile = writeFixtureEnv()
    const { model } = renderUpdateProfile(envFile)
    const updater = model.services.updater
    assert.ok(updater, 'update profile must provide the updater service')
    assert.equal(updater.image, 'ghcr.io/becoolme/openflare-updater:v0.20.0')
    assert.deepEqual(updater.ports ?? [], [], 'the node updater must not publish any port')
    assert.deepEqual(updater.profiles, ['update'])
    assert.equal(updater.healthcheck?.disable, true)
    const sources = (updater.volumes ?? []).map((volume) => volume.source)
    assert.ok(sources.includes('/var/run/docker.sock'), 'updater mounts the Docker socket')
    assert.ok(
      sources.includes(NODE_ROOT),
      'updater mounts the node state root at /node for compose and env pin access'
    )
    // The updater learns the stack's compose project from the pinned
    // COMPOSE_PROJECT_NAME; it must not default to its /node mount name.
    const pinnedEnv = writeFixtureEnv()
    writeFileSync(
      pinnedEnv,
      `${readFileSync(pinnedEnv, 'utf8')}COMPOSE_PROJECT_NAME=fixture-node\n`
    )
    const pinned = renderUpdateProfile(pinnedEnv).model
    assert.equal(pinned.name, 'fixture-node')
    assert.equal(pinned.services.updater.environment?.OF_NODE_COMPOSE_PROJECT, 'fixture-node')
    // The default render without the opt-in profile still has no updater.
    const base = renderCompose(envFile).model
    assert.equal(base.services.updater, undefined)
  }
)

test(
  'a private plane CA reaches of-host and cell-controller only as an optional added anchor',
  { skip: skipCompose },
  () => {
    const { model } = renderCompose(writeFixtureEnv())
    for (const service of ['of-host', 'cell-controller']) {
      assert.equal(
        model.services[service].environment?.OF_TLS_EXTRA_CA_FILE,
        '',
        `${service}: an install without --plane-ca keeps the bundled roots only`
      )
    }
    const envFile = writeFixtureEnv()
    writeFileSync(
      envFile,
      readFileSync(envFile, 'utf8') + 'OF_TLS_EXTRA_CA_FILE=/etc/of/plane-ca.pem\n'
    )
    const withCa = renderCompose(envFile).model
    for (const service of ['of-host', 'cell-controller']) {
      assert.equal(
        withCa.services[service].environment?.OF_TLS_EXTRA_CA_FILE,
        '/etc/of/plane-ca.pem'
      )
      const mount = (withCa.services[service].volumes ?? []).find((v) => v.target === '/etc/of')
      assert.equal(
        mount?.source,
        `${NODE_ROOT}/config`,
        `${service}: the CA rides the config mount`
      )
      assert.equal(mount?.read_only, true)
    }
  }
)
