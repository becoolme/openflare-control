import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CANCELED_ERROR_CODE,
  GIT_STAGE_LOG_BYTES,
  IMAGE_BUILD_STAGE_LOG_BYTES,
  isDefiniteHeartbeatRejection,
  isValidRootDirectory,
  LeaseSupervisor,
  maskBuildOutput,
  MAX_SECRET_MASK_VARIANT_CHARS,
  MAX_SECRET_MASK_VARIANT_COUNT,
  MAX_SECRET_MASK_WHOLE_FORM_CHARS,
  PlaneApiError,
  Redactor,
  SpawnProcessRunner,
  STAGE_LOG_TRUNCATION_MARKER,
  stageCapture,
  SUPERSEDED_ERROR_CODE,
  validateArtifactDeploymentResult,
  validateGitDeploymentJob,
  WorkspaceManager,
} from 'openflare-runner-core'

const commitSha = '0123456789abcdef0123456789abcdef01234567'
const deploymentId = 'gd0123456789abcdef01234567'

/**
 * The canonical claim DTO `plane/src/gitDeploymentModel` maps for a Worker
 * job: explicit nulls for the app-target coordinates, which are absent in the
 * app variant below.
 *
 * @param {Record<string, unknown>} [overrides]
 */
function gitJob(overrides = {}) {
  return {
    deploymentId,
    installationId: '123456',
    teamId: 'team-a',
    cellId: 'cell-a',
    targetType: 'worker',
    workerId: 'worker-id',
    workerName: 'demo-worker',
    containerId: null,
    containerName: null,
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

/**
 * The app-target claim DTO: exactly one container coordinate pair, an
 * immutable Dockerfile snapshot and no worker identity.
 *
 * @param {Record<string, unknown>} [overrides]
 */
function appJob(overrides = {}) {
  return gitJob({
    targetType: 'app',
    workerId: null,
    workerName: null,
    containerId: 'ctr_0123456789abcdef01234567',
    containerName: 'web',
    rootDirectory: 'apps/web',
    installCommand: null,
    buildCommand: null,
    strategy: 'auto',
    dockerfilePath: 'apps/web/Dockerfile',
    buildTarget: null,
    buildArgs: {},
    overrides: {},
    ...overrides,
  })
}

/** @param {() => unknown} fn */
function assertInvalidJob(fn) {
  assert.throws(
    fn,
    (error) => error instanceof Error && 'code' in error && error.code === 'PLANE_JOB_INVALID'
  )
}

test('job validation accepts the canonical worker and app claim shapes', () => {
  assert.equal(validateGitDeploymentJob(gitJob()).deploymentId, deploymentId)
  const app = validateGitDeploymentJob(appJob())
  assert.equal(app.targetType, 'app')
  assert.equal(app.containerName, 'web')
  assert.equal(app.workerId, null)
  // Plane versions that predate app targets omit the container coordinates
  // entirely instead of sending explicit nulls; both mean "no container".
  const legacy = /** @type {Record<string, unknown>} */ (JSON.parse(JSON.stringify(gitJob())))
  delete legacy.containerId
  delete legacy.containerName
  assert.equal(validateGitDeploymentJob(legacy).deploymentId, deploymentId)
})

test('job validation rejects a mixed or incomplete target shape', () => {
  assertInvalidJob(() =>
    validateGitDeploymentJob(gitJob({ containerId: 'ctr_0123456789abcdef01234567' }))
  )
  assertInvalidJob(() => validateGitDeploymentJob(gitJob({ containerName: 'web' })))
  assertInvalidJob(() => validateGitDeploymentJob(gitJob({ workerId: null })))
  assertInvalidJob(() => validateGitDeploymentJob(appJob({ workerId: 'worker-id' })))
  assertInvalidJob(() => validateGitDeploymentJob(appJob({ containerId: null })))
  assertInvalidJob(() => validateGitDeploymentJob(appJob({ containerName: '' })))
  assertInvalidJob(() => validateGitDeploymentJob(appJob({ dockerfilePath: undefined })))
  assertInvalidJob(() => validateGitDeploymentJob(appJob({ dockerfilePath: '../Dockerfile' })))
  assertInvalidJob(() => validateGitDeploymentJob(appJob({ strategy: 'compose' })))
  assertInvalidJob(() => validateGitDeploymentJob(appJob({ targetType: 'project' })))
})

test('job validation rejects unsafe paths', () => {
  assert.equal(isValidRootDirectory('.'), true)
  assert.equal(isValidRootDirectory('apps/worker'), true)
  assertInvalidJob(() => validateGitDeploymentJob(gitJob({ rootDirectory: '../escape' })))
  assertInvalidJob(() => validateGitDeploymentJob(gitJob({ rootDirectory: '/etc' })))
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

test('timeout kills the whole process group instead of orphaning pipe-holding descendants', async () => {
  // Process-group signalling is POSIX-only; on win32 the direct-child
  // fallback is the best available and this scenario does not apply.
  if (process.platform === 'win32') return
  // #983: the background subshell inherits the stdout pipe. Killing only the
  // direct child leaves the descendant alive, the pipe pinned open and the
  // close event — and therefore the runner — hanging forever. The marker file
  // proves the descendant never survived long enough to write it.
  const dir = await mkdtemp(join(tmpdir(), 'procgroup-test-'))
  const marker = join(dir, 'grandchild-survived')
  const runner = new SpawnProcessRunner()
  const outcome = await Promise.race([
    runner.run('sh', ['-c', `( sleep 3 ; touch '${marker}' ) & wait`], { timeoutMs: 300 }),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 8000)),
  ])
  try {
    assert.notEqual(
      outcome,
      'hung',
      'run() must settle even when a descendant pins the stdio pipes open'
    )
    if (outcome === 'hung') return
    assert.equal(outcome.timedOut, true)
    await new Promise((resolve) => setTimeout(resolve, 3500))
    assert.equal(
      await stat(marker).then(
        () => true,
        () => false
      ),
      false,
      'the descendant must die with the process group instead of completing orphaned work'
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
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

test('stage captures truncate to the shared plane limits with a marker inside the budget', () => {
  const redactor = new Redactor()
  assert.equal(IMAGE_BUILD_STAGE_LOG_BYTES, 2 * 1024 * 1024)
  assert.equal(GIT_STAGE_LOG_BYTES, 4 * 1024 * 1024)

  // Default limit is the image-build plane cap.
  const oversized = stageCapture(
    {
      stdout: 'x'.repeat(IMAGE_BUILD_STAGE_LOG_BYTES + 4096),
      stderr: 'y'.repeat(4096),
      outputTruncated: false,
    },
    [],
    redactor
  )
  const stored = Buffer.byteLength(oversized.stdout) + Buffer.byteLength(oversized.stderr)
  assert.ok(stored <= IMAGE_BUILD_STAGE_LOG_BYTES)
  assert.equal(oversized.truncated, true)
  assert.equal(oversized.stdout.endsWith(STAGE_LOG_TRUNCATION_MARKER), true)

  // An explicit smaller limit keeps the marker in the output stream when
  // stderr carried nothing.
  const small = stageCapture(
    { stdout: 'a'.repeat(200), stderr: '', outputTruncated: false },
    [],
    redactor,
    128
  )
  assert.ok(Buffer.byteLength(small.stdout) + Buffer.byteLength(small.stderr) <= 128)
  assert.equal(small.truncated, true)
  assert.equal(small.stdout.includes('[truncated'), true)
  assert.equal(small.stdout.startsWith('aaaa'), true)

  // When stderr is the stream the limit cuts, the marker lands there.
  const stderrCut = stageCapture(
    { stdout: 'out', stderr: 'e'.repeat(500), outputTruncated: false },
    [],
    redactor,
    128
  )
  assert.ok(Buffer.byteLength(stderrCut.stdout) + Buffer.byteLength(stderrCut.stderr) <= 128)
  assert.equal(stderrCut.truncated, true)
  assert.equal(stderrCut.stderr.endsWith(STAGE_LOG_TRUNCATION_MARKER), true)
  assert.equal(stderrCut.stdout, 'out')

  // A capture exactly at the limit is kept whole, without a marker.
  const exact = stageCapture(
    { stdout: 'a'.repeat(60), stderr: 'b'.repeat(68), outputTruncated: false },
    [],
    redactor,
    128
  )
  assert.deepEqual(exact, { stdout: 'a'.repeat(60), stderr: 'b'.repeat(68), truncated: false })

  // A limit too small for the marker truncates without exceeding it.
  const tiny = stageCapture(
    { stdout: 'a'.repeat(100), stderr: '', outputTruncated: false },
    [],
    redactor,
    8
  )
  assert.ok(Buffer.byteLength(tiny.stdout) <= 8)
  assert.equal(tiny.truncated, true)
})

test('build-secret masking is leftmost-longest and never rescans its replacement', () => {
  const first = 'a'.repeat(10) + 'b'.repeat(10)
  const second = 'b'.repeat(10) + 'c'.repeat(10)
  const third = 'c'.repeat(5) + 'd'.repeat(5)
  const env = [
    { name: 'FIRST', secret: true, value: first },
    { name: 'SECOND', secret: true, value: second },
    { name: 'THIRD', secret: true, value: third },
  ]
  // The second secret overlaps the first, so it is consumed with it; the
  // third starts after the first ends and is masked on its own.
  const masked = maskBuildOutput(
    {
      stdout: first + 'c'.repeat(10) + 'd'.repeat(5) + ' tail',
      stderr: '',
      outputTruncated: false,
    },
    env
  )
  assert.equal(masked.stdout, '[redacted]' + 'c'.repeat(5) + '[redacted] tail')

  // A secret that is a substring of the replacement marker must not be
  // applied again to text the masker already produced.
  const marker = maskBuildOutput({ stdout: 'xredactedx', stderr: '', outputTruncated: false }, [
    { name: 'WORD', secret: true, value: 'redacted' },
  ])
  assert.equal(marker.stdout, 'x[redacted]x')
})

test('build-secret masking stays correct on long crafted near-matching output', () => {
  const secret = 'A'.repeat(4000) + 'C' + 'A'.repeat(4000)
  const nearMiss = 'A'.repeat(4000) + 'B' + 'A'.repeat(4000)
  const run = 'A'.repeat(2_000_000)
  const masked = maskBuildOutput(
    { stdout: `${run} end ${secret} tail ${nearMiss}`, stderr: '', outputTruncated: false },
    [{ name: 'LONG', secret: true, value: secret }]
  )
  assert.equal(masked.stdout, `${run} end [redacted] tail ${nearMiss}`)
})

test('build-secret masking bounds variant collection for oversized environments', () => {
  assert.ok(MAX_SECRET_MASK_VARIANT_CHARS > 0 && MAX_SECRET_MASK_VARIANT_CHARS <= 256 * 1024)
  assert.ok(MAX_SECRET_MASK_VARIANT_COUNT > 0 && MAX_SECRET_MASK_VARIANT_COUNT <= 8192)
  // Values far beyond the plane build-environment bound in total: collection
  // must stop at the caps (whole values first) instead of expanding every
  // derived form of every secret, and early whole values stay masked.
  const env = Array.from({ length: 40 }, (_, i) => ({
    name: `FILLER_${i}`,
    secret: true,
    value: `${i}-` + 'x'.repeat(8000),
  }))
  const masked = maskBuildOutput(
    {
      stdout: `${env[0].value} ${'x'.repeat(9000)} tail`,
      stderr: '',
      outputTruncated: false,
    },
    env
  )
  assert.equal(masked.stdout, `[redacted] ${'x'.repeat(9000)} tail`)
})

test('build-secret masking keeps every whole form of a plane-bounded environment', () => {
  // Four secrets near the 64 KiB plane bound in total: their whole forms
  // exceed the derived-fragment budget, but the URL-encoded form of the last
  // one must still be masked.
  assert.ok(MAX_SECRET_MASK_WHOLE_FORM_CHARS >= 64 * 1024 * 48)
  const env = Array.from({ length: 4 }, (_, i) => ({
    name: `PEM_${i}`,
    secret: true,
    value: `${i}/+=` + 'k+/='.repeat(3750),
  }))
  const leaked = encodeURIComponent(env[3].value)
  assert.ok(env.reduce((n, e) => n + e.value.length, 0) <= 64 * 1024)
  const masked = maskBuildOutput(
    { stdout: `before ${leaked} after`, stderr: '', outputTruncated: false },
    env
  )
  assert.equal(masked.stdout, 'before [redacted] after')
})

test('stage-log masking builds no regex from secret variants', () => {
  const sourcePath = decodeURIComponent(new URL('../src/stageLogs.mjs', import.meta.url).pathname)
  const source = readFileSync(sourcePath, 'utf8')
  assert.equal(source.includes('new RegExp'), false)
})
