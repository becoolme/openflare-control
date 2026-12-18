import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers'
import { createBackupJobPoller } from '../lib/poll.mjs'
import { createPlaneApi } from '../lib/planeApi.mjs'
import { executeBackupJob } from '../lib/executeJob.mjs'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const JOB_ID = 'ab12cd34ef56ab78cd90ef1234'

test('a slow claim response does not allow overlapping claim requests', async () => {
  let releaseClaim
  let claimCalls = 0
  const claimGate = new Promise((resolve) => {
    releaseClaim = resolve
  })
  const poller = createBackupJobPoller({
    api: async () => {
      claimCalls += 1
      await claimGate
      return null
    },
    executeOne: async () => {},
    log: () => {},
  })

  const first = poller.pollOnce()
  const second = poller.pollOnce()
  await second
  assert.equal(claimCalls, 1)
  assert.equal(poller.executing, true)

  releaseClaim()
  await first
  assert.equal(poller.executing, false)
})

test('execution stays single-flight and executing is released after a failure', async () => {
  let claimCalls = 0
  let executeCalls = 0
  let failJob
  const jobGate = new Promise((_, reject) => {
    failJob = reject
  })
  const logs = []
  const poller = createBackupJobPoller({
    api: async () => {
      claimCalls += 1
      return { job: { id: JOB_ID, kind: 'manual' } }
    },
    executeOne: async () => {
      executeCalls += 1
      await jobGate
    },
    log: (message) => logs.push(message),
  })

  const first = poller.pollOnce()
  await tick()
  const second = poller.pollOnce()
  await second
  assert.equal(claimCalls, 1)
  assert.equal(executeCalls, 1)
  assert.equal(poller.executing, true)

  failJob(new Error('upload timed out'))
  await first
  assert.equal(poller.executing, false)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /upload timed out/)
})

test('executing is released when a plane request inside the job times out', async () => {
  const planeApi = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 20,
    fetchImpl: () => new Promise(() => {}),
  })
  const logs = []
  const poller = createBackupJobPoller({
    api: async () => ({ job: { id: JOB_ID, kind: 'manual' } }),
    executeOne: () => planeApi('GET', '/api/internal/backup/settings'),
    log: (message) => logs.push(message),
  })

  await poller.pollOnce()
  assert.equal(poller.executing, false)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /timeout after 20 ms/)
})

test('a lease-cancelled execution releases the runner and the next job can be claimed', async () => {
  const firstId = JOB_ID
  const secondId = 'b'.repeat(26)
  const queue = [
    { id: firstId, kind: 'manual' },
    { id: secondId, kind: 'manual' },
  ]
  const completions = []
  const executions = []
  const artifact = {
    file: 'openflare-backup-job.tar.gz.age',
    bytes: 10,
    sha256: 'a'.repeat(64),
  }
  const api = async (method, path, body) => {
    if (method === 'POST' && path === '/api/internal/backup/jobs/claim') {
      return { job: queue.shift() ?? null }
    }
    if (method === 'GET' && path === '/api/internal/backup/destinations') {
      return { destinations: [] }
    }
    if (method === 'POST' && path.endsWith('/complete')) {
      completions.push(body)
      return { completed: true }
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  const executeOne = (job) =>
    executeBackupJob({
      config: { backupDir: '/backups' },
      job,
      api,
      sweepAfterAttempt: async () => {},
      executeBackupImpl: ({ jobId, signal }) => {
        executions.push(jobId)
        if (jobId !== firstId) return Promise.resolve(artifact)
        // A wedged execution: it never settles on its own. Only the
        // lease-loss cancellation unblocks it — without one this job would
        // hold the runner's single slot forever.
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      },
      startHeartbeatImpl: ({ job: heartbeatJob, onLeaseLost }) => {
        if (heartbeatJob.id === firstId) setTimeout(onLeaseLost, 10)
        return { stop() {} }
      },
      logger: { log() {}, error() {} },
    })
  const poller = createBackupJobPoller({ api, executeOne, log: () => {} })

  await poller.pollOnce()
  assert.equal(poller.executing, false, 'the cancelled job releases the single slot')
  assert.deepEqual(executions, [firstId])
  assert.equal(completions[0].outcome, 'failed')
  assert.match(completions[0].error, /backup lease lost/)

  await poller.pollOnce()
  assert.equal(poller.executing, false)
  assert.deepEqual(executions, [firstId, secondId], 'the next job is claimed and executed')
  assert.equal(completions[1].outcome, 'done')
})

test('a claimed job outside the plane contract never reaches execution', async () => {
  const claims = [
    { id: '../../etc/passwd', kind: 'manual' },
    { id: 'job1', kind: 'manual' },
    { id: JOB_ID.toUpperCase(), kind: 'scheduled' },
    { id: JOB_ID.slice(1), kind: 'manual' },
    { id: JOB_ID, kind: 'manual/../../x' },
    { id: JOB_ID, kind: 'unknown' },
    { id: JOB_ID },
  ]
  for (const job of claims) {
    const logs = []
    let executed = 0
    const poller = createBackupJobPoller({
      api: async () => ({ job }),
      executeOne: async () => {
        executed += 1
      },
      log: (message) => logs.push(message),
    })

    await poller.pollOnce()

    assert.equal(executed, 0)
    assert.equal(poller.executing, false)
    assert.equal(logs.length, 1)
    assert.match(logs[0], /refused a claimed backup job/)
    // The rejected value must not be echoed into the log.
    if (typeof job.id === 'string' && job.id !== JOB_ID) {
      assert.equal(logs[0].includes(job.id), false)
    }
  }
})

test('a conforming claim reaches execution', async () => {
  let executed = 0
  const poller = createBackupJobPoller({
    api: async () => ({ job: { id: JOB_ID, kind: 'pre-upgrade' } }),
    executeOne: async (job) => {
      executed += 1
      assert.equal(job.id, JOB_ID)
    },
    log: () => assert.fail('a valid claim must not be logged as refused'),
  })

  await poller.pollOnce()
  assert.equal(executed, 1)
})
