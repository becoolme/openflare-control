// Hermetic TLS-edge e2e for docker-compose.all-in-one.yml --profile tls.
// The workflow boots the compose stack; this driver proves real Pebble ACME
// issuance, edge routing, management-API non-exposure, and tls-materializer
// convergence without public DNS or a public IP.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { buildRuntimeBundle } from '../packages/control/dist/index.js'

const composeFiles = (process.env.COMPOSE_FILE ?? 'docker-compose.all-in-one.yml')
  .split(':')
  .filter(Boolean)
const composeArgs = composeFiles.flatMap((f) => ['-f', f])
const compose = (args, options = {}) =>
  execFileSync('docker', ['compose', ...composeArgs, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  })

const PLANE = 'http://127.0.0.1:8787'
const ADMIN = process.env.PLANE_ADMIN_TOKEN
const CONSOLE_PW = process.env.CONSOLE_AUTH_PASSWORD
const CELL = process.env.VRT_CELL_ID ?? 'tls-edge'
const workerBaseDomain = process.env.WORKERS_DOMAIN ?? 'workers.edge.example.com'
const consoleHost = process.env.OPENFLARE_CONSOLE_HOST ?? 'console.edge.example.com'
const apiHost = process.env.OPENFLARE_API_HOST ?? 'api.edge.example.com'
const configRoot = resolve(process.env.OPENFLARE_CONFIG_ROOT ?? 'aio-tls-config')
const dynamicDir = resolve(
  process.env.OPENFLARE_TRAEFIK_DYNAMIC_DIR ?? join(configRoot, 'config', 'traefik-dynamic')
)
const pebbleApiCa = join(configRoot, 'acme-ca', 'ca-0.pem')
const issuanceRootPath = join(configRoot, 'pebble-issuance-root.pem')

assert.ok(ADMIN, 'PLANE_ADMIN_TOKEN is required')
assert.ok(CONSOLE_PW, 'CONSOLE_AUTH_PASSWORD is required')

const suffix = Math.random().toString(36).slice(2, 6)
const team = `tt${suffix}`
const worker = `tw${suffix}`
const customHost = `customer-${suffix}.example.com`

async function waitFor(fn, label, timeoutMs = 120_000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`)
}

const api = async (method, path, body, raw = false) => {
  const headers = { authorization: `Bearer ${ADMIN}` }
  if (raw) headers['content-type'] = 'application/octet-stream'
  else if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(`${PLANE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  })
  const text = await response.text()
  return {
    status: response.status,
    body: (response.headers.get('content-type') ?? '').includes('json')
      ? JSON.parse(text || 'null')
      : text,
  }
}

const readComposeStates = () => {
  const ps = compose(['ps', '-a', '--format', 'json'])
  const trimmed = ps.trim()
  if (!trimmed) return []
  return trimmed.startsWith('[')
    ? JSON.parse(trimmed)
    : trimmed
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
}

const serviceStateSummary = (state) =>
  `${state.Service}(${state.State}${state.Health ? `/${state.Health}` : ''},exit=${state.ExitCode})`

function curlEdge(host, path, { headers = [], cacert = issuanceRootPath } = {}) {
  const marker = '__OPENFLARE_CURL_STATUS__:'
  const args = [
    '-sS',
    '--max-time',
    '15',
    '--cacert',
    cacert,
    '--resolve',
    `${host}:443:127.0.0.1`,
    '-w',
    `\\n${marker}%{http_code}`,
  ]
  for (const header of headers) args.push('--header', header)
  args.push(`https://${host}${path}`)
  let output
  try {
    output = execFileSync('curl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    throw new Error(`curl https://${host}${path} failed: ${error.stderr || error.message}`)
  }
  const index = output.lastIndexOf(`\n${marker}`)
  if (index < 0) throw new Error(`curl status marker missing for ${host}${path}`)
  return {
    status: Number(output.slice(index + marker.length + 1).trim()),
    body: output.slice(0, index),
  }
}

function acmeCertificates(resolver) {
  let parsed
  try {
    parsed = JSON.parse(compose(['exec', '-T', 'traefik', 'cat', '/acme/acme.json']))
  } catch {
    return []
  }
  return parsed?.[resolver]?.Certificates ?? []
}

function certDomains(resolver) {
  return acmeCertificates(resolver).map((certificate) => certificate.domain?.main)
}

console.log('tls-edge e2e: waiting for plane and compose steady state')
await waitFor(async () => (await fetch(`${PLANE}/healthz`)).ok, 'plane healthz', 90_000)

await waitFor(
  () => {
    const current = readComposeStates()
    if (current.length === 0) throw new Error('no compose containers found')
    const oneShots = new Set(['cell-init', 'silo-init'])
    const notReady = current
      .filter((state) => {
        if (oneShots.has(state.Service)) {
          return state.State !== 'exited' || Number(state.ExitCode) !== 0
        }
        if (state.State !== 'running') return true
        // vrt-provider's listener is desired-state-dependent before the first
        // deployment, exactly as in the main all-in-one lane.
        if (state.Service === 'vrt-provider') return false
        return Boolean(state.Health) && state.Health !== 'healthy'
      })
      .map(serviceStateSummary)
    if (notReady.length > 0) throw new Error(`services not ready: ${notReady.join(', ')}`)
    return current
  },
  'compose services running/healthy',
  300_000
)
console.log('tls-edge e2e: compose stack healthy')

// Pebble uses one ephemeral issuance root per process. Download that root
// through the test-only management API; edge curl assertions trust exactly it,
// never the Pebble API minica and never the system root store.
await waitFor(
  () => {
    const pem = execFileSync(
      'curl',
      ['-fsS', '--max-time', '5', '--cacert', pebbleApiCa, 'https://127.0.0.1:15000/roots/0'],
      { encoding: 'utf8' }
    )
    if (!pem.startsWith('-----BEGIN CERTIFICATE-----')) {
      throw new Error('Pebble /roots/0 did not return a PEM certificate')
    }
    writeFileSync(issuanceRootPath, pem, { mode: 0o644 })
    return true
  },
  'Pebble issuance root',
  60_000
)
console.log('tls-edge e2e: Pebble issuance root exported')

// The plane-side TLS probe must trust the ephemeral Pebble issuance root or
// every issued certificate would honestly report untrusted. The root only
// exists after Pebble boots, so the plane starts without it (a missing CA
// file degrades to system roots with a warning, never a crash loop), receives
// it here through the bind-mounted handoff directory, and restarts to pick it
// up — exactly the operator sequence for a private/staging ACME CA.
{
  // The plane container runs as an unprivileged user and the handoff
  // directory is root-owned, so writing through `exec` is refused. `compose
  // cp` copies through the docker daemon — as root, independent of the
  // container user — which is exactly the operator-moving-files case.
  compose(['cp', issuanceRootPath, 'plane:/plane-tls-ca/ca.pem'])
  compose(['restart', 'plane'])
}
await waitFor(
  async () => (await fetch(`${PLANE}/healthz`)).ok,
  'plane healthz after CA restart',
  90_000
)
console.log('tls-edge e2e: plane restarted with the Pebble issuance root as probe CA')

const wildcardDomain = `*.${workerBaseDomain}`
await waitFor(
  () => {
    const domains = certDomains('le')
    return (
      domains.includes(consoleHost) && domains.includes(apiHost) && domains.includes(wildcardDomain)
    )
  },
  `DNS-01 certificates (${consoleHost}, ${apiHost}, ${wildcardDomain})`,
  180_000,
  1000
)
console.log('tls-edge e2e: DNS-01 certificates present in acme.json')

// (c) HTTPS through the real edge to the console route, verified against the
// ephemeral Pebble issuance chain. The console then applies its normal Basic
// auth gate before proxying to the plane.
await waitFor(
  () => {
    const response = curlEdge(consoleHost, '/api/v1/cells', {
      headers: [`authorization: Basic ${Buffer.from(`admin:${CONSOLE_PW}`).toString('base64')}`],
    })
    return response.status === 200 && response
  },
  'HTTPS console route through Traefik',
  90_000,
  1000
)
console.log('tls-edge e2e: console HTTPS route verified with Pebble chain')

// (e) The remote-cell plane ingress is restricted to /api/internal/. A valid
// management bearer token must not make /api/v1 available at the public edge.
const managementProbe = curlEdge(apiHost, '/api/v1/cells', {
  headers: [`authorization: Bearer ${ADMIN}`],
})
assert.equal(
  managementProbe.status,
  404,
  `public edge exposed /api/v1: ${managementProbe.status} ${managementProbe.body.slice(0, 160)}`
)
console.log('tls-edge e2e: management API is not exposed at the public edge')

// Deploy one real worker so the wildcard path crosses Traefik -> cell-router
// -> route-index -> vrt-host/workerd rather than merely terminating TLS.
let response = await api('POST', '/api/v1/teams', { teamId: team, name: 'TLS edge E2E' })
assert.equal(response.status, 201, JSON.stringify(response.body))
response = await api('POST', `/api/v1/cells/${CELL}/workers`, { teamId: team, name: worker })
assert.equal(response.status, 201, JSON.stringify(response.body))
response = await api('GET', `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}`)
assert.equal(response.status, 200, JSON.stringify(response.body))
const managed = response.body.data.hostnames.find((host) => host.kind === 'MANAGED')
assert.equal(managed?.status, 'VERIFIED', 'worker creation must assign a verified hostname')
const workerHost = managed.hostname
assert.ok(
  workerHost.endsWith(`.${workerBaseDomain}`),
  `managed host ${workerHost} must be under ${workerBaseDomain}`
)

const bundle = buildRuntimeBundle({
  mainModule: 'main.js',
  modules: [
    {
      type: 'esModule',
      name: 'main.js',
      text: 'export default { fetch() { return new Response("tls-edge:worker-ok") } }\n',
    },
  ],
  compatibilityDate: '2024-09-25',
})
response = await api(
  'PUT',
  `/api/v1/cells/${CELL}/bundles/${bundle.digest}`,
  Buffer.from(bundle.bytes),
  true
)
assert.equal(response.status, 201, `bundle upload: ${JSON.stringify(response.body)}`)
async function deployWorkerAndWait(versionId) {
  response = await api('POST', `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/deploy`, {
    versionId,
    bundleSha256: bundle.digest,
    bundleBytes: bundle.bytes.byteLength,
    mainModule: 'main.js',
    modules: [],
    compatibilityFlags: [],
    compatibilityDate: '2024-09-25',
    crons: [],
    vars: {},
    bindings: [],
    queueConsumers: [],
    exportedClassNames: [],
    assetsRouting: null,
    assetsRunWorkerFirst: [],
    activate: true,
    publish: true,
  })
  assert.ok(
    response.status === 201 || response.status === 200,
    `deploy ${versionId}: ${JSON.stringify(response.body)}`
  )
  const revision = response.body.data.revision
  await waitFor(
    async () => {
      const publication = await api('GET', `/api/v1/cells/${CELL}/publications/${revision}`)
      const body = publication.body?.data?.publication
      if (body?.ackStatus === 'REJECTED') throw new Error(`REJECTED: ${JSON.stringify(body)}`)
      return body?.ackStatus === 'APPLIED' && body
    },
    `publication ${revision} APPLIED`,
    180_000
  )
  return revision
}

await deployWorkerAndWait(`v1-${suffix}`)
console.log('tls-edge e2e: worker deployed and applied')

// (d) The wildcard certificate and route carry a real worker request through
// the edge data path. curl --resolve keeps the client hermetic while preserving
// the correct Host header and SNI.
await waitFor(
  () => {
    const response = curlEdge(workerHost, '/')
    return response.status === 200 && response.body === 'tls-edge:worker-ok' && response
  },
  `HTTPS tenant wildcard route ${workerHost}`,
  180_000,
  1000
)
console.log('tls-edge e2e: tenant wildcard HTTPS route reaches workerd')

// (f) Add an external hostname through the plane API. Real DNS verification is
// outside this hermetic lane, so mark the row verified in postgres exactly as
// a successful TXT verification would. The real verify endpoint also publishes
// the cell; because the fixture cannot exercise its DNS lookup, perform the
// same state convergence explicitly with a second publish of the already
// uploaded bundle. Route materialization itself remains fully API/database/
// materializer/Traefik driven.
response = await api('POST', `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/hostnames`, {
  hostname: customHost,
})
assert.equal(response.status, 201, `custom hostname attach: ${JSON.stringify(response.body)}`)

// Untested is the absence of a verdict, never a claim: before the first probe
// the wire shape carries no TLS fields at all.
{
  const pre = await api('GET', `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}`)
  const preHost = pre.body.data.hostnames.find((host) => host.hostname === customHost)
  assert.ok(preHost, 'custom hostname must appear in the worker detail')
  assert.equal(preHost.tlsStatus, undefined, 'untested hostname must not serialize a TLS status')
  assert.equal(preHost.tlsCheckedAt, undefined, 'untested hostname must not serialize a check time')
}
const verificationUpdate = compose([
  'exec',
  '-T',
  'postgres',
  'psql',
  '-U',
  'vrt',
  '-d',
  'vrt_plane',
  '-v',
  'ON_ERROR_STOP=1',
  '-c',
  `update plane_hostnames set status='VERIFIED', verified_at=now(), verification_token=null, verification_expires_at=null where hostname='${customHost}'`,
])
assert.match(
  verificationUpdate,
  /UPDATE 1/,
  'custom hostname verification row must be marked verified'
)
await deployWorkerAndWait(`v2-${suffix}`)
console.log('tls-edge e2e: post-verification publish applied')

const customRoutePath = join(dynamicDir, `custom-tls-${customHost}.yml`)
await waitFor(
  () => {
    if (!existsSync(customRoutePath)) return false
    const content = readFileSync(customRoutePath, 'utf8')
    return (
      content.startsWith('# openflare-managed: custom-tls') &&
      content.includes(`rule: 'Host(\`${customHost}\`)'`) &&
      content.includes('service: tenant-ingress') &&
      content.includes('certResolver: le-http') &&
      content
    )
  },
  'tls-materializer custom route convergence',
  60_000,
  250
)
console.log('tls-edge e2e: tls-materializer wrote the exact-host route')

// Traefik's file provider must pick the route up live and HTTP-01 issuance
// must complete against Pebble. challtestsrv resolves the customer host to
// the edge container; the validation request never leaves the compose network.
await waitFor(
  () => certDomains('le-http').includes(customHost),
  `HTTP-01 certificate for ${customHost}`,
  180_000,
  1000
)
await waitFor(
  () => {
    const response = curlEdge(customHost, '/')
    return response.status === 200 && response.body === 'tls-edge:worker-ok' && response
  },
  `HTTPS custom-host route ${customHost}`,
  90_000,
  1000
)
console.log('tls-edge e2e: HTTP-01 custom hostname route reaches workerd')

// (g) The plane-side TLS verification lifecycle converges on its own: the
// sweep probes the verified hostname through challtestsrv DNS, completes a
// real handshake against the edge with SNI, validates the Pebble chain and
// name coverage, and persists the verdict the management API serializes.
await waitFor(
  async () => {
    const detail = await api('GET', `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}`)
    const host = detail.body.data.hostnames.find((entry) => entry.hostname === customHost)
    if (host?.tlsStatus !== 'ACTIVE') {
      throw new Error(
        `tlsStatus=${host?.tlsStatus ?? 'absent'} error=${host?.tlsError ?? 'none'} kind=${host?.tlsErrorKind ?? 'none'}`
      )
    }
    return host
  },
  `TLS verification ACTIVE for ${customHost}`,
  120_000,
  2000
).then((host) => {
  assert.ok(host.tlsCheckedAt, 'ACTIVE verdict must carry tlsCheckedAt')
  assert.ok(host.certExpiresAt, 'ACTIVE verdict must carry certExpiresAt')
  // Pebble issues 90-day-ish certificates; a correct parse lands far in the
  // future, never in the past and never at the fallback certificate.
  const expiresMs = new Date(host.certExpiresAt).getTime()
  assert.ok(
    expiresMs > Date.now() + 7 * 86_400_000,
    `certExpiresAt ${host.certExpiresAt} must be a real leaf expiry`
  )
  assert.equal(host.tlsError, null, 'ACTIVE verdict must not carry an error')
})
console.log('tls-edge e2e: plane TLS verification converged to ACTIVE with real expiry')

// The on-demand endpoint serves the fresh verdict from the sweep rather than
// re-probing, and its wire shape matches the worker detail exactly.
{
  const check = await api(
    'POST',
    `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/hostnames/${customHost}/tls-check`
  )
  assert.equal(check.status, 200, `tls-check: ${JSON.stringify(check.body)}`)
  assert.equal(check.body.data.tlsStatus, 'ACTIVE', 'on-demand tls-check must report ACTIVE')
  assert.ok(check.body.data.certExpiresAt, 'on-demand tls-check must carry certExpiresAt')
}
console.log('tls-edge e2e: on-demand tls-check endpoint verified')

// Managed hostnames have no per-hostname TLS lifecycle: the wildcard covers
// them and the endpoint says so instead of manufacturing a verdict.
{
  const managedCheck = await api(
    'POST',
    `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/hostnames/${workerHost}/tls-check`
  )
  assert.equal(managedCheck.status, 409, 'managed hostname tls-check must be a typed 409')
}

response = await api(
  'DELETE',
  `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/hostnames/${customHost}`
)
assert.equal(response.status, 200, `custom hostname delete: ${JSON.stringify(response.body)}`)
await waitFor(
  () => !existsSync(customRoutePath),
  'tls-materializer custom route cleanup',
  60_000,
  250
)
console.log('tls-edge e2e: tls-materializer cleanup converged')

console.log(
  'tls-edge e2e: OK — DNS-01 wildcard/exact issuance, HTTPS edge routing, API non-exposure, HTTP-01 custom hostname materialization, plane TLS verification lifecycle and cleanup'
)
