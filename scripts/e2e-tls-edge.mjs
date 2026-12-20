// Hermetic TLS-edge e2e for docker-compose.all-in-one.yml --profile tls.
// The workflow boots the compose stack; this driver proves real Pebble ACME
// issuance, edge routing, management-API non-exposure, and tls-materializer
// convergence without public DNS or a public IP.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join, resolve } from 'node:path'
import { buildRuntimeBundle } from '../packages/control/dist/index.js'
import { verifyCustomDomain } from './verify-custom-domain.mjs'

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

const PLANE = process.env.PLANE_API ?? 'http://127.0.0.1:8787'
const ADMIN = process.env.PLANE_ADMIN_TOKEN
const CONSOLE_PW = process.env.CONSOLE_AUTH_PASSWORD
const CELL = process.env.OF_CELL_ID ?? 'tls-edge'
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

function curlEdge(
  host,
  path,
  {
    headers = [],
    cacert = issuanceRootPath,
    method = undefined,
    data = undefined,
    withHeaders = false,
  } = {}
) {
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
  if (method) args.push('--request', method)
  if (data !== undefined) args.push('--data-binary', data)
  if (withHeaders) args.push('--dump-header', '-')
  args.push(`https://${host}${path}`)
  let output
  try {
    output = execFileSync('curl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    throw new Error(`curl https://${host}${path} failed: ${error.stderr || error.message}`, {
      cause: error,
    })
  }
  const index = output.lastIndexOf(`\n${marker}`)
  if (index < 0) throw new Error(`curl status marker missing for ${host}${path}`)
  let body = output.slice(0, index)
  let responseHeaders = ''
  if (withHeaders) {
    const split = body.indexOf('\r\n\r\n')
    responseHeaders = split < 0 ? body : body.slice(0, split)
    body = split < 0 ? '' : body.slice(split + 4)
  }
  return {
    status: Number(output.slice(index + marker.length + 1).trim()),
    body,
    headers: responseHeaders,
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
    const oneShots = new Set(['cell-init', 'silo-init', 'storage-init'])
    const notReady = current
      .filter((state) => {
        if (oneShots.has(state.Service)) {
          return state.State !== 'exited' || Number(state.ExitCode) !== 0
        }
        if (state.State !== 'running') return true
        // of-provider's listener is desired-state-dependent before the first
        // deployment, exactly as in the main all-in-one lane.
        if (state.Service === 'of-provider') return false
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
// ephemeral Pebble issuance chain. The console signs the admin in and, since
// Traefik terminated TLS, issues the Secure `__Host-` session cookie.
await waitFor(
  () => {
    const response = curlEdge(consoleHost, '/api/v1/cells')
    return response.status === 401 && response
  },
  'HTTPS console route through Traefik',
  90_000,
  1000
)
const signIn = curlEdge(consoleHost, '/api/v1/auth/sign-in', {
  method: 'POST',
  headers: ['content-type: application/json', 'x-openflare-console-request: 1'],
  data: JSON.stringify({ login: 'admin', password: CONSOLE_PW }),
  withHeaders: true,
})
assert.equal(signIn.status, 201, `console sign-in: ${signIn.status} ${signIn.body.slice(0, 160)}`)
const sessionCookie = signIn.headers
  .split('\r\n')
  .find((line) => /^set-cookie: __Host-of_session=ofs_/i.test(line))
assert.ok(sessionCookie, 'console sign-in over HTTPS must set the __Host- session cookie')
assert.match(sessionCookie, /; HttpOnly; SameSite=Strict; Secure$/)
const signedIn = curlEdge(consoleHost, '/api/v1/cells', {
  headers: [`cookie: ${sessionCookie.slice('set-cookie: '.length).split(';')[0]}`],
})
assert.equal(signedIn.status, 200, `console session: ${signedIn.status}`)
console.log('tls-edge e2e: console HTTPS route and session sign-in verified with Pebble chain')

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
// -> route-index -> of-host/workerd rather than merely terminating TLS.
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

// A direct DNS-only client must not be able to choose forwarding identity.
// The exact-host echo fixture sits immediately behind Traefik because the
// production tenant path intentionally strips and rewrites x-forwarded-* in
// of-host; this fixture directly observes which values the pinned edge itself
// accepted, removed or rewrote.
{
  const checkHost = `forwarded-header-check.${workerBaseDomain}`
  await waitFor(
    () => {
      const response = curlEdge(checkHost, '/')
      if (response.status !== 200) return false
      const seen = JSON.parse(response.body)
      return seen.forwardedProto === 'https' && response
    },
    'forwarded-header echo fixture through Traefik',
    90_000,
    1000
  )

  const spoofedIp = '198.51.100.87'
  const spoofedHost = 'attacker-controlled.edge.example.com'
  const spoofed = curlEdge(checkHost, '/', {
    headers: [
      `x-forwarded-for: ${spoofedIp}`,
      `x-real-ip: ${spoofedIp}`,
      `x-forwarded-host: ${spoofedHost}`,
      'x-forwarded-proto: http',
    ],
  })
  assert.equal(spoofed.status, 200, `spoofed-header probe: ${spoofed.status} ${spoofed.body}`)
  const seen = JSON.parse(spoofed.body)
  const forwardedFor = String(seen.forwardedFor ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  assert.ok(forwardedFor.length > 0, 'edge did not append a verified X-Forwarded-For hop')
  assert.ok(
    forwardedFor.every((part) => isIP(part) !== 0),
    `edge forwarded a malformed X-Forwarded-For chain: ${seen.forwardedFor}`
  )
  assert.ok(
    !forwardedFor.includes(spoofedIp),
    `backend received spoofed X-Forwarded-For: ${seen.forwardedFor}`
  )
  assert.ok(isIP(String(seen.realIp)) !== 0, `edge did not rewrite X-Real-IP: ${seen.realIp}`)
  assert.notEqual(seen.realIp, spoofedIp, 'backend received spoofed X-Real-IP')
  assert.equal(
    seen.forwardedHost,
    checkHost,
    'backend did not receive the real edge host in X-Forwarded-Host'
  )
  assert.equal(
    seen.forwardedProto,
    'https',
    'backend did not receive the real TLS scheme in X-Forwarded-Proto'
  )
}
console.log('tls-edge e2e: client-supplied forwarded headers are not trusted in DNS-only mode')

// (f)+(g) Custom-domain materialization is verified against the lane's real
// management/DNS/ACME/edge chain by the focused verifier: API registration,
// TXT ownership verification through CoreDNS, signed cell publication,
// tls-materializer convergence, Pebble HTTP-01 issuance, a real HTTPS request
// resolved through the fixture DNS, ACTIVE TLS verification, wrong-CNAME
// failure typing, recovery and cleanup. No database row is patched here.
await verifyCustomDomain({
  api,
  compose,
  waitFor,
  cell: CELL,
  team,
  worker,
  workerHost,
  workerResponseBody: 'tls-edge:worker-ok',
  dynamicDir,
  configRoot,
  certDomains,
  suffix,
})

// Managed hostnames have no per-hostname TLS lifecycle: the wildcard covers
// them and the endpoint says so instead of manufacturing a verdict.
{
  const managedCheck = await api(
    'POST',
    `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/hostnames/${workerHost}/tls-check`
  )
  assert.equal(managedCheck.status, 409, 'managed hostname tls-check must be a typed 409')
}

console.log(
  'tls-edge e2e: OK — DNS-01 wildcard/exact issuance, HTTPS edge routing, API non-exposure, custom-domain TXT verification + CNAME materialization, typed wrong-CNAME failure, recovery and cleanup'
)
