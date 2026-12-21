// Static production-image and compose wiring checks for the unprivileged
// runtime services (issue #1980): cell-router, backup-runner, updater and
// git-runner must not run their Node process as root.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const compose = parseYaml(readFileSync(join(root, 'docker-compose.all-in-one.yml'), 'utf8'))

// Explicit allowlist for images whose final USER is root. The git-builder
// image keeps the base image's root default only because every build container
// is started with an explicit numeric --user; its Dockerfile documents that
// contract inline and its files are never writable by build commands. The
// cell-init/tls-materializer root containers are compose overrides on the
// plane image, not root-final Dockerfiles.
const ROOT_USER_ALLOWLIST = new Map([
  ['apps/git-runner/Dockerfile.builder', 'commented root-default allowlist; runner passes --user'],
])

function finalUser(dockerfilePath) {
  const lines = readFileSync(join(root, dockerfilePath), 'utf8').split('\n')
  let user = null
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^USER\s+(\S+)$/i.exec(line)
    if (match) user = match[1]
  }
  return user
}

function isRootUser(value) {
  if (value === null) return true // image inherits base USER, root for node images
  const [user, group] = String(value).split(':')
  return user === 'root' || user === '0' || group === '0'
}

test('shipped images end as non-root users or carry an explicit commented root allowlist', () => {
  const files = [
    'apps/plane/Dockerfile',
    'apps/console/Dockerfile',
    'apps/updater/Dockerfile',
    'apps/git-runner/Dockerfile.builder',
    'apps/git-runner/Dockerfile',
    'apps/cell-router/Dockerfile',
    'apps/backup-runner/Dockerfile',
    'apps/build-runner/Dockerfile',
  ]
  for (const file of files) {
    const user = finalUser(file)
    const allowlisted = ROOT_USER_ALLOWLIST.get(file)
    if (allowlisted) {
      assert.match(
        readFileSync(join(root, file), 'utf8'),
        /root as its default user/,
        `${file} allowlist must keep its commented root explanation`
      )
      assert.equal(isRootUser(user), true, `${file} no longer needs its root allowlist entry`)
      continue
    }
    assert.ok(user, `${file} must declare a final USER`)
    assert.equal(isRootUser(user), false, `${file} final USER is root: ${user}`)
  }
})

test('compose grants the fixed groups required by the unprivileged services', () => {
  const services = compose.services
  assert.deepEqual(services['cell-router'].group_add, ['10004'])
  assert.equal(services['cell-router'].user, undefined)
  assert.deepEqual(services['backup-runner'].group_add, ['1000'])
  assert.equal(services['backup-runner'].user, undefined)
  assert.ok(services.updater.group_add.includes('${OF_DOCKER_SOCKET_GID:-999}'))
  assert.ok(services.updater.group_add.includes('10002'))
  assert.deepEqual(services['git-runner'].group_add, ['${OF_DOCKER_SOCKET_GID:-999}'])
  for (const name of ['cell-router', 'backup-runner', 'updater', 'git-runner']) {
    const service = services[name]
    assert.notEqual(String(service.user ?? ''), '0:0', `${name} must not force root in compose`)
    assert.notEqual(String(service.user ?? ''), 'root', `${name} must not force root in compose`)
  }
  for (const name of ['backup-runner', 'updater', 'git-runner']) {
    assert.equal(
      services[name].depends_on?.['storage-init']?.condition,
      'service_completed_successfully',
      `${name} must wait for the one-shot storage permission normalizer`
    )
  }
})

test('storage-init is the only root override and normalizes state group 10002', () => {
  const service = compose.services['storage-init']
  assert.ok(service, 'storage-init service missing')
  assert.equal(service.user, '0:0')
  assert.equal(service.network_mode, 'none')
  assert.equal(service.restart, 'no')
  const script = readFileSync(join(root, 'deploy/docker/all-in-one/storage-init.mjs'), 'utf8')
  assert.match(script, /STATE_GID = 10002/)
  assert.match(script, /UPDATER_UID = 1000/)
  assert.match(script, /BACKUP_UID = 10003/)
  assert.match(
    readFileSync(join(root, 'apps/updater/Dockerfile'), 'utf8'),
    /COPY deploy\/docker\/all-in-one\/storage-init\.mjs \.\/lib\/storage-init\.mjs/,
    'updater repair needs the normalizer inside the target updater image'
  )
})

test('storage-init normalizes config, checkout, workspace and volume permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openflare-storage-init-'))
  try {
    const configRoot = join(dir, 'config')
    const checkout = join(dir, 'checkout')
    const workspace = join(dir, 'workspace')
    const state = join(dir, 'state')
    const backups = join(dir, 'backups')
    const assets = join(dir, 'assets')
    const bundles = join(dir, 'bundles')
    const edge = join(dir, 'edge')
    for (const path of [configRoot, checkout, workspace, state, backups, assets, bundles, edge]) {
      mkdirSync(path)
    }
    writeFileSync(join(edge, 'edge-token'), `${'a'.repeat(64)}\n`)
    chmodSync(edge, 0o700)
    chmodSync(join(edge, 'edge-token'), 0o600)
    mkdirSync(join(assets, 'team', 'objects'), { recursive: true })
    const assetObject = join(assets, 'team', 'objects', 'digest')
    writeFileSync(assetObject, 'asset\n', { mode: 0o600 })
    chmodSync(join(assets, 'team'), 0o700)
    chmodSync(join(assets, 'team', 'objects'), 0o700)
    const bundleFile = join(bundles, 'digest')
    writeFileSync(bundleFile, 'bundle\n', { mode: 0o644 })
    mkdirSync(join(configRoot, 'secrets'))
    mkdirSync(join(configRoot, 'config', 'traefik-dynamic'), { recursive: true })
    const envFile = join(configRoot, '.env')
    const secret = join(configRoot, 'secrets', 'database_url')
    const configFile = join(configRoot, 'config', 'traefik.yml')
    writeFileSync(envFile, 'X=1\n')
    writeFileSync(secret, 'secret\n')
    writeFileSync(configFile, 'traefik\n')
    chmodSync(configRoot, 0o700)
    chmodSync(join(configRoot, 'secrets'), 0o700)
    chmodSync(join(configRoot, 'config'), 0o755)
    chmodSync(join(configRoot, 'config', 'traefik-dynamic'), 0o755)
    chmodSync(envFile, 0o600)
    chmodSync(secret, 0o600)
    chmodSync(configFile, 0o600)

    // A minimal git checkout with one tracked file and one untracked secret.
    execFileSync('git', ['init', '-q', checkout])
    writeFileSync(join(checkout, 'tracked.txt'), 'ok\n')
    execFileSync('git', ['-C', checkout, 'add', 'tracked.txt'])
    execFileSync('git', [
      '-C',
      checkout,
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.test',
      'commit',
      '-qm',
      'init',
    ])
    chmodSync(join(checkout, 'tracked.txt'), 0o600)
    writeFileSync(join(checkout, 'untracked.txt'), 'private\n', { mode: 0o600 })

    writeFileSync(join(workspace, 'old.txt'), 'x', { mode: 0o600 })
    writeFileSync(join(state, 'job.json'), '{}', { mode: 0o600 })
    writeFileSync(join(state, 'old-state.json'), '{}', { mode: 0o644 })
    writeFileSync(join(backups, 'artifact.tar.gz'), 'x', { mode: 0o640 })

    const script = join(root, 'deploy', 'docker', 'all-in-one', 'storage-init.mjs')
    execFileSync(process.execPath, [script], {
      env: {
        ...process.env,
        OPENFLARE_STORAGE_INIT_CONFIG_ROOT: configRoot,
        OPENFLARE_STORAGE_INIT_CHECKOUT: checkout,
        OPENFLARE_STORAGE_INIT_WORKSPACE: workspace,
        OPENFLARE_STORAGE_INIT_STATE: state,
        OPENFLARE_STORAGE_INIT_BACKUPS: backups,
        OPENFLARE_STORAGE_INIT_ASSETS: assets,
        OPENFLARE_STORAGE_INIT_BUNDLES: bundles,
        OPENFLARE_STORAGE_INIT_EDGE: edge,
      },
      stdio: 'pipe',
    })
    const mode = (path) => statSync(path).mode & 0o7777
    assert.equal(mode(configRoot), 0o770)
    assert.equal(mode(join(configRoot, 'secrets')), 0o750)
    assert.equal(mode(join(configRoot, 'config')), 0o775)
    assert.equal(mode(join(configRoot, 'config', 'traefik-dynamic')), 0o775)
    assert.equal(mode(envFile), 0o640)
    assert.equal(mode(secret), 0o640)
    assert.equal(mode(configFile), 0o640)
    assert.equal(mode(join(checkout, 'tracked.txt')), 0o660)
    assert.equal(mode(join(checkout, 'untracked.txt')), 0o600)
    assert.equal(mode(workspace), 0o700)
    assert.equal(mode(join(workspace, 'old.txt')), 0o600)
    assert.equal(mode(state), 0o750)
    assert.equal(mode(join(state, 'job.json')), 0o600)
    assert.equal(mode(join(state, 'old-state.json')), 0o640)
    assert.equal(mode(join(backups, 'artifact.tar.gz')), 0o640)
    assert.equal(mode(join(assets, 'team')), 0o2750)
    assert.equal(mode(join(assets, 'team', 'objects')), 0o2750)
    assert.equal(mode(assetObject), 0o640)
    assert.equal(mode(join(bundles)), 0o2755)
    assert.equal(mode(bundleFile), 0o644)
    assert.equal(mode(edge), 0o750)
    assert.equal(mode(join(edge, 'edge-token')), 0o640)
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      assert.equal(statSync(join(state, 'job.json')).uid, 1000)
      assert.equal(statSync(join(backups, 'artifact.tar.gz')).uid, 10003)
      assert.equal(statSync(assets).uid, 1000)
      assert.equal(statSync(bundles).uid, 1000)
      assert.equal(statSync(workspace).uid, 1000)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cell-init writes the edge token for the fixed router group', () => {
  const source = readFileSync(join(root, 'deploy/docker/all-in-one/init-cell.mjs'), 'utf8')
  assert.match(source, /EDGE_TOKEN_GID = 10004/)
  assert.match(source, /chmod\(EDGE_DIR, 0o750\)/)
  assert.match(source, /mode: 0o640,\s*uid: 0,\s*gid: EDGE_TOKEN_GID/)
  assert.match(source, /chown\(edgeTokenPath, 0, EDGE_TOKEN_GID\)/)
})
