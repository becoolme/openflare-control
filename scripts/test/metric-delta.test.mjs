import assert from 'node:assert/strict'
import test from 'node:test'
import { metricField, assertMetricDelta, metricCounter } from '../lib/metric-delta.mjs'
test('metric deltas reject stale, dropped, duplicated and misattributed events', () => {
  assertMetricDelta(17, 7, 10, 'requests')
  for (const current of [7, 16, 18, undefined, NaN, '17'])
    assert.throws(() => assertMetricDelta(current, 7, 10, 'requests'))
  const body = {
    workers: [
      { workerId: 'foreign', requests: 100 },
      { workerId: 'own', requests: 17 },
    ],
  }
  assert.equal(metricField(body, 'workers[].requests', 'own'), 17)
  assert.equal(metricField(body, 'workers[].requests', 'absent'), undefined)
  assert.throws(() =>
    assertMetricDelta(metricField(body, 'workers[].requests', 'absent'), 7, 10, 'requests')
  )
})

test('counter types distinguish numeric runtime metrics from canonical usage decimal text', () => {
  assert.equal(metricCounter(10), 10)
  assert.equal(metricCounter('10', true), 10)
  assert.throws(() => metricCounter('10'))
  for (const value of ['1e1', ' 10', '', '01', -1, null, NaN, Infinity])
    assert.throws(() => metricCounter(value, true))
})
