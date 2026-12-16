import test from 'node:test'
import assert from 'node:assert/strict'
import { checkMetricObligations } from '../lib/metric-obligations.mjs'
const inventory = {
  endpoints: [{ key: 'GET /stats', fields: [{ path: 'requests', status: 'legacy-gap' }] }],
}
const scenarios = [
  { id: 'fixture', assertions: [{ endpoint: 'stats', path: 'requests', proof: 'event' }] },
]
const aliases = { stats: 'GET /stats' }
test('new public metric fields cannot enter the inventory without executable definitions', () => {
  assert.deepEqual(checkMetricObligations(inventory, scenarios, aliases), [])
  const changed = structuredClone(inventory)
  changed.endpoints[0].fields.push({ path: 'newField' })
  assert.match(
    checkMetricObligations(changed, scenarios, aliases).join('\n'),
    /no executable obligation/
  )
  assert.match(
    checkMetricObligations(inventory, [], aliases).join('\n'),
    /no executable obligation/
  )
})
test('unknown fields, unrelated aliases, missing proofs and runtime-gap inflation fail closed', () => {
  for (const a of [
    { endpoint: 'unknown', path: 'requests', proof: 'event' },
    { endpoint: 'stats', path: 'missing', proof: 'event' },
    { endpoint: 'stats', path: 'unrelated', inventoryPath: 'requests', proof: 'event' },
    { endpoint: 'stats', path: 'requests' },
  ])
    assert.ok(checkMetricObligations(inventory, [{ id: 'bad', assertions: [a] }], aliases).length)
  const gap = structuredClone(inventory)
  gap.endpoints[0].fields[0].status = 'runtime-gap'
  assert.match(checkMetricObligations(gap, scenarios, aliases).join('\n'), /cannot claim event/)
})

test('coverage index cannot claim a different assertion than the executable recipe', () => {
  const assertion = { endpoint: 'stats', path: 'requests', op: 'equal', value: 1, proof: 'event' }
  const scenario = {
    id: 'live',
    fixture: 'live-recipe',
    assertions: [assertion],
    recipe: [{ op: 'metric', endpoint: 'stats', assertions: [{ ...assertion, value: 2 }] }],
  }
  assert.match(checkMetricObligations(inventory, [scenario], aliases).join('\n'), /index differs/)
})
