import test from 'node:test'
import assert from 'node:assert/strict'
import { surfaceGapContext, validateSurfaceGapBaseline } from '../lib/surface-gaps.mjs'

function context(overrides = {}) {
  return {
    routeKeys: new Set(['GET /api/v1/example']),
    catalogApiKeys: new Set(['GET /api/v1/example']),
    resourceIds: new Set(),
    generatedResourceIds: new Set(),
    testDefinitionResourceIds: new Set(),
    fileText: (file) =>
      file === 'docs/example.md' ? 'intentional API-only operator automation' : null,
    ...overrides,
  }
}

function baseline(entry, coverage = {}) {
  const key = entry.kind === 'orphan-route' ? entry.operation : entry.resource
  return {
    schemaVersion: 1,
    coverage: {
      orphanRoutes: entry.kind === 'orphan-route' ? [key] : [],
      emptyResources: entry.kind === 'empty-resource' ? [key] : [],
      ...coverage,
    },
    entries: [entry],
  }
}

const intentional = {
  kind: 'orphan-route',
  operation: 'GET /api/v1/example',
  decision: 'intentional',
  client: 'operator automation',
  reason: 'This route is deliberately restricted to documented operator automation.',
  evidence: [{ file: 'docs/example.md', text: 'intentional API-only operator automation' }],
}

test('accepts an intentional API-only route with exact documentation evidence', () => {
  assert.deepEqual(validateSurfaceGapBaseline(baseline(intentional), context()), [])
})

test('rejects gap as a decision even when otherwise well formed', () => {
  const errors = validateSurfaceGapBaseline(
    baseline({ ...intentional, decision: 'gap' }),
    context()
  )
  assert.ok(errors.some((error) => error.includes('gap is unresolved')))
})

test('requires every covered item to have exactly one decision', () => {
  const audit = baseline(intentional, {
    orphanRoutes: ['GET /api/v1/example', 'POST /api/v1/other'],
  })
  const errors = validateSurfaceGapBaseline(audit, context())
  assert.ok(
    errors.some((error) => error.includes('POST /api/v1/other: missing exactly-one decision'))
  )

  const duplicate = {
    ...baseline(intentional),
    entries: [intentional, intentional],
  }
  assert.ok(
    validateSurfaceGapBaseline(duplicate, context()).some((error) =>
      error.includes('duplicate decision')
    )
  )
})

test('requires exact evidence in an existing repository file', () => {
  const missingFile = validateSurfaceGapBaseline(
    baseline({
      ...intentional,
      evidence: [{ file: 'docs/missing.md', text: 'intentional API-only operator automation' }],
    }),
    context()
  )
  assert.ok(missingFile.some((error) => error.includes('missing file docs/missing.md')))

  const wrongText = validateSurfaceGapBaseline(
    baseline({
      ...intentional,
      evidence: [{ file: 'docs/example.md', text: 'different evidence' }],
    }),
    context()
  )
  assert.ok(wrongText.some((error) => error.includes('exact evidence snippet not found')))
})

test('consumer decisions require the route to remain implemented and owned', () => {
  const consumer = {
    ...intentional,
    decision: 'consumer',
    evidence: [{ file: 'docs/example.md', text: 'intentional API-only operator automation' }],
  }
  const errors = validateSurfaceGapBaseline(
    baseline(consumer),
    context({ routeKeys: new Set(), catalogApiKeys: new Set() })
  )
  assert.ok(errors.some((error) => error.includes('route no longer exists')))
  assert.ok(errors.some((error) => error.includes('lacks resource-catalog ownership')))
})

test('removed routes must leave the surface and resource ownership', () => {
  const removed = { ...intentional, decision: 'removed', evidence: undefined, client: undefined }
  const errors = validateSurfaceGapBaseline(baseline(removed), context())
  assert.ok(errors.some((error) => error.includes('removed route still exists')))
  assert.ok(errors.some((error) => error.includes('still has resource-catalog ownership')))
})

test('flags a newly catalogued empty resource without a reviewed decision', () => {
  const errors = validateSurfaceGapBaseline(
    baseline(intentional),
    context({ emptyResourceIds: new Set(['unreviewed']) })
  )
  assert.ok(
    errors.some((error) =>
      error.includes('unreviewed: empty resource has no reviewed surface-gap decision')
    )
  )
})

test('resource fact discovery treats inventory as capability evidence, not resource backing', () => {
  const facts = surfaceGapContext({
    surface: { routes: [] },
    resourcesCatalog: {
      resources: [
        {
          id: 'inventory-only',
          owner: 'inventory-only',
          api: [],
          bindings: [],
          runtime: [],
          inventory: ['capability'],
          runtimeSchemas: [],
        },
        {
          id: 'fully-empty',
          owner: 'fully-empty',
          api: [],
          bindings: [],
          runtime: [],
          inventory: [],
          runtimeSchemas: [],
        },
        {
          id: 'backed',
          owner: 'backed',
          api: [],
          bindings: ['KV'],
          runtime: [],
          inventory: [],
          runtimeSchemas: [],
        },
      ],
      testDefinitions: {},
    },
    generatedResources: { resources: [] },
    readRepositoryFile: () => null,
  })
  assert.deepEqual([...facts.emptyResourceIds].sort(), ['fully-empty', 'inventory-only'])
})

test('removed empty resources must leave the catalog, generated index and definition links', () => {
  const entry = {
    kind: 'empty-resource',
    resource: 'websockets',
    decision: 'removed',
    reason: 'The capability is intrinsic to workers rather than a managed resource.',
  }
  const errors = validateSurfaceGapBaseline(
    baseline(entry),
    context({
      resourceIds: new Set(['websockets']),
      generatedResourceIds: new Set(['websockets']),
      testDefinitionResourceIds: new Set(['websockets']),
    })
  )
  assert.ok(errors.some((error) => error.includes('still exists in the catalog')))
  assert.ok(errors.some((error) => error.includes('still exists in generated output')))
  assert.ok(errors.some((error) => error.includes('still linked from test definitions')))
})
