import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CANCELED_ERROR_CODE,
  isDefiniteHeartbeatRejection,
  isValidRootDirectory,
  LeaseSupervisor,
  PlaneApiError,
  Redactor,
  SpawnProcessRunner,
  stageCapture,
  SUPERSEDED_ERROR_CODE,
  validateArtifactDeploymentResult,
  validateGitDeploymentJob,
  WorkspaceManager,
} from 'openflare-runner-core'

const commitSha = '0123456789abcdef0123456789abcdef01234567'
const deploymentId = 'gd0123456789abcdef01234567'

function gitJob(overrides = {}) {
  return {
    deploymentId,
    installationId: '123456',
    teamId: 'team-a',
    cellId: 'cell-a',
    workerId: 'worker-id',
    workerName: 'demo-worker',
    repositoryOwner: 'octo-org',
    repositoryName: 'worker-repo',
    repository: 'octo-org/worker-repo',
    branch: 'main',
    ref: 'refs/heads/main',
    commitSha,
    rootDirectory: 'apps/worker',
    installCommand: 'pnpm install --frozen-lockfile',
    buildCommand: 'pnpm build',
    status: 'CLONING',
    runnerId: 'runner-test',
    attemptCount: 1,
    ...overrides,
  }
}

test('job validation accepts the canonical trusted job shape and rejects unsafe paths', () => {
  assert.equal(validateGitDeploymentJob(gitJob()).deploymentId, deploymentId)
  assert.equal(isValidRootDirectory('.'), true)
  assert.equal(isValidRootDirectory('apps/worker'), true)
  assert.throws(
    () => validateGitDeploymentJob(gitJob({ rootDirectory: '../escape' })),
    (error) => error instanceof Error && 'code' in error && error.code === 'PLANE_JOB_INVALID'
  )
})

test('artifact deployment completion validation enforces digest and revision coordinates', () => {
  const result = validateArtifactDeploymentResult({
    versionId: 'version-1',
    artifactDigest: 'a'.repeat(64),
    planeRevision: 2,
  })
  assert.equal(result.versionId, 'version-1')
  assert.throws(
    () =>
      validateArtifactDeploymentResult({
        versionId: 'version-1',
        artifactDigest: 'not-a-digest',
        planeRevision: 2,
      }),
    (error) =>
      error instanceof Error && 'code' in error && error.code === 'ARTIFACT_DEPLOY_INVALID_RESULT'
  )
})

test('lease supervision treats only plane fencing responses as definite ownership loss', () => {
  assert.equal(isDefiniteHeartbeatRejection(new PlaneApiError(409, 'lease conflict')), true)
  assert.equal(isDefiniteHeartbeatRejection(new PlaneApiError(404, 'job missing')), true)
  assert.equal(isDefiniteHeartbeatRejection(new PlaneApiError(500, 'plane error')), false)
  assert.equal(isDefiniteHeartbeatRejection(new Error('network failed')), false)
})

/** @param {Record<string, unknown>} heartbeatResult */
function supervisorWithHeartbeat(heartbeatResult) {
  const abortController = new AbortController()
  const supervisor = new LeaseSupervisor({
    planeClient: {
      heartbeatJob: async () => heartbeatResult,
    },
    jobId: 'bld_0123456789abcdef01234567',
    runnerId: 'runner-test',
    intervalMs: 10_000,
    marginMs: 1_000,
    abortController,
    logger: { info() {}, warn() {}, error() {} },
    jobLabel: 'build',
  })
  supervisor.observe({ leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() })
  return { abortController, supervisor }
}

test('lease supervision aborts and fences on a build cancellation flag', async () => {
  const { abortController, supervisor } = supervisorWithHeartbeat({
    buildId: 'bld_0123456789abcdef01234567',
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    cancelRequested: true,
    supersedeRequested: false,
  })
  await supervisor.beat()
  assert.equal(abortController.signal.aborted, true)
  assert.throws(
    () => supervisor.assertActive('build'),
    (error) => error instanceof Error && 'code' in error && error.code === CANCELED_ERROR_CODE
  )
})

test('lease supervision aborts and fences on a build supersede flag', async () => {
  const { abortController, supervisor } = supervisorWithHeartbeat({
    buildId: 'bld_0123456789abcdef01234567',
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    cancelRequested: false,
    supersedeRequested: true,
  })
  await supervisor.beat()
  assert.equal(abortController.signal.aborted, true)
  assert.throws(
    () => supervisor.assertActive('push'),
    (error) => error instanceof Error && 'code' in error && error.code === SUPERSEDED_ERROR_CODE
  )
})

test('workspace manager creates private job directories and cleanup removes the tree', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runner-core-workspace-'))
  await rm(root, { recursive: true, force: true })
  const manager = new WorkspaceManager({ rootDir: root })
  const workspace = await manager.create(deploymentId)
  try {
    for (const path of [
      workspace.rootDir,
      workspace.repoDir,
      workspace.artifactDir,
      workspace.homeDir,
    ]) {
      const info = await stat(path)
      assert.equal(info.isDirectory(), true)
      assert.equal(info.mode & 0o777, 0o700)
    }
  } finally {
    await workspace.cleanup()
  }
  await assert.rejects(() => stat(workspace.rootDir))
  await rm(root, { recursive: true, force: true })
})

test('bounded process execution captures output without a shell and enforces output caps', async () => {
  const runner = new SpawnProcessRunner()
  const result = await runner.run(process.execPath, [
    '-e',
    'process.stdout.write("out"); process.stderr.write("err")',
  ])
  assert.deepEqual(
    {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      outputTruncated: result.outputTruncated,
    },
    { code: 0, stdout: 'out', stderr: 'err', timedOut: false, outputTruncated: false }
  )

  const noisy = await runner.run(
    process.execPath,
    ['-e', 'process.stdout.write("a".repeat(200)); setTimeout(() => {}, 5000)'],
    { maxOutputBytes: 64, timeoutMs: 5000 }
  )
  assert.equal(noisy.outputTruncated, true)
  assert.equal(Buffer.byteLength(noisy.stdout) + Buffer.byteLength(noisy.stderr) <= 64, true)
})

test('stage captures redact registered and build-secret material before storage', () => {
  const runnerSecret = 'runner-secret-0123456789abcdef'
  const buildSecret = 'build-secret-0123456789abcdef'
  const redactor = new Redactor([runnerSecret])
  const capture = stageCapture(
    {
      stdout: `runner=${runnerSecret}\nbuild=${buildSecret}\nordinary output`,
      stderr: 'stderr clean',
      outputTruncated: false,
    },
    [{ name: 'BUILD_SECRET', value: buildSecret, secret: true }],
    redactor
  )
  assert.equal(capture.stdout.includes(runnerSecret), false)
  assert.equal(capture.stdout.includes(buildSecret), false)
  assert.equal(capture.stdout.includes('[redacted]'), true)
  assert.equal(capture.stdout.includes('ordinary output'), true)
  assert.equal(capture.stderr, 'stderr clean')
  assert.equal(capture.truncated, false)
})
