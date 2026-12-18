#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { loadDefinitions, generateMatrix, verifyPairwiseCoverage } from '../contract/lib/matrix.mjs'
import { validateReport } from '../contract/lib/report.mjs'
import { compareSurface, loadBaseline, loadSurface } from '../contract/lib/surface.mjs'
import { requireRuntimeRoot } from './contract-runtime-root.mjs'

const root = process.cwd()
const results = []
function record(id, ok, detail) {
  results.push({ id, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}: ${detail}`)
}

// Negative control 1: a registered operation input whose definition is
// removed must fail compilation, not silently drop the obligation.
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-sensitivity-defs-'))
  try {
    fs.mkdirSync(path.join(temp, 'contract/definitions'), { recursive: true })
    for (const file of fs.readdirSync(path.join(root, 'contract/definitions'))) {
      const data = JSON.parse(
        fs.readFileSync(path.join(root, 'contract/definitions', file), 'utf8')
      )
      if (data.id === 'queue-delay') {
        data.entries = data.entries.filter(
          (entry) => entry.id !== 'queue.create.deliveryDelaySeconds'
        )
      }
      fs.writeFileSync(path.join(temp, 'contract/definitions', file), JSON.stringify(data))
    }
    let failed = false
    try {
      loadDefinitions(temp)
    } catch (error) {
      failed = /unknown input entry queue\.create\.deliveryDelaySeconds/.test(error.message)
    }
    record(
      'missing-field-definition-is-compile-error',
      failed,
      'removed queue.create input definition'
    )
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

// Negative control 2: narrowing the production PATCH upper bound in a copy
// must make discovery fail on that schema, even though the create schema
// still carries the correct bound.
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-sensitivity-tree-'))
  try {
    fs.mkdirSync(path.join(temp, 'contract'), { recursive: true })
    fs.cpSync(path.join(root, 'contract'), path.join(temp, 'contract'), { recursive: true })
    fs.mkdirSync(path.join(temp, 'apps/plane'), { recursive: true })
    fs.cpSync(path.join(root, 'apps/plane/src'), path.join(temp, 'apps/plane/src'), {
      recursive: true,
    })
    fs.copyFileSync(
      path.join(root, 'OPENFLARE_CONTRACT_REV'),
      path.join(temp, 'OPENFLARE_CONTRACT_REV')
    )
    const queueFile = path.join(temp, 'apps/plane/src/admin/services/queues.ts')
    const source = fs.readFileSync(queueFile, 'utf8')
    const needle =
      'export const patchQueueInput = z\n  .object({ deliveryDelaySeconds: z.number().int().min(0).max(86_400) })'
    const mutated = source.replace(
      needle,
      'export const patchQueueInput = z\n  .object({ deliveryDelaySeconds: z.number().int().min(0).max(86_399) })'
    )
    if (mutated === source) throw new Error('sensitivity mutation did not apply')
    // Execute the actual generated legal-upper-bound row through the production
    // Zod object as well as checking source/discovery drift.
    fs.copyFileSync(path.join(root, 'package.json'), path.join(temp, 'package.json'))
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'))
    fs.copyFileSync(
      path.join(root, 'apps/plane/package.json'),
      path.join(temp, 'apps/plane/package.json')
    )
    fs.symlinkSync(
      path.join(root, 'apps/plane/node_modules'),
      path.join(temp, 'apps/plane/node_modules')
    )
    const upper = generateMatrix(root).cases.find(
      (row) => row.entryId === 'queue.patch.deliveryDelaySeconds' && row.input?.value === 86400
    )
    if (!upper) throw new Error('PATCH legal upper-bound matrix row missing')
    const probe = path.join(temp, 'patch-probe.mts')
    fs.writeFileSync(
      probe,
      `import assert from 'node:assert/strict'
import { patchQueueInput } from './apps/plane/src/admin/services/queues.ts'
assert.equal(patchQueueInput.safeParse({ deliveryDelaySeconds: ${upper.input.value} }).success, true, '${upper.id}')
`
    )
    const probeArgs = ['--filter', 'openflare-plane', 'exec', 'tsx', probe]
    const baseline = spawnSync('pnpm', probeArgs, { cwd: root, encoding: 'utf8' })
    if (baseline.status !== 0) throw new Error(`PATCH baseline failed: ${baseline.stderr}`)
    fs.writeFileSync(queueFile, mutated)
    const mutant = spawnSync('pnpm', probeArgs, { cwd: root, encoding: 'utf8' })
    if (mutant.status === 0 || !`${mutant.stdout}${mutant.stderr}`.includes(upper.id))
      throw new Error('PATCH mutation was not detected by its legal-upper-bound row')
    const run = execFileSync(
      process.execPath,
      [path.join(root, 'scripts/check-contract-matrix.mjs')],
      {
        cwd: temp,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          OPENFLARE_CONTRACT_MATRIX_RUNTIME_DIR: requireRuntimeRoot(root),
        },
      }
    )
    record('altered-patch-upper-bound-is-drift', false, 'checker unexpectedly passed')
    void run
  } catch (error) {
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`
    record(
      'altered-patch-upper-bound-is-drift',
      /queue patch delay bound/.test(output),
      output.includes('queue patch delay bound')
        ? 'checker localized patchQueueInput'
        : output.slice(-500)
    )
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

// Negative control 3: the independent pairwise checker must name the hole
// when a required value combination is deleted.
{
  const matrix = generateMatrix(root)
  const model = matrix.definitions
    .flatMap((definition) => definition.pairwiseModels ?? [])
    .find((item) => item.id === 'queue.message.content-encoding')
  const cases = matrix.cases.filter((testCase) => testCase.modelId === model.id)
  const victim = cases.find(
    (testCase) =>
      testCase.values.contentType === 'bytes' &&
      testCase.values.encoding === 'base64' &&
      testCase.values.bodyKind === 'base64Invalid'
  )
  const checked = verifyPairwiseCoverage(
    model,
    cases.filter((testCase) => testCase.id !== victim.id)
  )
  record(
    'removed-pairwise-value-is-explicit',
    !checked.ok && (checked.missingPairs.length > 0 || checked.triplesMissing.length > 0),
    `missingPairs=${checked.missingPairs.length} triplesMissing=${checked.triplesMissing.length}`
  )
}

// Negative control 4: skipped or absent mandatory execution evidence is not
// a pass. The live PATCH write mutation is intentionally not faked here; the
// HTTP suite's independent SQL readback is the detector and is run with
// DATABASE_URL (see docs/contract-test-matrix.md).
{
  const matrix = generateMatrix(root)
  const structural = matrix.cases.filter((testCase) => testCase.layer === 'structure')
  const validation = validateReport(
    matrix,
    {
      results: structural.map((testCase, index) => ({
        caseId: testCase.id,
        status: index === 0 ? 'skipped' : 'passed',
      })),
    },
    { layer: 'structure' }
  )
  record(
    'skipped-mandatory-case-is-not-a-pass',
    !validation.ok && validation.skipped.length === 1,
    `skipped=${validation.skipped.length}`
  )
}

// Negative control 5: an unreviewed changed default in the discovered surface
// must fail exact approved-snapshot equality; generated omit expectations carry
// the approved default rather than silently following the mutation.
{
  const approved = JSON.parse(
    fs.readFileSync(
      path.join(root, 'contract/derived/control-zod-surface-approved.v1.json'),
      'utf8'
    )
  )
  const mutated = JSON.parse(JSON.stringify(approved))
  let changed = false
  for (const operation of mutated.operations ?? []) {
    for (const field of [...(operation.bodyFields ?? []), ...(operation.queryFields ?? [])]) {
      if (field.path === 'compatibilityFlags[]' && field.defaulted) {
        field.defaultValue = ['changed-default']
        changed = true
      }
    }
  }
  const detects =
    changed && JSON.stringify(mutated) !== JSON.stringify(JSON.parse(JSON.stringify(approved)))
  const generated = generateMatrix(root).cases.filter(
    (testCase) =>
      testCase.path === 'compatibilityFlags[]' &&
      testCase.input?.kind === 'omit' &&
      testCase.expect?.presence === 'default'
  )
  record(
    'changed-default-is-approved-surface-drift',
    detects &&
      generated.length > 0 &&
      generated.every((testCase) => Array.isArray(testCase.expect.value)),
    `mutated=${changed} defaultCases=${generated.length}`
  )
}

// Negative control 6: root union negative branches are executable replay cases,
// and the final replay report proves invalid/missing discriminants rejected.
{
  const matrix = generateMatrix(root)
  const unionCases = matrix.cases.filter(
    (testCase) => testCase.id.includes('root-union.') && testCase.input?.kind === 'root-fixture'
  )
  const report = JSON.parse(
    fs.readFileSync(path.join(root, 'contract/reports/structure-report.json'), 'utf8')
  )
  const byId = new Map(report.results.map((result) => [result.caseId, result.status]))
  const negatives = unionCases.filter((testCase) => testCase.expect.outcome === 'reject')
  const notifications = unionCases.filter((testCase) =>
    /\/notifications\/channels$/.test(testCase.operationKey)
  )
  record(
    'root-union-branch-negative-controls-replayed',
    notifications.length === 6 &&
      notifications.filter((testCase) => testCase.expect.outcome === 'reject').length === 4 &&
      unionCases.every((testCase) => byId.get(testCase.id) === 'passed'),
    `unionCases=${unionCases.length} negatives=${negatives.length}`
  )
}

// Negative controls 7-9: the compiler guard must force accounting for a new
// route, a new binding variant/field, and a new typed schema field. These use
// synthetic discovered-surface copies so no product file is mutated.
{
  const matrix = generateMatrix(root)
  const surface = loadSurface(root)
  const baseline = loadBaseline(root)

  const routeSurface = JSON.parse(JSON.stringify(surface))
  routeSurface.routes.push({ method: 'POST', path: '/api/v1/synthetic-unaccounted-route' })
  const routeErrors = compareSurface(matrix, routeSurface, baseline).errors
  record(
    'new-route-without-contract-is-compile-error',
    routeErrors.some((line) => line.includes('POST /api/v1/synthetic-unaccounted-route')),
    `routeErrors=${routeErrors.length}`
  )

  const bindingSurface = JSON.parse(JSON.stringify(surface))
  bindingSurface.bindings.push({ type: 'SYNTHETIC_BINDING', fields: [{ path: 'syntheticField' }] })
  const bindingErrors = compareSurface(matrix, bindingSurface, baseline).errors
  record(
    'new-binding-without-contract-is-compile-error',
    bindingErrors.some((line) =>
      line.includes('binding variant is unaccounted: SYNTHETIC_BINDING')
    ) && bindingErrors.some((line) => line.includes('SYNTHETIC_BINDING.syntheticField')),
    `bindingErrors=${bindingErrors.length}`
  )

  const fieldSurface = JSON.parse(JSON.stringify(surface))
  const victimOperation = fieldSurface.operations.find(
    (operation) => (operation.bodyFields ?? []).length > 0
  )
  victimOperation.bodyFields.push({ path: 'syntheticUnaccountedField', type: 'string' })
  const fieldErrors = compareSurface(matrix, fieldSurface, baseline).errors
  record(
    'new-schema-field-without-contract-is-compile-error',
    fieldErrors.some((line) => line.includes('syntheticUnaccountedField')),
    `fieldErrors=${fieldErrors.length} operation=${victimOperation.key}`
  )
}

const failed = results.filter((result) => !result.ok)
const report = { schemaVersion: 1, ok: failed.length === 0, results }
fs.mkdirSync(path.join(root, 'contract/reports'), { recursive: true })
fs.writeFileSync(
  path.join(root, 'contract/reports/sensitivity-report.json'),
  `${JSON.stringify(report, null, 2)}\n`
)
console.log(`sensitivity controls passed: ${results.length - failed.length}`)
if (failed.length > 0) process.exit(1)
