import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APP_BASE_IMAGE_DIGESTS, APP_BUILD_STRATEGY_VERSION } from 'openflare-app-build'
import { IMAGE_BUILD_STAGE_LOG_BYTES, Redactor } from 'openflare-runner-core'
import { deriveCacheIdentityForClaim } from '../lib/cacheIdentity.mjs'
import { BuildCacheSlotManager } from '../lib/cacheSlots.mjs'
import { BuildContextExtractor } from '../lib/context.mjs'
import { FakeBuildExecutor } from '../lib/executor.mjs'
import { BuildRunnerService } from '../lib/runner.mjs'
import {
  BUILD_ID,
  BUILD_SECRET,
  buildClaim,
  config,
  deferred,
  FakePlaneClient,
  FakeWorkspaceManager,
  muteLogger,
  PUSH_PASSWORD,
  RUNNER_ID,
} from './helpers.mjs'
import { gzipContext, tar, tarEntry } from './tarFixtures.mjs'

/** @param {Buffer} data */
function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * @param {{
 *   claim?: unknown,
 *   config?: Partial<import('../lib/config.mjs').BuildRunnerConfig>,
 *   executor?: import('../lib/executor.mjs').BuildExecutor,
 *   context?: import('../lib/context.mjs').ContextDownload,
 *   contextExtractor?: import('../lib/context.mjs').BuildContextExtractor,
 *   workspaceFiles?: Record<string, string>,
 *   cacheMaintenance?: {
 *     updateProtectedOwners(owners: readonly import('../lib/cacheSlots.mjs').BuildCacheOwner[], available: boolean): void,
 *     run(reason?: 'startup' | 'periodic' | 'post-build' | 'manual'): Promise<unknown>,
 *   },
 * }} [options]
 */
function service(options = {}) {
  /** @type {string[]} */
  const messages = []
  const redactor = new Redactor()
  const plane = new FakePlaneClient({
    claim: 'claim' in options ? options.claim : buildClaim(),
    context: options.context,
  })
  const workspaces = new FakeWorkspaceManager({ files: options.workspaceFiles })
  const runner = new BuildRunnerService({
    config: config(options.config),
    planeClient: plane,
    executor: options.executor ?? new FakeBuildExecutor(),
    contextExtractor: options.contextExtractor,
    workspaceManager: workspaces,
    redactor,
    logger: muteLogger(messages),
    cacheMaintenance: options.cacheMaintenance,
    sleep: async () => {},
  })
  return { messages, plane, redactor, runner, workspaces }
}

test('the runner feeds the queue snapshot to cache maintenance and runs a post-build pass', async () => {
  /** @type {unknown[][]} */
  const events = []
  const protectedOwner = {
    teamId: 'team-a',
    projectId: 'prj_1',
    environmentId: 'env_1',
    containerId: 'ctr_1',
  }
  const { runner } = service({
    claim: buildClaim({ protectedOwners: [protectedOwner] }),
    cacheMaintenance: {
      updateProtectedOwners(owners, available) {
        events.push(['update', owners, available])
      },
      async run(reason) {
        events.push(['run', reason])
      },
    },
  })

  await runner.runOnce()

  assert.deepEqual(events[0], ['update', [protectedOwner], true])
  assert.deepEqual(events.at(-1), ['run', 'post-build'])
})

test('a claimed build records stages, reports a terminal failure and cleans up', async () => {
  const { messages, plane, redactor, runner, workspaces } = service()

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'BUILD_EXECUTOR_UNAVAILABLE')
  assert.equal(result.failureReported, true)
  assert.deepEqual(
    plane.transitions.map((entry) => entry.state),
    ['PREPARING', 'BUILDING', 'PUSHING']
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

test('a BUILD_SECRET_LEAK failure never reports a digest', async () => {
  const executor = new FakeBuildExecutor({
    mode: 'fail',
    errorCode: 'BUILD_SECRET_LEAK',
    errorMessage: `the pushed image metadata contains a build secret ${BUILD_SECRET}`,
    metadata: {
      secretLeak: {
        matches: 1,
        fields: ['env'],
        encodings: ['plain'],
        truncated: false,
        candidateTagDeleted: true,
        cacheQuarantined: true,
      },
    },
  })
  const { plane, runner } = service({ executor })

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'BUILD_SECRET_LEAK')
  assert.equal(result.failureReported, true)
  assert.deepEqual(plane.completions, [])
  assert.equal(plane.failures.length, 1)
  assert.equal(plane.failures[0].failure.errorCode, 'BUILD_SECRET_LEAK')
  assert.equal(JSON.stringify(plane.failures).includes(BUILD_SECRET), false)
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

test('a successful build reports the digest and the resolved Dockerfile to the plane', async () => {
  const { plane, runner, workspaces } = service({
    executor: new FakeBuildExecutor({ mode: 'succeed' }),
  })

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'succeeded')
  assert.equal(plane.failures.length, 0)
  assert.equal(plane.completions.length, 1)
  assert.deepEqual(plane.completions[0].completion, {
    attempt: 1,
    digest: `sha256:${'0'.repeat(64)}`,
    image: `registry.example.test/team-a/api:build-${buildClaim().buildId}`,
  })
  assert.deepEqual(
    plane.transitions.map((entry) => entry.state),
    ['PREPARING', 'BUILDING', 'PUSHING']
  )
  assert.equal(plane.transitions[0].patch.effectiveDockerfile, 'FROM scratch\n')
  assert.deepEqual(
    plane.stageLogs.map((entry) => entry.stage),
    ['prepare', 'build', 'push']
  )
  assert.deepEqual(workspaces.cleaned, [buildClaim().deploymentId])
})

test('a completion the plane rejects is a terminal failure, never a silent success', async () => {
  const { plane, runner, workspaces } = service({
    executor: new FakeBuildExecutor({ mode: 'succeed' }),
  })
  plane.completeBuild = async () => {
    throw new Error('plane has no complete route yet')
  }

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'failed')
  assert.equal(plane.completions.length, 0)
  assert.equal(plane.failures.length, 1)
  // Unknown exceptions stay opaque; the failure is still reported.
  assert.equal(result.errorCode, 'RUNNER_INTERNAL_ERROR')
  assert.deepEqual(workspaces.cleaned, [buildClaim().deploymentId])
})

test('an untyped cache-slot failure logs a safe internal module location', async () => {
  const secret = 'cache-slot-test-secret-0123456789abcdef'
  const cacheRootParent = await mkdtemp(join(tmpdir(), 'ofbr-cache-error-'))
  const cacheRoot = join(cacheRootParent, secret)
  await writeFile(cacheRoot, 'not a directory')
  const slots = new BuildCacheSlotManager({ cacheRoot })
  const owner = {
    teamId: 'team-a',
    projectId: 'prj_1',
    environmentId: 'env_1',
    containerId: 'ctr_1',
  }
  const executor = {
    /** @param {import('../lib/executor.mjs').BuildExecutorInput} input */
    async execute(input) {
      await slots.acquire({
        owner,
        storageId: 'd'.repeat(64),
        buildId: input.claim.buildId,
        deploymentId: input.claim.deploymentId,
        metadata: {
          cacheScope: 'a'.repeat(64),
          dockerfilePath: 'Dockerfile',
          target: null,
          platform: 'linux/amd64',
          buildArgsHash: 'b'.repeat(64),
          strategy: { kind: 'dockerfile', version: 'dockerfile-v1' },
          builder: { buildkitVersion: 'moby/buildkit:test', frontend: 'dockerfile.v0' },
          secretGeneration: 'none',
        },
      })
      throw new Error('cache acquisition unexpectedly succeeded')
    },
  }

  try {
    const { messages, plane, runner } = service({ executor })
    const result = await runner.runOnce()

    assert.equal(result.outcome, 'failed')
    assert.equal(result.errorCode, 'RUNNER_INTERNAL_ERROR')
    const line = messages.find((message) => message.includes(`build ${BUILD_ID} failed:`))
    assert.ok(line)
    assert.match(line, /RUNNER_INTERNAL_ERROR: unexpected runner error/)
    assert.match(line, /type=Error/)
    assert.match(line, /code=EEXIST/)
    assert.match(line, /errno=-?\d+/)
    assert.match(line, /syscall=mkdir/)
    assert.match(line, /cacheSlots\.mjs:\d+/)
    assert.equal(line.includes(secret), false)
    assert.equal(line.includes('runner.test.mjs'), false)
    assert.equal(plane.failures.length, 1)
    assert.equal(plane.failures[0].failure.errorMessage, 'unexpected runner error')
    assert.equal(JSON.stringify(plane.failures).includes(secret), false)
  } finally {
    await slots.close().catch(() => {})
    await rm(cacheRootParent, { recursive: true, force: true })
  }
})

test('a stage log over the plane limit is truncated with a marker and accepted', async () => {
  const executor = new FakeBuildExecutor({
    mode: 'fail',
    buildOutput: 'x'.repeat(IMAGE_BUILD_STAGE_LOG_BYTES + 1024 * 1024),
    pushOutput: 'push output',
  })
  const { plane, runner } = service({ executor })

  await runner.runOnce()

  // The fake plane rejects captures over the shared limit, so a recorded
  // build entry proves the runner truncated before upload.
  const buildLog = plane.stageLogs.find((entry) => entry.stage === 'build')
  assert.ok(buildLog)
  const stored =
    Buffer.byteLength(String(buildLog.data.stdout)) +
    Buffer.byteLength(String(buildLog.data.stderr))
  assert.ok(stored <= IMAGE_BUILD_STAGE_LOG_BYTES)
  assert.equal(buildLog.data.truncated, true)
  assert.match(String(buildLog.data.stdout), /\[truncated/)
  // The capture is a prefix of the output plus the marker, not empty filler.
  assert.equal(String(buildLog.data.stdout).startsWith('xxxx'), true)
})

test('runOnce stays idle when the plane has no claim', async () => {
  /** @type {unknown[][]} */
  const events = []
  const { runner, workspaces } = service({
    claim: null,
    cacheMaintenance: {
      updateProtectedOwners(owners, available) {
        events.push([owners, available])
      },
      async run() {},
    },
  })
  const result = await runner.runOnce()
  assert.deepEqual(result, { claimed: false })
  assert.deepEqual(workspaces.created, [])
  // No claimed job means no queue snapshot for eviction protection.
  assert.deepEqual(events, [[[], false]])
})

test('a malicious context fails in PREPARING before the build starts', async () => {
  let executed = false
  const executor = {
    async execute() {
      executed = true
      throw new Error('must not run')
    },
  }
  const archive = gzipContext(tar([tarEntry({ name: '../escape.txt' }, Buffer.from('x'))]))
  const claim = buildClaim({
    context: {
      sha256: sha256(archive),
      bytes: archive.byteLength,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  })
  const { plane, runner, workspaces } = service({
    claim,
    executor,
    contextExtractor: new BuildContextExtractor(),
    context: {
      stream: (async function* () {
        yield archive
      })(),
      sha256: sha256(archive),
      bytes: archive.byteLength,
    },
  })

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'BUILD_CONTEXT_INVALID')
  assert.equal(executed, false)
  assert.deepEqual(plane.transitions, [])
  assert.deepEqual(workspaces.cleaned, [claim.deploymentId])
  assert.equal(plane.failures.length, 1)
  assert.equal(plane.failures[0].failure.errorCode, 'BUILD_CONTEXT_INVALID')
})

test('a verified context is extracted into the workspace before BUILDING', async () => {
  const dockerfile = Buffer.from('FROM scratch\n')
  const archive = gzipContext(tar([tarEntry({ name: 'Dockerfile' }, dockerfile)]))
  const claim = buildClaim({
    context: {
      sha256: sha256(archive),
      bytes: archive.byteLength,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  })
  /** @type {string | null} */
  let seen = null
  const executor = {
    /** @param {import('../lib/executor.mjs').BuildExecutorInput} input */
    async execute(input) {
      seen = await readFile(join(input.workspace.repoDir, 'Dockerfile'), 'utf8')
      throw new Error('stop after prepare')
    },
  }
  const { plane, runner, workspaces } = service({
    claim,
    executor,
    contextExtractor: new BuildContextExtractor(),
    context: {
      stream: (async function* () {
        yield archive
      })(),
      sha256: sha256(archive),
      bytes: archive.byteLength,
    },
  })

  await runner.runOnce()

  assert.equal(seen, 'FROM scratch\n')
  assert.deepEqual(
    plane.transitions.map((entry) => entry.state),
    ['PREPARING', 'BUILDING']
  )
  assert.equal(plane.stageLogs[0].stage, 'prepare')
  assert.match(String(plane.stageLogs[0].data.stdout), /extracted 13 bytes in 1 entries/)
  assert.deepEqual(workspaces.cleaned, [claim.deploymentId])
})

const NUXT_CONTEXT = {
  'package.json': JSON.stringify({
    name: 'fixture',
    packageManager: 'pnpm@9.15.3',
    dependencies: { nuxt: '^3.14.0' },
  }),
  'nuxt.config.ts': 'export default {}\n',
  'pnpm-lock.yaml': 'lockfileVersion: 9\n',
}

test('auto uses a repository Dockerfile and reports the resolution before BUILDING', async () => {
  /** @type {{ input: import('../lib/executor.mjs').BuildExecutorInput | null }} */
  const observed = { input: null }
  const executor = {
    /**
     * @param {import('../lib/executor.mjs').BuildExecutorInput} input
     * @returns {Promise<import('../lib/executor.mjs').BuildSuccess>}
     */
    async execute(input) {
      observed.input = input
      await input.enterPhase('PUSHING', { step: 'push', message: 'image push started' })
      return {
        outcome: 'succeeded',
        digest: `sha256:${'1'.repeat(64)}`,
        image: `registry.example.test/team-a/api:build-${BUILD_ID}`,
        effectiveDockerfile: 'FROM scratch\n',
      }
    },
  }
  const { plane, runner } = service({
    claim: buildClaim({ strategy: 'auto', strategyVersion: 'auto-v1', strategyPreference: 'auto' }),
    workspaceFiles: { ...NUXT_CONTEXT, Dockerfile: 'FROM scratch\n' },
    executor,
  })

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'succeeded')
  assert.deepEqual(
    plane.transitions.map((entry) => entry.state),
    ['PREPARING', 'BUILDING', 'PUSHING']
  )
  const resolution = plane.transitions[0].patch
  assert.equal(resolution.step, 'plan')
  assert.equal(resolution.resolvedStrategy, 'dockerfile')
  assert.equal(resolution.framework, null)
  assert.equal(resolution.templateId, null)
  assert.equal(resolution.detection, null)
  assert.equal(resolution.effectiveDockerfile, 'FROM scratch\n')
  assert.ok(observed.input)
  assert.equal(observed.input.dockerfile?.directory, observed.input.workspace.repoDir)
  assert.equal(observed.input.dockerfile?.filename, 'Dockerfile')
})

test('generated builds write a private Dockerfile and report template evidence', async () => {
  /** @type {{ input: import('../lib/executor.mjs').BuildExecutorInput | null, generated: { dockerfile: string, dockerignore: string } | null }} */
  const observed = { input: null, generated: null }
  const executor = {
    /**
     * @param {import('../lib/executor.mjs').BuildExecutorInput} input
     * @returns {Promise<import('../lib/executor.mjs').BuildSuccess>}
     */
    async execute(input) {
      observed.input = input
      const directory = input.dockerfile?.directory ?? ''
      const dockerfile = await readFile(join(directory, 'Dockerfile'), 'utf8')
      const dockerignore = await readFile(join(directory, 'Dockerfile.dockerignore'), 'utf8')
      observed.generated = { dockerfile, dockerignore }
      // Neither artifact may be visible to the untrusted build context.
      await assert.rejects(() => stat(join(input.workspace.repoDir, 'Dockerfile')))
      await assert.rejects(() => stat(join(input.workspace.repoDir, '.dockerignore')))
      await input.enterPhase('PUSHING', { step: 'push', message: 'image push started' })
      return {
        outcome: 'succeeded',
        digest: `sha256:${'2'.repeat(64)}`,
        image: `registry.example.test/team-a/api:build-${BUILD_ID}`,
        effectiveDockerfile: dockerfile,
      }
    },
  }
  const { plane, runner } = service({
    claim: buildClaim({
      strategy: 'auto',
      strategyVersion: 'auto-v1',
      strategyPreference: 'generated',
    }),
    workspaceFiles: NUXT_CONTEXT,
    executor,
  })

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'succeeded')
  assert.ok(observed.input)
  assert.equal(
    observed.input.dockerfile?.directory,
    join(observed.input.workspace.rootDir, 'app-build')
  )
  assert.equal(observed.input.dockerfile?.filename, 'Dockerfile')
  assert.ok(observed.generated)
  assert.match(observed.generated.dockerfile, /# syntax=docker\/dockerfile:1/)
  assert.match(
    observed.generated.dockerfile,
    /FROM node:22-bookworm-slim@sha256:[0-9a-f]{64} AS deps/
  )
  assert.match(observed.generated.dockerignore, /node_modules/)

  const resolution = plane.transitions[0].patch
  assert.equal(resolution.resolvedStrategy, 'generated')
  assert.equal(resolution.framework, 'nuxt')
  assert.equal(resolution.templateId, 'nuxt@1')
  assert.ok(
    /** @type {{ evidence: string[] }} */ (resolution.detection).evidence.includes(
      'package.json depends on nuxt@^3.14.0'
    )
  )
  assert.equal(resolution.effectiveDockerfile, observed.generated.dockerfile)
  assert.deepEqual(resolution.baseImages, [
    {
      image: 'node:22-bookworm-slim',
      digest: APP_BASE_IMAGE_DIGESTS['node:22-bookworm-slim'],
    },
  ])
  assert.equal(plane.completions[0].completion.digest, `sha256:${'2'.repeat(64)}`)
  assert.match(String(plane.stageLogs[0].data.stdout), /strategy generated nuxt@1/)

  // The executor sees the resolved strategy, not the template-less claim, so
  // a per-project cache identity can be derived for the generated build.
  const executed = observed.input.claim
  assert.equal(executed.strategy, 'generated')
  assert.equal(executed.strategyVersion, APP_BUILD_STRATEGY_VERSION)
  assert.equal(executed.templateId, 'nuxt@1')
  const identity = deriveCacheIdentityForClaim(
    { ...executed, cachePolicy: { mode: 'per-project' } },
    new Uint8Array(32).fill(7),
    'moby/buildkit:test'
  )
  assert.deepEqual(identity.metadata.strategy, {
    kind: 'generated',
    version: APP_BUILD_STRATEGY_VERSION,
    templateId: 'nuxt@1',
  })
})

test('a context without a Dockerfile or supported framework fails before BUILDING', async () => {
  let executed = false
  const executor = {
    async execute() {
      executed = true
      throw new Error('must not run')
    },
  }
  const { plane, runner } = service({
    claim: buildClaim({ strategy: 'auto', strategyVersion: 'auto-v1', strategyPreference: 'auto' }),
    workspaceFiles: { 'README.md': '# empty\n' },
    executor,
  })

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'NO_FRAMEWORK_DETECTED')
  assert.equal(executed, false)
  assert.deepEqual(plane.transitions, [])
  assert.equal(plane.failures.length, 1)
  const failure = plane.failures[0].failure
  assert.match(String(failure.errorMessage), /No Dockerfile exists at \.\/Dockerfile/)
  assert.match(String(failure.errorMessage), /Checked: Dockerfile at the configured path/)
  assert.ok(/** @type {{ checked: string[] }} */ (failure.metadata).checked.includes('go.mod'))
})

test('a pinned dockerfile that is missing fails without falling back to generated', async () => {
  let executed = false
  const executor = {
    async execute() {
      executed = true
      throw new Error('must not run')
    },
  }
  const { plane, runner } = service({
    claim: buildClaim({
      strategy: 'dockerfile',
      strategyVersion: 'dockerfile-v1',
      strategyPreference: 'dockerfile',
    }),
    workspaceFiles: NUXT_CONTEXT,
    executor,
  })

  const result = await runner.runOnce()

  assert.equal(result.outcome, 'failed')
  assert.equal(result.errorCode, 'DOCKERFILE_MISSING')
  assert.equal(executed, false)
  assert.deepEqual(plane.transitions, [])
  const failure = plane.failures[0].failure
  assert.match(String(failure.errorMessage), /\.\/Dockerfile does not exist/)
  assert.match(String(failure.errorMessage), /Checked: Dockerfile at \.\/Dockerfile/)
})

test('a successful heartbeat renews the registered cache protection lease', async () => {
  const gate = deferred()
  let renewals = 0
  const executor = {
    /** @param {import('../lib/executor.mjs').BuildExecutorInput} input */
    async execute(input) {
      input.registerCacheLeaseRenewal?.(async () => {
        renewals += 1
        return true
      })
      await gate.promise
      await input.recordOutput('build', { stdout: 'built', stderr: '', outputTruncated: false })
      await input.enterPhase('PUSHING', { step: 'push', message: 'image push started' })
      await input.recordOutput('push', { stdout: 'pushed', stderr: '', outputTruncated: false })
      input.registerCacheLeaseRenewal?.(null)
      return {
        outcome: /** @type {const} */ ('succeeded'),
        digest: `sha256:${'0'.repeat(64)}`,
        image: 'registry.example.test/team-a/api:build',
        effectiveDockerfile: 'FROM scratch\n',
      }
    },
  }
  const { plane, runner } = service({
    claim: buildClaim({ heartbeatIntervalMs: 100 }),
    executor,
  })

  const run = runner.runOnce()
  // Heartbeats fire every 100ms (the claim cadence wins over the runner
  // ceiling); wait until at least two renewals rode on successful beats.
  const deadline = Date.now() + 5_000
  while (renewals < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(renewals >= 2, `expected heartbeat renewals, got ${renewals}`)
  assert.ok(plane.heartbeats >= 2)

  gate.resolve(undefined)
  const result = await run
  assert.equal(result.outcome, 'succeeded')
  // Registration was cleared by the executor (and again by the runner), so
  // no renewal can fire after the build ends.
  const renewalsAtEnd = renewals
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(renewals, renewalsAtEnd)
})

test('a failing cache lease renewal never fails the heartbeat or the build', async () => {
  const gate = deferred()
  let attempts = 0
  const executor = {
    /** @param {import('../lib/executor.mjs').BuildExecutorInput} input */
    async execute(input) {
      input.registerCacheLeaseRenewal?.(async () => {
        attempts += 1
        throw new Error('metadata disk busy')
      })
      await gate.promise
      input.registerCacheLeaseRenewal?.(null)
      return {
        outcome: /** @type {const} */ ('succeeded'),
        digest: `sha256:${'0'.repeat(64)}`,
        image: 'registry.example.test/team-a/api:build',
        effectiveDockerfile: 'FROM scratch\n',
      }
    },
  }
  const { plane, runner } = service({
    claim: buildClaim({ heartbeatIntervalMs: 100 }),
    executor,
  })

  const run = runner.runOnce()
  const deadline = Date.now() + 5_000
  while (attempts < 1 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(attempts >= 1, 'expected at least one renewal attempt on heartbeat')
  gate.resolve(undefined)
  const result = await run
  assert.equal(result.outcome, 'succeeded')
  assert.ok(plane.heartbeats >= 1)
})
