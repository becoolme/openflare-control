import test from 'node:test'
import assert from 'node:assert/strict'
import { PlaneApiError, Redactor } from 'openflare-runner-core'
import { BuildRunnerService } from '../lib/runner.mjs'
import {
  BlockingExecutor,
  buildClaim,
  config,
  deferred,
  FakePlaneClient,
  FakeWorkspaceManager,
  leaseView,
  muteLogger,
} from './helpers.mjs'

const HEARTBEAT_MS = 100

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} [ms]
 * @returns {Promise<T>}
 */
function timeout(promise, ms = 2000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('test timed out')), ms)),
  ])
}

/**
 * @param {(buildId: string, runnerId: string, attempt: number) => Promise<Record<string, unknown>>} heartbeat
 * @param {{
 *   claim?: unknown,
 *   config?: Partial<import('../lib/config.mjs').BuildRunnerConfig>,
 * }} [options]
 */
function service(heartbeat, options = {}) {
  const started = deferred()
  const executor = new BlockingExecutor(() => started.resolve(undefined))
  const plane = new FakePlaneClient({
    claim: 'claim' in options ? options.claim : buildClaim({ heartbeatIntervalMs: HEARTBEAT_MS }),
    heartbeat: async (buildId, runnerId, attempt) => {
      // Cancel only after the executor is genuinely in flight, so the test
      // exercises aborting live work rather than a pre-start check.
      await started.promise
      return heartbeat(buildId, runnerId, attempt)
    },
  })
  const workspaces = new FakeWorkspaceManager()
  /** @type {string[]} */
  const messages = []
  const runner = new BuildRunnerService({
    config: config(options.config),
    planeClient: plane,
    executor,
    workspaceManager: workspaces,
    redactor: new Redactor(),
    logger: muteLogger(messages),
    sleep: async () => {},
  })
  return { executor, messages, plane, runner, workspaces }
}

test('operator cancellation aborts live work on the next heartbeat and cleans up', async () => {
  const { executor, plane, runner, workspaces } = service(async () =>
    leaseView({ cancelRequested: true })
  )

  const result = await timeout(runner.runOnce())

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'CANCELED')
  assert.equal(result.failureReported, true)
  assert.equal(executor.started, true)
  assert.equal(executor.aborted, true)
  assert.equal(executor.completed, false)
  assert.ok(plane.heartbeats >= 1)
  assert.deepEqual(workspaces.cleaned, [buildClaim().deploymentId])
  assert.equal(plane.failures.at(-1)?.failure.errorCode, 'CANCELED')
})

test('a supersede flag aborts live work with the superseded terminal code', async () => {
  const { executor, plane, runner, workspaces } = service(async () =>
    leaseView({ supersedeRequested: true })
  )

  const result = await timeout(runner.runOnce())

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'SUPERSEDED')
  assert.equal(executor.aborted, true)
  assert.equal(executor.completed, false)
  assert.deepEqual(workspaces.cleaned, [buildClaim().deploymentId])
  assert.equal(plane.failures.at(-1)?.failure.errorCode, 'SUPERSEDED')
})

test('a lost lease aborts live work instead of reporting a false outcome', async () => {
  const { executor, plane, runner, workspaces } = service(async () => {
    throw new PlaneApiError(409, 'attempt fenced', { planeCode: 'OF_BUILD_ATTEMPT_FENCED' })
  })

  const result = await timeout(runner.runOnce())

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'RUNNER_LEASE_LOST')
  assert.equal(executor.aborted, true)
  assert.equal(executor.completed, false)
  assert.deepEqual(workspaces.cleaned, [buildClaim().deploymentId])
  assert.equal(plane.failures.at(-1)?.failure.errorCode, 'RUNNER_LEASE_LOST')
  assert.equal(plane.failures.at(-1)?.failure.metadata?.leaseLossReason, 'rejected')
})

test('an expired lease deadline refuses to start work at all', async () => {
  const { executor, runner } = service(
    async () => {
      throw new PlaneApiError(0, 'plane request timed out')
    },
    {
      claim: buildClaim({
        heartbeatIntervalMs: HEARTBEAT_MS,
        leaseExpiresAt: new Date(Date.now() - 1000).toISOString(),
      }),
    }
  )

  const result = await timeout(runner.runOnce())

  assert.equal(result.errorCode, 'RUNNER_LEASE_LOST')
  assert.equal(executor.started, false)
  assert.equal(executor.completed, false)
})
