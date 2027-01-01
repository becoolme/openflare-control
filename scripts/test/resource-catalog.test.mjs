import test from 'node:test'
import assert from 'node:assert/strict'
import {
  compileResources,
  discoverRuntimeBindings,
  discoverRuntimeSchemas,
  discoverRuntimeSchemaSources,
  readDesiredModules,
} from '../../contract/lib/resources.mjs'

const endpoint = 'GET /api/v1/cells/{cellId}/d1/databases/{databaseId}/stats'
function fixture() {
  return {
    catalog: {
      schemaVersion: 1,
      resources: [
        {
          id: 'd1',
          owner: 'storage',
          api: [endpoint],
          bindings: ['D1'],
          runtime: ['D1'],
          runtimeSchemas: ['TenantDesired'],
          inventory: ['d1'],
        },
      ],
      testDefinitions: { control: { 'd1-tests': ['d1'] }, runtime: { 'd1-serde': ['d1'] } },
    },
    surface: {
      routes: [{ method: 'GET', path: endpoint.slice(4) }],
      bindings: [{ type: 'D1' }],
      operations: [{ key: endpoint }],
    },
    runtimeBindings: [{ variant: 'D1', schema: 'D1Binding' }],
    runtimeSchemas: ['D1Binding', 'TenantDesired'],
    inventory: [{ id: 'd1' }],
    matrix: {
      definitions: [
        { id: 'd1-tests', file: 'd1.json', scenarios: [{ id: 'read', binding: 'd1' }] },
      ],
      cases: [
        { id: 'd1.name.omit', bindingType: 'D1' },
        { id: 'd1.read', binding: 'd1' },
      ],
    },
    runtimeDefinitions: [{ id: 'd1-serde', file: 'd1-serde.json' }],
    metrics: [
      {
        key: endpoint,
        source: 'stats.ts',
        fields: [{ path: 'sizeBytes', status: 'covered-real', coveredBy: 'd1.actual' }],
      },
    ],
    metricScenarios: [
      { id: 'd1.actual', assertions: [{ endpoint: 'd1Stats', path: 'sizeBytes' }] },
    ],
  }
}

test('catalog resolves schema, runtime, metric and test references deterministically', () => {
  const input = fixture()
  const result = compileResources(input)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result, compileResources(structuredClone(input)))
  const resource = result.index.resources[0]
  assert.equal(
    resource.runtime[0].schema,
    'openflare:snapshot-protocol/src/compute_desired.rs#D1Binding'
  )
  assert.equal(resource.metrics[0].fields[0].coveredBy, 'd1.actual')
  assert.deepEqual(resource.bindingScenarios, ['d1.read'])
  assert.equal(resource.testDefinitions.length, 2)
  assert.equal(result.cases[0].id, 'resource.d1.references')
})

for (const [name, mutate, expected] of [
  [
    'new API',
    (i) => i.surface.routes.push({ method: 'POST', path: '/api/v1/new' }),
    'unowned api: POST /api/v1/new',
  ],
  ['new binding', (i) => i.surface.bindings.push({ type: 'NEW' }), 'unowned bindings: NEW'],
  [
    'new Runtime variant',
    (i) => i.runtimeBindings.push({ variant: 'New', schema: 'NewBinding' }),
    'unowned runtime: New',
  ],
  [
    'new Runtime schema',
    (i) => i.runtimeSchemas.push('NewDesired'),
    'unowned runtimeSchemas: NewDesired',
  ],
  ['new inventory family', (i) => i.inventory.push({ id: 'new' }), 'unowned inventory: new'],
  [
    'new Control definition',
    (i) => i.matrix.definitions.push({ id: 'new' }),
    'unowned control test definition: new',
  ],
  [
    'new Runtime definition',
    (i) => i.runtimeDefinitions.push({ id: 'new' }),
    'unowned runtime test definition: new',
  ],
  [
    'removed API',
    (i) => {
      i.surface.routes = []
    },
    'dangling api reference',
  ],
  [
    'renamed Runtime schema',
    (i) => {
      i.catalog.resources[0].runtimeSchemas = ['Renamed']
    },
    'dangling runtimeSchemas reference',
  ],
  [
    'duplicate ownership',
    (i) => i.catalog.resources.push({ ...structuredClone(i.catalog.resources[0]), id: 'other' }),
    'duplicate api ownership',
  ],
  [
    'duplicate resource',
    (i) => i.catalog.resources.push(structuredClone(i.catalog.resources[0])),
    'duplicate resource',
  ],
  [
    'copied field definition',
    (i) => {
      i.catalog.resources[0].fields = { max: 100 }
    },
    'reference schemas instead of copying fields',
  ],
  [
    'dangling test resource',
    (i) => {
      i.catalog.testDefinitions.control['d1-tests'] = ['missing']
    },
    'unknown resource missing',
  ],
  [
    'dangling test definition',
    (i) => {
      i.catalog.testDefinitions.control.old = ['d1']
    },
    'dangling control test definition: old',
  ],
  [
    'unlinked binding scenario',
    (i) => {
      i.catalog.testDefinitions.control['d1-tests'] = []
    },
    'unowned control test definition',
  ],
  [
    'unknown metric scenario',
    (i) => {
      i.metrics[0].fields[0].coveredBy = 'missing'
    },
    'dangling metric scenario',
  ],
  [
    'unknown endpoint alias',
    (i) => {
      i.metricScenarios[0].assertions[0].endpoint = 'missing'
    },
    'unknown metric endpoint missing',
  ],
  [
    'orphan metric endpoint',
    (i) => {
      i.metrics[0].key = 'GET /api/v1/new/stats'
    },
    'metric endpoint lacks API resource',
  ],
  [
    'orphan metric scenario',
    (i) => i.metricScenarios.push({ id: 'orphan', assertions: [] }),
    'unlinked metric scenario: orphan',
  ],
]) {
  test(`rejects ${name}`, () => {
    const input = fixture()
    mutate(input)
    assert.ok(
      compileResources(input).errors.some((e) => e.includes(expected)),
      expected
    )
  })
}

test('new fields/cases and metric assertions are projected without catalog changes', () => {
  const input = fixture()
  const catalogBefore = JSON.stringify(input.catalog)
  input.matrix.cases.push({ id: 'd1.newField.null', bindingType: 'D1' })
  input.metrics[0].fields.push({ path: 'newMetric', status: 'legacy-gap' })
  // A supplementary scenario can cover the same endpoint without owning a field.
  input.metricScenarios.push({
    id: 'd1.supplementary',
    assertions: [{ endpoint: 'd1Stats', path: 'newMetric' }],
  })
  const result = compileResources(input)
  assert.deepEqual(result.errors, [])
  assert.ok(result.index.resources[0].parserCases.includes('d1.newField.null'))
  assert.ok(result.index.resources[0].metrics[0].scenarios.includes('d1.supplementary'))
  assert.equal(result.index.resources[0].metrics[0].fields[1].path, 'newMetric')
  assert.equal(JSON.stringify(input.catalog), catalogBefore)
})

test('Runtime variant discovery ignores comment braces and fails closed on new syntax', () => {
  assert.deepEqual(
    discoverRuntimeBindings('pub enum BindingDesired {\n /// {type: d1}\n D1(D1Binding),\n}'),
    [{ variant: 'D1', schema: 'D1Binding' }]
  )
  assert.throws(
    () => discoverRuntimeBindings('pub enum BindingDesired { New { id: String }, }'),
    /unsupported BindingDesired syntax/
  )
  assert.throws(() => discoverRuntimeBindings(''), /BindingDesired enum missing/)
})

test('conformance cases and Runtime payload schemas must resolve', () => {
  const input = fixture()
  input.conformance = [{ id: 'basic', binding: 'd1', source: 'case.json', steps: [{}] }]
  input.inventory[0].smoke = { state: 'covered', cases: ['basic'] }
  assert.deepEqual(compileResources(input).errors, [])
  assert.equal(compileResources(input).index.resources[0].conformance[0].steps, 1)
  input.conformance[0].binding = 'new'
  assert.ok(compileResources(input).errors.some((e) => e.includes('unknown binding new')))
  assert.ok(
    compileResources(input).errors.some((e) => e.includes('dangling conformance case basic'))
  )
  input.runtimeSchemas = ['TenantDesired']
  assert.ok(compileResources(input).errors.some((e) => e.includes('missing schema D1Binding')))
})

test('Runtime struct discovery includes generic, tuple and unit declarations', () => {
  assert.deepEqual(
    discoverRuntimeSchemas(
      'pub struct New<T> { value: T }\npub struct Tuple(String);\npub struct Unit;'
    ),
    ['New', 'Tuple', 'Unit']
  )
})

test('Runtime discovery reads compute_desired submodules but not its tests', () => {
  const modules = {
    compute_desired: [
      'mod bindings;',
      'mod tests;',
      'mod boundary_tests;',
      'pub use bindings::{AiBinding, MAX_DELAY};',
      'pub struct ComputeDesired {}',
    ].join('\n'),
    'compute_desired/bindings': [
      'pub struct AiBinding {}',
      'pub struct Private {}',
      'pub enum BindingDesired {',
      '    Ai(AiBinding),',
      '}',
    ].join('\n'),
  }
  const readModule = (name) => {
    if (!(name in modules)) throw new Error(`unexpected module read: ${name}`)
    return modules[name]
  }
  assert.deepEqual(
    readDesiredModules(readModule).map(([name]) => name),
    ['compute_desired', 'compute_desired/bindings']
  )
  assert.deepEqual(
    [...discoverRuntimeSchemaSources(readModule)],
    [
      ['ComputeDesired', 'snapshot-protocol/src/compute_desired.rs'],
      ['AiBinding', 'snapshot-protocol/src/compute_desired/bindings.rs'],
    ]
  )
  assert.deepEqual(
    discoverRuntimeBindings(
      readDesiredModules(readModule)
        .map(([, source]) => source)
        .join('\n')
    ),
    [{ variant: 'Ai', schema: 'AiBinding' }]
  )
})

test('Runtime struct discovery follows payload re-exports to their declaring module', () => {
  const modules = {
    compute_desired: [
      'pub use crate::split::SplitDesired;',
      'pub use crate::extra::{ExtraBinding, EXTRA_LIMIT};',
      'use crate::private::Hidden;',
      'pub struct ComputeDesired {}',
    ].join('\n'),
    split: 'pub struct SplitDesired {}\npub struct NotReExported {}',
    extra: 'pub struct ExtraBinding {}\npub const EXTRA_LIMIT: usize = 1;',
  }
  const sources = discoverRuntimeSchemaSources((name) => modules[name])
  assert.deepEqual(
    [...sources],
    [
      ['ComputeDesired', 'snapshot-protocol/src/compute_desired.rs'],
      ['SplitDesired', 'snapshot-protocol/src/split.rs'],
      ['ExtraBinding', 'snapshot-protocol/src/extra.rs'],
    ]
  )

  const input = fixture()
  input.runtimeSchemaSources = new Map([['D1Binding', 'snapshot-protocol/src/d1_binding.rs']])
  assert.equal(
    compileResources(input).index.resources[0].runtime[0].schema,
    'openflare:snapshot-protocol/src/d1_binding.rs#D1Binding'
  )
})
