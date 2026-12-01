import test from 'node:test'
import assert from 'node:assert/strict'
import { PlaneApiError, RunnerError } from '../lib/errors.mjs'
import { CANCELED_ERROR_CODE, LEASE_LOST_ERROR_CODE, LeaseSupervisor } from '../lib/supervision.mjs'
import { flushAsync, manualClock, memoryLogger, planeJobDto, testDeploymentId } from './helpers.mjs'

const T0 = 1_700_000_000_000

/**
 * @param {number} offsetMs milliseconds after T0
 * @returns {string} ISO timestamp
 */
function isoAt(offsetMs) {
  return new Date(T0 + offsetMs).toISOString()
}

/**
 * @param {{
 *   heartbeat?: (jobId: string, runnerId: string) => Promise<unknown>,
 *   intervalMs?: number,
 *   marginMs?: number,
 *   clock?: ReturnType<typeof manualClock>,
 * }} [options]
 */
function supervisorFixture(options = {}) {
  const clock = options.clock ?? manualClock(T0)
  const logger = memoryLogger()
  const abortController = new AbortController()
  /** @type {{ jobId: string, runnerId: string }[]} */
  const heartbeats = []
  const planeClient = {
    /**
     * @param {string} jobId
     * @param {string} runnerId
     */
    async heartbeatJob(jobId, runnerId) {
      heartbeats.push({ jobId, runnerId })
      if (options.heartbeat) return options.heartbeat(jobId, runnerId)
      return planeJobDto()
    },
  }
  const supervisor = new LeaseSupervisor({
    planeClient,
    jobId: testDeploymentId,
    runnerId: 'runner-test',
    intervalMs: options.intervalMs ?? 1000,
    marginMs: options.marginMs ?? 200,
    abortController,
    logger,
    clock,
  })
  return { supervisor, clock, logger, abortController, heartbeats }
}

test('successful heartbeats extend the lease and never abort the work', async () => {
  const fixture = supervisorFixture({
    heartbeat: async () => planeJobDto({ leaseExpiresAt: isoAt(60_000) }),
  })
  fixture.supervisor.start()
  fixture.clock.advance(1000)
  await flushAsync()
  fixture.clock.advance(1000)
  await flushAsync()
  assert.equal(fixture.heartbeats.length, 2)
  assert.equal(fixture.heartbeats[0]?.jobId, testDeploymentId)
  assert.equal(fixture.heartbeats[0]?.runnerId, 'runner-test')
  assert.equal(fixture.supervisor.leaseExpiresAtMs, T0 + 60_000)
  assert.equal(fixture.abortController.signal.aborted, false)
  assert.equal(fixture.supervisor.leaseLost, null)
  fixture.supervisor.assertActive('build')
  fixture.supervisor.stop()
  assert.equal(fixture.clock.pendingCount, 0)
})

test('timer scheduling is serialized and stops cleanly', async () => {
  const fixture = supervisorFixture()
  fixture.supervisor.start()
  assert.equal(fixture.clock.pendingCount, 1)
  fixture.clock.advance(1000)
  await flushAsync()
  // After the beat settles the next heartbeat is scheduled exactly once.
  assert.equal(fixture.clock.pendingCount, 1)
  fixture.supervisor.stop()
  assert.equal(fixture.clock.pendingCount, 0)
  fixture.clock.advance(10_000)
  await flushAsync()
  assert.equal(fixture.heartbeats.length, 1, 'no heartbeats after stop')
})

test('overlapping beats are prevented while one heartbeat is in flight', async () => {
  /** @type {(value: unknown) => void} */
  let releaseHeartbeat = () => {}
  const gate = new Promise((resolve) => {
    releaseHeartbeat = resolve
  })
  let calls = 0
  const fixture = supervisorFixture({
    heartbeat: async () => {
      calls += 1
      await gate
      return planeJobDto()
    },
  })
  const first = fixture.supervisor.beat()
  // The first beat is in flight now (blocked on the gate); a second must not overlap.
  const second = fixture.supervisor.beat()
  assert.equal(calls, 1)
  releaseHeartbeat(planeJobDto())
  await first
  await second
  await flushAsync()
  assert.equal(calls, 1)
})

test('cancelRequestedAt in a heartbeat response aborts in-flight work and fails checkpoints with exact CANCELED', async () => {
  const fixture = supervisorFixture({
    heartbeat: async () => planeJobDto({ cancelRequestedAt: isoAt(500) }),
  })
  fixture.supervisor.start()
  fixture.clock.advance(1000)
  await flushAsync()
  assert.equal(fixture.supervisor.cancelRequestedAt, isoAt(500))
  assert.equal(fixture.abortController.signal.aborted, true)
  assert.throws(
    () => fixture.supervisor.assertActive('build'),
    (error) => {
      assert.ok(error instanceof RunnerError)
      assert.equal(error.code, CANCELED_ERROR_CODE)
      assert.equal(error.code, 'CANCELED')
      return true
    }
  )
  assert.equal(
    fixture.logger.entries.some(
      (entry) => entry.level === 'warn' && entry.message.includes('cancellation requested')
    ),
    true
  )
})

test('cancelRequestedAt in observed state responses is honored even without a heartbeat', () => {
  const fixture = supervisorFixture()
  fixture.supervisor.observe(
    planeJobDto({ cancelRequestedAt: isoAt(100), leaseExpiresAt: isoAt(900_000) })
  )
  assert.equal(fixture.supervisor.cancelRequestedAt, isoAt(100))
  assert.equal(fixture.abortController.signal.aborted, true)
  assert.equal(fixture.supervisor.leaseExpiresAtMs, T0 + 900_000)
})

test('malformed or partial job observations are ignored defensively', () => {
  const fixture = supervisorFixture()
  fixture.supervisor.observe(null)
  fixture.supervisor.observe({ leaseExpiresAt: 'not-a-date', cancelRequestedAt: 42 })
  fixture.supervisor.observe([])
  assert.equal(fixture.supervisor.cancelRequestedAt, null)
  assert.equal(fixture.supervisor.leaseExpiresAtMs, null)
  assert.equal(fixture.abortController.signal.aborted, false)
  fixture.supervisor.assertActive('clone')
})

test('a heartbeat rejected for wrong ownership declares the lease lost and aborts', async () => {
  const fixture = supervisorFixture({
    heartbeat: async () => {
      throw new PlaneApiError(
        409,
        'plane request rejected: deployment is owned by a different runner',
        {
          planeCode: 'VRT_GIT_DEPLOYMENT_RUNNER_MISMATCH',
          step: 'heartbeat',
        }
      )
    },
  })
  fixture.supervisor.observe(planeJobDto({ leaseExpiresAt: isoAt(900_000) }))
  fixture.supervisor.start()
  fixture.clock.advance(1000)
  await flushAsync()
  assert.equal(fixture.supervisor.leaseLost?.reason, 'rejected')
  assert.equal(fixture.abortController.signal.aborted, true)
  assert.throws(
    () => fixture.supervisor.assertActive('build'),
    (error) => {
      assert.ok(error instanceof RunnerError)
      assert.equal(error.code, LEASE_LOST_ERROR_CODE)
      return true
    }
  )
})

test('lease expiry rejection and no-longer-executing rejection both fence the runner', async () => {
  for (const planeCode of [
    'VRT_GIT_DEPLOYMENT_LEASE_EXPIRED',
    'VRT_GIT_DEPLOYMENT_INVALID_TRANSITION',
  ]) {
    const fixture = supervisorFixture({
      heartbeat: async () => {
        throw new PlaneApiError(409, 'plane request rejected: fenced', {
          planeCode,
          step: 'heartbeat',
        })
      },
    })
    fixture.supervisor.observe(planeJobDto({ leaseExpiresAt: isoAt(900_000) }))
    await fixture.supervisor.beat()
    assert.equal(fixture.supervisor.leaseLost?.reason, 'rejected', planeCode)
    assert.equal(fixture.abortController.signal.aborted, true)
  }
})

test('authentication failure is a definite loss while a server error is transient', async () => {
  const unauthorized = supervisorFixture({
    heartbeat: async () => {
      throw new PlaneApiError(401, 'plane request rejected: Invalid git runner token', {
        planeCode: 'VRT_GIT_RUNNER_UNAUTHORIZED',
        step: 'heartbeat',
      })
    },
  })
  await unauthorized.supervisor.beat()
  assert.equal(unauthorized.supervisor.leaseLost?.reason, 'rejected')

  const serverError = supervisorFixture({
    heartbeat: async () => {
      throw new PlaneApiError(500, 'plane request rejected: internal', { step: 'heartbeat' })
    },
  })
  serverError.supervisor.observe(planeJobDto({ leaseExpiresAt: isoAt(900_000) }))
  await serverError.supervisor.beat()
  assert.equal(serverError.supervisor.leaseLost, null)
  assert.equal(serverError.supervisor.transientFailures, 1)
  assert.equal(serverError.abortController.signal.aborted, false)
})

test('transient network failures are tolerated while the lease deadline is far away', async () => {
  const fixture = supervisorFixture({
    heartbeat: async () => {
      throw new PlaneApiError(0, 'plane request timed out', { step: 'heartbeat' })
    },
  })
  fixture.supervisor.observe(planeJobDto({ leaseExpiresAt: isoAt(900_000) }))
  await fixture.supervisor.beat()
  await fixture.supervisor.beat()
  assert.equal(fixture.supervisor.leaseLost, null)
  assert.equal(fixture.supervisor.transientFailures, 2)
  assert.equal(fixture.abortController.signal.aborted, false)
  assert.equal(
    fixture.logger.entries.filter(
      (entry) => entry.level === 'warn' && entry.message.includes('transient heartbeat failure')
    ).length,
    2
  )
  fixture.supervisor.assertActive('build')
})

test('transient failures past the lease safety margin declare the lease lost and abort', async () => {
  let fail = true
  const fixture = supervisorFixture({
    heartbeat: async () => {
      if (fail) throw new PlaneApiError(0, 'plane request failed', { step: 'heartbeat' })
      return planeJobDto({ leaseExpiresAt: isoAt(900_000) })
    },
  })
  // Lease expires at T0+10_000; margin is 200ms, so loss is declared once the
  // clock reaches T0+9_800 without a successful renewal.
  fixture.supervisor.observe(planeJobDto({ leaseExpiresAt: isoAt(10_000) }))
  fixture.clock.advance(5_000)
  await fixture.supervisor.beat()
  assert.equal(fixture.supervisor.leaseLost, null, 'still inside the lease window')
  fixture.clock.advance(4_700)
  await fixture.supervisor.beat()
  assert.equal(fixture.supervisor.leaseLost, null, 'one renewal attempt left before the margin')
  fixture.clock.advance(200)
  await fixture.supervisor.beat()
  assert.equal(fixture.supervisor.leaseLost?.reason, 'deadline')
  assert.equal(fixture.abortController.signal.aborted, true)
  // Once declared, the loss is final even if the plane becomes reachable again.
  fail = false
  await fixture.supervisor.beat()
  assert.equal(fixture.supervisor.leaseLost?.reason, 'deadline')
})

test('heartbeat recovery clears transient failure counting', async () => {
  let fail = true
  const fixture = supervisorFixture({
    heartbeat: async () => {
      if (fail) throw new PlaneApiError(0, 'plane request failed', { step: 'heartbeat' })
      return planeJobDto({ leaseExpiresAt: isoAt(900_000) })
    },
  })
  fixture.supervisor.observe(planeJobDto({ leaseExpiresAt: isoAt(900_000) }))
  await fixture.supervisor.beat()
  assert.equal(fixture.supervisor.transientFailures, 1)
  fail = false
  await fixture.supervisor.beat()
  assert.equal(fixture.supervisor.transientFailures, 0)
  assert.equal(
    fixture.logger.entries.some((entry) => entry.message.includes('heartbeat recovered')),
    true
  )
})

test('an unrenewed lease deadline trips checkpoints even without any heartbeat rejection', () => {
  const fixture = supervisorFixture()
  // Short lease: expires at T0+1000 with margin 200. No heartbeat ever renews it.
  fixture.supervisor.observe(planeJobDto({ leaseExpiresAt: isoAt(1000) }))
  fixture.clock.advance(500)
  fixture.supervisor.assertActive('build')
  fixture.clock.advance(300)
  assert.throws(
    () => fixture.supervisor.assertActive('artifact'),
    (error) => {
      assert.ok(error instanceof RunnerError)
      assert.equal(error.code, LEASE_LOST_ERROR_CODE)
      return true
    }
  )
  assert.equal(fixture.supervisor.leaseLost?.reason, 'deadline')
  assert.equal(fixture.abortController.signal.aborted, true)
})

test('loss declaration is final and does not flap on later rejection kinds', async () => {
  const fixture = supervisorFixture({
    heartbeat: async () => {
      throw new PlaneApiError(409, 'plane request rejected: mismatch', {
        planeCode: 'VRT_GIT_DEPLOYMENT_RUNNER_MISMATCH',
        step: 'heartbeat',
      })
    },
  })
  fixture.supervisor.observe(planeJobDto({ leaseExpiresAt: isoAt(900_000) }))
  await fixture.supervisor.beat()
  const first = fixture.supervisor.leaseLost
  await fixture.supervisor.beat()
  assert.equal(fixture.supervisor.leaseLost, first)
})
