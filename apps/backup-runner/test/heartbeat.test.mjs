import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers'
import { startJobHeartbeat } from '../lib/heartbeat.mjs'

function manualTimers() {
  const timers = new Set()
  const intervals = []
  return {
    intervals,
    setIntervalImpl(fn, intervalMs) {
      const t = { fn, intervalMs }
      intervals.push(intervalMs)
      timers.add(t)
      return t
    },
    clearIntervalImpl(t) {
      timers.delete(t)
    },
    async tick() {
      for (const t of [...timers]) t.fn()
      await new Promise((resolve) => setImmediate(resolve))
    },
    get size() {
      return timers.size
    },
  }
}

test('heartbeats the claimed job at the plane-provided interval until stopped', async () => {
  const calls = []
  const timers = manualTimers()
  const hb = startJobHeartbeat({
    api: async (method, path, body) => calls.push(`${method} ${path} ${body?.attemptCount}`),
    job: { id: 'job1', attemptCount: 2, heartbeatIntervalMs: 60_000 },
    log: () => {},
    ...timers,
  })
  await timers.tick()
  await timers.tick()
  assert.deepEqual(calls, [
    'POST /api/internal/backup/jobs/job1/heartbeat 2',
    'POST /api/internal/backup/jobs/job1/heartbeat 2',
  ])
  hb.stop()
  assert.equal(timers.size, 0)
})

test('a plane without leases (no heartbeatIntervalMs) gets no heartbeat traffic', async () => {
  const timers = manualTimers()
  let called = false
  const hb = startJobHeartbeat({
    api: async () => {
      called = true
    },
    job: { id: 'job1', kind: 'manual' },
    ...timers,
  })
  assert.equal(timers.size, 0)
  await timers.tick()
  hb.stop()
  assert.equal(called, false)
})

test('accepts the boundary heartbeat intervals without changing them', () => {
  for (const heartbeatIntervalMs of [1_000, 3_600_000]) {
    const timers = manualTimers()
    const hb = startJobHeartbeat({
      api: async () => {},
      job: { id: 'job1', heartbeatIntervalMs },
      log: () => {},
      ...timers,
    })
    assert.equal(timers.size, 1)
    assert.deepEqual(timers.intervals, [heartbeatIntervalMs])
    hb.stop()
  }
})

test('rejects unsafe or out-of-range heartbeat intervals instead of passing them to setInterval', async () => {
  const invalidIntervals = [
    null,
    true,
    '1000',
    0,
    1,
    999,
    1_000.5,
    3_600_001,
    2 ** 31,
    Number.MAX_SAFE_INTEGER + 1,
    Number.POSITIVE_INFINITY,
    Number.NaN,
  ]
  for (const heartbeatIntervalMs of invalidIntervals) {
    const timers = manualTimers()
    const logs = []
    let called = false
    const hb = startJobHeartbeat({
      api: async () => {
        called = true
      },
      job: { id: 'job1', heartbeatIntervalMs },
      log: (message) => logs.push(message),
      ...timers,
    })
    assert.equal(timers.size, 0, `interval ${String(heartbeatIntervalMs)} must not create a timer`)
    assert.deepEqual(timers.intervals, [])
    await timers.tick()
    hb.stop()
    assert.equal(called, false)
    assert.equal(logs.length, 1)
    assert.match(logs[0], /heartbeats disabled/)
  }
})

test('a reaped job (404) logs lease loss once, invokes the cancellation callback exactly once and stops heartbeating; other errors are logged and retried', async () => {
  const logs = []
  const timers = manualTimers()
  let n = 0
  let leaseLostCalls = 0
  const hb = startJobHeartbeat({
    api: async () => {
      n += 1
      const error = new Error(n === 1 ? 'plane down' : 'gone')
      error.status = n === 1 ? 503 : 404
      throw error
    },
    job: { id: 'job1', heartbeatIntervalMs: 1_000 },
    log: (m) => logs.push(m),
    onLeaseLost: () => {
      leaseLostCalls += 1
    },
    ...timers,
  })
  await timers.tick() // 503: transient, retried — no cancellation
  assert.equal(leaseLostCalls, 0)
  await timers.tick() // 404: lease lost
  await timers.tick() // no further calls
  hb.stop()
  assert.equal(n, 2)
  assert.equal(leaseLostCalls, 1, 'the lease-loss callback fires exactly once')
  assert.equal(hb.leaseLost, true)
  assert.match(logs[0], /heartbeat failed: plane down/)
  assert.match(logs[1], /lease lost/)
  assert.equal(logs.length, 2)
})

test('a throwing lease-loss callback cannot break the heartbeat loop', async () => {
  const logs = []
  const timers = manualTimers()
  const hb = startJobHeartbeat({
    api: async () => {
      const error = new Error('gone')
      error.status = 404
      throw error
    },
    job: { id: 'job1', heartbeatIntervalMs: 1_000 },
    log: (m) => logs.push(m),
    onLeaseLost: () => {
      throw new Error('callback exploded')
    },
    ...timers,
  })
  await timers.tick()
  hb.stop()
  assert.equal(hb.leaseLost, true)
  assert.match(logs.join('\n'), /lease-loss callback failed: callback exploded/)
})
