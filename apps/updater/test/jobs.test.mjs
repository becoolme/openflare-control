import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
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

test('pruneArtifacts keeps bounded backups and terminal jobs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'updater-jobs-'))
  const store = new JobStore(root)
  await store.init()
  // 7 backup artifacts, 3 job files
  for (let i = 0; i < 7; i += 1) {
    await writeFile(join(store.backupsDir, `job${i}-postgres.sql`), 'x'.repeat(200))
  }
  for (let i = 0; i < 3; i += 1) {
    const job = await store.create(`v1.0.${i}`)
    job.status = 'SUCCEEDED'
    await store.save(job)
  }
  await store.pruneArtifacts({ keepBackups: 5, keepJobs: 50 })
  const backups = await readdir(store.backupsDir)
  assert.equal(backups.length, 5)
  // Oldest two pruned, newest five retained (lexicographic = creation order)
  assert.ok(!backups.includes('job0-postgres.sql'))
  assert.ok(!backups.includes('job1-postgres.sql'))
  assert.ok(backups.includes('job6-postgres.sql'))
  const jobs = await readdir(store.jobsDir)
  assert.equal(jobs.length, 3)
})

test('pruneArtifacts never removes the active job', async () => {
  const root = await mkdtemp(join(tmpdir(), 'updater-jobs-'))
  const store = new JobStore(root)
  await store.init()
  const active = await store.create('v1.1.0')
  // 55 terminal jobs + 1 active = 56 files, excess over keepJobs=50 is 6,
  // but the active one must survive even if it sorts into the prune window.
  for (let i = 0; i < 55; i += 1) {
    const job = await store.create(`v1.2.${i}`)
    job.status = 'FAILED'
    await store.save(job)
  }
  await store.pruneArtifacts({ keepJobs: 50 })
  const remaining = await readdir(store.jobsDir)
  assert.ok(remaining.length <= 51)
  assert.ok(remaining.includes(`${active.id}.json`))
})
