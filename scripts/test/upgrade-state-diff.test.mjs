import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertStateConverged,
  collectInstallSnapshot,
  diffComposeModels,
  diffEnvKeys,
  diffInstallSnapshots,
  diffTrees,
  diffVolumeRoots,
  envValuePairs,
  formatFindings,
  makeNormalizer,
  parseEnvAssignments,
  snapshotTree,
} from '../upgrade/state-diff.mjs'
import {
  checkFreshInstallParity,
  composeArgs,
  listProjectVolumes,
  readEnvSources,
  snapshotRunArgs,
} from '../upgrade/fresh-parity.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const stateDiffScript = join(here, '..', 'upgrade', 'state-diff.mjs')

const env = (entries) => new Map(Object.entries(entries))
const kinds = (findings, severity) =>
  findings
    .filter((finding) => !severity || finding.severity === severity)
    .map((finding) => `${finding.surface}:${finding.path}:${finding.kind}`)

const SOURCES = {
  keys: {
    PLANE_ADMIN_TOKEN: { source: 'generated' },
    POSTGRES_PASSWORD: { source: 'required' },
    WORKERS_DNS_PORT: { source: 'default' },
    OPENFLARE_INSTALL_ID: { source: 'installer' },
    OPENFLARE_BUILD_REGISTRY_TOKEN: { source: 'feature', enabledBy: 'OPENFLARE_ENABLE_BUILDS' },
  },
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'state-diff-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('parseEnvAssignments strips quotes, skips comments and keeps the last assignment', () => {
  const values = parseEnvAssignments(
    [
      '# comment',
      'A=1',
      'B="two words"',
      "C='x'",
      'export D=4',
      'A=override',
      'not a line',
      'E=',
    ].join('\n')
  )
  assert.deepEqual(Object.fromEntries(values), {
    A: 'override',
    B: 'two words',
    C: 'x',
    D: '4',
    E: '',
  })
})

test('a generated key an upgrade never backfilled fails (the #2282 shape)', () => {
  const findings = diffEnvKeys({
    upgraded: env({ POSTGRES_PASSWORD: 'p' }),
    fresh: env({ POSTGRES_PASSWORD: 'p', PLANE_ADMIN_TOKEN: 't' }),
    sources: SOURCES,
  })
  assert.deepEqual(kinds(findings, 'fail'), ['env:PLANE_ADMIN_TOKEN:missing'])
})

test('a key no source classifies fails when the candidate ships env-sources.json', () => {
  const findings = diffEnvKeys({
    upgraded: env({}),
    fresh: env({ BRAND_NEW_KEY: 'x' }),
    sources: SOURCES,
  })
  assert.deepEqual(kinds(findings, 'fail'), ['env:BRAND_NEW_KEY:missing'])
  assert.match(findings[0].detail, /not classified/)
})

test('default and installer keys may be absent on an upgraded install', () => {
  const findings = diffEnvKeys({
    upgraded: env({}),
    fresh: env({ WORKERS_DNS_PORT: '53', OPENFLARE_INSTALL_ID: 'abc' }),
    sources: SOURCES,
  })
  assert.deepEqual(kinds(findings, 'fail'), [])
  assert.deepEqual(kinds(findings, 'info'), [
    'env:OPENFLARE_INSTALL_ID:absent-by-contract',
    'env:WORKERS_DNS_PORT:absent-by-contract',
  ])
})

test('feature keys are required only while their feature is on', () => {
  const fresh = env({ OPENFLARE_ENABLE_BUILDS: '1', OPENFLARE_BUILD_REGISTRY_TOKEN: 'tok' })
  const off = diffEnvKeys({
    upgraded: env({ OPENFLARE_ENABLE_BUILDS: '0' }),
    fresh,
    sources: SOURCES,
  })
  assert.deepEqual(kinds(off, 'fail'), [])
  assert.match(off.find((f) => f.path === 'OPENFLARE_BUILD_REGISTRY_TOKEN').detail, /is off/)
  const on = diffEnvKeys({
    upgraded: env({ OPENFLARE_ENABLE_BUILDS: 'true' }),
    fresh,
    sources: SOURCES,
  })
  assert.deepEqual(kinds(on, 'fail'), ['env:OPENFLARE_BUILD_REGISTRY_TOKEN:missing'])
})

test('without env-sources.json missing keys are only reported', () => {
  const findings = diffEnvKeys({ upgraded: env({}), fresh: env({ ANY: '1' }), sources: null })
  assert.deepEqual(kinds(findings, 'fail'), [])
  assert.deepEqual(kinds(findings, 'info'), ['env:ANY:missing'])
})

test('an empty value fails unless the key is generated (operator opt-out)', () => {
  const findings = diffEnvKeys({
    upgraded: env({ POSTGRES_PASSWORD: '', PLANE_ADMIN_TOKEN: '' }),
    fresh: env({ POSTGRES_PASSWORD: 'p', PLANE_ADMIN_TOKEN: 't' }),
    sources: SOURCES,
  })
  assert.deepEqual(kinds(findings, 'fail'), ['env:POSTGRES_PASSWORD:empty'])
  assert.deepEqual(kinds(findings, 'info'), ['env:PLANE_ADMIN_TOKEN:empty'])
})

test('keys only the upgraded install carries are informational', () => {
  const findings = diffEnvKeys({ upgraded: env({ LEGACY: '1' }), fresh: env({}), sources: SOURCES })
  assert.deepEqual(kinds(findings), ['env:LEGACY:extra'])
  assert.equal(findings[0].severity, 'info')
})

test('makeNormalizer replaces longest values first and skips short ones', () => {
  const normalize = makeNormalizer([
    ['/srv/openflare', '${ROOT}'],
    ['/srv/openflare/config', '${CONFIG}'],
    ['443', '${PORT}'],
  ])
  assert.equal(
    normalize('a=/srv/openflare/config b=/srv/openflare c=443'),
    'a=${CONFIG} b=${ROOT} c=443'
  )
  assert.deepEqual(envValuePairs(env({ TOKEN: 'abcdef' })), [['abcdef', '${TOKEN}']])
})

const entry = (overrides = {}) => ({ type: 'file', mode: '0644', gid: 10002, uid: 0, ...overrides })

test('diffTrees fails on missing entries, type, mode, group and content drift', () => {
  const fresh = {
    '.': entry({ type: 'directory', mode: '0770' }),
    secrets: entry({ type: 'directory', mode: '0750' }),
    'secrets/postgres_password': entry({ mode: '0640' }),
    'config/traefik.yml': entry({ digest: 'a' }),
    'config/dynamic': entry({ type: 'directory', mode: '0755' }),
  }
  const upgraded = {
    '.': entry({ type: 'directory', mode: '0700' }),
    secrets: entry({ type: 'directory', mode: '0750', gid: 0 }),
    'config/traefik.yml': entry({ digest: 'b' }),
    'config/dynamic': entry({ mode: '0755' }),
    'legacy.bak': entry(),
  }
  const findings = diffTrees({ upgraded, fresh })
  assert.deepEqual(kinds(findings, 'fail'), [
    'tree:.:mode',
    'tree:config/dynamic:type',
    'tree:config/traefik.yml:content',
    'tree:secrets:group',
    'tree:secrets/postgres_password:missing',
  ])
  assert.deepEqual(kinds(findings, 'info'), ['tree:legacy.bak:extra'])
})

test('diffTrees ignores the owner uid and digests the fresh side did not take', () => {
  const findings = diffTrees({
    upgraded: { a: entry({ uid: 1000, digest: 'x' }), b: entry({ digest: null }) },
    fresh: { a: entry({ uid: 0, digest: 'x' }), b: entry() },
  })
  assert.deepEqual(findings, [])
})

const model = (services) => ({ services })

test('diffComposeModels fails on a fresh env value the upgrade leaves empty or unset', () => {
  const findings = diffComposeModels({
    upgraded: model({
      plane: { image: 'p:1', environment: { A: '', C: 'same' } },
    }),
    fresh: model({
      plane: { image: 'p:1', environment: { A: 'set', B: 'set', C: 'other', D: '' } },
    }),
  })
  assert.deepEqual(kinds(findings, 'fail'), [
    'compose:plane.environment.A:empty-env',
    'compose:plane.environment.B:missing-env',
  ])
})

test('diffComposeModels accepts list-form environment entries', () => {
  const findings = diffComposeModels({
    upgraded: model({ plane: { environment: ['A=1', 'B'] } }),
    fresh: model({ plane: { environment: ['A=2', 'B=3'] } }),
  })
  assert.deepEqual(kinds(findings, 'fail'), ['compose:plane.environment.B:empty-env'])
})

test('diffComposeModels fails on missing services, images, secrets and mounts', () => {
  const findings = diffComposeModels({
    upgraded: model({
      plane: {
        image: 'p:1',
        secrets: [{ source: 'database_url' }],
        volumes: [{ target: '/data' }],
      },
      legacy: { image: 'l:1' },
    }),
    fresh: model({
      plane: {
        image: 'p:2',
        secrets: [{ source: 'database_url' }, 'plane_admin_token'],
        volumes: [{ target: '/data' }, 'assets:/data/assets:rw'],
      },
      updater: { image: 'u:2' },
    }),
  })
  assert.deepEqual(kinds(findings, 'fail'), [
    'compose:plane.image:image',
    'compose:plane.secrets.plane_admin_token:missing-secret',
    'compose:plane.volumes./data/assets:missing-mount',
    'compose:updater:missing-service',
  ])
  assert.deepEqual(kinds(findings, 'info'), ['compose:legacy:extra-service'])
})

test('diffVolumeRoots fails on missing volumes and ownership drift', () => {
  const root = { uid: 1000, gid: 10002, mode: '0770' }
  const findings = diffVolumeRoots({
    upgraded: { 'updater-state': { ...root, uid: 0, mode: '0755' }, 'extra-volume': root },
    fresh: { 'updater-state': root, 'backup-data': root },
  })
  assert.deepEqual(kinds(findings, 'fail'), [
    'volumes:backup-data:missing',
    'volumes:updater-state.uid:ownership',
    'volumes:updater-state.mode:ownership',
  ])
})

function writeInstall(root, { envText, traefik, secretMode = 0o600 }) {
  const config = join(root, 'config')
  mkdirSync(join(config, 'config'), { recursive: true })
  mkdirSync(join(config, 'secrets'), { recursive: true })
  writeFileSync(join(config, '.env'), envText, { mode: 0o600 })
  writeFileSync(join(config, 'config', 'traefik.yml'), traefik, { mode: 0o644 })
  writeFileSync(join(config, 'secrets', 'plane_admin_token'), 'secret-value-123\n', {
    mode: secretMode,
  })
  chmodSync(join(config, 'secrets', 'plane_admin_token'), secretMode)
  mkdirSync(join(root, 'volumes', 'updater-state'), { recursive: true })
}

test('collectInstallSnapshot records presence, never env or secret values', (t) => {
  const root = tempDir(t)
  writeInstall(root, {
    envText: 'PLANE_ADMIN_TOKEN=secret-value-123\nEMPTY=\nOPENFLARE_ENABLE_BUILDS=" True "\n',
    traefik: 'token: secret-value-123\n',
  })
  const snapshot = collectInstallSnapshot(root)
  assert.deepEqual(snapshot.env, {
    PLANE_ADMIN_TOKEN: 'set',
    EMPTY: '',
    OPENFLARE_ENABLE_BUILDS: 'true',
  })
  assert.equal(typeof snapshot.tree['config/traefik.yml'].digest, 'string')
  assert.equal(snapshot.tree['secrets/plane_admin_token'].digest, undefined)
  assert.equal(snapshot.tree['secrets/plane_admin_token'].mode, '0600')
  assert.ok(snapshot.volumes['updater-state'])
  assert.doesNotMatch(JSON.stringify(snapshot), /secret-value-123/)
})

test('feature gates survive the snapshot: an enabled feature missing its key fails', (t) => {
  const snapshotOf = (envText) => {
    const root = tempDir(t)
    writeInstall(root, { envText, traefik: 'entryPoints: {}\n' })
    return collectInstallSnapshot(root)
  }
  const fresh = snapshotOf(
    'POSTGRES_PASSWORD=pw-value-1\nOPENFLARE_ENABLE_BUILDS=1\nOPENFLARE_BUILD_REGISTRY_TOKEN=tok-value-1\n'
  )
  const envFails = (upgradedEnv) =>
    kinds(
      diffInstallSnapshots({ upgraded: snapshotOf(upgradedEnv), fresh, sources: SOURCES }),
      'fail'
    ).filter((kind) => kind.startsWith('env:'))
  assert.deepEqual(envFails('POSTGRES_PASSWORD=pw-value-2\nOPENFLARE_ENABLE_BUILDS=true\n'), [
    'env:OPENFLARE_BUILD_REGISTRY_TOKEN:missing',
  ])
  assert.deepEqual(envFails('POSTGRES_PASSWORD=pw-value-2\nOPENFLARE_ENABLE_BUILDS=off\n'), [])
})

test('rendered config that differs only in env values compares equal', (t) => {
  const a = join(tempDir(t), 'a')
  const b = join(tempDir(t), 'b')
  writeInstall(a, {
    envText: 'TOKEN=aaaaaaaa\nROOT=/one/root\n',
    traefik: 'x: aaaaaaaa /one/root\n',
  })
  writeInstall(b, {
    envText: 'TOKEN=bbbbbbbb\nROOT=/two/root\n',
    traefik: 'x: bbbbbbbb /two/root\n',
  })
  const findings = diffInstallSnapshots({
    upgraded: collectInstallSnapshot(a),
    fresh: collectInstallSnapshot(b),
    sources: null,
  })
  assert.deepEqual(kinds(findings, 'fail'), [])
})

test('a hand-edited rendered config and a loosened secret mode are caught end to end', (t) => {
  const a = join(tempDir(t), 'a')
  const b = join(tempDir(t), 'b')
  writeInstall(a, {
    envText: 'TOKEN=aaaaaaaa\n',
    traefik: 'x: aaaaaaaa\nstale: true\n',
    secretMode: 0o644,
  })
  writeInstall(b, { envText: 'TOKEN=bbbbbbbb\n', traefik: 'x: bbbbbbbb\n' })
  const findings = diffInstallSnapshots({
    upgraded: collectInstallSnapshot(a),
    fresh: collectInstallSnapshot(b),
    sources: null,
  })
  assert.deepEqual(kinds(findings, 'fail'), [
    'tree:config/traefik.yml:content',
    'tree:secrets/plane_admin_token:mode',
  ])
  assert.throws(
    () => assertStateConverged(findings, 'upgraded'),
    (error) => {
      assert.match(
        error.message,
        /upgraded differs from a fresh install of the candidate in 2 place/
      )
      assert.match(error.message, /\[fail\] tree secrets\/plane_admin_token: mode \(0644/)
      return true
    }
  )
})

test('snapshotTree does not follow symlinks and tolerates a missing root', (t) => {
  const root = tempDir(t)
  writeFileSync(join(root, 'target'), 'x')
  execFileSync('ln', ['-s', 'target', join(root, 'link')])
  const snapshot = snapshotTree(root)
  assert.equal(snapshot.link.type, 'symlink')
  assert.deepEqual(snapshotTree(join(root, 'absent')), {})
})

test('assertStateConverged passes with only informational findings', () => {
  const findings = [{ surface: 'env', path: 'X', kind: 'extra', severity: 'info' }]
  assert.deepEqual(assertStateConverged(findings), { ok: true, info: 1 })
  assert.equal(formatFindings(findings, { severity: 'fail' }), '')
  assert.equal(formatFindings(findings), '  [info] env X: extra')
})

test('the snapshot CLI prints both installs as JSON and rejects bad usage', (t) => {
  const root = tempDir(t)
  writeInstall(join(root, 'up'), { envText: 'A=valuevalue\n', traefik: 'a\n' })
  writeInstall(join(root, 'fresh'), { envText: 'A=valuevalue\n', traefik: 'a\n' })
  const output = JSON.parse(
    execFileSync('node', [stateDiffScript, 'snapshot', join(root, 'up'), join(root, 'fresh')], {
      encoding: 'utf8',
    })
  )
  assert.deepEqual(Object.keys(output), ['upgraded', 'fresh'])
  assert.deepEqual(output.upgraded.env, { A: 'set' })
  assert.throws(
    () => execFileSync('node', [stateDiffScript, 'nope'], { stdio: 'pipe' }),
    /usage: state-diff.mjs snapshot/
  )
})

test('readEnvSources reads env-sources.json from a checkout and returns null without one', () => {
  const sources = readEnvSources(join(here, '..', '..'))
  assert.ok(sources?.keys && Object.keys(sources.keys).length > 0)
  assert.equal(readEnvSources(join(here, 'no-such-checkout')), null)
})

test('composeArgs and snapshotRunArgs mount everything read-only with no network', () => {
  assert.deepEqual(composeArgs({ project: 'p-fresh', directory: '/c', envFile: '/c/.env' }), [
    'compose',
    '--project-name',
    'p-fresh',
    '--project-directory',
    '/c',
    '--env-file',
    '/c/.env',
    '-f',
    '/c/docker-compose.all-in-one.yml',
  ])
  const args = snapshotRunArgs({
    image: 'updater:v1',
    scriptsDir: '/h',
    upgradedConfigRoot: '/r/config',
    freshConfigRoot: '/r/fresh/config',
    upgradedVolumes: [{ name: 'p_updater-state', composeName: 'updater-state' }],
    freshVolumes: [{ name: 'p-fresh_updater-state', composeName: 'updater-state' }],
  })
  assert.deepEqual(args.slice(0, 7), [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--entrypoint',
  ])
  const mounts = args.filter((_, index) => args[index - 1] === '-v')
  assert.deepEqual(mounts, [
    '/h:/harness:ro',
    '/r/config:/snapshot/upgraded/config:ro',
    '/r/fresh/config:/snapshot/fresh/config:ro',
    'p_updater-state:/snapshot/upgraded/volumes/updater-state:ro',
    'p-fresh_updater-state:/snapshot/fresh/volumes/updater-state:ro',
  ])
  assert.deepEqual(args.slice(-5), [
    'updater:v1',
    '/harness/state-diff.mjs',
    'snapshot',
    '/snapshot/upgraded',
    '/snapshot/fresh',
  ])
})

test('listProjectVolumes keys volumes by compose name and drops unsafe names', () => {
  const run = (command, args) => {
    if (args[1] === 'ls') return 'p_b\np_a\np_bad\n'
    const name = args.at(-1)
    return { p_a: 'alpha\n', p_b: 'beta\n', p_bad: '../escape\n' }[name]
  }
  assert.deepEqual(listProjectVolumes(run, 'p'), [
    { name: 'p_a', composeName: 'alpha' },
    { name: 'p_b', composeName: 'beta' },
  ])
})

function fakeDocker({ snapshots, failOn } = {}) {
  const calls = []
  const run = (command, args) => {
    calls.push([command, ...args])
    const joined = args.join(' ')
    if (failOn && joined.includes(failOn)) throw new Error(`boom: ${failOn}`)
    if (command === 'node') return ''
    if (args[0] === 'volume' && args[1] === 'ls') {
      return joined.includes('project=up-fresh') ? 'up-fresh_updater-state\n' : 'up_updater-state\n'
    }
    if (args[0] === 'volume' && args[1] === 'inspect') return 'updater-state\n'
    if (args.includes('config')) {
      return JSON.stringify({
        services: { 'storage-init': { image: 'updater:v2', environment: { A: '1' } } },
      })
    }
    if (args[0] === 'run') return JSON.stringify(snapshots)
    return ''
  }
  return { run, calls }
}

const snapshotOf = (tree) => ({
  env: { PLANE_ADMIN_TOKEN: 'set' },
  tree,
  volumes: { 'updater-state': { uid: 1000, gid: 10002, mode: '0770' } },
})

function parityArgs(t, docker, overrides = {}) {
  return {
    run: docker.run,
    root: tempDir(t),
    candidateDir: '/candidate',
    candidateVersion: 'v2.0.0',
    materializeEnv: ({ configRoot }) => mkdirSync(configRoot, { recursive: true }),
    upgraded: { project: 'up', composeArgs: ['compose', '-f', 'up.yml'], configRoot: '/r/config' },
    profiles: ['update'],
    ...overrides,
  }
}

test('checkFreshInstallParity renders, snapshots, passes and always removes the reference', (t) => {
  const tree = { '.': entry({ type: 'directory', mode: '0770' }) }
  const docker = fakeDocker({ snapshots: { upgraded: snapshotOf(tree), fresh: snapshotOf(tree) } })
  const logs = []
  const result = checkFreshInstallParity(parityArgs(t, docker, { log: (line) => logs.push(line) }))
  assert.equal(result.ok, true)
  const commands = docker.calls.map((call) => call.join(' '))
  assert.ok(commands[0].startsWith('node /candidate/scripts/all-in-one-reconcile.mjs'))
  assert.ok(
    commands.some(
      (c) =>
        c.includes('--project-name up-fresh') &&
        c.includes('run --rm --no-deps -e OPENFLARE_STORAGE_INIT_JOURNALD= storage-init')
    )
  )
  assert.ok(commands.some((c) => c.includes('up.yml --profile update config --format json')))
  assert.ok(commands.some((c) => c.includes('updater:v2 /harness/state-diff.mjs snapshot')))
  assert.ok(commands.at(-1).endsWith('down -v --remove-orphans'))
})

test('checkFreshInstallParity fails on drift and still tears the reference down', (t) => {
  const docker = fakeDocker({
    snapshots: {
      upgraded: snapshotOf({ '.': entry({ type: 'directory', mode: '0700' }) }),
      fresh: snapshotOf({ '.': entry({ type: 'directory', mode: '0770' }) }),
    },
  })
  assert.throws(() => checkFreshInstallParity(parityArgs(t, docker)), /tree \.: mode \(0700/)
  assert.ok(docker.calls.at(-1).join(' ').endsWith('down -v --remove-orphans'))
})

test('checkFreshInstallParity tears the reference down when storage-init fails', (t) => {
  const docker = fakeDocker({ failOn: 'storage-init' })
  assert.throws(() => checkFreshInstallParity(parityArgs(t, docker)), /boom: storage-init/)
  assert.ok(docker.calls.at(-1).join(' ').endsWith('down -v --remove-orphans'))
})

test('the fresh-parity module never imports the harness entry point', () => {
  const source = readFileSync(join(here, '..', 'upgrade', 'fresh-parity.mjs'), 'utf8')
  assert.doesNotMatch(source, /e2e-upgrade\.mjs/)
})
