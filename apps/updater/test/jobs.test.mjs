import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JobStore, jobSummary, serializeJob } from '../lib/jobs.mjs'

test('job store persists and summarizes jobs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-updater-jobs-'))
  try {
    const store = new JobStore(dir)
    await store.init()
    const job = await store.create('v1.2.3')
    await store.appendLog(job, 'started')
    await store.transition(job, 'RUNNING', 'pull', { startedAt: new Date().toISOString() })
    const loaded = await store.get(job.id)
    assert.equal(loaded.targetVersion, 'v1.2.3')
    assert.equal(loaded.status, 'RUNNING')
    assert.equal(loaded.log.length, 1)
    assert.equal(jobSummary(loaded).id, job.id)
    loaded.result = { verifiedServices: ['plane'] }
    loaded.imageDigests = {
      target: { entries: [{ image: 'example/app:v1', digest: 'sha256:abc' }] },
    }
    loaded.rollback = { verified: true }
    await store.save(loaded)
    const serialized = serializeJob(await store.get(job.id))
    assert.equal(serialized.log.length, 1)
    assert.deepEqual(serialized.result, { verifiedServices: ['plane'] })
    assert.equal(serialized.imageDigests.target.entries[0].image, 'example/app:v1')
    assert.equal(serialized.rollback.verified, true)
    assert.equal((await store.active()).id, job.id)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('init marks interrupted jobs instead of silently resuming them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-updater-jobs-'))
  try {
    const first = new JobStore(dir)
    await first.init()
    const job = await first.create('v1.2.3')
    await first.transition(job, 'RUNNING', 'pull')
    const second = new JobStore(dir)
    await second.init()
    assert.equal((await second.get(job.id)).status, 'INTERRUPTED')
    assert.equal(await second.active(), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
