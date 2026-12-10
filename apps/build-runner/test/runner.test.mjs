import test from 'node:test'
import assert from 'node:assert/strict'
import { Redactor } from 'openflare-runner-core'
import { FakeBuildExecutor } from '../lib/executor.mjs'
import { BuildRunnerService } from '../lib/runner.mjs'
import {
  BUILD_SECRET,
  buildClaim,
  config,
  FakePlaneClient,
  FakeWorkspaceManager,
  muteLogger,
  PUSH_PASSWORD,
  RUNNER_ID,
} from './helpers.mjs'

/**
 * @param {{
 *   claim?: unknown,
 *   config?: Partial<import('../lib/config.mjs').BuildRunnerConfig>,
 *   executor?: import('../lib/executor.mjs').BuildExecutor,
 * }} [options]
 */
function service(options = {}) {
  /** @type {string[]} */
  const messages = []
  const redactor = new Redactor()
  const plane = new FakePlaneClient({ claim: 'claim' in options ? options.claim : buildClaim() })
  const workspaces = new FakeWorkspaceManager()
  const runner = new BuildRunnerService({
    config: config(options.config),
    planeClient: plane,
    executor: options.executor ?? new FakeBuildExecutor(),
    workspaceManager: workspaces,
    redactor,
    logger: muteLogger(messages),
    sleep: async () => {},
  })
  return { messages, plane, redactor, runner, workspaces }
}

test('a claimed build records stages, reports a terminal failure and cleans up', async () => {
  const { messages, plane, redactor, runner, workspaces } = service()

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'BUILD_EXECUTOR_UNAVAILABLE')
  assert.equal(result.failureReported, true)
  assert.deepEqual(
    plane.transitions.map((entry) => entry.state),
    ['BUILDING', 'PUSHING']
  )
  assert.deepEqual(
    plane.stageLogs.map((entry) => entry.stage),
    ['prepare', 'build', 'push']
  )
  assert.equal(plane.stageLogs[0].data.runnerId, RUNNER_ID)
  assert.equal(plane.stageLogs[0].data.attempt, 1)
  assert.equal(plane.failures.length, 1)
  assert.equal(plane.failures[0].failure.errorCode, 'BUILD_EXECUTOR_UNAVAILABLE')
  assert.deepEqual(workspaces.created, [buildClaim().deploymentId])
  assert.deepEqual(workspaces.cleaned, [buildClaim().deploymentId])
  // Per-build secrets are dropped from the long-lived redactor.
  assert.equal(redactor.containsRegisteredSecret(BUILD_SECRET), false)
  assert.equal(redactor.containsRegisteredSecret(PUSH_PASSWORD), false)
  assert.equal(
    messages.some((message) => message.includes(BUILD_SECRET)),
    false
  )
})

test('stage logs and failure reports never carry a build or push secret', async () => {
  const executor = new FakeBuildExecutor({
    mode: 'fail',
    errorCode: 'BUILD_COMMAND_FAILED',
    errorMessage: `build failed with ${BUILD_SECRET} and ${PUSH_PASSWORD}`,
    buildOutput: `NPM_TOKEN=${BUILD_SECRET}`,
    pushOutput: `registry password ${PUSH_PASSWORD}`,
  })
  const { messages, plane, runner } = service({ executor })

  await runner.runOnce()

  const serializedLogs = JSON.stringify(plane.stageLogs)
  const serializedFailure = JSON.stringify(plane.failures)
  for (const secret of [BUILD_SECRET, PUSH_PASSWORD]) {
    assert.equal(serializedLogs.includes(secret), false)
    assert.equal(serializedFailure.includes(secret), false)
    assert.equal(messages.join('\n').includes(secret), false)
  }
  assert.equal(serializedLogs.includes('[redacted]'), true)
  assert.equal(serializedFailure.includes('[redacted]'), true)
})

test('a claim with missing limits is refused before any workspace or executor work', async () => {
  let executed = false
  const executor = {
    async execute() {
      executed = true
      throw new Error('must not run')
    },
  }
  const { plane, runner, workspaces } = service({
    claim: buildClaim({ limits: undefined }),
    executor,
  })

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'BUILD_LIMITS_INVALID')
  assert.equal(result.failureReported, true)
  assert.equal(executed, false)
  assert.deepEqual(workspaces.created, [])
  assert.deepEqual(plane.transitions, [])
  assert.equal(plane.failures.length, 1)
})

test('a successful fake build fails closed until the complete endpoint exists', async () => {
  const { plane, runner, workspaces } = service({
    executor: new FakeBuildExecutor({ mode: 'succeed' }),
  })

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'BUILD_COMPLETE_UNAVAILABLE')
  assert.equal(plane.failures.length, 1)
  assert.equal(plane.failures[0].failure.metadata?.digest, `sha256:${'0'.repeat(64)}`)
  assert.deepEqual(workspaces.cleaned, [buildClaim().deploymentId])
})

test('runOnce stays idle when the plane has no claim', async () => {
  const { runner, workspaces } = service({ claim: null })
  const result = await runner.runOnce()
  assert.deepEqual(result, { claimed: false })
  assert.deepEqual(workspaces.created, [])
})
