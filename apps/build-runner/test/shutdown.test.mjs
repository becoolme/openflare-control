import test from 'node:test'
import assert from 'node:assert/strict'
import { Redactor } from 'openflare-runner-core'
import { BuildRunnerService } from '../lib/runner.mjs'
import {
  BlockingExecutor,
  buildClaim,
  config,
  deferred,
  FakePlaneClient,
  FakeWorkspaceManager,
  muteLogger,
  RUNNER_ID,
} from './helpers.mjs'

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
 * @param {{ executor?: import('../lib/executor.mjs').BuildExecutor, config?: Partial<import('../lib/config.mjs').BuildRunnerConfig> }} [options]
 */
function service(options = {}) {
  const plane = new FakePlaneClient({
    claim: buildClaim({ heartbeatIntervalMs: 100 }),
  })
  const workspaces = new FakeWorkspaceManager()
  /** @type {string[]} */
  const messages = []
  const runner = new BuildRunnerService({
    config: config(options.config),
    planeClient: plane,
    executor: options.executor ?? new BlockingExecutor(),
    workspaceManager: workspaces,
    redactor: new Redactor(),
    logger: muteLogger(messages),
    sleep: async () => {},
  })
  return { messages, plane, runner, workspaces }
}

test('shutdown during a build releases the lease instead of failing the build', async () => {
  const started = deferred()
  const executor = new BlockingExecutor(() => started.resolve(undefined))
  const { plane, runner, workspaces } = service({
    executor,
    config: { shutdownGraceMs: 50 },
  })

  const run = runner.runOnce()
  await timeout(started.promise)
  runner.stop()
  // The grace period has not elapsed, so live work is not aborted yet.
  assert.equal(executor.aborted, false)

  const result = await timeout(run)

  assert.equal(result.outcome, 'released')
  assert.equal(result.released, true)
  assert.equal(result.failureReported, false)
  assert.equal(executor.aborted, true)
  assert.equal(executor.completed, false)
  // No terminal failure was reported for a routine restart.
  assert.deepEqual(plane.failures, [])
  assert.deepEqual(plane.releases, [
    { buildId: buildClaim().buildId, runnerId: RUNNER_ID, attempt: 1 },
  ])
  assert.deepEqual(workspaces.cleaned, [buildClaim().deploymentId])

  // Shutdown stops claiming: a further runOnce never reaches the plane.
  const claimsBefore = plane.claimCalls.length
  assert.deepEqual(await runner.runOnce(), { claimed: false })
  assert.equal(plane.claimCalls.length, claimsBefore)

  // The released build is claimable again as the next attempt.
  const reclaimed = await plane.claimBuild(RUNNER_ID)
  assert.equal(reclaimed?.buildId, buildClaim().buildId)
  assert.equal(reclaimed?.attempt, 2)
})

test('a build that finishes within the shutdown grace reports its genuine outcome', async () => {
  const started = deferred()
  const gate = deferred()
  const executor = {
    started: false,
    aborted: false,
    /** @param {import('../lib/executor.mjs').BuildExecutorInput} input */
    async execute(input) {
      this.started = true
      started.resolve(undefined)
      await Promise.race([
        gate.promise,
        new Promise((_, reject) => {
          input.signal.addEventListener(
            'abort',
            () => {
              this.aborted = true
              reject(new Error('aborted'))
            },
            { once: true }
          )
        }),
      ])
      return {
        outcome: /** @type {const} */ ('succeeded'),
        digest: `sha256:${'0'.repeat(64)}`,
        image: 'registry.example.test/team-a/api:build',
      }
    },
  }
  const { plane, runner } = service({
    executor,
    config: { shutdownGraceMs: 60_000 },
  })

  const run = runner.runOnce()
  await timeout(started.promise)
  runner.stop()
  // Let the build finish well inside the grace period.
  gate.resolve(undefined)
  const result = await timeout(run)

  assert.equal(executor.aborted, false)
  // The skeleton still fails closed on completion, and that genuine
  // outcome is reported terminally instead of being released.
  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'BUILD_COMPLETE_UNAVAILABLE')
  assert.equal(result.failureReported, true)
  assert.deepEqual(plane.releases, [])
  assert.equal(plane.failures.length, 1)
})

test('a second shutdown signal forces the abort without waiting out the grace', async () => {
  const started = deferred()
  const executor = new BlockingExecutor(() => started.resolve(undefined))
  const { plane, runner } = service({
    executor,
    config: { shutdownGraceMs: 60_000 },
  })

  const run = runner.runOnce()
  await timeout(started.promise)
  runner.stop()
  assert.equal(executor.aborted, false)
  runner.stop()

  const result = await timeout(run)
  assert.equal(result.outcome, 'released')
  assert.equal(executor.aborted, true)
  assert.deepEqual(plane.failures, [])
  assert.equal(plane.releases.length, 1)
})

test('a shutdown that cannot release the lease still sends no terminal failure', async () => {
  const started = deferred()
  const executor = new BlockingExecutor(() => started.resolve(undefined))
  const { messages, plane, runner } = service({
    executor,
    config: { shutdownGraceMs: 10 },
  })
  plane.releaseError = new Error('plane unreachable')

  const run = runner.runOnce()
  await timeout(started.promise)
  runner.stop()
  const result = await timeout(run)

  // The lease is left to expire (the plane requeues from there); the build
  // is not failed terminally by this runner.
  assert.equal(result.outcome, 'released')
  assert.equal(result.released, false)
  assert.deepEqual(plane.failures, [])
  assert.equal(
    messages.some((message) => message.includes('lease will expire')),
    true
  )
})
