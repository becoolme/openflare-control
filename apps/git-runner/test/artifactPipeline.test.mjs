import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_MANIFEST_BYTES } from '../lib/artifact.mjs'
import {
  GitArtifactPipeline,
  readVerifiedPayload,
  verifierEnvironment,
} from '../lib/artifactPipeline.mjs'
import { PlaneApiError, Redactor } from 'openflare-runner-core'
import { testDeploymentId, testJob, testToken } from './helpers.mjs'
import { writeArtifactFixture } from './artifactFixture.mjs'

/**
 * Recording plane client double for pipeline tests.
 *
 * @param {Record<string, unknown>} [options]
 */
function planePipelineMock(options = {}) {
  /** @type {Record<string, unknown>[]} */
  const calls = []
  const defaultResolution = {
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
  return {
    calls,
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {Record<string, unknown>} logical
     * @param {AbortSignal} [signal]
     */
    async resolveJobResources(jobId, runnerId, logical, signal) {
      calls.push({ type: 'resolve', jobId, runnerId, logical, signal })
      if (options.resolveError) throw /** @type {Error} */ (options.resolveError)
      return /** @type {never} */ (options.resolution ?? defaultResolution)
    },
    /**
     * @param {string} jobId
     * @param {string} runnerId
     * @param {string} kind
     * @param {string} digest
     * @param {Uint8Array} bytes
     * @param {AbortSignal} [signal]
     */
    async uploadArtifactObject(jobId, runnerId, kind, digest, bytes, signal) {
      calls.push({
        type: 'upload',
        jobId,
        runnerId,
        kind,
        digest,
        bytes: Buffer.from(bytes),
        signal,
      })
      if (options.uploadError) throw /** @type {Error} */ (options.uploadError)
      if (options.onUpload) /** @type {(kind: string) => void} */ (options.onUpload)(kind)
      return { digest: options.echoDigest ?? digest }
    },
    /**
     * @param {string} jobId
     * @param {Record<string, unknown>} body
     * @param {AbortSignal} [signal]
     */
    async deployJobArtifact(jobId, body, signal) {
      calls.push({ type: 'deploy', jobId, body, signal })
      if (options.deployError) throw /** @type {Error} */ (options.deployError)
      if (options.deployHook) return /** @type {() => unknown} */ (options.deployHook)()
      return (
        options.deployResult ?? {
          versionId: /** @type {Record<string, unknown>} */ (body.version).versionId,
          artifactDigest: body.artifactDigest,
          planeRevision: 7,
          created: true,
        }
      )
    },
  }
}

/**
 * Recording process-runner double returning the verifier summary.
 *
 * @param {Record<string, unknown>} [options]
 */
function processRunnerMock(options = {}) {
  /** @type {{ command: string, args: readonly string[], options: Record<string, unknown> }[]} */
  const calls = []
  return {
    calls,
    /**
     * @param {string} command
     * @param {readonly string[]} args
     * @param {Record<string, unknown>} [runOptions]
     */
    async run(command, args, runOptions = {}) {
      calls.push({ command, args, options: runOptions })
      if (options.hook) {
        return /** @type {(command: string, args: readonly string[], options: Record<string, unknown>) => object} */ (
          options.hook
        )(command, args, runOptions)
      }
      return {
        code: options.code ?? 0,
        signal: null,
        stdout: options.stdout ?? '',
        stderr: options.stderr ?? '',
        timedOut: options.timedOut ?? false,
        aborted: options.aborted ?? false,
        outputTruncated: options.outputTruncated ?? false,
      }
    },
  }
}

/** Executable-shaped stat result for the trusted verifier identity check. */
async function executableStat() {
  return { isFile: () => true, mode: 0o755 }
}

/**
 * @param {Record<string, unknown>} summary
 * @returns {Record<string, unknown>} process mock options emitting the summary
 */
function verifySuccess(summary) {
  return { stdout: `${JSON.stringify(summary)}\n` }
}

async function makeDirs() {
  const root = await mkdtemp(join(tmpdir(), 'ofpipe-test-'))
  const artifactDir = join(root, 'artifact')
  const homeDir = join(root, 'home')
  await mkdir(artifactDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  return {
    root,
    artifactDir,
    homeDir,
    async cleanup() {
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('validateArtifact executes the trusted verifier with exact argv and a credential-free environment', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const proc = processRunnerMock(verifySuccess(fixture.summary))
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (planePipelineMock()),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (proc),
      hostEnv: { PATH: '/usr/bin:/bin', GIT_RUNNER_TOKEN: testToken },
      statFile: /** @type {never} */ (executableStat),
    })
    const result = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    assert.equal(result.artifactDigest, fixture.artifactDigest)
    assert.equal(result.bundleDigest, fixture.bundleDigest)
    assert.equal(proc.calls.length, 1)
    const call = proc.calls[0]
    assert.equal(call?.command, '/usr/local/bin/of')
    assert.deepEqual(call?.args, [
      'artifact',
      'verify',
      '--json',
      '--',
      await realpath(dirs.artifactDir),
    ])
    const env = /** @type {Record<string, string>} */ (call?.options.env)
    assert.deepEqual(Object.keys(env).sort(), ['CI', 'HOME', 'NO_COLOR', 'PATH', 'TMPDIR'])
    assert.equal(env.HOME, dirs.homeDir)
    assert.equal(env.PATH, '/usr/bin:/bin')
    assert.equal(JSON.stringify(env).includes(testToken), false)
    assert.equal(call?.options.cwd, undefined)
    assert.equal(typeof call?.options.timeoutMs, 'number')
  } finally {
    await dirs.cleanup()
  }
})

test('validateArtifact rejects a symlinked artifact root before invoking the verifier', async () => {
  const dirs = await makeDirs()
  try {
    // The build container controls the artifact mount: it can replace the
    // nested artifact directory with a symlink. Even one resolving to a
    // perfectly valid tree inside the job must not be followed — the
    // workspace boundary is what keeps trusted reads inside the job.
    const real = join(dirs.root, 'real-artifact')
    await mkdir(real)
    const fixture = await writeArtifactFixture(real)
    await rm(dirs.artifactDir, { recursive: true, force: true })
    await symlink(real, dirs.artifactDir)
    const proc = processRunnerMock(verifySuccess(fixture.summary))
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (planePipelineMock()),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (proc),
      hostEnv: {},
    })
    await assert.rejects(
      pipeline.validateArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        homeDir: dirs.homeDir,
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_ROOT_INVALID')
        return true
      }
    )
    // The trusted verifier binary never ran on the attacker-shaped path.
    assert.equal(proc.calls.length, 0)
  } finally {
    await dirs.cleanup()
  }
})

test('validateArtifact rejects an artifact root beneath a symlinked workspace mount', async () => {
  const dirs = await makeDirs()
  try {
    const outsideMount = join(dirs.root, 'outside-mount')
    const outsideArtifact = join(outsideMount, 'artifact')
    await mkdir(outsideArtifact, { recursive: true })
    const fixture = await writeArtifactFixture(outsideArtifact)
    const mountLink = join(dirs.root, 'artifact-mount')
    await symlink(outsideMount, mountLink)
    const proc = processRunnerMock(verifySuccess(fixture.summary))
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (planePipelineMock()),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (proc),
      statFile: /** @type {never} */ (executableStat),
      hostEnv: {},
    })
    await assert.rejects(
      pipeline.validateArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: join(mountLink, 'artifact'),
        homeDir: dirs.homeDir,
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_ROOT_INVALID')
        return true
      }
    )
    assert.equal(proc.calls.length, 0)
  } finally {
    await dirs.cleanup()
  }
})

test('uploadArtifact revalidates the artifact root before resolving resources', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const plane = planePipelineMock()
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (plane),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (executableStat),
    })
    const validated = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    const outsideRoot = join(dirs.root, 'outside-root')
    await mkdir(outsideRoot)
    await rm(dirs.artifactDir, { recursive: true, force: true })
    await symlink(outsideRoot, dirs.artifactDir)
    await assert.rejects(
      pipeline.uploadArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        validated,
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_ROOT_INVALID')
        return true
      }
    )
    assert.equal(plane.calls.length, 0)
  } finally {
    await dirs.cleanup()
  }
})

test('readVerifiedPayload rejects a symlinked artifact root', async () => {
  const dirs = await makeDirs()
  try {
    const payload = Buffer.from('payload bytes')
    const outsideRoot = join(dirs.root, 'outside-root')
    await mkdir(outsideRoot)
    await writeFile(join(outsideRoot, 'payload'), payload)
    const rootLink = join(dirs.root, 'linked-root')
    await symlink(outsideRoot, rootLink)
    const sha256 = createHash('sha256').update(payload).digest('hex')
    await assert.rejects(
      readVerifiedPayload(rootLink, 'payload', sha256, payload.length, 1024),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_ROOT_INVALID')
        return true
      }
    )
  } finally {
    await dirs.cleanup()
  }
})

test('readVerifiedPayload rejects payloads escaping through symlinked intermediate directories', async () => {
  const dirs = await makeDirs()
  try {
    const payload = Buffer.from('bytes the tenant never built')
    const outside = join(dirs.root, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'payload'), payload)
    // The final component is a regular file, so lstat passes it — but the
    // intermediate objects/ component is a symlink clean out of the tree.
    await symlink(outside, join(dirs.artifactDir, 'objects'))
    const sha256 = createHash('sha256').update(payload).digest('hex')
    await assert.rejects(
      readVerifiedPayload(dirs.artifactDir, 'objects/payload', sha256, payload.length, 1024),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_PAYLOAD_INVALID')
        assert.match(/** @type {Error} */ (error).message, /escapes/)
        return true
      }
    )
    // A genuine in-tree payload still reads back fine.
    await mkdir(join(dirs.artifactDir, 'real'))
    await writeFile(join(dirs.artifactDir, 'real', 'payload'), payload)
    const read = await readVerifiedPayload(
      dirs.artifactDir,
      'real/payload',
      sha256,
      payload.length,
      1024
    )
    assert.deepEqual(read, payload)
  } finally {
    await dirs.cleanup()
  }
})

test('readVerifiedPayload rejects a final symlink even when its target stays in-tree', async () => {
  const dirs = await makeDirs()
  try {
    const payload = Buffer.from('payload bytes')
    await writeFile(join(dirs.artifactDir, 'real-payload'), payload)
    await symlink('real-payload', join(dirs.artifactDir, 'payload'))
    const sha256 = createHash('sha256').update(payload).digest('hex')
    await assert.rejects(
      readVerifiedPayload(dirs.artifactDir, 'payload', sha256, payload.length, 1024),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_PAYLOAD_INVALID')
        assert.match(/** @type {Error} */ (error).message, /not a regular file/)
        return true
      }
    )
  } finally {
    await dirs.cleanup()
  }
})

test('readVerifiedPayload streams one open handle and rejects growth after fstat', async () => {
  const dirs = await makeDirs()
  try {
    const payload = Buffer.from('payload bytes')
    await writeFile(join(dirs.artifactDir, 'payload'), payload)
    const sha256 = createHash('sha256').update(payload).digest('hex')
    let backing = Buffer.from(payload)
    let position = 0
    let opens = 0
    let openFlags = 0
    let closed = false
    /** @type {(path: string, flags: number) => Promise<import('node:fs/promises').FileHandle>} */
    const openImpl = async (_path, flags) => {
      opens += 1
      openFlags = flags
      return /** @type {never} */ ({
        async stat() {
          return { isFile: () => true, size: payload.byteLength }
        },
        /**
         * @param {Buffer} buffer
         * @param {number} offset
         * @param {number} length
         */
        async read(buffer, offset, length) {
          if (position === 0 && backing.byteLength === payload.byteLength) {
            backing = Buffer.concat([backing, Buffer.from('x')])
          }
          const end = Math.min(backing.byteLength, position + length)
          if (end <= position) return { bytesRead: 0 }
          backing.copy(buffer, offset, position, end)
          const bytesRead = end - position
          position = end
          return { bytesRead }
        },
        async close() {
          closed = true
        },
      })
    }
    await assert.rejects(
      readVerifiedPayload(dirs.artifactDir, 'payload', sha256, payload.length, 1024, {
        openImpl,
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_PAYLOAD_INVALID')
        assert.match(/** @type {Error} */ (error).message, /size does not match/)
        return true
      }
    )
    assert.equal(opens, 1, 'the payload is opened exactly once')
    assert.equal(closed, true, 'the handle is closed after the rejection')
    if (typeof constants.O_NOFOLLOW === 'number') {
      assert.notEqual(openFlags & constants.O_NOFOLLOW, 0, 'final symlinks are not followed')
    }
  } finally {
    await dirs.cleanup()
  }
})

test('readVerifiedPayload honors cancellation before reading payload bytes', async () => {
  const dirs = await makeDirs()
  try {
    const payload = Buffer.from('payload bytes')
    await writeFile(join(dirs.artifactDir, 'payload'), payload)
    const sha256 = createHash('sha256').update(payload).digest('hex')
    const controller = new AbortController()
    controller.abort()
    let opens = 0
    await assert.rejects(
      readVerifiedPayload(dirs.artifactDir, 'payload', sha256, payload.length, 1024, {
        signal: controller.signal,
        openImpl: async (path, flags) => {
          opens += 1
          return open(path, flags)
        },
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_UPLOAD_CANCELED')
        return true
      }
    )
    assert.equal(opens, 0)
  } finally {
    await dirs.cleanup()
  }
})

test('validateArtifact rejects an oversized manifest before reading it', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const manifestPath = join(dirs.artifactDir, 'manifest.json')
    await writeFile(manifestPath, Buffer.alloc(MAX_MANIFEST_BYTES + 1))
    await chmod(manifestPath, 0)
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (planePipelineMock()),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (executableStat),
    })
    await assert.rejects(
      pipeline.validateArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        homeDir: dirs.homeDir,
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_MANIFEST_INVALID')
        assert.match(/** @type {Error} */ (error).message, /exceeds the 1 MiB format limit/)
        return true
      }
    )
  } finally {
    await dirs.cleanup()
  }
})

test('validateArtifact rejects a symlinked or non-regular manifest before reading it', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const manifestPath = join(dirs.artifactDir, 'manifest.json')
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (planePipelineMock()),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (executableStat),
    })
    const input = {
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    }

    await rm(manifestPath)
    await writeFile(join(dirs.artifactDir, 'manifest.real'), '{}')
    await symlink('manifest.real', manifestPath)
    await assert.rejects(pipeline.validateArtifact(input), (error) => {
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_MANIFEST_INVALID')
      assert.match(/** @type {Error} */ (error).message, /not a regular file/)
      return true
    })

    await rm(manifestPath)
    await mkdir(manifestPath)
    await assert.rejects(pipeline.validateArtifact(input), (error) => {
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_MANIFEST_INVALID')
      assert.match(/** @type {Error} */ (error).message, /not a regular file/)
      return true
    })
  } finally {
    await dirs.cleanup()
  }
})

test('verifier non-zero exit fails with redacted bounded stderr detail', async () => {
  const dirs = await makeDirs()
  try {
    await writeArtifactFixture(dirs.artifactDir)
    const proc = processRunnerMock({
      code: 1,
      stderr: `artifact is invalid near token ${testToken}\nsecond line`,
    })
    const redactor = new Redactor([testToken])
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (planePipelineMock()),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (proc),
      redactor,
      statFile: /** @type {never} */ (executableStat),
    })
    await assert.rejects(
      pipeline.validateArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        homeDir: dirs.homeDir,
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_VERIFY_FAILED')
        const message = /** @type {Error} */ (error).message
        assert.equal(message.includes(testToken), false)
        assert.match(message, /artifact is invalid/)
        return true
      }
    )
  } finally {
    await dirs.cleanup()
  }
})

test('verifier failure detail masks build secrets the shared redactor does not know', async () => {
  const dirs = await makeDirs()
  try {
    await writeArtifactFixture(dirs.artifactDir)
    const secret = `sk_SENTINEL_${process.pid}_${Date.now()}`
    const proc = processRunnerMock({
      code: 1,
      stderr: `bad asset contains ${secret} and ${Buffer.from(secret).toString('base64')}`,
    })
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (planePipelineMock()),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (proc),
      redactor: new Redactor(),
      statFile: /** @type {never} */ (executableStat),
    })
    await assert.rejects(
      pipeline.validateArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        homeDir: dirs.homeDir,
        buildEnvironment: [{ name: 'API_KEY', secret: true, value: secret }],
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_VERIFY_FAILED')
        const message = /** @type {Error} */ (error).message
        assert.equal(
          message,
          'artifact verification failed: bad asset contains [redacted] and [redacted]'
        )
        return true
      }
    )
  } finally {
    await dirs.cleanup()
  }
})

test('verifier timeout, execution failure, and contract-violating output are distinct typed failures', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const build = (/** @type {Record<string, unknown>} */ procOptions) =>
      new GitArtifactPipeline({
        planeClient: /** @type {never} */ (planePipelineMock()),
        runnerId: 'runner-test',
        ofBinary: '/usr/local/bin/of',
        processRunner: /** @type {never} */ (processRunnerMock(procOptions)),
        statFile: /** @type {never} */ (executableStat),
      })
    const input = {
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    }
    await assert.rejects(build({ timedOut: true, code: null }).validateArtifact(input), (error) => {
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_VERIFY_TIMEOUT')
      return true
    })
    await assert.rejects(
      build({
        stdout: JSON.stringify(fixture.summary),
        stderr: 'warning: something',
      }).validateArtifact(input),
      (error) => {
        assert.equal(
          /** @type {{ code?: string }} */ (error).code,
          'ARTIFACT_VERIFY_OUTPUT_INVALID'
        )
        return true
      }
    )
    await assert.rejects(build({ stdout: 'not json' }).validateArtifact(input), (error) => {
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_VERIFY_OUTPUT_INVALID')
      return true
    })
    await assert.rejects(
      build({ hook: async () => Promise.reject(new Error('spawn ENOENT')) }).validateArtifact(
        input
      ),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_VERIFY_EXEC_FAILED')
        return true
      }
    )
    // A missing or non-executable trusted binary fails before any spawn.
    const noBinary = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (planePipelineMock()),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (
        async () => {
          throw new Error('ENOENT')
        }
      ),
    })
    await assert.rejects(noBinary.validateArtifact(input), (error) => {
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_VERIFY_EXEC_FAILED')
      return true
    })
  } finally {
    await dirs.cleanup()
  }
})

test('validateArtifact binds the worker identity and rejects unsupported tags', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const build = () =>
      new GitArtifactPipeline({
        planeClient: /** @type {never} */ (planePipelineMock()),
        runnerId: 'runner-test',
        ofBinary: '/usr/local/bin/of',
        processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
        statFile: /** @type {never} */ (executableStat),
      })
    await assert.rejects(
      build().validateArtifact({
        job: /** @type {never} */ (testJob({ workerName: 'other-worker' })),
        artifactDir: dirs.artifactDir,
        homeDir: dirs.homeDir,
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_WORKER_MISMATCH')
        return true
      }
    )

    const taggedDirs = await makeDirs()
    try {
      const tagged = await writeArtifactFixture(taggedDirs.artifactDir, { workerTag: 'v2' })
      const taggedPipeline = new GitArtifactPipeline({
        planeClient: /** @type {never} */ (planePipelineMock()),
        runnerId: 'runner-test',
        ofBinary: '/usr/local/bin/of',
        processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(tagged.summary))),
        statFile: /** @type {never} */ (executableStat),
      })
      await assert.rejects(
        taggedPipeline.validateArtifact({
          job: /** @type {never} */ (testJob()),
          artifactDir: taggedDirs.artifactDir,
          homeDir: taggedDirs.homeDir,
        }),
        (error) => {
          assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_TAG_UNSUPPORTED')
          return true
        }
      )
    } finally {
      await taggedDirs.cleanup()
    }
  } finally {
    await dirs.cleanup()
  }
})

test('validateArtifact honors pre-invocation cancellation without executing the verifier', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const proc = processRunnerMock(verifySuccess(fixture.summary))
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (planePipelineMock()),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (proc),
      statFile: /** @type {never} */ (executableStat),
    })
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      pipeline.validateArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        homeDir: dirs.homeDir,
        signal: controller.signal,
      }),
      (error) => {
        assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_VALIDATE_CANCELED')
        return true
      }
    )
    assert.equal(proc.calls.length, 0)
  } finally {
    await dirs.cleanup()
  }
})

test('uploadArtifact resolves exact logical references then uploads canonical bundle bytes', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const plane = planePipelineMock()
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (plane),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (executableStat),
    })
    const validated = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    const uploaded = await pipeline.uploadArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      validated,
    })
    const types = plane.calls.map((call) => call.type)
    assert.deepEqual(types, ['resolve', 'upload'])
    const resolve = /** @type {Record<string, unknown>} */ (plane.calls[0])
    assert.deepEqual(resolve.logical, {
      bindings: fixture.deployment.bindings,
      queueConsumers: fixture.deployment.queueConsumers,
      tailConsumers: [],
      streamingTailConsumers: [],
    })
    const upload = /** @type {Record<string, unknown>} */ (plane.calls[1])
    assert.equal(upload.kind, 'bundles')
    assert.equal(upload.digest, fixture.bundleDigest)
    assert.deepEqual(upload.bytes, fixture.bundleBytes)
    assert.equal(uploaded.uploads.bundleBytes, fixture.bundleBytes.byteLength)
    assert.equal(uploaded.uploads.assetObjects, 0)
  } finally {
    await dirs.cleanup()
  }
})

test('uploadArtifact with assets uploads objects in canonical order then the manifest last', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir, { withAssets: true })
    const plane = planePipelineMock()
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (plane),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (executableStat),
    })
    const validated = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    await pipeline.uploadArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      validated,
    })
    const kinds = plane.calls.map((call) => (call.type === 'upload' ? call.kind : call.type))
    assert.deepEqual(kinds, [
      'resolve',
      'bundles',
      'assets/objects',
      'assets/objects',
      'assets/manifests',
    ])
    const objectDigests = plane.calls
      .filter((call) => call.kind === 'assets/objects')
      .map((call) => call.digest)
    assert.deepEqual(objectDigests, [...objectDigests].sort())
    // Exact bytes crossed the boundary for every object.
    for (const call of plane.calls) {
      if (call.type !== 'upload') continue
      if (call.kind === 'bundles') {
        assert.deepEqual(call.bytes, fixture.bundleBytes)
      } else if (call.kind === 'assets/objects') {
        const original = fixture.objectFiles.find((file) => file.key === call.digest)
        assert.deepEqual(call.bytes, original?.bytes)
      } else {
        assert.deepEqual(call.bytes, fixture.assetManifestBytes)
      }
    }
  } finally {
    await dirs.cleanup()
  }
})

test('upload fails closed on payload tampering, digest echo mismatch, and cancellation', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir, { withAssets: true })
    const procRunner = processRunnerMock(verifySuccess(fixture.summary))
    const validateWith = async (/** @type {ReturnType<typeof planePipelineMock>} */ plane) => {
      const pipeline = new GitArtifactPipeline({
        planeClient: /** @type {never} */ (plane),
        runnerId: 'runner-test',
        ofBinary: '/usr/local/bin/of',
        processRunner: /** @type {never} */ (procRunner),
        statFile: /** @type {never} */ (executableStat),
      })
      const validated = await pipeline.validateArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        homeDir: dirs.homeDir,
      })
      return { pipeline, validated }
    }

    // Digest echo mismatch: the plane confirmed a different digest than requested.
    {
      const plane = planePipelineMock({ echoDigest: 'f'.repeat(64) })
      const { pipeline, validated } = await validateWith(plane)
      await assert.rejects(
        pipeline.uploadArtifact({
          job: /** @type {never} */ (testJob()),
          artifactDir: dirs.artifactDir,
          validated,
        }),
        (error) => {
          assert.equal(
            /** @type {{ code?: string }} */ (error).code,
            'ARTIFACT_UPLOAD_INVALID_RESULT'
          )
          return true
        }
      )
    }

    // Payload tampered after validation: re-read detects exact byte drift.
    {
      const plane = planePipelineMock()
      const { pipeline, validated } = await validateWith(plane)
      const firstObject = fixture.objectFiles[0]
      await writeFile(join(dirs.artifactDir, 'assets', 'objects', firstObject.key), 'tampered')
      await assert.rejects(
        pipeline.uploadArtifact({
          job: /** @type {never} */ (testJob()),
          artifactDir: dirs.artifactDir,
          validated,
        }),
        (error) => {
          assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_PAYLOAD_INVALID')
          return true
        }
      )
    }

    // Cancellation mid-upload: abort fires during the first object upload and
    // the next checkpoint stops before any further plane mutation.
    {
      const controller = new AbortController()
      let bundleUploaded = false
      const plane = planePipelineMock({
        onUpload: (/** @type {string} */ kind) => {
          if (kind === 'bundles') {
            bundleUploaded = true
            controller.abort()
          }
        },
      })
      const { pipeline, validated } = await validateWith(plane)
      await assert.rejects(
        pipeline.uploadArtifact({
          job: /** @type {never} */ (testJob()),
          artifactDir: dirs.artifactDir,
          validated,
          signal: controller.signal,
        }),
        (error) => {
          assert.equal(/** @type {{ code?: string }} */ (error).code, 'ARTIFACT_UPLOAD_CANCELED')
          return true
        }
      )
      assert.equal(bundleUploaded, true)
      assert.equal(
        plane.calls.filter((call) => call.kind === 'assets/objects').length,
        0,
        'no asset object upload may start after cancellation'
      )
    }
  } finally {
    await dirs.cleanup()
  }
})

test('resolve plane errors propagate typed when not cancellation-caused', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const planeError = new PlaneApiError(409, 'plane request rejected: secret does not exist', {
      planeCode: 'OF_GIT_DEPLOYMENT_SECRET_MISSING',
      step: 'resolve',
    })
    const plane = planePipelineMock({ resolveError: planeError })
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (plane),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (executableStat),
    })
    const validated = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    await assert.rejects(
      pipeline.uploadArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        validated,
      }),
      (error) => {
        assert.equal(error, planeError)
        return true
      }
    )
    // Nothing was staged for a deployment whose references cannot resolve.
    assert.equal(plane.calls.filter((call) => call.type === 'upload').length, 0)
  } finally {
    await dirs.cleanup()
  }
})

test('deployArtifact composes the exact strict body and parses real activation coordinates', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir, { withAssets: true })
    const plane = planePipelineMock()
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (plane),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (executableStat),
    })
    const validated = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    const uploaded = await pipeline.uploadArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      validated,
    })
    const deployed = await pipeline.deployArtifact({
      job: /** @type {never} */ (testJob()),
      uploaded,
    })
    assert.equal(deployed.versionId, `gd-${testDeploymentId}-1`)
    assert.equal(deployed.artifactDigest, fixture.artifactDigest)
    assert.equal(deployed.planeRevision, 7)

    const deployCall = plane.calls.find((call) => call.type === 'deploy')
    const body = /** @type {Record<string, unknown>} */ (deployCall?.body)
    // Exact key set at every level — nothing extra, nothing missing.
    assert.deepEqual(Object.keys(body).sort(), [
      'artifactDigest',
      'assets',
      'runnerId',
      'secretBindings',
      'version',
    ])
    assert.equal(body.runnerId, 'runner-test')
    assert.equal(body.artifactDigest, fixture.artifactDigest)
    assert.deepEqual(body.secretBindings, ['API_KEY', 'TOKEN'])
    const version = /** @type {Record<string, unknown>} */ (body.version)
    assert.deepEqual(Object.keys(version).sort(), [
      'assetsRouting',
      'assetsRunWorkerFirst',
      'bindings',
      'bundleBytes',
      'bundleSha256',
      'compatibilityDate',
      'compatibilityFlags',
      'crons',
      'mainModule',
      'modules',
      'queueConsumers',
      'streamingTailConsumers',
      'tailConsumers',
      'vars',
      'versionId',
    ])
    assert.equal(version.versionId, `gd-${testDeploymentId}-1`)
    assert.equal(version.bundleSha256, fixture.bundleDigest)
    assert.equal(version.bundleBytes, fixture.bundleBytes.byteLength)
    assert.equal(version.mainModule, 'index.js')
    assert.deepEqual(version.compatibilityFlags, ['nodejs_compat'])
    assert.deepEqual(version.crons, [{ scheduleId: 'cron-nightly', expression: '0 0 * * *' }])
    assert.deepEqual(version.vars, { A: 'x', N: 4 })
    // Assets binding merged and the list sorted by binding name.
    const bindings = /** @type {Record<string, unknown>[]} */ (version.bindings)
    assert.deepEqual(
      bindings.map((binding) => binding.name),
      ['ASSETS', 'CACHE']
    )
    assert.equal(bindings[0]?.type, 'ASSETS')
    assert.equal(bindings[0]?.resourceId, fixture.assetManifestSha256)
    assert.equal(bindings[1]?.type, 'KV_NAMESPACE')
    // Resolved references copied verbatim.
    assert.equal(version.queueConsumers, uploaded.resolution.queueConsumers)
    assert.equal(version.tailConsumers, uploaded.resolution.tailConsumers)
    const assets = /** @type {Record<string, unknown>} */ (body.assets)
    assert.equal(assets.manifestDigest, fixture.assetManifestSha256)
    const assetObjects = /** @type {Record<string, unknown>[]} */ (assets.objects)
    assert.equal(assetObjects.length, 2)
    for (const object of assetObjects) {
      const original = fixture.objectFiles.find((file) => file.key === object.digest)
      assert.equal(object.bytes, original?.bytes.byteLength)
    }
  } finally {
    await dirs.cleanup()
  }
})

test('deployArtifact omits optional keys when the artifact does not declare them', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const plane = planePipelineMock()
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (plane),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (executableStat),
    })
    const validated = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    const uploaded = await pipeline.uploadArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      validated,
    })
    await pipeline.deployArtifact({ job: /** @type {never} */ (testJob()), uploaded })
    const body = /** @type {Record<string, unknown>} */ (
      plane.calls.find((call) => call.type === 'deploy')?.body
    )
    assert.deepEqual(Object.keys(body).sort(), [
      'artifactDigest',
      'runnerId',
      'secretBindings',
      'version',
    ])
    const version = /** @type {Record<string, unknown>} */ (body.version)
    assert.equal('assetsRouting' in version, false)
    assert.equal('assetsRunWorkerFirst' in version, false)
    assert.equal('versionMetadata' in version, false)
    assert.equal('observability' in version, false)
    assert.equal('quotas' in version, false)
  } finally {
    await dirs.cleanup()
  }
})

test('deployArtifact is the non-abortable point of no return once invoked', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    // Pre-invocation cancellation: no plane deploy mutation happens at all.
    {
      const plane = planePipelineMock()
      const pipeline = new GitArtifactPipeline({
        planeClient: /** @type {never} */ (plane),
        runnerId: 'runner-test',
        ofBinary: '/usr/local/bin/of',
        processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
        statFile: /** @type {never} */ (executableStat),
      })
      const validated = await pipeline.validateArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        homeDir: dirs.homeDir,
      })
      const uploaded = await pipeline.uploadArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        validated,
      })
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(
        pipeline.deployArtifact({
          job: /** @type {never} */ (testJob()),
          uploaded,
          signal: controller.signal,
        }),
        (error) => {
          assert.equal(/** @type {{ code?: string }} */ (error).code, 'DEPLOY_CANCELED')
          return true
        }
      )
      assert.equal(plane.calls.filter((call) => call.type === 'deploy').length, 0)
    }

    // In-flight cancellation: the activation is deliberately not wired to the
    // job abort signal, so it completes and reports exact coordinates.
    {
      const controller = new AbortController()
      /** @type {{ fn: (() => void) | null }} */
      const gate_ = { fn: null }
      const gate = new Promise((resolve) => {
        gate_.fn = () => resolve(undefined)
      })
      const plane = planePipelineMock({
        deployHook: async () => {
          await gate
          controller.abort()
          return {
            versionId: `gd-${testDeploymentId}-1`,
            artifactDigest: fixture.artifactDigest,
            planeRevision: 9,
            created: true,
          }
        },
      })
      const pipeline = new GitArtifactPipeline({
        planeClient: /** @type {never} */ (plane),
        runnerId: 'runner-test',
        ofBinary: '/usr/local/bin/of',
        processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
        statFile: /** @type {never} */ (executableStat),
      })
      const validated = await pipeline.validateArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        homeDir: dirs.homeDir,
      })
      const uploaded = await pipeline.uploadArtifact({
        job: /** @type {never} */ (testJob()),
        artifactDir: dirs.artifactDir,
        validated,
      })
      const pending = pipeline.deployArtifact({
        job: /** @type {never} */ (testJob()),
        uploaded,
        signal: controller.signal,
      })
      ;/** @type {() => void} */ (gate_.fn)()
      const deployed = await pending
      assert.equal(deployed.planeRevision, 9)
      const deployCall = plane.calls.find((call) => call.type === 'deploy')
      assert.equal(
        deployCall?.signal,
        undefined,
        'the activation request must not carry the job abort signal'
      )
    }
  } finally {
    await dirs.cleanup()
  }
})

test('deployArtifact rejects malformed activation responses instead of fabricating coordinates', async () => {
  const dirs = await makeDirs()
  try {
    const fixture = await writeArtifactFixture(dirs.artifactDir)
    const plane = planePipelineMock({
      deployResult: { versionId: 'x', artifactDigest: '0'.repeat(64), planeRevision: 1 },
    })
    const pipeline = new GitArtifactPipeline({
      planeClient: /** @type {never} */ (plane),
      runnerId: 'runner-test',
      ofBinary: '/usr/local/bin/of',
      processRunner: /** @type {never} */ (processRunnerMock(verifySuccess(fixture.summary))),
      statFile: /** @type {never} */ (executableStat),
    })
    const validated = await pipeline.validateArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      homeDir: dirs.homeDir,
    })
    const uploaded = await pipeline.uploadArtifact({
      job: /** @type {never} */ (testJob()),
      artifactDir: dirs.artifactDir,
      validated,
    })
    await assert.rejects(
      pipeline.deployArtifact({ job: /** @type {never} */ (testJob()), uploaded }),
      (error) => {
        assert.equal(
          /** @type {{ code?: string }} */ (error).code,
          'ARTIFACT_DEPLOY_INVALID_RESULT'
        )
        return true
      }
    )
  } finally {
    await dirs.cleanup()
  }
})

/** @param {Record<string, unknown>} deployed */
function deployedCoordinates(deployed = {}) {
  return {
    versionId: 'version-1',
    artifactDigest: 'a'.repeat(64),
    planeRevision: 3,
    ...deployed,
  }
}

/** @param {Record<string, unknown>} [options] */
function verifyPipeline(options = {}) {
  return new GitArtifactPipeline({
    planeClient: /** @type {never} */ (planePipelineMock()),
    runnerId: 'runner-test',
    ofBinary: '/usr/local/bin/of',
    processRunner: /** @type {never} */ (processRunnerMock()),
    workerBaseDomain: /** @type {never} */ (
      'workerBaseDomain' in options ? options.workerBaseDomain : 'workers.example.test'
    ),
    probeTimeoutMs: 500,
    probeWindowMs: /** @type {number} */ (options.probeWindowMs ?? 30),
    fetchImpl: /** @type {never} */ (options.fetchImpl),
    sleep: /** @type {(ms: number, signal?: AbortSignal) => Promise<void>} */ (
      options.sleep ?? (async () => {})
    ),
    statFile: /** @type {never} */ (executableStat),
  })
}

test('verifyDeployment succeeds for any marker-free response including user error status', async () => {
  for (const status of [200, 404, 500, 302]) {
    /** @type {string[]} */
    const urls = []
    const pipeline = verifyPipeline({
      fetchImpl: async (/** @type {unknown} */ url) => {
        urls.push(String(url))
        return new Response('user body', { status })
      },
    })
    const result = await pipeline.verifyDeployment({
      job: /** @type {never} */ (testJob()),
      deployed: deployedCoordinates(),
    })
    assert.equal(result.probe, 'reachable')
    assert.equal(result.reachable, true)
    assert.equal(result.httpStatus, status)
    assert.equal(result.hostname, 'demo-worker.workers.example.test')
    assert.deepEqual(urls, ['https://demo-worker.workers.example.test/'])
  }
})

test('platform error markers are definitive proof of non-reachability and fail honestly', async () => {
  let count = 0
  const pipeline = verifyPipeline({
    fetchImpl: async () => {
      count += 1
      return new Response('upstream dns error', {
        status: 502,
        headers: { 'x-of-error': 'worker_hostname_unavailable' },
      })
    },
    probeWindowMs: 5,
  })
  await assert.rejects(
    pipeline.verifyDeployment({
      job: /** @type {never} */ (testJob()),
      deployed: deployedCoordinates(),
    }),
    (error) => {
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'DEPLOY_VERIFICATION_FAILED')
      const metadata = /** @type {{ metadata?: Record<string, unknown> }} */ (error).metadata
      assert.equal(metadata?.deploymentActivated, true)
      assert.equal(metadata?.versionId, 'version-1')
      assert.equal(metadata?.planeRevision, 3)
      assert.equal(metadata?.platformError, 'worker_hostname_unavailable')
      assert.equal(metadata?.hostname, 'demo-worker.workers.example.test')
      assert.equal(typeof metadata?.attempts, 'number')
      return true
    }
  )
  assert.equal(count >= 1, true)
})

test('connection failures retry inside the window then fail with the last probe error', async () => {
  let count = 0
  const pipeline = verifyPipeline({
    fetchImpl: async () => {
      count += 1
      if (count < 3) throw new Error('connect ECONNREFUSED')
      return new Response('ok', { status: 200 })
    },
    probeWindowMs: 10_000,
  })
  const result = await pipeline.verifyDeployment({
    job: /** @type {never} */ (testJob()),
    deployed: deployedCoordinates(),
  })
  assert.equal(result.reachable, true)
  assert.equal(result.attempts, 3)

  const failing = verifyPipeline({
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED')
    },
    probeWindowMs: 5,
  })
  await assert.rejects(
    failing.verifyDeployment({
      job: /** @type {never} */ (testJob()),
      deployed: deployedCoordinates(),
    }),
    (error) => {
      const metadata = /** @type {{ metadata?: Record<string, unknown> }} */ (error).metadata
      assert.match(String(metadata?.probeError), /ECONNREFUSED/)
      return true
    }
  )
})

test('verification without a configured base domain is honest about what was proven', async () => {
  const pipeline = verifyPipeline({ workerBaseDomain: null })
  const result = await pipeline.verifyDeployment({
    job: /** @type {never} */ (testJob()),
    deployed: deployedCoordinates(),
  })
  assert.equal(result.probe, 'not-configured')
  assert.equal(result.reachable, null)
  assert.match(String(result.detail), /activation coordinates/)
})

test('verification cancellation aborts promptly with the verify cancellation code', async () => {
  const controller = new AbortController()
  const pipeline = verifyPipeline({
    fetchImpl: async (/** @type {unknown} */ _url, /** @type {unknown} */ init) => {
      void init
      controller.abort()
      throw new Error('aborted fetch')
    },
  })
  await assert.rejects(
    pipeline.verifyDeployment({
      job: /** @type {never} */ (testJob()),
      deployed: deployedCoordinates(),
      signal: controller.signal,
    }),
    (error) => {
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'DEPLOY_VERIFY_CANCELED')
      return true
    }
  )

  const preAborted = verifyPipeline({ fetchImpl: async () => new Response('ok') })
  const second = new AbortController()
  second.abort()
  await assert.rejects(
    preAborted.verifyDeployment({
      job: /** @type {never} */ (testJob()),
      deployed: deployedCoordinates(),
      signal: second.signal,
    }),
    (error) => {
      assert.equal(/** @type {{ code?: string }} */ (error).code, 'DEPLOY_VERIFY_CANCELED')
      return true
    }
  )
})

test('verifierEnvironment never inherits runner credentials', () => {
  const env = verifierEnvironment('/home/job', {
    PATH: '/custom/bin',
    GIT_RUNNER_TOKEN: testToken,
    PLANE_ADMIN_TOKEN: 'plane-admin-token-value',
    GITHUB_APP_PRIVATE_KEY: 'private-key-material',
  })
  assert.deepEqual(Object.keys(env).sort(), ['CI', 'HOME', 'NO_COLOR', 'PATH', 'TMPDIR'])
  assert.equal(JSON.stringify(env).includes(testToken), false)
  assert.equal(JSON.stringify(env).includes('private-key-material'), false)
})
