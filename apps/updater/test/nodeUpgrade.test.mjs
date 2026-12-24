import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  NODE_REQUIRED_IMAGES,
  NODE_UPGRADE_SERVICES,
  NodeUpgradeFailed,
  detectNodeVersion,
  nodeRegistry,
  nodeTargetImages,
  parseNodeControllerConfig,
  performNodeUpgrade,
  verifyNodeReleaseEvidence,
} from '../lib/nodeUpgrade.mjs'
import { sharedFixtureCosign } from './updateFixture.mjs'

const TARGET = 'v2.0.0'
const PREVIOUS = 'v1.6.0'
const digestOf = (name) => createHash('sha256').update(`evidence:${name}`).digest('hex')

function digestRecord(tag = TARGET, { omit = [], marker = '' } = {}) {
  const lines = NODE_REQUIRED_IMAGES.filter((name) => !omit.includes(name)).map(
    (name) => `ghcr.io/becoolme/${name}@sha256:${digestOf(name)}`
  )
  return `# fixture node release evidence${marker}\n# tag: ${tag}\n${lines.join('\n')}\n`
}

function makeFetch({ record = digestRecord(), marker = '' } = {}) {
  return async (url) => {
    if (String(url).endsWith('.sigstore.json')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
            verificationMaterial: {},
            dsseEnvelope: {},
          }),
      }
    }
    if (String(url).endsWith('image-digests.txt')) {
      return { ok: true, status: 200, text: async () => record }
    }
    return { ok: true, status: 200, text: async () => marker }
  }
}

async function makeNodeRoot({ versionPin = PREVIOUS } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'openflare-node-upgrade-test-'))
  const env = [
    `OPENFLARE_NODE_ROOT=${root}`,
    `OPENFLARE_IMAGE_TAG=${versionPin}`,
    'OF_BIND=192.0.2.10',
    'OF_PORT=8080',
    'REDIS_PASSWORD=redis-secret',
    '',
  ].join('\n')
  await writeFile(join(root, '.env'), env, { mode: 0o600 })
  const compose = `
services:
  of-host:
    image: \${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/openflare-host:\${OPENFLARE_IMAGE_TAG:-${PREVIOUS}}
  cell-controller:
    image: \${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/openflare-cell-controller:\${OPENFLARE_IMAGE_TAG:-${PREVIOUS}}
  of-provider:
    image: \${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/openflare-provider:\${OPENFLARE_IMAGE_TAG:-${PREVIOUS}}
  of-sql:
    image: \${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/openflare-sql:\${OPENFLARE_IMAGE_TAG:-${PREVIOUS}}
`
  await writeFile(join(root, 'docker-compose.yml'), compose)
  return { root, envFile: join(root, '.env'), originalEnv: env }
}

function makeExec({ onComposeUp = null, pulledDigest = (name) => digestOf(name) } = {}) {
  const calls = []
  const execTextImpl = async (cmd, args, options = {}) => {
    calls.push({ cmd, args: [...args], options })
    if (cmd === 'docker' && args[0] === 'pull') {
      return { stdout: `pulled ${args[1]}\n`, stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
      const image = args[2]
      const name = image.split('/').pop().split(':')[0]
      const repository = image.split('/').slice(0, -1).join('/') + '/' + name
      return {
        stdout: `${JSON.stringify([`${repository}@sha256:${pulledDigest(name)}`])}\n`,
        stderr: '',
      }
    }
    if (cmd === 'docker' && args[0] === 'compose') {
      const service = args[args.length - 1]
      if (args.includes('up') && onComposeUp) await onComposeUp({ args, service, options })
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`)
  }
  return { calls, execTextImpl }
}

test('node config/version/image derivation rejects malformed plane URLs and pins', () => {
  const config = parseNodeControllerConfig(
    'cell_id = "cell-east"\ncontrol_plane_url = "https://plane.example.test/"\n'
  )
  assert.deepEqual(config, { cellId: 'cell-east', planeUrl: 'https://plane.example.test' })
  assert.throws(
    () =>
      parseNodeControllerConfig(
        'cell_id = "cell-east"\ncontrol_plane_url = "http://plane.example.test"\n'
      ),
    /must use https/
  )
  const compose =
    'image: ${OPENFLARE_REGISTRY:-ghcr.io/becoolme}/openflare-host:${OPENFLARE_IMAGE_TAG:-v1.6.0}'
  assert.equal(detectNodeVersion('', compose), 'v1.6.0')
  assert.equal(detectNodeVersion('OPENFLARE_IMAGE_TAG=v1.7.0\n', compose), 'v1.7.0')
  assert.throws(() => detectNodeVersion('OPENFLARE_IMAGE_TAG=latest\n', compose), /release tag/)
  assert.equal(nodeRegistry('', compose), 'ghcr.io/becoolme')
  assert.deepEqual(
    nodeTargetImages('localhost:5000', 'v2.0.0').map((item) => item.image),
    [
      'localhost:5000/openflare-sql:v2.0.0',
      'localhost:5000/openflare-provider:v2.0.0',
      'localhost:5000/openflare-host:v2.0.0',
      'localhost:5000/openflare-cell-controller:v2.0.0',
      'localhost:5000/openflare-updater:v2.0.0',
    ]
  )
})

test('missing image-digests.txt entry is refused before anything is pulled', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  const { calls, execTextImpl } = makeExec()
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch({ record: digestRecord(TARGET, { omit: ['openflare-host'] }) }),
        execTextImpl,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'preflight')
        assert.match(error.message, /missing openflare-host/)
        return true
      }
    )
    assert.equal(calls.filter((call) => call.args[0] === 'pull').length, 0)
    assert.equal(await readFile(envFile, 'utf8'), originalEnv)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('tampered release evidence fails signature verification before any pull', async () => {
  const { root } = await makeNodeRoot()
  const { calls, execTextImpl } = makeExec()
  const fixture = await sharedFixtureCosign()
  try {
    await assert.rejects(
      verifyNodeReleaseEvidence({
        version: TARGET,
        fetchImpl: makeFetch({ record: digestRecord(TARGET, { marker: ' TAMPERED' }) }),
        execTextImpl,
        sigstore: fixture,
      }),
      /signature/i
    )
    assert.equal(calls.filter((call) => call.args[0] === 'pull').length, 0)
    assert.match(await readFile(join(root, '.env'), 'utf8'), new RegExp(`=v1\\.6\\.0`))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('happy path pulls every node image first, recreates in order, and waits for converged', async () => {
  const { root, envFile } = await makeNodeRoot()
  const { calls, execTextImpl } = makeExec()
  const fetchCalls = []
  const fetchImpl = makeFetch()
  const wrappedFetch = async (url, init) => {
    fetchCalls.push(String(url))
    return fetchImpl(url, init)
  }
  try {
    const result = await performNodeUpgrade({
      version: TARGET,
      nodeRoot: root,
      sigstore: { allowUnsignedReleaseAssets: true },
      fetchImpl: wrappedFetch,
      execTextImpl,
      readyzUrl: 'http://of-host:8080/readyz/converged',
      sleepImpl: async () => {},
    })
    assert.equal(result.version, TARGET)
    assert.equal(result.previousVersion, PREVIOUS)
    assert.match(await readFile(envFile, 'utf8'), /^OPENFLARE_IMAGE_TAG=v2\.0\.0$/m)
    const pullCalls = calls.filter((call) => call.args[0] === 'pull')
    assert.equal(pullCalls.length, 5)
    const ups = calls.filter((call) => call.args[0] === 'compose' && call.args.includes('up'))
    assert.deepEqual(
      ups.map((call) => call.args.at(-1)),
      [...NODE_UPGRADE_SERVICES]
    )
    for (const up of ups) {
      assert.ok(up.args.includes('--wait'))
      assert.ok(up.args.includes('--no-deps'))
    }
    // Pulls precede every recreate.
    const firstUpIndex = calls.findIndex((call) => call.args.includes('up'))
    const lastPullIndex = Math.max(
      ...calls.map((call, index) => (call.args[0] === 'pull' ? index : -1))
    )
    assert.ok(lastPullIndex < firstUpIndex)
    assert.ok(fetchCalls.some((url) => url.endsWith('image-digests.txt')))
    assert.ok(fetchCalls.some((url) => url.endsWith('/readyz/converged')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pull digest mismatch fails before env mutation and does not recreate anything', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  const { calls, execTextImpl } = makeExec({
    pulledDigest: (name) => (name === 'openflare-host' ? 'f'.repeat(64) : digestOf(name)),
  })
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'verify')
        assert.equal(error.rolledBack, false)
        return true
      }
    )
    assert.equal(calls.filter((call) => call.args.includes('up')).length, 0)
    assert.equal(await readFile(envFile, 'utf8'), originalEnv)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('failure while recreating of-host rolls back the env pin and previous release', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  let failedOnce = false
  const { calls, execTextImpl } = makeExec({
    onComposeUp: async ({ service }) => {
      const envFileText = await readFile(envFile, 'utf8')
      if (!failedOnce && service === 'of-host' && envFileText.includes(`=${TARGET}`)) {
        failedOnce = true
        throw new Error('of-host crashed on boot')
      }
    },
  })
  const old = process.env.OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS
  process.env.OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS = '1'
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        fetchImpl: makeFetch(),
        execTextImpl,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'recreate')
        assert.equal(error.rolledBack, true)
        assert.match(error.message, /of-host crashed/)
        return true
      }
    )
    assert.equal(await readFile(envFile, 'utf8'), originalEnv)
    const ups = calls.filter((call) => call.args[0] === 'compose' && call.args.includes('up'))
    assert.deepEqual(
      ups.map((call) => call.args.at(-1)),
      ['of-sql', 'of-provider', 'of-host', ...NODE_UPGRADE_SERVICES]
    )
  } finally {
    if (old === undefined) delete process.env.OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS
    else process.env.OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS = old
    await rm(root, { recursive: true, force: true })
  }
})
