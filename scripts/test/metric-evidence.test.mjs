import assert from 'node:assert/strict'
import test from 'node:test'
import { collectMetricEvidence, metricEvidenceKey } from '../lib/metric-evidence.mjs'

const scenarios = [
  {
    id: 'queue',
    assertions: [
      { endpoint: 'stats', path: 'backlog', proof: 'event' },
      { endpoint: 'stats', path: 'queueId', proof: 'shape' },
    ],
  },
]
const expected = {
  sutRevision: 'runtime',
  harnessDigest: 'harness',
  runtimeSourcePatchSha256: 'patch',
}
function report() {
  return {
    final: true,
    provenance: { ...expected },
    results: [
      {
        id: 'queue',
        status: 'passed',
        checks: [
          { endpoint: 'stats', path: 'backlog', status: 'passed' },
          { endpoint: 'stats', path: 'queueId', status: 'passed' },
        ],
      },
    ],
  }
}
test('only explicitly observed event fields count as metric evidence', () => {
  assert.deepEqual(
    [...collectMetricEvidence(scenarios, report(), expected)],
    [metricEvidenceKey('queue', 'stats', 'backlog')]
  )
})
test('partial, stale, wrong runtime and wrong patch evidence fail closed', () => {
  for (const mutate of [
    (r) => {
      r.provenance.harnessChangedDuringRun = true
    },
    (r) => {
      r.final = false
    },
    (r) => {
      r.provenance.harnessDigest = 'old'
    },
    (r) => {
      r.provenance.sutRevision = 'other'
    },
    (r) => {
      r.provenance.runtimeSourcePatchSha256 = 'other'
    },
  ]) {
    const value = report()
    mutate(value)
    assert.throws(() => collectMetricEvidence(scenarios, value, expected))
  }
})
test('skipped or failed scenarios cannot promote fields', () => {
  for (const status of ['skipped', 'failed', 'blocked']) {
    const value = report()
    value.results[0].status = status
    assert.equal(collectMetricEvidence(scenarios, value, expected).size, 0)
  }
})
test('missing assertions, inconsistent pass and duplicate evidence cannot inflate coverage', () => {
  const missing = report()
  missing.results[0].checks.shift()
  assert.equal(collectMetricEvidence(scenarios, missing, expected).size, 0)
  for (const mutate of [
    (r) => {
      r.results[0].checks = []
    },
    (r) => {
      r.results[0].checks[0].status = 'failed'
    },
    (r) => {
      r.results.push(structuredClone(r.results[0]))
    },
    (r) => {
      r.results[0].id = 'unknown'
    },
  ]) {
    const value = report()
    mutate(value)
    assert.throws(() => collectMetricEvidence(scenarios, value, expected))
  }
})

test('Runtime target matching rejects mixed source patches and unidentified reports', async () => {
  const { matchesRuntimeTarget } = await import('../lib/metric-evidence.mjs')
  assert.equal(matchesRuntimeTarget({ sutRevision: 'a' }, { sutRevision: 'a' }), true)
  assert.equal(matchesRuntimeTarget(null, { sutRevision: 'a' }), false)
  assert.equal(matchesRuntimeTarget({ sutRevision: 'b' }, { sutRevision: 'a' }), false)
  assert.equal(
    matchesRuntimeTarget(
      { sutRevision: 'a' },
      {
        sutRevision: 'a',
        runtimeSourcePatchSha256: 'patch',
      }
    ),
    false
  )
  assert.equal(
    matchesRuntimeTarget(
      { sutRevision: 'a', runtimeSourcePatchSha256: 'patch' },
      {
        sutRevision: 'a',
        runtimeSourcePatchSha256: 'patch',
      }
    ),
    true
  )
})

test('metadata evidence stays separate and aliases require the declared passing check', () => {
  const defs = [
    {
      id: 'queue',
      assertions: [
        { endpoint: 'stats', path: 'nodes.length', inventoryPath: 'nodes', proof: 'event' },
        { endpoint: 'stats', path: 'source', proof: 'observation' },
        { endpoint: 'stats', path: 'debug', proof: 'event', inventory: false },
      ],
    },
  ]
  const value = report()
  value.results[0].checks = ['nodes.length', 'source', 'debug'].map((path) => ({
    endpoint: 'stats',
    path,
    status: 'passed',
  }))
  assert.deepEqual(
    [...collectMetricEvidence(defs, value, expected)],
    [metricEvidenceKey('queue', 'stats', 'nodes')]
  )
  assert.deepEqual(
    [...collectMetricEvidence(defs, value, { ...expected, proof: 'observation' })],
    [metricEvidenceKey('queue', 'stats', 'source')]
  )
  value.results[0].checks.shift()
  assert.equal(collectMetricEvidence(defs, value, expected).size, 0)
})
