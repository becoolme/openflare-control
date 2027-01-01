import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PlaneApiError, RunnerError, Redactor } from 'openflare-runner-core'
import { GitRunnerService } from '../lib/runner.mjs'
import {
  flushAsync,
  manualClock,
  memoryLogger,
  planeJobDto,
  sha256Hex,
  testConfig,
  testDeploymentId,
  testInstallationToken,
  testJob,
  testToken,
} from './helpers.mjs'

const T0 = 1_700_000_000_000

/** @param {number} epochMs @returns {string} ISO timestamp */
function iso(epochMs) {
  return new Date(epochMs).toISOString()
}

/**
 * Flush microtask/immediate rounds until the condition holds. Bounded so a
 * harness mistake fails the test instead of hanging it.
 *
 * @param {() => boolean} condition
 * @param {number} [rounds]
 */
async function waitFor(condition, rounds = 200) {
  for (let index = 0; index < rounds; index += 1) {
    if (condition()) return
    await flushAsync(1)
  }
  assert.ok(condition(), 'condition was not reached while flushing the harness')
}

/** Controllable gate for blocking a phase in the middle of execution. */
function gate() {
  /** @type {(value?: unknown) => void} */
  let resolveFn = () => {}
  /** @type {(error: unknown) => void} */
  let rejectFn = () => {}
  const promise = new Promise((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return {
    promise,
    /** @type {(value?: unknown) => void} */
    resolve: (value) => resolveFn(value),
    /** @type {(error: unknown) => void} */
    reject: (error) => rejectFn(error),
  }
}

/**
 * Block a phase until the test releases the gate or the abort signal fires.
 * Mirrors how real clone/build child-process executors behave on abort.
 *
 * @param {AbortSignal | undefined} signal
 * @param {ReturnType<typeof gate>} blocker
 * @param {() => unknown} abortError error thrown when the signal fires
 * @param {() => unknown} [settled] value produced when the gate resolves
 */
function blockUntilReleased(signal, blocker, abortError, settled) {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      reject(abortError())
    }
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    blocker.promise.then(
      () => {
        cleanup()
        resolve(settled ? settled() : undefined)
      },
      (error) => {
        cleanup()
        reject(error)
      }
    )
  })
}

/**
 * Fully controlled execution harness: manual clock driving heartbeat timers,
 * a stateful mock plane whose cancellation/lease behavior the test scripts,
 * and individually gateable execution phases.
 *
 * @param {{
 *   leaseMs?: number,
 *   claim?: unknown,
 *   blockClone?: boolean,
 *   blockBuild?: boolean,
 *   blockValidate?: boolean,
 *   blockUpload?: boolean,
 *   blockDeploy?: boolean,
 *   blockVerify?: boolean,
 *   deployIgnoresAbort?: boolean,
 *   verifyIgnoresAbort?: boolean,
 *   failError?: unknown,
 * }} [options]
 */
function harnessFixture(options = {}) {
  const clock = manualClock(T0)
  const leaseMs = options.leaseMs ?? 900_000
  const logger = memoryLogger()
  const redactor = new Redactor([testToken])
  /** Test-controlled plane state. */
  const planeState = {
    /** @type {string | null} ISO timestamp once the operator cancels */
    cancelRequestedAt: null,
    /** @type {unknown} error thrown by heartbeats while set */
    heartbeatError: null,
  }
  /** @type {Record<string, unknown>[]} */
  const planeCalls = []
  const plane = {
    state: planeState,
    calls: planeCalls,
    /** @param {string} runnerId */
    async claimJob(runnerId) {
      planeCalls.push({ type: 'claim', runnerId })
      return (
        options.claim ??
        testJob({
          leaseExpiresAt: iso(clock.now() + leaseMs),
          heartbeatAt: iso(clock.now()),
        })
      )
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     */
    async heartbeatJob(jobId, runnerId) {
      planeCalls.push({ type: 'heartbeat', jobId, runnerId })
      if (planeState.heartbeatError) throw planeState.heartbeatError
      return planeJobDto({
        leaseExpiresAt: iso(clock.now() + leaseMs),
        heartbeatAt: iso(clock.now()),
        cancelRequestedAt: planeState.cancelRequestedAt,
      })
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {string} state
     * @param {Record<string, unknown>} patch
     */
    async transitionJob(jobId, runnerId, state, patch) {
      planeCalls.push({ type: 'state', jobId, runnerId, state, patch })
      return planeJobDto({
        status: state,
        leaseExpiresAt: iso(clock.now() + leaseMs),
        cancelRequestedAt: planeState.cancelRequestedAt,
      })
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {Record<string, unknown>} result
     */
    async completeJob(jobId, runnerId, result) {
      planeCalls.push({ type: 'complete', jobId, runnerId, result })
      return planeJobDto()
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {Record<string, unknown>} failure
     */
    async failJob(jobId, runnerId, failure) {
      planeCalls.push({ type: 'fail', jobId, runnerId, failure })
      if (options.failError) throw options.failError
      return planeJobDto()
    },
  }

  const github = {
    /** @param {string} installationId */
    async createInstallationToken(installationId) {
      void installationId
      return { token: testInstallationToken, expiresAt: null }
    },
    /** @param {Record<string, unknown>} input */
    async createCommitStatus(input) {
      void input
    },
  }
  const workspaceState = { cleaned: 0 }
  const workspace = {
    /** @param {string} deploymentId */
    async create(deploymentId) {
      const rootDir = await mkdtemp(join(tmpdir(), `ofgit-${deploymentId}-`))
      const repoDir = join(rootDir, 'repo')
      const artifactDir = join(rootDir, 'artifact')
      const homeDir = join(rootDir, 'home')
      await mkdir(repoDir)
      await mkdir(join(artifactDir, 'artifact'), { recursive: true })
      await mkdir(homeDir)
      return {
        rootDir,
        repoDir,
        artifactDir,
        homeDir,
        async cleanup() {
          workspaceState.cleaned += 1
          await rm(rootDir, { recursive: true, force: true })
        },
      }
    },
  }

  const gates = {
    clone: gate(),
    build: gate(),
    validate: gate(),
    upload: gate(),
    deploy: gate(),
    verify: gate(),
  }
  const started = {
    clone: false,
    build: false,
    validate: false,
    upload: false,
    deploy: false,
    verify: false,
  }
  /** @type {Record<string, unknown>[]} */
  const buildCalls = []
  /** @type {Record<string, unknown>[]} */
  const cloneCalls = []
  /** @type {Record<string, unknown>[]} */
  const deployCalls = []

  /**
   * @param {'clone' | 'build' | 'validate' | 'upload' | 'deploy' | 'verify'} phase
   * @param {AbortSignal | undefined} signal
   * @param {string} abortCode
   * @param {boolean | undefined} blocked
   * @param {boolean} [ignoresAbort]
   * @param {() => unknown} [settled]
   */
  const runPhase = (phase, signal, abortCode, blocked, ignoresAbort, settled) => {
    started[phase] = true
    if (!blocked) {
      return Promise.resolve(settled ? settled() : undefined)
    }
    const blocker = gates[phase]
    if (ignoresAbort) {
      return blocker.promise.then(() => (settled ? settled() : undefined))
    }
    return blockUntilReleased(
      signal,
      blocker,
      () => new RunnerError(abortCode, `${phase} aborted by the runner`, { step: phase }),
      settled
    )
  }

  const deployResult = () => ({
    versionId: 'version-1',
    artifactDigest: sha256Hex(),
    planeRevision: 42,
    metadata: { producer: 'test' },
  })

  const cloner = {
    /** @param {Record<string, unknown>} input */
    async cloneExactCommit(input) {
      cloneCalls.push(input)
      await runPhase(
        'clone',
        /** @type {AbortSignal | undefined} */ (input.signal),
        'GIT_CLONE_CANCELED',
        options.blockClone
      )
    },
  }
  const buildExecutor = {
    /** @param {Record<string, unknown>} input */
    async execute(input) {
      buildCalls.push(input)
      await runPhase(
        'build',
        /** @type {AbortSignal | undefined} */ (input.signal),
        'BUILD_CANCELED',
        options.blockBuild
      )
      return {}
    },
  }
  const artifactPipeline = {
    /** @param {Record<string, unknown>} input */
    async validateArtifact(input) {
      await runPhase(
        'validate',
        /** @type {AbortSignal | undefined} */ (input.signal),
        'ARTIFACT_VALIDATE_CANCELED',
        options.blockValidate
      )
      return { validated: true }
    },
    /** @param {Record<string, unknown>} input */
    async uploadArtifact(input) {
      await runPhase(
        'upload',
        /** @type {AbortSignal | undefined} */ (input.signal),
        'ARTIFACT_UPLOAD_CANCELED',
        options.blockUpload
      )
      return { uploaded: true }
    },
    /** @param {Record<string, unknown>} input */
    async deployArtifact(input) {
      deployCalls.push(input)
      return runPhase(
        'deploy',
        /** @type {AbortSignal | undefined} */ (input.signal),
        'DEPLOY_ABORTED',
        options.blockDeploy,
        options.deployIgnoresAbort,
        deployResult
      )
    },
    /** @param {Record<string, unknown>} input */
    async verifyDeployment(input) {
      return runPhase(
        'verify',
        /** @type {AbortSignal | undefined} */ (input.signal),
        'VERIFY_ABORTED',
        options.blockVerify,
        options.verifyIgnoresAbort,
        () => ({ probe: 'ok' })
      )
    },
  }

  const service = new GitRunnerService({
    config: testConfig({ heartbeatIntervalMs: 1000, leaseMarginMs: 200 }),
    planeClient: /** @type {never} */ (plane),
    githubClient: /** @type {never} */ (github),
    cloner,
    buildExecutor,
    artifactPipeline: /** @type {never} */ (artifactPipeline),
    workspaceManager: /** @type {never} */ (workspace),
    redactor,
    logger,
    clock,
    sleep: async () => {},
  })
  return {
    service,
    plane,
    clock,
    logger,
    gates,
    started,
    buildCalls,
    cloneCalls,
    deployCalls,
    workspaceState,
  }
}

/** @param {Record<string, unknown>[]} calls @returns {string[]} */
function planeCallSequence(calls) {
  return calls.map((call) => (call.type === 'state' ? String(call.state) : String(call.type)))
}

/** @param {Record<string, unknown>[]} calls */
function failCall(calls) {
  const failure = calls.find((call) => call.type === 'fail')
  assert.ok(failure, 'expected a terminal failure report')
  return /** @type {Record<string, unknown>} */ (failure.failure)
}

/**
 * @param {Record<string, unknown>[]} calls phase invocation records
 * @returns {AbortSignal} the signal the phase was invoked with
 */
function phaseSignal(calls) {
  const input = calls[0]
  assert.ok(input, 'expected at least one phase invocation')
  return /** @type {AbortSignal} */ (input.signal)
}

test('heartbeats continue throughout a long build phase and stop after completion', async () => {
  const fixture = harnessFixture({ blockBuild: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.build)
  assert.equal(fixture.plane.calls.filter((call) => call.type === 'heartbeat').length, 0)

  fixture.clock.advance(1000)
  await flushAsync()
  fixture.clock.advance(1000)
  await flushAsync()
  const duringBuild = fixture.plane.calls.filter((call) => call.type === 'heartbeat').length
  assert.equal(duringBuild, 2, 'heartbeats fired while the build child was still running')
  for (const call of fixture.plane.calls.filter((entry) => entry.type === 'heartbeat')) {
    assert.equal(call.jobId, testDeploymentId)
    assert.equal(call.runnerId, 'runner-test')
  }

  fixture.gates.build.resolve()
  const result = await runPromise
  assert.equal(result.outcome, 'succeeded')

  const total = fixture.plane.calls.filter((call) => call.type === 'heartbeat').length
  fixture.clock.advance(10_000)
  await flushAsync()
  assert.equal(
    fixture.plane.calls.filter((call) => call.type === 'heartbeat').length,
    total,
    'no heartbeats after the job reached a terminal report'
  )
  assert.equal(fixture.workspaceState.cleaned, 1)
})

test('operator cancellation during clone is prompt and reported with exact code CANCELED', async () => {
  const fixture = harnessFixture({ blockClone: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.clone)

  fixture.plane.state.cancelRequestedAt = iso(fixture.clock.now())
  fixture.clock.advance(1000)
  await flushAsync()
  const result = await runPromise

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'CANCELED')
  const failure = failCall(fixture.plane.calls)
  assert.equal(failure.errorCode, 'CANCELED')
  assert.equal(failure.errorMessage, 'canceled by operator')
  const metadata = /** @type {Record<string, unknown>} */ (failure.metadata)
  assert.equal(typeof metadata.cancelRequestedAt, 'string')
  assert.equal(metadata.causeCode, 'GIT_CLONE_CANCELED')
  assert.equal(fixture.cloneCalls.length, 1)
  assert.equal(
    phaseSignal(fixture.cloneCalls).aborted,
    true,
    'the clone child process receives the abort signal promptly'
  )
  assert.deepEqual(
    planeCallSequence(fixture.plane.calls).filter((entry) => entry !== 'heartbeat'),
    ['claim', 'fail'],
    'no state transition happens after cancellation'
  )
  assert.equal(fixture.workspaceState.cleaned, 1)
})

test('operator cancellation during build aborts the build and never reaches UPLOADING', async () => {
  const fixture = harnessFixture({ blockBuild: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.build)

  fixture.plane.state.cancelRequestedAt = iso(fixture.clock.now())
  fixture.clock.advance(1000)
  await flushAsync()
  const result = await runPromise

  assert.equal(result.errorCode, 'CANCELED')
  const failure = failCall(fixture.plane.calls)
  assert.equal(failure.errorCode, 'CANCELED')
  const metadata = /** @type {Record<string, unknown>} */ (failure.metadata)
  assert.equal(metadata.causeCode, 'BUILD_CANCELED')
  assert.equal(phaseSignal(fixture.buildCalls).aborted, true)
  assert.deepEqual(
    planeCallSequence(fixture.plane.calls).filter((entry) => entry !== 'heartbeat'),
    ['claim', 'BUILDING', 'fail']
  )
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'complete'),
    false
  )
})

test('cancellation revealed by a state transition response prevents the next phase from starting', async () => {
  // The operator cancels before the BUILDING transition; the transition
  // response itself carries cancelRequestedAt, no heartbeat is involved.
  const fixture = harnessFixture({ blockBuild: true })
  fixture.plane.state.cancelRequestedAt = iso(T0)
  const result = await fixture.service.runOnce()

  assert.equal(result.errorCode, 'CANCELED')
  assert.equal(fixture.started.build, false, 'build never starts once cancellation is revealed')
  const failure = failCall(fixture.plane.calls)
  assert.equal(failure.errorCode, 'CANCELED')
  assert.deepEqual(
    planeCallSequence(fixture.plane.calls).filter((entry) => entry !== 'heartbeat'),
    ['claim', 'BUILDING', 'fail']
  )
})

test('cancellation present in the claim response short-circuits before any work', async () => {
  const fixture = harnessFixture({
    claim: testJob({
      leaseExpiresAt: iso(T0 + 900_000),
      cancelRequestedAt: iso(T0),
    }),
  })
  const result = await fixture.service.runOnce()
  assert.equal(result.errorCode, 'CANCELED')
  assert.equal(fixture.started.clone, false)
  const failure = failCall(fixture.plane.calls)
  assert.equal(failure.errorCode, 'CANCELED')
})

test('cancellation during artifact upload is safe to honor as CANCELED because no deployment exists', async () => {
  const fixture = harnessFixture({ blockUpload: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.upload)

  fixture.plane.state.cancelRequestedAt = iso(fixture.clock.now())
  fixture.clock.advance(1000)
  await flushAsync()
  const result = await runPromise

  assert.equal(result.errorCode, 'CANCELED')
  assert.equal(fixture.started.deploy, false, 'deploy never starts after cancellation')
  const failure = failCall(fixture.plane.calls)
  assert.equal(failure.errorCode, 'CANCELED')
  assert.deepEqual(
    planeCallSequence(fixture.plane.calls).filter((entry) => entry !== 'heartbeat'),
    ['claim', 'BUILDING', 'UPLOADING', 'fail']
  )
})

test('cancellation after deploy starts reports manual-review uncertainty and never success', async () => {
  const fixture = harnessFixture({ blockDeploy: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.deploy)

  fixture.plane.state.cancelRequestedAt = iso(fixture.clock.now())
  fixture.clock.advance(1000)
  await flushAsync()
  const result = await runPromise

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'DEPLOY_CANCEL_OUTCOME_UNCERTAIN')
  const failure = failCall(fixture.plane.calls)
  assert.equal(failure.errorCode, 'DEPLOY_CANCEL_OUTCOME_UNCERTAIN')
  const metadata = /** @type {Record<string, unknown>} */ (failure.metadata)
  assert.equal(metadata.manualReview, true)
  assert.equal(metadata.deploymentActivated, 'unknown')
  assert.equal(typeof metadata.cancelRequestedAt, 'string')
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'complete'),
    false,
    'success is never reported after cancellation'
  )
  assert.match(String(failure.errorMessage), /manual review/)
})

test('cancellation during deploy that nevertheless completes reports the live deployment for manual review', async () => {
  // The pipeline honors the boundary contract by finishing an already-started
  // activation instead of leaving unknown partial state.
  const fixture = harnessFixture({ blockDeploy: true, deployIgnoresAbort: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.deploy)

  fixture.plane.state.cancelRequestedAt = iso(fixture.clock.now())
  fixture.clock.advance(1000)
  await flushAsync()
  fixture.gates.deploy.resolve()
  const result = await runPromise

  assert.equal(result.errorCode, 'DEPLOY_COMPLETED_DURING_CANCEL')
  const failure = failCall(fixture.plane.calls)
  assert.equal(failure.errorCode, 'DEPLOY_COMPLETED_DURING_CANCEL')
  const metadata = /** @type {Record<string, unknown>} */ (failure.metadata)
  assert.equal(metadata.manualReview, true)
  assert.equal(metadata.deploymentActivated, true)
  assert.equal(metadata.versionId, 'version-1')
  assert.equal(metadata.artifactDigest, sha256Hex())
  assert.equal(metadata.planeRevision, 42)
  assert.equal(fixture.started.verify, false, 'verification is skipped once cancellation is known')
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'complete'),
    false
  )
})

test('cancellation during verification is a manual-review outcome because the deployment is live', async () => {
  const fixture = harnessFixture({ blockVerify: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.verify)

  fixture.plane.state.cancelRequestedAt = iso(fixture.clock.now())
  fixture.clock.advance(1000)
  await flushAsync()
  const result = await runPromise

  assert.equal(result.errorCode, 'DEPLOY_COMPLETED_DURING_CANCEL')
  const failure = failCall(fixture.plane.calls)
  const metadata = /** @type {Record<string, unknown>} */ (failure.metadata)
  assert.equal(metadata.deploymentActivated, true)
  assert.equal(metadata.versionId, 'version-1')
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'complete'),
    false
  )
})

test('no false completion when cancellation arrives while verification finishes cleanly', async () => {
  // Verification ignores the abort and returns normally; the final checkpoint
  // before the completion mutation must still prevent a success report.
  const fixture = harnessFixture({ blockVerify: true, verifyIgnoresAbort: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.verify)

  fixture.plane.state.cancelRequestedAt = iso(fixture.clock.now())
  fixture.clock.advance(1000)
  await flushAsync()
  fixture.gates.verify.resolve()
  const result = await runPromise

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'DEPLOY_COMPLETED_DURING_CANCEL')
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'complete'),
    false,
    'completeJob is never invoked after cancellation is observed'
  )
})

test('an uncanceled job with a cooperative pipeline still succeeds end to end', async () => {
  const fixture = harnessFixture()
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'succeeded')
  assert.deepEqual(
    planeCallSequence(fixture.plane.calls).filter((entry) => entry !== 'heartbeat'),
    ['claim', 'BUILDING', 'UPLOADING', 'DEPLOYING', 'complete']
  )
  assert.equal(fixture.workspaceState.cleaned, 1)
})

test('lease-expired heartbeat rejection aborts the build and reports RUNNER_LEASE_LOST without false completion', async () => {
  const fixture = harnessFixture({ blockBuild: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.build)

  fixture.plane.state.heartbeatError = new PlaneApiError(
    409,
    'plane request rejected: deployment runner lease has expired',
    { planeCode: 'OF_GIT_DEPLOYMENT_LEASE_EXPIRED', step: 'heartbeat' }
  )
  fixture.clock.advance(1000)
  await flushAsync()
  const result = await runPromise

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'RUNNER_LEASE_LOST')
  const failure = failCall(fixture.plane.calls)
  assert.equal(failure.errorCode, 'RUNNER_LEASE_LOST')
  const metadata = /** @type {Record<string, unknown>} */ (failure.metadata)
  assert.equal(metadata.leaseLossReason, 'rejected')
  assert.equal(metadata.causeCode, 'BUILD_CANCELED')
  assert.equal(phaseSignal(fixture.buildCalls).aborted, true)
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'complete'),
    false
  )
})

test('wrong-ownership heartbeat rejection fences the runner immediately', async () => {
  const fixture = harnessFixture({ blockBuild: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.build)

  fixture.plane.state.heartbeatError = new PlaneApiError(
    409,
    'plane request rejected: deployment is owned by a different runner',
    { planeCode: 'OF_GIT_DEPLOYMENT_RUNNER_MISMATCH', step: 'heartbeat' }
  )
  fixture.clock.advance(1000)
  await flushAsync()
  const result = await runPromise

  assert.equal(result.errorCode, 'RUNNER_LEASE_LOST')
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'complete'),
    false
  )
})

test('transient heartbeat API failures are tolerated and a recovering plane keeps the job succeeding', async () => {
  const fixture = harnessFixture({ blockBuild: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.build)

  fixture.plane.state.heartbeatError = new PlaneApiError(0, 'plane request timed out', {
    step: 'heartbeat',
  })
  fixture.clock.advance(1000)
  await flushAsync()
  fixture.clock.advance(1000)
  await flushAsync()
  assert.equal(fixture.plane.state.cancelRequestedAt, null)
  // The plane recovers; the lease continues and the job completes normally.
  fixture.plane.state.heartbeatError = null
  fixture.clock.advance(1000)
  await flushAsync()
  fixture.gates.build.resolve()
  const result = await runPromise
  assert.equal(result.outcome, 'succeeded')
  assert.equal(
    fixture.logger.entries.some(
      (entry) => entry.level === 'warn' && entry.message.includes('transient heartbeat failure')
    ),
    true
  )
})

test('a silent plane past the lease deadline aborts work instead of risking duplicate execution', async () => {
  // Short lease: 5 seconds with a 2-second margin in this harness config.
  const fixture = harnessFixture({ blockBuild: true, leaseMs: 5000 })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.build)

  fixture.plane.state.heartbeatError = new PlaneApiError(0, 'plane request failed', {
    step: 'heartbeat',
  })
  // Heartbeats at +1s..+4s fail transiently inside the lease window.
  for (let step = 0; step < 4; step += 1) {
    fixture.clock.advance(1000)
    await flushAsync()
  }
  assert.equal(fixture.started.build, true)
  // At +5s the deadline is inside the margin: the lease is declared lost.
  fixture.clock.advance(1000)
  await flushAsync()
  const result = await runPromise

  assert.equal(result.errorCode, 'RUNNER_LEASE_LOST')
  const failure = failCall(fixture.plane.calls)
  assert.equal(failure.errorCode, 'RUNNER_LEASE_LOST')
  const metadata = /** @type {Record<string, unknown>} */ (failure.metadata)
  assert.equal(metadata.leaseLossReason, 'deadline')
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'complete'),
    false
  )
})

test('lease loss after deploy started is additionally marked for manual review', async () => {
  const fixture = harnessFixture({ blockDeploy: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.deploy)

  fixture.plane.state.heartbeatError = new PlaneApiError(
    409,
    'plane request rejected: deployment runner lease has expired',
    { planeCode: 'OF_GIT_DEPLOYMENT_LEASE_EXPIRED', step: 'heartbeat' }
  )
  fixture.clock.advance(1000)
  await flushAsync()
  const result = await runPromise

  assert.equal(result.errorCode, 'RUNNER_LEASE_LOST')
  const failure = failCall(fixture.plane.calls)
  const metadata = /** @type {Record<string, unknown>} */ (failure.metadata)
  assert.equal(metadata.deployStarted, true)
  assert.equal(metadata.manualReview, true)
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'complete'),
    false
  )
})

test('a rejected completion mutation is a failure outcome, never a silent success', async () => {
  const fixture = harnessFixture()
  const plane = fixture.plane
  plane.completeJob = async (jobId, runnerId, result) => {
    plane.calls.push({ type: 'complete', jobId, runnerId, result })
    throw new PlaneApiError(409, 'plane request rejected: deployment runner lease has expired', {
      planeCode: 'OF_GIT_DEPLOYMENT_LEASE_EXPIRED',
      step: 'complete',
    })
  }
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'PLANE_API_ERROR')
  assert.equal(
    fixture.logger.entries.some((entry) => entry.message.includes('succeeded')),
    false,
    'the success log line is never emitted for a rejected completion'
  )
})

test('secret material is redacted even in cancellation and lease-loss failure reports', async () => {
  const fixture = harnessFixture({ blockBuild: true })
  const runPromise = fixture.service.runOnce()
  await waitFor(() => fixture.started.build)
  fixture.plane.state.cancelRequestedAt = iso(fixture.clock.now())
  fixture.clock.advance(1000)
  await flushAsync()
  await runPromise
  const serialized = JSON.stringify(fixture.plane.calls)
  assert.equal(serialized.includes(testToken), false)
  assert.equal(serialized.includes(testInstallationToken), false)
})
