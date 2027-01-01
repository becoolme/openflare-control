#!/usr/bin/env node
/**
 * Real-stack contract-matrix scenarios: real plane API + real cell/workerd +
 * real R2 object store + real ingress/metering. The script never fabricates
 * missing infrastructure: without PLANE_URL/PLANE_ADMIN_TOKEN/INGRESS_URL it
 * writes explicit skipped results and exits nonzero when --require is passed.
 */
import assert from 'node:assert/strict'
import { teamFixtures } from './lib/team-fixture.mjs'
import http from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { evaluateFreshStats } from '../contract/lib/freshness.mjs'
import { probePublicationConverged } from './lib/publication-convergence.mjs'

const PLANE = process.env.PLANE_URL ?? process.env.E2E_PLANE_URL
const ADMIN = process.env.PLANE_ADMIN_TOKEN
const INGRESS = process.env.INGRESS_URL ?? process.env.E2E_INGRESS_URL
const CELL = process.env.OF_CELL_ID ?? 'local'
const requireReal = process.argv.includes('--require')
const suffix = Math.random().toString(36).slice(2, 8)
const root = process.cwd()
const reportFile =
  process.env.CONTRACT_MATRIX_REPORT ?? path.join(root, 'contract/reports/integrated-report.json')
const usageDefinition = JSON.parse(
  readFileSync(path.join(root, 'contract/definitions/integrated-metrics.v1.json'), 'utf8')
).scenarios.find((s) => s.id === 'worker.requests.team-usage-real-ingress')
assert.ok(Number.isInteger(usageDefinition?.requestCount) && usageDefinition.requestCount > 0)
assert.ok(
  Number.isInteger(usageDefinition.cpuWorkMsPerRequest) &&
    usageDefinition.cpuWorkMsPerRequest > 0 &&
    usageDefinition.cpuWorkMsPerRequest <= 1000
)
assert.equal(usageDefinition.requireCpuSampleBaseline, true)
assert.ok(Number.isInteger(usageDefinition.maxWaitMs) && usageDefinition.maxWaitMs > 0)
assert.ok(
  Number.isInteger(usageDefinition.cpuSampleMaxWaitMs) && usageDefinition.cpuSampleMaxWaitMs > 0
)
const startedAt = new Date().toISOString()
const results = []
const fixtures = teamFixtures({ plane: PLANE, token: ADMIN, cell: CELL })
let cleanup = []
function digestFiles(files) {
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file)
    hash.update('\0')
    hash.update(readFileSync(file))
    hash.update('\0')
  }
  return hash.digest('hex')
}
const provenance = {
  runtimeSourcePatchSha256: process.env.OPENFLARE_RUNTIME_PATCH_SHA256 ?? null,
  sutRevision:
    process.env.OPENFLARE_SUT_REV ??
    (existsSync(path.join(root, 'OPENFLARE_CONTRACT_REV'))
      ? readFileSync(path.join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim()
      : null),
  harnessDigest: digestFiles([
    path.join(root, 'scripts/contract-matrix-integrated.mjs'),
    path.join(root, 'docker-compose.all-in-one.yml'),
    path.join(root, 'deploy/docker/all-in-one/init-cell.mjs'),
    path.join(root, 'deploy/docker/all-in-one/config/cell-controller.toml'),
    path.join(root, 'contract/definitions/integrated-metrics.v1.json'),
    path.join(root, 'contract/lib/freshness.mjs'),
    path.join(root, 'scripts/lib/publication-convergence.mjs'),
    path.join(root, 'scripts/lib/team-fixture.mjs'),
  ]),
  imageProvenance: process.env.OPENFLARE_IMAGE_PROVENANCE ?? null,
}

function finish() {
  const report = {
    schemaVersion: 1,
    layer: 'integrated-plane-real-workerd',
    startedAt,
    finishedAt: new Date().toISOString(),
    environment: { plane: PLANE ?? null, ingress: INGRESS ?? null, cell: CELL },
    provenance,
    results,
    cleanup,
  }
  mkdirSync(path.dirname(reportFile), { recursive: true })
  writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify({ report: reportFile, results }, null, 2))
}
function skip(id, reason) {
  results.push({ caseId: id, status: 'skipped', detail: reason })
}
function pass(id, detail, evidence = {}) {
  results.push({ caseId: id, status: 'passed', detail, evidence })
}
function fail(id, error) {
  results.push({ caseId: id, status: 'failed', detail: error?.message ?? String(error) })
}

if (!PLANE || !ADMIN || !INGRESS) {
  skip(
    'binding.r2.object-roundtrip-and-stats',
    'PLANE_URL/PLANE_ADMIN_TOKEN/INGRESS_URL are required'
  )
  skip(
    'worker.requests.team-usage-real-ingress',
    'PLANE_URL/PLANE_ADMIN_TOKEN/INGRESS_URL are required'
  )
  finish()
  process.exit(requireReal ? 1 : 0)
}

async function api(method, apiPath, body) {
  const response = await fetch(`${PLANE}${apiPath}`, {
    method,
    headers: {
      authorization: `Bearer ${ADMIN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  const parsed = text ? JSON.parse(text) : null
  return { status: response.status, body: parsed, data: parsed?.data }
}
async function data(method, apiPath, body) {
  const response = await api(method, apiPath, body)
  assert.ok(
    [200, 201, 202].includes(response.status),
    `${method} ${apiPath}: ${response.status} ${JSON.stringify(response.body)}`
  )
  if (method === 'POST' && apiPath === '/api/v1/teams') {
    assert.equal(response.status, 201, 'fixture team must be newly created')
    fixtures.created(body.teamId)
  }
  return response.data
}
async function waitFor(fn, label, timeoutMs = 90_000, intervalMs = 500) {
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
  throw new Error(`${label} timed out${last ? `: ${last.message ?? last}` : ''}`)
}
function ingress(host, pathname = '/', options = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      new URL(pathname, INGRESS),
      {
        method: options.method ?? 'GET',
        headers: { host, connection: 'close', ...(options.headers ?? {}) },
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            body: Buffer.concat(chunks).toString(),
            headers: response.headers,
          })
        )
      }
    )
    request.on('error', reject)
    if (options.body !== undefined) request.write(options.body)
    request.end()
  })
}
async function applied(revision) {
  await waitFor(
    () => probePublicationConverged({ data, root: `/api/v1/cells/${CELL}`, revision }),
    `publication ${revision} converged`,
    180_000
  )
}
function moduleSource(text) {
  return [{ name: 'main.js', type: 'esModule', text }]
}
async function deploySource({ team, worker, source, bindings = [], queueConsumers = [] }) {
  const base = `/api/v1/cells/${CELL}/teams/${team}/workers/${worker}`
  const deployed = await data('POST', `${base}/deploy-source`, {
    compatibilityDate: '2025-04-01',
    modules: moduleSource(source),
    bindings,
    queueConsumers,
  })
  assert.ok(deployed.revision, `deploy-source missing revision: ${JSON.stringify(deployed)}`)
  await applied(deployed.revision)
  const detail = await data('GET', base)
  const host = detail.hostnames.find((item) => item.kind === 'MANAGED')?.hostname
  assert.ok(host, 'managed worker hostname missing')
  return host
}
async function freshScan(bucket, actionMs, expected) {
  return waitFor(
    async () => {
      const stats = await data(
        'GET',
        `/api/v1/cells/${CELL}/r2/buckets/${bucket}/stats?refresh=1&waitMs=15000`
      )
      if (evaluateFreshStats(stats, actionMs, expected).ok) return stats
      return false
    },
    `fresh scan ${bucket} objects=${expected.objects} sizeBytes=${expected.sizeBytes}`,
    90_000,
    2_000
  )
}

async function runR2() {
  const team = `cmr2-${suffix}`
  const worker = `r2w-${suffix}`
  const bucketA = `cm-a-${suffix}`
  const bucketB = `cm-b-${suffix}`
  const root = `/api/v1/cells/${CELL}`
  await data('POST', '/api/v1/teams', { teamId: team, name: 'contract matrix r2' })
  await data('POST', `${root}/r2/buckets`, { teamId: team, bucketName: bucketA })
  await data('POST', `${root}/r2/buckets`, { teamId: team, bucketName: bucketB })
  await data('POST', `${root}/workers`, { teamId: team, name: worker })
  const source = `export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    try {
      if (url.pathname === '/ready') return new Response('ready')
      if (url.pathname === '/put' && request.method === 'POST') {
        const key = url.searchParams.get('key')
        const text = await request.text()
        const object = await env.BUCKET.put(key, text)
        return Response.json({ ok: true, size: object?.size ?? text.length })
      }
      if (url.pathname === '/get') {
        const object = await env.BUCKET.get(url.searchParams.get('key'))
        return Response.json({ hit: object !== null, text: object ? await object.text() : null })
      }
      if (url.pathname === '/delete' && request.method === 'POST') {
        const input = await request.json()
        await env.BUCKET.delete(input.keys)
        return Response.json({ ok: true })
      }
      return new Response('nf', { status: 404 })
    } catch (error) {
      return Response.json({ error: String(error?.message ?? error) })
    }
  }
}`
  const host = await deploySource({
    team,
    worker,
    source,
    bindings: [
      {
        name: 'BUCKET',
        type: 'R2',
        resourceId: bucketA,
        permissionRead: true,
        permissionWrite: true,
      },
    ],
  })
  await waitFor(
    async () => (await ingress(host, '/ready')).status === 200,
    'r2 worker ready',
    120_000
  )
  const startMs = Date.now()
  await freshScan(bucketA, startMs, { objects: 0, sizeBytes: 0 })
  await freshScan(bucketB, startMs, { objects: 0, sizeBytes: 0 })

  const put = await ingress(host, '/put?key=sample', { method: 'POST', body: 'abc' })
  assert.equal(put.status, 200, put.body)
  const putJson = JSON.parse(put.body)
  assert.equal(putJson.error, undefined)
  assert.equal(putJson.size, 3)
  const putDoneMs = Date.now()
  const read = await ingress(host, '/get?key=sample')
  assert.deepEqual(JSON.parse(read.body), { hit: true, text: 'abc' })
  const midA = await freshScan(bucketA, putDoneMs, { objects: 1, sizeBytes: 3 })
  const midB = await freshScan(bucketB, putDoneMs, { objects: 0, sizeBytes: 0 })
  // Worker data-path calls prove object visibility, while class-A/B and the
  // management op numerator are deliberately separate control-plane ledger
  // evidence. At this point no management data op has run, so the ledger must
  // still be exactly empty.
  assert.equal(midA.bucketName, bucketA)
  assert.equal(midA.ops, 0)
  assert.equal(midA.pendingOps, 0)
  assert.equal(midA.failedOps, 0)
  assert.equal(midA.classAOps, 0)
  assert.equal(midA.classBOps, 0)
  assert.equal(midA.lastOpAt, null)
  assert.equal(midA.truncated, false)
  assert.equal(midA.pending, false)
  assert.equal(midA.stale, false)
  assert.equal(midA.error, null)
  assert.equal(typeof midA.note, 'string')
  assert.ok(midA.note.length > 0)

  const del = await ingress(host, '/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ keys: ['sample'] }),
  })
  assert.equal(del.status, 200, del.body)
  assert.equal(JSON.parse(del.body).error, undefined)
  const deleteDoneMs = Date.now()
  const after = await ingress(host, '/get?key=sample')
  assert.deepEqual(JSON.parse(after.body), { hit: false, text: null })
  const workerFinalA = await freshScan(bucketA, deleteDoneMs, { objects: 0, sizeBytes: 0 })
  assert.equal(workerFinalA.ops, 0)

  // Now exercise the management data-op ledger itself. These are real normal
  // Plane API operations proxied to the same isolated bucket; workerd ingress
  // traffic is intentionally not miscounted as control-plane class A/B usage.
  // DELETE is a real ledger operation but is free in the independently checked
  // Cloudflare R2 class model, so the expected billable split is PUT=class A
  // and the two GETs=class B, with DELETE counted in ops but in neither class.
  const adminR2Op = async (kind, payload) => {
    const created = await data('POST', `/api/v1/cells/${CELL}/r2/buckets/${bucketA}/ops`, {
      kind,
      payload,
    })
    const completed = await data('GET', `/api/v1/cells/${CELL}/ops/${created.opId}?waitMs=30000`)
    assert.equal(completed.op.status, 'DONE', completed.op.error)
    return completed.op.result
  }
  const adminStartMs = Date.now()
  await adminR2Op('R2_PUT', { key: 'ledger-probe', body: 'xy' })
  const ledgerGet = await adminR2Op('R2_GET', { key: 'ledger-probe' })
  assert.equal(Buffer.from(ledgerGet.bodyBase64, 'base64').toString(), 'xy')
  await adminR2Op('R2_DELETE', { keys: ['ledger-probe'] })
  const ledgerMissing = await adminR2Op('R2_GET', { key: 'ledger-probe' })
  assert.equal(ledgerMissing.found, false)
  const ledgerDoneMs = Date.now()

  const finalA = await freshScan(bucketA, ledgerDoneMs, { objects: 0, sizeBytes: 0 })
  const finalB = await freshScan(bucketB, ledgerDoneMs, { objects: 0, sizeBytes: 0 })
  assert.equal(finalA.ops, 4)
  assert.equal(finalA.pendingOps, 0)
  assert.equal(finalA.failedOps, 0)
  assert.equal(finalA.classAOps, 1)
  assert.equal(finalA.classBOps, 2)
  assert.ok(Date.parse(finalA.lastOpAt) >= adminStartMs - 2000, JSON.stringify(finalA))
  assert.equal(finalA.truncated, false)
  assert.equal(finalA.pending, false)
  assert.equal(finalA.stale, false)
  assert.equal(finalA.error, null)
  assert.equal(finalB.bucketName, bucketB)
  assert.equal(finalB.ops, 0)
  assert.equal(finalB.classAOps, 0)
  assert.equal(finalB.classBOps, 0)
  assert.equal(finalB.lastOpAt, null)
  pass(
    'binding.r2.object-roundtrip-and-stats',
    'real worker binding write/read/delete plus fresh isolated bucket stats',
    {
      bucketA,
      bucketB,
      midSampleA: { objects: midA.objects, sizeBytes: midA.sizeBytes, sampledAt: midA.sampledAt },
      isolationB: { objects: midB.objects, sizeBytes: midB.sizeBytes, sampledAt: midB.sampledAt },
      ledgerMidA: {
        ops: midA.ops,
        pendingOps: midA.pendingOps,
        failedOps: midA.failedOps,
        classAOps: midA.classAOps,
        classBOps: midA.classBOps,
        lastOpAt: midA.lastOpAt,
      },
      ledgerFinalA: {
        ops: finalA.ops,
        pendingOps: finalA.pendingOps,
        failedOps: finalA.failedOps,
        classAOps: finalA.classAOps,
        classBOps: finalA.classBOps,
        lastOpAt: finalA.lastOpAt,
      },
      finalB: {
        bucketName: finalB.bucketName,
        ops: finalB.ops,
        classAOps: finalB.classAOps,
        classBOps: finalB.classBOps,
        lastOpAt: finalB.lastOpAt,
      },
    }
  )
}

async function usageSnapshot(team, workerId) {
  const teamUsage = await data('GET', `/api/v1/teams/${team}/usage`)
  const cellUsage = await data(
    'GET',
    `/api/v1/cells/${CELL}/usage?teamId=${team}&windowMs=86400000`
  )
  const teamWorker = teamUsage.workers.find(
    (row) => row.workerId === workerId && row.cellId === CELL
  )
  const cellWorker = cellUsage.workers.find((row) => row.workerId === workerId)
  if (!teamWorker || !cellWorker || teamUsage.requests.used === null) return null
  return {
    teamTotal: BigInt(teamUsage.requests.used),
    teamWorker: BigInt(teamWorker.requests),
    cellWorker: BigInt(cellWorker.requests),
    teamWorkerResponseBytes: BigInt(teamWorker.responseBytes),
    teamWorkerErrors: BigInt(teamWorker.errors),
    teamWorkerCronInvocations: BigInt(teamWorker.cronInvocations),
  }
}

async function runUsage() {
  const team = `cmuse-${suffix}`
  const worker = `usage-${suffix}`
  const workerId = `${team}:${worker}`
  const root = `/api/v1/cells/${CELL}`
  await data('POST', '/api/v1/teams', { teamId: team, name: 'contract matrix usage' })
  await data('POST', `${root}/workers`, { teamId: team, name: worker })
  const host = await deploySource({
    team,
    worker,
    source: `export default { fetch() { const until=performance.now()+${usageDefinition.cpuWorkMsPerRequest}; while(performance.now()<until){} return new Response("usage-ok") } }\n`,
  })
  await waitFor(
    async () => (await ingress(host, '/')).status === 200,
    'usage worker ready',
    120_000
  )
  let cpuBaseline
  const baseline = await waitFor(
    async () => {
      const snapshot = await usageSnapshot(team, workerId)
      const usage = await data('GET', `/api/v1/teams/${team}/usage`)
      if (
        !snapshot ||
        usage.cpuMs.used === null ||
        !Number.isFinite(Date.parse(usage.cpuMs.firstSample))
      )
        return false
      cpuBaseline = usage.cpuMs
      return snapshot
    },
    'warm-up request and CPU meter samples',
    usageDefinition.maxWaitMs,
    2_000
  )
  const expectedRequests = BigInt(usageDefinition.requestCount)
  for (let i = 0; i < usageDefinition.requestCount; i++) {
    const response = await ingress(host, '/')
    assert.equal(response.status, 200, response.body)
    assert.equal(response.body, 'usage-ok')
  }
  const final = await waitFor(
    async () => {
      const current = await usageSnapshot(team, workerId)
      return current &&
        current.teamWorker - baseline.teamWorker >= expectedRequests &&
        current.cellWorker - baseline.cellWorker >= expectedRequests
        ? current
        : false
    },
    `${usageDefinition.requestCount} ingress requests accounted in cell and team usage`,
    usageDefinition.maxWaitMs,
    2_000
  )
  assert.equal(final.cellWorker - baseline.cellWorker, expectedRequests)
  assert.equal(final.teamWorker - baseline.teamWorker, final.cellWorker - baseline.cellWorker)
  assert.equal(final.teamTotal - baseline.teamTotal, final.teamWorker - baseline.teamWorker)
  const finalTeamUsage = await data('GET', `/api/v1/teams/${team}/usage`)
  const finalWorker = finalTeamUsage.workers.find((row) => row.workerId === workerId)
  assert.equal(finalTeamUsage.teamId, team)
  assert.match(finalTeamUsage.month, /^\d{4}-\d{2}$/)
  assert.ok(Date.parse(finalTeamUsage.start) < Date.parse(finalTeamUsage.end))
  assert.ok(Date.parse(finalTeamUsage.asOf) >= Date.parse(finalTeamUsage.start))
  assert.equal(finalTeamUsage.currentWorkers.used, '1')
  assert.equal(finalTeamUsage.currentWorkers.status, 'below')
  assert.ok(Number(finalTeamUsage.requests.used) >= usageDefinition.requestCount)
  assert.equal(finalTeamUsage.requests.status, 'below')
  assert.ok(Date.parse(finalTeamUsage.requests.firstSample) > 0)
  assert.ok(
    Date.parse(finalTeamUsage.requests.lastSample) >=
      Date.parse(finalTeamUsage.requests.firstSample)
  )
  const cpuSampled = await waitFor(
    async () => {
      const current = await data('GET', `/api/v1/teams/${team}/usage`)
      return Number(current.cpuMs.used) > 0 &&
        Date.parse(current.cpuMs.firstSample) > 0 &&
        Date.parse(current.cpuMs.lastSample) >= Date.parse(current.cpuMs.firstSample)
        ? current
        : false
    },
    'positive team CPU sample from periodic host telemetry',
    usageDefinition.cpuSampleMaxWaitMs,
    2_000
  )
  Object.assign(finalTeamUsage, cpuSampled)
  assert.ok(Number(finalTeamUsage.cpuMs.used) > 0)
  assert.equal(finalTeamUsage.cpuMs.status, 'below')
  assert.equal(BigInt(finalWorker.errors) - baseline.teamWorkerErrors, 0n)
  assert.equal(
    BigInt(finalWorker.responseBytes) - baseline.teamWorkerResponseBytes,
    BigInt(7 * 'usage-ok'.length)
  )
  assert.equal(BigInt(finalWorker.cronInvocations) - baseline.teamWorkerCronInvocations, 0n)
  assert.deepEqual(finalTeamUsage.subrequests, {})
  pass(
    'worker.requests.team-usage-real-ingress',
    'fixed real ingress count reconciled in cell and team usage',
    {
      workerId,
      cpuWorkMsPerRequest: usageDefinition.cpuWorkMsPerRequest,
      cpuBaseline,
      baseline: Object.fromEntries(
        Object.entries(baseline).map(([key, value]) => [key, String(value)])
      ),
      final: Object.fromEntries(Object.entries(final).map(([key, value]) => [key, String(value)])),
      delta: String(final.cellWorker - baseline.cellWorker),
      teamUsageFields: {
        teamId: finalTeamUsage.teamId,
        month: finalTeamUsage.month,
        currentWorkers: finalTeamUsage.currentWorkers,
        requestStatus: finalTeamUsage.requests.status,
        cpuMsUsed: finalTeamUsage.cpuMs.used,
        workerAccounting: finalWorker,
        subrequests: finalTeamUsage.subrequests,
      },
    }
  )
}

try {
  await runR2()
} catch (error) {
  fail('binding.r2.object-roundtrip-and-stats', error)
}
try {
  await runUsage()
} catch (error) {
  fail('worker.requests.team-usage-real-ingress', error)
}
cleanup = await fixtures.cleanup()
finish()
process.exitCode =
  results.some((result) => result.status !== 'passed') ||
  cleanup.some((result) => result.status !== 'passed')
    ? 1
    : 0
