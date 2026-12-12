// Real end-to-end build pipeline e2e (docs/image-build-pipeline.md §18,
// issue #495). The release-matrix `e2e-build-pipeline` job brings the
// clean-host stack up (plane + cell + builds profile: first-party registry
// behind its auth shim + pull-model build-runner); this script drives the
// public plane API only:
//
//   1. oversized upload is refused with OF_BUILD_CONTEXT_TOO_LARGE;
//   2. a small Dockerfile app is uploaded, built by the real build-runner,
//      pushed to the first-party registry and activated digest-pinned —
//      the build steps themselves prove the metadata endpoint and the
//      plane hostname are unreachable (the image only builds when every
//      probe fails, and the app serves that proof);
//   3. a second uploadBuild replaces it (serves v2);
//   4. a failed build (BUILD_FAILED) and a canceled build (CANCELED)
//      leave the previous deployment active and serving;
//   5. rollback reactivates the first upload-built deployment from its
//      stored digest spec without enqueueing a new build.
//
// The lane's plane upload cap is 1 MiB (see
// .github/docker-compose.build-pipeline.yml), so the oversized case is one
// byte over the reported cap. Everything runs against the loopback plane
// and ingress ports the compose stack publishes.
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { gzipSync } from 'node:zlib'

const PLANE = 'http://127.0.0.1:8787'
const INGRESS = new URL(process.env.OPENFLARE_E2E_INGRESS ?? 'http://127.0.0.1:8080')
const ADMIN = process.env.PLANE_ADMIN_TOKEN
const CELL = process.env.OF_CELL_ID ?? 'local'
const REGISTRY_HOST = process.env.BUILD_PIPELINE_REGISTRY_HOST ?? 'registry.openflare.test:5000'
const suffix = Math.random().toString(36).slice(2, 7)
const team = `bp-${suffix}`
const name = `bp-${suffix}`

assert.ok(ADMIN, 'PLANE_ADMIN_TOKEN is required')

const api = async (method, path, body) => {
  const headers = { authorization: `Bearer ${ADMIN}` }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${PLANE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return {
    status: res.status,
    body: (res.headers.get('content-type') ?? '').includes('json')
      ? JSON.parse(text || 'null')
      : text,
  }
}

async function data(method, path, body) {
  const res = await api(method, path, body)
  assert.ok([200, 201, 202].includes(res.status), `${method} ${path}: ${JSON.stringify(res.body)}`)
  return res.body.data
}

async function waitFor(fn, label, timeoutMs = 600_000, intervalMs = 2000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      if (error?.fatal) throw error
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`)
}

const ingress = (host, pathname = '/') =>
  new Promise((resolve, reject) => {
    const req = request(
      new URL(pathname, INGRESS),
      { headers: { host, connection: 'close' }, timeout: 30_000 },
      (res) => {
        let body = ''
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode, body }))
      }
    )
    req.on('timeout', () => req.destroy(new Error('ingress request timed out')))
    req.on('error', reject)
    req.end()
  })

// ---- tar.gz contexts -------------------------------------------------------
// Minimal ustar writer (the plane test suite carries the same helper): the
// runner's extractor is the authority on entry safety, so the fixture only
// needs well-formed regular files.
function tarBlock(fileName, content) {
  const octal = (value, width) => value.toString(8).padStart(width - 1, '0') + '\0'
  const bytes = Buffer.from(content)
  const block = Buffer.alloc(512)
  block.write(fileName, 0, 100, 'utf8')
  block.write(octal(0o644, 8), 100, 'ascii')
  block.write(octal(0, 8), 108, 'ascii')
  block.write(octal(0, 8), 116, 'ascii')
  block.write(octal(bytes.byteLength, 12), 124, 'ascii')
  block.write(octal(0, 12), 136, 'ascii')
  block.write('        ', 148, 'ascii')
  block.write('0', 156, 'ascii')
  block.write('ustar\0', 257, 'ascii')
  block.write('00', 263, 'ascii')
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  const padded = Buffer.alloc(Math.ceil(bytes.byteLength / 512) * 512)
  bytes.copy(padded)
  return [block, padded]
}

const tarGz = (files) =>
  gzipSync(
    Buffer.concat([
      ...Object.entries(files).flatMap(([n, c]) => tarBlock(n, c)),
      Buffer.alloc(1024),
    ])
  )

const SERVER_JS = `const http = require('node:http')
const fs = require('node:fs')
const version = fs.readFileSync('/app/version.txt', 'utf8').trim()
const egress = fs.existsSync('/app/egress.txt') ? fs.readFileSync('/app/egress.txt', 'utf8').trim() : 'missing'
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ version, egress }))
}).listen(8080)
`

// The RUN probe is the §18 egress assertion made inside the build: the
// image only builds when every probe destination is unreachable, and the
// deployed app serves the marker the probe wrote.
const goodDockerfile = `FROM node:22-alpine
WORKDIR /app
COPY server.js version.txt ./
RUN for url in http://169.254.169.254/latest/meta-data/ http://169.254.170.2/latest/meta-data/ http://plane:8787/healthz; do if wget -q -T 5 -O /dev/null "$url"; then echo "build step reached $url"; exit 1; fi; done; printf blocked > egress.txt
EXPOSE 8080
CMD ["node", "server.js"]
`

const appContext = (version, dockerfile = goodDockerfile) =>
  tarGz({ Dockerfile: dockerfile, 'server.js': SERVER_JS, 'version.txt': `${version}\n` })

// ---- plane helpers -----------------------------------------------------------
const base = `/api/v1/cells/${CELL}/teams/${team}/containers`

async function uploadContext(bytes) {
  const res = await fetch(`${PLANE}${base}/${name}/uploads`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/gzip' },
    body: bytes,
  })
  const body = await res.json()
  assert.equal(res.status, 201, `upload: ${JSON.stringify(body)}`)
  return body.data
}

const getContainer = async () => (await data('GET', `${base}/${name}`)).container

const listDeployments = async () => (await data('GET', `${base}/${name}/deployments`)).deployments

async function waitForDeployment(deploymentId, predicate, label, timeoutMs = 900_000) {
  return waitFor(
    async () => {
      const found = (await listDeployments()).find((d) => d.deploymentId === deploymentId)
      if (!found) return false
      if (predicate(found)) return found
      // A terminal deployment never reaches another state: report its error
      // now instead of waiting out the whole timeout.
      if (['FAILED', 'CANCELED'].includes(found.status)) {
        const error = new Error(
          `${label}: deployment ended ${found.status}: ${JSON.stringify({ error: found.error, build: found.build })}`
        )
        error.fatal = true
        throw error
      }
      return false
    },
    label,
    timeoutMs
  )
}

async function waitServing(host, version) {
  return waitFor(
    async () => {
      const res = await ingress(host, '/')
      if (res.status !== 200) return false
      const body = JSON.parse(res.body)
      return body.version === version && body.egress === 'blocked' ? body : false
    },
    `app serves ${version} with build-time egress blocked`,
    600_000,
    3000
  )
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const digestRefPattern = new RegExp(
  `^${escapeRegExp(REGISTRY_HOST)}/${escapeRegExp(team)}/${escapeRegExp(name)}@sha256:[0-9a-f]{64}$`
)

// ---- stack readiness ---------------------------------------------------------
await waitFor(async () => (await fetch(`${PLANE}/healthz`)).ok, 'plane healthz', 180_000)
await waitFor(
  async () => {
    const capabilities = (await data('GET', `/api/v1/cells/${CELL}`)).capabilities
    return capabilities?.containers === true && capabilities?.standaloneContainers === true
  },
  `cell ${CELL} containers and standalone capabilities`,
  300_000
)
console.log(`ok capability: cell ${CELL} reports containers and standaloneContainers`)

const settings = await data('GET', '/api/v1/image-builds/settings')
assert.equal(settings.enabled, true, 'image builds must be enabled in this lane')
assert.ok(settings.maxUploadBytes > 0, 'upload cap reported')
console.log(`ok settings: image builds enabled, upload cap ${settings.maxUploadBytes} bytes`)

const createdTeam = await api('POST', '/api/v1/teams', { teamId: team, name: 'Build Pipeline E2E' })
assert.equal(createdTeam.status, 201, JSON.stringify(createdTeam.body))

// ---- oversized upload ---------------------------------------------------------
async function expectOversizedUpload(label) {
  const body = Buffer.alloc(settings.maxUploadBytes + 1, 'a')
  const res = await fetch(`${PLANE}${base}/${name}/uploads`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${ADMIN}`,
      'content-type': 'application/gzip',
      'content-length': String(body.byteLength),
    },
    body,
  })
  const parsed = await res.json().catch(() => null)
  assert.equal(res.status, 413, `${label}: ${JSON.stringify(parsed)}`)
  assert.equal(
    parsed?.error?.code,
    'OF_BUILD_CONTEXT_TOO_LARGE',
    `${label}: ${JSON.stringify(parsed)}`
  )
  console.log(`ok oversized: ${label} refused with OF_BUILD_CONTEXT_TOO_LARGE`)
}

await expectOversizedUpload('upload one byte over the cap')

// ---- v1: create from upload ---------------------------------------------------
const v1Upload = await uploadContext(appContext('v1'))
const created = await data('POST', `/api/v1/cells/${CELL}/teams/${team}/containers`, {
  name,
  source: { upload: v1Upload.uploadId },
  ports: [{ name: 'http', containerPort: 8080 }],
  autoDomain: true,
  instance: 'basic',
})
assert.equal(created.deployment.status, 'BUILDING', JSON.stringify(created.deployment))
assert.equal(created.deployment.source, 'upload')
const v1DeploymentId = created.deployment.deploymentId
console.log(
  `ok create: v1 queued as build ${created.deployment.buildId} (deployment ${v1DeploymentId})`
)

const v1 = await waitForDeployment(
  v1DeploymentId,
  (d) => d.status === 'ACTIVE',
  'v1 build activates'
)
assert.equal(v1.build?.status, 'SUCCEEDED', JSON.stringify(v1.build))
// `spec` carries the full repository@digest reference; `imageDigest` is
// the bare digest. Assert both against the first-party registry namespace.
const v1Ref = v1.spec?.imageDigest ?? v1.spec?.image ?? ''
assert.match(
  v1Ref,
  digestRefPattern,
  `v1 deployment must be digest-pinned to the first-party registry, got ${v1Ref}`
)
assert.equal(v1.imageDigest, v1Ref.split('@')[1])
console.log(`ok build: v1 pushed and activated digest-pinned (${v1Ref})`)

const containerAfterV1 = await getContainer()
assert.equal(containerAfterV1.activeDeploymentId, v1DeploymentId)
const host = containerAfterV1.hostnames.find((h) => h.kind === 'MANAGED')?.hostname
assert.ok(host, `managed hostname present: ${JSON.stringify(containerAfterV1.hostnames)}`)

const servedV1 = await waitServing(host, 'v1')
assert.deepEqual(servedV1, { version: 'v1', egress: 'blocked' })
console.log(`ok serve: ${host} serves v1; metadata and plane were unreachable during its build`)

// An oversized upload now that a deployment exists must not disturb it.
await expectOversizedUpload('oversized upload with a live deployment')
assert.equal((await getContainer()).activeDeploymentId, v1DeploymentId)
assert.deepEqual(await waitServing(host, 'v1'), { version: 'v1', egress: 'blocked' })
console.log('ok oversized: previous deployment still active and serving v1')

// ---- v2: deploy from upload -----------------------------------------------------
async function deployContext(bytes, label) {
  const uploaded = await uploadContext(bytes)
  const res = await api('POST', `${base}/${name}/deployments`, {
    source: { upload: uploaded.uploadId },
  })
  assert.equal(res.status, 202, `${label}: ${JSON.stringify(res.body)}`)
  console.log(`ok deploy: ${label} queued as build ${res.body.data.deployment.buildId}`)
  return res.body.data.deployment
}

const v2Queued = await deployContext(appContext('v2'), 'v2')
assert.equal(v2Queued.status, 'BUILDING')
assert.equal(
  (await getContainer()).activeDeploymentId,
  v1DeploymentId,
  'v1 stays active while v2 builds'
)

const v2 = await waitForDeployment(
  v2Queued.deploymentId,
  (d) => d.status === 'ACTIVE',
  'v2 build activates'
)
const v2Ref = v2.spec?.imageDigest ?? v2.spec?.image ?? ''
assert.match(v2Ref, digestRefPattern, `v2 deployment must be digest-pinned, got ${v2Ref}`)
assert.equal(v2.imageDigest, v2Ref.split('@')[1])
assert.notEqual(v2Ref, v1Ref, 'v2 must be a new digest')
assert.deepEqual(await waitServing(host, 'v2'), { version: 'v2', egress: 'blocked' })
console.log(`ok serve: ${host} serves v2 (${v2Ref})`)

// ---- failed build -----------------------------------------------------------------
const failedQueued = await deployContext(
  appContext(
    'broken',
    `FROM node:22-alpine
WORKDIR /app
COPY server.js version.txt ./
RUN echo intentional-failure >&2; exit 1
EXPOSE 8080
CMD ["node", "server.js"]
`
  ),
  'broken build'
)
const failed = await waitForDeployment(
  failedQueued.deploymentId,
  (d) => d.status === 'FAILED',
  'broken build reaches FAILED'
)
assert.equal(failed.error?.code, 'BUILD_FAILED', JSON.stringify(failed.error))
assert.equal(
  (await getContainer()).activeDeploymentId,
  v2.deploymentId,
  'failed build keeps v2 active'
)
assert.deepEqual(await waitServing(host, 'v2'), { version: 'v2', egress: 'blocked' })
console.log('ok failure: broken build reports BUILD_FAILED and v2 keeps serving')

// ---- canceled build -----------------------------------------------------------------
const PREFIX = 'FROM node:22-alpine\nWORKDIR /app\nCOPY server.js version.txt ./\n'
const canceledQueued = await deployContext(
  appContext('slow', `${PREFIX}RUN sleep 900\nEXPOSE 8080\nCMD ["node", "server.js"]\n`),
  'slow build'
)
await waitForDeployment(
  canceledQueued.deploymentId,
  (d) => ['PREPARING', 'BUILDING', 'PUSHING'].includes(d.build?.status),
  'slow build is claimed by the runner'
)
const canceled = await api(
  'POST',
  `${base}/${name}/deployments/${canceledQueued.deploymentId}/cancel`
)
assert.equal(canceled.status, 202, JSON.stringify(canceled.body))
const canceledDeployment = await waitForDeployment(
  canceledQueued.deploymentId,
  (d) => d.status === 'CANCELED',
  'canceled build reaches CANCELED'
)
assert.equal(canceledDeployment.error?.code, 'CANCELED', JSON.stringify(canceledDeployment.error))
assert.equal(
  (await getContainer()).activeDeploymentId,
  v2.deploymentId,
  'canceled build keeps v2 active'
)
assert.deepEqual(await waitServing(host, 'v2'), { version: 'v2', egress: 'blocked' })
console.log('ok cancel: slow build reports CANCELED and v2 keeps serving')

// ---- rollback without rebuild ---------------------------------------------------------
const buildIdsBefore = new Set((await listDeployments()).map((d) => d.buildId).filter(Boolean))
const plan = await data('GET', `${base}/${name}/rollback/${v1DeploymentId}/plan`)
assert.equal(plan.plan.rollbackable, true, JSON.stringify(plan.plan))
const rollback = await api('POST', `${base}/${name}/rollback`, {
  deploymentId: v1DeploymentId,
  confirmation: {
    activeDeploymentId: plan.plan.activeDeploymentId,
    mode: plan.plan.mode,
    envDiff: plan.envDiff,
  },
})
assert.equal(rollback.status, 200, JSON.stringify(rollback.body))
assert.equal(rollback.body.data.deployment.status, 'ACTIVE')
assert.equal(rollback.body.data.deployment.buildId, null, 'rollback must not enqueue a build')
const rollbackRef =
  rollback.body.data.deployment.spec?.imageDigest ?? rollback.body.data.deployment.spec?.image ?? ''
assert.equal(rollbackRef, v1Ref, 'rollback restores the exact v1 digest spec')
const buildIdsAfter = new Set((await listDeployments()).map((d) => d.buildId).filter(Boolean))
assert.deepEqual(
  [...buildIdsAfter].sort(),
  [...buildIdsBefore].sort(),
  'rollback enqueued no new build'
)
assert.deepEqual(await waitServing(host, 'v1'), { version: 'v1', egress: 'blocked' })
console.log('ok rollback: v1 digest reactivated without a rebuild and serves again')

console.log('build pipeline e2e passed')
