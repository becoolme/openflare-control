#!/usr/bin/env node
/** Execute selected binding smoke verifiers through the normal Plane/API and
 * ingress entrypoints against an already-running disposable real-workerd
 * matrix stack. Writes redacted evidence; secrets never enter the report. */
import { teamFixtures } from './lib/team-fixture.mjs'
import { bindingSmokeDigest } from './lib/binding-smoke-evidence.mjs'
import { runLiveRecipe, validateLiveRecipe } from './lib/live-recipes.mjs'
import { verifyExtendedBinding } from './verify-extended-bindings.mjs'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { ingressRequest } from './lib/ingress-request.mjs'
import { verifyJsonBindings } from './verify-json-bindings.mjs'
import { verifyBrowserRun } from './verify-browser-run.mjs'
import { verifyHyperdrive } from './verify-hyperdrive.mjs'

const initialHarnessDigest = bindingSmokeDigest(process.cwd())
const plane = process.env.E2E_PLANE_URL ?? 'http://127.0.0.1:8787'
const ingressUrl = process.env.E2E_INGRESS_URL ?? 'http://127.0.0.1:8080'
const token = process.env.PLANE_ADMIN_TOKEN
if (!token) throw new Error('PLANE_ADMIN_TOKEN is required')
const suffix = Math.random().toString(36).slice(2, 7)
const cell = process.env.OF_CELL_ID ?? 'local'
const composeArgs = []

async function api(method, path, body, raw = false) {
  const headers = { authorization: `Bearer ${token}` }
  if (raw) headers['content-type'] = 'application/octet-stream'
  else if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${plane}${path}`, {
    method,
    signal: AbortSignal.timeout(30_000),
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
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`${label} timed out${last ? `: ${last.message ?? last}` : ''}`)
}
function ingress(host, path = '/', options = {}) {
  return ingressRequest(ingressUrl, host, path, options)
}
const extended = JSON.parse(
  readFileSync('contract/definitions/extended-binding-smokes.v1.json', 'utf8')
).scenarios
for (const scenario of extended) if (scenario.recipe) validateLiveRecipe(scenario)
const allLanes = [
  ['version-metadata-json-bindings', verifyJsonBindings, `json-${suffix}`],
  ['browser-run', verifyBrowserRun, `br-${suffix}`],
  ['hyperdrive-postgres', verifyHyperdrive, `hd-${suffix}`],
  ...extended.map((scenario, i) => [
    scenario.id,
    (ctx) =>
      scenario.recipe
        ? runLiveRecipe({ ...ctx, scenario, ingressUrl })
        : verifyExtendedBinding({ ...ctx, scenario }),
    `ex${i}-${suffix}`,
  ]),
]
const selected = process.env.BINDING_SMOKE_LANES?.split(',')
  .map((lane) => lane.trim())
  .filter(Boolean)
const lanes = selected ? allLanes.filter(([id]) => selected.includes(id)) : allLanes
if (lanes.length !== (selected?.length ?? allLanes.length)) {
  throw new Error(
    `unknown BINDING_SMOKE_LANES entry; available: ${allLanes.map(([id]) => id).join(',')}`
  )
}
/** @type {Array<Record<string, any>>} */
const results = []
const pendingCleanup = []
for (const [index, [id, verify, worker]] of lanes.entries()) {
  const team = `bd${index}-${suffix}`
  const fixtures = teamFixtures({ plane, token, cell })
  const started = Date.now()
  try {
    const created = await api('POST', '/api/v1/teams', { teamId: team, name: 'binding smoke' })
    if (created.status !== 201) throw new Error(`fixture team create failed: ${created.status}`)
    fixtures.created(team)
    const evidence = await verify({ api, waitFor, ingress, composeArgs, cell, team, name: worker })
    results.push({
      id,
      worker,
      status: 'passed',
      durationMs: Date.now() - started,
      ...(evidence ? { evidence } : {}),
    })
    console.error(`PASS ${id}`)
  } catch (error) {
    results.push({
      id,
      worker,
      status: 'failed',
      durationMs: Date.now() - started,
      error: error.message,
    })
    console.error(`FAIL ${id}: ${error.message}`)
  } finally {
    const result = results.at(-1)
    result.team = team
    if (id === 'browser-run' || extended.some((s) => s.id === id && s.recipe))
      result.cleanup = { mode: 'disposable-compose-project' }
    else pendingCleanup.push({ fixtures, result })
  }
}
// Keep resource deletion out of the assertion phase: each removal can drain a
// tenant process. Collect all observations first, then release owned fixtures.
for (const { fixtures, result } of pendingCleanup) {
  result.cleanup = await fixtures.cleanup()
  if (result.cleanup.some((entry) => entry.status !== 'passed')) {
    result.assertionStatus = result.status
    result.status = 'failed'
  }
}
const report = {
  schemaVersion: 1,
  mechanism: 'binding-smoke-real-workerd-matrix',
  generatedAt: new Date().toISOString(),
  provenance: {
    runtimeSourcePatchSha256: process.env.OPENFLARE_RUNTIME_PATCH_SHA256 ?? null,
    imageProvenance: process.env.OPENFLARE_IMAGE_PROVENANCE ?? null,
    sutRevision:
      process.env.OPENFLARE_SUT_REV ??
      (existsSync('OPENFLARE_CONTRACT_REV')
        ? readFileSync('OPENFLARE_CONTRACT_REV', 'utf8').trim()
        : null),
    harnessDigest: initialHarnessDigest,
    harnessChangedDuringRun: bindingSmokeDigest(process.cwd()) !== initialHarnessDigest,
  },
  plane,
  ingress: ingressUrl,
  cell,
  results,
  totals: {
    lanes: results.length,
    passed: results.filter((r) => r.status === 'passed').length,
    failed: results.filter((r) => r.status !== 'passed').length,
  },
}
mkdirSync('contract/reports', { recursive: true })
writeFileSync(
  process.env.BINDING_SMOKE_REPORT ?? 'contract/reports/binding-smoke-matrix.json',
  `${JSON.stringify(report, null, 2)}\n`
)
console.log(JSON.stringify(report.totals))
process.exitCode = report.totals.failed === 0 && !report.provenance.harnessChangedDuringRun ? 0 : 1
