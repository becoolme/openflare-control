import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  STORAGE_LIST_FIXTURE,
  storageListCellReplaySource,
  validateStorageListFixture,
} from '../lib/storage-list-options-replay.mjs'

const fixture = JSON.parse(
  readFileSync(new URL(`../../${STORAGE_LIST_FIXTURE}`, import.meta.url), 'utf8')
)

test('shared storage list fixture agrees across management and Cell columns', () => {
  assert.deepEqual(validateStorageListFixture(fixture), [])
  const ids = [...fixture.kv.map((entry) => entry.id), ...fixture.r2.map((entry) => entry.id)]
  assert.equal(new Set(ids).size, ids.length)
})

test('shared storage list fixture validation rejects contradictory or duplicate cases', () => {
  const contradictory = structuredClone(fixture)
  const accepted = contradictory.kv.find((entry) => entry.management === 'accept')
  accepted.cell = { status: 'FAILED', error: 'KV_INVALID_OPTIONS' }
  assert.ok(
    validateStorageListFixture(contradictory).some((problem) =>
      problem.includes('accepts in management but fails in the Cell')
    )
  )

  const missingError = structuredClone(fixture)
  const rejected = missingError.r2.find((entry) => entry.management === 'reject')
  rejected.cell = { status: 'FAILED' }
  assert.ok(
    validateStorageListFixture(missingError).some((problem) =>
      problem.includes('must name an error')
    )
  )

  const duplicate = structuredClone(fixture)
  duplicate.kv.push(structuredClone(duplicate.kv[0]))
  assert.ok(
    validateStorageListFixture(duplicate).some((problem) => problem.includes('duplicate id'))
  )

  const scoped = structuredClone(fixture)
  scoped.kv[0].payload.namespaceId = 'ofkv_injected'
  assert.ok(
    validateStorageListFixture(scoped).some((problem) =>
      problem.includes('unexpected payload option namespaceId')
    )
  )
})

test('Cell replay source covers both executors and returned cursor roundtrips', () => {
  const source = storageListCellReplaySource()
  assert.match(source, /KvOpsExecutor/)
  assert.match(source, /R2OpsExecutor/)
  assert.match(source, /shared_storage_list_options_match_cell_executors/)
  assert.match(source, /returned_management_cursors_roundtrip_in_cell_executors/)
  assert.match(source, /OPENFLARE_STORAGE_LIST_FIXTURE/)
})
