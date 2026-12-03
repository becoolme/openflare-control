import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitArtifactPipeline } from '../lib/artifactPipeline.mjs'
import { PlaneClient } from '../lib/planeClient.mjs'
import { Redactor } from '../lib/redaction.mjs'
import { GitRunnerService } from '../lib/runner.mjs'
import { writeArtifactFixture } from './artifactFixture.mjs'
import {
  memoryLogger,
  planeJobDto,
  testConfig,
  testDeploymentId,
  testInstallationToken,
  testJob,
  testToken,
} from './helpers.mjs'

/**
 * Plane HTTP double at the fetch layer. Implements the exact scoped runner
 * API surface the real plane exposes and records every mutation in order so
 * tests can assert the precise API sequence and the exact bytes/bodies that
 * crossed the trust boundary.
 *
 * @param {{ claimJob?: unknown, resolveResponse?: Record<string, unknown>, cancelOnStates?: Set<string>, probeStatus?: number, probeHeaders?: Record<string, string>, probeFail?: boolean, probeHangs?: boolean, deployFencingReject?: boolean, deployAmbiguousFailure?: boolean, uploadFencingReject?: boolean }} [options]
 */
function planeHttpDouble(options = {}) {
  /** @type {{ method: string, path: string, body: unknown, bytes: Uint8Array | null, headers: Record<string, string> }[]} */
  const calls = []
  const resolution = options.resolveResponse ?? {
    jobId: testDeploymentId,
    bindings: [{ name: 'CACHE', type: 'KV_NAMESPACE', resourceId: 'kvabcdef0123456789abcdef' }],
    queueConsumers: [
      {
        queueId: 'queueabcdef0123456789abcd',
        queueName: 'jobs',
        maxBatchSize: 5,
        maxBatchTimeoutMs: 1000,
        maxRetries: 0,
        retryDelaySeconds: 0,
        deadLetterQueueId: null,
        maxConcurrency: null,
      },
    ],
    tailConsumers: [],
    streamingTailConsumers: [],
    resources: { created: ['kvabcdef0123456789abcdef'], existing: [] },
  }

  /** @param {unknown} payload @param {number} [status] */
  const json = (payload, status = 200) =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  /** @type {string[]} */
  const probeCalls = []
  /** @type {string | null} */
  let cancelRevealedAt = null
  /** @type {typeof fetch} */
  const fetchImpl = async (url, init) => {
    const target = new URL(String(url))
    // The verification probe is the only non-plane traffic.
    if (!target.hostname.endsWith('plane.test')) {
      probeCalls.push(target.href)
      if (options.probeFail) throw new Error('connect ECONNREFUSED')
      if (options.probeHangs) {
        return new Promise((resolve, reject) => {
          const signal = init?.signal
          if (signal?.aborted) {
            reject(new Error('aborted'))
            return
          }
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return new Response('worker response', {
        status: options.probeStatus ?? 200,
        headers: options.probeHeaders ?? {},
      })
    }
    const path = target.pathname
    const headers = /** @type {Record<string, string>} */ (init?.headers ?? {})
    /** @type {unknown} */
    let body = null
    /** @type {Uint8Array | null} */
    let bytes = null
    if (typeof init?.body === 'string') {
      body = JSON.parse(init.body)
    } else if (init?.body instanceof Uint8Array) {
      bytes = init.body
    }
    calls.push({
      method: String(init?.method),
      path,
      body,
      bytes,
      headers: { ...headers },
    })

    if (path === '/api/internal/git-deploy/jobs/claim') {
      return json({ data: { job: options.claimJob ?? null } })
    }
    const stateMatch = /^\/api\/internal\/git-deploy\/jobs\/[^/]+\/state$/.test(path)
    if (stateMatch) {
      const state = /** @type {Record<string, unknown>} */ (body).state
      const cancel = options.cancelOnStates?.has(/** @type {string} */ (state))
      if (cancel) cancelRevealedAt = '2026-01-01T00:00:00.000Z'
      return json({
        data: {
          job: planeJobDto({
            status: state,
            cancelRequestedAt: cancel ? '2026-01-01T00:00:00.000Z' : null,
          }),
        },
      })
    }
    if (path.endsWith('/heartbeat')) {
      return json({ data: { job: planeJobDto({ cancelRequestedAt: cancelRevealedAt }) } })
    }
    if (path.endsWith('/resources/resolve')) {
      return json({ data: resolution })
    }
    const uploadMatch = path.match(
      /\/artifacts\/(bundles|assets\/objects|assets\/manifests)\/([0-9a-f]{64})$/
    )
    if (uploadMatch) {
      if (options.uploadFencingReject) {
        return json(
          {
            data: null,
            error: {
              code: 'VRT_GIT_DEPLOYMENT_CANCEL_REQUESTED',
              message: 'deployment cancellation was requested before activation',
            },
          },
          409
        )
      }
      return json({ data: { digest: uploadMatch[2] } }, 201)
    }
    if (path.endsWith('/deploy')) {
      if (options.cancelOnStates?.has('VERIFYING')) {
        cancelRevealedAt = '2026-01-01T00:00:00.000Z'
      }
      if (options.deployFencingReject) {
        return json(
          {
            data: null,
            error: {
              code: 'VRT_GIT_DEPLOYMENT_CANCEL_REQUESTED',
              message: 'deployment cancellation was requested before activation',
            },
          },
          409
        )
      }
      if (options.deployAmbiguousFailure) {
        throw new Error('socket hang up')
      }
      const deployBody = /** @type {Record<string, unknown>} */ (body)
      const version = /** @type {Record<string, unknown>} */ (deployBody.version)
      return json(
        {
          data: {
            versionId: version.versionId,
            artifactDigest: deployBody.artifactDigest,
            planeRevision: 11,
            created: true,
            job: planeJobDto({ status: 'VERIFYING' }),
            version: { versionId: version.versionId },
          },
        },
        201
      )
    }
    if (path.endsWith('/complete')) {
      return json({ data: { job: planeJobDto({ status: 'SUCCEEDED' }) } })
    }
    if (path.endsWith('/fail')) {
      return json({ data: { job: planeJobDto({ status: 'FAILED' }) } })
    }
    return json({ data: null, error: { code: 'NOT_FOUND', message: `unknown ${path}` } }, 404)
  }
  return { calls, probeCalls, fetchImpl, resolution }
}

/**
 * Full-stack runner fixture: real PlaneClient, real GitArtifactPipeline,
 * real verifier execution path (process runner double), mock cloner/build,
 * real temporary workspace layout.
 *
 * @param {Record<string, unknown>} [options]
 */
async function integrationFixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ofrunner-integration-'))
  const artifactDir = join(root, 'artifact')
  const repoDir = join(root, 'repo')
  const homeDir = join(root, 'home')
  for (const dir of [artifactDir, repoDir, homeDir]) await mkdir(dir, { recursive: true })
  // Mirror the real build layout exactly: the container mount root is
  // artifactDir and the artifact tree lives in its nested artifact/ child.
  const artifactRoot = join(artifactDir, 'artifact')
  await mkdir(artifactRoot, { recursive: true })
  const fixture = await writeArtifactFixture(artifactRoot, {
    withAssets: options.withAssets === true,
  })

  const plane = planeHttpDouble(/** @type {never} */ (options.plane ?? {}))
  const planeClient = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    timeoutMs: 5000,
    fetchImpl: /** @type {never} */ (plane.fetchImpl),
  })

  /** @type {{ command: string, args: readonly string[], options: Record<string, unknown> }[]} */
  const processCalls = []
  const processRunner = {
    /**
     * @param {string} command
     * @param {readonly string[]} args
     * @param {Record<string, unknown>} [runOptions]
     */
    async run(command, args, runOptions = {}) {
      processCalls.push({ command, args, options: runOptions })
      return {
        code: 0,
        signal: null,
        stdout: `${JSON.stringify(fixture.summary)}\n`,
        stderr: '',
        timedOut: false,
        aborted: false,
        outputTruncated: false,
      }
    },
  }

  const redactor = new Redactor([testToken])
  const logger = memoryLogger()
  const artifactPipeline = new GitArtifactPipeline({
    planeClient,
    runnerId: 'runner-test',
    ofBinary: '/usr/local/bin/of',
    processRunner: /** @type {never} */ (processRunner),
    verifyTimeoutMs: 5000,
    workerBaseDomain: 'workers.example.test',
    probeMode: /** @type {'public' | 'off' | undefined} */ (options.probeMode),
    probeTimeoutMs: 500,
    probeWindowMs: 50,
    fetchImpl: /** @type {never} */ (plane.fetchImpl),
    redactor,
    logger,
    hostEnv: { PATH: '/usr/bin:/bin' },
    sleep: async () => {},
    statFile: /** @type {never} */ (async () => ({ isFile: () => true, mode: 0o755 })),
  })

  /** @type {Record<string, unknown>[]} */
  const cloneCalls = []
  /** @type {Record<string, unknown>[]} */
  const buildCalls = []
  const service = new GitRunnerService({
    config: testConfig({ runnerId: 'runner-test', ...(options.config ?? {}) }),
    planeClient,
    githubClient: /** @type {never} */ ({
      async createInstallationToken() {
        return { token: testInstallationToken, expiresAt: null }
      },
      async createCommitStatus() {},
    }),
    cloner: {
      /** @param {Record<string, unknown>} input */
      async cloneExactCommit(input) {
        cloneCalls.push(input)
      },
    },
    buildExecutor: {
      /** @param {Record<string, unknown>} input */
      async execute(input) {
        buildCalls.push(input)
        return (
          options.buildOutcome ?? {
            stdoutTail: 'of build: artifact written',
            stderrTail: '',
            outputTruncated: false,
          }
        )
      },
    },
    artifactPipeline,
    workspaceManager: /** @type {never} */ ({
      /** @param {string} deploymentId */
      async create(deploymentId) {
        void deploymentId
        return {
          rootDir: root,
          repoDir,
          artifactDir,
          homeDir,
          async cleanup() {},
        }
      },
    }),
    redactor,
    logger,
    sleep: async () => {},
  })
  return {
    service,
    plane,
    fixture,
    processCalls,
    cloneCalls,
    buildCalls,
    logger,
    artifactDir,
    async cleanup() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('full real-pipeline execution: exact API sequence, exact bytes, honest completion metadata', async () => {
  const harness = await integrationFixture({
    withAssets: true,
    plane: { claimJob: testJob() },
  })
  try {
    const result = await harness.service.runOnce()
    assert.deepEqual(result, {
      claimed: true,
      outcome: 'succeeded',
      deploymentId: testDeploymentId,
    })

    const apiSequence = harness.plane.calls.map((call) => {
      if (call.path.endsWith('/state')) {
        return `state:${String(/** @type {Record<string, unknown>} */ (call.body).state)}`
      }
      if (call.path.includes('/artifacts/bundles/')) return 'upload:bundle'
      if (call.path.includes('/artifacts/assets/objects/')) return 'upload:object'
      if (call.path.includes('/artifacts/assets/manifests/')) return 'upload:manifest'
      if (call.path.endsWith('/resources/resolve')) return 'resolve'
      if (call.path.endsWith('/deploy')) return 'deploy'
      if (call.path.endsWith('/complete')) return 'complete'
      if (call.path.endsWith('/claim')) return 'claim'
      return call.path
    })
    assert.deepEqual(apiSequence, [
      'claim',
      'state:BUILDING',
      'state:UPLOADING',
      'resolve',
      'upload:bundle',
      'upload:object',
      'upload:object',
      'upload:manifest',
      'state:DEPLOYING',
      'deploy',
      'complete',
    ])

    // Auth and runner-identity headers on every artifact upload.
    for (const call of harness.plane.calls) {
      assert.equal(call.headers.authorization, `Bearer ${testToken}`)
      if (call.path.includes('/artifacts/')) {
        assert.equal(call.headers['x-git-runner-id'], 'runner-test')
        assert.equal(call.headers['content-type'], 'application/octet-stream')
      }
    }
    // Exact canonical bytes: bundle upload matches the attested digest bytes.
    const bundleUpload = harness.plane.calls.find((call) =>
      call.path.includes('/artifacts/bundles/')
    )
    assert.deepEqual(
      Buffer.from(/** @type {Uint8Array} */ (bundleUpload?.bytes)),
      harness.fixture.bundleBytes
    )
    assert.equal(
      bundleUpload?.path.endsWith(`/artifacts/bundles/${harness.fixture.bundleDigest}`),
      true
    )

    // The resolve request carries the exact logical artifact fields verbatim.
    const resolve = harness.plane.calls.find((call) => call.path.endsWith('/resources/resolve'))
    const resolveBody = /** @type {Record<string, unknown>} */ (resolve?.body)
    assert.deepEqual(resolveBody.bindings, harness.fixture.deployment.bindings)

    // Deploy body digest binding and strict coordinates.
    const deploy = harness.plane.calls.find((call) => call.path.endsWith('/deploy'))
    const deployBody = /** @type {Record<string, unknown>} */ (deploy?.body)
    assert.equal(deployBody.artifactDigest, harness.fixture.artifactDigest)
    assert.equal(
      /** @type {Record<string, unknown>} */ (deployBody.version).versionId,
      `gd-${testDeploymentId}-1`
    )

    // Completion carries real coordinates plus the honest verification record.
    const complete = harness.plane.calls.find((call) => call.path.endsWith('/complete'))
    const completeBody = /** @type {Record<string, unknown>} */ (complete?.body)
    assert.equal(completeBody.versionId, `gd-${testDeploymentId}-1`)
    assert.equal(completeBody.artifactDigest, harness.fixture.artifactDigest)
    assert.equal(completeBody.planeRevision, 11)
    const metadata = /** @type {Record<string, unknown>} */ (completeBody.metadata)
    const verification = /** @type {Record<string, unknown>} */ (metadata.verification)
    assert.equal(verification.probe, 'reachable')
    assert.equal(verification.reachable, true)
    assert.equal(verification.hostname, 'demo-worker.workers.example.test')
    assert.equal(verification.contract, 'vrt-platform-error-marker-absence-v1')

    // The bounded build log tail crosses into completion metadata in its
    // honest tail-only shape — never presented as a complete log.
    const buildLogTail = /** @type {Record<string, unknown>} */ (metadata.buildLogTail)
    assert.equal(buildLogTail.stdout, 'of build: artifact written')
    assert.equal(buildLogTail.stderr, '')
    assert.equal(buildLogTail.outputTruncated, false)
    assert.equal(buildLogTail.complete, false)

    // The verifier executed exactly once with the trusted binary identity.
    assert.equal(harness.processCalls.length, 1)
    assert.equal(harness.processCalls[0]?.command, '/usr/local/bin/of')
    assert.deepEqual(harness.processCalls[0]?.args.slice(0, 4), [
      'artifact',
      'verify',
      '--json',
      '--',
    ])

    // Nothing in the entire exchange ever hit the unimplemented boundary.
    assert.equal(result.errorCode, undefined)
    assert.equal(
      harness.logger.entries.some((entry) => entry.message.includes('UNIMPLEMENTED')),
      false
    )
  } finally {
    await harness.cleanup()
  }
})

test('worker identity mismatch fails validation before any plane mutation beyond state transitions', async () => {
  const harness = await integrationFixture({
    plane: { claimJob: testJob({ workerName: 'totally-other-worker' }) },
  })
  try {
    const result = await harness.service.runOnce()
    assert.equal(result.outcome, 'failed')
    assert.equal(result.errorCode, 'ARTIFACT_WORKER_MISMATCH')
    const mutations = harness.plane.calls.map((call) => call.path)
    assert.equal(
      mutations.some((path) => path.includes('/artifacts/')),
      false
    )
    assert.equal(
      mutations.some((path) => path.endsWith('/deploy')),
      false
    )
    assert.equal(
      mutations.some((path) => path.endsWith('/resources/resolve')),
      false
    )
    const fail = harness.plane.calls.find((call) => call.path.endsWith('/fail'))
    const mismatchFail = /** @type {Record<string, unknown>} */ (fail?.body)
    assert.equal(mismatchFail.errorCode, 'ARTIFACT_WORKER_MISMATCH')
  } finally {
    await harness.cleanup()
  }
})

test('cancellation revealed before the deploy boundary is exact CANCELED even with a valid artifact', async () => {
  const harness = await integrationFixture({
    plane: { claimJob: testJob(), cancelOnStates: new Set(['DEPLOYING']) },
  })
  try {
    const result = await harness.service.runOnce()
    assert.equal(result.outcome, 'failed')
    assert.equal(result.errorCode, 'CANCELED')
    // Validation and upload really happened (staged bytes are inert), but the
    // activation endpoint was never invoked.
    const paths = harness.plane.calls.map((call) => call.path)
    assert.equal(
      paths.some((path) => path.includes('/artifacts/')),
      true
    )
    assert.equal(
      paths.some((path) => path.endsWith('/deploy')),
      false
    )
    const fail = harness.plane.calls.find((call) => call.path.endsWith('/fail'))
    const cancelFail = /** @type {Record<string, unknown>} */ (fail?.body)
    assert.equal(cancelFail.errorCode, 'CANCELED')
  } finally {
    await harness.cleanup()
  }
})

test('cancellation after activation is a typed manual-review failure carrying live coordinates', async () => {
  const harness = await integrationFixture({
    config: { heartbeatIntervalMs: 5 },
    plane: { claimJob: testJob(), cancelOnStates: new Set(['VERIFYING']), probeHangs: true },
  })
  try {
    const result = await harness.service.runOnce()
    assert.equal(result.outcome, 'failed')
    assert.equal(result.errorCode, 'DEPLOY_COMPLETED_DURING_CANCEL')
    // The activation really happened before cancellation was observed.
    const paths = harness.plane.calls.map((call) => call.path)
    assert.equal(
      paths.some((path) => path.endsWith('/deploy')),
      true
    )
    const fail = harness.plane.calls.find((call) => call.path.endsWith('/fail'))
    const failBody = /** @type {Record<string, unknown>} */ (fail?.body)
    assert.equal(failBody.errorCode, 'DEPLOY_COMPLETED_DURING_CANCEL')
    const metadata = /** @type {Record<string, unknown>} */ (failBody.metadata)
    assert.equal(metadata.manualReview, true)
    assert.equal(metadata.deploymentActivated, true)
    assert.equal(metadata.versionId, `gd-${testDeploymentId}-1`)
    assert.equal(metadata.artifactDigest, harness.fixture.artifactDigest)
    assert.equal(metadata.planeRevision, 11)
    // Completion was never reported after cancellation.
    assert.equal(
      paths.some((path) => path.endsWith('/complete')),
      false
    )
  } finally {
    await harness.cleanup()
  }
})

test('unreachable worker after activation fails verification honestly with activation proof', async () => {
  const harness = await integrationFixture({
    plane: {
      claimJob: testJob(),
      probeHeaders: { 'x-vrt-error': 'worker_hostname_unavailable' },
      probeStatus: 502,
    },
  })
  try {
    const result = await harness.service.runOnce()
    assert.equal(result.outcome, 'failed')
    assert.equal(result.errorCode, 'DEPLOY_VERIFICATION_FAILED')
    const fail = harness.plane.calls.find((call) => call.path.endsWith('/fail'))
    const failBody = /** @type {Record<string, unknown>} */ (fail?.body)
    const metadata = /** @type {Record<string, unknown>} */ (failBody.metadata)
    assert.equal(metadata.deploymentActivated, true)
    assert.equal(metadata.versionId, `gd-${testDeploymentId}-1`)
    assert.equal(metadata.platformError, 'worker_hostname_unavailable')
    // No silent success: the completion endpoint was never hit.
    assert.equal(
      harness.plane.calls.some((call) => call.path.endsWith('/complete')),
      false
    )
  } finally {
    await harness.cleanup()
  }
})

test('deploy-endpoint fencing rejection proves non-activation and reports exact CANCELED', async () => {
  // Cancellation recorded plane-side but not yet revealed to the runner: the
  // DEPLOYING transition succeeds, the activation request is then rejected by
  // the plane cancellation fence. That rejection is transactional proof the
  // activation never committed, so even past the deploy boundary the exact
  // code is CANCELED — not manual review.
  const harness = await integrationFixture({
    plane: { claimJob: testJob(), deployFencingReject: true },
  })
  try {
    const result = await harness.service.runOnce()
    assert.equal(result.outcome, 'failed')
    assert.equal(result.errorCode, 'CANCELED')
    const fail = harness.plane.calls.find((call) => call.path.endsWith('/fail'))
    const failBody = /** @type {Record<string, unknown>} */ (fail?.body)
    assert.equal(failBody.errorCode, 'CANCELED')
    const metadata = /** @type {Record<string, unknown>} */ (failBody.metadata)
    assert.equal(metadata.activationRejected, true)
    assert.equal(metadata.cancelEvidence, 'plane-fencing')
    assert.equal(
      harness.plane.calls.some((call) => call.path.endsWith('/complete')),
      false
    )
  } finally {
    await harness.cleanup()
  }
})

test('ambiguous deploy failure after the boundary stays a manual-review outcome', async () => {
  // A network failure is not proof in either direction: the activation may
  // or may not have committed, so the honest outcome remains manual review.
  const harness = await integrationFixture({
    plane: { claimJob: testJob(), deployAmbiguousFailure: true },
  })
  try {
    const result = await harness.service.runOnce()
    assert.equal(result.outcome, 'failed')
    assert.equal(result.errorCode, 'PLANE_API_ERROR')
    assert.equal(
      harness.plane.calls.some((call) => call.path.endsWith('/complete')),
      false
    )
  } finally {
    await harness.cleanup()
  }
})

test('upload-stage fencing rejection is exact CANCELED without any deploy ambiguity', async () => {
  const harness = await integrationFixture({
    plane: { claimJob: testJob(), uploadFencingReject: true },
  })
  try {
    const result = await harness.service.runOnce()
    assert.equal(result.outcome, 'failed')
    assert.equal(result.errorCode, 'CANCELED')
    const fail = harness.plane.calls.find((call) => call.path.endsWith('/fail'))
    const failBody = /** @type {Record<string, unknown>} */ (fail?.body)
    assert.equal(failBody.errorCode, 'CANCELED')
    assert.equal(
      harness.plane.calls.some((call) => call.path.endsWith('/deploy')),
      false
    )
  } finally {
    await harness.cleanup()
  }
})

test('operator-disabled probe completes honestly without claiming reachability', async () => {
  // NAT/hairpin escape hatch: activation coordinates are real and completion
  // is reported, but the verification record states the probe was disabled —
  // it never fabricates reachability and the probe URL is never even fetched.
  const harness = await integrationFixture({
    plane: { claimJob: testJob() },
    probeMode: 'off',
  })
  try {
    const result = await harness.service.runOnce()
    assert.equal(result.outcome, 'succeeded')
    const complete = harness.plane.calls.find((call) => call.path.endsWith('/complete'))
    const completeBody = /** @type {Record<string, unknown>} */ (complete?.body)
    assert.equal(completeBody.versionId, `gd-${testDeploymentId}-1`)
    const metadata = /** @type {Record<string, unknown>} */ (completeBody.metadata)
    const verification = /** @type {Record<string, unknown>} */ (metadata.verification)
    assert.equal(verification.probe, 'disabled')
    assert.equal(verification.reachable, null)
    assert.equal(verification.hostname, undefined)
    assert.match(/** @type {string} */ (verification.detail), /disabled by operator configuration/)
    // No probe fetch was ever attempted.
    assert.deepEqual(harness.plane.probeCalls, [])
  } finally {
    await harness.cleanup()
  }
})
