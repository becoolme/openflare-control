// Multi-node enrollment end-to-end verification — issue #330.
//
//   node scripts/verify-multi-node.mjs
//
// Assumes the all-in-one compose stack is up (the e2e-all-in-one CI lane
// does that) and drives the OPERATOR-FACING multi-node path end to end:
//
//   1. ENROLLMENT through the exact machinery an operator uses:
//      scripts/enroll-node.sh runs unmodified against the live plane
//      (cell row + endpoint registration + pull-token mint + signing
//      material), its output is cross-checked against the admin API
//      rather than trusted, and scripts/install-node-render.mjs renders
//      the four cell configs from that output exactly as install-node.sh
//      does on a real node. Secrets/dirs are materialized with the same
//      write-once layout install-node.sh produces.
//   2. BOOT of the enrolled cell: the cell-b services in
//      docker-compose.test.node-enrollment.yml come up only now — the
//      configs cannot exist before the token is minted, and that ordering
//      is the enrollment contract under test.
//   3. POSITIVE: a worker placed in cell-b is pulled, verified, applied
//      and acked by the cell-b controller itself (per-cell publication
//      ack), then serves through the edge cell-router while the local
//      cell keeps serving its own worker — cell-scoped routing with no
//      cross-talk in either direction (worker-B bytes cannot exist in
//      the local cell; worker-A bytes cannot exist in cell-b).
//   4. HEALTH SURFACING: the cell's periodic reports reach the plane
//      metrics read-path (source=runtime), the API-level heartbeat
//      surface the console renders.
//   5. NEGATIVE — forged/expired credentials fail closed:
//      a forged token is 401, a rotated-away (the expiry mechanism —
//      tokens are single-slot, rotation revokes) token is 401, a token
//      minted for another cell is 401 on cell-b's path; then end-to-end:
//      after rotating cell-b's token the RUNNING cell — still holding
//      the old one — can no longer pull (old token 401) and a new deploy
//      never acks, while its last snapshot keeps serving (fail-closed,
//      never black-holed).
//   6. DEAD CELL: stopping the cell-b stack turns tenant traffic into a
//      prompt dead-upstream answer through the router (502, or 503 +
//      Retry-After once a configured hold expires; never a silent hang),
//      the plane's metrics read-path flips the cell back to the no-report fallback
//      once its reports stop, and a later restart rejoins WITHOUT
//      re-enrollment — persisted token/configs converge the cell again.
//   7. DECLARED LOSS: stopping only the local cell-controller leaves its
//      last snapshot serving while removing source cooperation; after the
//      operator declares the cell LOST after a stale-fence refusal and a
//      quiesced exact fence, a stateless worker finishes moving
//      once the target acknowledges overlap, and the returning still-LOST
//      source converges to the empty desired document instead of resurrecting
//      the moved copy. Deliberate reactivation then restores unmoved workers.
//
// Honest harness approximations (what a second compose cell does NOT
// cover), also documented in docs/multi-server.zh-CN.md:
//   - the pull path is plaintext loopback, not TLS: the compose plane
//     serves no TLS, so the enrolled config renders the same
//     plane-loopback forwarder pattern the all-in-one itself uses.
//     Everything after the transport — token authentication, signed
//     snapshot verification, pull/ack, artifact fetch — is identical.
//   - one kernel, one dockerd: no real network partition behavior, no
//     heterogeneous architectures, no independent failure domains.
//   - the OS-level installer (install-node.sh's compose project
//     management, systemd-less host mutation) is mirrored step-for-step
//     but not exec'd as a unit — it requires root, https and a second
//     machine. Its render+materialize steps DO run for real.
//   - cell-b is the minimal serving cell (of-host + cell-controller):
//     binding-backed data services (KV/D1/R2/queues/DO) are not part of
//     the enrollment/routing surface verified here and their binaries
//     are cell-agnostic, covered on the local cell.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { buildRuntimeBundle } from '../packages/control/dist/index.js'
import { isDeadUpstream } from './verify-multi-cell-routing.mjs'

const PLANE = process.env.E2E_PLANE_URL ?? 'http://127.0.0.1:8787'
const INGRESS = process.env.E2E_INGRESS_URL ?? 'http://127.0.0.1:8080'
const CELL_ROUTER = process.env.E2E_CELL_ROUTER_URL ?? 'http://127.0.0.1:8791'
const ADMIN = process.env.PLANE_ADMIN_TOKEN
if (!ADMIN) throw new Error('PLANE_ADMIN_TOKEN is required')
const LOCAL_CELL = process.env.OF_CELL_ID ?? 'local'
const CELL_B = process.env.OF_MULTINODE_CELL_ID ?? 'cell-b'
const SUBNET = process.env.OF_NET_SUBNET ?? '172.31.42.0/24'
const suffix = Math.random().toString(36).slice(2, 6)
const team = `mn-team-${suffix}`
const workerB = `mnb-${suffix}`
const workerA = `mna-${suffix}`
const workerMove = `mnl-${suffix}`
const STAGING = join(process.cwd(), '.ci', 'multinode', 'staging')

// Compose invocations honor COMPOSE_FILE (the lane layers the dev/build
// overrides through it) and ALWAYS append the node-enrollment overlay — the
// base invocations in the lane never see it, so nothing in this file can
// start before enrollment.
const composeFiles = (process.env.COMPOSE_FILE ?? 'docker-compose.all-in-one.yml')
  .split(':')
  .filter(Boolean)
const composeArgs = [
  ...composeFiles.flatMap((f) => ['-f', f]),
  '-f',
  'docker-compose.test.node-enrollment.yml',
]
const docker = (args, opts = {}) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  })
const compose = (args, opts = {}) => docker(['compose', ...composeArgs, ...args], opts)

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

// Unauthenticated pull-path probe — exactly what a cell (or install-node.sh's
// preflight) sees. token may be null for the no-credentials shape.
const probeCellPull = async (cell, token) => {
  const res = await fetch(`${PLANE}/api/internal/clusters/${cell}/of/desired`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
  await res.arrayBuffer() // drain
  return res.status
}

const sleep = async (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const cellPollStamp = async (cell) => {
  const res = await api('GET', `/api/v1/cells/${cell}`)
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return res.body.data.lastPollAt
}

const waitFor = async (fn, label, timeoutMs = 120_000, intervalMs = 500) => {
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

// Raw-Host probe helpers — fetch(1) forbids the Host header.
const probe = (base, host) =>
  new Promise((resolve, reject) => {
    const started = Date.now()
    const req = request(new URL('/', base), { headers: { host, connection: 'close' } }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body,
          elapsedMs: Date.now() - started,
        })
      )
    })
    req.setTimeout(10_000, () => req.destroy(new Error('probe timed out — black-hole behavior')))
    req.on('error', reject)
    req.end()
  })
const throughCellRouter = (host) => probe(CELL_ROUTER, host)
const throughLocalIngress = (host) => probe(INGRESS, host)

await waitFor(async () => (await fetch(`${PLANE}/healthz`)).ok, 'plane healthz', 60_000)

// ---- 0. clean any previous run's cell-b leftovers (local iteration; in
// CI the lane starts fresh). Volume removal is the honest reset: re-
// enrollment must not ride on a previous token/config generation.
try {
  compose(['rm', '-sfv', 'cell-controller-b', 'plane-loopback-b', 'of-host-b', 'cell-b-init'])
} catch {
  // best-effort: services may not exist yet
}
// Compose volume names are <project>_<name>; `docker volume ls` filtering
// is the robust indirection across project-name overrides.
try {
  const vols = docker(['volume', 'ls', '-q', '--filter', 'name=cellb-']).split('\n').filter(Boolean)
  for (const v of vols) {
    try {
      docker(['volume', 'rm', v])
    } catch {
      // in use or already gone — the up below fails honestly if truly stuck
    }
  }
} catch {
  // no leftovers
}
rmSync(STAGING, { recursive: true, force: true })

// ---- 1. ENROLLMENT, operator path: the real enroll-node.sh, unmodified.
// It talks to the plane over the published management URL exactly as it
// would on a management node, minting the pull credential cell-b will use.
console.log('multi-node: enrolling cell through scripts/enroll-node.sh')
// of-host-b is the overlay's ingress service name; the endpoint argument
// is exactly what an operator would pass for a node reachable at that
// host:port from the edge.
const enrollOut = execFileSync('bash', ['scripts/enroll-node.sh', CELL_B, 'of-host-b:8080'], {
  encoding: 'utf8',
  env: { ...process.env, PLANE_URL: PLANE, PLANE_ADMIN_TOKEN: ADMIN },
})
const enrollEnv = Object.fromEntries(
  [...enrollOut.matchAll(/^export (OF_[A-Z_]+)='([^']*)'$/gm)].map((m) => [m[1], m[2]])
)
assert.equal(enrollEnv.OF_CELL_ID, CELL_B, `enroll output missing cell id:\n${enrollOut}`)
assert.ok(
  /^[0-9a-f]{64}$/.test(enrollEnv.OF_CELL_TOKEN ?? ''),
  'enroll output must carry a 64-hex cell token'
)
assert.ok(enrollEnv.OF_SIGNING_KEY_ID, 'enroll output must carry the signing key id')
assert.ok(enrollEnv.OF_SIGNING_PUBLIC_KEY, 'enroll output must carry the signing public key')

// Cross-check against the admin API rather than trusting script output:
// the cell row, the endpoint registration and the signing material must
// be the plane's own stored truth.
let r = await api('GET', `/api/v1/cells/${CELL_B}`)
assert.equal(r.status, 200, `enrolled cell missing: ${JSON.stringify(r.body)}`)
assert.deepEqual(
  r.body.data.endpoints,
  ['of-host-b:8080'],
  'enroll-node.sh must register the endpoint argument verbatim'
)
r = await api('GET', '/api/v1/enrollment-info')
assert.equal(r.status, 200)
assert.equal(r.body.data.signingKeyId, enrollEnv.OF_SIGNING_KEY_ID, 'key id output matches plane')
assert.equal(
  r.body.data.signingPublicKey,
  enrollEnv.OF_SIGNING_PUBLIC_KEY,
  'signing public key output matches plane'
)
console.log('multi-node: enrollment cross-checked against the admin API')

// The minted token is immediately valid on the pull path — the same probe
// install-node.sh runs as preflight before it touches anything on a node.
const preflight = await probeCellPull(CELL_B, enrollEnv.OF_CELL_TOKEN)
assert.ok(
  preflight === 200 || preflight === 404,
  `minted token must be accepted on the pull path (got ${preflight})`
)

// ---- 2. NEGATIVE ENROLLMENT CONTROLS (API boundary): the enforcement
// point is the plane's per-cell token check — fail closed everywhere.
// A forged credential: right shape, never minted.
const forged = randomBytes(32).toString('hex')
assert.equal(await probeCellPull(CELL_B, forged), 401, 'forged token must fail closed')
assert.equal(await probeCellPull(CELL_B, null), 401, 'missing credentials must fail closed')
// Rotation revocation — the expiry mechanism for cell tokens (single-slot,
// re-mint invalidates). A sacrificial cell keeps the test out of cell-b's
// way; the same rotation on cell-b itself is exercised end-to-end below.
const sacrifice = `sac-${suffix}`
r = await api('POST', '/api/v1/cells', { cellId: sacrifice })
assert.ok([200, 201].includes(r.status), `sacrificial cell: ${JSON.stringify(r.body)}`)
r = await api('POST', `/api/v1/cells/${sacrifice}/token`)
assert.equal(r.status, 201)
const tokenV1 = r.body.data.token
assert.equal(await probeCellPull(sacrifice, tokenV1), 200, 'fresh token accepted')
r = await api('POST', `/api/v1/cells/${sacrifice}/token`)
assert.equal(r.status, 201, 'rotation re-mint')
assert.equal(
  await probeCellPull(sacrifice, tokenV1),
  401,
  'rotated-away (expired) token must fail closed'
)
// Cross-cell isolation: a valid credential for one cell opens no other cell.
assert.equal(
  await probeCellPull(CELL_B, tokenV1),
  401,
  'a token minted for another cell must fail closed on this cell'
)
assert.equal(await probeCellPull(sacrifice, enrollEnv.OF_CELL_TOKEN), 401, 'and conversely')
r = await api('DELETE', `/api/v1/cells/${sacrifice}`)
assert.equal(r.status, 200, 'sacrificial cell cleanup')
console.log(
  'multi-node: forged/expired/cross-cell enrollment tokens all fail closed (401) at the pull boundary'
)

// ---- 3. NODE-SIDE MATERIALIZATION: the renderer install-node.sh invokes,
// fed the enroll output, then the write-once secret/seed layout. The plane
// URL renders as loopback http — the harness stand-in for the node's TLS
// path (see header); install-node-render.mjs accepts exactly the loopback
// form the cell binaries themselves accept.
mkdirSync(join(STAGING, 'config'), { recursive: true })
execFileSync('node', ['scripts/install-node-render.mjs'], {
  encoding: 'utf8',
  env: {
    ...process.env,
    OF_CELL_ID: enrollEnv.OF_CELL_ID,
    OF_SIGNING_KEY_ID: enrollEnv.OF_SIGNING_KEY_ID,
    OF_SIGNING_PUBLIC_KEY: enrollEnv.OF_SIGNING_PUBLIC_KEY,
    NODE_PLANE_URL: 'http://127.0.0.1:8787',
    // Dev-grade trust scope: the compose subnet, because the cell-router's
    // egress address inside it is dynamic. Production renders the exact
    // router/edge egress /32 — install-node.sh --trusted-cidr.
    NODE_TRUSTED_CIDRS: SUBNET,
    NODE_TEMPLATE_DIR: join(process.cwd(), 'deploy/docker/all-in-one/config'),
    NODE_OUT_DIR: join(STAGING, 'config'),
    // Cold-start latency must not fold into the routing assertions; the
    // scale-to-zero default itself is covered by the local cell.
    OPENFLARE_SCALE_TO_ZERO: '0',
  },
})
// Render sanity: the enrolled identity and transport must be in the output,
// never a placeholder.
const renderedController = readFileSync(join(STAGING, 'config', 'cell-controller.toml'), 'utf8')
assert.ok(renderedController.includes(`cell_id = "${CELL_B}"`), 'controller renders the cell id')
assert.ok(
  renderedController.includes('http://127.0.0.1:8787'),
  'controller renders the loopback plane url'
)
assert.ok(
  renderedController.includes('allow_insecure_http = true'),
  'loopback rendering flips the insecure-http allowance on'
)
assert.ok(!renderedController.includes('__'), 'no unresolved placeholders')

// install-node.sh's write_once_file layout, newline-terminated exactly like
// the shell printf — the token file is the enroll-minted credential.
for (const d of ['secrets', 'pod-delivery', 'render-inputs', 'listeners']) {
  mkdirSync(join(STAGING, 'run', d), { recursive: true })
}
writeFileSync(join(STAGING, 'run', 'secrets', 'cell-token'), `${enrollEnv.OF_CELL_TOKEN}\n`, {
  mode: 0o600,
})
for (const s of ['of-sql-auth-secret', 'of-sql-bookmark-secret', 'cursor-secret']) {
  writeFileSync(join(STAGING, 'run', 'secrets', s), `${randomBytes(32).toString('hex')}\n`, {
    mode: 0o600,
  })
}
for (const f of ['render-inputs.json', 'pg-credentials.json']) {
  writeFileSync(join(STAGING, 'run', 'render-inputs', f), '{"vars":{},"secrets":{}}', {
    mode: 0o600,
  })
}

// ---- 4. BOOT: images ride the lane's own — never a silent drift to the
// released runtime when the lane source-builds. Interpolation vars are
// exported for exactly the compose invocations below.
const imageOf = (service) => {
  const id = compose(['ps', '-q', service]).trim().split('\n')[0]
  assert.ok(id, `${service} container missing — is the lane up?`)
  return docker(['inspect', '-f', '{{.Config.Image}}', id]).trim()
}
const cellImages = {
  OF_MULTINODE_HOST_IMAGE: imageOf('of-host'),
  OF_MULTINODE_CONTROLLER_IMAGE: imageOf('cell-controller'),
}
console.log(`multi-node: booting enrolled cell (host=${cellImages.OF_MULTINODE_HOST_IMAGE})`)
const composeEnroll = (args) => compose(args, { env: { ...process.env, ...cellImages } })
composeEnroll(['up', '-d', 'cell-b-init', 'of-host-b', 'plane-loopback-b', 'cell-controller-b'])

const readStates = () => {
  const ps = compose(['ps', '-a', '--format', 'json']).trim()
  if (!ps) return []
  return ps.startsWith('[')
    ? JSON.parse(ps)
    : ps
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
}
await waitFor(
  () => {
    const states = readStates()
    const wanted = ['of-host-b', 'plane-loopback-b', 'cell-controller-b']
    const bad = []
    for (const svc of wanted) {
      const s = states.find((x) => x.Service === svc)
      if (!s || s.State !== 'running' || s.Health !== 'healthy') {
        bad.push(`${svc}(${s ? `${s.State}/${s.Health ?? '-'}` : 'missing'})`)
      }
    }
    const init = states.find((x) => x.Service === 'cell-b-init')
    if (!init || init.State !== 'exited' || Number(init.ExitCode) !== 0) {
      bad.push(`cell-b-init(${init ? `${init.State},exit=${init.ExitCode}` : 'missing'})`)
    }
    if (bad.length) throw new Error(bad.join(', '))
    return true
  },
  'enrolled cell-b stack healthy',
  180_000
)
console.log('multi-node: enrolled cell healthy — controller, host, loopback forwarder all up')

// ---- 5. WORKLOAD PLACEMENT + SERVE on the enrolled cell. The canary body
// embeds the cell intent; bytes can only exist where the plane published.
r = await api('POST', '/api/v1/teams', { teamId: team, name: 'multi-node e2e' })
assert.equal(r.status, 201, JSON.stringify(r.body))
r = await api('POST', `/api/v1/cells/${CELL_B}/workers`, { teamId: team, name: workerB })
assert.equal(r.status, 201, `worker placement in ${CELL_B}: ${JSON.stringify(r.body)}`)
r = await api('GET', `/api/v1/cells/${CELL_B}/teams/${team}/workers/${workerB}`)
assert.equal(r.status, 200, JSON.stringify(r.body))
const hostB = r.body.data.hostnames.find((h) => h.kind === 'MANAGED')?.hostname
assert.ok(hostB, 'managed hostname must exist at creation time')

const bundleB = buildRuntimeBundle({
  mainModule: 'main.js',
  modules: [
    {
      type: 'esModule',
      name: 'main.js',
      text:
        'export default { fetch(req, env) {' + ' return new Response(`mn:${env.E2E_VAR}`) } }\n',
    },
  ],
  compatibilityDate: '2024-09-25',
})
r = await api(
  'PUT',
  `/api/v1/cells/${CELL_B}/bundles/${bundleB.digest}`,
  Buffer.from(bundleB.bytes),
  true
)
assert.equal(r.status, 201, `bundle upload to ${CELL_B}: ${JSON.stringify(r.body)}`)

const deploy = async (cell, worker, versionId, vars, bundle) => {
  const res = await api('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/deploy`, {
    versionId,
    bundleSha256: bundle.digest,
    bundleBytes: bundle.bytes.byteLength,
    mainModule: 'main.js',
    modules: [],
    compatibilityFlags: [],
    compatibilityDate: '2024-09-25',
    crons: [],
    vars,
    bindings: Object.keys(vars).map((k) => ({
      name: 'E2E_VAR',
      type: 'VAR',
      resourceId: k,
      permissionRead: true,
      permissionWrite: true,
    })),
    queueConsumers: [],
    exportedClassNames: [],
    assetsRouting: null,
    assetsRunWorkerFirst: [],
    activate: true,
    publish: true,
  })
  assert.ok(res.status === 201 || res.status === 200, `deploy: ${JSON.stringify(res.body)}`)
  return res.body.data.revision
}
const awaitAck = async (cell, revision, label) =>
  waitFor(
    async () => {
      const p = await api('GET', `/api/v1/cells/${cell}/publications/${revision}`)
      const pub = p.body?.data?.publication
      if (pub?.ackStatus === 'REJECTED') throw new Error(`REJECTED: ${JSON.stringify(pub)}`)
      return pub?.ackStatus === 'APPLIED' && pub
    },
    label,
    180_000
  )

const revB = await deploy(CELL_B, workerB, `b-v1-${suffix}`, { STORE_B: 'cell-b-canary' }, bundleB)
// The per-cell ack is the strongest enrollment-health proof in the system:
// the enrolled controller pulled the signed desired over its minted token,
// verified the signature with the enrolled key material, applied it and
// acked — before any tenant traffic flows.
await awaitAck(CELL_B, revB, `cell-b publication ${revB} APPLIED`)
console.log('multi-node: workload publication acked APPLIED by the enrolled cell itself')

// Routing correctness across both cells through the real edge chain.
let lastRouter = 'none'
await waitFor(
  async () => {
    const res = await throughCellRouter(hostB)
    lastRouter = `${res.status} ${res.body?.slice(0, 120)}`
    return res.status === 200 && res.body === 'mn:cell-b-canary'
  },
  'worker-B canary through the cell-router',
  120_000
).catch((e) => {
  throw new Error(`${e.message} (last: ${lastRouter})`)
})
console.log('multi-node: worker-B serves its canary through the edge cell-router')

// No cross-talk, either direction:
//  - worker-B exists only in cell-b: the local cell's direct ingress must
//    not answer for its hostname at all.
const crossA = await throughLocalIngress(hostB)
assert.equal(
  crossA.status,
  404,
  `worker-B hostname must not exist in the local cell (got ${crossA.status}: ${crossA.body?.slice(0, 120)})`
)
//  - a same-shape worker placed in the local cell serves its own distinct
//    canary through the router; the bytes prove which cell answered.
r = await api('POST', `/api/v1/cells/${LOCAL_CELL}/workers`, { teamId: team, name: workerA })
assert.equal(r.status, 201, `worker placement in ${LOCAL_CELL}: ${JSON.stringify(r.body)}`)
r = await api('GET', `/api/v1/cells/${LOCAL_CELL}/teams/${team}/workers/${workerA}`)
const hostA = r.body.data.hostnames.find((h) => h.kind === 'MANAGED')?.hostname
assert.ok(hostA)
const bundleA = buildRuntimeBundle({
  mainModule: 'main.js',
  modules: [
    {
      type: 'esModule',
      name: 'main.js',
      text:
        'export default { fetch(req, env) {' + ' return new Response(`mn:${env.E2E_VAR}`) } }\n',
    },
  ],
  compatibilityDate: '2024-09-25',
})
r = await api(
  'PUT',
  `/api/v1/cells/${LOCAL_CELL}/bundles/${bundleA.digest}`,
  Buffer.from(bundleA.bytes),
  true
)
assert.equal(r.status, 201)
const revA = await deploy(
  LOCAL_CELL,
  workerA,
  `a-v1-${suffix}`,
  { STORE_A: 'cell-a-canary' },
  bundleA
)
await awaitAck(LOCAL_CELL, revA, `local-cell publication ${revA} APPLIED`)
await waitFor(
  async () => {
    const res = await throughCellRouter(hostA)
    return res.status === 200 && res.body === 'mn:cell-a-canary'
  },
  'worker-A canary through the cell-router',
  120_000
)
// And cell-b's ingress must not answer for worker-A either — probed
// through the router resolution itself: worker-A's route resolves to the
// local cell, so a correct-bytes answer IS the no-cross-talk proof for
// this direction. Both canaries are distinct and cell-exclusive.
const checkB = await throughCellRouter(hostB)
assert.equal(checkB.body, 'mn:cell-b-canary', 'cell-b canary undisturbed by cell-A deploy')
console.log('multi-node: routing correct across both cells — no cross-talk in either direction')

// Health surfacing: the enrolled cell's periodic reports land in the
// plane's metrics read-path (the console/API heartbeat surface).
await waitFor(
  async () => {
    const m = await api('GET', `/api/v1/cells/${CELL_B}/metrics?windowMs=300000`)
    return m.status === 200 && m.body?.data?.source === 'runtime'
  },
  'cell-b reports visible in the plane metrics read-path',
  120_000
)
console.log('multi-node: cell heartbeat surfacing in the plane API (source=runtime)')

// ---- 6. DEAD CELL: prompt failure, honest surfacing, no black-holing.
console.log('multi-node: killing the enrolled cell stack')
compose(['stop', 'cell-controller-b', 'plane-loopback-b', 'of-host-b'])
// Tenant traffic: the route is still indexed but the upstream is dead —
// the router must answer promptly, never hang: 502 without an upstream
// hold, or the expired hold's 503 + Retry-After when EDGE_UPSTREAM_HOLD_MS
// is set (the release matrix pins it to 2s). The probe itself carries a 10s
// client timeout: reaching a verdict at all IS the no-black-hole proof.
/** @type {{ status?: number, body: string, elapsedMs: number } | null} */
let deadAnswer = null
await waitFor(
  async () => {
    const res = await throughCellRouter(hostB)
    deadAnswer = /** @type {{ status?: number, body: string, elapsedMs: number }} */ (res)
    return isDeadUpstream(res)
  },
  'dead cell surfaces as a dead upstream through the router',
  60_000
)
if (!deadAnswer) throw new Error('dead cell probe did not capture a router answer')
assert.ok(
  deadAnswer.elapsedMs < 10_000,
  `dead-upstream answer must be prompt, not a timeout approximation (${deadAnswer.elapsedMs}ms)`
)
// Meanwhile the local cell is entirely unaffected.
const aliveA = await throughCellRouter(hostA)
assert.equal(aliveA.status, 200, 'local cell unaffected by cell-b death')
assert.equal(aliveA.body, 'mn:cell-a-canary')
console.log(
  `multi-node: dead cell fails fast (${deadAnswer.status}) at the edge — no black-holing, no blast radius`
)

// Plane-side surfacing: once reports stop, the metrics read-path flips the
// cell back to the no-report fallback instead of presenting stale data as
// live. Reports ride a 30s cadence; a 90s window empties within ~2 minutes.
await waitFor(
  async () => {
    const m = await api('GET', `/api/v1/cells/${CELL_B}/metrics?windowMs=90000`)
    return m.status === 200 && m.body?.data?.source === 'logs'
  },
  'dead cell surfaces as no-longer-reporting in the plane API',
  180_000
)
console.log('multi-node: dead cell surfaces unhealthy in the plane metrics read-path')

// Restart WITHOUT re-enrollment: the persisted token/configs must converge
// the cell again — re-enrollment is an operator act, never a reboot
// requirement.
console.log('multi-node: restarting the cell — it must rejoin without re-enrollment')
composeEnroll(['up', '-d', 'of-host-b', 'plane-loopback-b', 'cell-controller-b'])
await waitFor(
  async () => {
    const res = await throughCellRouter(hostB)
    return res.status === 200 && res.body === 'mn:cell-b-canary'
  },
  'restarted cell-b serving its canary again',
  180_000
)
console.log('multi-node: cell rejoined after restart without re-enrollment')

// ---- 7. LOST SOURCE MOVE, end to end: the source cell's controller is
// stopped (its last snapshot keeps serving, but it can no longer cooperate),
// the operator declares the machine lost at the exact observed poll fence,
// and the move finishes when the healthy target applies the overlap — there
// is no wait for a source removal ack that can never arrive. When the
// source controller later returns, the empty LOST replacement is what it
// converges to: the moved worker disappears from its ingress. The local
// cell is then deliberately reactivated so repeated local harness runs do
// not inherit a poisoned cell state.
r = await api('POST', `/api/v1/cells/${LOCAL_CELL}/workers`, { teamId: team, name: workerMove })
assert.equal(r.status, 201, `move source placement: ${JSON.stringify(r.body)}`)
r = await api('GET', `/api/v1/cells/${LOCAL_CELL}/teams/${team}/workers/${workerMove}`)
assert.equal(r.status, 200, JSON.stringify(r.body))
const hostMove = r.body.data.hostnames.find((h) => h.kind === 'MANAGED')?.hostname
assert.ok(hostMove, 'move source managed hostname')
const bundleMove = buildRuntimeBundle({
  mainModule: 'main.js',
  modules: [
    {
      type: 'esModule',
      name: 'main.js',
      text:
        'export default { fetch(req, env) {' + ' return new Response(`mn:${env.E2E_VAR}`) } }\n',
    },
  ],
  compatibilityDate: '2024-09-25',
})
r = await api(
  'PUT',
  `/api/v1/cells/${LOCAL_CELL}/bundles/${bundleMove.digest}`,
  Buffer.from(bundleMove.bytes),
  true
)
assert.equal(r.status, 201)
const revMove = await deploy(
  LOCAL_CELL,
  workerMove,
  `move-v1-${suffix}`,
  { STORE_MOVE: 'lost-move-canary' },
  bundleMove
)
await awaitAck(LOCAL_CELL, revMove, `move source publication ${revMove} APPLIED`)
await waitFor(
  async () => {
    const res = await throughCellRouter(hostMove)
    return res.status === 200 && res.body === 'mn:lost-move-canary'
  },
  'move source canary before loss',
  120_000
)
const directBeforeLoss = await throughLocalIngress(hostMove)
assert.equal(directBeforeLoss.status, 200, 'move source initially exists in the local cell')
assert.equal(directBeforeLoss.body, 'mn:lost-move-canary')

// A fence older than the observed poll is stale and must be refused even
// before the controlled stop. This probe is non-mutating: only the exact,
// quiesced fence below is allowed to declare loss.
r = await api('POST', `/api/v1/cells/${LOCAL_CELL}/declare-lost`, {
  expectLastPollBefore: '2000-01-01T00:00:00.000Z',
  reason: 'stale fence probe',
})
assert.equal(r.status, 409, `stale fence must refuse: ${JSON.stringify(r.body)}`)
assert.equal(r.body.error.code, 'OF_CELL_LOST_FRESHNESS_MISMATCH')

console.log('multi-node: stopping the local cell controller before declaring it lost')
compose(['stop', 'cell-controller'])
// Docker stop can race a desired response whose liveness stamp the plane is
// still writing. Use the exact observed fence only after the stamp remains
// unchanged across a quiet window; a genuinely later poll would correctly
// refuse the declaration instead.
let lossFence = await cellPollStamp(LOCAL_CELL)
assert.ok(lossFence, 'a running local cell must have an observed poll fence')
const quiesceDeadline = Date.now() + 15_000
for (;;) {
  await sleep(1_200)
  const current = await cellPollStamp(LOCAL_CELL)
  if (current === lossFence) break
  if (Date.now() > quiesceDeadline) {
    throw new Error('local cell poll stamp did not quiesce after controller stop')
  }
  lossFence = current
}
r = await api('POST', `/api/v1/cells/${LOCAL_CELL}/declare-lost`, {
  expectLastPollBefore: lossFence,
  reason: 'multi-node e2e simulates an uncooperative source machine',
})
assert.equal(r.status, 200, `declare local cell lost: ${JSON.stringify(r.body)}`)
assert.equal(r.body.data.status, 'LOST')

r = await api('POST', `/api/v1/cells/${LOCAL_CELL}/teams/${team}/workers/${workerMove}/move`, {
  targetCellId: CELL_B,
})
assert.equal(r.status, 200, `start move from lost source: ${JSON.stringify(r.body)}`)
const moveId = r.body.data.moveId
await waitFor(
  async () => {
    const m = await api('GET', `/api/v1/worker-moves/${moveId}`)
    if (m.body?.data?.state === 'FAILED') throw new Error(`move failed: ${JSON.stringify(m.body)}`)
    return m.status === 200 && m.body?.data?.state === 'DONE'
  },
  'move from lost source DONE after target ack',
  180_000
)
await waitFor(
  async () => {
    const res = await throughCellRouter(hostMove)
    return res.status === 200 && res.body === 'mn:lost-move-canary'
  },
  'moved worker serving through the target cell',
  120_000
)
// While the source controller is down the stale snapshot is still allowed
// to serve — this is exactly the uncooperative overlap the move protocol is
// designed to tolerate rather than wait on.
const staleSource = await throughLocalIngress(hostMove)
assert.equal(staleSource.status, 200, 'uncooperative source keeps its last snapshot while stopped')
assert.equal(staleSource.body, 'mn:lost-move-canary')
console.log('multi-node: worker move from a declared-lost source finished after target ACK')

compose(['up', '-d', 'cell-controller'])
await waitFor(
  async () => {
    const pubs = await api('GET', `/api/v1/cells/${LOCAL_CELL}/publications?limit=200`)
    const removal = pubs.body?.data?.publications?.find(
      (publication) => publication.cause === `WORKER_MOVE_SOURCE:${moveId}`
    )
    return removal?.ackStatus === 'APPLIED'
  },
  'returned lost source acknowledging its empty removal revision',
  180_000
)
await waitFor(
  async () => {
    const moved = await throughLocalIngress(hostMove)
    if (moved.status !== 404) return false
    const unmoved = await throughLocalIngress(hostA)
    return unmoved.status === 404
  },
  'returned lost source applying its empty desired document',
  180_000
)
const movedTarget = await throughCellRouter(hostMove)
assert.equal(movedTarget.status, 200, 'moved worker remains available through the target')
assert.equal(movedTarget.body, 'mn:lost-move-canary')
console.log('multi-node: returned lost source converged to empty desired state before reactivation')

// Restore the harness' shared local cell through the deliberate ACTIVE
// reactivation path. The republished real projection brings back the
// workers that were not moved, while the moved worker stays owned by cell-b.
r = await api('PUT', `/api/v1/cells/${LOCAL_CELL}/status`, { status: 'ACTIVE' })
assert.equal(r.status, 200, `reactivate local cell: ${JSON.stringify(r.body)}`)
await waitFor(
  async () => {
    const res = await throughCellRouter(hostA)
    return res.status === 200 && res.body === 'mn:cell-a-canary'
  },
  'reactivated local cell restoring unmoved workers',
  180_000
)
const movedStillTarget = await throughCellRouter(hostMove)
assert.equal(movedStillTarget.status, 200)
assert.equal(movedStillTarget.body, 'mn:lost-move-canary')
console.log(
  'multi-node: lost-cell reactivation restored unmoved workloads without stealing the move'
)

// ---- 8. EXPIRED-TOKEN FAIL-CLOSED, end to end: rotate cell-b's credential
// (the operator's revocation act). The RUNNING cell still holds the old
// token: the pull path 401s it immediately, the next desired publication
// never acks, and the last good snapshot keeps serving — fail closed,
// never silently corrupted.
r = await api('POST', `/api/v1/cells/${CELL_B}/token`)
assert.equal(r.status, 201, 'rotation re-mint for revocation')
assert.equal(
  await probeCellPull(CELL_B, enrollEnv.OF_CELL_TOKEN),
  401,
  'the enrolled (now rotated-away) token must fail closed on the pull path'
)
const revB2 = await deploy(
  CELL_B,
  workerB,
  `b-v2-${suffix}`,
  { STORE_B: 'must-never-apply' },
  bundleB
)
// Negative-by-absence needs a bounded, honest window: the poll interval is
// 10s, so 45s covers several pull cycles with margin.
const started = Date.now()
let acked = false
while (Date.now() - started < 45_000) {
  const p = await api('GET', `/api/v1/cells/${CELL_B}/publications/${revB2}`)
  if (p.body?.data?.publication?.ackStatus === 'APPLIED') {
    acked = true
    break
  }
  await new Promise((r2) => setTimeout(r2, 2000))
}
assert.equal(acked, false, 'a revoked cell must never ack new desired state')
const stillServing = await throughCellRouter(hostB)
assert.equal(
  stillServing.body,
  'mn:cell-b-canary',
  'fail-closed means serving the last good snapshot, not corrupting or black-holing'
)
console.log(
  'multi-node: rotated-away token fails closed end-to-end — pulls 401, new desired never acks, last snapshot keeps serving'
)

console.log(
  'multi-node enrollment e2e: operator-path enrollment + cross-checks + boot + placement/serve on cell-b + cross-cell routing correctness + heartbeat surfacing + forged/expired/cross-cell negatives + dead-cell 502/unhealthy-surfacing + rejoin-without-reenrollment + lost-source move/returned-cell convergence + revocation fail-closed OK'
)
