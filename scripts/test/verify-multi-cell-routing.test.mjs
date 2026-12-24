import assert from 'node:assert/strict'
import test from 'node:test'
import { isDeadUpstream } from '../verify-multi-cell-routing.mjs'

const DEAD = 'cell-router: upstream unavailable\n'

test('isDeadUpstream accepts the fixed body cell-router sends for a dead endpoint', () => {
  assert.equal(isDeadUpstream({ status: 502, body: DEAD }), true)
  assert.equal(isDeadUpstream({ status: 503, body: DEAD, headers: { 'retry-after': '1' } }), true)
})

test('isDeadUpstream keeps a dead upstream distinct from every other answer', () => {
  // An expired hold always carries Retry-After.
  assert.equal(isDeadUpstream({ status: 503, body: DEAD, headers: {} }), false)
  // The unwired cell has its own body.
  assert.equal(
    isDeadUpstream({
      status: 503,
      body: 'cell-router: no endpoint registered for this host\n',
      headers: { 'retry-after': '1' },
    }),
    false
  )
  // Fallback cell, idle timeout, a served response, and bodies that leak detail.
  assert.equal(isDeadUpstream({ status: 404, body: 'unknown worker' }), false)
  assert.equal(isDeadUpstream({ status: 504, body: DEAD }), false)
  assert.equal(isDeadUpstream({ status: 200, body: 'ok' }), false)
  assert.equal(
    isDeadUpstream({ status: 502, body: 'cell-router: upstream of-host:9999 unreachable\n' }),
    false
  )
})
