import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers'
import { createBackupJobPoller } from '../lib/poll.mjs'
import { createPlaneApi } from '../lib/planeApi.mjs'

const tick = () => new Promise((resolve) => setImmediate(resolve))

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
      return { job: { id: 'job1' } }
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
    api: async () => ({ job: { id: 'job1' } }),
    executeOne: () => planeApi('GET', '/api/internal/backup/settings'),
    log: (message) => logs.push(message),
  })

  await poller.pollOnce()
  assert.equal(poller.executing, false)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /timeout after 20 ms/)
})
