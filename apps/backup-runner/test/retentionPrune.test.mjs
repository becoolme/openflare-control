import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pruneRetainedArtifacts } from '../lib/retentionPrune.mjs'

const JOB_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaa'
const ARTIFACT = `openflare-backup-2026-01-01T00-00-00-000Z-manual-${JOB_ID}.tar.gz.age`
const RECORDED = [
  {
    destinationId: 'd1',
    key: `old-prefix/${ARTIFACT}`,
    endpoint: 'https://s3.example',
    bucket: 'old-bucket',
    region: 'auto',
  },
]

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'retention-prune-'))
  await writeFile(join(dir, ARTIFACT), 'artifact')
  await writeFile(join(dir, `${ARTIFACT}.sha256`), 'checksum')
  return dir
}

const missing = () =>
  Object.assign(new Error('not found'), {
    status: 404,
    body: { error: { code: 'OF_BACKUP_JOB_NOT_FOUND' } },
  })

test('retention journals recorded keys, prunes offsite before local files and drops the row last', async () => {
  const dir = await fixture()
  const events = []
  const api = async (method, path) => {
    events.push(`${method} ${path}`)
    if (method === 'GET') return { job: { uploads: RECORDED } }
    return { deleted: true, uploads: [] }
  }
  const pruneOffsite = async ({ names, recorded }) => {
    assert.deepEqual(names, [ARTIFACT])
    assert.deepEqual(recorded, RECORDED)
    const files = await readdir(dir)
    assert.ok(files.includes(ARTIFACT), 'local artifact still exists during offsite delete')
    assert.ok(
      files.some((name) => name.startsWith('.retention-prune-')),
      'keys are journaled before the first destructive step'
    )
    assert.equal(
      events.some((event) => event.startsWith('DELETE ')),
      false,
      'plane row is not deleted before offsite confirmation'
    )
    events.push('offsite')
    return { failed: false }
  }
  try {
    const result = await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [ARTIFACT],
      pruneOffsite,
      log: () => {},
    })
    assert.deepEqual(result, { completed: 1, failed: 0, pending: 0 })
    assert.deepEqual(events, [
      `GET /api/internal/backup/jobs/${JOB_ID}`,
      'offsite',
      `DELETE /api/internal/backup/jobs/${JOB_ID}`,
    ])
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an offsite failure keeps file, row and journal, and the next sweep retries from the journal', async () => {
  const dir = await fixture()
  let gets = 0
  let deletes = 0
  const api = async (method) => {
    if (method === 'GET') {
      gets += 1
      return { job: { uploads: RECORDED } }
    }
    deletes += 1
    return { deleted: true, uploads: [] }
  }
  let failOffsite = true
  const seenRecorded = []
  const pruneOffsite = async ({ recorded }) => {
    seenRecorded.push(recorded)
    return failOffsite ? { failed: true } : { failed: false }
  }
  try {
    const first = await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [ARTIFACT],
      pruneOffsite,
      log: () => {},
    })
    assert.equal(first.failed, 1)
    assert.ok((await readdir(dir)).includes(ARTIFACT), 'local artifact survives for retry')
    assert.equal(deletes, 0, 'plane row survives for retry')
    assert.ok((await readdir(dir)).some((name) => name.startsWith('.retention-prune-')))

    failOffsite = false
    const second = await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [],
      pruneOffsite,
      log: () => {},
    })
    assert.deepEqual(second, { completed: 1, failed: 0, pending: 0 })
    assert.equal(gets, 1, 'recorded keys came from the journal, not a second row read')
    assert.deepEqual(seenRecorded[1], RECORDED)
    assert.equal(deletes, 1)
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a row-delete failure leaves a journal that retries even though the artifact is already gone', async () => {
  const dir = await fixture()
  let rowDeleteFails = true
  let deletes = 0
  const api = async (method) => {
    if (method === 'GET') return { job: { uploads: RECORDED } }
    deletes += 1
    if (rowDeleteFails) throw new Error('plane timeout')
    return { deleted: true, uploads: [] }
  }
  const pruneOffsite = async () => ({ failed: false })
  try {
    const first = await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [ARTIFACT],
      pruneOffsite,
      log: () => {},
    })
    assert.equal(first.failed, 1)
    assert.equal((await readdir(dir)).includes(ARTIFACT), false, 'local prune already happened')
    assert.ok((await readdir(dir)).some((name) => name.startsWith('.retention-prune-')))

    rowDeleteFails = false
    const second = await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [],
      pruneOffsite,
      log: () => {},
    })
    assert.deepEqual(second, { completed: 1, failed: 0, pending: 0 })
    assert.equal(deletes, 2, 'row delete is retried idempotently')
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an unconfirmed row delete keeps the journal for a later retry', async () => {
  const dir = await fixture()
  let deletes = 0
  let gets = 0
  const api = async (method) => {
    if (method === 'GET') {
      gets += 1
      return { job: { uploads: RECORDED } }
    }
    deletes += 1
    // The plane can answer deleted:false for a row outside its deletable
    // states. That is not proof of deletion and must be retried.
    return { deleted: deletes > 1, uploads: [] }
  }
  const pruneOffsite = async () => ({ failed: false })
  try {
    const first = await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [ARTIFACT],
      pruneOffsite,
      log: () => {},
    })
    assert.equal(first.failed, 1)
    assert.ok((await readdir(dir)).some((name) => name.startsWith('.retention-prune-')))

    const second = await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [],
      pruneOffsite,
      log: () => {},
    })
    assert.deepEqual(second, { completed: 1, failed: 0, pending: 0 })
    assert.equal(deletes, 2)
    assert.equal(gets, 2, 'the first false answer is verified against the row')
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a key-capture failure is not destructive at all', async () => {
  const dir = await fixture()
  const api = async () => {
    throw Object.assign(new Error('plane 500'), { status: 500 })
  }
  const pruneOffsite = async () => assert.fail('offsite delete must not run')
  try {
    const result = await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [ARTIFACT],
      pruneOffsite,
      log: () => {},
    })
    assert.equal(result.failed, 1)
    const files = await readdir(dir)
    assert.ok(files.includes(ARTIFACT))
    assert.equal(
      files.some((name) => name.startsWith('.retention-prune-')),
      false
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an already-missing plane row falls back to bare names without refetching forever', async () => {
  const dir = await fixture()
  const api = async (method) => {
    if (method === 'GET') throw missing()
    return { deleted: false, uploads: [] }
  }
  const seen = []
  const pruneOffsite = async ({ names, recorded }) => {
    seen.push({ names, recorded })
    return { failed: false }
  }
  try {
    const result = await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [ARTIFACT],
      pruneOffsite,
      log: () => {},
    })
    assert.equal(result.failed, 0)
    assert.deepEqual(seen, [{ names: [ARTIFACT], recorded: [] }])
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the journal records the exact keys before a simulated crash', async () => {
  const dir = await fixture()
  const api = async () => ({ job: { uploads: RECORDED } })
  const pruneOffsite = async () => ({ failed: true })
  try {
    await pruneRetainedArtifacts({
      backupDir: dir,
      api,
      names: [ARTIFACT],
      pruneOffsite,
      log: () => {},
    })
    const journalName = (await readdir(dir)).find((name) => name.startsWith('.retention-prune-'))
    const journal = JSON.parse(await readFile(join(dir, journalName), 'utf8'))
    assert.equal(journal.file, ARTIFACT)
    assert.equal(journal.jobId, JOB_ID)
    assert.deepEqual(journal.recorded, RECORDED)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
