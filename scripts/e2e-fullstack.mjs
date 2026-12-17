#!/usr/bin/env node
/**
 * Full-stack e2e: management API → plane → real cell-controller → real
 * of-host → real workerd → ingress.
 *
 *   DATABASE_URL=... RUNTIME_DIR=../openflare \
 *   WORKERD_BIN=../openflare/.ci/workerd/workerd \
 *   PLANE_SIGNING_SECRET=... PLANE_SECRETS_KEY=... PLANE_ADMIN_TOKEN=... \
 *   node scripts/e2e-fullstack.mjs
 *
 * It uploads a runtime stored-document bundle via the management API,
 * deploys v1, waits for the cell ACK, requests the ingress and asserts the
 * worker code returns `v1`; then uploads a v2 bundle, redeploys, and polls
 * until the ingress serves `v2`.
 *
 * Local stub mode (no real workerd):
 *   FULLSTACK_STUB=1 OF_HOST_BIN=... STUB_BIN=... node scripts/e2e-fullstack.mjs
 * The stub path proves the API/cell-controller/bundle/ACK wiring but not code
 * execution (the stub answers `stub ok`).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildRuntimeBundle } from '../packages/control/dist/index.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME_DIR = resolve(process.env.RUNTIME_DIR ?? join(ROOT, '..', 'openflare'))
const PLANE_PORT = Number(process.env.PLANE_PORT ?? 8787)
const PLANE_URL = `http://127.0.0.1:${PLANE_PORT}`
const STUB = process.env.FULLSTACK_STUB === '1'
const KEEP = process.env.FULLSTACK_KEEP === '1'
const ADMIN_TOKEN = process.env.PLANE_ADMIN_TOKEN ?? 'fullstack-admin-token-0123456789abcdef'
const SIGNING_SECRET =
  process.env.PLANE_SIGNING_SECRET ?? 'fullstack-signing-secret-0123456789abcdef'
const SECRETS_KEY = process.env.PLANE_SECRETS_KEY ?? 'fullstack-secrets-key-0123456789abcdef'
const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) throw new Error('DATABASE_URL is required')
const OF_HOST_BIN = process.env.OF_HOST_BIN ?? join(RUNTIME_DIR, 'target/debug/of-host')
const CELL_CONTROLLER_BIN =
  process.env.CELL_CONTROLLER_BIN ?? join(RUNTIME_DIR, 'target/debug/cell-controller')
const OF_PROVIDER_BIN = process.env.OF_PROVIDER_BIN ?? join(RUNTIME_DIR, 'target/debug/of-provider')
const WORKERD_BIN = process.env.WORKERD_BIN ?? join(RUNTIME_DIR, '.ci/workerd/workerd')
const STUB_BIN = process.env.STUB_BIN ?? join(RUNTIME_DIR, 'target/debug/of-stub-workerd')
const FACADE_DIR = process.env.FACADE_DIR ?? join(RUNTIME_DIR, 'facade')
const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
const cell = `fullstack-${suffix}`
const team = `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`
const worker = 'edge'
let assetsBinding = []
const workerDomain = `run-${suffix}.fullstack.test`
const hostname = `${worker}.${workerDomain}`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const q = (value) => JSON.stringify(value)

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

async function waitFor(fn, label, timeoutMs = 60_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`${label} timed out${last ? `: ${last.message ?? last}` : ''}`)
}

async function api(method, path, body, raw = false) {
  const headers = { authorization: `Bearer ${ADMIN_TOKEN}` }
  if (raw) headers['content-type'] = 'application/octet-stream'
  else if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${PLANE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    redirect: 'manual',
  })
  const text = await response.text()
  /** @type {any} */
  let parsed = text
  if (text && (response.headers.get('content-type') ?? '').includes('json')) {
    parsed = JSON.parse(text)
  }
  return { status: response.status, body: parsed }
}

function workerRequest(port, pathname = '/') {
  return new Promise((resolveRequest, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method: 'GET',
        headers: { host: hostname, connection: 'close' },
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () =>
          resolveRequest({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
          })
        )
      }
    )
    request.on('error', reject)
    request.end()
  })
}

const processes = []
const logs = new Map()

function start(name, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const ring = []
  logs.set(name, ring)
  const capture = (chunk) => {
    const text = chunk.toString()
    ring.push(text)
    if (ring.length > 200) ring.shift()
    if (process.env.FULLSTACK_VERBOSE === '1') process.stdout.write(`[${name}] ${text}`)
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  child.on('exit', (code, signal) => {
    if (process.env.FULLSTACK_VERBOSE === '1' && code !== 0 && signal !== 'SIGTERM') {
      console.error(`[${name}] exited code=${code} signal=${signal}`)
    }
  })
  processes.push({ name, child })
  return child
}

function dumpLogs() {
  for (const [name, ring] of logs) {
    console.error(`\n===== ${name} (last ${ring.length} chunks) =====`)
    console.error(ring.join(''))
  }
}

async function stopNamed(name, timeoutMs = 8_000) {
  const entries = processes.filter((entry) => entry.name === name)
  for (const { child } of entries.reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    child.kill('SIGTERM')
    const done = await Promise.race([
      new Promise((r) => child.once('exit', () => r(true))),
      sleep(timeoutMs).then(() => false),
    ])
    if (!done) {
      child.kill('SIGKILL')
      await sleep(500)
    }
    if (process.env.FULLSTACK_VERBOSE === '1') console.error(`stopped ${name}`)
  }
}

async function stopAll() {
  await Promise.all(
    [...new Set(processes.map((entry) => entry.name))].map((name) => stopNamed(name))
  )
}

async function waitHealth(url, label, timeoutMs = 30_000) {
  await waitFor(
    async () => {
      try {
        const response = await fetch(url)
        return response.status === 200
      } catch {
        return false
      }
    },
    label,
    timeoutMs,
    200
  )
}

async function waitPublication(revision, timeoutMs = 120_000) {
  return await waitFor(
    async () => {
      const result = await api('GET', `/api/v1/cells/${cell}/publications/${revision}`)
      if (result.status !== 200) return false
      const publication = result.body?.data?.publication
      if (publication?.ackStatus === 'APPLIED') return publication
      if (publication?.ackStatus === 'REJECTED') {
        throw new Error(`publication ${revision} REJECTED: ${JSON.stringify(publication)}`)
      }
      return false
    },
    `publication ${revision} APPLIED`,
    timeoutMs,
    500
  )
}

function bundle(code) {
  return buildRuntimeBundle({
    mainModule: 'main.js',
    modules: [
      {
        type: 'esModule',
        name: 'main.js',
        text: STUB
          ? `export default { fetch() { return new Response(${q(code)}) } }\n`
          : `export default { async fetch(_request, env) {
  const response = await env.ASSETS.fetch(new Request('https://assets.local/index.html'))
  return new Response((await response.text()) + '|' + ${q(code)})
} }\n`,
      },
    ],
    compatibilityDate: '2024-09-25',
  })
}

async function uploadBundle(bundleValue) {
  const result = await api(
    'PUT',
    `/api/v1/cells/${cell}/bundles/${bundleValue.digest}`,
    Buffer.from(bundleValue.bytes),
    true
  )
  assert.equal(result.status, 201, `bundle upload: ${JSON.stringify(result.body)}`)
}

async function deploy(bundleValue, versionId, bindings = []) {
  const result = await api('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy`, {
    versionId,
    bundleSha256: bundleValue.digest,
    bundleBytes: bundleValue.bytes.byteLength,
    mainModule: 'main.js',
    modules: [],
    compatibilityFlags: [],
    compatibilityDate: '2024-09-25',
    crons: [],
    vars: {},
    bindings,
    queueConsumers: [],
    exportedClassNames: [],
    assetsRouting: null,
    assetsRunWorkerFirst: [],
    activate: true,
    publish: true,
  })
  assert.equal(result.status, 201, `deploy ${versionId}: ${JSON.stringify(result.body)}`)
  assert.ok(result.body?.data?.revision > 0, 'deploy must publish a revision')
  return result.body.data.revision
}

async function main() {
  assert.ok(existsSync(OF_HOST_BIN), `of-host binary missing: ${OF_HOST_BIN}`)
  assert.ok(
    existsSync(CELL_CONTROLLER_BIN),
    `cell-controller binary missing: ${CELL_CONTROLLER_BIN}`
  )
  if (STUB) assert.ok(existsSync(STUB_BIN), `stub binary missing: ${STUB_BIN}`)
  else assert.ok(existsSync(WORKERD_BIN), `workerd binary missing: ${WORKERD_BIN}`)
  if (!STUB)
    assert.ok(existsSync(OF_PROVIDER_BIN), `of-provider binary missing: ${OF_PROVIDER_BIN}`)
  assert.ok(existsSync(join(FACADE_DIR, 'manifest.json')), `facade manifest missing: ${FACADE_DIR}`)

  const root = await mkdtemp(join(tmpdir(), 'ofs-'))
  const podDir = join(root, 'pod')
  const delivery = join(podDir, 'delivery')
  const workDir = join(podDir, 'work')
  const cacheDir = join(podDir, 'cache')
  const doDir = join(podDir, 'do')
  const providerDir = join(podDir, 'provider')
  const listenersDir = join(providerDir, 'listeners')
  const stateDir = join(root, 'state')
  const bundleDir = join(root, 'bundles')
  for (const dir of [
    root,
    podDir,
    delivery,
    workDir,
    cacheDir,
    doDir,
    providerDir,
    listenersDir,
    stateDir,
    bundleDir,
  ]) {
    await mkdir(dir, { recursive: true })
    await chmod(dir, 0o700)
  }
  const cellTokenFile = join(root, 'cell-token')

  const assetDir = join(root, 'assets')
  for (const dir of [assetDir]) await mkdir(dir, { recursive: true })
  const ingressPort = await freePort()
  const controlPort = await freePort()
  const healthPort = await freePort()

  const planeEnv = {
    DATABASE_URL,
    PORT: String(PLANE_PORT),
    PLANE_ADMIN_TOKEN: ADMIN_TOKEN,
    PLANE_SIGNING_SECRET: SIGNING_SECRET,
    PLANE_SECRETS_KEY: SECRETS_KEY,
    PLANE_BUNDLE_DIR: bundleDir,
    PLANE_ASSET_DIR: assetDir,
    PLANE_BROWSER_ARTIFACT_DIR: join(root, 'browser-artifacts'),
    // The defaults (/var/lib/openflare/plane-metrics, plane-logs) only exist in the image.
    PLANE_METRICS_DIR: join(root, 'plane-metrics'),
    PLANE_LOGS_DIR: join(root, 'plane-logs'),
    PLANE_DEFAULT_WORKER_DOMAIN: workerDomain,
  }
  const migrate = spawnSync('node', ['apps/plane/dist/migrate.js'], {
    cwd: ROOT,
    env: { ...process.env, ...planeEnv },
    stdio: 'inherit',
  })
  assert.equal(migrate.status, 0, 'plane migrate failed')
  start('plane', 'node', ['apps/plane/dist/main.js'], { cwd: ROOT, env: planeEnv })
  await waitHealth(`${PLANE_URL}/healthz`, 'plane healthz')

  const { resolvePlaneSigningKey } = await import(
    pathToFileURL(join(ROOT, 'apps/plane/dist/signing.js')).href
  )
  const key = resolvePlaneSigningKey(SIGNING_SECRET)

  // Cell + worker + hostname.
  assert.equal((await api('POST', '/api/v1/cells', { cellId: cell })).status, 201)
  const issued = await api('POST', `/api/v1/cells/${cell}/token`)
  assert.equal(issued.status, 201)
  assert.ok(issued.body?.data?.token)
  await writeFile(cellTokenFile, `${issued.body.data.token}\n`, { mode: 0o600 })
  await chmod(cellTokenFile, 0o600)
  assert.equal((await api('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status, 201)
  assert.equal(
    (await api('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status,
    201
  )
  const detail = await api('GET', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}`)
  assert.equal(detail.status, 200)
  assert.ok(
    detail.body.data.hostnames.some(
      (host) => host.hostname === hostname && host.kind === 'MANAGED' && host.status === 'VERIFIED'
    ),
    'worker creation must assign a verified hostname before ingress'
  )

  let manifestDigest = ''
  if (!STUB) {
    const assetBody = Buffer.from('asset-ok')
    const objectDigest = createHash('sha256').update(assetBody).digest('hex')
    assert.equal(
      (
        await api(
          'PUT',
          `/api/v1/cells/${cell}/teams/${team}/assets/objects/${objectDigest}`,
          assetBody,
          true
        )
      ).status,
      201
    )
    const manifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        htmlHandling: 'auto-trailing-slash',
        notFoundHandling: 'none',
        files: [
          {
            path: '/index.html',
            sha256: objectDigest,
            size: assetBody.byteLength,
            mime: 'text/html',
          },
        ],
      })
    )
    manifestDigest = createHash('sha256').update(manifestBytes).digest('hex')
    assert.equal(
      (
        await api(
          'PUT',
          `/api/v1/cells/${cell}/teams/${team}/assets/manifests/${manifestDigest}`,
          manifestBytes,
          true
        )
      ).status,
      201
    )
    assetsBinding = [
      {
        name: 'ASSETS',
        type: 'ASSETS',
        resourceId: manifestDigest,
        permissionRead: true,
        permissionWrite: false,
      },
    ]
  }

  const ofHostConfigPath = join(root, 'of-host.toml')
  const ofProviderConfigPath = join(root, 'of-provider.toml')
  const cellControllerConfigPath = join(root, 'cell-controller.toml')
  const render = STUB
    ? `[render]
mode = "stub"
quotas = true
`
    : `[render]
mode = "capnp"
facadeManifest = ${q(join(FACADE_DIR, 'manifest.json'))}
bindingBackendDir = ${q(listenersDir)}
systemCompatDate = "2024-09-25"
systemCompatFlags = []
quotas = true
`
  await writeFile(
    ofProviderConfigPath,
    `cellId = ${q(cell)}
listenerDir = ${q(listenersDir)}
operationTimeoutMs = 30000
tenantConcurrency = 16
globalConcurrency = 64

[desired]
path = ${q(join(delivery, 'envelope.json'))}
trustedKeys = [{ keyId = ${q(key.keyId)}, publicKey = ${q(key.publicKey)} }]
reloadMs = 200
graceVersions = 1

[assets]
dir = ${q(assetDir)}
`,
    { mode: 0o600 }
  )
  await writeFile(
    ofHostConfigPath,
    `cellId = ${q(cell)}
workerdBinary = ${q(STUB ? STUB_BIN : WORKERD_BIN)}
workDir = ${q(workDir)}
cacheDir = ${q(cacheDir)}
doStorageDir = ${q(doDir)}
allowLocalDurability = true
listenAddr = "127.0.0.1:${ingressPort}"
controlListen = "127.0.0.1:${controlPort}"

[desired]
path = ${q(join(delivery, 'envelope.json'))}
podId = "pod-0"
assignmentFile = ${q(join(delivery, 'assignment.json'))}
fenceFile = ${q(join(stateDir, 'of-host-fence.json'))}
trustedKeys = [{ keyId = ${q(key.keyId)}, publicKey = ${q(key.publicKey)} }]
reloadMs = 200
graceVersions = 1

${render}
[bundles]
baseUrl = ${q(`${PLANE_URL}/api/internal/clusters/${cell}`)}
tokenFile = ${q(cellTokenFile)}
requestTimeoutMs = 5000
deadlineMs = 15000
maxAttempts = 3
maxBytes = 33554432

[assets]
dir = ${q(assetDir)}
baseUrl = ${q(`${PLANE_URL}/api/internal/clusters/${cell}`)}
tokenFile = ${q(cellTokenFile)}

[supervisor]
readyTimeoutMs = 15000
probeTimeoutMs = 200
killGraceMs = 1000
backoffBaseMs = 200
backoffMaxMs = 3000
failWindowMs = 180000

[ingress]
requestTimeoutMs = 30000
connectTimeoutMs = 500
maxBodyBytes = 1048576

[geoip]
enabled = false
`,
    { mode: 0o600 }
  )
  await writeFile(
    cellControllerConfigPath,
    `cell_id = ${q(cell)}
control_plane_url = ${q(PLANE_URL)}
allow_insecure_http = true
token_file = ${q(cellTokenFile)}
health_listen = "127.0.0.1:${healthPort}"
poll_interval_secs = 1
cron_holder = "fullstack"
fence_file = ${q(join(stateDir, 'fence.json'))}
cron_state_dir = ${q(stateDir)}
replicas = 1
egress_required = false

[[trusted_keys]]
keyId = ${q(key.keyId)}
publicKey = ${q(key.publicKey)}

[[pods]]
id = "pod-0"
dir = ${q(delivery)}
readyz = ${q(`http://127.0.0.1:${controlPort}`)}

[report]
enabled = false
`,
    { mode: 0o600 }
  )

  // Start the cell controller first: a fresh cell has no capability
  // inventory until its controller acks a publication (the plane signs a
  // bootstrap one on the first desired pull), and version creation fails
  // closed on a null inventory for anything gated, like the ASSETS binding
  // below (#911). Wait for the report, then deploy v1. The controller writes
  // the envelope/assignment; of-host starts once both exist.
  start('cell-controller', CELL_CONTROLLER_BIN, [cellControllerConfigPath], {
    env: { RUST_LOG: 'info' },
  })
  await waitFor(
    async () => {
      const result = await api('GET', `/api/v1/cells/${cell}`)
      return result.status === 200 && result.body?.data?.capabilities?.assets === true
    },
    'cell capability report',
    60_000,
    250
  )

  const v1 = bundle('v1')
  await uploadBundle(v1)
  const rev1 = await deploy(v1, `v1-${suffix}`, assetsBinding)
  await waitFor(
    async () =>
      existsSync(join(delivery, 'envelope.json')) && existsSync(join(delivery, 'assignment.json')),
    'cell envelope + assignment',
    60_000,
    200
  )
  if (!STUB) {
    start('of-provider', OF_PROVIDER_BIN, ['--config', ofProviderConfigPath], {
      env: {
        RUST_LOG: 'info',
        OF_CURSOR_SECRET: 'fullstack-cursor-secret-0123456789abcdef',
      },
    })
    await waitFor(
      async () => {
        try {
          return (await readdir(listenersDir)).some((name) => name.endsWith('.sock'))
        } catch {
          return false
        }
      },
      'of-provider listeners',
      30_000,
      200
    )
  }
  start('of-host', OF_HOST_BIN, ['--config', ofHostConfigPath], { env: { RUST_LOG: 'info' } })
  await waitHealth(`http://127.0.0.1:${controlPort}/readyz`, 'of-host readyz', 60_000)
  try {
    await waitPublication(rev1)
  } catch (error) {
    try {
      const ready = await fetch(`http://127.0.0.1:${controlPort}/readyz`)
      console.error(`readyz ${ready.status}: ${await ready.text()}`)
    } catch (readyError) {
      console.error(`readyz request failed: ${readyError}`)
    }
    throw error
  }

  const expectedV1 = STUB ? 'stub ok' : 'v1'
  const first = await waitFor(
    async () => {
      const response = await workerRequest(ingressPort)
      return response.status === 200 && response.body.includes(expectedV1) ? response : false
    },
    `ingress ${expectedV1}`,
    60_000,
    250
  )
  assert.match(first.body, /asset-ok|stub ok/)
  console.log(`v1 served: ${first.body.trim().slice(0, 80)}`)

  // Restarting of-host with the same durable state directory must keep the
  // persisted desired-revision fence and its watermark intact.
  const ofHostFencePath = join(stateDir, 'of-host-fence.json')
  const fenceBefore = await waitFor(
    async () => {
      try {
        const fence = JSON.parse(await readFile(ofHostFencePath, 'utf8'))
        return Number.isInteger(fence.revision) && fence.revision > 0 ? fence : false
      } catch {
        return false
      }
    },
    'of-host desired revision fence',
    30_000,
    200
  )
  await stopNamed('of-host', 35_000)
  start('of-host', OF_HOST_BIN, ['--config', ofHostConfigPath], { env: { RUST_LOG: 'info' } })
  await waitHealth(`http://127.0.0.1:${controlPort}/readyz`, 'of-host readyz after restart', 60_000)
  const fenceAfter = JSON.parse(await readFile(ofHostFencePath, 'utf8'))
  assert.equal(fenceAfter.revision, fenceBefore.revision, 'of-host restart keeps fence revision')
  assert.equal(
    fenceAfter.envelopeDigest,
    fenceBefore.envelopeDigest,
    'of-host restart keeps fence envelope digest'
  )
  const resumed = await waitFor(
    async () => {
      const response = await workerRequest(ingressPort)
      return response.status === 200 && response.body.includes(expectedV1) ? response : false
    },
    `ingress ${expectedV1} after of-host restart`,
    60_000,
    250
  )
  assert.match(resumed.body, /asset-ok|stub ok/)

  // v2: upload + redeploy/publish; the old generation may serve v1 during
  // the switch, so poll until the new code answers.
  const v2 = bundle('v2')
  await uploadBundle(v2)
  const rev2 = await deploy(v2, `v2-${suffix}`, assetsBinding)
  await waitPublication(rev2)
  const expectedV2 = STUB ? 'stub ok' : 'v2'
  const second = await waitFor(
    async () => {
      const response = await workerRequest(ingressPort)
      return response.status === 200 && response.body.includes(expectedV2) ? response : false
    },
    `ingress ${expectedV2}`,
    90_000,
    250
  )
  assert.match(second.body, /asset-ok|stub ok/)
  console.log(`v2 served: ${second.body.trim().slice(0, 80)}`)
  console.log(
    `OK: full-stack e2e passed (cell ${cell}, revisions ${rev1}→${rev2}, ${
      STUB ? 'stub workerd' : 'real workerd'
    })`
  )

  await stopAll()
  if (!KEEP) await rm(root, { recursive: true, force: true })
}

main().catch(async (error) => {
  console.error(`FULL-STACK E2E FAILED: ${error.stack ?? error}`)
  dumpLogs()
  await stopAll()
  process.exit(1)
})
