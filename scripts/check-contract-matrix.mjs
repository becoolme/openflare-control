#!/usr/bin/env node
import { checkMetricObligations } from './lib/metric-obligations.mjs'
import { metricEndpoints } from './lib/metric-endpoints.mjs'
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { generateMatrix, renderPlan, verifyPairwiseCoverage } from '../contract/lib/matrix.mjs'
import {
  compareSurface,
  loadBaseline,
  loadSurface,
  validateBaselineShrinkOnly,
} from '../contract/lib/surface.mjs'

import { compileResources, loadResourceInputs } from '../contract/lib/resources.mjs'
import {
  ERROR_CODES_FILE,
  scanErrorCodes,
  summarizeErrorCodes,
  validateErrorCodeRegistry,
} from '../contract/lib/error-codes.mjs'
import { checkBasisDocs } from './lib/basis-docs.mjs'
import { requireRuntimeRoot } from './contract-runtime-root.mjs'
import { computeDesiredSourcePaths } from './lib/openflare-runtime-contract.mjs'

const root = process.cwd()
const runtimeRoot = requireRuntimeRoot(root)
const errors = []
const warnings = []
const matrix = generateMatrix(root)
errors.push(...checkBasisDocs(matrix.definitions, runtimeRoot))
try {
  execFileSync(process.execPath, ['scripts/check-test-skips.mjs'], { cwd: root, stdio: 'pipe' })
} catch (error) {
  fail(`test skip enforcement failed: ${error.stdout || error.stderr || error.message}`)
}

function fail(message) {
  errors.push(message)
}
function warn(message) {
  warnings.push(message)
}
function read(file) {
  return readFileSync(path.join(root, file), 'utf8')
}
function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!['node_modules', 'dist', '.git'].includes(entry.name)) walk(file, out)
    } else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) out.push(file)
  }
  return out
}

const generated = path.join(root, 'contract/generated/matrix.stable.json')
if (!existsSync(generated) || readFileSync(generated, 'utf8') !== renderPlan(matrix)) {
  fail('contract/generated/matrix.stable.json is stale; run pnpm contract:matrix:generate')
}
const surfaceFile = path.join(root, 'contract/generated/surface.json')
let surfaceSummary = null
let resourceSummary = null
let errorCodesSummary = null
if (!existsSync(surfaceFile)) {
  fail('contract/generated/surface.json is stale or missing; run pnpm contract:matrix:generate')
} else {
  try {
    const surface = loadSurface(root)
    const resources = compileResources(loadResourceInputs(root, runtimeRoot, surface, matrix))
    errors.push(...resources.errors)
    resourceSummary = {
      resources: resources.index.resources.length,
      referenceCases: resources.cases.length,
      runtimeVariants: resources.index.resources.reduce((n, r) => n + r.runtime.length, 0),
      runtimeSchemas: resources.index.resources.reduce(
        (n, r) => n + r.runtimeSchemas.length + r.runtime.length,
        0
      ),
    }
    for (const [file, value] of [
      ['resources.json', resources.index],
      ['resource-matrix.json', resources.cases],
    ]) {
      if (
        !existsSync(path.join(root, 'contract/generated', file)) ||
        read(`contract/generated/${file}`) !== `${JSON.stringify(value, null, 2)}\n`
      )
        fail(`generated resource catalog is stale: ${file}`)
    }
    const baseline = loadBaseline(root)
    const comparison = compareSurface(matrix, surface, baseline)
    errors.push(...comparison.errors)
    warnings.push(...comparison.warnings)
    if (baseline) errors.push(...validateBaselineShrinkOnly(root, baseline))
    const approvedFile = path.join(root, 'contract/derived/control-zod-surface-approved.v1.json')
    if (!existsSync(approvedFile)) {
      fail(
        'approved derived Control schema snapshot missing: contract/derived/control-zod-surface-approved.v1.json'
      )
    } else if (
      JSON.stringify(JSON.parse(readFileSync(approvedFile, 'utf8'))) !==
      JSON.stringify(JSON.parse(readFileSync(surfaceFile, 'utf8')))
    ) {
      fail(
        'derived Control schema surface differs from the approved snapshot; review and update contract/derived/control-zod-surface-approved.v1.json explicitly'
      )
    }
    surfaceSummary = {
      apiRoutes: surface.routes.length,
      bindingVariants: surface.bindings.length,
      typedOperations: surface.operations.length,
      legacyApiRoutes: baseline?.apiRoutes?.length ?? 0,
      legacyBindingVariants: Object.keys(baseline?.bindingVariants ?? {}).length,
      legacyTypedOperations: Object.keys(baseline?.operationFields ?? {}).length,
    }
  } catch (error) {
    fail(`runtime surface discovery failed: ${error.message}`)
  }
}

for (const item of matrix.pairwise) {
  const model = matrix.definitions
    .flatMap((definition) => definition.pairwiseModels ?? [])
    .find((candidate) => candidate.id === item.modelId)
  const cases = matrix.cases.filter((testCase) => testCase.modelId === item.modelId)
  const independent = verifyPairwiseCoverage(model, cases)
  if (!independent.ok) {
    fail(
      `pairwise coverage incomplete for ${item.modelId}: missing ${independent.missingPairs.join(', ')}`
    )
  }
}

const sourceFiles = walk(path.join(root, 'apps/plane/src'))
const sources = new Map(sourceFiles.map((file) => [file, readFileSync(file, 'utf8')]))
const allSource = [...sources.values()].join('\n')
for (const operation of matrix.operations) {
  const routePath = operation.path.replace(/\{([A-Za-z0-9_]+)\}/g, ':$1')
  const needle = `.${operation.method.toLowerCase()}('${routePath}'`
  if (!allSource.includes(needle)) {
    fail(
      `${operation.id}: route ${operation.method} ${operation.path} not discovered in plane source`
    )
  }
}

const adapterAnchors = {
  bindingRecord: ['apps/plane/src/admin/bindingSchema.ts', 'export const bindingRecordSchema'],
  gitQueueDelay: [
    'apps/plane/src/admin/gitDeploymentResources.ts',
    'export function parseGitQueueBindingTarget',
  ],
  queueMessageInput: [
    'apps/plane/src/admin/services/queues.ts',
    'export const sendQueueMessagesInput',
  ],
  teamCreateInput: ['apps/plane/src/admin/teams.ts', 'export const createTeamInput'],
  planeHttp: [
    'apps/plane/src/contractMatrix/planeHttp.e2e.test.ts',
    'contract matrix plane HTTP queue cases',
  ],
}
for (const [adapter, [file, anchor]] of Object.entries(adapterAnchors)) {
  if (!matrix.cases.some((testCase) => testCase.adapter === adapter)) continue
  if (!existsSync(path.join(root, file)) || !read(file).includes(anchor)) {
    fail(`adapter ${adapter} production/test anchor missing: ${file}#${anchor}`)
  }
}

function anchorInAny(anchor, description) {
  if (!allSource.includes(anchor)) fail(`${description} anchor missing: ${anchor}`)
}
const queueSource = read('apps/plane/src/admin/services/queues.ts')
for (const [schema, description] of [
  ['createQueueInput', 'queue create delay bound'],
  ['patchQueueInput', 'queue patch delay bound'],
]) {
  const match = queueSource.match(new RegExp(`export const ${schema} = z([\\s\\S]*?)\\n\\n`))
  if (!match?.[0].includes('deliveryDelaySeconds')) {
    fail(`${description} field missing or drifted in ${schema}`)
  }
  if (!match?.[0].includes('messageRetentionPeriodSeconds')) {
    fail(`${description.replace('delay', 'retention')} field missing or drifted in ${schema}`)
  }
}
// The bounds live in shared zod objects both queue write schemas reference;
// drift here must fail even when the field wiring above still matches.
for (const { bound, descriptions } of [
  {
    bound: 'const deliveryDelaySeconds = z.number().int().min(0).max(86_400)',
    descriptions: ['queue create delay bound', 'queue patch delay bound'],
  },
  {
    bound: 'const messageRetentionPeriodSeconds = z.number().int().min(60).max(1_209_600)',
    descriptions: ['queue create retention bound', 'queue patch retention bound'],
  },
]) {
  if (!queueSource.includes(bound)) {
    for (const description of descriptions) {
      fail(`${description} missing or drifted in apps/plane/src/admin/services/queues.ts`)
    }
  }
}
anchorInAny('.min(1).max(1536)', 'vectorize dimensions control-plane bound')
anchorInAny("z.enum(['cosine', 'euclidean', 'dot-product'])", 'vectorize metric enum')

// First-batch historical anchors are explicit even when they are gaps. A
// covered anchor must name executable cases; a gap must not invent evidence.
{
  const anchorFile = path.join(root, 'contract/regressions/anchors.v1.json')
  if (!existsSync(anchorFile)) {
    fail('contract/regressions/anchors.v1.json missing')
  } else {
    const anchors = JSON.parse(readFileSync(anchorFile, 'utf8')).anchors ?? []
    for (const required of ['f3640222', '0b5532eb', 'b2d6f146', 'e596992a', 'e734ccbe']) {
      if (!anchors.some((anchor) => anchor.commit === required)) {
        fail(`regression anchor ${required} is not registered`)
      }
    }
    for (const anchor of anchors) {
      for (const caseId of anchor.detectedBy ?? []) {
        if (!matrix.cases.some((testCase) => testCase.id === caseId)) {
          fail(`regression anchor ${anchor.commit} references unknown case ${caseId}`)
        }
      }
      if (
        (anchor.detectedBy ?? []).length === 0 &&
        !anchor.sensitivityCaseId &&
        !String(anchor.status).startsWith('gap') &&
        !String(anchor.status).includes('static') &&
        !String(anchor.status).includes('inventory')
      ) {
        warn(
          `regression anchor ${anchor.commit} has no executable detection case and is not marked as a gap/static inventory item`
        )
      }
    }
  }
}

const pin = readFileSync(path.join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim()
let controlRev = 'unknown'
let runtimeRev = 'unknown'
let pinAncestor = null
try {
  controlRev = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
} catch (error) {
  void error
}
if (existsSync(runtimeRoot)) {
  try {
    runtimeRev = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: runtimeRoot,
      encoding: 'utf8',
    }).trim()
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', pin, 'HEAD'], { cwd: runtimeRoot })
      pinAncestor = true
    } catch {
      pinAncestor = false
    }
    const gitAtRuntime = (args) =>
      execFileSync('git', args, {
        cwd: runtimeRoot,
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      })
    // The runtime split compute_desired.rs into compute_desired/*.rs; the queue
    // binding evidence now lives in a submodule, so read the whole module.
    const submodules = gitAtRuntime([
      'ls-tree',
      '-r',
      '--name-only',
      pin,
      '--',
      'snapshot-protocol/src/compute_desired/',
    ])
      .split('\n')
      .filter(Boolean)
    const pinned = computeDesiredSourcePaths(submodules)
      .map((file) => gitAtRuntime(['show', `${pin}:${file}`]))
      .join('\n')
    if (!pinned.includes('pub const MAX_QUEUE_DELIVERY_DELAY_SECS: u32 = 86_400;')) {
      fail('pinned runtime snapshot protocol does not contain MAX_QUEUE_DELIVERY_DELAY_SECS=86_400')
    }
    if (!pinned.includes('deny_unknown_fields')) {
      fail('pinned runtime queue binding does not fail closed on unknown fields')
    }
    if (!pinned.includes('explicit') || !pinned.includes('per-message')) {
      warn(
        'pinned runtime precedence comment was not found verbatim; inspect queue delay precedence evidence'
      )
    }
  } catch (error) {
    fail(`runtime pinned-revision evidence unavailable: ${error.message}`)
  }
} else {
  warn(`runtime worktree not found at ${runtimeRoot}; cross-repository evidence unavailable`)
}
if (pinAncestor === false) {
  warn(
    `OPENFLARE_CONTRACT_REV ${pin} is not an ancestor of runtime worktree HEAD ${runtimeRev}; static evidence uses the pinned object, but executed runtime evidence cannot count for the pinned revision pair`
  )
}

// Public metric surfaces are inventoried field-by-field. The TS surface
// discovery supplies the literal response fields; SQL/spread-produced fields
// are explicit expansions in the inventory. Legacy gaps must state that the
// surface is locally executable, while runtime gaps must identify the exact
// missing runtime evidence rather than hiding behind a generic unverified label.
let metricsSummary = null
{
  const metricFile = path.join(root, 'contract/metrics.v1.json')
  if (!existsSync(metricFile)) {
    fail('contract/metrics.v1.json missing')
  } else {
    try {
      const inventory = JSON.parse(readFileSync(metricFile, 'utf8'))
      const endpoints = inventory.endpoints ?? []
      const byKey = new Map()
      for (const endpoint of endpoints) {
        if (byKey.has(endpoint.key)) fail(`duplicate metric inventory endpoint ${endpoint.key}`)
        byKey.set(endpoint.key, endpoint)
      }
      const surface = existsSync(surfaceFile)
        ? loadSurface(root)
        : { metricResponseFields: {}, routes: [] }
      const metricRouteKeys = new Set(
        surface.routes
          .map((route) => `${route.method} ${route.path}`)
          .filter(
            (key) =>
              key.startsWith('GET ') &&
              /\/(stats|instances)(\?|$)|\/usage(\/series)?$|\/metrics(\/alerts|\/host)?$/.test(key)
          )
      )
      for (const key of metricRouteKeys) {
        if (!byKey.has(key)) fail(`public metric endpoint missing from inventory: ${key}`)
      }
      for (const [key, fields] of Object.entries(surface.metricResponseFields ?? {})) {
        const endpoint = byKey.get(key)
        if (!endpoint) {
          fail(`discovered metric response endpoint missing from inventory: ${key}`)
          continue
        }
        const inventoryPaths = new Set((endpoint.fields ?? []).map((field) => field.path))
        for (const fieldPath of fields) {
          if (fieldPath === 'data' || fieldPath.startsWith('<spread:')) continue
          if (!inventoryPaths.has(fieldPath)) {
            fail(`discovered metric response field missing from inventory: ${key}.${fieldPath}`)
          }
        }
      }
      const validStatuses = new Set([
        'covered-real',
        'covered-observation',
        'covered-structural',
        'legacy-gap',
        'runtime-gap',
      ])
      for (const endpoint of endpoints) {
        const seen = new Set()
        for (const field of endpoint.fields ?? []) {
          if (seen.has(field.path))
            fail(`duplicate metric inventory field ${endpoint.key}.${field.path}`)
          seen.add(field.path)
          if (!validStatuses.has(field.status)) {
            fail(`metric field ${endpoint.key}.${field.path} has invalid status ${field.status}`)
          }
          if (!field.owner) fail(`metric field ${endpoint.key}.${field.path} has no owner`)
          if (
            field.status === 'legacy-gap' &&
            !String(field.reason).includes('executable locally')
          ) {
            fail(
              `metric legacy gap ${endpoint.key}.${field.path} does not state local executability`
            )
          }
          if (field.status === 'runtime-gap' && String(field.reason).length < 30) {
            fail(
              `metric runtime gap ${endpoint.key}.${field.path} does not identify precise missing runtime evidence`
            )
          }
          const metricScenarios = existsSync(path.join(root, 'contract/metric-scenarios.v1.json'))
            ? JSON.parse(readFileSync(path.join(root, 'contract/metric-scenarios.v1.json'), 'utf8'))
                .scenarios
            : []
          if (
            (field.status === 'covered-real' ||
              field.status === 'covered-observation' ||
              field.status === 'covered-structural') &&
            !matrix.cases.some((testCase) => testCase.id === field.coveredBy) &&
            !metricScenarios.some((scenario) => scenario.id === field.coveredBy)
          ) {
            fail(
              `metric field ${endpoint.key}.${field.path} references unknown case or metric scenario ${field.coveredBy}`
            )
          }
        }
      }
      const obligations = JSON.parse(
        readFileSync(path.join(root, 'contract/metric-scenarios.v1.json'), 'utf8')
      ).scenarios
      for (const error of checkMetricObligations(inventory, obligations, metricEndpoints))
        fail(error)
      const flat = endpoints.flatMap((endpoint) => endpoint.fields ?? [])
      metricsSummary = {
        endpoints: endpoints.length,
        fields: flat.length,
        coveredObservation: flat.filter((field) => field.status === 'covered-observation').length,
        coveredReal: flat.filter((field) => field.status === 'covered-real').length,
        runtimeGaps: flat.filter((field) => field.status === 'runtime-gap').length,
        legacyGaps: flat.filter((field) => field.status === 'legacy-gap').length,
      }
    } catch (error) {
      fail(`metric inventory validation failed: ${error.message}`)
    }
  }
}

// OF_* error codes live in a reviewed registry. New codes must be registered
// with a non-empty meaning; legacy blank meanings are grandfathered.
{
  const registryPath = path.join(root, ERROR_CODES_FILE)
  if (!existsSync(registryPath)) {
    fail(`${ERROR_CODES_FILE} missing; run node scripts/check-error-codes.mjs --init and review it`)
  } else {
    try {
      const discovered = scanErrorCodes(root)
      const registry = JSON.parse(readFileSync(registryPath, 'utf8'))
      const checked = validateErrorCodeRegistry(registry, discovered.codes)
      errors.push(...checked.errors)
      warnings.push(...checked.warnings)
      errorCodesSummary = {
        ...summarizeErrorCodes(registry, discovered.codes),
        sourcesScanned: discovered.filesScanned,
      }
    } catch (error) {
      fail(`error code registry validation failed: ${error.message}`)
    }
  }
}

const report = {
  schemaVersion: 1,
  ok: errors.length === 0,
  controlRev,
  runtimeRev,
  pinnedRuntimeRev: pin,
  pinAncestorOfRuntimeHead: pinAncestor,
  cases: matrix.cases.length,
  planDigest: matrix.planDigest,
  definitionsDigest: matrix.definitionsDigest,
  surface: surfaceSummary,
  resources: resourceSummary,
  metrics: metricsSummary,
  errorCodes: errorCodesSummary,
  errors,
  warnings,
}
const reportFile = path.join(root, 'contract/reports/discovery-report.json')
mkdirSync(path.dirname(reportFile), { recursive: true })
writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`)
console.log(JSON.stringify(report, null, 2))
if (errors.length > 0) process.exit(1)
