import {
  stageCapture,
  GIT_STAGE_LOG_BYTES,
  Redactor,
  sampleFileSystemSpace,
} from 'openflare-runner-core'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, open, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertBuildContainerSpecIsolated,
  buildScriptForJob,
  createDockerBuildSpec,
  DockerBuildExecutor,
  dockerNetworkCreateArguments,
  dockerRunArguments,
} from '../lib/dockerBuild.mjs'
import {
  testConfig,
  testDeploymentId,
  testInstallationToken,
  testJob,
  testToken,
} from './helpers.mjs'

const resources = testConfig().build

function specFixture(overrides = {}) {
  return createDockerBuildSpec(
    { image: 'openflare-git-builder:test', resources },
    {
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
      ...overrides,
    }
  )
}

test('build script runs binding commands only inside the container and ends at the artifact boundary', () => {
  const script = buildScriptForJob(testJob())
  assert.match(script, /^set -eu\n/)
  assert.match(script, /^ulimit -H -f 2097152 /m)
  assert.match(script, /^ulimit -S -f 2097152 /m)
  assert.match(script, /cd '\/work\/repo\/apps\/worker'/)
  assert.match(script, /pnpm install --frozen-lockfile/)
  assert.match(script, /pnpm build/)
  assert.match(script, /of build --format openflare-artifact --output \/out\/artifact \./)
  assert.equal(script.includes(testToken), false)
  assert.equal(script.includes(testInstallationToken), false)
})

test('build script applies the per-file hard limit derived from the workspace budget', () => {
  const script = buildScriptForJob(testJob(), { fileSizeLimitBytes: 512 * 1024 * 1024 })
  assert.match(script, /^ulimit -H -f 524288 /m)
  assert.match(script, /^ulimit -S -f 524288 /m)
  const tiny = buildScriptForJob(testJob(), { fileSizeLimitBytes: 1 })
  assert.match(tiny, /^ulimit -H -f 1 /m, 'the block limit never becomes zero')
})

test('docker run construction enforces isolation, network, resource, log, and mount constraints', () => {
  const spec = specFixture()
  const args = dockerRunArguments(spec)
  const joined = args.join(' ')
  for (const expected of [
    '--rm',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=128',
    '--memory=512m',
    '--cpus=1',
    '--log-driver=json-file',
    '--log-opt=max-size=8m',
    '--log-opt=max-file=1',
    '--stop-timeout=5',
    '--user=1000:1000',
    `--network=${spec.networkName}`,
    '--entrypoint=/bin/sh',
  ]) {
    assert.equal(args.includes(expected), true, `missing ${expected}`)
  }
  assert.equal(joined.includes('/var/run/docker.sock'), false)
  assert.equal(joined.includes('/opt/openflare'), false)
  assert.equal(joined.includes('/var/lib/openflare'), false)
  assert.equal(joined.includes(testToken), false)
  assert.equal(joined.includes(testInstallationToken), false)

  const mounts = args.filter((arg) => arg.startsWith('--mount='))
  assert.equal(mounts.length, 2)
  assert.equal(
    mounts.some(
      (arg) => arg.includes('source=/tmp/ofgit-job/repo') && arg.includes('target=/work/repo')
    ),
    true
  )
  assert.equal(
    mounts.some(
      (arg) => arg.includes('source=/tmp/ofgit-job/artifact') && arg.includes('target=/out')
    ),
    true
  )

  const env = args.filter((arg) => arg.startsWith('--env=')).sort()
  assert.deepEqual(env, [
    '--env=CI=true',
    '--env=HOME=/tmp',
    '--env=OPENFLARE_ROOT_DIRECTORY=apps/worker',
  ])

  const networkArgs = dockerNetworkCreateArguments(spec)
  assert.equal(networkArgs.includes('--internal'), true)
  assert.equal(networkArgs.at(-1), spec.networkName)
  assert.equal(networkArgs.join(' ').includes('compose'), false)
})

test('build container always runs as an explicit unprivileged uid:gid with no privilege escalation', () => {
  const args = dockerRunArguments(specFixture())
  const image = args.indexOf('openflare-git-builder:test')
  assert.ok(image > 0)
  const dockerFlags = args.slice(0, image)
  // Exactly one --user, before the image so Docker (not the build shell) applies it.
  assert.deepEqual(
    dockerFlags.filter((arg) => arg.startsWith('--user')),
    ['--user=1000:1000']
  )
  for (const flag of ['--cap-drop=ALL', '--security-opt=no-new-privileges', '--read-only']) {
    assert.equal(dockerFlags.includes(flag), true, `missing ${flag}`)
  }
  assert.equal(
    dockerFlags.some((arg) => /^--pids-limit=[1-9][0-9]*$/.test(arg)),
    true
  )
  assert.equal(
    dockerFlags.some((arg) => arg === '--privileged' || arg.startsWith('--cap-add')),
    false
  )
  // HOME=/tmp must stay writable for a non-root uid on the read-only rootfs.
  assert.equal(
    dockerFlags.some((arg) => arg.startsWith('--tmpfs=/tmp:') && arg.includes('mode=1777')),
    true
  )

  for (const user of [null, undefined, '', 'root', '1000', 'node:node', '0:0:0', '-1:0', '1000:']) {
    assert.throws(
      () =>
        createDockerBuildSpec(
          {
            image: 'openflare-git-builder:test',
            resources: { ...resources, user: /** @type {string} */ (user) },
          },
          {
            job: testJob(),
            repoDir: '/tmp/ofgit-job/repo',
            artifactDir: '/tmp/ofgit-job/artifact',
          }
        ),
      /resource constraints are invalid/,
      `user ${String(user)} must be rejected`
    )
  }
  const regressed = specFixture()
  regressed.resources = { ...regressed.resources, user: /** @type {any} */ (null) }
  assert.throws(() => dockerRunArguments(regressed), /explicit numeric uid:gid/)
})

test('build spec rejects memory beyond the 16g ceiling at the container boundary', () => {
  for (const memory of ['17g', '16385m', '16777217k', '999999999999999g']) {
    assert.throws(
      () =>
        createDockerBuildSpec(
          {
            image: 'openflare-git-builder:test',
            resources: { ...resources, memory },
          },
          {
            job: testJob(),
            repoDir: '/tmp/ofgit-job/repo',
            artifactDir: '/tmp/ofgit-job/artifact',
          }
        ),
      /resource constraints are invalid/,
      `memory ${memory} must be rejected`
    )
  }
  // Boundary values at or under the ceiling still construct the spec.
  for (const memory of ['16g', '16384m', '16777216k', '512m']) {
    const spec = createDockerBuildSpec(
      { image: 'openflare-git-builder:test', resources: { ...resources, memory } },
      { job: testJob(), repoDir: '/tmp/ofgit-job/repo', artifactDir: '/tmp/ofgit-job/artifact' }
    )
    assert.ok(dockerRunArguments(spec).includes(`--memory=${memory}`))
  }
})

test('untrusted job values reach docker only as discrete argv entries, never as flags', () => {
  const hostile = testJob({
    installCommand: '--privileged --user=0 $(id) ; `id`',
    buildCommand: "--cap-add=ALL' --network=host",
  })
  const spec = createDockerBuildSpec(
    { image: 'openflare-git-builder:test', resources },
    { job: hostile, repoDir: '/tmp/ofgit-job/repo', artifactDir: '/tmp/ofgit-job/artifact' }
  )
  const args = dockerRunArguments(spec)
  const image = args.indexOf('openflare-git-builder:test')
  // Everything the repository binding controls sits in the single script
  // argument after `-lc`; nothing before the image comes from the job.
  assert.deepEqual(args.slice(image + 1, image + 2), ['-lc'])
  assert.equal(args.length, image + 3)
  assert.equal(args.at(-1), spec.script)
  assert.match(spec.script, /--privileged --user=0/)
  const dockerFlags = args.slice(0, image)
  assert.equal(
    dockerFlags.some(
      (arg) =>
        arg.includes('--privileged') ||
        arg.includes('--cap-add') ||
        arg.includes('network=host') ||
        arg.includes('$(id)')
    ),
    false
  )
  assert.deepEqual(
    dockerFlags.filter((arg) => arg.startsWith('--user')),
    ['--user=1000:1000']
  )
})

test('executor hands both bind-mount sources to the build uid before docker run', async () => {
  /** @type {string[]} */
  const order = []
  const runner = fakeDockerRunner({
    onRun: () => {
      order.push('run')
    },
  })
  const executor = new DockerBuildExecutor({
    processRunner: runner,
    image: 'openflare-git-builder:test',
    resources: { ...resources, user: '1234:5678' },
    redactor: new Redactor(),
    chown: async (path, uid, gid) => {
      order.push(`chown ${path} ${uid}:${gid}`)
    },
    sampleFilesystem: async () => ({
      freeBytes: resources.workspaceLimitBytes * 3,
      freeInodes: resources.workspaceLimitEntries * 3,
      filesystems: 1,
    }),
  })
  await executor.execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })
  assert.deepEqual(order, [
    'chown /tmp/ofgit-job/repo 1234:5678',
    'chown /tmp/ofgit-job/artifact 1234:5678',
    'run',
  ])
  const runCall = runner.calls.find((call) => call.args[0] === 'run')
  assert.ok(runCall?.args.includes('--user=1234:5678'))
})

test('a workspace that cannot be handed to the build uid fails before any container starts', async () => {
  const runner = fakeDockerRunner()
  const executor = new DockerBuildExecutor({
    processRunner: runner,
    image: 'openflare-git-builder:test',
    resources,
    redactor: new Redactor(),
    chown: async () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_INFRASTRUCTURE_FAILED' &&
      /GIT_BUILDER_USER/.test(error.message)
  )
  assert.equal(runner.calls.length, 0)
})

test('executor refuses to start a container for a workspace already over its byte budget', async () => {
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, new Redactor(), {
    measureWorkspace: async () => ({
      bytes: resources.workspaceLimitBytes + 1,
      entries: 10,
      exceeded: 'bytes',
    }),
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) => error instanceof Error && /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED'
  )
  assert.equal(runner.calls.length, 0, 'no container or network is created')
})

test('executor refuses to start a container whose workspace has too many entries', async () => {
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, new Redactor(), {
    measureWorkspace: async () => ({ bytes: 1024, entries: 20_000, exceeded: 'entries' }),
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED' &&
      /entry budget/.test(error.message)
  )
  assert.equal(runner.calls.length, 0)
})

test('executor rejects hidden workspace growth that only filesystem counters can see', async () => {
  let samples = 0
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, new Redactor(), {
    workspaceMonitorIntervalMs: 60_000,
    measureWorkspace: async () => ({ bytes: 0, entries: 0, exceeded: null }),
    sampleFilesystem: async () => {
      samples += 1
      return samples <= 2
        ? {
            freeBytes: resources.workspaceLimitBytes * 3,
            freeInodes: resources.workspaceLimitEntries * 3,
            filesystems: 1,
          }
        : {
            freeBytes: resources.workspaceLimitBytes * 2 - 1,
            freeInodes: resources.workspaceLimitEntries * 3,
            filesystems: 1,
          }
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED' &&
      /filesystem-accounted byte budget/.test(error.message)
  )
  assert.deepEqual(
    runner.calls.map((call) => call.args[0]),
    ['rm', 'network', 'network', 'run', 'rm', 'network'],
    'cleanup still runs after the final accounting rejects the build'
  )
})

test('executor rejects a real unlinked file still charged through an open descriptor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-hidden-open-'))
  const repoDir = join(root, 'repo')
  const artifactDir = join(root, 'artifact')
  await mkdir(repoDir)
  await mkdir(artifactDir)
  const hiddenPath = join(repoDir, 'hidden-write')
  const workspaceLimitBytes = 2 * 1024 * 1024
  /** @type {{ handle: Awaited<ReturnType<typeof open>> | null }} */
  const hidden = { handle: null }
  const runner = fakeDockerRunner({
    onRun: async () => {
      hidden.handle = await open(hiddenPath, 'w')
      await hidden.handle.writeFile(randomBytes(8 * 1024 * 1024))
      await hidden.handle.sync()
      await unlink(hiddenPath)
      // Keep the descriptor open while the simulated build is still running.
      // The directory walk can no longer see the file, but its blocks are
      // still allocated on the shared filesystem.
      const deadline = Date.now() + 500
      while (!runner.calls.some((call) => call.args[0] === 'kill') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    },
  })
  const executor = new DockerBuildExecutor({
    processRunner: runner,
    image: 'openflare-git-builder:test',
    resources: { ...resources, workspaceLimitBytes },
    redactor: new Redactor(),
    hostEnv: { PATH: '/usr/bin' },
    chown: async () => {},
    // Isolate the filesystem-accounted dimension: while the fixture file is
    // still linked, a real concurrent directory walk may legitimately report
    // the visible byte budget first.
    measureWorkspace: async () => ({ bytes: 0, entries: 0, exceeded: null }),
    // Exercise real statfs byte accounting while disabling the inode dimension:
    // inode counters are filesystem-wide, so unrelated temporary-file churn on
    // the host running the test is not stable enough for this byte regression.
    sampleFilesystem: async (roots) => ({
      ...(await sampleFileSystemSpace(roots)),
      freeInodes: null,
    }),
    workspaceMonitorIntervalMs: 1,
  })
  try {
    await assert.rejects(
      executor.execute({
        job: testJob(),
        repoDir,
        artifactDir,
      }),
      (error) =>
        error instanceof Error &&
        /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED' &&
        /filesystem-accounted byte budget/.test(error.message)
    )
    assert.notEqual(hidden.handle, null, 'the fixture really holds the unlinked file open')
    assert.equal(
      runner.calls.some((call) => call.args[0] === 'kill'),
      true,
      'the live watcher stops the writer while the hidden file is still open'
    )
  } finally {
    await hidden.handle?.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

test('executor charges pre-build workspace and later filesystem growth against one budget', async () => {
  let samples = 0
  const initialBytes = Math.floor((resources.workspaceLimitBytes * 3) / 4)
  const high = {
    freeBytes: resources.workspaceLimitBytes * 3,
    freeInodes: resources.workspaceLimitEntries * 3,
    filesystems: 1,
  }
  const afterHiddenWrite = {
    freeBytes: high.freeBytes - (Math.floor(resources.workspaceLimitBytes / 2) + 1),
    freeInodes: high.freeInodes,
    filesystems: 1,
  }
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, new Redactor(), {
    workspaceMonitorIntervalMs: 60_000,
    measureWorkspace: async () => ({ bytes: initialBytes, entries: 10, exceeded: null }),
    sampleFilesystem: async () => {
      samples += 1
      return samples <= 2 ? high : afterHiddenWrite
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED' &&
      /filesystem-accounted byte budget/.test(error.message)
  )
})

test('executor kills a running build when filesystem counters cross the budget', async () => {
  let samples = 0
  const runner = fakeDockerRunner({
    onRun: () => new Promise((resolve) => setTimeout(resolve, 40)),
    runResult: { code: 137, signal: 'SIGKILL' },
  })
  const executor = executorWith(runner, new Redactor(), {
    workspaceMonitorIntervalMs: 1,
    measureWorkspace: async () => ({ bytes: 0, entries: 0, exceeded: null }),
    sampleFilesystem: async () => {
      samples += 1
      return samples <= 2
        ? {
            freeBytes: resources.workspaceLimitBytes * 3,
            freeInodes: resources.workspaceLimitEntries * 3,
            filesystems: 1,
          }
        : {
            freeBytes: resources.workspaceLimitBytes * 2 - 1,
            freeInodes: resources.workspaceLimitEntries * 3,
            filesystems: 1,
          }
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) => error instanceof Error && /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED'
  )
  const kill = runner.calls.find((call) => call.args[0] === 'kill')
  assert.ok(kill, 'the untrusted container is killed on a filesystem-counter breach')
  assert.equal(kill.args[1], `ofgb-${testDeploymentId}`)
})

test('executor force-removes a running build when docker kill does not stop it', async () => {
  let measured = 0
  const runner = fakeDockerRunner({
    onRun: () => new Promise((resolve) => setTimeout(resolve, 40)),
    runResult: { code: 137, signal: 'SIGKILL' },
    killResult: { code: 1, stderr: 'container could not be killed\n' },
  })
  const executor = executorWith(runner, new Redactor(), {
    workspaceMonitorIntervalMs: 1,
    measureWorkspace: async () => {
      measured += 1
      return measured <= 2
        ? { bytes: 0, entries: 0, exceeded: /** @type {null} */ (null) }
        : { bytes: resources.workspaceLimitBytes + 1, entries: 10, exceeded: 'bytes' }
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) => error instanceof Error && /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED'
  )
  const killIndex = runner.calls.findIndex((call) => call.args[0] === 'kill')
  assert.notEqual(killIndex, -1, 'the first stop attempt uses docker kill')
  assert.equal(
    runner.calls.some(
      (call, index) => index > killIndex && call.args[0] === 'rm' && call.args.includes('--force')
    ),
    true,
    'a failed kill falls back to force removal while the build is still running'
  )
})

test('executor reports infrastructure failure when budget enforcement cannot stop the writer', async () => {
  let measured = 0
  const runner = fakeDockerRunner({
    onRun: () => new Promise((resolve) => setTimeout(resolve, 40)),
    runResult: { code: 137, signal: 'SIGKILL' },
    killResult: { code: 1, stderr: 'container could not be killed\n' },
    rmResult: (calls) =>
      calls.some((call) => call.args[0] === 'run')
        ? { code: 1, stderr: 'docker daemon unavailable\n' }
        : { code: 1, stderr: 'Error: No such container: ofgb-test' },
  })
  const executor = executorWith(runner, new Redactor(), {
    workspaceMonitorIntervalMs: 1,
    measureWorkspace: async () => {
      measured += 1
      return measured <= 2
        ? { bytes: 0, entries: 0, exceeded: /** @type {null} */ (null) }
        : { bytes: resources.workspaceLimitBytes + 1, entries: 10, exceeded: 'bytes' }
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_INFRASTRUCTURE_FAILED' &&
      /could not be stopped after workspace enforcement/.test(error.message)
  )
  const killIndex = runner.calls.findIndex((call) => call.args[0] === 'kill')
  assert.notEqual(killIndex, -1)
  assert.equal(
    runner.calls.filter(
      (call, index) => index > killIndex && call.args[0] === 'rm' && call.args.includes('--force')
    ).length >= 2,
    true,
    'enforcement retries the idempotent force removal before reporting failure'
  )
})

test('killBuildContainer retries force removal before reporting a stop failure', async () => {
  let removals = 0
  const runner = fakeDockerRunner({
    killResult: { code: 1, stderr: 'container could not be killed\n' },
    rmResult: () => {
      removals += 1
      return { code: 1, stderr: 'docker daemon unavailable\n' }
    },
  })
  const executor = executorWith(runner)
  await assert.rejects(
    executor.killBuildContainer(`ofgb-${testDeploymentId}`),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_INFRASTRUCTURE_FAILED' &&
      /could not be stopped after workspace enforcement/.test(error.message)
  )
  assert.equal(removals, 2)
})

test('executor fails closed when filesystem usage cannot be measured', async () => {
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, new Redactor(), {
    sampleFilesystem: async () => {
      throw Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' })
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_INFRASTRUCTURE_FAILED' &&
      /filesystem usage could not be measured/.test(error.message)
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'run'),
    false,
    'the untrusted container never starts without a filesystem measurement'
  )
  assert.equal(runner.calls.length, 0, 'no docker resource is created without a measurement')
})

test('executor kills a running build once the workspace crosses the byte budget', async () => {
  let measured = 0
  const runner = fakeDockerRunner({
    onRun: () => new Promise((resolve) => setTimeout(resolve, 40)),
    runResult: { code: 137, signal: 'SIGKILL' },
  })
  const executor = executorWith(runner, new Redactor(), {
    workspaceMonitorIntervalMs: 1,
    measureWorkspace: async () => {
      measured += 1
      return measured <= 2
        ? { bytes: 0, entries: 0, exceeded: /** @type {null} */ (null) }
        : { bytes: resources.workspaceLimitBytes + 1, entries: 10, exceeded: 'bytes' }
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) => error instanceof Error && /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED'
  )
  const kill = runner.calls.find((call) => call.args[0] === 'kill')
  assert.ok(kill, 'the untrusted container is killed on breach')
  assert.equal(kill.args[1], `ofgb-${testDeploymentId}`)
  assert.deepEqual(
    runner.calls.map((call) => call.args[0]),
    ['rm', 'network', 'network', 'run', 'kill', 'rm', 'network'],
    'cleanup still runs after the breach'
  )
})

test('executor rejects a finished build that exceeded its budget between samples', async () => {
  let measured = 0
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, new Redactor(), {
    workspaceMonitorIntervalMs: 60_000,
    measureWorkspace: async () => {
      measured += 1
      return measured <= 2
        ? { bytes: 0, entries: 0, exceeded: /** @type {null} */ (null) }
        : { bytes: 1024, entries: 20_000, exceeded: 'entries' }
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED' &&
      /entry budget/.test(error.message)
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'kill'),
    false,
    'a container that already exited is not killed again'
  )
})

test('executor fails closed when workspace usage cannot be measured', async () => {
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, new Redactor(), {
    measureWorkspace: async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    },
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_INFRASTRUCTURE_FAILED' &&
      /could not be measured/.test(error.message)
  )
  assert.equal(runner.calls.length, 0)
})

test('boundary assertion rejects credential env and forbidden trusted-host mounts', () => {
  const spec = specFixture()
  spec.env.GITHUB_TOKEN = testInstallationToken
  assert.throws(() => assertBuildContainerSpecIsolated(spec), /credential-shaped key|BOUNDARY/)

  const mounted = specFixture()
  mounted.env = { CI: 'true', HOME: '/tmp', OPENFLARE_ROOT_DIRECTORY: 'apps/worker' }
  mounted.mounts = [
    { source: '/var/lib/openflare/repo', target: '/work/repo', readOnly: false },
    { source: '/tmp/ofgit-job/artifact', target: '/out', readOnly: false },
  ]
  assert.throws(() => assertBuildContainerSpecIsolated(mounted), /trusted-host boundary/)
})

test('bridge egress is explicit opt-in while the default network remains internal', () => {
  const spec = specFixture()
  spec.resources = { ...spec.resources, networkEgress: 'bridge' }
  assert.equal(dockerNetworkCreateArguments(spec).includes('--internal'), false)
})

/** @param {{ runResult?: object, networkResult?: object, networkRmResult?: object, onRun?: () => void | Promise<void>, killResult?: object, rmResult?: object | ((calls: readonly { command: string, args: readonly string[], options: Record<string, unknown> }[]) => object) }} [behavior] */
function fakeDockerRunner(behavior = {}) {
  /** @type {{ command: string, args: readonly string[], options: Record<string, unknown> }[]} */
  const calls = []
  const success = {
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    aborted: false,
    outputTruncated: false,
  }
  return {
    calls,
    /** @param {string} command @param {readonly string[]} args @param {Record<string, unknown>} [options] */
    async run(command, args, options = {}) {
      calls.push({ command, args, options })
      if (args[0] === 'network' && args[1] === 'create') {
        return { ...success, ...(behavior.networkResult ?? {}) }
      }
      if (args[0] === 'network' && args[1] === 'rm') {
        return { ...success, ...(behavior.networkRmResult ?? {}) }
      }
      if (args[0] === 'run') {
        await behavior.onRun?.()
        return { ...success, ...(behavior.runResult ?? {}) }
      }
      if (args[0] === 'kill') {
        return { ...success, ...(behavior.killResult ?? {}) }
      }
      if (args[0] === 'rm') {
        if (behavior.rmResult !== undefined) {
          const override =
            typeof behavior.rmResult === 'function' ? behavior.rmResult(calls) : behavior.rmResult
          return { ...success, ...override }
        }
        return { ...success, code: 1, stderr: 'Error: No such container: ofgb-test' }
      }
      return success
    },
  }
}

/** @param {ReturnType<typeof fakeDockerRunner>} processRunner @param {Redactor} [redactor] @param {Record<string, unknown>} [extra] */
function executorWith(processRunner, redactor = new Redactor(), extra = {}) {
  return new DockerBuildExecutor({
    processRunner,
    image: 'openflare-git-builder:test',
    resources,
    redactor,
    hostEnv: { PATH: '/usr/bin', PLANE_ADMIN_TOKEN: 'must-not-inherit' },
    chown: async () => {},
    sampleFilesystem: async () => ({
      freeBytes: resources.workspaceLimitBytes * 3,
      freeInodes: resources.workspaceLimitEntries * 3,
      filesystems: 1,
    }),
    ...extra,
  })
}

test('executor creates and removes a per-job network and never passes secrets to the container argv/env', async () => {
  const runner = fakeDockerRunner()
  const executor = executorWith(runner)
  const result = await executor.execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })
  assert.deepEqual(result, { stdoutTail: '', stderrTail: '', outputTruncated: false })
  assert.deepEqual(
    runner.calls.map((call) => call.args[0]),
    ['rm', 'network', 'network', 'run', 'rm', 'network']
  )
  const runCall = runner.calls.find((call) => call.args[0] === 'run')
  assert.ok(runCall)
  assert.equal(runCall.args.join(' ').includes(testInstallationToken), false)
  assert.equal(runCall.args.join(' ').includes(testToken), false)
  const hostEnv = /** @type {Record<string, string>} */ (runCall.options.env)
  assert.equal(hostEnv.PLANE_ADMIN_TOKEN, undefined)
  assert.equal(hostEnv.PATH, '/usr/bin')
})

test('failed stale-container reconciliation still attempts container and network cleanup', async () => {
  const runner = fakeDockerRunner({
    rmResult: () => ({ code: 1, stderr: 'docker daemon unavailable\n' }),
  })
  await assert.rejects(
    executorWith(runner).execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_INFRASTRUCTURE_FAILED' &&
      /stale build container could not be removed/.test(error.message)
  )
  assert.deepEqual(
    runner.calls.map((call) => call.args[0]),
    ['rm', 'network', 'rm', 'network'],
    'reconciliation is best-effort across both resources, then unconditional cleanup repeats it'
  )
})

test('an absent network during cleanup is not reported as a cleanup failure', async () => {
  const runner = fakeDockerRunner({
    networkResult: { code: 1, stderr: 'docker daemon unavailable\n' },
    networkRmResult: {
      code: 1,
      stderr: 'Error response from daemon: network ofgb-test not found\n',
    },
  })
  await assert.rejects(
    executorWith(runner).execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, 'BUILD_INFRASTRUCTURE_FAILED')
      assert.equal(/** @type {any} */ (error).metadata?.cleanupFailed, undefined)
      return true
    }
  )
})

test('build timeout is typed and cleanup still runs', async () => {
  const runner = fakeDockerRunner({ runResult: { timedOut: true, code: null, signal: 'SIGTERM' } })
  const executor = executorWith(runner)
  try {
    await executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    })
    assert.fail('expected build timeout')
  } catch (error) {
    assert.equal(/** @type {{ code?: string }} */ (error).code, 'BUILD_TIMEOUT')
  }
  assert.deepEqual(
    runner.calls.map((call) => call.args[0]),
    ['rm', 'network', 'network', 'run', 'rm', 'network']
  )
})

test('nonzero build output is redacted in the typed failure and cleanup still runs', async () => {
  const redactor = new Redactor([testInstallationToken])
  const runner = fakeDockerRunner({
    runResult: { code: 17, stderr: `compiler leaked ${testInstallationToken}` },
  })
  const executor = executorWith(runner, redactor)
  try {
    await executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    })
    assert.fail('expected build failure')
  } catch (error) {
    const object = /** @type {{ code?: string, message?: string }} */ (error)
    assert.equal(object.code, 'BUILD_FAILED')
    assert.equal(String(object.message).includes(testInstallationToken), false)
    assert.match(String(object.message), /\[redacted-github-token\]|\[redacted\]/)
  }
  assert.deepEqual(
    runner.calls.map((call) => call.args[0]),
    ['rm', 'network', 'network', 'run', 'rm', 'network']
  )
})

test('executor refuses to start a container when a plane command embeds a trusted secret', async () => {
  const redactor = new Redactor([testToken])
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, redactor)
  const poisonedJob = { ...testJob(), buildCommand: `echo ${testToken}` }
  try {
    await executor.execute({
      job: poisonedJob,
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    })
    assert.fail('expected secret boundary failure')
  } catch (error) {
    assert.equal(/** @type {{ code?: string }} */ (error).code, 'BUILD_CONTAINER_BOUNDARY_INVALID')
    assert.equal(
      String(/** @type {{ message?: string }} */ (error).message).includes(testToken),
      false
    )
  }
  assert.equal(runner.calls.length, 0, 'docker is not invoked before the boundary failure')
})

test('runner shutdown aborts the build process but still removes container and network', async () => {
  const controller = new AbortController()
  const runner = fakeDockerRunner({
    onRun: () => controller.abort(),
    runResult: { aborted: true, code: null, signal: 'SIGTERM' },
  })
  const executor = executorWith(runner)
  try {
    await executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
      signal: controller.signal,
    })
    assert.fail('expected canceled build')
  } catch (error) {
    assert.equal(/** @type {{ code?: string }} */ (error).code, 'BUILD_CANCELED')
  }
  assert.deepEqual(
    runner.calls.map((call) => call.args[0]),
    ['rm', 'network', 'network', 'run', 'rm', 'network']
  )
  const cleanupNetwork = runner.calls.at(-1)
  assert.equal(cleanupNetwork?.options.signal, undefined, 'cleanup is not canceled by shutdown')
})

test('successful build returns genuine bounded tails keeping the end of each stream', async () => {
  const longStdout = `build-start-${'x'.repeat(2000)}\nfinal-stdout-line`
  const runner = fakeDockerRunner({
    runResult: { code: 0, stdout: longStdout, stderr: 'warning: minor\nend-of-stderr' },
  })
  const executor = executorWith(runner)
  const result = await executor.execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })
  assert.equal(result.stdoutTail.endsWith('final-stdout-line'), true)
  assert.equal(
    result.stdoutTail.startsWith('…'),
    true,
    'oversized output is tail-cut with a marker'
  )
  assert.equal(result.stdoutTail.includes('build-start-'), false, 'the head is cut away')
  assert.equal(result.stderrTail, 'warning: minor\nend-of-stderr')
  assert.equal(result.outputTruncated, false)
})

test('tails are redacted and ANSI/control sequences never reach the stored output', async () => {
  const redactor = new Redactor([testInstallationToken])
  const runner = fakeDockerRunner({
    runResult: {
      code: 0,
      stdout: `[32mok[0m leaked ${testInstallationToken}\tdone`,
      stderr: '',
    },
  })
  const executor = executorWith(runner, redactor)
  const result = await executor.execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })
  assert.equal(result.stdoutTail.includes(testInstallationToken), false)
  assert.equal(result.stdoutTail.includes(''), false, 'no raw escape bytes survive')
  assert.equal(result.stdoutTail.includes('\t'), false, 'control characters are neutralized')
  assert.match(result.stdoutTail, /ok leaked \[redacted/)
})

test('build failure metadata carries the bounded redacted tail in honest tail-only shape', async () => {
  const redactor = new Redactor([testInstallationToken])
  const runner = fakeDockerRunner({
    runResult: {
      code: 17,
      stdout: 'compile step output',
      stderr: `error: token ${testInstallationToken} rejected\nfinal-error`,
    },
  })
  const executor = executorWith(runner, redactor)
  try {
    await executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    })
    assert.fail('expected build failure')
  } catch (error) {
    const object = /** @type {{ code?: string, metadata?: Record<string, unknown> }} */ (error)
    assert.equal(object.code, 'BUILD_FAILED')
    const tail = /** @type {Record<string, unknown>} */ (object.metadata?.buildLogTail)
    assert.ok(tail, 'build failure metadata carries the log tail')
    assert.equal(tail.complete, false)
    assert.equal(tail.stdout, 'compile step output')
    assert.equal(String(tail.stderr).includes(testInstallationToken), false)
    assert.equal(String(tail.stderr).endsWith('final-error'), true)
    assert.equal(
      Buffer.byteLength(JSON.stringify(tail), 'utf8') <= 3072,
      true,
      'failure tail metadata respects the serialized hard cap'
    )
  }
})

test('build timeout metadata carries the partial bounded tail', async () => {
  const runner = fakeDockerRunner({
    runResult: {
      timedOut: true,
      code: null,
      signal: 'SIGTERM',
      stdout: 'partial work',
      stderr: '',
    },
  })
  const executor = executorWith(runner)
  try {
    await executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    })
    assert.fail('expected build timeout')
  } catch (error) {
    const object = /** @type {{ code?: string, metadata?: Record<string, unknown> }} */ (error)
    assert.equal(object.code, 'BUILD_TIMEOUT')
    const tail = /** @type {Record<string, unknown>} */ (object.metadata?.buildLogTail)
    assert.equal(tail?.stdout, 'partial work')
    assert.equal(tail?.complete, false)
  }
})

test('build secrets travel only via stdin and ordinary diagnostics survive masking', async () => {
  const value = "x.$(id)[]'\nsecret"
  const encoded = Buffer.from(value).toString('base64')
  const runner = fakeDockerRunner({
    runResult: { stdout: 'compiled ' + value + ' ' + encoded, stderr: 'safe diagnostic' },
  })
  const request = {
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
    buildEnvironment: [{ name: 'PUBLISH_KEY', secret: true, value }],
  }
  const outcome = await executorWith(runner).execute(request)
  assert.equal(outcome.stdoutTail, 'compiled [redacted] [redacted]')
  assert.equal(outcome.stderrTail, 'safe diagnostic')
  const run = runner.calls.find((c) => c.args[0] === 'run')
  assert.ok(run)
  assert.ok(run.args.includes('--log-driver=none'))
  assert.ok(run.args.includes('--interactive'))
  assert.match(String(run.options.stdin), /export PUBLISH_KEY=/)
  assert.equal(run.args.join(' ').includes('PUBLISH_KEY'), false)
  assert.equal(JSON.stringify(run.options.env).includes('PUBLISH_KEY'), false)
  assert.ok(runner.calls.filter((c) => c !== run).every((c) => c.options.stdin === undefined))
  const truncated = fakeDockerRunner({
    runResult: { stdout: 'partial x.$(id)', outputTruncated: true },
  })
  assert.deepEqual(await executorWith(truncated).execute(request), {
    stdoutTail: '',
    stderrTail: '',
    outputTruncated: true,
  })
  await assert.rejects(
    executorWith(runner).execute({
      ...request,
      buildEnvironment: [{ name: 'DOCKER_HOST', secret: false, value: 'invalid' }],
    }),
    /Invalid build environment/
  )
})

test('archives both ends of a failed build with short, multiline and trusted credentials masked', async () => {
  const env = [
    { name: 'BUILD_KEY', secret: true, value: "a'b\nxyz" },
    { name: 'SHORT', secret: true, value: 'q!' },
  ]
  const redactor = new Redactor([testInstallationToken])
  const long = 'start ' + 'middle '.repeat(1000) + ' end'
  const stdout = long + ' ' + env[0].value + ' ' + Buffer.from(env[0].value).toString('base64')
  const stderr = 'failed q! ' + testInstallationToken
  const runner = fakeDockerRunner({ runResult: { code: 2, stdout, stderr } })
  /** @type {object[]} */
  const captures = []
  /** @type {import('openflare-runner-core').RecordOutput} */
  const recordOutput = async (stage, result) => {
    captures.push({ stage, ...stageCapture(result, env, redactor) })
  }
  await assert.rejects(
    executorWith(runner, redactor).execute({
      job: testJob(),
      repoDir: '/tmp/repo',
      artifactDir: '/tmp/out',
      buildEnvironment: env,
      recordOutput,
    }),
    /exited with code 2/
  )
  assert.deepEqual(captures, [
    {
      stage: 'build',
      stdout: long + ' [redacted] [redacted]',
      stderr: 'failed [redacted] [redacted]',
      truncated: false,
    },
  ])
  assert.deepEqual(
    stageCapture(
      { stdout: 'partial ' + env[0].value.slice(0, 3), stderr: '', outputTruncated: true },
      env,
      redactor
    ),
    { stdout: '', stderr: '', truncated: true }
  )
})

test('bounds archived bytes after masking and preserves complete UTF-8 characters', () => {
  const value = '界'
  const env = [{ name: 'HIDDEN', secret: true, value: '@' }]
  const archived = stageCapture(
    { stdout: '@'.repeat(40), stderr: value.repeat(1400000), outputTruncated: false },
    env,
    new Redactor(),
    GIT_STAGE_LOG_BYTES
  )
  assert.equal(archived.stdout, '[redacted]'.repeat(40))
  assert.equal(archived.stderr.includes('�'), false)
  assert.equal(archived.truncated, true)
  assert.equal(archived.stderr.includes('[truncated'), true)
  const stored = Buffer.byteLength(archived.stdout) + Buffer.byteLength(archived.stderr)
  assert.ok(stored <= GIT_STAGE_LOG_BYTES && stored > GIT_STAGE_LOG_BYTES - 64)
})

// Sentinel length 28 (≡ 1 mod 3) so base64(value) is not a prefix of base64(value + '\n').
const SENTINEL = `sk_SENTINEL_${randomBytes(8).toString('hex')}`
const PEM_SENTINEL = [
  '-----BEGIN PRIVATE KEY-----',
  ...Array.from({ length: 3 }, () => randomBytes(48).toString('base64')),
  `${SENTINEL}PEMtail`,
  '-----END PRIVATE KEY-----',
].join('\n')

/** True when `text` reveals `secret` whole, by a line, or inside any base64 run. */
function leaksSecret(/** @type {string} */ text, /** @type {string} */ secret) {
  if (text.includes(secret)) return true
  for (const line of secret.split('\n')) {
    if (line.length >= 8 && text.includes(line)) return true
  }
  const runs = text.replace(/\n/g, '').match(/[A-Za-z0-9+/]{8,}={0,2}/g) ?? []
  for (const run of runs) {
    for (let skip = 0; skip < 4; skip++) {
      const decoded = Buffer.from(run.slice(skip), 'base64').toString('latin1')
      if (decoded.includes(secret)) return true
      if (secret.split('\n').some((line) => line.length >= 8 && decoded.includes(line))) {
        return true
      }
    }
  }
  return false
}

/** Run a build printing `stdout` and assert neither the tail nor the archived capture leaks. */
async function assertBuildOutputMasked(/** @type {string} */ stdout) {
  const env = [
    { name: 'API_KEY', secret: true, value: SENTINEL },
    { name: 'SIGNING_KEY', secret: true, value: PEM_SENTINEL },
  ]
  assert.ok(leaksSecret(stdout, SENTINEL) || leaksSecret(stdout, PEM_SENTINEL))
  /** @type {string[]} */
  const archived = []
  const redactor = new Redactor()
  const outcome = await executorWith(fakeDockerRunner({ runResult: { stdout } }), redactor).execute(
    {
      job: testJob(),
      repoDir: '/tmp/repo',
      artifactDir: '/tmp/out',
      buildEnvironment: env,
      recordOutput: async (_stage, result) => {
        const capture = stageCapture(result, env, redactor)
        archived.push(capture.stdout, capture.stderr)
      },
    }
  )
  for (const text of [outcome.stdoutTail, outcome.stderrTail, ...archived]) {
    assert.equal(leaksSecret(text, SENTINEL), false, text)
    assert.equal(leaksSecret(text, PEM_SENTINEL), false, text)
  }
}

test('masks the lines of a multiline secret printed split by util.inspect', async () => {
  const printed = inspect({ key: PEM_SENTINEL }, { breakLength: 80 })
  assert.match(printed, /\\n' \+\n/)
  await assertBuildOutputMasked(`config: ${printed}`)
  await assertBuildOutputMasked(JSON.stringify(PEM_SENTINEL.split('\n')))
})

test('masks base64 of a secret with the trailing newline `echo | base64` adds', async () => {
  await assertBuildOutputMasked(`encoded=${Buffer.from(SENTINEL + '\n').toString('base64')}`)
})

test('masks 76-column wrapped base64 of a multiline secret', async () => {
  const encoded = Buffer.from(PEM_SENTINEL + '\n').toString('base64')
  const wrapped = (encoded.match(/.{1,76}/g) ?? []).join('\n')
  await assertBuildOutputMasked(`-- payload --\n${wrapped}\n-- end --`)
})

test('masks a secret base64-encoded inside a larger blob at any byte offset', async () => {
  for (const user of ['', 'u', 'us', 'usr', 'user:']) {
    const blob = Buffer.from(`${user}${SENTINEL}:trailing-bytes`).toString('base64')
    await assertBuildOutputMasked(`Authorization: Basic ${blob}`)
  }
})
