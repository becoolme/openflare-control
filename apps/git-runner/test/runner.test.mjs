import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UnimplementedArtifactPipeline } from '../lib/artifactPipeline.mjs'
import { RunnerError, Redactor } from 'openflare-runner-core'
import { GitHubAppClient } from '../lib/githubApp.mjs'
import { GitHubProvider } from '../lib/providers/github.mjs'
import { GitProviderRegistry } from '../lib/providers/index.mjs'
import { GitRunnerService, previewOfJob } from '../lib/runner.mjs'
import {
  jsonResponse,
  memoryLogger,
  sha256Hex,
  testCommitSha,
  testConfig,
  testDeploymentId,
  testInstallationToken,
  testJob,
  testToken,
} from './helpers.mjs'

/** @param {{ claim?: unknown, failThrows?: boolean, commitStatus?: unknown, finishCommitStatusThrows?: boolean }} [options] */
function planeMock(options = {}) {
  /** @type {Record<string, unknown>[]} */
  const calls = []
  return {
    calls,
    /** @param {string} runnerId */
    async claimJob(runnerId) {
      calls.push({ type: 'claim', runnerId })
      return options.claim ?? null
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     */
    async heartbeatJob(jobId, runnerId) {
      calls.push({ type: 'heartbeat', jobId, runnerId })
      return {}
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {string} state
     * @param {Record<string, unknown>} patch
     */
    async transitionJob(jobId, runnerId, state, patch) {
      calls.push({ type: 'state', jobId, runnerId, state, patch })
      return {}
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {Record<string, unknown>} result
     */
    async completeJob(jobId, runnerId, result) {
      calls.push({ type: 'complete', jobId, runnerId, result })
      return {}
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {Record<string, unknown>} failure
     */
    async failJob(jobId, runnerId, failure) {
      calls.push({ type: 'fail', jobId, runnerId, failure })
      if (options.failThrows) throw new Error('plane unavailable')
      return {}
    },
    /**
     * @param {string} runnerId
     * @param {readonly string[]} providers
     */
    async claimCommitStatus(runnerId, providers) {
      calls.push({ type: 'claimCommitStatus', runnerId, providers })
      return options.commitStatus ?? null
    },
    /**
     * @param {string} statusId
     * @param {string} claimId
     * @param {string} runnerId
     * @param {Record<string, unknown>} result
     */
    async finishCommitStatus(statusId, claimId, runnerId, result) {
      calls.push({ type: 'finishCommitStatus', statusId, claimId, runnerId, result })
      if (options.finishCommitStatusThrows) {
        throw new RunnerError('PLANE_API_ERROR', 'plane unavailable', { step: 'commit-status' })
      }
      return {}
    },
  }
}

/** @param {{ statusThrows?: boolean, token?: () => string }} [options] */
function githubMock(options = {}) {
  /** @type {Record<string, unknown>[]} */
  const calls = []
  /** @type {string | null} */
  let lastToken = null
  return {
    calls,
    /** @param {string} installationId */
    async createInstallationToken(installationId) {
      calls.push({ type: 'token', installationId })
      lastToken = options.token?.() ?? testInstallationToken
      return { token: lastToken, expiresAt: null }
    },
    /** @param {Record<string, unknown>} input */
    async createCommitStatus(input) {
      calls.push({ type: 'status', input })
      // Echo the minted token so redaction and credential cleanup are both
      // observable from the failure path.
      if (options.statusThrows) throw new Error(`status unavailable for ${lastToken}`)
    },
  }
}

function workspaceMock() {
  const state = { created: 0, cleaned: 0 }
  return {
    state,
    /** @param {string} deploymentId */
    async create(deploymentId) {
      state.created += 1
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
          state.cleaned += 1
          await rm(rootDir, { recursive: true, force: true })
        },
      }
    },
  }
}

/** @param {Record<string, unknown>} [overrides] */
function serviceFixture(overrides = {}) {
  const plane = /** @type {ReturnType<typeof planeMock>} */ (overrides.plane ?? planeMock())
  const github = /** @type {ReturnType<typeof githubMock>} */ (overrides.github ?? githubMock())
  const workspace = /** @type {ReturnType<typeof workspaceMock>} */ (
    overrides.workspace ?? workspaceMock()
  )
  const logger = memoryLogger()
  const redactor = /** @type {Redactor} */ (overrides.redactor ?? new Redactor([testToken]))
  /** @type {Record<string, unknown>[]} */
  const cloneCalls = []
  /** @type {Record<string, unknown>[]} */
  const buildCalls = []
  const artifactPipeline = overrides.artifactPipeline ?? {
    /** @param {Record<string, unknown>} input */
    async validateArtifact(input) {
      return { validated: true, input }
    },
    /** @param {Record<string, unknown>} input */
    async uploadArtifact(input) {
      return { uploaded: true, input }
    },
    /** @param {Record<string, unknown>} _input */
    async deployArtifact(_input) {
      void _input
      return {
        versionId: 'version-1',
        artifactDigest: sha256Hex(),
        planeRevision: 42,
        metadata: { producer: 'test' },
      }
    },
    /** @param {Record<string, unknown>} _input */
    async verifyDeployment(_input) {
      void _input
      return { probe: 'ok' }
    },
  }
  const service = new GitRunnerService({
    config: testConfig(),
    planeClient: /** @type {never} */ (plane),
    githubClient: /** @type {never} */ (github),
    providers: /** @type {never} */ (overrides.providers),
    cloner: {
      /** @param {Record<string, unknown>} input */
      async cloneExactCommit(input) {
        cloneCalls.push(input)
        if (overrides.cloneError) throw overrides.cloneError
      },
    },
    buildExecutor: {
      /** @param {Record<string, unknown>} input */
      async execute(input) {
        buildCalls.push(input)
        if (typeof overrides.onBuild === 'function') overrides.onBuild(input)
        if (overrides.buildError) throw overrides.buildError
        return (
          overrides.buildOutcome ?? {
            stdoutTail: 'build completed successfully',
            stderrTail: '',
            outputTruncated: false,
          }
        )
      },
    },
    artifactPipeline: /** @type {never} */ (artifactPipeline),
    workspaceManager: /** @type {never} */ (workspace),
    redactor,
    logger,
    sleep: async () => {},
  })
  return { service, plane, github, workspace, logger, redactor, cloneCalls, buildCalls }
}

test('successful execution claims once, transitions in order, completes with deploy references, and cleans workspace', async () => {
  const job = testJob()
  const plane = planeMock({ claim: job })
  const fixture = serviceFixture({ plane })
  const result = await fixture.service.runOnce()
  assert.deepEqual(result, { claimed: true, outcome: 'succeeded', deploymentId: testDeploymentId })

  assert.deepEqual(
    fixture.plane.calls.map((call) => (call.type === 'state' ? call.state : call.type)),
    ['claim', 'BUILDING', 'UPLOADING', 'DEPLOYING', 'complete']
  )
  for (const call of fixture.plane.calls) {
    if (call.type !== 'claim') assert.equal(call.runnerId, 'runner-test')
  }
  const complete = fixture.plane.calls.find((call) => call.type === 'complete')
  const completeResult = /** @type {Record<string, unknown>} */ (complete?.result)
  assert.equal(completeResult.versionId, 'version-1')
  assert.equal(completeResult.artifactDigest, sha256Hex())
  assert.equal(completeResult.planeRevision, 42)
  assert.deepEqual(completeResult.metadata, {
    artifact: { producer: 'test' },
    verification: { probe: 'ok' },
    buildLogTail: {
      stdout: 'build completed successfully',
      stderr: '',
      outputTruncated: false,
      complete: false,
    },
  })

  assert.equal(fixture.cloneCalls.length, 1)
  assert.equal(fixture.cloneCalls[0]?.installationToken, testInstallationToken)
  assert.equal(fixture.cloneCalls[0]?.commitSha, testCommitSha)
  assert.equal(fixture.buildCalls.length, 1)
  assert.equal(JSON.stringify(fixture.buildCalls[0]).includes(testInstallationToken), false)
  assert.equal(JSON.stringify(fixture.buildCalls[0]).includes(testToken), false)
  assert.equal(fixture.workspace.state.cleaned, 1)
  // Commit statuses are owned by the plane outbox; job execution no longer
  // writes to the forge inline.
  assert.equal(
    fixture.github.calls.some((call) => call.type === 'status'),
    false
  )
})

test('runner rejects a symlinked artifact mount before validation or upload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-runner-artifact-root-'))
  try {
    const outsideMount = join(root, 'outside-mount')
    await mkdir(join(outsideMount, 'artifact'), { recursive: true })
    const artifactMount = join(root, 'artifact-mount')
    await symlink(outsideMount, artifactMount)
    let validateCalls = 0
    const workspace = {
      state: { created: 0, cleaned: 0 },
      /** @param {string} _deploymentId */
      async create(_deploymentId) {
        void _deploymentId
        this.state.created += 1
        return {
          rootDir: root,
          repoDir: join(root, 'repo'),
          artifactDir: artifactMount,
          homeDir: join(root, 'home'),
          async cleanup() {
            workspace.state.cleaned += 1
          },
        }
      },
    }
    const fixture = serviceFixture({
      plane: planeMock({ claim: testJob() }),
      workspace,
      artifactPipeline: {
        async validateArtifact() {
          validateCalls += 1
          return { validated: true }
        },
        async uploadArtifact() {
          return { uploaded: true }
        },
        async deployArtifact() {
          return {
            versionId: 'version-1',
            artifactDigest: sha256Hex(),
            planeRevision: 42,
          }
        },
        async verifyDeployment() {
          return { probe: 'ok' }
        },
      },
    })
    const result = await fixture.service.runOnce()
    assert.equal(result.outcome, 'failed')
    assert.equal(result.errorCode, 'ARTIFACT_ROOT_INVALID')
    assert.equal(validateCalls, 0)
    const failure = fixture.plane.calls.find((call) => call.type === 'fail')
    const failureBody = /** @type {Record<string, unknown>} */ (failure?.failure)
    assert.equal(failureBody.errorCode, 'ARTIFACT_ROOT_INVALID')
    assert.equal(workspace.state.cleaned, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('artifact validation receives the build environment so its failure text can mask build secrets', async () => {
  const buildEnvironment = [{ name: 'API_KEY', secret: true, value: 'sk_SENTINEL_runner_value' }]
  const fixture = serviceFixture({
    plane: planeMock({ claim: { ...testJob(), buildEnvironment } }),
  })
  const pipeline = fixture.service.artifactPipeline
  const validate = pipeline.validateArtifact.bind(pipeline)
  /** @type {Record<string, unknown>[]} */
  const inputs = []
  pipeline.validateArtifact = async (/** @type {Record<string, unknown>} */ input) => {
    inputs.push(input)
    return validate(input)
  }
  await fixture.service.runOnce()
  assert.deepEqual(inputs[0]?.buildEnvironment, buildEnvironment)
})

test('unimplemented artifact boundary fails clearly after UPLOADING and does not fake deploy/verify', async () => {
  const plane = planeMock({ claim: testJob() })
  const fixture = serviceFixture({ plane, artifactPipeline: new UnimplementedArtifactPipeline() })
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'ARTIFACT_DEPLOY_UNIMPLEMENTED')
  assert.equal(result.failureReported, true)
  assert.deepEqual(
    fixture.plane.calls.map((call) => (call.type === 'state' ? call.state : call.type)),
    ['claim', 'BUILDING', 'UPLOADING', 'fail']
  )
  const failure = fixture.plane.calls.find((call) => call.type === 'fail')
  const failureBody = /** @type {Record<string, unknown>} */ (failure?.failure)
  assert.equal(failureBody.errorCode, 'ARTIFACT_DEPLOY_UNIMPLEMENTED')
  assert.match(String(failureBody.errorMessage), /artifact validation is not implemented/)
  assert.equal(
    /** @type {{ boundary?: string }} */ (failureBody.metadata).boundary,
    'artifact-validation'
  )
  assert.equal(fixture.workspace.state.cleaned, 1)
})

test('build failure propagates with runner ownership, concise error, redaction, and cleanup', async () => {
  const plane = planeMock({ claim: testJob() })
  const fixture = serviceFixture({
    plane,
    buildError: new RunnerError(
      'BUILD_FAILED',
      `build failed with ${testInstallationToken} and ${testToken}`,
      { step: 'build' }
    ),
  })
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'BUILD_FAILED')
  const failure = fixture.plane.calls.find((call) => call.type === 'fail')
  const failureBody = /** @type {Record<string, unknown>} */ (failure?.failure)
  assert.equal(failure?.runnerId, 'runner-test')
  assert.equal(JSON.stringify(failureBody).includes(testInstallationToken), false)
  assert.equal(JSON.stringify(failureBody).includes(testToken), false)
  assert.equal(failureBody.errorMessage, 'build failed with [redacted] and [redacted]')
  assert.equal(
    fixture.logger.entries.every(
      (entry) =>
        !entry.message.includes(testInstallationToken) && !entry.message.includes(testToken)
    ),
    true,
    'runner logs must not contain either secret'
  )
  assert.equal(fixture.workspace.state.cleaned, 1)
})

test('per-job installation tokens redact that job and are dropped when the job ends', async () => {
  /** @type {string[]} */
  const tokens = []
  const github = githubMock({
    token: () => {
      const token = `job-token-${tokens.length + 1}-0123456789abcdef`
      tokens.push(token)
      return token
    },
  })
  const fixture = serviceFixture({
    plane: planeMock({ claim: testJob() }),
    github,
    onBuild() {
      // The first job fails with its own freshly minted token in the message.
      if (tokens.length === 1) {
        throw new RunnerError('BUILD_FAILED', `build failed with ${tokens[0]}`, { step: 'build' })
      }
    },
  })

  const first = await fixture.service.runOnce()
  assert.equal(first.outcome, 'failed')
  const firstToken = tokens[0]
  const failure = fixture.plane.calls.find((call) => call.type === 'fail')
  const failureBody = /** @type {Record<string, unknown>} */ (failure?.failure)
  assert.equal(JSON.stringify(failureBody).includes(firstToken), false)
  assert.equal(
    fixture.logger.entries.every((entry) => !entry.message.includes(firstToken)),
    true
  )
  assert.equal(fixture.redactor.secrets.has(firstToken), false)
  assert.deepEqual([...fixture.redactor.secrets], [testToken])

  for (let index = 0; index < 2; index += 1) {
    const result = await fixture.service.runOnce()
    assert.equal(result.outcome, 'succeeded')
    const token = tokens[tokens.length - 1]
    assert.equal(fixture.redactor.secrets.has(token), false)
    assert.deepEqual([...fixture.redactor.secrets], [testToken])
  }
  assert.equal(tokens.length, 3)
})

test('clone failure happens before BUILDING and is still reported as terminal failure', async () => {
  const plane = planeMock({ claim: testJob() })
  const fixture = serviceFixture({
    plane,
    cloneError: new RunnerError('GIT_CLONE_FAILED', 'clone failed', { step: 'clone' }),
  })
  const result = await fixture.service.runOnce()
  assert.equal(result.errorCode, 'GIT_CLONE_FAILED')
  assert.deepEqual(
    fixture.plane.calls.map((call) => (call.type === 'state' ? call.state : call.type)),
    ['claim', 'fail']
  )
  assert.equal(fixture.workspace.state.cleaned, 1)
})

test('failure-reporting errors are logged and surfaced without throwing over the original failure', async () => {
  const plane = planeMock({ claim: testJob(), failThrows: true })
  const fixture = serviceFixture({
    plane,
    buildError: new RunnerError('BUILD_FAILED', 'build failed', { step: 'build' }),
  })
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'failed')
  assert.equal(result.failureReported, false)
  assert.equal(
    fixture.logger.entries.some(
      (entry) =>
        entry.level === 'error' && entry.message.includes('failed to report deployment failure')
    ),
    true
  )
  assert.equal(fixture.workspace.state.cleaned, 1)
})

test('malformed claimed jobs are failed as poisoned jobs when their id is well formed', async () => {
  const malformed = testJob({ rootDirectory: '../escape' })
  const plane = planeMock({ claim: malformed })
  const fixture = serviceFixture({ plane })
  const result = await fixture.service.runOnce()
  assert.equal(result.claimed, true)
  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'PLANE_JOB_INVALID')
  const failure = fixture.plane.calls.find((call) => call.type === 'fail')
  assert.ok(failure)
  assert.equal(fixture.workspace.state.created, 0, 'no workspace is created for malformed jobs')
})

test('empty claim is a quiet poll result', async () => {
  const fixture = serviceFixture()
  const result = await fixture.service.runOnce()
  assert.deepEqual(result, { claimed: false })
  assert.equal(fixture.plane.calls.length, 1)
  assert.equal(fixture.workspace.state.created, 0)
})

test('continuous poll loop retries empty claims and stops cleanly', async () => {
  const plane = planeMock()
  const fixture = serviceFixture({ plane })
  let sleeps = 0
  fixture.service.sleep = async () => {
    sleeps += 1
    if (sleeps === 2) fixture.service.stop()
  }
  await fixture.service.run()
  assert.equal(fixture.plane.calls.filter((call) => call.type === 'claim').length, 2)
  assert.equal(sleeps, 2)
  assert.equal(fixture.workspace.state.created, 0)
})

test('continuous poll loop logs claim failures and backs off instead of tight-looping', async () => {
  const plane = planeMock()
  plane.claimJob = async (runnerId) => {
    plane.calls.push({ type: 'claim', runnerId })
    throw new RunnerError('PLANE_API_ERROR', 'plane unavailable', { step: 'claim' })
  }
  const fixture = serviceFixture({ plane })
  let sleeps = 0
  fixture.service.sleep = async () => {
    sleeps += 1
    fixture.service.stop()
  }
  await fixture.service.run()
  assert.equal(sleeps, 1)
  assert.equal(
    fixture.logger.entries.some(
      (entry) => entry.level === 'error' && entry.message.includes('PLANE_API_ERROR')
    ),
    true
  )
})

test('commit status delivery claims one outbox row and writes the exact payload', async () => {
  const delivery = {
    statusId: 'cs0123456789abcdef01234567',
    claimId: 'cl0123456789abcdef0123456789abcdef',
    provider: 'github',
    installationId: '123456',
    repoOwner: 'octo-org',
    repoName: 'worker-repo',
    commitSha: testCommitSha,
    context: 'openflare/git-deploy',
    state: 'success',
    description: 'deployment succeeded',
    targetUrl: 'https://console.example.test/workers/demo-worker',
  }
  const github = githubMock()
  const plane = planeMock({ commitStatus: delivery })
  const fixture = serviceFixture({ plane, github })
  const result = await fixture.service.runCommitStatusOnce()
  assert.deepEqual(result, { claimed: true, delivered: true, statusId: delivery.statusId })
  assert.deepEqual(
    fixture.github.calls.map((call) => call.type),
    ['token', 'status']
  )
  const status = /** @type {Record<string, unknown>} */ (fixture.github.calls[1]?.input)
  assert.equal(status.state, 'success')
  assert.equal(status.context, 'openflare/git-deploy')
  assert.equal(status.description, 'deployment succeeded')
  assert.equal(status.targetUrl, 'https://console.example.test/workers/demo-worker')
  const finish = /** @type {Record<string, any>} */ (
    fixture.plane.calls.find((call) => call.type === 'finishCommitStatus')
  )
  assert.equal(finish?.result?.delivered, true)
  assert.equal(finish?.claimId, delivery.claimId)
  // The delivery's credential is dropped again when the delivery ends.
  assert.deepEqual([...fixture.redactor.secrets], [testToken])
})

test('keyless commit status delivery scopes the plane token to the delivery, not the job', async () => {
  // Final statuses are usually sent after the deployment job is terminal, and
  // possibly by another runner, so the token must be bound to the claimed
  // delivery instead of the deployment job.
  const delivery = {
    statusId: 'cs0123456789abcdef01234567',
    claimId: 'cl0123456789abcdef0123456789abcdef',
    deploymentId: 'gd0123456789abcdef01234567',
    provider: 'github',
    installationId: '123456',
    repoOwner: 'octo-org',
    repoName: 'worker-repo',
    commitSha: testCommitSha,
    context: 'openflare/git-deploy',
    state: 'success',
    description: 'deployment succeeded',
    targetUrl: null,
  }
  /** @type {Record<string, unknown>[]} */
  const tokenRequests = []
  const github = githubMock()
  const provider = new GitHubProvider(
    {
      createInstallationToken: github.createInstallationToken.bind(github),
      createCommitStatus: github.createCommitStatus.bind(github),
    },
    {
      tokenProvider: async (input) => {
        tokenRequests.push(input)
        return { token: 'ghs_delivery_scoped_token' }
      },
    }
  )
  const fixture = serviceFixture({
    plane: planeMock({ commitStatus: delivery }),
    github,
    providers: new GitProviderRegistry([provider]),
  })
  const result = await fixture.service.runCommitStatusOnce()
  assert.deepEqual(result, { claimed: true, delivered: true, statusId: delivery.statusId })
  assert.deepEqual(tokenRequests, [
    {
      statusId: delivery.statusId,
      runnerId: 'runner-test',
      installationId: '123456',
      repositoryName: 'worker-repo',
    },
  ])
})

test('keyless runner delivers a commit status through a real token-only GitHub client', async () => {
  // End to end regression for the no-mounted-key deployment: the plane mints
  // the delivery token, and a GitHubAppClient without App credentials sends
  // the status with that token. Before the fix this always failed with
  // GITHUB_APP_CREDENTIALS_UNAVAILABLE and no status ever reached GitHub.
  const delivery = {
    statusId: 'cs0123456789abcdef01234567',
    claimId: 'cl0123456789abcdef0123456789abcdef',
    deploymentId: 'gd0123456789abcdef01234567',
    provider: 'github',
    installationId: '123456',
    repoOwner: 'octo-org',
    repoName: 'worker-repo',
    commitSha: testCommitSha,
    context: 'openflare/git-deploy',
    state: 'success',
    description: 'deployment succeeded',
    targetUrl: null,
  }
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const httpCalls = []
  const statusClient = new GitHubAppClient({
    appId: null,
    privateKey: null,
    apiBaseUrl: 'https://github-api.test',
    fetchImpl: async (url, init) => {
      httpCalls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(201, { id: 1 })
    },
  })
  const provider = new GitHubProvider(null, {
    tokenProvider: async () => ({ token: testInstallationToken }),
    statusClient,
  })
  const fixture = serviceFixture({
    plane: planeMock({ commitStatus: delivery }),
    providers: new GitProviderRegistry([provider]),
  })
  const result = await fixture.service.runCommitStatusOnce()
  assert.deepEqual(result, { claimed: true, delivered: true, statusId: delivery.statusId })
  assert.equal(httpCalls.length, 1)
  assert.equal(
    httpCalls[0]?.url,
    `https://github-api.test/repos/octo-org/worker-repo/statuses/${testCommitSha}`
  )
  const headers = /** @type {Record<string, string>} */ (httpCalls[0]?.init.headers)
  assert.equal(headers.authorization, `Bearer ${testInstallationToken}`)
})

test('commit status delivery failures are reported for retry, redacted, and never throw', async () => {
  const delivery = {
    statusId: 'cs0123456789abcdef01234567',
    claimId: 'cl0123456789abcdef0123456789abcdef',
    provider: 'github',
    installationId: '123456',
    repoOwner: 'octo-org',
    repoName: 'worker-repo',
    commitSha: testCommitSha,
    context: 'openflare/git-deploy',
    state: 'pending',
    description: 'deployment queued',
    targetUrl: null,
  }
  const github = githubMock({ statusThrows: true })
  const plane = planeMock({ commitStatus: delivery })
  const fixture = serviceFixture({ plane, github })
  const result = await fixture.service.runCommitStatusOnce()
  assert.deepEqual(result, { claimed: true, delivered: false, statusId: delivery.statusId })
  const finish = /** @type {Record<string, any>} */ (
    fixture.plane.calls.find((call) => call.type === 'finishCommitStatus')
  )
  assert.equal(finish?.result?.delivered, false)
  assert.equal(JSON.stringify(finish?.result).includes(testInstallationToken), false)
  assert.equal(
    fixture.logger.entries.every((entry) => !entry.message.includes(testInstallationToken)),
    true,
    'the minted token is redacted before it reaches the log'
  )
  assert.equal(
    fixture.logger.entries.some(
      (entry) => entry.level === 'warn' && entry.message.includes('commit status delivery failed')
    ),
    true
  )
  // The failure path drops the delivery credential too.
  assert.deepEqual([...fixture.redactor.secrets], [testToken])
})

test('repeated commit status deliveries do not accumulate credentials in the redactor', async () => {
  let minted = 0
  const github = githubMock({
    token() {
      minted += 1
      return `clone-credential-${minted}-0123456789abcdef`
    },
  })
  const delivery = {
    statusId: 'cs0123456789abcdef01234567',
    claimId: 'cl0123456789abcdef0123456789abcdef',
    provider: 'github',
    installationId: '123456',
    repoOwner: 'octo-org',
    repoName: 'worker-repo',
    commitSha: testCommitSha,
    context: 'openflare/git-deploy',
    state: 'pending',
    description: 'deployment queued',
    targetUrl: null,
  }
  const fixture = serviceFixture({ plane: planeMock({ commitStatus: delivery }), github })
  for (let index = 0; index < 3; index += 1) {
    const result = await fixture.service.runCommitStatusOnce()
    assert.deepEqual(result, { claimed: true, delivered: true, statusId: delivery.statusId })
    assert.equal(
      fixture.redactor.secrets.size,
      1,
      'only the runner static secret remains registered'
    )
    assert.deepEqual([...fixture.redactor.secrets], [testToken])
  }
  assert.equal(minted, 3)
})

test('commit status delivery with an invalid repository shape fails permanently before minting a token', async () => {
  const delivery = {
    statusId: 'cs0123456789abcdef01234567',
    claimId: 'cl0123456789abcdef0123456789abcdef',
    provider: 'github',
    installationId: null,
    repoOwner: 'octo-org',
    repoName: '../../orgs/x',
    commitSha: testCommitSha,
    context: 'openflare/git-deploy',
    state: 'success',
    description: 'deployment succeeded',
    targetUrl: null,
  }
  const github = githubMock()
  const plane = planeMock({ commitStatus: delivery })
  const fixture = serviceFixture({ plane, github })
  const result = await fixture.service.runCommitStatusOnce()
  assert.deepEqual(result, { claimed: true, delivered: false, statusId: delivery.statusId })
  assert.deepEqual(fixture.github.calls, [])
  const finish = /** @type {Record<string, any>} */ (
    fixture.plane.calls.find((call) => call.type === 'finishCommitStatus')
  )
  assert.equal(finish?.result?.permanent, true)
})

test('a failed permanent commit-status finish is logged instead of silently swallowed', async () => {
  const delivery = {
    statusId: 'cs0123456789abcdef01234567',
    claimId: 'cl0123456789abcdef0123456789abcdef',
    provider: 'github',
    installationId: null,
    repoOwner: 'octo-org',
    repoName: '../../orgs/x',
    commitSha: testCommitSha,
    context: 'openflare/git-deploy',
    state: 'success',
    description: 'deployment succeeded',
    targetUrl: null,
  }
  const github = githubMock()
  const plane = planeMock({ commitStatus: delivery, finishCommitStatusThrows: true })
  const fixture = serviceFixture({ plane, github })
  const result = await fixture.service.runCommitStatusOnce()
  assert.deepEqual(result, { claimed: true, delivered: false, statusId: delivery.statusId })
  const finish = /** @type {Record<string, any>} */ (
    fixture.plane.calls.find((call) => call.type === 'finishCommitStatus')
  )
  assert.equal(finish?.result?.permanent, true, 'the terminal result was still attempted')
  assert.equal(
    fixture.logger.entries.some(
      (entry) =>
        entry.level === 'error' &&
        entry.message.includes('failed to record commit status delivery result') &&
        entry.message.includes('PLANE_API_ERROR')
    ),
    true,
    'the bookkeeping failure is logged with the plane error'
  )
  assert.equal(
    fixture.logger.entries.some(
      (entry) => entry.level === 'warn' && entry.message.includes('commit status delivery failed')
    ),
    true,
    'the original delivery failure is still reported'
  )
})

test('commit status delivery uses the connection token handed out for a forge', async () => {
  const redactor = new Redactor([testToken])
  /** @type {string | null} */
  let redactedDuringDelivery = null
  const forge = fakeForgeProvider({
    onStatus(token) {
      redactedDuringDelivery = redactor.redact(`token ${token}`)
    },
  })
  const delivery = {
    statusId: 'cs0123456789abcdef01234567',
    claimId: 'cl0123456789abcdef0123456789abcdef',
    provider: 'fakeforge',
    repoOwner: 'group/sub',
    repoName: 'app',
    commitSha: testCommitSha,
    context: 'openflare/git-deploy',
    state: 'failure',
    description: 'deployment failed: BUILD_FAILED',
    targetUrl: null,
    connection: {
      connectionId: 'gc0123456789abcdef01234567',
      baseUrl: 'https://git.example.test',
      token: forge.token,
      tokenUsername: null,
    },
  }
  const fixture = serviceFixture({
    plane: planeMock({ commitStatus: delivery }),
    providers: new GitProviderRegistry([forge]),
    redactor,
  })
  const result = await fixture.service.runCommitStatusOnce()
  assert.deepEqual(result, { claimed: true, delivered: true, statusId: delivery.statusId })
  assert.deepEqual(
    forge.calls.map((call) => call.type + (call.state ? `:${call.state}` : '')),
    ['credential', 'status:failure']
  )
  assert.equal(
    String(redactedDuringDelivery).includes(forge.token),
    false,
    'the forge token is registered with the redactor while the delivery runs'
  )
  // The connection token is per-delivery state: it is dropped once delivered.
  assert.deepEqual([...fixture.redactor.secrets], [testToken])
})

test('commit status polling is skipped when commit status delivery is disabled', async () => {
  const fixture = serviceFixture({
    plane: planeMock({ commitStatus: { statusId: 'cs0123456789abcdef01234567' } }),
  })
  fixture.service.config.commitStatusEnabled = false
  const result = await fixture.service.runCommitStatusOnce()
  assert.deepEqual(result, { claimed: false })
  assert.equal(
    fixture.plane.calls.some((call) => call.type === 'claimCommitStatus'),
    false
  )
})

test('service stop aborts an in-flight build and still reports terminal failure plus cleanup', async () => {
  const plane = planeMock({ claim: testJob() })
  /** @type {GitRunnerService | null} */
  let service = null
  const fixture = serviceFixture({
    plane,
    /** @param {Record<string, unknown>} input */
    onBuild: (input) => {
      service?.stop()
      const signal = /** @type {AbortSignal | undefined} */ (input.signal)
      assert.equal(signal?.aborted, true, 'build receives the service shutdown abort signal')
      throw new RunnerError('BUILD_CANCELED', 'build canceled by runner shutdown', {
        step: 'build',
      })
    },
  })
  service = fixture.service
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'BUILD_CANCELED')
  assert.equal(result.failureReported, true)
  assert.equal(fixture.workspace.state.cleaned, 1)
})

/**
 * Minimal non-GitHub provider used to prove the runner dispatches by job.provider.
 *
 * @param {{ onStatus?: (token: string) => void }} [options]
 */
function fakeForgeProvider(options = {}) {
  /** @type {Record<string, unknown>[]} */
  const calls = []
  const token = 'fakeforge-token-0123456789abcdef'
  return {
    calls,
    token,
    id: 'fakeforge',
    displayName: 'FakeForge',
    /** @param {Record<string, unknown>} job */
    isValidRepository(job) {
      return job.repositoryOwner === 'group/sub' && job.repositoryName === 'app'
    },
    /** @param {Record<string, unknown>} job */
    async createCloneCredential(job) {
      calls.push({ type: 'credential', deploymentId: job.deploymentId })
      return { token, secrets: [token, `basic:${token}`] }
    },
    /** @param {Record<string, unknown>} job @param {{ token: string }} credential */
    cloneSource(job, credential) {
      calls.push({ type: 'source', token: credential.token })
      return {
        remote: 'https://git.example.test/group/sub/app.git',
        authEnv: {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://git.example.test/.extraheader',
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${credential.token}`,
        },
        secrets: [credential.token],
        forbiddenConfigMarkers: [],
      }
    },
    /** @param {Record<string, unknown>} _job @param {unknown} _credential @param {Record<string, unknown>} status */
    async reportCommitStatus(_job, _credential, status) {
      calls.push({ type: 'status', state: status.state, context: status.context })
      options.onStatus?.(token)
    },
  }
}

const fakeForgeJob = () =>
  testJob({
    provider: 'fakeforge',
    installationId: 'conn-1',
    repositoryOwner: 'group/sub',
    repositoryName: 'app',
    repository: 'group/sub/app',
  })

test('runner dispatches credentials and clone source through the job provider', async () => {
  const forge = fakeForgeProvider()
  const plane = planeMock({ claim: fakeForgeJob() })
  /** @type {string | null} */
  let redactedDuringJob = null
  const fixture = serviceFixture({
    plane,
    providers: new GitProviderRegistry([forge]),
    onBuild() {
      redactedDuringJob = fixture.redactor.redact(`x basic:${forge.token} y`)
    },
  })
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'succeeded')
  // GitHub is never consulted for a non-GitHub job.
  assert.deepEqual(fixture.github.calls, [])
  assert.deepEqual(
    forge.calls.map((call) => call.type),
    ['credential', 'source']
  )
  assert.equal(fixture.cloneCalls[0]?.installationToken, forge.token)
  const source = /** @type {Record<string, unknown>} */ (fixture.cloneCalls[0]?.source)
  assert.equal(source.remote, 'https://git.example.test/group/sub/app.git')
  assert.equal(String(redactedDuringJob).includes(forge.token), false)
  // The job credential is dropped again when the job ends.
  assert.equal(fixture.redactor.secrets.has(forge.token), false)
})

test('runner fails a job whose provider is not registered without contacting any forge', async () => {
  const plane = planeMock({ claim: fakeForgeJob() })
  const fixture = serviceFixture({ plane })
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'GIT_PROVIDER_UNSUPPORTED')
  assert.deepEqual(fixture.github.calls, [])
  assert.equal(fixture.cloneCalls.length, 0)
})

test('the default registry routes legacy jobs without a provider field to GitHub', async () => {
  const plane = planeMock({ claim: testJob({ provider: 'github' }) })
  const fixture = serviceFixture({ plane })
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'succeeded')
  assert.deepEqual(
    fixture.github.calls.map((call) => call.type),
    ['token']
  )
  const source = /** @type {Record<string, unknown>} */ (fixture.cloneCalls[0]?.source)
  assert.equal(source.remote, 'https://github.com/octo-org/worker-repo.git')
})

const previewJob = (overrides = {}) =>
  testJob({
    branch: 'feature-x',
    ref: 'refs/pull/7/head',
    metadata: {
      trigger: 'PULL_REQUEST',
      preview: {
        previewId: 'pv0123456789abcdefghijklmn',
        prNumber: 7,
        hostname: 'pr-7--demo-worker.preview.example.test',
        url: 'https://pr-7--demo-worker.preview.example.test/',
      },
    },
    ...overrides,
  })

test('preview jobs fetch the pull request head ref', async () => {
  const plane = planeMock({ claim: previewJob() })
  const fixture = serviceFixture({ plane })
  const result = await fixture.service.runOnce()
  assert.equal(result.outcome, 'succeeded')
  assert.equal(fixture.cloneCalls[0]?.fetchRef, 'refs/pull/7/head')
  assert.equal(fixture.cloneCalls[0]?.commitSha, testCommitSha)
})

test('branch jobs keep the exact-sha fetch', async () => {
  const fixture = serviceFixture({ plane: planeMock({ claim: testJob() }) })
  await fixture.service.runOnce()
  assert.equal(fixture.cloneCalls[0]?.fetchRef, undefined)
})

test('previewOfJob only trusts a PR head ref and an https preview URL', () => {
  assert.equal(previewOfJob(testJob()), null)
  assert.equal(previewOfJob(previewJob({ ref: 'refs/heads/main' })), null)
  assert.equal(previewOfJob(previewJob({ ref: 'refs/pull/7/merge' })), null)
  assert.equal(previewOfJob(previewJob({ metadata: { trigger: 'PUSH' } })), null)
  assert.deepEqual(previewOfJob(previewJob({ ref: 'refs/merge-requests/3/head' })), {
    fetchRef: 'refs/merge-requests/3/head',
    url: 'https://pr-7--demo-worker.preview.example.test/',
  })
  for (const url of [
    'http://pr-7.example.test/',
    'javascript:alert(1)',
    'https://u:p@x.test/',
    42,
  ]) {
    assert.equal(
      previewOfJob(previewJob({ metadata: { preview: { url } } }))?.url,
      null,
      String(url)
    )
  }
})
