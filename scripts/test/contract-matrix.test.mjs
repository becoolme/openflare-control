import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  generateMatrix,
  loadDefinitions,
  renderPlan,
  sha256,
  stripMatrixDigests,
  verifyPairwiseCoverage,
} from '../../contract/lib/matrix.mjs'
import { generateDerivedZodOperationCases } from '../../contract/lib/derivedParser.mjs'
import { validateReport } from '../../contract/lib/report.mjs'
import { compareSurface, loadBaseline, loadSurface } from '../../contract/lib/surface.mjs'

const root = process.cwd()

test('matrix generation is deterministic and byte stable', () => {
  const a = generateMatrix(root)
  const b = generateMatrix(root)
  assert.equal(renderPlan(a), renderPlan(b))
  assert.equal(a.planDigest, b.planDigest)
  assert.match(a.planDigest, /^[0-9a-f]{64}$/)
})

test('stable plan rendering omits volatile digests but preserves the logical plan digest', () => {
  const matrix = generateMatrix(root)
  const rendered = renderPlan(matrix)
  const lines = rendered.split('\n')
  assert.ok(lines.length > matrix.cases.length, 'stable plan must be line-oriented')
  const casesStart = lines.indexOf('  "cases": [')
  assert.match(lines[casesStart + 1], /^ {4}\{.*\},$/, 'each generated case must be one line')
  const definitionsStart = lines.indexOf('  "definitions": [')
  assert.equal(lines[definitionsStart + 1], '    {', 'definitions must stay mergeable')
  assert.ok(!rendered.includes('"planDigest"'))
  assert.ok(!rendered.includes('"definitionsDigest"'))
  const parsed = JSON.parse(rendered)
  assert.equal(sha256(parsed), matrix.planDigest)
})

test('committed generated artifacts omit whole-run volatile summaries', () => {
  const plan = JSON.parse(readFileSync(path.join(root, 'contract/generated/plan.json'), 'utf8'))
  assert.equal(plan.planDigest, undefined)
  assert.equal(plan.definitionsDigest, undefined)
  assert.equal(plan.derivedParser.generatedCases, undefined)
  const securityScope = JSON.parse(
    readFileSync(path.join(root, 'contract/generated/security-scope.json'), 'utf8')
  )
  assert.equal(securityScope.scopedTeamRouteCount, undefined)
  const coverage = readFileSync(path.join(root, 'contract/generated/coverage.md'), 'utf8')
  assert.doesNotMatch(coverage, /digest:/i)
})

test('unrelated generated plan insertions merge without conflicts', () => {
  const base = {
    schemaVersion: 1,
    definitions: [
      { id: 'alpha', owner: 'test', entries: [] },
      { id: 'mike', owner: 'test', entries: [] },
      { id: 'zulu', owner: 'test', entries: [] },
    ],
    operations: [
      { id: 'alpha.operation', method: 'GET', path: '/alpha' },
      { id: 'mike.operation', method: 'GET', path: '/mike' },
      { id: 'zulu.operation', method: 'GET', path: '/zulu' },
    ],
    pairwise: [],
    derivedParser: { deferred: [] },
    cases: [
      { id: 'alpha.case', layer: 'structure' },
      { id: 'mike.case', layer: 'structure' },
      { id: 'zulu.case', layer: 'structure' },
    ],
    definitionsDigest: '0'.repeat(64),
    planDigest: '0'.repeat(64),
  }
  const ours = structuredClone(base)
  ours.definitions.splice(1, 0, { id: 'bravo', owner: 'test', entries: [] })
  ours.operations.splice(1, 0, { id: 'bravo.operation', method: 'GET', path: '/bravo' })
  ours.cases.splice(1, 0, { id: 'bravo.case', layer: 'structure' })
  const theirs = structuredClone(base)
  theirs.definitions.splice(2, 0, { id: 'yankee', owner: 'test', entries: [] })
  theirs.operations.splice(2, 0, { id: 'yankee.operation', method: 'GET', path: '/yankee' })
  theirs.cases.splice(2, 0, { id: 'yankee.case', layer: 'structure' })

  const temp = mkdtempSync(path.join(tmpdir(), 'contract-matrix-merge-'))
  try {
    const files = {
      base: renderPlan(base),
      ours: renderPlan(ours),
      theirs: renderPlan(theirs),
    }
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(path.join(temp, name), content)
    }
    const merged = spawnSync(
      'git',
      [
        'merge-file',
        '-p',
        path.join(temp, 'ours'),
        path.join(temp, 'base'),
        path.join(temp, 'theirs'),
      ],
      { encoding: 'utf8' }
    )
    assert.equal(merged.status, 0, merged.stderr || merged.stdout)
    assert.ok(!merged.stdout.includes('<<<<<<<'))
    const expected = structuredClone(base)
    expected.definitions.splice(1, 0, { id: 'bravo', owner: 'test', entries: [] })
    expected.definitions.splice(3, 0, { id: 'yankee', owner: 'test', entries: [] })
    expected.operations.splice(1, 0, { id: 'bravo.operation', method: 'GET', path: '/bravo' })
    expected.operations.splice(3, 0, { id: 'yankee.operation', method: 'GET', path: '/yankee' })
    expected.cases.splice(1, 0, { id: 'bravo.case', layer: 'structure' })
    expected.cases.splice(3, 0, { id: 'yankee.case', layer: 'structure' })
    assert.equal(merged.stdout, renderPlan(expected))
    const plan = JSON.parse(merged.stdout)
    assert.deepEqual(
      plan.cases.map((testCase) => testCase.id),
      ['alpha.case', 'bravo.case', 'mike.case', 'yankee.case', 'zulu.case']
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('queue delay expands the fixed acceptance inputs across all four entries', () => {
  const matrix = generateMatrix(root)
  const entries = [
    'binding.queue.deliveryDelaySeconds',
    'git-deploy.queue.deliveryDelaySeconds',
    'queue.create.deliveryDelaySeconds',
    'queue.patch.deliveryDelaySeconds',
  ]
  for (const entry of entries) {
    const cases = matrix.cases.filter((testCase) => testCase.entryId === entry)
    assert.equal(cases.length, 10, entry)
    for (const suffix of [
      'omit',
      'null',
      'min',
      'min-plus-one',
      'max-minus-one',
      'max',
      'below-min',
      'above-max',
      'fraction',
      'string-min',
    ]) {
      assert.ok(
        cases.some((testCase) => testCase.id === `${entry}.${suffix}`),
        `${entry}.${suffix}`
      )
    }
  }
  assert.equal(matrix.cases.filter((testCase) => entries.includes(testCase.entryId)).length, 40)
})

test('entry-specific omit and null semantics are preserved', () => {
  const matrix = generateMatrix(root)
  const byId = new Map(matrix.cases.map((testCase) => [testCase.id, testCase]))
  assert.equal(byId.get('binding.queue.deliveryDelaySeconds.null').expect.presence, 'keep-null')
  assert.equal(byId.get('git-deploy.queue.deliveryDelaySeconds.null').expect.presence, 'absent')
  assert.equal(byId.get('queue.create.deliveryDelaySeconds.omit').expect.presence, 'store-null')
  assert.equal(byId.get('queue.create.deliveryDelaySeconds.null').expect.outcome, 'reject')
  assert.equal(byId.get('queue.patch.deliveryDelaySeconds.omit').expect.outcome, 'reject')
})

test('independent pairwise checker covers every pair and required triples', () => {
  const matrix = generateMatrix(root)
  const item = matrix.pairwise.find(
    (candidate) => candidate.modelId === 'queue.message.content-encoding'
  )
  const model = matrix.definitions
    .flatMap((definition) => definition.pairwiseModels ?? [])
    .find((candidate) => candidate.id === item.modelId)
  const cases = matrix.cases.filter((testCase) => testCase.modelId === item.modelId)
  const verified = verifyPairwiseCoverage(model, cases)
  assert.equal(verified.ok, true)
  assert.equal(verified.coveredPairs, verified.requiredPairs)
  assert.ok(verified.requiredPairs > 0)
})

test('pairwise checker detects a removed necessary value pair', () => {
  const matrix = generateMatrix(root)
  const model = matrix.definitions
    .flatMap((definition) => definition.pairwiseModels ?? [])
    .find((candidate) => candidate.id === 'queue.message.content-encoding')
  const cases = matrix.cases.filter((testCase) => testCase.modelId === model.id)
  const removed = cases.find(
    (testCase) =>
      testCase.values.contentType === 'bytes' &&
      testCase.values.encoding === 'base64' &&
      testCase.values.bodyKind === 'base64Invalid'
  )
  assert.ok(removed)
  const mutated = cases.filter((testCase) => testCase.id !== removed.id)
  const verified = verifyPairwiseCoverage(model, mutated)
  assert.equal(verified.ok, false)
  assert.ok(verified.missingPairs.length > 0 || verified.triplesMissing.length > 0)
})

test('definition loading fails closed when definitions are absent or inconsistent', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'contract-matrix-missing-'))
  try {
    mkdirSync(path.join(temp, 'contract/definitions'), { recursive: true })
    assert.throws(() => loadDefinitions(temp), /no contract definitions/)
    copyFileSync(
      path.join(root, 'contract/definitions/queue-message.v1.json'),
      path.join(temp, 'contract/definitions/queue-message.v1.json')
    )
    writeFileSync(
      path.join(temp, 'contract/definitions/broken.v1.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'broken',
        owner: 'test',
        entries: [
          {
            id: 'broken.entry',
            adapter: 'none',
            domain: 'missing',
            path: 'x',
            basis: { kind: 'status-quo' },
            owner: 'test',
          },
        ],
      })
    )
    assert.throws(() => loadDefinitions(temp), /unknown domain/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('definition mutations change the deterministic digests', () => {
  const matrix = generateMatrix(root)
  const mutated = structuredClone(stripMatrixDigests(matrix))
  mutated.definitions.find((definition) => definition.id === 'queue-delay').domains[
    'queue.delay-seconds'
  ].max = 86399
  assert.notEqual(sha256(mutated), matrix.planDigest)
  assert.notEqual(sha256(mutated.definitions), matrix.definitionsDigest)
})

test('report validation never converts missing or skipped required cases into passes', () => {
  const matrix = generateMatrix(root)
  const structure = matrix.cases.find((testCase) => testCase.layer === 'structure')
  const empty = validateReport(matrix, { results: [] }, { layer: 'structure' })
  assert.equal(empty.ok, false)
  assert.ok(empty.missing.includes(structure.id))
  const skipped = validateReport(
    matrix,
    { results: [{ caseId: structure.id, status: 'skipped' }] },
    { layer: 'structure' }
  )
  assert.equal(skipped.ok, false)
  assert.ok(skipped.skipped.includes(structure.id))
})

test('derived Zod parser cases are generated from the approved snapshot with negative controls', () => {
  const matrix = generateMatrix(root)
  const derived = matrix.cases.filter((testCase) => testCase.kind === 'derived-parser-input')
  assert.ok(derived.length >= 400, `expected broad derived binding coverage, got ${derived.length}`)
  const byId = new Map(derived.map((testCase) => [testCase.id, testCase]))
  for (const id of [
    'derived.binding.QUEUE.deliveryDelaySeconds.below-min',
    'derived.binding.QUEUE.deliveryDelaySeconds.above-max',
    'derived.binding.QUEUE.deliveryDelaySeconds.null',
    'derived.binding.VECTORIZE.dimensions.above-max',
    'derived.binding.SERVICE.entrypoint.null',
  ]) {
    assert.ok(byId.has(id), `missing ${id}`)
  }
  assert.equal(
    byId.get('derived.binding.QUEUE.deliveryDelaySeconds.below-min').expect.outcome,
    'reject'
  )
  assert.equal(
    byId.get('derived.binding.QUEUE.deliveryDelaySeconds.above-max').expect.outcome,
    'reject'
  )
  assert.equal(byId.get('derived.binding.QUEUE.deliveryDelaySeconds.null').expect.outcome, 'accept')
  const restoreOmit = byId.get(
    'derived.operation.POST_api_v1_backups_volumes_volumeId_backups_backupId_restore.body.applyMode.omit'
  )
  assert.match(restoreOmit.base.recipientPublicKey, /^age1[02-9ac-hj-np-z]{58}$/)
  const cliAuthLabel = byId.get(
    'derived.operation.POST_api_v1_cli_auth_approve.body.label.max-length'
  )
  assert.equal(cliAuthLabel.base.challenge, 'a'.repeat(43))
  const cliAuthVerifier = byId.get(
    'derived.operation.POST_api_v1_cli_auth_exchange.body.verifier.omit'
  )
  assert.equal(cliAuthVerifier.base.verifier, 'a'.repeat(43))
  const upgradeGeneration = byId.get(
    'derived.operation.POST_api_v1_cells_cellId_upgrade.body.ifStatus.generation.min'
  )
  assert.equal(upgradeGeneration.base.version, 'v1.0.0')
  assert.equal(upgradeGeneration.expect.outcome, 'accept')
  assert.ok(
    matrix.derivedParser.deferred.length < derived.length,
    'deferred parser obligations must stay a small explicit minority'
  )
})

function surfaceComparisonWith(mutate) {
  const matrix = generateMatrix(root)
  const surface = JSON.parse(JSON.stringify(loadSurface(root)))
  const baseline = loadBaseline(root)
  mutate(surface)
  return compareSurface(matrix, surface, baseline).errors
}

test('surface drift checker catches a newly added API route', () => {
  const errors = surfaceComparisonWith((surface) => {
    surface.routes.push({ method: 'GET', path: '/api/v1/contract-test-new-route' })
  })
  assert.ok(
    errors.some((error) =>
      error.includes('API route is unaccounted: GET /api/v1/contract-test-new-route')
    )
  )
})

test('surface drift checker catches a newly added binding variant and nested field', () => {
  const errors = surfaceComparisonWith((surface) => {
    surface.bindings.push({
      type: 'NEW_BINDING',
      fields: [
        {
          path: 'nested.newField',
          type: 'string',
          optional: false,
          nullable: false,
          defaulted: false,
        },
      ],
    })
    const operation = surface.operations.find(
      (item) => item.key === 'POST /api/v1/cells/{cellId}/queues'
    )
    operation.bodyFields.push({
      path: 'nested.newField',
      type: 'string',
      optional: true,
      nullable: false,
      defaulted: false,
    })
  })
  assert.ok(errors.some((error) => error.includes('binding variant is unaccounted: NEW_BINDING')))
  assert.ok(
    errors.some((error) =>
      error.includes('binding field is unaccounted: NEW_BINDING.nested.newField')
    )
  )
  assert.ok(
    errors.some((error) =>
      error.includes(
        'body schema field of POST /api/v1/cells/{cellId}/queues is unaccounted: nested.newField'
      )
    )
  )
})

test('shrink-only baseline reconciliation catches stale baseline entries', () => {
  const errors = surfaceComparisonWith((surface) => {
    const stale = 'DELETE /api/v1/api-keys/{id}'
    surface.routes = surface.routes.filter((route) => `${route.method} ${route.path}` !== stale)
  })
  assert.ok(
    errors.some((error) =>
      error.includes(
        'API route baseline entry is stale and must be removed: DELETE /api/v1/api-keys/{id}'
      )
    )
  )
})

test('fresh scan negative controls localize missed write, collection, and wrong bucket attribution', async () => {
  const { evaluateFreshStats } = await import('../../contract/lib/freshness.mjs')
  const actionMs = Date.parse('2026-01-01T00:00:00.000Z')
  const good = {
    sampledAt: '2026-01-01T00:00:03.000Z',
    stale: false,
    pending: false,
    truncated: false,
    error: null,
    objects: 1,
    sizeBytes: 3,
  }
  assert.equal(evaluateFreshStats(good, actionMs, { objects: 1, sizeBytes: 3 }).ok, true)
  const missedWrite = evaluateFreshStats({ ...good, objects: 0, sizeBytes: 0 }, actionMs, {
    objects: 1,
    sizeBytes: 3,
  })
  assert.equal(missedWrite.ok, false)
  assert.ok(missedWrite.reasons.some((reason) => reason.startsWith('objects-mismatch')))
  assert.ok(missedWrite.reasons.some((reason) => reason.startsWith('sizeBytes-mismatch')))
  const missedCollection = evaluateFreshStats(
    { ...good, sampledAt: '2026-01-01T00:00:01.000Z' },
    actionMs,
    { objects: 1, sizeBytes: 3 }
  )
  assert.equal(missedCollection.ok, false)
  assert.ok(missedCollection.reasons.some((reason) => reason.startsWith('stale-sample')))
  const wrongBucketA = evaluateFreshStats({ ...good, objects: 0, sizeBytes: 0 }, actionMs, {
    objects: 1,
    sizeBytes: 3,
  })
  const wrongBucketB = evaluateFreshStats(good, actionMs, { objects: 0, sizeBytes: 0 })
  assert.equal(wrongBucketA.ok, false)
  assert.equal(wrongBucketB.ok, false)
  assert.ok(wrongBucketA.reasons.some((reason) => reason.includes('expected=1,actual=0')))
  assert.ok(wrongBucketB.reasons.some((reason) => reason.includes('expected=0,actual=1')))
})

test('root union branch fields derive their boundaries from the approved schema', () => {
  const operation = {
    key: 'POST /api/v1/probe',
    bodyFields: [
      {
        path: '<root>',
        type: 'union',
        branches: [
          [
            {
              path: 'name',
              type: 'string',
              optional: false,
              nullable: false,
              defaulted: false,
              constraints: { minLength: 2, maxLength: 8 },
            },
          ],
        ],
      },
    ],
    queryFields: [],
  }
  const fixtures = [
    {
      operationKey: operation.key,
      part: 'body',
      deriveBranchFields: true,
      cases: [
        { label: 'valid', value: { name: 'ok' }, outcome: 'accept' },
        { label: 'missing', value: {}, outcome: 'reject' },
      ],
    },
  ]
  const cases = []
  generateDerivedZodOperationCases({ operations: [operation] }, cases, [], fixtures)
  assert.ok(
    cases.some(
      (c) => c.unionBranch === 0 && c.input.label === 'max-length' && c.input.value.length === 8
    )
  )
  operation.bodyFields[0].branches[0][0].constraints.maxLength = 9
  const changed = []
  generateDerivedZodOperationCases({ operations: [operation] }, changed, [], fixtures)
  assert.ok(
    changed.some(
      (c) => c.unionBranch === 0 && c.input.label === 'max-length' && c.input.value.length === 9
    )
  )
  assert.throws(
    () => generateDerivedZodOperationCases({ operations: [operation] }, [], [], []),
    /root union fixture missing/
  )
  assert.throws(
    () =>
      generateDerivedZodOperationCases(
        { operations: [operation] },
        [],
        [],
        [...fixtures, ...fixtures]
      ),
    /duplicate root union fixture/
  )
  assert.throws(
    () => generateDerivedZodOperationCases({ operations: [] }, [], [], fixtures),
    /dangling root union fixture/
  )
})

test('container raw/template/upload/github branches and CIDR pipeline use executable valid fixtures', () => {
  const matrix = generateMatrix(root)
  const operationKey = 'POST /api/v1/cells/{cellId}/teams/{teamId}/containers'
  const branches = matrix.cases.filter(
    (c) => c.operationKey === operationKey && c.unionBranch !== undefined
  )
  assert.deepEqual([...new Set(branches.map((c) => c.unionBranch))].sort(), [0, 1, 2, 3, 4])
  assert.ok(branches.length > 100, 'every branch must retain field-level parser cases')
  const cidr = matrix.cases.find(
    (c) =>
      c.operationKey?.endsWith('/public-ports') &&
      c.path === 'confirmOpenToInternet' &&
      c.input.label === 'omit'
  )
  assert.deepEqual(cidr.base.allowCidrs, ['198.51.100.0/24'])
  assert.equal(cidr.expect.outcome, 'accept')
})
