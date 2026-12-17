#!/usr/bin/env node
/** Runs the declarative locally executable public-metric scenarios in
 * contract/metric-scenarios.v1.json against a real plane/workerd
 * stack. Every counted field is backed by a live endpoint assertion.
 */
import fs from 'node:fs'
import { checkMetricObligations } from './lib/metric-obligations.mjs'
import { metricEndpoints } from './lib/metric-endpoints.mjs'
import { runLiveRecipe, validateLiveRecipe } from './lib/live-recipes.mjs'
import { ingressRequest } from './lib/ingress-request.mjs'
import { metricField, assertMetricDelta, metricCounter } from './lib/metric-delta.mjs'
import { teamFixtures } from './lib/team-fixture.mjs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { probePublicationConverged } from './lib/publication-convergence.mjs'
import { metricHarnessDigest } from './lib/metric-evidence.mjs'

const execFileAsync = promisify(execFile)

const root = process.cwd()
const PLANE = process.env.PLANE_URL ?? 'http://127.0.0.1:8787'
const INGRESS = process.env.OPENFLARE_INGRESS_URL ?? 'http://127.0.0.1:8080'
const CELL = process.env.OF_CELL_ID ?? 'local'
const TOKEN = process.env.PLANE_ADMIN_TOKEN
if (!TOKEN) throw new Error('PLANE_ADMIN_TOKEN is required')
const fixtures = teamFixtures({ plane: PLANE, token: TOKEN, cell: CELL })
let cleanup = []
const suffix = process.env.OPENFLARE_MATRIX_SUFFIX ?? Math.random().toString(36).slice(2, 8)
const defs = JSON.parse(
  fs.readFileSync(path.join(root, 'contract/metric-scenarios.v1.json'), 'utf8')
)

if (!Array.isArray(defs.scenarios) || defs.scenarios.length === 0)
  throw new Error('metric scenarios cannot be empty')
const fixturesSupported = new Set([
  'd1-worker',
  'queue-worker',
  'plain-worker',
  'edge-worker',
  'error-worker',
  'live-recipe',
  'control-plane-unit',
])
for (const scenario of defs.scenarios) {
  if (scenario.fixture === 'live-recipe') validateLiveRecipe(scenario)
  if (!fixturesSupported.has(scenario.fixture))
    throw new Error(`unsupported metric fixture ${scenario.fixture}`)
  // control-plane-unit scenarios read a plane-only endpoint directly (no worker
  // fixture), so they declare assertions but no ingress actions.
  const needsActions = scenario.fixture !== 'control-plane-unit'
  if ((needsActions && !scenario.actions?.length) || !scenario.assertions?.length)
    throw new Error(`metric scenario ${scenario.id} requires actions and assertions`)
}

const obligationErrors = checkMetricObligations(
  JSON.parse(fs.readFileSync(path.join(root, 'contract/metrics.v1.json'), 'utf8')),
  defs.scenarios,
  metricEndpoints
)
if (obligationErrors.length) throw new Error(obligationErrors.join('\n'))

const provenance = {
  runtimeSourcePatchSha256: process.env.OPENFLARE_RUNTIME_PATCH_SHA256 ?? null,
  sutRevision:
    process.env.OPENFLARE_SUT_REV ??
    fs.readFileSync(path.join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim(),
  harnessDigest: metricHarnessDigest(root),
  imageProvenance: process.env.OPENFLARE_IMAGE_PROVENANCE ?? null,
}

async function api(method, apiPath, body) {
  const response = await fetch(`${PLANE}${apiPath}`, {
    signal: AbortSignal.timeout(10_000),
    method,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = { raw: text }
  }
  if (!response.ok)
    throw new Error(`${method} ${apiPath}: ${response.status} ${JSON.stringify(parsed)}`)
  if (method === 'POST' && apiPath === '/api/v1/teams') {
    if (response.status !== 201) throw new Error('fixture team must be newly created')
    fixtures.created(body.teamId)
  }
  return parsed?.data
}
const get = (apiPath) => api('GET', apiPath)
async function waitFor(fn, label, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 750))
  }
  throw new Error(`${label} timed out${last ? `: ${last.message ?? last}` : ''}`)
}
function usageWorker(rows, workerId) {
  return (rows ?? []).find((row) => row.workerId === workerId)
}
async function deployWorker({ team, worker, source, bindings = [], queueConsumers = [] }) {
  const base = `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}`
  await api('POST', `/api/v1/cells/${CELL}/workers`, { teamId: team, name: worker })
  const deployed = await api('POST', `${base}/deploy-source`, {
    compatibilityDate: '2025-01-01',
    modules: [{ name: 'worker.js', type: 'esModule', text: source }],
    bindings,
    queueConsumers,
  })
  const metricData = async (method, url) => api(method, url)
  await waitFor(
    () =>
      probePublicationConverged({
        data: metricData,
        root: `/api/v1/cells/${CELL}`,
        revision: deployed.revision,
      }),
    `publication ${deployed.revision} converged`,
    180_000
  )
  const detail = await get(base)
  const host = detail.hostnames.find((item) => item.kind === 'MANAGED')?.hostname
  if (!host) throw new Error(`managed hostname missing for ${worker}`)
  return { host, workerId: `${team}:${worker}` }
}
async function ingress(host, requestPath, action = {}) {
  // Use curl rather than undici here: ingress probing often starts while the
  // lazy host is still installing a generation, and a pre-readiness request can
  // remain parked server-side. A bounded curl guarantees that every retry is a
  // fresh probe instead of one indefinitely parked request starving the loop.
  const url = `${INGRESS}${requestPath}`
  const { stdout } = await execFileAsync('curl', [
    ...(action.body !== undefined ? ['-X', 'POST', '--data-binary', action.body] : []),
    '-sS',
    '-m',
    '5',
    '-H',
    `Host: ${host}`,
    '-w',
    '\n%{http_code}',
    url,
  ])
  const status = Number(stdout.trimEnd().split('\n').pop())
  const text = stdout.trimEnd().split('\n').slice(0, -1).join('\n')
  if (status !== (action.expectStatus ?? 200))
    throw new Error(`${host}${requestPath}: ${status} ${text}`)
  return text
}
async function ingressReadyAction(host, action) {
  return waitFor(() => ingress(host, action.path, action), 'priming worker ready', 120_000)
}
async function ingressReady(host, requestPath) {
  return waitFor(
    async () => {
      try {
        return await ingress(host, requestPath)
      } catch {
        return false
      }
    },
    `ingress route ${host}`,
    240_000
  )
}

function d1Source() {
  return `export default { async fetch(req, env) {
    const p = new URL(req.url).pathname
    if (p === '/d1-init') await env.DB.prepare('CREATE TABLE IF NOT EXISTS metric_t (id INTEGER PRIMARY KEY, v TEXT)').run()
    if (p === '/d1-write') await env.DB.prepare('INSERT INTO metric_t (v) VALUES (?)').bind('x').run()
    if (p === '/d1-read') await env.DB.prepare('SELECT * FROM metric_t').all()
    if (p === '/d1-error') { try { await env.DB.prepare('SELEC broken').all() } catch {} }
    return Response.json({ ok: true })
  } }`
}
function queueSource() {
  return `export default { async fetch(req, env) {
    const body = await req.json().catch(() => ({}))
    await env.Q.send(body, { delaySeconds: 300 })
    return Response.json({ ok: true })
  }, async queue(batch) { for (const message of batch.messages) message.ack() } }`
}
function plainSource() {
  return `export default { async fetch() { return new Response('metric-probe') } }`
}

async function setupD1() {
  const team = `mxd1-${suffix}`,
    worker = team,
    dbName = `mxd1-${suffix}`
  await api('POST', `/api/v1/teams`, { teamId: team, name: `metrics ${team}` })
  const created = await api('POST', `/api/v1/cells/${CELL}/d1/databases`, {
    teamId: team,
    name: dbName,
  })
  const databaseId = created.database.database_id
  // Query Insights are an explicit signed-desired capability. Enable them
  // before deployment so the first worker generation is authorized to emit
  // shape/query statistics; traffic before that point is intentionally not
  // retroactively counted.
  await api('PUT', `/api/v1/cells/${CELL}/d1/databases/${databaseId}/insights/settings`, {
    enabled: true,
  })
  const deployed = await deployWorker({
    team,
    worker,
    source: d1Source(),
    bindings: [
      {
        name: 'DB',
        type: 'D1',
        resourceId: databaseId,
        permissionRead: true,
        permissionWrite: true,
      },
    ],
  })
  return { ...deployed, team, worker, databaseId }
}
async function setupQueue() {
  const team = `mxq-${suffix}`,
    worker = team,
    queueName = `mxq-${suffix}`
  await api('POST', `/api/v1/teams`, { teamId: team, name: `metrics ${team}` })
  const created = await api('POST', `/api/v1/cells/${CELL}/queues`, {
    teamId: team,
    name: queueName,
    deliveryDelaySeconds: 4,
  })
  const queue = created.queue
  const deployed = await deployWorker({
    team,
    worker,
    source: queueSource(),
    bindings: [
      {
        name: 'Q',
        type: 'QUEUE',
        resourceId: queue.queue_id,
        permissionRead: true,
        permissionWrite: true,
      },
    ],
    queueConsumers: [
      { queueId: queue.queue_id, queueName: queue.name, maxBatchSize: 1, maxBatchTimeoutMs: 1000 },
    ],
  })
  return { ...deployed, team, worker, queueId: queue.queue_id, queueDelay: 4 }
}
async function setupPlain(errorWorker = false, edge = false) {
  const team = `${errorWorker ? 'mxe' : edge ? 'mxedge' : 'mxw'}-${suffix}`,
    worker = team
  await api('POST', `/api/v1/teams`, { teamId: team, name: `metrics ${team}` })
  const deployed = await deployWorker({
    team,
    worker,
    source: errorWorker
      ? `export default { async fetch(req) {await req.text(); const until=performance.now()+25;while(performance.now()<until){} const p=new URL(req.url).pathname;if(p==='/throw')throw new Error('matrix-intentional-error');return new Response(p==='/500'?'declared-error':'metric-probe',{status:p==='/500'?500:200})} }`
      : plainSource(),
  })
  return { ...deployed, team, worker }
}

function endpoints(ctx) {
  const q = `windowMs=86400000`
  return {
    edgeAnalytics: `/api/v1/teams/${ctx.team}/edge-security?window=24h`,
    d1Stats: `/api/v1/cells/${CELL}/d1/databases/${ctx.databaseId}/stats`,
    queueStats: `/api/v1/cells/${CELL}/queues/${ctx.queueId}/stats`,
    teamUsage: `/api/v1/teams/${ctx.team}/usage`,
    cellUsage: `/api/v1/cells/${CELL}/usage?teamId=${ctx.team}&${q}`,
    usageSeries: `/api/v1/cells/${CELL}/teams/${ctx.team}/workers/${ctx.worker}/usage/series?${q}`,
    workerMetrics: `/api/v1/cells/${CELL}/teams/${ctx.team}/workers/${ctx.worker}/metrics?${q}`,
    cellMetrics: `/api/v1/cells/${CELL}/metrics?${q}`,
    observabilityLogStats: `/api/v1/observability/logs/stats?groupBy=level&interval=60000`,
  }
}
function assertValue(assertion, value, ctx, observations) {
  const fail = (detail) => {
    throw new Error(`${assertion.path}: ${detail}; got ${JSON.stringify(value)}`)
  }
  switch (assertion.op) {
    case 'equals':
      if (value !== assertion.value) fail('expected declared value')
      break
    case 'contextWorkerId':
      if (value !== ctx.workerId) fail('worker id mismatch')
      break
    case 'contextCellId':
      if (value !== CELL) fail('cell id mismatch')
      break
    case 'contextTeamId':
      if (value !== ctx.team) fail('team id mismatch')
      break
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail('expected object')
      break
    case 'decimalOne':
      if (value !== '1' && value !== 1) fail('expected decimal one')
      break
    case 'decimalZero':
      if (value !== '0' && value !== 0) fail('expected decimal zero')
      break
    case 'decimalNonnegative':
      metricCounter(value, true)
      break
    case 'iso':
      if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
        fail('expected ISO date')
      break
    case 'contextDatabaseId':
      if (value !== ctx.databaseId) fail('database id mismatch')
      break
    case 'contextQueueId':
      if (value !== ctx.queueId) fail('queue id mismatch')
      break
    case 'contextQueueDelay':
      if (value !== ctx.queueDelay) fail('delivery delay mismatch')
      break
    case 'zero':
      if (value !== 0) fail('expected zero')
      break
    case 'one':
      if (value !== 1) fail('expected one')
      break
    case 'nonempty':
      if (
        !(typeof value === 'string' ? value.length > 0 : Array.isArray(value) && value.length > 0)
      )
        fail('expected non-empty string or array')
      break
    case 'null':
      if (value !== null) fail('expected null')
      break
    case 'positive':
      if (!(typeof value === 'number' && Number.isFinite(value) && value > 0))
        fail('expected positive number')
      break
    case 'atLeastOne':
      if (!(typeof value === 'number' && value >= 1)) fail('expected at least one')
      break
    case 'nonnegative':
      if (!(typeof value === 'number' && Number.isFinite(value) && value >= 0))
        fail('expected nonnegative number')
      break
    case 'number':
      if (typeof value !== 'number') fail('expected number')
      break
    case 'numberOrNull':
      if (!(typeof value === 'number' || value === null)) fail('expected number or null')
      break
    case 'positiveOrNull':
      if (!(value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0)))
        fail('expected positive number or null')
      break
    case 'isoOrNull':
      if (!(value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)))))
        fail('expected ISO date or null')
      break
    case 'nonEmptyString':
      if (!(typeof value === 'string' && value.length > 0)) fail('expected non-empty string')
      break
    case 'nonEmptyArray':
      if (!(Array.isArray(value) && value.length > 0)) fail('expected non-empty array')
      break
    case 'containsMetricTable':
      if (!(Array.isArray(value) && value.includes('metric_t'))) fail('metric_t missing')
      break
    case 'freshIso': {
      const ms = Date.parse(value)
      if (!Number.isFinite(ms) || Math.abs(Date.now() - ms) > 120_000) fail('not a fresh timestamp')
      break
    }
    case 'd1QueriesObserved':
      if (
        !value ||
        value.reads !== 3 ||
        value.writes !== 7 ||
        value.rowsRead !== 18 ||
        value.rowsWritten !== 6 ||
        value.errors?.syntax !== 2 ||
        value.latencyCount !== 10
      )
        fail(
          'expected exact reads/writes/rows/syntax errors and successful-statement latency count from the declared D1 actions'
        )
      break
    case 'usageDeltaObserved':
      if (!observations.teamDelta) fail('team usage delta not observed')
      break
    case 'workerDeltaObserved':
      if (!observations.workerDelta) fail('team worker usage delta not observed')
      break
    case 'cellUsageDeltaObserved':
      if (!observations.cellDelta) fail('cell usage delta not observed')
      break
    case 'seriesDeltaObserved':
      if (!observations.seriesDelta) fail('usage series delta not observed')
      break
    case 'equalsRuntime':
      if (value !== 'runtime') fail('expected runtime source')
      break
    case 'window':
      if (value !== 86400000) fail('expected 24h window')
      break
    default:
      throw new Error(`unsupported metric assertion op ${assertion.op}`)
  }
}
const cleanupDeferredToProjectTeardown = []
async function runScenario(scenario) {
  if (scenario.fixture === 'live-recipe') {
    const team = `mxr${defs.scenarios.indexOf(scenario)}-${suffix}`,
      name = team
    const response = await fetch(`${PLANE}/api/v1/teams`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ teamId: team, name: team }),
      signal: AbortSignal.timeout(10000),
    })
    if (response.status !== 201) throw new Error('recipe team must be newly created')
    cleanupDeferredToProjectTeardown.push(team)
    const transport = async (method, path, body) => {
      const r = await fetch(`${PLANE}${path}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      })
      return { status: r.status, body: await r.json() }
    }
    const evidence = await runLiveRecipe({
      scenario,
      api: transport,
      waitFor,
      ingress: (host, path, options) => ingressRequest(INGRESS, host, path, options),
      cell: CELL,
      team,
      name,
      ingressUrl: INGRESS,
    })
    return {
      id: scenario.id,
      fixture: scenario.fixture,
      context: { team, worker: name, workerId: `${team}:${name}` },
      checks: evidence.metricChecks,
      recipeChecks: evidence.checks,
      status: 'passed',
    }
  }
  console.error(`[metrics] starting ${scenario.id}`)
  const ctx =
    scenario.fixture === 'control-plane-unit'
      ? {}
      : scenario.fixture === 'd1-worker'
        ? await setupD1()
        : scenario.fixture === 'queue-worker'
          ? await setupQueue()
          : await setupPlain(
              scenario.fixture === 'error-worker',
              scenario.fixture === 'edge-worker'
            )
  if (scenario.fixture === 'edge-worker') {
    const rule = {
      resource: '',
      host: '',
      port: '',
      simulate: false,
      enabled: true,
      rate: 1,
      period: 60,
      burst: 1,
      groups: [[{ field: 'path', op: 'is', name: '', value: '/probe' }]],
    }
    await api('PUT', `/api/v1/teams/${ctx.team}/edge-security`, {
      revision: 0,
      lists: [],
      rules: [
        { ...rule, name: 'Observe', id: 'observe', action: 'log' },
        { ...rule, name: 'Simulate', id: 'simulate', action: 'block', simulate: true },
        { ...rule, name: 'Exception', id: 'exception', action: 'skip', skipRules: ['deny'] },
        { ...rule, name: 'Deny', id: 'deny', action: 'block' },
      ],
    })
  }
  const eps = endpoints(ctx)
  const observations = {}
  if (scenario.fixture === 'error-worker') {
    // Prime every status/counter family before measuring deltas. The first
    // runtime scrape establishes a counter baseline and can legitimately
    // contribute zero, unlike the independent per-request meter ledger.
    if (!scenario.priming?.length) throw new Error('error-worker requires declared priming actions')
    for (const action of scenario.priming) await ingressReadyAction(ctx.host, action)
    const primedAt = Date.now()
    observations.priming = {
      count: scenario.priming.length,
      completedAt: new Date(primedAt).toISOString(),
    }
    await waitFor(
      async () => {
        const stats = await get(eps.workerMetrics)
        return (
          stats.source === 'runtime' &&
          Date.parse(stats.lastEventAt) >= primedAt + 1000 &&
          stats.workers?.some((worker) => worker.workerId === ctx.workerId)
        )
      },
      'post-priming runtime counter baseline',
      180_000
    )
    await waitFor(
      async () =>
        Number(usageWorker((await get(eps.cellUsage)).workers, ctx.workerId)?.requests ?? 0) >=
        scenario.priming.length,
      'priming metering baseline',
      180_000
    )
    observations.before = Object.fromEntries(
      await Promise.all(
        Object.entries(eps)
          .filter(([key]) =>
            ['workerMetrics', 'cellMetrics', 'cellUsage', 'teamUsage'].includes(key)
          )
          .map(async ([key, url]) => [key, await get(url)])
      )
    )
    observations.responseBytes = 0
  }
  if (scenario.fixture === 'plain-worker') {
    const beforeTeam = await get(eps.teamUsage)
    const beforeCell = await get(eps.cellUsage)
    const beforeSeries = await get(eps.usageSeries)
    const beforeWorkerRequests = Number(
      usageWorker(beforeTeam.workers, ctx.workerId)?.requests ?? 0
    )
    const beforeCellRequests = Number(usageWorker(beforeCell.workers, ctx.workerId)?.requests ?? 0)
    const beforeSeriesRequests = (beforeSeries.points ?? []).reduce(
      (sum, point) => sum + Number(point.requests ?? 0),
      0
    )
    const beforeTotal = Number(beforeTeam.requests?.used ?? 0)
    observations.baseline = {
      beforeTotal,
      beforeWorkerRequests,
      beforeCellRequests,
      beforeSeriesRequests,
    }
  }
  console.error(`[metrics] ${scenario.id}: fixture ready ${ctx.host}`)
  for (const action of scenario.actions) {
    if (action.type !== 'ingress') throw new Error(`unsupported action ${action.type}`)
    const repeat = action.repeat ?? 1
    for (let i = 0; i < repeat; i++) {
      if (scenario.fixture === 'error-worker') {
        const body = await ingress(ctx.host, action.path, action)
        observations.responseBytes += Buffer.byteLength(body)
      } else await (i === 0 ? ingressReady(ctx.host, action.path) : ingress(ctx.host, action.path))
    }
  }
  if (scenario.fixture === 'plain-worker') {
    await waitFor(async () => {
      const afterTeam = await get(eps.teamUsage)
      const afterCell = await get(eps.cellUsage)
      const afterSeries = await get(eps.usageSeries)
      const base = observations.baseline
      const workerRequests = Number(usageWorker(afterTeam.workers, ctx.workerId)?.requests ?? 0)
      const cellRequests = Number(usageWorker(afterCell.workers, ctx.workerId)?.requests ?? 0)
      const seriesRequests = (afterSeries.points ?? []).reduce(
        (sum, point) => sum + Number(point.requests ?? 0),
        0
      )
      const teamDelta = Number(afterTeam.requests?.used ?? 0) - base.beforeTotal === 5
      const workerDelta = workerRequests - base.beforeWorkerRequests === 5
      const cellDelta = cellRequests - base.beforeCellRequests === 5
      const seriesDelta = seriesRequests - base.beforeSeriesRequests === 5
      Object.assign(observations, { teamDelta, workerDelta, cellDelta, seriesDelta })
      return teamDelta && workerDelta && cellDelta && seriesDelta
    }, 'exact five-request usage deltas')
  }
  if (scenario.fixture === 'd1-worker') {
    await waitFor(
      async () => {
        const stats = await get(eps.d1Stats)
        return stats.queries24h?.latencyCount >= 6 && stats.queries24h?.errors?.syntax >= 1
      },
      'D1 query metrics sample',
      180_000
    )
  }
  if (scenario.fixture === 'queue-worker') {
    await waitFor(
      async () => {
        const stats = await get(eps.queueStats)
        return stats.delayed >= 1 && stats.backlogBytes > 0
      },
      'delayed queue metrics sample',
      90_000
    )
  }
  if (scenario.fixture === 'error-worker') {
    await waitFor(
      async () => {
        const current = await get(eps.workerMetrics)
        return current.requests - observations.before.workerMetrics.requests === 10
      },
      'ten success/error events sampled',
      180_000
    )
    await waitFor(
      async () => {
        const current = await get(eps.cellUsage)
        return (
          Number(usageWorker(current.workers, ctx.workerId)?.requests ?? 0) -
            Number(
              usageWorker(observations.before.cellUsage.workers, ctx.workerId)?.requests ?? 0
            ) ===
          10
        )
      },
      'ten events in metering ledger',
      180_000
    )
  }
  if (scenario.fixture === 'edge-worker') {
    await waitFor(
      async () => {
        const { analytics } = await get(eps.edgeAnalytics)
        if (
          analytics.some(
            (row) => row.kind === 'host' && row.logged > 0 && row.simulated > 0 && row.skipped > 0
          )
        )
          return true
        await ingress(ctx.host, '/probe')
        return false
      },
      'edge security analytics from authenticated collector',
      180_000
    )
  }
  const checks = []
  for (const assertion of scenario.assertions) {
    const body = await get(eps[assertion.endpoint])
    const value =
      assertion.endpoint === 'edgeAnalytics'
        ? body.analytics.find((row) => row.kind === 'host')?.[
            assertion.path.slice('analytics[].'.length)
          ]
        : metricField(body, assertion.path, ctx.workerId)
    try {
      if (assertion.op === 'counterDelta') {
        const before = metricField(
          observations.before[assertion.endpoint],
          assertion.path,
          ctx.workerId
        )
        assertMetricDelta(
          metricCounter(value, ['cellUsage', 'teamUsage'].includes(assertion.endpoint)),
          metricCounter(
            before === undefined &&
              assertion.path.startsWith('workers[].') &&
              Array.isArray(observations.before[assertion.endpoint]?.workers) &&
              !observations.before[assertion.endpoint].workers.some(
                (row) => row.workerId === ctx.workerId
              )
              ? 0
              : before,
            ['cellUsage', 'teamUsage'].includes(assertion.endpoint)
          ),
          typeof assertion.delta === 'string' ? observations[assertion.delta] : assertion.delta,
          `${assertion.endpoint}.${assertion.path}`
        )
      } else assertValue(assertion, value, ctx, observations)
      checks.push({
        endpoint: assertion.endpoint,
        path: assertion.path,
        proof: assertion.proof,
        status: 'passed',
      })
    } catch (error) {
      checks.push({
        endpoint: assertion.endpoint,
        path: assertion.path,
        proof: assertion.proof,
        status: 'failed',
        error: error.message,
      })
    }
  }
  return {
    id: scenario.id,
    fixture: scenario.fixture,
    context: {
      team: ctx.team,
      worker: ctx.worker,
      workerId: ctx.workerId,
      databaseId: ctx.databaseId,
      queueId: ctx.queueId,
    },
    observations,
    checks,
    status: checks.every((check) => check.status === 'passed') ? 'passed' : 'failed',
  }
}
const results = []
function buildReport(final = false) {
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    final,
    target: 'openflare-plane-real-workerd',
    provenance: {
      ...provenance,
      harnessChangedDuringRun: metricHarnessDigest(root) !== provenance.harnessDigest,
    },
    cell: CELL,
    suffix,
    results,
    cleanup,
    cleanupDeferredToProjectTeardown,
    totals: {
      scenarios: results.length,
      passed: results.filter((result) => result.status === 'passed').length,
      failed: results.filter((result) => result.status === 'failed').length,
      blocked: results.filter((result) => result.status === 'blocked').length,
      fieldAssertionsPassed: results
        .flatMap((result) => result.checks ?? [])
        .filter((check) => check.status === 'passed').length,
      fieldAssertionsFailed: results
        .flatMap((result) => result.checks ?? [])
        .filter((check) => check.status !== 'passed').length,
    },
  }
}
function writeReport(final = false) {
  fs.mkdirSync(path.join(root, 'contract/reports'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'contract/reports/metrics-report.json'),
    `${JSON.stringify(buildReport(final), null, 2)}\n`
  )
}
for (const scenario of defs.scenarios) {
  /** @type {{ id: string, status: string, error?: string, checks?: unknown[] }} */
  let result
  try {
    result = await runScenario(scenario)
  } catch (error) {
    result = {
      id: scenario.id,
      status: error.code === 'MATRIX_PREREQUISITE_UNAVAILABLE' ? 'blocked' : 'failed',
      error: error.message,
      checks: [],
    }
  }
  results.push(result)
  console.error(
    `[metrics] ${result.id}: ${result.status}${result.error ? ` (${result.error})` : ''}`
  )
  writeReport(false)
}
cleanup = await fixtures.cleanup()
const report = buildReport(true)
writeReport(true)
console.log(JSON.stringify(report.totals))
for (const result of results)
  console.log(
    `${result.status === 'passed' ? 'PASS' : result.status === 'blocked' ? 'BLOCKED' : 'FAIL'} ${result.id}${result.error ? ` (${result.error})` : ''}`
  )
process.exitCode =
  report.provenance.harnessChangedDuringRun === false &&
  report.totals.failed === 0 &&
  report.totals.blocked === 0 &&
  cleanup.every((result) => result.status === 'passed')
    ? 0
    : 1
