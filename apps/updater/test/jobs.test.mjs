import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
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

test('job store persists the keepImages opt-out on created jobs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-updater-jobs-'))
  try {
    const store = new JobStore(dir)
    await store.init()
    const defaultJob = await store.create('v1.2.3')
    assert.equal((await store.get(defaultJob.id)).keepImages, undefined)
    const keptJob = await store.create('v1.2.3', { keepImages: true })
    assert.equal((await store.get(keptJob.id)).keepImages, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent saves of the same job leave valid JSON and no staging files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-updater-jobs-'))
  try {
    const store = new JobStore(dir)
    await store.init()
    const job = await store.create('v1.2.3')
    const variants = Array.from({ length: 8 }, (_, index) => ({
      ...job,
      step: `step-${index}`,
      log: [`line ${index}`],
    }))
    await Promise.all(variants.map((variant) => store.save(variant)))

    const loaded = await store.get(job.id)
    assert.equal(loaded.id, job.id, 'the file is valid JSON for the same job')
    assert.ok(variants.some((variant) => variant.step === loaded.step))
    assert.deepEqual(loaded.log, [`line ${Number(loaded.step.slice('step-'.length))}`])

    const leftovers = (await readdir(store.jobsDir)).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], 'no staging files are left behind')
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

test('an interrupted job blocks until acknowledged, and acknowledgment keeps truthful history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-updater-jobs-'))
  try {
    const store = new JobStore(dir)
    await store.init()
    const job = await store.create('v1.2.3')
    await store.transition(job, 'RUNNING', 'pull')
    // Simulate the updater restarting mid-job.
    const restarted = new JobStore(dir)
    await restarted.init()
    const interrupted = await restarted.get(job.id)
    assert.equal(interrupted.status, 'INTERRUPTED')
    assert.equal((await restarted.interruptedBlockingJob()).id, job.id)

    const acknowledged = await restarted.acknowledgeInterruption(interrupted)
    assert.equal(acknowledged.status, 'INTERRUPTED', 'history stays truthful')
    assert.ok(acknowledged.interruptionAcknowledgedAt)
    assert.equal(await restarted.interruptedBlockingJob(), null, 'blocking effect is lifted')

    // The acknowledgment is durable across restarts and idempotent.
    const third = new JobStore(dir)
    await third.init()
    const reloaded = await third.get(job.id)
    assert.ok(reloaded.interruptionAcknowledgedAt)
    assert.equal(await third.interruptedBlockingJob(), null)
    const again = await third.acknowledgeInterruption(reloaded)
    assert.equal(again.interruptionAcknowledgedAt, reloaded.interruptionAcknowledgedAt)
    assert.equal(
      jobSummary(reloaded).interruptionAcknowledgedAt,
      reloaded.interruptionAcknowledgedAt
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('acknowledging a non-interrupted job is an error, and only the newest job gates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-updater-jobs-'))
  try {
    const store = new JobStore(dir)
    await store.init()
    const okJob = await store.create('v1.0.0')
    okJob.createdAt = '2025-01-01T00:00:00.000Z'
    await store.transition(okJob, 'SUCCEEDED', 'done')
    await assert.rejects(store.acknowledgeInterruption(okJob), /not interrupted/)
    assert.equal(await store.interruptedBlockingJob(), null)

    // An older interrupted job does not block when a newer job exists: a
    // newer job could only have been started after resolving the interruption.
    const interrupted = await store.create('v1.1.0')
    interrupted.status = 'INTERRUPTED'
    interrupted.createdAt = '2025-01-02T00:00:00.000Z'
    interrupted.finishedAt = '2025-01-02T00:01:00.000Z'
    await store.save(interrupted)
    assert.equal((await store.interruptedBlockingJob()).id, interrupted.id)
    // A newer terminal job supersedes it.
    const newer = await store.create('v1.2.0')
    newer.createdAt = '2025-01-03T00:00:00.000Z'
    await store.transition(newer, 'FAILED', 'preflight')
    assert.equal(await store.interruptedBlockingJob(), null)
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

test('pruneArtifacts rotates plaintext and age-sealed dumps in one budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'updater-jobs-'))
  const store = new JobStore(root)
  await store.init()
  for (let i = 0; i < 4; i += 1) {
    await writeFile(join(store.backupsDir, `job${i}-postgres.sql`), 'x'.repeat(200))
  }
  for (let i = 4; i < 7; i += 1) {
    await writeFile(join(store.backupsDir, `job${i}-postgres.sql.age`), 'x'.repeat(200))
  }
  // a killed encryption pipeline's leftover is not a recovery point
  await writeFile(join(store.backupsDir, 'job9-postgres.sql.age.partial'), 'x')
  await store.pruneArtifacts({ keepBackups: 5 })
  const backups = (await readdir(store.backupsDir)).sort()
  assert.deepEqual(backups, [
    'job2-postgres.sql',
    'job3-postgres.sql',
    'job4-postgres.sql.age',
    'job5-postgres.sql.age',
    'job6-postgres.sql.age',
  ])
})

test('pruneArtifacts keeps the active job pipeline partial', async () => {
  const root = await mkdtemp(join(tmpdir(), 'updater-jobs-'))
  const store = new JobStore(root)
  await store.init()
  const active = await store.create('v1.1.0')
  const partial = `${active.id}-postgres.sql.age.partial`
  await writeFile(join(store.backupsDir, partial), 'x')
  await store.pruneArtifacts()
  assert.ok((await readdir(store.backupsDir)).includes(partial))
})

test('pruneArtifacts removes orphaned staging files but keeps the active job staging file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'updater-jobs-'))
  const store = new JobStore(root)
  await store.init()
  const active = await store.create('v1.1.0')
  // A save SIGKILLed between staging write and rename leaves this behind;
  // a later process (different pid) must be able to reclaim it.
  const orphan = `someoldjob.json.999999-deadbeef.tmp`
  const deadJobOrphan = `anotheroldjob.json.424242-cafe.tmp`
  const activeStaging = `${active.id}.json.${process.pid}-inflight.tmp`
  // In a container the updater is pid 1 after every restart, so an orphan
  // can share this process's pid; age, not pid, marks it reclaimable.
  const samePidOrphan = `deadjob.json.${process.pid}-0ld.tmp`
  const recentStaging = `otherjob.json.${process.pid}-fresh.tmp`
  const old = new Date(Date.now() - 60 * 60 * 1000)
  for (const name of [orphan, deadJobOrphan, samePidOrphan]) {
    await writeFile(join(store.jobsDir, name), '{"partial"')
    await utimes(join(store.jobsDir, name), old, old)
  }
  await writeFile(join(store.jobsDir, activeStaging), '{"partial"')
  await writeFile(join(store.jobsDir, recentStaging), '{"partial"')
  await store.pruneArtifacts()
  const names = await readdir(store.jobsDir)
  assert.equal(names.includes(orphan), false, 'crash orphan staging file reclaimed')
  assert.equal(names.includes(deadJobOrphan), false, 'orphan of a terminal job reclaimed')
  assert.equal(names.includes(samePidOrphan), false, 'orphan sharing the current pid reclaimed')
  assert.ok(names.includes(recentStaging), 'a recent staging file may be in flight and is kept')
  assert.ok(names.includes(activeStaging), 'in-flight staging file of the active job is kept')
  assert.ok(names.includes(`${active.id}.json`), 'the active job record itself is kept')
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

// B5 fault injection: the updater process dies at any point of any job kind.
// On restart every non-terminal job resolves to INTERRUPTED with a reason and
// a finish time, keeps the step it died in, blocks further mutating jobs until
// acknowledged, and repeated restarts never rewrite that verdict.
test('updater interrupted mid-job resolves every active job kind and step on restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-updater-jobs-'))
  try {
    const store = new JobStore(dir)
    await store.init()
    const cases = [
      { kind: 'update', status: 'QUEUED', step: 'queued' },
      { kind: 'update', status: 'RUNNING', step: 'backup' },
      { kind: 'update', status: 'RUNNING', step: 'pull' },
      { kind: 'update', status: 'RUNNING', step: 'migrate' },
      { kind: 'update', status: 'RUNNING', step: 'rollback' },
      { kind: 'edge-mode', status: 'RUNNING', step: 'reconcile' },
      { kind: 'scale-zero', status: 'RUNNING', step: 'restart' },
    ]
    const ids = []
    for (const [i, c] of cases.entries()) {
      const job = await store.create('v1.2.3')
      job.kind = c.kind
      job.createdAt = `2025-02-0${i + 1}T00:00:00.000Z`
      await store.transition(job, c.status, c.step)
      ids.push(job.id)
    }
    // The process dies here; a new updater boots on the same volume.
    const restarted = new JobStore(dir)
    await restarted.init()
    for (const [i, id] of ids.entries()) {
      const job = await restarted.get(id)
      const label = `${cases[i].kind}/${cases[i].step}`
      assert.equal(job.status, 'INTERRUPTED', label)
      assert.equal(job.step, cases[i].step, `${label}: the step it died in stays visible`)
      assert.match(job.error, /updater restarted while the job was active/)
      assert.ok(job.finishedAt, label)
    }
    assert.equal(await restarted.active(), null, 'nothing is left RUNNING')
    assert.ok(await restarted.interruptedBlockingJob(), 'a half-applied train blocks new jobs')

    const before = await restarted.get(ids[1])
    const again = new JobStore(dir)
    await again.init()
    assert.deepEqual(await again.get(ids[1]), before, 'a second restart is a no-op')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
