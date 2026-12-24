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
//      stored digest spec without enqueueing a new build;
//   6. the per-owner build cache (docs/build-cache.md §13.3): a cold build,
//      an unchanged rebuild at a 1.0 hit ratio, a one-file change with a
//      partial ratio, a build-arg change that starts cold (and the original
//      arg reattaching warm), and secret rotation through the build
//      environment — each step read back from the build stage log summary,
//      with the secret sentinel scanned for in the build logs, the image
//      history and every saved layer;
//   7. the runner's loopback Prometheus endpoint answers inside the runner
//      container and is unreachable from the host namespace.
//
// The lane's plane upload cap is 1 MiB (see
// .github/docker-compose.build-pipeline.yml), so the oversized case is one
// byte over the reported cap. Everything runs against the loopback plane
// and ingress ports the compose stack publishes.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { request } from 'node:http'
import { promisify } from 'node:util'
import { gzipSync, gunzipSync } from 'node:zlib'

const execFileAsync = promisify(execFile)

const PLANE = 'http://127.0.0.1:8787'
const INGRESS = new URL(process.env.OPENFLARE_E2E_INGRESS ?? 'http://127.0.0.1:8080')
const ADMIN = process.env.PLANE_ADMIN_TOKEN
const CELL = process.env.OF_CELL_ID ?? 'local'
const REGISTRY_HOST = process.env.BUILD_PIPELINE_REGISTRY_HOST ?? 'registry.openflare.test'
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
        throw Object.assign(
          new Error(
            `${label}: deployment ended ${found.status}: ${JSON.stringify({ error: found.error, build: found.build })}`
          ),
          { fatal: true }
        )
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

// Image builds depend on the capability-gated Apps feature, and the plane
// resolves features from a cache that follows cell reports; wait for the
// effective state instead of reading it once.
let settings = await data('GET', '/api/v1/image-builds/settings')
if (settings.enabled !== true) {
  settings = await waitFor(
    async () => {
      const next = await data('GET', '/api/v1/image-builds/settings')
      return next.enabled === true ? next : null
    },
    'image builds enabled in this lane',
    60_000,
    1000
  )
}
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

// ---- build cache (§13.3) -----------------------------------------------------
// A dedicated container exercises the per-owner cache through the real
// runner: the lane pins BUILD_CACHE_MODE=per-project, so every ratio below
// is read back from the stored build stage log summary the runner wrote.
const cacheName = `bp-cache-${suffix}`
const cacheBase = `/api/v1/cells/${CELL}/teams/${team}/containers`
const cacheContainerBase = `${cacheBase}/${cacheName}`

const CACHE_SERVER_JS = `const http = require('node:http')
const fs = require('node:fs')
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : 'missing')
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({
    version: read('/app/version.txt'),
    release: read('/app/release.txt'),
    secret: read('/app/secret-present.txt'),
    egress: read('/app/egress.txt'),
  }))
}).listen(8080)
`

const cacheDockerfile = `FROM node:22-alpine
ARG RELEASE=unset
WORKDIR /app
COPY package.json ./
RUN printf deps > /app/deps.txt
COPY server.js version.txt ./
RUN printf '%s' "$RELEASE" > /app/release.txt
RUN --mount=type=secret,id=CACHE_SENTINEL,required=false sh -c 'if [ -s /run/secrets/CACHE_SENTINEL ]; then printf present > /app/secret-present.txt; else printf absent > /app/secret-present.txt; fi'
RUN for url in http://169.254.169.254/latest/meta-data/ http://169.254.170.2/latest/meta-data/ http://plane:8787/healthz; do if wget -q -T 5 -O /dev/null "$url"; then echo "build step reached $url"; exit 1; fi; done; printf blocked > egress.txt
EXPOSE 8080
CMD ["node", "server.js"]
`

const cacheContext = (version) =>
  tarGz({
    Dockerfile: cacheDockerfile,
    'package.json': '{"name":"cache-app"}\n',
    'server.js': CACHE_SERVER_JS,
    'version.txt': `${version}\n`,
  })

const listCacheDeployments = async () =>
  (await data('GET', `${cacheContainerBase}/deployments`)).deployments

async function waitCacheDeployment(deploymentId, label, timeoutMs = 900_000) {
  return waitFor(
    async () => {
      const found = (await listCacheDeployments()).find((d) => d.deploymentId === deploymentId)
      if (!found) return false
      if (found.status === 'ACTIVE') return found
      if (['FAILED', 'CANCELED'].includes(found.status)) {
        throw Object.assign(
          new Error(
            `${label}: deployment ended ${found.status}: ${JSON.stringify({ error: found.error, build: found.build })}`
          ),
          { fatal: true }
        )
      }
      return false
    },
    label,
    timeoutMs
  )
}

/** Uploads are bound to the container name in the URL. */
async function uploadCacheContext(bytes) {
  const res = await fetch(`${PLANE}${cacheContainerBase}/uploads`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/gzip' },
    body: bytes,
  })
  const body = await res.json()
  assert.equal(res.status, 201, `cache upload: ${JSON.stringify(body)}`)
  return body.data
}

async function deployCacheContext(bytes, release, label) {
  const uploaded = await uploadCacheContext(bytes)
  const res = await api('POST', `${cacheContainerBase}/deployments`, {
    source: { upload: uploaded.uploadId, buildArgs: { RELEASE: release } },
  })
  assert.equal(res.status, 202, `${label}: ${JSON.stringify(res.body)}`)
  console.log(`ok cache deploy: ${label} queued as build ${res.body.data.deployment.buildId}`)
  return res.body.data.deployment
}

/** Concatenated stored stage logs for one cache deployment. */
async function cacheBuildLogs(deploymentId) {
  const listing = await data('GET', `${cacheContainerBase}/deployments/${deploymentId}/logs`)
  const attempts = listing.logs.filter((log) => log.stage === 'build').map((log) => log.attempt)
  assert.ok(attempts.length > 0, `build stage log present for ${deploymentId}`)
  const attempt = Math.max(...attempts)
  const stages = {}
  for (const stage of ['prepare', 'build', 'push']) {
    const detail = await data(
      'GET',
      `${cacheContainerBase}/deployments/${deploymentId}/logs/${attempt}/${stage}`
    )
    stages[stage] = `${detail.log.stdout ?? ''}\n${detail.log.stderr ?? ''}`
  }
  return stages
}

function parseCacheSummary(stdout) {
  const match = /cache: (\d+)\/(\d+) steps reused \(([0-9.]+)%\)/.exec(stdout)
  assert.ok(match, `cache summary line present in build log:\n${stdout.slice(-2000)}`)
  return {
    hits: Number(match[1]),
    total: Number(match[2]),
    percent: Number(match[3]),
    secretChanged: /secret generation changed: yes/.test(stdout),
    stdout,
  }
}

async function waitCacheServing(cacheHost, expected, label) {
  return waitFor(
    async () => {
      const res = await ingress(cacheHost, '/')
      if (res.status !== 200) return false
      const body = JSON.parse(res.body)
      return Object.entries(expected).every(([key, value]) => body[key] === value) ? body : false
    },
    label,
    600_000,
    3000
  )
}

async function runCacheStep(label, { version, release, ratio, secretChanged = undefined, served }) {
  const queued = await deployCacheContext(cacheContext(version), release, label)
  const active = await waitCacheDeployment(queued.deploymentId, `${label} activates`)
  const stages = await cacheBuildLogs(active.deploymentId)
  const summary = parseCacheSummary(stages.build)
  assert.ok(summary.total > 0, `${label}: cacheable steps reported`)
  if (ratio === 'zero') {
    assert.equal(
      summary.hits,
      0,
      `${label}: cold start reuses nothing (${summary.stdout.match(/cache:.*/)?.[0]})`
    )
  } else if (ratio === 'full') {
    assert.equal(
      summary.hits,
      summary.total,
      `${label}: unchanged rebuild hits every step\n${summary.stdout.slice(-4000)}`
    )
    assert.equal(summary.percent, 100, `${label}: hit ratio is 1.0`)
  } else {
    assert.ok(
      summary.hits > 0 && summary.hits < summary.total,
      `${label}: one-file change reuses earlier steps only (${summary.hits}/${summary.total})\n${summary.stdout.slice(-4000)}`
    )
  }
  if (secretChanged !== undefined) {
    assert.equal(summary.secretChanged, secretChanged, `${label}: secret generation flag`)
  }
  const servedBody = await waitCacheServing(cacheHost, served, `${label} serves`)
  console.log(
    `ok cache: ${label} summary ${summary.hits}/${summary.total} (${summary.percent}%), secret-changed=${summary.secretChanged}, serving ${JSON.stringify(servedBody)}`
  )
  return { active, stages, summary }
}

const SENTINEL_A = 'cache-sentinel-alpha-4f8c2d91'
const SENTINEL_B = 'cache-sentinel-beta-77aa10c3'

function sentinelVariants(sentinel) {
  return [sentinel, Buffer.from(sentinel, 'utf8').toString('base64'), encodeURIComponent(sentinel)]
}

function assertNoSentinelText(text, sentinels, label) {
  for (const sentinel of sentinels) {
    for (const variant of sentinelVariants(sentinel)) {
      assert.equal(text.includes(variant), false, `${label} must not contain the secret sentinel`)
    }
  }
}

function assertNoSentinelBytes(buffer, sentinels, label) {
  for (const sentinel of sentinels) {
    for (const variant of sentinelVariants(sentinel)) {
      assert.equal(
        buffer.includes(Buffer.from(variant, 'utf8')),
        false,
        `${label} must not contain the secret sentinel`
      )
    }
  }
}

/** Minimal ustar reader for `docker save` output (regular entries only). */
function tarEntries(buffer) {
  /** @type {{ name: string, data: Buffer }[]} */
  const entries = []
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    const size = Number.parseInt(
      header.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0',
      8
    )
    if (Number.isNaN(size) || size < 0) break
    entries.push({ name, data: buffer.subarray(offset + 512, offset + 512 + size) })
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}

async function assertImageHasNoSentinel(ref, sentinels, label) {
  // The image reaches the host engine when the runtime rolls the new
  // deployment out. A step whose served answer matches the previous build
  // (secret rotation keeps `secret: present`) can pass before that rollout,
  // so wait for the digest to land instead of racing it.
  let inspected = null
  let lastError
  const deadline = Date.now() + 180_000
  while (inspected === null) {
    try {
      inspected = await execFileAsync('docker', ['image', 'inspect', ref], {
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
      })
    } catch (error) {
      lastError = error
      if (Date.now() > deadline) {
        throw new Error(
          `${label}: ${ref} never reached the host engine: ${lastError.stderr ?? lastError.message}`,
          { cause: error }
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }
  assertNoSentinelText(
    `${inspected.stdout}\n${inspected.stderr}`,
    sentinels,
    `${label} history/config`
  )
  const saved = await execFileAsync('docker', ['save', ref], {
    maxBuffer: 1024 * 1024 * 1024,
    encoding: 'buffer',
  })
  const entries = tarEntries(saved.stdout)
  assert.ok(entries.length > 0, `${label}: docker save produced layers`)
  for (const entry of entries) {
    assertNoSentinelBytes(entry.data, sentinels, `${label} layer entry ${entry.name}`)
    // Layer blobs are gzip-compressed tar archives; scan the inflated bytes
    // too, which is where a copied secret file would actually appear.
    if (entry.data[0] === 0x1f && entry.data[1] === 0x8b) {
      assertNoSentinelBytes(
        gunzipSync(entry.data),
        sentinels,
        `${label} inflated layer ${entry.name}`
      )
    }
  }
  console.log(
    `ok cache secret: ${label} sentinel absent from history, config and ${entries.length} saved entries`
  )
}

async function setCacheSecret(value) {
  const res = await fetch(`${PLANE}${cacheContainerBase}/build-environment`, {
    headers: { authorization: `Bearer ${ADMIN}` },
  })
  assert.equal(res.status, 200, `read build environment: ${res.status}`)
  const etag = res.headers.get('etag')
  assert.ok(etag, 'build environment revision returned')
  await res.text()
  const put = await fetch(`${PLANE}${cacheContainerBase}/build-environment`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${ADMIN}`,
      'content-type': 'application/json',
      'if-match': etag,
    },
    body: JSON.stringify({
      variables: [{ name: 'CACHE_SENTINEL', value, secret: true }],
    }),
  })
  const body = await put.json()
  assert.equal(put.status, 200, `set build secret: ${JSON.stringify(body)}`)
}

// Create: the first build is cold under RELEASE=one.
const cacheUpload = await uploadCacheContext(cacheContext('v1'))
const cacheCreated = await data('POST', cacheBase, {
  name: cacheName,
  source: { upload: cacheUpload.uploadId, buildArgs: { RELEASE: 'one' } },
  ports: [{ name: 'http', containerPort: 8080 }],
  autoDomain: true,
  instance: 'basic',
})
assert.equal(cacheCreated.deployment.status, 'BUILDING', JSON.stringify(cacheCreated.deployment))
const cacheFirst = await waitCacheDeployment(
  cacheCreated.deployment.deploymentId,
  'cache cold build activates'
)
const cacheFirstSummary = parseCacheSummary((await cacheBuildLogs(cacheFirst.deploymentId)).build)
assert.equal(cacheFirstSummary.hits, 0, 'first cache build starts cold')
const cacheContainer = (await data('GET', cacheContainerBase)).container
const cacheHost = cacheContainer.hostnames.find((h) => h.kind === 'MANAGED')?.hostname
assert.ok(
  cacheHost,
  `cache container hostname present: ${JSON.stringify(cacheContainer.hostnames)}`
)
assert.deepEqual(
  await waitCacheServing(
    cacheHost,
    { version: 'v1', release: 'one', secret: 'absent', egress: 'blocked' },
    'cache cold build serves'
  ),
  {
    version: 'v1',
    release: 'one',
    secret: 'absent',
    egress: 'blocked',
  }
)
console.log('ok cache: cold build serves v1 with no secret mounted yet')

// Unchanged tree in a new upload: the commit/upload identity is not in the
// key, so every step hits.
await runCacheStep('unchanged rebuild (new upload, same tree)', {
  version: 'v1',
  release: 'one',
  ratio: 'full',
  secretChanged: false,
  served: { version: 'v1', release: 'one', secret: 'absent' },
})

// One changed file: earlier steps hit, the COPY and its descendants rerun.
await runCacheStep('one-file change', {
  version: 'v2',
  release: 'one',
  ratio: 'partial',
  served: { version: 'v2', release: 'one', secret: 'absent' },
})

// A changed non-secret build argument selects a different cache scope.
await runCacheStep('build-arg change', {
  version: 'v2',
  release: 'two',
  ratio: 'zero',
  served: { version: 'v2', release: 'two', secret: 'absent' },
})

// Returning to the original argument reattaches the original state warm.
await runCacheStep('build-arg restored', {
  version: 'v2',
  release: 'one',
  ratio: 'full',
  served: { version: 'v2', release: 'one', secret: 'absent' },
})

// Adding a build secret changes the secret generation: a different state,
// reported in the summary, with the mount delivered to the step.
await setCacheSecret(SENTINEL_A)
const secretStep = await runCacheStep('secret added', {
  version: 'v2',
  release: 'one',
  ratio: 'zero',
  secretChanged: true,
  served: { version: 'v2', release: 'one', secret: 'present' },
})
for (const [stage, text] of Object.entries(secretStep.stages)) {
  assertNoSentinelText(text, [SENTINEL_A], `secret-added ${stage} log`)
}
assertNoSentinelText(
  JSON.stringify(secretStep.active),
  [SENTINEL_A],
  'secret-added deployment payload (includes the effective Dockerfile)'
)
const secretRef = secretStep.active.spec?.imageDigest ?? secretStep.active.spec?.image ?? ''
assert.ok(secretRef.includes('@sha256:'), `secret-added image reference: ${secretRef}`)
await assertImageHasNoSentinel(secretRef, [SENTINEL_A], 'secret-added image')

// Unchanged rebuilds keep hitting with the secret present.
await runCacheStep('secret unchanged rebuild', {
  version: 'v2',
  release: 'one',
  ratio: 'full',
  secretChanged: false,
  served: { version: 'v2', release: 'one', secret: 'present' },
})

// Rotating the secret value invalidates the dependent state again.
await setCacheSecret(SENTINEL_B)
const rotatedStep = await runCacheStep('secret rotated', {
  version: 'v2',
  release: 'one',
  ratio: 'zero',
  secretChanged: true,
  served: { version: 'v2', release: 'one', secret: 'present' },
})
for (const [stage, text] of Object.entries(rotatedStep.stages)) {
  assertNoSentinelText(text, [SENTINEL_A, SENTINEL_B], `secret-rotated ${stage} log`)
}
const rotatedRef = rotatedStep.active.spec?.imageDigest ?? rotatedStep.active.spec?.image ?? ''
assert.ok(rotatedRef.includes('@sha256:'), `secret-rotated image reference: ${rotatedRef}`)
await assertImageHasNoSentinel(rotatedRef, [SENTINEL_A, SENTINEL_B], 'secret-rotated image')

// ---- loopback cache metrics endpoint -----------------------------------------
const metricValue = (text, prefix) => {
  const match = new RegExp(`^${escapeRegExp(prefix)} ([0-9]+)$`, 'm').exec(text)
  return match ? Number(match[1]) : null
}
const metricsProbe = `
const res = await fetch('http://127.0.0.1:9496/metrics')
if (!res.ok) process.exit(2)
console.log(await res.text())
`
const metricsResult = await execFileAsync(
  'docker',
  ['compose', 'exec', '-T', 'build-runner', 'node', '--input-type=module', '-e', metricsProbe],
  { maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }
)
const metricsText = metricsResult.stdout
const stepHits = metricValue(metricsText, 'openflare_build_cache_steps_total{result="hit"}')
const stepMisses = metricValue(metricsText, 'openflare_build_cache_steps_total{result="miss"}')
const coldBuilds = metricValue(metricsText, 'openflare_build_cache_builds_total{cache="cold"}')
const hitBuilds = metricValue(metricsText, 'openflare_build_cache_builds_total{cache="hit"}')
assert.ok(stepHits !== null && stepHits > 0, `metrics step hits counted:\n${metricsText}`)
assert.ok(stepMisses !== null && stepMisses > 0, 'metrics step misses counted')
assert.ok(coldBuilds !== null && coldBuilds >= 3, `metrics cold builds counted (${coldBuilds})`)
assert.ok(hitBuilds !== null && hitBuilds >= 2, `metrics hit builds counted (${hitBuilds})`)
const entryCount = metricValue(metricsText, 'openflare_build_cache_entries')
assert.ok(entryCount !== null && entryCount >= 1, `metrics entries gauge (${entryCount})`)
const sizeSeries = [...metricsText.matchAll(/openflare_build_cache_size_bytes\{[^}]*\} ([0-9]+)/g)]
assert.ok(
  sizeSeries.some((match) => Number(match[1]) > 0),
  'metrics size gauge exports owner bytes'
)
assert.ok(
  metricsText.includes(`team_id="${team}"`),
  'metrics size gauge carries the lane team label'
)
console.log(
  `ok metrics: loopback endpoint reports steps/builds/entries counters (${entryCount} entries)`
)

let hostReachedMetrics
try {
  const res = await fetch('http://127.0.0.1:9496/metrics', {
    signal: AbortSignal.timeout(3000),
  })
  hostReachedMetrics = res.ok
  await res.text().catch(() => {})
} catch {
  hostReachedMetrics = false
}
assert.equal(
  hostReachedMetrics,
  false,
  'build cache metrics must stay loopback-only inside the runner container'
)
console.log('ok metrics: endpoint is not reachable from the host namespace')

console.log('build pipeline e2e passed')
