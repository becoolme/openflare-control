import test from 'node:test'
import assert from 'node:assert/strict'
import { assertRecipe, resolveRecipe } from '../lib/live-recipes.mjs'
test('live recipe assertions reject wrong observations, missing rows and malformed numbers', () => {
  assertRecipe({ rows: [{ n: 42 }] }, [{ path: 'rows.0.n', value: 42 }])
  for (const body of [{ rows: [{ n: 41 }] }, { rows: [] }, {}])
    assert.throws(() => assertRecipe(body, [{ path: 'rows.0.n', value: 42 }]))
  for (const v of [NaN, '42', null, undefined])
    assert.throws(() => assertRecipe({ n: v }, [{ path: 'n', op: 'gte', value: 1 }]))
  assert.throws(() => assertRecipe({}, []))
  assert.throws(() => assertRecipe({}, [{ op: 'unknown' }]))
})
test('references preserve types and fail on missing provisioned resources', () => {
  assert.deepEqual(
    resolveRecipe(
      { id: { $ref: 'resource.id' }, name: '{{team}}-test' },
      { resource: { id: 42 }, team: 't' }
    ),
    { id: 42, name: 't-test' }
  )
  assert.throws(() => resolveRecipe({ $ref: 'resource.id' }, {}))
  assert.throws(() => resolveRecipe('{{missing}}', {}))
})

test('expanded array field paths do not invent rows for empty/missing series', async () => {
  const { recipeValues } = await import('../lib/live-recipes.mjs')
  assert.deepEqual(recipeValues({ instances: [] }, 'instances[].id'), [])
  assert.deepEqual(recipeValues({}, 'instances[].id'), [])
  assert.deepEqual(recipeValues({ instances: [{ id: 'a' }, { id: 'b' }] }, 'instances[].id'), [
    'a',
    'b',
  ])
})

test('recipe generation rejects empty, unknown, duplicate and mutating polling plans', async () => {
  const { validateLiveRecipe } = await import('../lib/live-recipes.mjs')
  for (const recipe of [
    [],
    [{ id: 'a', op: 'unknown' }],
    [
      { id: 'a', op: 'worker' },
      { id: 'a', op: 'worker' },
    ],
    [{ id: 'a', op: 'api', method: 'POST', wait: true }],
    [{ id: 'a', op: 'request' }],
  ])
    assert.throws(() => validateLiveRecipe({ recipe }))
})

test('SMTP assertion decodes the actual MIME wire and rejects wrong or invalid payloads', () => {
  const mime = (text) =>
    'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
    Buffer.from(text).toString('base64')
  assertRecipe({ body: mime('matrix 中文') }, [
    { path: 'body', op: 'mimeText', value: 'matrix 中文' },
  ])
  for (const body of [mime('different'), mime('matrix 中文') + '!', 'matrix 中文'])
    assert.throws(() =>
      assertRecipe({ body }, [{ path: 'body', op: 'mimeText', value: 'matrix 中文' }])
    )
})

test('all checked-in binding and metric recipes use registered operations and assertions', async () => {
  const { readFileSync } = await import('node:fs')
  const { validateLiveRecipe } = await import('../lib/live-recipes.mjs')
  for (const file of [
    '../../contract/definitions/extended-binding-smokes.v1.json',
    '../../contract/metric-scenarios.v1.json',
  ])
    for (const scenario of JSON.parse(readFileSync(new URL(file, import.meta.url))).scenarios)
      if (scenario.recipe) validateLiveRecipe(scenario)
})

test('sample assertions require real finite values and never count chart null padding', async () => {
  const { observedMetricValues } = await import('../lib/live-recipes.mjs')
  const a = { path: 'series[].points[].v', samples: 'observed' }
  assert.deepEqual(observedMetricValues([null, 0, 42], a), [0, 42])
  for (const values of [[], [null, null]]) assert.throws(() => observedMetricValues(values, a))
  for (const v of observedMetricValues([undefined, NaN, '42'], a))
    assert.throws(() => assertRecipe({ v }, [{ path: 'v', op: 'gte', value: 0 }]))
  assert.throws(() => observedMetricValues([1], { path: 'unrelated', samples: 'observed' }))
})

test('restart recipes cannot target unrelated services or poll a mutation', async () => {
  const { validateLiveRecipe } = await import('../lib/live-recipes.mjs')
  validateLiveRecipe({ recipe: [{ id: 'restart-sql', op: 'restart', services: ['of-sql'] }] })
  for (const services of [[], ['plane'], ['of-host'], ['of-sql', 'plane'], ['of-sql', 'of-sql']])
    assert.throws(() =>
      validateLiveRecipe({ recipe: [{ id: 'restart', op: 'restart', services }] })
    )
  assert.throws(() =>
    validateLiveRecipe({
      recipe: [{ id: 'restart', op: 'restart', services: ['of-sql'], wait: true }],
    })
  )
})

test('post-restart evidence rejects cached, missing and invalid source timestamps', async () => {
  const { assertFreshMetric } = await import('../lib/live-recipes.mjs')
  const boundary = Date.parse('2026-12-07T01:00:00.000Z')
  assertFreshMetric({ sampledAt: '2026-12-07T01:00:00.001Z' }, boundary)
  for (const sampledAt of [
    undefined,
    null,
    0,
    'invalid',
    '2026-12-07T00:59:59Z',
    '2026-12-07T01:00:00.000Z',
  ])
    assert.throws(() => assertFreshMetric({ sampledAt }, boundary))
  for (const invalid of [undefined, null, '1', NaN, Infinity, 0, -1])
    assert.throws(() => assertFreshMetric({ sampledAt: '2026-12-07T01:00:00.001Z' }, invalid))
})
