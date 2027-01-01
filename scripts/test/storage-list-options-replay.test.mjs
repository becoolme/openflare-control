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

test('shared storage list fixture cases carry the declared byte boundaries', () => {
  const bytes = (value) => Buffer.byteLength(value, 'utf8')
  const find = (operation, id) => {
    const entry = fixture[operation].find((candidate) => candidate.id === id)
    assert.ok(entry, `${operation}/${id} missing`)
    return entry
  }
  for (const [id, length] of [
    ['kv-prefix-512-ascii', 512],
    ['kv-prefix-513-ascii', 513],
    ['kv-prefix-512-multibyte', 512],
    ['kv-prefix-513-multibyte', 513],
    ['kv-cursor-512-ascii', 512],
    ['kv-cursor-513-ascii', 513],
    ['kv-cursor-512-multibyte', 512],
    ['kv-cursor-513-multibyte', 513],
  ]) {
    const entry = find('kv', id)
    const field = id.includes('prefix') ? 'prefix' : 'cursor'
    assert.equal(bytes(entry.payload[field]), length, id)
  }
  for (const [id, field, length] of [
    ['r2-prefix-513-ascii', 'prefix', 513],
    ['r2-prefix-1024-ascii', 'prefix', 1024],
    ['r2-prefix-1025-ascii', 'prefix', 1025],
    ['r2-prefix-1024-multibyte', 'prefix', 1024],
    ['r2-prefix-1025-multibyte', 'prefix', 1025],
    ['r2-cursor-1024-ascii', 'cursor', 1024],
    ['r2-cursor-1025-ascii', 'cursor', 1025],
    ['r2-cursor-1024-multibyte', 'cursor', 1024],
    ['r2-cursor-1025-multibyte', 'cursor', 1025],
    ['r2-delimiter-16-ascii', 'delimiter', 16],
    ['r2-delimiter-17-ascii', 'delimiter', 17],
    ['r2-delimiter-16-multibyte', 'delimiter', 16],
    ['r2-delimiter-17-multibyte', 'delimiter', 17],
    ['r2-delimiter-18-multibyte', 'delimiter', 18],
  ]) {
    const entry = find('r2', id)
    assert.equal(bytes(entry.payload[field]), length, id)
  }
  for (const [operation, id, field, length] of [
    ['r2', 'r2-prefix-nul', 'prefix', 3],
    ['r2', 'r2-prefix-nul-at-1024-bytes', 'prefix', 1024],
    ['r2', 'r2-cursor-nul', 'cursor', 3],
    ['r2', 'r2-cursor-nul-at-1024-bytes', 'cursor', 1024],
    ['r2', 'r2-delimiter-nul', 'delimiter', 3],
    ['r2', 'r2-delimiter-nul-at-16-bytes', 'delimiter', 16],
  ]) {
    const value = find(operation, id).payload[field]
    assert.equal(bytes(value), length, id)
    assert.ok(value.includes('\0'), `${id} must contain NUL`)
  }
  assert.equal(find('r2', 'r2-delimiter-empty').payload.delimiter, '')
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

  const crossDuplicate = structuredClone(fixture)
  crossDuplicate.r2[0].id = crossDuplicate.kv[0].id
  assert.ok(
    validateStorageListFixture(crossDuplicate).some((problem) => problem.includes('duplicate id'))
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
