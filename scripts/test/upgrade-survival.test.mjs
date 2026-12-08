import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertSurvived,
  diffSnapshots,
  formatDifferences,
  sortByIdentity,
} from '../upgrade/survival.mjs'

const snapshot = () => ({
  version: 'v0.11.0',
  capturedAt: '2026-12-07T00:00:00.000Z',
  teams: [{ teamId: 'team-a', name: 'A' }],
  workers: [{ teamId: 'team-a', name: 'api', hostname: 'api.workers.test' }],
  workerResponses: { 'api.workers.test': 'secret-ok' },
  resources: { kv: { cache: { key: 'value' } } },
  database: { plane_teams: { rows: 1, checksum: 'abc' } },
  audit: { count: 10 },
})

test('identical snapshots survive with no differences', () => {
  const before = snapshot()
  const after = structuredClone(before)
  after.capturedAt = '2026-12-07T01:00:00.000Z'
  const result = diffSnapshots(before, after)
  assert.equal(result.ok, true)
  assert.deepEqual(result.differences, [])
})

test('dropped rows, changed values and lost responses are reported', () => {
  const before = snapshot()
  const after = structuredClone(before)
  after.workers = []
  after.workerResponses['api.workers.test'] = 'missing-secret'
  after.resources.kv.cache.key = 'other'
  after.database.plane_teams.rows = 0
  const result = diffSnapshots(before, after)
  assert.equal(result.ok, false)
  assert.deepEqual(
    result.differences.map((entry) => `${entry.path}:${entry.kind}`),
    [
      'database.plane_teams.rows:changed',
      'resources.kv.cache.key:changed',
      'workerResponses.api.workers.test:changed',
      'workers:length',
    ]
  )
  const text = formatDifferences(result.differences)
  assert.match(text, /workers \(length\): before=1 after=0/)
  assert.match(text, /workerResponses\.api\.workers\.test \(changed\)/)
})

test('audit count may grow but a reset is a failure', () => {
  const before = snapshot()
  const grew = structuredClone(before)
  grew.audit.count = 12
  assert.equal(diffSnapshots(before, grew, { growth: ['audit.count'] }).ok, true)

  const reset = structuredClone(before)
  reset.audit.count = 3
  const result = diffSnapshots(before, reset, { growth: ['audit.count'] })
  assert.equal(result.ok, false)
  assert.equal(result.differences[0].path, 'audit.count')
  assert.equal(result.differences[0].kind, 'growth')
})

test('unexpected added fields fail closed instead of being ignored', () => {
  const before = snapshot()
  const after = structuredClone(before)
  after.resources.r2 = { bucket: { key: 'value' } }
  const result = diffSnapshots(before, after)
  assert.equal(result.ok, false)
  assert.equal(result.differences[0].kind, 'added')
  assert.equal(result.differences[0].path, 'resources.r2')
})

test('assertSurvived includes the human-readable diff', () => {
  const before = snapshot()
  const after = structuredClone(before)
  after.database.plane_teams.checksum = 'def'
  assert.throws(
    () => assertSurvived(before, after),
    /upgrade survival diff:[\s\S]*plane_teams\.checksum \(changed\)/
  )
})

test('snapshot collections sort deterministically by identity', () => {
  const sorted = sortByIdentity([{ teamId: 'b' }, { teamId: 'a' }, { teamId: 'c' }], 'teamId')
  assert.deepEqual(
    sorted.map((entry) => entry.teamId),
    ['a', 'b', 'c']
  )
})
