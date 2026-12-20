import test from 'node:test'
import assert from 'node:assert/strict'
import { containerStabilitySignature } from '../lib/rollout.mjs'
import { composeActionArgs, makeDeployment, runUpdate } from './updateFixture.mjs'

test('container stability evidence parses start time and restart count or fails closed', () => {
  assert.equal(
    containerStabilitySignature('2025-01-01T00:00:00.000000000Z|3\n'),
    '2025-01-01T00:00:00.000000000Z|3'
  )
  for (const malformed of ['', '\n', 'no-pipe-here\n', '2025-01-01T00:00:00Z|notanumber\n']) {
    assert.throws(() => containerStabilitySignature(malformed), /malformed container stability/)
  }
})

test('a momentarily healthy but crash-looping plane never passes the control stage', async () => {
  const deployment = await makeDeployment()
  let restartCount = 0
  const { job: finished, mock } = await runUpdate(deployment, 'v0.8.0', {
    // compose ps remains healthy in this fixture, exactly like the brief up
    // window of a crash loop. Only Docker's start/restart evidence reveals
    // that the same plane process did not stay stable.
    planeStabilityEvidence: (_handle, execCalls) => {
      const rollbackCheckout = execCalls.some(
        (call) =>
          call.cmd === 'git' &&
          call.args.includes('checkout') &&
          call.args.at(-1) === 'refs/tags/v0.7.4'
      )
      if (!rollbackCheckout) restartCount += 1
      return `2025-01-01T00:00:00.000000000Z|${restartCount}`
    },
  })

  assert.equal(finished.status, 'FAILED')
  assert.equal(finished.step, 'control')
  assert.match(finished.error, /timed out waiting for service convergence/)
  assert.match(finished.error, /plane stability observation/)
  assert.match(finished.error, /rollback to v0\.7\.4 verified healthy/)
  assert.equal(finished.rollback?.verified, true)
  assert.ok(
    !finished.log.some((line) => line.includes('control: plane is healthy on the target version')),
    'the control stage must not report a crash-looping plane healthy'
  )

  const rollbackCheckoutIndex = mock.calls.findIndex(
    (call) =>
      call.cmd === 'git' &&
      call.args.includes('checkout') &&
      call.args.at(-1) === 'refs/tags/v0.7.4'
  )
  assert.ok(
    rollbackCheckoutIndex !== -1,
    'the failed target rollout rolled back to the old release'
  )
  const runtimeUpBeforeRollback = mock.calls.slice(0, rollbackCheckoutIndex).some((call) => {
    if (call.cmd !== 'docker' || call.args[0] !== 'compose') return false
    const action = composeActionArgs(call.args)
    return action[0] === 'up' && action.includes('of-host')
  })
  assert.equal(
    runtimeUpBeforeRollback,
    false,
    'the runtime stage must not start after the control plane fails its stability gate'
  )
})
