import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { request } from 'node:http'
import { buildRuntimeBundle } from '../packages/control/dist/index.js'

/**
 * Multi-node lane — the positive half of multi-cell edge routing that
 * verify-multi-cell-routing.mjs deliberately cannot cover: a worker placed
 * in a NON-local cell must actually be pulled, materialized and served by
 * that cell, with the edge router reaching its ingress over TCP. The lane
 * composes a second independent cell stack (docker-compose.all-in-one.
 * multi-node.yml) into the same project; everything multi-server means is
 * real here — independent pull with the node's own token, per-cell
 * publication/ack, direct router-to-ingress dialing — except cross-machine
 * networking and TLS on the pull path, which are drill-only by definition
 * on one host (docs/multi-server.zh-CN.md).
 *
 * The proof shape, in order:
 *   1. the publication for a node-placed worker is ACKed APPLIED — only
 *      the node cell's controller ever sees it, so the ack itself proves
 *      independent pulling before any traffic flows
 *   2. a request through the cell-router eventually answers 200 with the
 *      worker's body — route-index poll -> resolve -> dial -> serve
 *   3. the SAME host against the LOCAL cell's direct ingress stays 404 —
 *      the local cell never received the worker, so the 200 bytes could
 *      only have come from the node
 *
 * Usage: node scripts/e2e-multi-node.mjs  (compose stack must be up)
 */

const composeFiles = (
  process.env.COMPOSE_FILE ??
  'docker-compose.all-in-one.yml:docker-compose.all-in-one.multi-node.yml'
)
  .split(':')
  .filter(Boolean)
const composeArgs = composeFiles.flatMap((f) => ['-f', f])

const PLANE = process.env.E2E_PLANE_URL ?? 'http://127.0.0.1:8787'
const INGRESS = process.env.E2E_INGRESS_URL ?? 'http://127.0.0.1:8080'
const CELL_ROUTER = process.env.E2E_CELL_ROUTER_URL ?? 'http://127.0.0.1:8791'
const ADMIN = process.env.PLANE_ADMIN_TOKEN
const NODE_CELL = process.env.OF_NODE_CELL_ID ?? 'node'
const suffix = Math.random().toString(36).slice(2, 6)
const team = `mnteam-${suffix}`
const worker = `mn-${suffix}`

const api = async (method, path, body, raw = false) => {
  const headers = { authorization: `Bearer ${ADMIN}` }
  if (raw) headers['content-type'] = 'application/octet-stream'
  else if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${PLANE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  })
  const text = await res.text()
  return {
    status: res.status,
    body: (res.headers.get('content-type') ?? '').includes('json')
      ? JSON.parse(text || 'null')
      : text,
  }
}

async function waitFor(fn, label, timeoutMs = 120_000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      last = e
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`)
}

await waitFor(async () => (await fetch(`${PLANE}/healthz`)).ok, 'plane healthz', 60_000)

// Every node service must reach its steady state: the lane exists to prove
// a real second cell, and a silently crash-looping piece of it must fail
// here, not masquerade as a routing problem downstream.
const readComposeStates = () => {
  const ps = execFileSync('docker', ['compose', ...composeArgs, 'ps', '-a', '--format', 'json'], {
    encoding: 'utf8',
  })
  const trimmed = ps.trim()
  if (!trimmed) return []
  return trimmed.startsWith('[')
    ? JSON.parse(trimmed)
    : trimmed
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
}

await waitFor(
  () => {
    const current = readComposeStates()
    if (current.length === 0) throw new Error('no compose containers found')
    if (!current.some((s) => s.Service.endsWith('-node'))) {
      throw new Error(
        'no node services in the compose project — is the multi-node overlay in COMPOSE_FILE?'
      )
    }
    // The whole project must be steady, not just the node stack: the proof
    // depends on the router, the plane AND the local cell (the 404
    // exclusion probe), and a degraded base service failing only downstream
    // assertions would masquerade as a routing problem.
    const oneShots = new Set([
      'cell-init',
      'silo-init',
      'storage-init',
      'cell-init-node',
      'silo-init-node',
    ])
    const notReady = current
      .filter((s) => {
        if (oneShots.has(s.Service)) return s.State !== 'exited' || Number(s.ExitCode) !== 0
        // pgProxy listeners are desired-state-dependent: they bind only
        // after the first compute.desired snapshot arrives.
        if (s.Service === 'of-provider' || s.Service === 'of-provider-node') {
          return s.State !== 'running'
        }
        if (s.State !== 'running') return true
        return Boolean(s.Health) && s.Health !== 'healthy'
      })
      .map((s) => `${s.Service}(${s.State}${s.Health ? `/${s.Health}` : ''},exit=${s.ExitCode})`)
    if (notReady.length > 0) throw new Error(`services not ready: ${notReady.join(', ')}`)
    return current
  },
  'compose services running/healthy',
  300_000
)
console.log('multi-node: node cell stack steady')

// The node cell's init registered it with the direct ingress endpoint.
{
  const r = await api('GET', `/api/v1/cells/${NODE_CELL}`)
  assert.equal(r.status, 200, `cell ${NODE_CELL} missing`)
  assert.deepEqual(
    r.body.data.endpoints,
    ['of-host-node:8080'],
    'node cell endpoint must be the direct ingress — no forwarding hop'
  )
}

// Worker placed in the node cell, deployed exactly as a local one would be.
let r = await api('POST', '/api/v1/teams', { teamId: team, name: 'E2E multi-node' })
assert.equal(r.status, 201, JSON.stringify(r.body))
r = await api('POST', `/api/v1/cells/${NODE_CELL}/workers`, { teamId: team, name: worker })
assert.equal(r.status, 201, JSON.stringify(r.body))
r = await api('GET', `/api/v1/cells/${NODE_CELL}/teams/${team}/workers/${worker}`)
assert.equal(r.status, 200, JSON.stringify(r.body))
const managed = r.body.data.hostnames.find((host) => host.kind === 'MANAGED')
assert.equal(managed?.status, 'VERIFIED', 'worker creation must assign a verified hostname')
const hostname = managed.hostname

const canary = `mn-canary-${suffix}`
const bundleValue = buildRuntimeBundle({
  mainModule: 'main.js',
  modules: [
    {
      type: 'esModule',
      name: 'main.js',
      text: `export default { fetch() { return new Response('${canary}') } }\n`,
    },
  ],
  compatibilityDate: '2024-09-25',
})
r = await api(
  'PUT',
  `/api/v1/cells/${NODE_CELL}/bundles/${bundleValue.digest}`,
  Buffer.from(bundleValue.bytes),
  true
)
assert.equal(r.status, 201, `bundle upload: ${JSON.stringify(r.body)}`)

r = await api('POST', `/api/v1/cells/${NODE_CELL}/teams/${team}/workers/${worker}/deploy`, {
  versionId: `v1-${suffix}`,
  bundleSha256: bundleValue.digest,
  bundleBytes: bundleValue.bytes.byteLength,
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
assert.ok(r.status === 201 || r.status === 200, `deploy: ${JSON.stringify(r.body)}`)
const revision = r.body.data.revision

// Proof 1: the node cell independently pulled and applied the publication.
// Publications are per-cell — the local cell never sees this one, so the
// ack can only be the node controller's own work.
await waitFor(
  async () => {
    const p = await api('GET', `/api/v1/cells/${NODE_CELL}/publications/${revision}`)
    const pub = p.body?.data?.publication
    if (pub?.ackStatus === 'REJECTED') throw new Error(`REJECTED: ${JSON.stringify(pub)}`)
    return pub?.ackStatus === 'APPLIED' && pub
  },
  `node cell publication ${revision} APPLIED`,
  180_000
)
console.log('multi-node: node cell acked the publication APPLIED (independent pull proven)')

// Raw-Host probing through the edge router. This MUST be node:http, never
// fetch: undici silently drops the caller-set Host header (a forbidden
// header in the fetch spec), which is exactly what happened on the first
// lane run — every probe left with Host 127.0.0.1:8791, missed the index
// and fell through to the fallback cell, making a healthy node look like
// a routing failure.
const rawHostRequest = (base, host) =>
  new Promise((resolve, reject) => {
    const req = request(new URL('/', base), { headers: { host, connection: 'close' } }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.setTimeout(10_000, () => req.destroy(new Error('request timed out')))
    req.on('error', reject)
    req.end()
  })
const throughRouter = (host) => rawHostRequest(CELL_ROUTER, host)

// Proof 2: the edge data path. The router must resolve the hostname to the
// node cell through the live route index and proxy to its ingress; the
// node of-host serves the worker it materialized from the pulled envelope.
let last = 'none'
await waitFor(
  async () => {
    const res = await throughRouter(hostname)
    last = `${res.status} ${res.body.slice(0, 120)}`
    return res.status === 200 && res.body === canary
  },
  'node-placed worker served through the cell-router',
  120_000
).catch((e) => {
  throw new Error(`${e.message} (last: ${last})`)
})
console.log('multi-node: 200 through the cell-router with the worker canary')

// Proof 3: the bytes could not have come from anywhere else. The local
// cell's direct ingress must keep answering unknown-worker for this host —
// it never received the placement.
{
  const res = await rawHostRequest(INGRESS, hostname)
  assert.equal(
    res.status,
    404,
    `local cell must not serve a node-placed worker (got ${res.status}: ${res.body.slice(0, 120)})`
  )
}
console.log('multi-node: local ingress still 404 for the same host — serving is node-only')

console.log(
  'multi-node e2e: independent cell pull + per-cell ack + router resolution + direct-ingress serving + local exclusion OK'
)
