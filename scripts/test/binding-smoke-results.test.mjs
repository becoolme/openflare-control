import assert from 'node:assert/strict'
import test from 'node:test'
import { latestBindingSmokeResults } from '../lib/binding-smoke-results.mjs'
const target = { sutRevision: 'sut', runtimeSourcePatchSha256: 'patch' }
const report = (hour, id, status) => ({
  generatedAt: `2026-12-06T${hour}:00:00Z`,
  provenance: { ...target, harnessDigest: 'source', harnessChangedDuringRun: false },
  results: [{ id, status }],
  totals: { passed: 999 },
})
const collect = (reports) => latestBindingSmokeResults(reports, target, 'source', ['a', 'b'])
test('latest incremental lane evidence supersedes old failure and new failure supersedes old pass', () => {
  const old = report('10', 'a', 'failed'),
    retry = report('11', 'a', 'passed'),
    other = report('10', 'b', 'passed')
  assert.deepEqual(
    collect([retry, other, old]).map(({ id, status }) => [id, status]),
    [
      ['a', 'passed'],
      ['b', 'passed'],
    ]
  )
  assert.equal(collect([retry, report('12', 'a', 'failed')])[0].status, 'failed')
  assert.equal(collect([retry, report('11', 'a', 'failed')])[0].status, 'failed')
})
test('mixed target, stale source and changed-source execution cannot inflate coverage', () => {
  const foreign = report('10', 'a', 'passed')
  foreign.provenance.sutRevision = 'other'
  assert.deepEqual(collect([foreign]), [])
  const stale = report('10', 'a', 'passed')
  stale.provenance.harnessDigest = 'old'
  assert.throws(() => collect([stale]), /stale/)
  const changed = report('10', 'a', 'passed')
  changed.provenance.harnessChangedDuringRun = true
  assert.throws(() => collect([changed]), /changed/)
})
test('unknown IDs, duplicates and invalid times fail closed; claimed totals are ignored', () => {
  assert.throws(() => collect([report('10', 'unknown', 'passed')]), /unknown/)
  const duplicate = report('10', 'a', 'passed')
  duplicate.results.push({ ...duplicate.results[0] })
  assert.throws(() => collect([duplicate]), /duplicate/)
  const malformed = report('10', 'a', 'passed')
  malformed.generatedAt = 'invalid'
  assert.throws(() => collect([malformed]), /time/)
  assert.equal(collect([report('10', 'a', 'passed')]).length, 1)
})
