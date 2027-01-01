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
  nodeComposeArgs,
  nodeDeploymentImages,
  nodeRegistry,
  nodeTargetImages,
  parseNodeControllerConfig,
  performNodeUpgrade,
  pinnedComposeVersion,
  resolveNodeComposeProject,
  verifyNodeReleaseEvidence,
} from '../lib/nodeUpgrade.mjs'
import { pinNodeComposeText } from '../../../scripts/install-node-pin-images.mjs'
import { RELEASE_TRAIN_IMAGE_NAMES } from '../../../scripts/release/stamp-compose-digests.mjs'
import { sharedFixtureCosign } from './updateFixture.mjs'

const TARGET = 'v2.0.0'
const PREVIOUS = 'v1.6.0'
// The installer's default state root /var/lib/openflare-node yields this
// project; the updater container mounts that root at /node, which must
// never become the project name.
const PROJECT = 'openflare-node'
const SELF_CONTAINER = '0123456789ab'
const NODE_ENV = Object.freeze({ OF_NODE_COMPOSE_PROJECT: PROJECT })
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

function makeExec({
  onComposeUp = null,
  onDockerRun = null,
  pulledDigest = (name) => digestOf(name),
  selfProjectLabel = null,
  staleServices = [],
} = {}) {
  const calls = []
  const serviceImage = {
    'of-sql': 'openflare-sql',
    'of-provider': 'openflare-provider',
    'of-host': 'openflare-host',
    'cell-controller': 'openflare-cell-controller',
  }
  const deployedTags = Object.fromEntries(
    Object.keys(serviceImage).map((service) => [service, PREVIOUS])
  )
  const imageParts = (image) => {
    const tagged = image.split('@')[0]
    const base = tagged.split('/').pop()
    const tagAt = base.lastIndexOf(':')
    return { name: base.slice(0, tagAt), tag: base.slice(tagAt + 1) }
  }
  const imageIdFor = (name, tag) =>
    `sha256:${createHash('sha256').update(`image-id:${name}:${tag}`).digest('hex')}`
  const localImageIds = new Map()
  const localImageIdFor = (name, tag) =>
    localImageIds.get(`${name}:${tag}`) ?? imageIdFor(name, tag)
  const deployedImageIds = {}
  const containerIdFor = (service) =>
    createHash('sha256').update(`container:${service}`).digest('hex')
  const composeFileValue = (args, flag) => args[args.indexOf(flag) + 1]
  const execTextImpl = async (cmd, args, options = {}) => {
    calls.push({ cmd, args: [...args], options })
    if (cmd === 'docker' && args[0] === 'inspect') {
      const format = args[args.indexOf('--format') + 1]
      if (format?.includes('.Config.Labels')) {
        if (args.at(-1) !== SELF_CONTAINER || selfProjectLabel === null) {
          throw new Error(`Error: No such object: ${args.at(-1)}`)
        }
        return { stdout: `${selfProjectLabel}\n`, stderr: '' }
      }
      if (format === '{{.Image}} {{.State.Status}}') {
        const service = Object.keys(serviceImage).find(
          (name) => containerIdFor(name) === args.at(-1)
        )
        if (!service) throw new Error(`Error: No such object: ${args.at(-1)}`)
        const imageId =
          deployedImageIds[service] ?? localImageIdFor(serviceImage[service], deployedTags[service])
        return {
          stdout: `${imageId} running\n`,
          stderr: '',
        }
      }
      throw new Error(`unexpected docker inspect format: ${format}`)
    }
    if (cmd === 'docker' && args[0] === 'pull') {
      return { stdout: `pulled ${args[1]}\n`, stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'image' && args[1] === 'inspect') {
      const image = args[2]
      const format = args[args.indexOf('--format') + 1]
      const { name, tag } = imageParts(image)
      if (format === '{{.Id}}') {
        return { stdout: `${localImageIdFor(name, tag)}\n`, stderr: '' }
      }
      if (format === '{{.Os}}/{{.Architecture}} {{.Id}}') {
        return {
          stdout: `linux/arm64 ${localImageIdFor(name, tag)}\n`,
          stderr: '',
        }
      }
      if (format === '{{json .RepoDigests}}') {
        const repository = image.split('@')[0].split('/').slice(0, -1).join('/') + '/' + name
        const repositoryDigest = `${repository}@sha256:${pulledDigest(name)}`
        return {
          stdout: `${JSON.stringify([repositoryDigest])}\n`,
          stderr: '',
        }
      }
      throw new Error(`unexpected docker image inspect format: ${format}`)
    }
    if (cmd === 'docker' && args[0] === 'run') {
      if (onDockerRun) await onDockerRun({ args, options, deployedTags })
      return { stdout: '', stderr: '' }
    }
    if (cmd === 'docker' && args[0] === 'compose') {
      const service = args[args.length - 1]
      if (args.includes('ps')) {
        return { stdout: `${containerIdFor(service)}\n`, stderr: '' }
      }
      if (args.includes('up')) {
        const envText = await readFile(composeFileValue(args, '--env-file'), 'utf8')
        const composeText = await readFile(composeFileValue(args, '-f'), 'utf8')
        const tag =
          pinnedComposeVersion(composeText) ??
          /(?:^|\n)OPENFLARE_IMAGE_TAG=([^\s]+)/.exec(envText)?.[1] ??
          PREVIOUS
        if (onComposeUp) await onComposeUp({ args, service, options })
        if (!staleServices.includes(service)) {
          deployedTags[service] = tag
          deployedImageIds[service] = localImageIdFor(serviceImage[service], tag)
        }
      }
      return { stdout: '', stderr: '' }
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`)
  }
  return { calls, execTextImpl, deployedTags, containerIdFor, localImageIds }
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
      'localhost:5000/openflare-host:v2.0.0',
      'localhost:5000/openflare-provider:v2.0.0',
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
        env: NODE_ENV,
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
  const { calls, execTextImpl, containerIdFor } = makeExec()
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
      env: NODE_ENV,
      sigstore: { allowUnsignedReleaseAssets: true },
      fetchImpl: wrappedFetch,
      execTextImpl,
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
      ['of-sql', 'of-host', 'of-provider', 'cell-controller']
    )
    const hostUpIndex = calls.findIndex(
      (call) =>
        call.args[0] === 'compose' && call.args.includes('up') && call.args.at(-1) === 'of-host'
    )
    for (const dependent of ['cell-controller', 'of-provider']) {
      const stopIndex = calls.findIndex(
        (call) =>
          call.args[0] === 'compose' && call.args.includes('stop') && call.args.at(-1) === dependent
      )
      assert.ok(stopIndex >= 0, `${dependent} is stopped before the namespace owner is recreated`)
      assert.ok(stopIndex < hostUpIndex, `${dependent} stop precedes the of-host recreate`)
    }
    for (const up of ups) {
      assert.ok(up.args.includes('--wait'))
      assert.ok(up.args.includes('--no-deps'))
      assert.equal(up.args[up.args.indexOf('--pull') + 1], 'never')
      assert.deepEqual(up.args.slice(0, 3), ['compose', '-p', PROJECT])
      assert.ok(!up.args.includes('node'), 'the /node mount basename is never a project name')
    }
    // of-host must be recreated before the services sharing its network
    // namespace, and those dependents must be force-recreated after it so
    // they bind to the replacement host container.
    const services = ups.map((call) => call.args.at(-1))
    assert.ok(services.indexOf('of-host') < services.indexOf('of-provider'))
    assert.ok(services.indexOf('of-host') < services.indexOf('cell-controller'))
    for (const service of ['of-provider', 'cell-controller']) {
      const up = ups.find((call) => call.args.at(-1) === service)
      assert.ok(up.args.includes('--force-recreate'), service)
    }
    for (const service of ['of-sql', 'of-host']) {
      const up = ups.find((call) => call.args.at(-1) === service)
      assert.ok(!up.args.includes('--force-recreate'), service)
    }
    // Pulls precede every recreate.
    const firstUpIndex = calls.findIndex((call) => call.args.includes('up'))
    const lastPullIndex = Math.max(
      ...calls.map((call, index) => (call.args[0] === 'pull' ? index : -1))
    )
    assert.ok(lastPullIndex < firstUpIndex)
    assert.ok(fetchCalls.some((url) => url.endsWith('image-digests.txt')))
    assert.ok(
      !fetchCalls.some((url) => url.endsWith('/readyz/converged')),
      'convergence is never inferred from a direct tenant-ingress fetch'
    )
    const probeCalls = calls.filter((call) => call.args[0] === 'run')
    assert.equal(probeCalls.length, 1)
    const probeArgs = probeCalls[0].args
    assert.equal(
      probeArgs[probeArgs.indexOf('--network') + 1],
      `container:${containerIdFor('of-host')}`
    )
    assert.equal(probeArgs[probeArgs.indexOf('--pull') + 1], 'never')
    assert.equal(probeArgs[probeArgs.indexOf('--user') + 1], '1000:1000')
    assert.ok(probeArgs.includes('--read-only'))
    const expectedProbeImageId = `sha256:${createHash('sha256')
      .update(`image-id:openflare-updater:${TARGET}`)
      .digest('hex')}`
    assert.ok(
      probeArgs.includes(expectedProbeImageId),
      'the probe runs the exact updater image identity admitted during release verification'
    )
    assert.ok(
      probeArgs.some((arg) =>
        arg.includes('OF_NODE_CONTROLLER_READY_URL=http://127.0.0.1:9090/readyz/converged')
      ),
      'the probe targets the controller loopback listener inside the shared namespace'
    )
    assert.ok(
      probeArgs.at(-1).includes(`body.status !== 'ready'`),
      'the probe validates the controller JSON rather than accepting any HTTP 200'
    )
    assert.ok(!probeArgs.join(' ').includes('of-host:8080'))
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
        env: NODE_ENV,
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

test('a stale recreated container fails deployment verification and rolls back', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  const { execTextImpl } = makeExec({ staleServices: ['of-host'] })
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: NODE_ENV,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'verify-deployment')
        assert.equal(error.rolledBack, true)
        assert.match(error.message, /of-host is running image/)
        return true
      }
    )
    assert.equal(await readFile(envFile, 'utf8'), originalEnv)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a locally retargeted mutable tag cannot hide a wrong recreated image', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  let harness
  let retargeted = false
  harness = makeExec({
    onComposeUp: async ({ service }) => {
      if (service !== 'of-sql' || retargeted) return
      retargeted = true
      // The verified target tag is re-pointed locally after the post-pull
      // admission check but before Compose creates of-sql. Deployment
      // verification must compare the container with the identity admitted
      // during verification, not with whatever the tag names now.
      harness.localImageIds.set(`openflare-sql:${TARGET}`, `sha256:${'e'.repeat(64)}`)
    },
  })
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: NODE_ENV,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl: harness.execTextImpl,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'verify-deployment')
        assert.equal(error.rolledBack, true)
        assert.match(error.message, /of-sql is running image/)
        return true
      }
    )
    assert.equal(await readFile(envFile, 'utf8'), originalEnv)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an unready controller response rolls back even when the tenant listener answers 200', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  const { calls, execTextImpl } = makeExec({
    onDockerRun: async ({ deployedTags }) => {
      if (deployedTags['cell-controller'] === TARGET) {
        const error = new Error('probe failed')
        error.stderr = 'HTTP 503\n'
        throw error
      }
    },
  })
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: NODE_ENV,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl,
        readyTimeoutMs: 1,
        readyPollMs: 1,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'readyz')
        assert.equal(error.rolledBack, true)
        assert.match(error.message, /cell-controller did not report/)
        return true
      }
    )
    assert.equal(await readFile(envFile, 'utf8'), originalEnv)
    assert.ok(
      calls.filter((call) => call.args[0] === 'run').length >= 2,
      'the rollback path probes the controller again after restoring the previous release'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a probe subprocess timeout is reported without inline script noise', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  const { execTextImpl } = makeExec({
    onDockerRun: async ({ deployedTags }) => {
      if (deployedTags['cell-controller'] !== TARGET) return
      const error = new Error('docker run timed out')
      error.code = 'EXEC_TIMEOUT'
      error.timeoutMs = 10_000
      throw error
    },
  })
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: NODE_ENV,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl,
        readyTimeoutMs: 1,
        readyPollMs: 1,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'readyz')
        assert.equal(error.rolledBack, true)
        assert.match(error.message, /probe execution timed out after 10000ms/)
        assert.doesNotMatch(error.message, /const main/)
        return true
      }
    )
    assert.equal(await readFile(envFile, 'utf8'), originalEnv)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('rollback verification does not re-resolve a retargeted previous-release tag', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  let harness
  harness = makeExec({
    onDockerRun: async ({ deployedTags }) => {
      if (deployedTags['cell-controller'] !== TARGET) return
      harness.localImageIds.set(`openflare-sql:${PREVIOUS}`, `sha256:${'f'.repeat(64)}`)
      const error = new Error('probe failed')
      error.stderr = 'HTTP 503\n'
      throw error
    },
  })
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: NODE_ENV,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl: harness.execTextImpl,
        readyTimeoutMs: 1,
        readyPollMs: 1,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'readyz')
        assert.equal(error.rolledBack, false)
        assert.match(error.rollbackError, /of-sql is running image/)
        return true
      }
    )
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
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: { ...NODE_ENV, OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS: '1' },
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
    // The upgrade fails at of-host after of-sql and of-host; rollback then
    // recreates the full release in the same host-first order.
    assert.deepEqual(
      ups.map((call) => call.args.at(-1)),
      ['of-sql', 'of-host', ...NODE_UPGRADE_SERVICES]
    )
    // Rollback recreates go through the same pinned project as the rollout,
    // and every recreate forces host-dependent services after of-host.
    for (const up of ups) {
      assert.deepEqual(up.args.slice(0, 3), ['compose', '-p', PROJECT])
      const service = up.args.at(-1)
      assert.equal(
        up.args.includes('--force-recreate'),
        service === 'of-provider' || service === 'cell-controller',
        `${service} recreate flags`
      )
    }
    const rollbackServices = ups
      .slice(-NODE_UPGRADE_SERVICES.length)
      .map((call) => call.args.at(-1))
    assert.ok(rollbackServices.indexOf('of-host') < rollbackServices.indexOf('of-provider'))
    assert.ok(rollbackServices.indexOf('of-host') < rollbackServices.indexOf('cell-controller'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('failure after the full recreate rollback also rebinds host-dependent services', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  // The in-namespace probe fails for the new release only, so the upgrade
  // reaches readyz, rolls back, and the restored release probes ready.
  const { calls, execTextImpl } = makeExec({
    onDockerRun: async ({ deployedTags }) => {
      if (deployedTags['cell-controller'] === TARGET) {
        const error = new Error('probe failed')
        error.stderr = 'HTTP 503\n'
        throw error
      }
    },
  })
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: NODE_ENV,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl,
        readyTimeoutMs: 1,
        readyPollMs: 1,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'readyz')
        assert.equal(error.rolledBack, true)
        return true
      }
    )
    assert.equal(await readFile(envFile, 'utf8'), originalEnv)
    const ups = calls.filter((call) => call.args[0] === 'compose' && call.args.includes('up'))
    assert.deepEqual(
      ups.map((call) => call.args.at(-1)),
      [...NODE_UPGRADE_SERVICES, ...NODE_UPGRADE_SERVICES]
    )
    for (const up of ups) {
      const service = up.args.at(-1)
      assert.equal(
        up.args.includes('--force-recreate'),
        service === 'of-provider' || service === 'cell-controller',
        `${service} recreate flags`
      )
    }
    for (const phase of [0, 1]) {
      const phaseServices = ups
        .slice(phase * NODE_UPGRADE_SERVICES.length, (phase + 1) * NODE_UPGRADE_SERVICES.length)
        .map((call) => call.args.at(-1))
      assert.ok(phaseServices.indexOf('of-host') < phaseServices.indexOf('of-provider'))
      assert.ok(phaseServices.indexOf('of-host') < phaseServices.indexOf('cell-controller'))
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('node compose argv always pins the project with -p and validates the name', () => {
  const args = nodeComposeArgs(PROJECT, '/node', 'up', '-d', 'of-host')
  assert.deepEqual(args.slice(0, 3), ['compose', '-p', PROJECT])
  assert.deepEqual(args.slice(-3), ['up', '-d', 'of-host'])
  assert.ok(args.includes('--project-directory'))
  for (const bad of ['', 'Node', '-node', '_node', 'node root', 'node/x']) {
    assert.throws(() => nodeComposeArgs(bad, '/node', 'ps'), /compose project name/)
  }
})

test('compose project resolution prefers the pin, falls back to the own-container label, and fails closed', async () => {
  // Explicit pin, no label reachable (HOSTNAME unset).
  assert.equal(
    await resolveNodeComposeProject({ env: NODE_ENV, execTextImpl: makeExec().execTextImpl }),
    PROJECT
  )
  // Pre-pin node: the updater's own compose label is authoritative.
  const labelled = makeExec({ selfProjectLabel: 'custom-root' })
  assert.equal(
    await resolveNodeComposeProject({
      env: { HOSTNAME: SELF_CONTAINER },
      execTextImpl: labelled.execTextImpl,
    }),
    'custom-root'
  )
  // Pin and label agree.
  assert.equal(
    await resolveNodeComposeProject({
      env: { ...NODE_ENV, HOSTNAME: SELF_CONTAINER },
      execTextImpl: makeExec({ selfProjectLabel: PROJECT }).execTextImpl,
    }),
    PROJECT
  )
  // Pin and label disagree: refuse rather than pick one.
  await assert.rejects(
    resolveNodeComposeProject({
      env: { ...NODE_ENV, HOSTNAME: SELF_CONTAINER },
      execTextImpl: makeExec({ selfProjectLabel: 'other-stack' }).execTextImpl,
    }),
    /disagrees/
  )
  // Neither source: no fallback to the /node directory name.
  await assert.rejects(
    resolveNodeComposeProject({ env: {}, execTextImpl: makeExec().execTextImpl }),
    /cannot determine the node compose project name/
  )
  await assert.rejects(
    resolveNodeComposeProject({
      env: { HOSTNAME: SELF_CONTAINER },
      execTextImpl: makeExec({ selfProjectLabel: '<no value>' }).execTextImpl,
    }),
    /cannot determine the node compose project name/
  )
  // Malformed names from either source are rejected.
  await assert.rejects(
    resolveNodeComposeProject({
      env: { OF_NODE_COMPOSE_PROJECT: 'Bad Name' },
      execTextImpl: makeExec().execTextImpl,
    }),
    /invalid/
  )
  await assert.rejects(
    resolveNodeComposeProject({
      env: { HOSTNAME: SELF_CONTAINER },
      execTextImpl: makeExec({ selfProjectLabel: '-bad' }).execTextImpl,
    }),
    /invalid/
  )
})

test('an unresolvable compose project fails preflight before any pull or env mutation', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  const { calls, execTextImpl } = makeExec()
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: { HOSTNAME: SELF_CONTAINER },
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl,
        sleepImpl: async () => {},
      }),
      (error) => {
        assert.ok(error instanceof NodeUpgradeFailed)
        assert.equal(error.step, 'preflight')
        assert.equal(error.rolledBack, false)
        assert.match(error.message, /cannot determine the node compose project name/)
        return true
      }
    )
    assert.equal(calls.filter((call) => call.args[0] === 'pull').length, 0)
    assert.equal(calls.filter((call) => call.args[0] === 'compose').length, 0)
    assert.equal(await readFile(envFile, 'utf8'), originalEnv)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// install-node.sh writes the node project with literal `name:<tag>@sha256:`
// pins (scripts/install-node-pin-images.mjs); the updater must move those
// pins, not the (ignored) OPENFLARE_IMAGE_TAG env value.
const previousDigestOf = (name) => createHash('sha256').update(`previous:${name}`).digest('hex')

async function makePinnedNodeRoot() {
  const root = await mkdtemp(join(tmpdir(), 'openflare-node-upgrade-pinned-'))
  const env = [
    `OPENFLARE_NODE_ROOT=${root}`,
    'OF_BIND=192.0.2.10',
    'OF_PORT=8080',
    'REDIS_PASSWORD=redis-secret',
    '',
  ].join('\n')
  await writeFile(join(root, '.env'), env, { mode: 0o600 })
  const checkoutCompose = (
    await readFile(
      new URL('../../../deploy/docker/node/docker-compose.yml', import.meta.url),
      'utf8'
    )
  ).replace(/\$\{OPENFLARE_IMAGE_TAG:-[^}\s]+\}/g, `\${OPENFLARE_IMAGE_TAG:-${PREVIOUS}}`)
  const trainNames = [...new Set([...RELEASE_TRAIN_IMAGE_NAMES, ...NODE_REQUIRED_IMAGES])]
  const previousRecord = `# tag: ${PREVIOUS}\n${trainNames
    .map((name) => `ghcr.io/becoolme/${name}@sha256:${previousDigestOf(name)}`)
    .join('\n')}\n`
  const compose = pinNodeComposeText(checkoutCompose, previousRecord, PREVIOUS).text
  await writeFile(join(root, 'docker-compose.yml'), compose)
  return {
    root,
    envFile: join(root, '.env'),
    composeFile: join(root, 'docker-compose.yml'),
    env,
    compose,
  }
}

test('an installer-pinned node project reports its pinned release', async () => {
  const { root, env, compose } = await makePinnedNodeRoot()
  try {
    assert.doesNotMatch(compose, /OPENFLARE_IMAGE_TAG/)
    assert.equal(pinnedComposeVersion(compose), PREVIOUS)
    assert.equal(detectNodeVersion(env, compose), PREVIOUS)
    // The literal pin is what runs, so a stale env tag does not override it.
    assert.equal(detectNodeVersion(`${env}OPENFLARE_IMAGE_TAG=v9.9.9\n`, compose), PREVIOUS)
    assert.equal(
      pinnedComposeVersion('image: ghcr.io/becoolme/openflare-host:${OPENFLARE_IMAGE_TAG:-v1.0.0}'),
      null
    )
    assert.deepEqual(
      nodeDeploymentImages('ghcr.io/becoolme', PREVIOUS, compose).map((image) => image.image),
      [
        `ghcr.io/becoolme/openflare-sql:${PREVIOUS}@sha256:${previousDigestOf('openflare-sql')}`,
        `ghcr.io/becoolme/openflare-host:${PREVIOUS}@sha256:${previousDigestOf('openflare-host')}`,
        `ghcr.io/becoolme/openflare-provider:${PREVIOUS}@sha256:${previousDigestOf('openflare-provider')}`,
        `ghcr.io/becoolme/openflare-cell-controller:${PREVIOUS}@sha256:${previousDigestOf('openflare-cell-controller')}`,
      ]
    )
    const mixed = compose.replace(`openflare-sql:${PREVIOUS}@`, 'openflare-sql:v1.5.0@')
    assert.throws(() => pinnedComposeVersion(mixed), /mixed release tags/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('upgrading an installer-pinned node re-pins every image to the verified target digests', async () => {
  const { root, envFile, composeFile, env } = await makePinnedNodeRoot()
  const { execTextImpl } = makeExec()
  try {
    const result = await performNodeUpgrade({
      version: TARGET,
      nodeRoot: root,
      env: NODE_ENV,
      snapshotFile: join(root, 'state', 'rollback.json'),
      sigstore: { allowUnsignedReleaseAssets: true },
      fetchImpl: makeFetch(),
      execTextImpl,
      sleepImpl: async () => {},
    })
    assert.equal(result.previousVersion, PREVIOUS)
    const compose = await readFile(composeFile, 'utf8')
    for (const name of NODE_REQUIRED_IMAGES) {
      assert.ok(compose.includes(`${name}:${TARGET}@sha256:${digestOf(name)}`), name)
      assert.ok(!compose.includes(previousDigestOf(name)), name)
    }
    assert.equal(detectNodeVersion(env, compose), TARGET)
    assert.equal(await readFile(envFile, 'utf8'), env)
    await assert.rejects(readFile(join(root, 'state', 'rollback.json'), 'utf8'), /ENOENT/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failed recreate restores the installer-pinned compose project', async () => {
  const { root, composeFile, compose: originalCompose } = await makePinnedNodeRoot()
  let failedOnce = false
  const { execTextImpl } = makeExec({
    onComposeUp: async ({ service }) => {
      const current = await readFile(composeFile, 'utf8')
      if (!failedOnce && service === 'of-host' && current.includes(`:${TARGET}@`)) {
        failedOnce = true
        throw new Error('of-host crashed on boot')
      }
    },
  })
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: NODE_ENV,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl,
        sleepImpl: async () => {},
      }),
      (error) => error instanceof NodeUpgradeFailed && error.rolledBack === true
    )
    assert.equal(await readFile(composeFile, 'utf8'), originalCompose)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a redelivered upgrade after a crash rolls back to the release before the first attempt', async () => {
  const { root, composeFile, compose: originalCompose } = await makePinnedNodeRoot()
  const snapshotFile = join(root, 'state', 'rollback.json')
  // First attempt: the process dies right after re-pinning (first recreate).
  const crash = makeExec({
    onComposeUp: async ({ service }) => {
      // Die after part of the rollout, so the redelivered attempt cannot
      // inspect the mutated node as a substitute for the durable pre-mutation
      // rollback identities; it must use the snapshot written before mutation.
      if (service === 'of-provider') {
        throw Object.assign(new Error('updater killed'), { killed: true })
      }
    },
  })
  const writes = []
  await performNodeUpgrade({
    version: TARGET,
    nodeRoot: root,
    env: NODE_ENV,
    snapshotFile,
    sigstore: { allowUnsignedReleaseAssets: true },
    fetchImpl: makeFetch(),
    execTextImpl: crash.execTextImpl,
    // Simulate the kill: the rollback write never happens.
    writeComposeImpl: async (file, text) => {
      writes.push(text)
      if (writes.length > 1) throw new Error('process gone')
      await writeFile(file, text)
    },
    sleepImpl: async () => {},
  }).catch(() => {})
  assert.ok((await readFile(composeFile, 'utf8')).includes(`:${TARGET}@`))
  const durableSnapshot = JSON.parse(await readFile(snapshotFile, 'utf8'))
  assert.equal(durableSnapshot.previousVersion, PREVIOUS)
  assert.match(durableSnapshot.imageIds?.['of-sql'] ?? '', /^sha256:[0-9a-f]{64}$/)

  // Redelivery: the node now looks like the target, but a failure must still
  // restore the original release.
  // Resolve the project from the updater's own compose label this time, as
  // on a node whose .env predates the COMPOSE_PROJECT_NAME pin.
  const { calls, execTextImpl } = makeExec({
    selfProjectLabel: PROJECT,
    onComposeUp: async ({ service }) => {
      const current = await readFile(composeFile, 'utf8')
      if (service === 'of-host' && current.includes(`:${TARGET}@`)) {
        throw new Error('of-host crashed on boot')
      }
    },
  })
  try {
    await assert.rejects(
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        snapshotFile,
        env: { HOSTNAME: SELF_CONTAINER },
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl,
        sleepImpl: async () => {},
      }),
      (error) => error instanceof NodeUpgradeFailed && error.rolledBack === true
    )
    assert.equal(await readFile(composeFile, 'utf8'), originalCompose)
    await assert.rejects(readFile(snapshotFile, 'utf8'), /ENOENT/)
    // Every compose call of the resumed attempt, rollback included, targets
    // the real project.
    const composeCalls = calls.filter((call) => call.args[0] === 'compose')
    assert.ok(composeCalls.length > 0)
    for (const call of composeCalls)
      assert.deepEqual(call.args.slice(0, 3), ['compose', '-p', PROJECT])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an interrupted snapshot without rollback image identities refuses further mutation', async () => {
  const { root, envFile, originalEnv } = await makeNodeRoot()
  const snapshotFile = join(root, 'rollback.json')
  const interruptedEnv = originalEnv.replace(
    `OPENFLARE_IMAGE_TAG=${PREVIOUS}`,
    `OPENFLARE_IMAGE_TAG=${TARGET}`
  )
  const composeText = await readFile(join(root, 'docker-compose.yml'), 'utf8')
  const { calls, execTextImpl } = makeExec()
  try {
    await writeFile(envFile, interruptedEnv, { mode: 0o600 })
    await writeFile(
      snapshotFile,
      `${JSON.stringify({
        version: TARGET,
        previousVersion: PREVIOUS,
        envText: originalEnv,
        composeText,
      })}\n`,
      { mode: 0o600 }
    )
    const resume = () =>
      performNodeUpgrade({
        version: TARGET,
        nodeRoot: root,
        env: NODE_ENV,
        snapshotFile,
        sigstore: { allowUnsignedReleaseAssets: true },
        fetchImpl: makeFetch(),
        execTextImpl,
        sleepImpl: async () => {},
      })
    await assert.rejects(resume(), (error) => {
      assert.ok(error instanceof NodeUpgradeFailed)
      assert.equal(error.step, 'preflight')
      assert.equal(error.rolledBack, false)
      assert.match(error.message, /refusing to mutate the node again/)
      return true
    })
    assert.equal(calls.filter((call) => call.args[0] === 'pull').length, 0)
    assert.equal(calls.filter((call) => call.args[0] === 'compose').length, 0)
    assert.equal(await readFile(envFile, 'utf8'), interruptedEnv)
    for (const unresolved of ['{', JSON.stringify({ version: PREVIOUS })]) {
      await writeFile(snapshotFile, unresolved)
      await assert.rejects(resume(), /upgrade snapshot/)
      assert.equal(await readFile(snapshotFile, 'utf8'), unresolved)
      assert.equal(await readFile(envFile, 'utf8'), interruptedEnv)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
