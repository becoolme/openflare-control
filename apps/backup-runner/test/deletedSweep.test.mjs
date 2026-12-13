import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sweepDeletedBackups } from '../lib/deletedSweep.mjs'

const ARTIFACT = 'openflare-backup-20261213T000000Z-manual-abcdefghijklmnop.tar.gz.age'

async function fixture(files) {
  const dir = await mkdtemp(join(tmpdir(), 'deleted-sweep-'))
  for (const name of files) await writeFile(join(dir, name), 'x')
  return dir
}

function harness({ feed, failDelete } = {}) {
  const calls = { gets: 0, deletes: [], offsite: [] }
  const api = async (method, path) => {
    if (method === 'GET') {
      calls.gets += 1
      return { deleted: feed }
    }
    if (failDelete) throw new Error('plane unreachable')
    calls.deletes.push(path)
    return {}
  }
  const pruneOffsite = async (names) => {
    calls.offsite.push(...names)
  }
  const logger = { error() {} }
  return { calls, api, pruneOffsite, logger }
}

test('a tombstoned backup loses its artifact, sidecar, offsite copies and row', async () => {
  const dir = await fixture([ARTIFACT, `${ARTIFACT}.sha256`])
  const h = harness({ feed: [{ id: 'job-1', artifactFile: ARTIFACT }] })
  try {
    await sweepDeletedBackups({
      backupDir: dir,
      api: h.api,
      pruneOffsite: h.pruneOffsite,
      logger: h.logger,
    })
    assert.deepEqual(await readdir(dir), [])
    assert.deepEqual(h.calls.offsite, [ARTIFACT])
    assert.deepEqual(h.calls.deletes, ['/api/internal/backup/jobs/job-1'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an unreachable plane deletes nothing at all', async () => {
  const dir = await fixture([ARTIFACT, `${ARTIFACT}.sha256`])
  const api = async () => {
    throw new Error('connect ECONNREFUSED')
  }
  const pruneOffsite = async () => assert.fail('offsite must not run')
  try {
    await sweepDeletedBackups({ backupDir: dir, api, pruneOffsite, logger: { error() {} } })
    assert.equal((await readdir(dir)).length, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a malformed artifact filename is refused and never unlinked', async () => {
  const evil = '../../etc/passwd'
  const dir = await fixture([ARTIFACT])
  const h = harness({ feed: [{ id: 'job-2', artifactFile: evil }] })
  try {
    await sweepDeletedBackups({
      backupDir: dir,
      api: h.api,
      pruneOffsite: h.pruneOffsite,
      logger: h.logger,
    })
    assert.deepEqual(await readdir(dir), [ARTIFACT])
    assert.deepEqual(h.calls.offsite, [])
    assert.deepEqual(h.calls.deletes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a surviving artifact keeps its tombstone row for the next sweep', async () => {
  const dir = await fixture([ARTIFACT, `${ARTIFACT}.sha256`])
  const h = harness({ feed: [{ id: 'job-3', artifactFile: ARTIFACT }], failDelete: true })
  try {
    await sweepDeletedBackups({
      backupDir: dir,
      api: h.api,
      pruneOffsite: h.pruneOffsite,
      logger: h.logger,
    })
    // File and offsite copies are gone, but the row drop failed — the row
    // survives so the next sweep retries the acknowledgement.
    assert.deepEqual(await readdir(dir), [])
    assert.deepEqual(h.calls.offsite, [ARTIFACT])
    assert.deepEqual(h.calls.deletes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
