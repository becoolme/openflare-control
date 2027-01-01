// e2e for docker-compose.all-in-one.yml — asserts the WHOLE platform
// path on one host: plane API → signed desired → cell-controller pull →
// of-host/workerd ingress → response, plus the console auth gate.
// The workflow brings the stack up; this script only talks HTTP.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { request } from 'node:http'
import { verifyStaticAssets } from './verify-static-assets.mjs'
import { verifySharedSecret } from './verify-shared-secret.mjs'
import { verifyWorkerCompatibility } from './verify-worker-compatibility.mjs'
import { verifyJsonBindings } from './verify-json-bindings.mjs'
import { verifyTemplateRouting } from './verify-template-routing.mjs'
import { verifyQueueRoundtrip } from './verify-queue-roundtrip.mjs'
import { verifyBrowserRun } from './verify-browser-run.mjs'
import { verifyHyperdrive } from './verify-hyperdrive.mjs'
import { verifyDurableObjects } from './verify-durable-objects.mjs'
import { verifyWorkflows } from './verify-workflows.mjs'
import { verifyCronWebSocket } from './verify-cron-websocket.mjs'
import { verifyCronRun } from './verify-cron-run.mjs'
import { verifyBackupDrill } from './verify-backup-drill.mjs'
import { verifyD1Insights } from './verify-d1-insights.mjs'
import { verifyD1Metrics } from './verify-d1-metrics.mjs'
import { verifyD1TimeTravelMigrations } from './verify-d1-time-travel-migrations.mjs'
import { verifyMultiCellRouting } from './verify-multi-cell-routing.mjs'
import { verifyR2 } from './verify-r2.mjs'
import { verifyKvPurge } from './verify-kv-purge.mjs'
import { verifyR2Public } from './verify-r2-public.mjs'
import { verifyInvocationMetrics } from './verify-invocation-metrics.mjs'
import { verifyWorkerLogs } from './verify-logs.mjs'
import { verifyEnrollNode } from './verify-enroll-node.mjs'
import { verifyVectorize } from './verify-vectorize.mjs'
import { assertZeroRestarts, probePlaneBootSecrets } from './lib/plane-boot-secrets.mjs'
import { buildRuntimeBundle } from '../packages/control/dist/index.js'

// Compose invocations honor COMPOSE_FILE (colon-separated, the docker
// compose convention) so the dev override layers in without editing
// call sites; default is the prebuilt base file alone.
const composeFiles = (process.env.COMPOSE_FILE ?? 'docker-compose.all-in-one.yml')
  .split(':')
  .filter(Boolean)
const composeArgs = composeFiles.flatMap((f) => ['-f', f])

// Fixed loopback ports in CI; env-overridable so a local run can coexist
// with anything already bound on the host (pair with a local compose
// overlay that republishes the container ports elsewhere).
const PLANE = process.env.E2E_PLANE_URL ?? 'http://127.0.0.1:8787'
const CONSOLE = process.env.E2E_CONSOLE_URL ?? 'http://127.0.0.1:8788'
const INGRESS = process.env.E2E_INGRESS_URL ?? 'http://127.0.0.1:8080'
const CELL_ROUTER = process.env.E2E_CELL_ROUTER_URL ?? 'http://127.0.0.1:8791'
const ADMIN = process.env.PLANE_ADMIN_TOKEN
const CONSOLE_PW = process.env.CONSOLE_AUTH_PASSWORD
const CELL = process.env.OF_CELL_ID ?? 'local'
// Keep the suffix short: workerd unix socket paths embed the tenant AND
// worker names (plus their directories), and the all-in-one layout already
// sits deep enough that long names exceed SUN_LEN — a timestamped suffix
// made the e2e a dice roll on path length.
const suffix = Math.random().toString(36).slice(2, 6)
const team = `team-${suffix}`
const worker = `aio-${suffix}`

const api = async (method, path, body, raw = false) => {
  const headers = { authorization: `Bearer ${ADMIN}` }
  if (raw) headers['content-type'] = 'application/octet-stream'
  else if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${PLANE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  })
  const rawBytes = Buffer.from(await res.arrayBuffer())
  const text = rawBytes.toString()
  return {
    status: res.status,
    rawBytes,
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

// Every active container must reach its cold-start steady state before the
// platform assertions begin: long-running services running (and healthy where
// that probe is meaningful before the first deployment), one-shot initializers
// exited 0. Besides being a useful invariant in its own right, this is what
// makes the lane a compose-semantics test rather than only a control-plane API test.
const readComposeStates = () => {
  const ps = execFileSync('docker', ['compose', ...composeArgs, 'ps', '-a', '--format', 'json'], {
    encoding: 'utf8',
  })
  // `--format json` is NDJSON on older compose, a JSON array on newer.
  const trimmed = ps.trim()
  if (!trimmed) return []
  return trimmed.startsWith('[')
    ? JSON.parse(trimmed)
    : trimmed
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
}

const serviceStateSummary = (s) =>
  `${s.Service}(${s.State}${s.Health ? `/${s.Health}` : ''},exit=${s.ExitCode})`

const waitForServiceHealthy = (service, label, timeoutMs = 120_000) =>
  waitFor(
    () => {
      const state = readComposeStates().find((s) => s.Service === service)
      if (!state) throw new Error(`${service} container missing`)
      if (state.State !== 'running' || state.Health !== 'healthy') {
        throw new Error(serviceStateSummary(state))
      }
      return state
    },
    label,
    timeoutMs
  )

const states = await waitFor(
  () => {
    const current = readComposeStates()
    if (current.length === 0) throw new Error('no compose containers found')
    const oneShots = new Set(['cell-init', 'silo-init', 'storage-init'])
    const notReady = current
      .filter((s) => {
        if (oneShots.has(s.Service)) return s.State !== 'exited' || Number(s.ExitCode) !== 0
        if (s.State !== 'running') return true
        // of-provider's pgProxy listener is desired-state-dependent: it
        // binds only after the first compute.desired snapshot arrives. On a
        // fresh stack there is deliberately no snapshot yet, so health is a
        // post-deploy invariant, not a startup invariant. Require liveness
        // here and tighten to health after the first deployment below.
        if (s.Service === 'of-provider') return false
        return Boolean(s.Health) && s.Health !== 'healthy'
      })
      .map(serviceStateSummary)
    if (notReady.length > 0) throw new Error(`services not ready: ${notReady.join(', ')}`)
    return current
  },
  'compose services running/healthy',
  300_000
)

// cell-init must have finished cleanly — the whole cell wiring depends
// on the token/config/secrets it seeds.
const init = states.find((s) => s.Service === 'cell-init')
assert.ok(init, 'cell-init container missing')
assert.equal(init.State + '|' + init.ExitCode, 'exited|0', `cell-init: ${init.Status}`)

// Boot-secret probe (#812): every secret the plane reads at boot must be
// readable by the plane uid (1000) inside the container. The probe list is
// derived from the rendered compose `secrets:` mounts paired with their
// `<NAME>_FILE` variables (scripts/lib/plane-boot-secrets.mjs), so a boot
// secret added to compose is probed here without editing this script. A
// root-owned 0600 file (the v0.15 GitHub App key regression) fails the probe
// for required secrets; the GitHub App key is guarded (the boot import logs
// and skips), so an unreadable key there is reported, not fatal — the
// gitdeploy lane below additionally proves the readable path end to end.
const renderedConfig = JSON.parse(
  execFileSync('docker', ['compose', ...composeArgs, 'config', '--format', 'json'], {
    encoding: 'utf8',
  })
)
const bootSecrets = await probePlaneBootSecrets({
  model: renderedConfig,
  service: 'plane',
  execInService: async (script) =>
    execFileSync(
      'docker',
      ['compose', ...composeArgs, 'exec', '-T', 'plane', 'node', '-e', script],
      {
        encoding: 'utf8',
      }
    ),
})
for (const entry of bootSecrets.evaluation.entries) {
  console.log(
    `ok plane boot secret ${entry.source} (${entry.envName ?? 'mount path'}): ${entry.status}`
  )
}
assert.ok(
  bootSecrets.evaluation.ok,
  `plane boot-secret probe failed:\n${bootSecrets.evaluation.failures.join('\n')}`
)
console.log('ok git deploy: every plane boot secret is readable by the plane uid')

const assertPlaneDidNotRestart = (label) => {
  const containerId = execFileSync('docker', ['compose', ...composeArgs, 'ps', '-q', 'plane'], {
    encoding: 'utf8',
  }).trim()
  assert.ok(containerId, 'plane container id missing for restart check')
  const inspected = execFileSync('docker', ['inspect', '--format', '{{json .}}', containerId], {
    encoding: 'utf8',
  })
  assertZeroRestarts(JSON.parse(inspected), `plane (${label})`)
}

assertPlaneDidNotRestart('boot')

// Git-deploy lane (#812 ask 1): the plane booted with a fixture GitHub App
// through the installer secret path. The App is fake, so the boot import must
// reach GitHub, fail, log its skip, and leave the plane healthy with zero
// restarts. The unreadable-skip line here would mean the installer hand-off
// (chown to uid 1000) regressed instead.
if (process.env.E2E_GITHUB_APP_IMPORT_EXPECTED === '1') {
  const planeLogs = execFileSync(
    'docker',
    ['compose', ...composeArgs, 'logs', '--no-color', 'plane'],
    { encoding: 'utf8' }
  )
  assert.ok(
    planeLogs.includes('legacy GitHub App import failed; will retry on next boot'),
    'plane log must show the fake legacy GitHub App import failing and being skipped'
  )
  assert.ok(
    !planeLogs.includes('legacy GitHub App credentials are unreadable by the plane'),
    'plane log shows the installer-provided GitHub App key was unreadable by uid 1000'
  )
  console.log('ok git deploy: fake GitHub App import logged its skip on a healthy plane')
}

// Console gate: anonymous → 401; the admin signs in (the plane verifies the
// console password) and the session cookie proxies through.
let response = await fetch(`${CONSOLE}/api/v1/cells`)
assert.equal(response.status, 401, 'console must require auth')
response = await fetch(`${CONSOLE}/api/v1/auth/sign-in`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-openflare-console-request': '1' },
  body: JSON.stringify({ login: 'admin', password: CONSOLE_PW }),
})
assert.equal(response.status, 201, 'console admin sign-in must succeed')
const consoleSession = response.headers.getSetCookie()[0].split(';')[0]
response = await fetch(`${CONSOLE}/api/v1/cells`, { headers: { cookie: consoleSession } })
assert.equal(response.status, 200, 'console session must proxy to the admin API')

// The bootstrapped cell is registered.
let r = await api('GET', `/api/v1/cells/${CELL}`)
assert.equal(r.status, 200, `cell ${CELL} missing`)
assert.equal(r.body.data.cellId, CELL)

// Worker + hostname + bundle + deploy → cell ack → ingress serve.
r = await api('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })
assert.equal(r.status, 201, JSON.stringify(r.body))
r = await api('POST', `/api/v1/cells/${CELL}/workers`, { teamId: team, name: worker })
assert.equal(r.status, 201, JSON.stringify(r.body))
r = await api('GET', `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}`)
assert.equal(r.status, 200, JSON.stringify(r.body))
const managed = r.body.data.hostnames.find((host) => host.kind === 'MANAGED')
assert.equal(managed?.status, 'VERIFIED', 'worker creation must assign a verified hostname')
const hostname = managed.hostname

const bundleValue = buildRuntimeBundle({
  mainModule: 'main.js',
  modules: [
    {
      type: 'esModule',
      name: 'main.js',
      text:
        'export default { fetch(req, env) {' + ' return new Response(`aio:${env.E2E_VAR}`) } }\n',
    },
  ],
  compatibilityDate: '2024-09-25',
})
r = await api(
  'PUT',
  `/api/v1/cells/${CELL}/bundles/${bundleValue.digest}`,
  Buffer.from(bundleValue.bytes),
  true
)
assert.equal(r.status, 201, `bundle upload: ${JSON.stringify(r.body)}`)

const deploy = async (versionId, vars, opts = {}) => {
  const bundle = opts.bundle ?? bundleValue
  const res = await api('POST', `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}/deploy`, {
    versionId,
    bundleSha256: bundle.digest,
    bundleBytes: bundle.bytes.byteLength,
    mainModule: 'main.js',
    modules: [],
    compatibilityFlags: [],
    compatibilityDate: '2024-09-25',
    crons: [],
    vars,
    // vars is the render-inputs value store keyed by varRef; a VAR
    // binding maps an env name onto that ref. The deploy boundary
    // claims ONE env-name namespace across vars keys and binding
    // names, so a store key and its env name must differ —
    // `opts.envNames[varRef]` supplies the env name (defaults to the
    // varRef itself only where no collision exists).
    bindings: [
      ...Object.keys(vars).map((k) => ({
        name: opts.envNames?.[k] ?? k,
        type: 'VAR',
        resourceId: k,
        permissionRead: true,
        permissionWrite: true,
      })),
      ...(opts.extraBindings ?? []),
    ],
    queueConsumers: [],
    exportedClassNames: [],
    assetsRouting: null,
    assetsRunWorkerFirst: [],
    ...(opts.cache ? { cache: opts.cache } : {}),
    activate: true,
    publish: true,
  })
  // 201 = created, 200 = idempotent replay of the same version/digest.
  assert.ok(res.status === 201 || res.status === 200, `deploy: ${JSON.stringify(res.body)}`)
  const revision = res.body.data.revision
  await waitFor(
    async () => {
      const p = await api('GET', `/api/v1/cells/${CELL}/publications/${revision}`)
      const pub = p.body?.data?.publication
      if (pub?.ackStatus === 'REJECTED') throw new Error(`REJECTED: ${JSON.stringify(pub)}`)
      return pub?.ackStatus === 'APPLIED' && pub
    },
    `publication ${revision} APPLIED`,
    180_000
  )
}

// Render-inputs ride their own channel to the cell — the first
// generation can install before the vars file lands (envelope is
// adopted, inputs lag one cycle). A second deploy re-converges
// against the by-then-populated render-inputs, exercising both the
// vars path and a rolling upgrade.
await deploy(`v1-${suffix}`, {})
// The first APPLIED publication means compute.desired has converged onto the
// cell. Only now is of-provider's health contract meaningful: its pgProxy
// listener intentionally does not exist before that first snapshot, so the
// startup gate above accepted liveness and this post-deploy gate tightens it.
await waitForServiceHealthy(
  'of-provider',
  'of-provider healthy after first desired snapshot',
  120_000
)
await deploy(
  `v2-${suffix}`,
  { E2E_STORE: 'all-in-one-var' },
  { envNames: { E2E_STORE: 'E2E_VAR' } }
)

// Diagnostics for the vars channel: whether the plane serves them and
// what the cell-controller wrote — KEYS ONLY, values may be secrets.
const ri = await api('GET', `/api/v1/cells/${CELL}/render-inputs`)
const riKeys = (d) =>
  d?.tenants
    ? Object.fromEntries(
        Object.entries(d.tenants).map(([t, v]) => [
          t,
          { vars: Object.keys(v.vars ?? {}), secrets: Object.keys(v.secrets ?? {}) },
        ])
      )
    : d
console.log('plane render-inputs:', ri.status, JSON.stringify(riKeys(ri.body?.data)))
try {
  const file = execFileSync(
    'docker',
    [
      'compose',
      ...composeArgs,
      'exec',
      '-T',
      'of-host',
      'cat',
      '/run/of/render-inputs/render-inputs.json',
    ],
    { encoding: 'utf8' }
  )
  let parsed
  try {
    parsed = JSON.stringify(riKeys(JSON.parse(file)))
  } catch {
    parsed = `<unparseable ${file.length}b>`
  }
  console.log('cell render-inputs file:', parsed)
} catch (e) {
  console.log('cell render-inputs file unreadable:', e.message)
}

// Ingress: Host header routes to the worker; the var travels through
// the cell's render-inputs into the worker env. Raw http.request —
// fetch treats Host as forbidden.
const ingress = (host = hostname, pathname = '/', options = {}) =>
  new Promise((resolve, reject) => {
    const req = request(
      new URL(pathname, INGRESS),
      { method: options.method, headers: { ...options.headers, host, connection: 'close' } },
      (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }))
      }
    )
    req.on('error', reject)
    req.end()
  })

// Same raw-Host probing, but through the edge data-plane router published by
// the development override. A bounded client timeout makes the unknown-host
// assertion below prove a fallback response rather than silently hanging.
const throughCellRouter = (host = hostname, pathname = '/') =>
  new Promise((resolve, reject) => {
    const req = request(
      new URL(pathname, CELL_ROUTER),
      { headers: { host, connection: 'close' } },
      (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }))
      }
    )
    req.setTimeout(10_000, () => req.destroy(new Error('cell-router request timed out')))
    req.on('error', reject)
    req.end()
  })

let lastIngress = 'none'
const expectIngress = async (want, label) =>
  waitFor(
    async () => {
      const res = await ingress()
      lastIngress = `${res.status} ${res.body?.slice(0, 120)}`
      return res.status === 200 && res.body === want
    },
    `ingress ${label}`,
    120_000
  ).catch((e) => {
    throw new Error(`${e.message} (last: ${lastIngress})`)
  })

await expectIngress('aio:all-in-one-var', hostname)

// The prebuilt-image CI lane is a smoke test of compose packaging/wiring,
// not a second full platform matrix: container health, cell-init, console
// auth, one deploy and one ingress roundtrip are the release-install contract
// it exists to prove. The source-build lane continues below with the full
// cell-router/R2/cache/template/assets/secret/compatibility/queue/backup matrix.
if (process.env.E2E_ALL_IN_ONE_SMOKE === '1') {
  assertPlaneDidNotRestart('smoke deploy')
  console.log(
    'all-in-one smoke e2e: healthy compose stack + cell-init + console auth + deploy + ingress OK'
  )
  process.exit(0)
}

// ---- cell-router data path: the request must cross route-index poll →
// host resolution → reverse proxy → of-host ingress. Direct ingress above
// proves the cell; this proves the edge component is not a dead sidecar.
let lastRouter = 'none'
await waitFor(
  async () => {
    const res = await throughCellRouter()
    lastRouter = `${res.status} ${res.body?.slice(0, 120)}`
    return res.status === 200 && res.body === 'aio:all-in-one-var'
  },
  'cell-router routed worker hostname',
  60_000
).catch((e) => {
  throw new Error(`${e.message} (last: ${lastRouter})`)
})
// Unknown hosts miss the route-index and deliberately fall through to the
// fallback cell, whose typed 404 is the honest edge answer.
const workerDomain = hostname.split('.').slice(1).join('.')
const unknown = await throughCellRouter(`missing-${suffix}.${workerDomain}`)
assert.equal(unknown.status, 404, `unknown host through cell-router: ${unknown.body}`)
assert.equal(unknown.headers['x-of-error'], 'unknown_host')
assert.ok(unknown.body.includes('unknown_host'), unknown.body)

// ---- R2 data path: logical bucket → binding → facade → provider →
// bundled Silo → read-back through ingress.
const r2Bucket = `e2e-${suffix}`
r = await api('POST', `/api/v1/cells/${CELL}/r2/buckets`, {
  teamId: team,
  bucketName: r2Bucket,
})
assert.equal(r.status, 201, `r2 bucket create: ${JSON.stringify(r.body)}`)

const r2Bundle = buildRuntimeBundle({
  mainModule: 'main.js',
  modules: [
    {
      type: 'esModule',
      name: 'main.js',
      text:
        'export default { async fetch(req, env) {' +
        " if(new URL(req.url).pathname === '/admin-object') { const o = await env.BUCKET.get('from-admin'); return new Response(o ? await o.text() : 'missing') }" +
        " await env.BUCKET.put('k', 'r2-ok');" +
        " const o = await env.BUCKET.get('k');" +
        ' return new Response(`aio-r2:${o ? await o.text() : "missing"}`) } }\n',
    },
  ],
  compatibilityDate: '2024-09-25',
})
r = await api(
  'PUT',
  `/api/v1/cells/${CELL}/bundles/${r2Bundle.digest}`,
  Buffer.from(r2Bundle.bytes),
  true
)
assert.equal(r.status, 201, `r2 bundle upload: ${JSON.stringify(r.body)}`)

await deploy(
  `v3-${suffix}`,
  {},
  {
    bundle: r2Bundle,
    extraBindings: [
      {
        name: 'BUCKET',
        type: 'R2',
        resourceId: r2Bucket,
        permissionRead: true,
        permissionWrite: true,
      },
    ],
  }
)
await expectIngress('aio-r2:r2-ok', `${hostname} (r2)`)
const r2Op = async (kind, payload) => {
  const created = await api('POST', `/api/v1/cells/${CELL}/r2/buckets/${r2Bucket}/ops`, {
    kind,
    payload,
  })
  assert.equal(created.status, 202)
  const done = await api('GET', `/api/v1/cells/${CELL}/ops/${created.body.data.opId}?waitMs=30000`)
  assert.equal(done.body.data.op.status, 'DONE', done.body.data.op.error)
  return done.body.data.op.result
}
const fromWorker = await r2Op('R2_GET', { key: 'k' })
assert.equal(fromWorker.found, true)
assert.equal(Buffer.from(fromWorker.bodyBase64, 'base64').toString(), 'r2-ok')
await r2Op('R2_PUT', { key: 'from-admin', body: 'plane-r2-ok' })
const fromAdmin = await ingress(hostname, '/admin-object')
assert.equal(fromAdmin.status, 200)
assert.equal(fromAdmin.body, 'plane-r2-ok')

// ---- Workers Cache: enablement → MISS/HIT → purge → cross-version →
// disable/re-enable through the same ingress. The worker returns a
// per-invocation counter: a HIT is byte-identical while any real run
// increments it.
const cacheBundle = buildRuntimeBundle({
  mainModule: 'main.js',
  modules: [
    {
      type: 'esModule',
      name: 'main.js',
      text:
        'let n = 0; export default { fetch(req, env) {' +
        ' n += 1;' +
        ' return new Response(`cache:${n}:${env.E2E_VAR}`, { headers: { "cache-control": "max-age=60" } }) } }\n',
    },
  ],
  compatibilityDate: '2024-09-25',
})
r = await api(
  'PUT',
  `/api/v1/cells/${CELL}/bundles/${cacheBundle.digest}`,
  Buffer.from(cacheBundle.bytes),
  true
)
assert.equal(r.status, 201, `cache bundle upload: ${JSON.stringify(r.body)}`)

const cacheDeploy = (versionId, cache, envValue = 'cache-var') =>
  deploy(
    versionId,
    { E2E_STORE: envValue },
    { bundle: cacheBundle, cache, envNames: { E2E_STORE: 'E2E_VAR' } }
  )

const ingressOnce = async () => {
  const res = await ingress()
  return res
}

const waitCache = (pred, label) =>
  waitFor(
    async () => {
      const res = await ingressOnce()
      return res.status === 200 && pred(res) ? res : false
    },
    `cache ${label}`,
    120_000
  )

const expectMiss = (label) =>
  waitCache((res) => res.headers['cf-cache-status'] === 'MISS', `${label} MISS`)
const expectHit = (body, label) =>
  waitCache((res) => res.headers['cf-cache-status'] === 'HIT' && res.body === body, `${label} HIT`)

// v1: cache on, version-scoped.
await cacheDeploy(`cache-v1-${suffix}`, { enabled: true, crossVersionCache: false })
const cold1 = await expectMiss('v1')
const warm1 = await expectHit(cold1.body, 'v1')
assert.equal(warm1.body, cold1.body, 'HIT must serve the stored body')

// A4: when the CI opts into [cacheUpper], the MISS above also wrote the
// entry to Redis. Assert it directly — this proves the write-through path
// without restarting the host (which would disrupt the shared-netns
// cell-controller). The cross-pod read is covered by the Store/Redis
// tests; redis-cli reads REDISCLI_AUTH from the container env.
if (process.env.OF_CACHE_UPPER_URL) {
  const upperKeys = execFileSync(
    'docker',
    [
      'compose',
      ...composeArgs,
      'exec',
      '-T',
      'redis',
      'redis-cli',
      '--scan',
      '--pattern',
      'of:wc:*',
    ],
    { encoding: 'utf8' }
  ).trim()
  assert.ok(upperKeys.length > 0, 'upper tier must hold the stored entry after a MISS')
}

// Purge the worker; the next request runs again (new counter) and stores.
r = await api('POST', `/api/v1/cells/${CELL}/teams/${team}/cache/purge`, {
  workerName: worker,
})
assert.equal(r.status, 202, `cache purge: ${JSON.stringify(r.body)}`)
await waitFor(
  async () => {
    const list = await api('GET', `/api/v1/cells/${CELL}/cell-ops?status=PENDING`)
    const ops = (list.body?.data?.ops ?? []).filter((o) => o.kind === 'CACHE_PURGE')
    return ops.length === 0
  },
  'cache purge acked',
  120_000
)
const cold2 = await expectMiss('post-purge')
assert.notEqual(cold2.body, cold1.body, 'purge must re-run the worker')
await expectHit(cold2.body, 'post-purge')

// v2 cross=false: a new version starts cold. The versionId label alone is
// not content — the plane dedupes identical deploys into the same cell
// version — so change the env value to force a genuinely new version.
// v3 cross=true: the * key is new (MISS). v4 cross=true: shares v3's *
// entry (immediate HIT).
await cacheDeploy(`cache-v2-${suffix}`, { enabled: true, crossVersionCache: false }, 'cache-var-v2')
const coldV2 = await expectMiss('v2')
await expectHit(coldV2.body, 'v2')

await cacheDeploy(`cache-v3-${suffix}`, { enabled: true, crossVersionCache: true })
const coldV3 = await expectMiss('v3-cross')
await expectHit(coldV3.body, 'v3-cross')

await cacheDeploy(`cache-v4-${suffix}`, { enabled: true, crossVersionCache: true })
await expectHit(coldV3.body, 'v4-cross-shared')

// v5 cache off: no Cf-Cache-Status and the worker runs every time.
await cacheDeploy(`cache-v5-${suffix}`, { enabled: false })
const off1 = await waitCache((res) => res.body.startsWith('cache:'), 'off')
assert.equal(off1.headers['cf-cache-status'], undefined, 'cache off must not label responses')
const off2 = await ingressOnce()
assert.notEqual(off2.body, off1.body, 'cache off must run the worker every time')

// v6 cache on again (cross=true) reuses the surviving * entry.
await cacheDeploy(`cache-v6-${suffix}`, { enabled: true, crossVersionCache: true })
await expectHit(coldV3.body, 're-enable-shared')

await verifyTemplateRouting({ api, waitFor, ingress, cell: CELL, team, name: 'tpl-' + suffix })
await verifyJsonBindings({ api, waitFor, ingress, cell: CELL, team, name: 'json-' + suffix })
await verifyStaticAssets({ api, waitFor, ingress, cell: CELL, team, name: 'assets-' + suffix })
await verifySharedSecret({ api, waitFor, ingress, cell: CELL, team, name: 'ss-' + suffix })
await verifyWorkerCompatibility({
  api,
  waitFor,
  ingress,
  cell: CELL,
  team,
  name: 'compat-' + suffix,
})
await verifyQueueRoundtrip({
  api,
  waitFor,
  ingress,
  cell: CELL,
  team,
  name: 'q-' + suffix,
  // Prove the DROP against of-sql's own local queue store, not the op result:
  // queues live under /data/queues/<shard>/<id> in the of-sql container.
  queueStorageExists: (queueId) => {
    const found = execFileSync(
      'docker',
      [
        'compose',
        ...composeArgs,
        'exec',
        '-T',
        'of-sql',
        'find',
        '/data/queues',
        '-type',
        'd',
        '-name',
        queueId,
        '-print',
      ],
      { encoding: 'utf8' }
    )
    return found.trim().length > 0
  },
})
await verifyBrowserRun({ api, waitFor, ingress, cell: CELL, team, name: 'br-' + suffix })
await verifyHyperdrive({
  api,
  waitFor,
  ingress,
  composeArgs,
  cell: CELL,
  team,
  name: 'hd-' + suffix,
})
await verifyDurableObjects({ api, waitFor, ingress, cell: CELL, team, name: 'do-' + suffix })
await verifyWorkflows({
  api,
  waitFor,
  ingress,
  composeArgs,
  cell: CELL,
  team,
  name: 'wf-' + suffix,
})
await verifyCronWebSocket({
  api,
  waitFor,
  ingress,
  throughCellRouter,
  cellRouter: CELL_ROUTER,
  cell: CELL,
  team,
  name: worker,
})
await verifyWorkerLogs({ api, waitFor, ingress, cell: CELL, team, name: 'log-' + suffix })
await verifyD1Insights({ api, waitFor, ingress, cell: CELL, team, name: 'in-' + suffix })
await verifyD1Metrics({ api, waitFor, ingress, cell: CELL, team, name: 'dm-' + suffix })
await verifyD1TimeTravelMigrations({
  api,
  waitFor,
  ingress,
  cell: CELL,
  team,
  name: 'dtt-' + suffix,
})
await verifyMultiCellRouting({ api, waitFor, throughCellRouter, team, name: 'ms-' + suffix })
await verifyInvocationMetrics({
  api,
  waitFor,
  ingressBase: INGRESS,
  cell: CELL,
  team,
  name: 'im-' + suffix,
})
await verifyEnrollNode({
  api,
  plane: PLANE,
  adminToken: ADMIN,
  localCell: CELL,
  name: 'enr-' + suffix,
})
await verifyR2({
  api,
  waitFor,
  ingressBase: INGRESS,
  composeArgs,
  cell: CELL,
  team,
  name: 'r2-' + suffix,
})
await verifyR2Public({ api, waitFor, ingress, cell: CELL, team, name: 'pub-' + suffix })
await verifyBackupDrill({ api, waitFor, composeArgs, plane: PLANE, adminToken: ADMIN })
await verifyCronRun({ api, waitFor, ingress, cell: CELL, team, name: 'cr-' + suffix })
// Vectorize restarts of-provider for its persistence proof; keep it last so
// that backend restart cannot perturb any other verifier's in-flight state.
await verifyKvPurge({
  api,
  waitFor,
  composeArgs,
  cell: CELL,
  team,
  name: `kv-purge-${suffix}`,
})

await verifyVectorize({
  api,
  waitFor,
  ingress,
  composeArgs,
  cell: CELL,
  team,
  name: 'vx-' + suffix,
})

console.log(
  'all-in-one e2e: plane + console auth + cell pull + ingress + cell-router + r2 + cache (MISS/HIT/purge/cross-version/off) + queue roundtrip + queue DROP store check + browser-run quick actions + hyperdrive sslmode matrix + durable objects storage/alarm durability + workflows restart durability/lifecycle + cron firing + websocket roundtrip + d1 query insights + d1 query metrics exactness + d1 migrations ledger + d1 time travel + multi-cell routing + invocation metrics exactness + enroll-node chain + backup drill + cron manual run exactness + vectorize exact-KNN/mutations/typed errors/provider-restart persistence/purge OK'
)
