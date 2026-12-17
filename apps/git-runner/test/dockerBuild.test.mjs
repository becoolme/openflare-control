import { stageCapture, GIT_STAGE_LOG_BYTES, Redactor } from 'openflare-runner-core'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { link, lstat, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ARTIFACT_SCAN_EXIT_INVALID,
  ARTIFACT_SCAN_EXIT_MISSING,
  artifactScanScript,
  assertBuildContainerSpecIsolated,
  buildContainerMemoryBytes,
  buildScriptForJob,
  createDockerBuildSpec,
  DockerBuildExecutor,
  dockerArtifactScanArguments,
  dockerCopyArtifactArguments,
  dockerCopyInputArguments,
  dockerBuildExecArguments,
  dockerRunArguments,
  dockerNetworkCreateArguments,
  dockerNetworkHolderRunArguments,
  dockerNetworkInspectArguments,
  dockerNetworkRulesExecArguments,
  dockerNetworkVerifyExecArguments,
  dockerScannerRunArguments,
  dockerVolumeCreateArguments,
  parseArtifactScanUsage,
  tmpfsInodeLimit,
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
    { image: 'openflare-git-builder:test', resources, runnerId: 'runner-test' },
    {
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
      ...overrides,
    }
  )
}

test('build script runs binding commands only inside the container and ends at the artifact boundary', () => {
  const spec = specFixture()
  const script = spec.script
  assert.match(script, /^set -eu\n/)
  assert.match(script, /^ulimit -H -f 65536 /m)
  assert.match(script, /^ulimit -S -f 65536 /m)
  assert.equal(script.includes(`cd '${spec.containerRepoPath}/apps/worker'`), true)
  assert.match(script, /pnpm install --frozen-lockfile/)
  assert.match(script, /pnpm build/)
  assert.equal(script.includes(`mkdir -p '${spec.containerArtifactPath}'`), true)
  assert.equal(
    script.includes(
      `of build --format openflare-artifact --output '${spec.containerArtifactPath}' .`
    ),
    true
  )
  assert.equal(script.includes(testToken), false)
  assert.equal(script.includes(testInstallationToken), false)
})

test('build script applies the per-file hard limit derived from the workspace budget', () => {
  const spec = specFixture()
  const scriptOptions = {
    repoPath: spec.containerRepoPath,
    artifactPath: spec.containerArtifactPath,
  }
  const script = buildScriptForJob(testJob(), {
    ...scriptOptions,
    fileSizeLimitBytes: 512 * 1024 * 1024,
  })
  assert.match(script, /^ulimit -H -f 524288 /m)
  assert.match(script, /^ulimit -S -f 524288 /m)
  assert.ok(
    script.indexOf('ulimit -S -f') < script.indexOf('ulimit -H -f'),
    'the soft limit is lowered before the hard limit so POSIX shells accept the pair'
  )
  const tiny = buildScriptForJob(testJob(), { ...scriptOptions, fileSizeLimitBytes: 1 })
  assert.match(tiny, /^ulimit -H -f 1 /m, 'the block limit never becomes zero')
})

test('host transfer paths may contain commas because docker cp receives discrete argv', () => {
  const spec = specFixture({
    repoDir: '/tmp/ofgit-job,with-comma/repo',
    artifactDir: '/tmp/ofgit-job,with-comma/artifact',
  })
  assert.deepEqual(dockerCopyInputArguments(spec), [
    'cp',
    '/tmp/ofgit-job,with-comma/repo/.',
    `${spec.containerName}:${spec.containerRepoPath}`,
  ])
  assert.deepEqual(dockerCopyArtifactArguments(spec).at(-1), '/tmp/ofgit-job,with-comma/artifact')
})

test('docker construction uses a per-job sized tmpfs volume instead of writable host bind mounts', () => {
  const spec = specFixture()
  const args = dockerRunArguments(spec)
  const joined = args.join(' ')
  for (const expected of [
    'run',
    '--detach',
    '--rm',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=128',
    `--memory=${512 * 1024 ** 2 + resources.workspaceLimitBytes + 192 * 1024 ** 2}b`,
    '--cpus=1',
    '--log-driver=none',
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
  assert.equal(joined.includes('/tmp/ofgit-job/repo'), false)
  assert.equal(joined.includes('/tmp/ofgit-job/artifact'), false)
  assert.equal(joined.includes(testToken), false)
  assert.equal(joined.includes(testInstallationToken), false)

  const mounts = args.filter((arg) => arg.startsWith('--mount='))
  assert.deepEqual(mounts, [
    `--mount=type=volume,source=${spec.volumeName},target=${spec.containerWorkspaceRoot}`,
  ])
  assert.equal(args.includes('--workdir=/'), true)

  const volumeArgs = dockerVolumeCreateArguments(spec)
  assert.equal(volumeArgs.at(-1), spec.volumeName)
  assert.equal(
    volumeArgs.includes(
      `o=size=${resources.workspaceLimitBytes},nr_inodes=${tmpfsInodeLimit(spec)},mode=1777`
    ),
    true
  )
  assert.equal(tmpfsInodeLimit(spec), resources.workspaceLimitEntries + 16)

  const scannerArgs = dockerScannerRunArguments(spec)
  assert.equal(
    scannerArgs.includes(
      `--mount=type=volume,source=${spec.volumeName},target=${spec.containerWorkspaceRoot},readonly`
    ),
    true
  )
  assert.equal(scannerArgs.includes('--network=none'), true)
  assert.equal(scannerArgs.includes('--workdir=/'), true)
})

test('every created docker resource carries the owning runner label', () => {
  const spec = specFixture()
  /** @param {readonly string[]} args */
  const labelValues = (args) =>
    args.flatMap((arg, index) => (arg === '--label' ? [args[index + 1]] : []))
  for (const args of [
    dockerRunArguments(spec),
    dockerScannerRunArguments(spec),
    dockerVolumeCreateArguments(spec),
    dockerNetworkCreateArguments(spec),
  ]) {
    assert.deepEqual(labelValues(args), [
      'openflare.component=git-build',
      'openflare.runner=runner-test',
      `openflare.deployment=${spec.deploymentId}`,
    ])
  }
})

test('build spec rejects a malformed runner identity before docker argv can be built', () => {
  for (const runnerId of [undefined, null, '', 'not a runner']) {
    assert.throws(
      () =>
        createDockerBuildSpec(
          {
            image: 'openflare-git-builder:test',
            resources,
            runnerId: /** @type {any} */ (runnerId),
          },
          {
            job: testJob(),
            repoDir: '/tmp/ofgit-job/repo',
            artifactDir: '/tmp/ofgit-job/artifact',
          }
        ),
      /runner id is invalid/,
      `runner id ${String(runnerId)} must be rejected`
    )
  }
})

test('unlinked writes are outside the trust boundary because the only writable workspace is kernel-sized', () => {
  const spec = specFixture()
  assert.deepEqual(spec.mounts, [])
  assert.equal(spec.containerWorkspaceRoot, `/ofwork-${testDeploymentId}`)
  assert.equal(spec.containerRepoPath, `${spec.containerWorkspaceRoot}/repo`)
  assert.equal(spec.containerOutputPath, `${spec.containerWorkspaceRoot}/out`)
  assert.equal(spec.containerArtifactPath, `${spec.containerOutputPath}/artifact`)
  const createJoined = dockerRunArguments(spec).join(' ')
  assert.equal(createJoined.includes('type=bind'), false)
  assert.equal(createJoined.includes(spec.repoDir), false)
  assert.equal(createJoined.includes(spec.artifactDir), false)
  const volumeOptions = dockerVolumeCreateArguments(spec).join(' ')
  assert.match(volumeOptions, /type=tmpfs/)
  assert.match(volumeOptions, /size=67108864/)
  assert.match(volumeOptions, /nr_inodes=10016/)
  // No writable host-backed path is needed for the build, so hidden writes
  // cannot grow on the runner filesystem between directory samples. Scratch
  // filesystems that remain writable inside the container are explicitly
  // kernel-sized as well.
  assert.equal(createJoined.includes('--memory-swap'), false)
  assert.equal(createJoined.includes('--shm-size=64m'), true)
  assert.match(createJoined, /--tmpfs=\/tmp:[^ ]*size=134217728/)
})

test('build container always runs as an explicit unprivileged uid:gid with no privilege escalation', () => {
  const args = dockerRunArguments(specFixture())
  const image = args.indexOf('openflare-git-builder:test')
  assert.ok(image > 0)
  const dockerFlags = args.slice(0, image)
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
            runnerId: 'runner-test',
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
            runnerId: 'runner-test',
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
  for (const memory of ['16g', '16384m', '16777216k', '512m']) {
    const spec = createDockerBuildSpec(
      {
        image: 'openflare-git-builder:test',
        resources: { ...resources, memory },
        runnerId: 'runner-test',
      },
      { job: testJob(), repoDir: '/tmp/ofgit-job/repo', artifactDir: '/tmp/ofgit-job/artifact' }
    )
    assert.ok(
      dockerRunArguments(spec).includes(
        `--memory=${buildContainerMemoryBytes({ ...resources, memory })}b`
      )
    )
    assert.ok(dockerScannerRunArguments(spec).includes(`--memory=${memory}`))
  }
})

test('build container memory limit adds the tmpfs workspace and scratch to process memory', () => {
  const workspaceLimitBytes = 3 * 1024 ** 3
  assert.equal(
    buildContainerMemoryBytes({ ...resources, memory: '1g', workspaceLimitBytes }),
    1024 ** 3 + workspaceLimitBytes + 128 * 1024 ** 2 + 64 * 1024 ** 2
  )
  assert.throws(
    () => buildContainerMemoryBytes({ ...resources, memory: '17g' }),
    /resource constraints are invalid/
  )
})

test('untrusted job values reach docker only as discrete argv entries, never as flags', () => {
  const hostile = testJob({
    installCommand: '--privileged --user=0 $(id) ; `id`',
    buildCommand: "--cap-add=ALL' --network=host",
  })
  const spec = createDockerBuildSpec(
    { image: 'openflare-git-builder:test', resources, runnerId: 'runner-test' },
    { job: hostile, repoDir: '/tmp/ofgit-job/repo', artifactDir: '/tmp/ofgit-job/artifact' }
  )
  const args = dockerBuildExecArguments(spec)
  const container = args.indexOf(spec.containerName)
  assert.ok(container > 0)
  // Everything the repository binding controls sits in the single script
  // argument after `-lc`; nothing before the container name comes from the job.
  assert.deepEqual(args.slice(container + 1), ['/bin/sh', '-lc', spec.script])
  assert.match(spec.script, /--privileged --user=0/)
  const dockerFlags = args.slice(0, container)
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

test('copy operations move only trusted input/output across the container boundary', () => {
  const spec = specFixture()
  assert.deepEqual(dockerCopyInputArguments(spec), [
    'cp',
    '/tmp/ofgit-job/repo/.',
    `${spec.containerName}:${spec.containerRepoPath}`,
  ])
  assert.deepEqual(dockerCopyArtifactArguments(spec), [
    'cp',
    `${spec.scannerName}:${spec.containerArtifactPath}`,
    '/tmp/ofgit-job/artifact',
  ])
  const buildExec = dockerBuildExecArguments(spec, { hasInput: true })
  assert.equal(buildExec[0], 'exec')
  assert.equal(buildExec.includes('--interactive'), true)
  assert.equal(buildExec.includes(`--workdir=${spec.containerRepoPath}`), true)
  assert.equal(buildExec.at(-1)?.endsWith(spec.script), true)
  assert.equal(buildExec.includes(spec.containerName), true)
  assert.deepEqual(dockerArtifactScanArguments(spec).slice(0, 5), [
    'exec',
    '--user=1000:1000',
    spec.scannerName,
    'node',
    '-e',
  ])
  const scanScript = artifactScanScript(spec.containerOutputPath, spec.containerArtifactPath)
  assert.equal(dockerArtifactScanArguments(spec).at(-1), scanScript)
  assert.equal(scanScript.includes(JSON.stringify(spec.containerOutputPath)), true)
  assert.equal(scanScript.includes(JSON.stringify(spec.containerArtifactPath)), true)
  assert.match(scanScript, /ARTIFACT_SHAPE/)
  assert.match(scanScript, /info\.nlink!==1/)
})

test('artifact scan parser accepts only bounded numeric usage', () => {
  assert.deepEqual(parseArtifactScanUsage('123 45\n'), { bytes: 123, entries: 45 })
  for (const invalid of ['', 'x y', '1', '1 2 3', '-1 2', `${Number.MAX_SAFE_INTEGER + 1} 1`]) {
    assert.equal(parseArtifactScanUsage(invalid), null, invalid)
  }
})

test('artifact scan script measures regular files and rejects unsafe tree shapes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-artifact-scan-'))
  try {
    const output = join(root, 'out')
    const artifact = join(output, 'artifact')
    await mkdir(join(artifact, 'nested'), { recursive: true })
    await writeFile(join(artifact, 'bundle.js'), 'a'.repeat(100))
    await writeFile(join(artifact, 'nested', 'asset.txt'), 'b'.repeat(50))

    const scan = spawnSync(process.execPath, ['-e', artifactScanScript(output, artifact)], {
      encoding: 'utf8',
    })
    assert.equal(scan.status, 0, scan.stderr)
    const usage = parseArtifactScanUsage(scan.stdout)
    const infos = await Promise.all([
      lstat(join(artifact, 'bundle.js')),
      lstat(join(artifact, 'nested', 'asset.txt')),
    ])
    const expectedBytes = infos.reduce((total, info) => {
      const allocated = info.blocks * 512
      return total + Math.max(info.size, Number.isFinite(allocated) ? allocated : 0)
    }, 0)
    assert.deepEqual(usage, { bytes: expectedBytes, entries: 4 })

    await symlink(join(artifact, 'bundle.js'), join(artifact, 'escape'))
    const linked = spawnSync(process.execPath, ['-e', artifactScanScript(output, artifact)], {
      encoding: 'utf8',
    })
    assert.equal(linked.status, ARTIFACT_SCAN_EXIT_INVALID)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('artifact scan script charges a sparse file at its materialised logical size', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-artifact-scan-sparse-'))
  try {
    const output = join(root, 'out')
    const artifact = join(output, 'artifact')
    await mkdir(artifact, { recursive: true })
    const sparse = join(artifact, 'sparse.bin')
    await writeFile(sparse, 'x')
    await truncate(sparse, 1024 * 1024)
    const scan = spawnSync(process.execPath, ['-e', artifactScanScript(output, artifact)], {
      encoding: 'utf8',
    })
    assert.equal(scan.status, 0, scan.stderr)
    const usage = parseArtifactScanUsage(scan.stdout)
    assert.equal(usage !== null && usage.bytes >= 1024 * 1024, true)
    assert.equal(usage?.entries, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('artifact scan script rejects hard links and reports a missing artifact distinctly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-artifact-scan-shape-'))
  try {
    const output = join(root, 'out')
    const artifact = join(output, 'artifact')
    await mkdir(artifact, { recursive: true })
    const first = join(artifact, 'first')
    await writeFile(first, 'x')
    await link(first, join(artifact, 'second'))
    const hardLinked = spawnSync(process.execPath, ['-e', artifactScanScript(output, artifact)], {
      encoding: 'utf8',
    })
    assert.equal(hardLinked.status, ARTIFACT_SCAN_EXIT_INVALID)

    const missing = spawnSync(
      process.execPath,
      ['-e', artifactScanScript(join(root, 'absent-out'), join(root, 'absent-artifact'))],
      { encoding: 'utf8' }
    )
    assert.equal(missing.status, ARTIFACT_SCAN_EXIT_MISSING)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('executor hands only the cloned repository to the build uid before docker starts', async () => {
  /** @type {string[]} */
  const order = []
  const runner = fakeDockerRunner({
    onBuild: () => {
      order.push('build')
    },
  })
  const executor = new DockerBuildExecutor({
    processRunner: runner,
    image: 'openflare-git-builder:test',
    resources: { ...resources, user: '1234:5678' },
    runnerId: 'runner-test',
    redactor: new Redactor(),
    chown: async (path, uid, gid) => {
      order.push(`chown ${path} ${uid}:${gid}`)
    },
    measureWorkspace: async () => ({ bytes: 0, entries: 0, exceeded: null }),
    sampleFilesystem: async () => ({
      freeBytes: resources.workspaceLimitBytes * 2,
      freeInodes: resources.workspaceLimitEntries * 2,
      filesystems: 1,
    }),
  })
  await executor.execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })
  assert.deepEqual(order, ['chown /tmp/ofgit-job/repo 1234:5678', 'build'])
  const runCall = runner.calls.find((call) => call.args[0] === 'run')
  assert.ok(runCall?.args.includes('--user=1234:5678'))
})

test('a workspace that cannot be handed to the build uid fails before any docker resource is touched', async () => {
  const runner = fakeDockerRunner()
  const executor = new DockerBuildExecutor({
    processRunner: runner,
    image: 'openflare-git-builder:test',
    resources,
    runnerId: 'runner-test',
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
      /build user/.test(error.message)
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
  assert.equal(runner.calls.length, 0, 'no container, network or volume is created')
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

test('executor refuses docker work when the artifact destination lacks its free-space margin', async () => {
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, new Redactor(), {
    sampleFilesystem: async () => ({
      freeBytes: resources.workspaceLimitBytes - 1,
      freeInodes: resources.workspaceLimitEntries,
      filesystems: 1,
    }),
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) => /** @type {{ code?: string }} */ (error).code === 'BUILD_LIMIT_EXCEEDED'
  )
  assert.equal(runner.calls.length, 0, 'no container, network or volume is created')
})

test('executor creates copies scans exports and removes the bounded workspace in order', async () => {
  const runner = fakeDockerRunner()
  const result = await executorWith(runner).execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })
  assert.deepEqual(result, { stdoutTail: '', stderrTail: '', outputTruncated: false })
  assert.deepEqual(
    runner.calls.map((call) => call.args[0]),
    [
      'rm',
      'rm',
      'network',
      'volume',
      'network',
      'volume',
      'run',
      'cp',
      'exec',
      'run',
      'rm',
      'exec',
      'cp',
      'rm',
      'rm',
      'network',
      'volume',
    ]
  )
  const buildExecIndex = runner.calls.findIndex((call) => call.args[0] === 'exec')
  const scannerIndex = runner.calls.findIndex(
    (call, index) => call.args[0] === 'run' && index > buildExecIndex
  )
  const removalIndex = runner.calls.findIndex(
    (call, index) => call.args[0] === 'rm' && index > scannerIndex
  )
  const scanIndex = runner.calls.findIndex(
    (call, index) => call.args[0] === 'exec' && index > removalIndex
  )
  const outputCopyIndex = runner.calls.map((call) => call.args[0]).lastIndexOf('cp')
  assert.ok(buildExecIndex < scannerIndex, 'the scanner starts only after the build exec finishes')
  assert.ok(
    scannerIndex < removalIndex,
    'the scanner holds the tmpfs before untrusted processes die'
  )
  assert.ok(removalIndex < scanIndex, 'untrusted processes are removed before measurement')
  assert.ok(scanIndex < outputCopyIndex, 'measurement precedes copy-out')
})

test('a sparse artifact larger than the workspace budget is rejected before copy-out', async () => {
  const runner = fakeDockerRunner({
    scanResult: { code: 0, stdout: `${resources.workspaceLimitBytes + 1} 2` },
  })
  await assert.rejects(
    executorWith(runner).execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED' &&
      /byte budget/.test(error.message)
  )
  const scanIndex = runner.calls.findIndex(
    (call) => call.args[0] === 'exec' && call.args.includes('node')
  )
  assert.notEqual(scanIndex, -1)
  assert.equal(
    runner.calls.some((call, index) => index > scanIndex && call.args[0] === 'cp'),
    false,
    'the sparse artifact is never materialised on the host filesystem'
  )
})

test('an artifact with too many entries is rejected before copy-out', async () => {
  const runner = fakeDockerRunner({
    scanResult: { code: 0, stdout: `1024 ${resources.workspaceLimitEntries + 1}` },
  })
  await assert.rejects(
    executorWith(runner).execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_LIMIT_EXCEEDED' &&
      /entry budget/.test(error.message)
  )
})

test('artifact copy keeps a workspace-sized free-space margin on the host filesystem', async () => {
  const runner = fakeDockerRunner({ scanResult: { code: 0, stdout: '100 5' } })
  const executor = executorWith(runner, new Redactor(), {
    sampleFilesystem: async () => ({
      freeBytes: resources.workspaceLimitBytes + 99,
      freeInodes: resources.workspaceLimitEntries + 4,
      filesystems: 1,
    }),
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) => {
      const object = /** @type {{ code?: string, metadata?: any }} */ (error)
      return (
        object.code === 'BUILD_LIMIT_EXCEEDED' &&
        /free space/.test(/** @type {Error} */ (error).message) &&
        object.metadata?.workspaceBudget?.dimension === 'filesystem-free-bytes' &&
        object.metadata?.workspaceBudget?.freeBytes === undefined
      )
    }
  )
  const scanIndex = runner.calls.findIndex(
    (call) => call.args[0] === 'exec' && call.args.includes('node')
  )
  assert.equal(
    runner.calls.some((call, index) => index > scanIndex && call.args[0] === 'cp'),
    false,
    'the artifact is not copied when the host lacks the required byte headroom'
  )
})

test('artifact copy keeps a workspace-sized free-inode margin on the host filesystem', async () => {
  const runner = fakeDockerRunner({ scanResult: { code: 0, stdout: '100 5' } })
  const executor = executorWith(runner, new Redactor(), {
    sampleFilesystem: async () => ({
      freeBytes: resources.workspaceLimitBytes * 2,
      freeInodes: resources.workspaceLimitEntries + 4,
      filesystems: 1,
    }),
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) => {
      const object = /** @type {{ code?: string, metadata?: any }} */ (error)
      return (
        object.code === 'BUILD_LIMIT_EXCEEDED' &&
        object.metadata?.workspaceBudget?.dimension === 'filesystem-free-entries'
      )
    }
  )
})

test('an unmeasurable artifact destination fails closed before copy-out', async () => {
  const runner = fakeDockerRunner({ scanResult: { code: 0, stdout: '100 5' } })
  let samples = 0
  const executor = executorWith(runner, new Redactor(), {
    sampleFilesystem: async () => {
      samples += 1
      if (samples > 1) throw new Error('statfs unavailable')
      return {
        freeBytes: resources.workspaceLimitBytes * 2,
        freeInodes: resources.workspaceLimitEntries * 2,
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
    (error) => /** @type {{ code?: string }} */ (error).code === 'BUILD_INFRASTRUCTURE_FAILED'
  )
  const scanIndex = runner.calls.findIndex(
    (call) => call.args[0] === 'exec' && call.args.includes('node')
  )
  assert.equal(
    runner.calls.some((call, index) => index > scanIndex && call.args[0] === 'cp'),
    false
  )
})

test('a missing artifact is left for ordinary artifact validation rather than fabricating an infrastructure failure', async () => {
  const runner = fakeDockerRunner({
    scanResult: { code: ARTIFACT_SCAN_EXIT_MISSING, stdout: '', stderr: '' },
  })
  const result = await executorWith(runner).execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })
  assert.deepEqual(result, { stdoutTail: '', stderrTail: '', outputTruncated: false })
  const scanIndex = runner.calls.findIndex(
    (call) => call.args[0] === 'exec' && call.args.includes('node')
  )
  assert.equal(
    runner.calls.some((call, index) => index > scanIndex && call.args[0] === 'cp'),
    false
  )
})

test('artifact links and special files are rejected before host copy-out', async () => {
  const runner = fakeDockerRunner({
    scanResult: { code: ARTIFACT_SCAN_EXIT_INVALID, stdout: '', stderr: '' },
  })
  await assert.rejects(
    executorWith(runner).execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_OUTPUT_INVALID' &&
      /trusted copy boundary/.test(error.message)
  )
  const scanIndex = runner.calls.findIndex(
    (call) => call.args[0] === 'exec' && call.args.includes('node')
  )
  assert.notEqual(scanIndex, -1)
  assert.equal(
    runner.calls.some((call, index) => index > scanIndex && call.args[0] === 'cp'),
    false,
    'an unsafe artifact tree is never extracted on the host filesystem'
  )
})

test('invalid artifact measurement fails closed before copy-out', async () => {
  const runner = fakeDockerRunner({ scanResult: { code: 0, stdout: 'not numeric' } })
  await assert.rejects(
    executorWith(runner).execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {any} */ (error).code === 'BUILD_INFRASTRUCTURE_FAILED' &&
      /invalid data/.test(error.message)
  )
  const scanIndex = runner.calls.findIndex(
    (call) => call.args[0] === 'exec' && call.args.includes('node')
  )
  assert.equal(
    runner.calls.some((call, index) => index > scanIndex && call.args[0] === 'cp'),
    false
  )
})

test('input copy failure prevents untrusted code from starting and cleanup includes the volume', async () => {
  const runner = fakeDockerRunner({
    copyInputResult: { code: 1, stderr: 'copy failed' },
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
      /workspace copy/.test(error.message)
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'exec'),
    false
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'volume' && call.args[1] === 'rm'),
    true
  )
})

test('scanner startup failure never measures or copies the artifact and still cleans the volume', async () => {
  const runner = fakeDockerRunner({
    scannerRunResult: { code: 1, stderr: 'scanner failed' },
  })
  await assert.rejects(
    executorWith(runner).execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {{ code?: string }} */ (error).code === 'BUILD_INFRASTRUCTURE_FAILED' &&
      /scanner startup/.test(error.message)
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'exec' && call.args.includes('node')),
    false
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'cp' && call.args[1].includes(':')),
    false
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'volume' && call.args[1] === 'rm'),
    true
  )
})

test('volume creation failure prevents the container and untrusted code from starting', async () => {
  const runner = fakeDockerRunner({
    volumeCreateResult: { code: 1, stderr: 'tmpfs unsupported' },
  })
  await assert.rejects(
    executorWith(runner).execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    /workspace volume creation/
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'run'),
    false
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'exec'),
    false
  )
})

test('boundary assertion rejects credential env and any host mount in the build spec', () => {
  const spec = specFixture()
  spec.env.GITHUB_TOKEN = testInstallationToken
  assert.throws(() => assertBuildContainerSpecIsolated(spec), /credential-shaped key/)

  const accessKeySpec = specFixture()
  accessKeySpec.env.OF_R2_ACCESS_KEY = testInstallationToken
  assert.throws(() => assertBuildContainerSpecIsolated(accessKeySpec), /credential-shaped key/)

  const appKeySpec = specFixture()
  appKeySpec.env.APP_KEY = testInstallationToken
  assert.throws(() => assertBuildContainerSpecIsolated(appKeySpec), /credential-shaped key/)

  const mounted = specFixture()
  mounted.env = { CI: 'true', HOME: '/tmp', OPENFLARE_ROOT_DIRECTORY: 'apps/worker' }
  mounted.mounts = [{ source: '/tmp/ofgit-job/repo', target: '/work/repo', readOnly: false }]
  assert.throws(() => assertBuildContainerSpecIsolated(mounted), /must not mount host paths/)
})

test('bridge egress uses a verified policy holder namespace while the default network remains internal', () => {
  const internal = specFixture()
  assert.equal(dockerNetworkCreateArguments(internal).includes('--internal'), true)
  assert.equal(dockerRunArguments(internal).includes(`--network=${internal.networkName}`), true)

  const spec = specFixture()
  spec.resources = { ...spec.resources, networkEgress: 'bridge' }
  assert.equal(dockerNetworkCreateArguments(spec).includes('--internal'), false)
  assert.equal(
    dockerNetworkCreateArguments(spec).includes('com.docker.network.bridge.enable_icc=false'),
    true,
    'the policed bridge has no legitimate peer containers'
  )
  assert.equal(
    dockerRunArguments(spec).includes(`--network=container:${spec.networkHolderName}`),
    true,
    'the untrusted build joins the already-filtered holder namespace, not the raw bridge'
  )
  assert.deepEqual(dockerNetworkInspectArguments(spec), [
    'network',
    'inspect',
    '--format',
    '{{json .IPAM.Config}}',
    spec.networkName,
  ])

  const holder = dockerNetworkHolderRunArguments(spec, 'openflare-git-runner:test', [
    '1.1.1.1',
    '2606:4700:4700::1111',
  ])
  for (const expected of [
    `--name=${spec.networkHolderName}`,
    'openflare.component=git-build',
    `openflare.runner=${spec.runnerId}`,
    `--network=${spec.networkName}`,
    '--user=0:0',
    '--read-only',
    '--cap-drop=ALL',
    '--cap-add=NET_ADMIN',
    '--security-opt=no-new-privileges',
    '--log-driver=none',
    '--entrypoint=/bin/sleep',
    '--dns=1.1.1.1',
    '--dns=2606:4700:4700::1111',
    'openflare-git-runner:test',
    'infinity',
  ]) {
    assert.equal(holder.includes(expected), true, `holder argv missing ${expected}`)
  }
  assert.equal(
    holder.includes('/bin/sh'),
    false,
    'the holder executes no shell or repository input'
  )
  const serializedHolder = holder.join('\n')
  for (const forbidden of [
    '--privileged',
    '--mount',
    '--volume',
    'docker.sock',
    '--network=host',
    '--env=GITHUB_TOKEN',
  ]) {
    assert.equal(serializedHolder.includes(forbidden), false, `holder argv contains ${forbidden}`)
  }
  assert.deepEqual(dockerNetworkRulesExecArguments(spec), [
    'exec',
    '-i',
    spec.networkHolderName,
    'nft',
    '-f',
    '-',
  ])
  assert.deepEqual(dockerNetworkVerifyExecArguments(spec), [
    'exec',
    spec.networkHolderName,
    'nft',
    'list',
    'table',
    'inet',
    'openflare_build',
  ])
})

test('bridge executor installs and verifies the policy before untrusted code starts', async () => {
  const bridgeResources = { ...resources, networkEgress: 'bridge' }
  const runner = fakeDockerRunner()
  const executor = executorWith(runner, new Redactor(), {
    resources: bridgeResources,
    networkImage: 'openflare-git-runner:test',
    dnsServers: ['1.1.1.1'],
    denyCidrs: ['203.0.113.0/24'],
  })
  await executor.execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })

  const spec = specFixture()
  /**
   * @param {(call: { command: string, args: readonly string[], options: Record<string, unknown> }) => boolean} predicate
   */
  const indexOf = (predicate) => runner.calls.findIndex(predicate)
  const networkCreate = indexOf((call) => call.args[0] === 'network' && call.args[1] === 'create')
  const networkInspect = indexOf((call) => call.args[0] === 'network' && call.args[1] === 'inspect')
  const holderStart = indexOf(
    (call) => call.args[0] === 'run' && call.args.includes(`--name=${spec.networkHolderName}`)
  )
  const ruleInstall = indexOf(
    (call) => call.args[0] === 'exec' && call.args.includes('nft') && call.args.includes('-f')
  )
  const ruleVerify = indexOf(
    (call) => call.args[0] === 'exec' && call.args.includes('nft') && call.args.includes('list')
  )
  const buildStart = indexOf(
    (call) => call.args[0] === 'run' && call.args.includes(`--name=${spec.containerName}`)
  )
  const untrustedExec = indexOf(
    (call) =>
      call.args[0] === 'exec' &&
      call.args.includes(spec.containerName) &&
      call.args.includes('/bin/sh') &&
      !call.args.includes('nft')
  )
  for (const [name, index] of Object.entries({
    networkCreate,
    networkInspect,
    holderStart,
    ruleInstall,
    ruleVerify,
    buildStart,
    untrustedExec,
  })) {
    assert.notEqual(index, -1, `${name} was not invoked`)
  }
  assert.ok(networkCreate < networkInspect, 'the bridge is inspected only after creation')
  assert.ok(networkInspect < holderStart, 'gateway addresses are known before the holder starts')
  assert.ok(holderStart < ruleInstall, 'rules are installed inside the holder namespace')
  assert.ok(ruleInstall < ruleVerify, 'the installed table is read back before use')
  assert.ok(ruleVerify < buildStart, 'no unfiltered bridge namespace is ever given to the build')
  assert.ok(buildStart < untrustedExec, 'repository commands still start only inside the container')

  const buildArgv = runner.calls[buildStart].args
  assert.equal(buildArgv.includes(`--network=container:${spec.networkHolderName}`), true)
  const holderArgv = runner.calls[holderStart].args
  assert.equal(
    runner.calls[holderStart].options.timeoutMs,
    resources.timeoutMs,
    'an explicit holder image pull shares the bounded build timeout'
  )
  assert.equal(holderArgv.includes('--dns=1.1.1.1'), true)
  assert.equal(holderArgv.includes('openflare-git-runner:test'), true)
  const stdin = runner.calls[ruleInstall].options.stdin
  if (typeof stdin !== 'string') assert.fail('nft ruleset stdin was not captured')
  assert.match(stdin, /policy drop/)
  assert.match(stdin, /169\.254\.169\.254/)
  assert.match(stdin, /198\.51\.100\.1\/32/)
  assert.match(stdin, /203\.0\.113\.0\/24/)
  assert.match(stdin, /ip daddr @deny_v4 drop/)
  assert.match(stdin, /ip6 daddr @deny_v6 drop/)
  assert.match(stdin, /tcp dport 80 accept/)
  assert.match(stdin, /tcp dport 443 accept/)
  assert.equal(
    stdin.includes('\n    accept\n'),
    false,
    'git bridge egress is limited to public TCP 80/443'
  )
  const holderRemovals = runner.calls.filter(
    (call) => call.args[0] === 'rm' && call.args.includes(spec.networkHolderName)
  )
  assert.equal(
    holderRemovals.length >= 2,
    true,
    'the holder is reconciled before and after the job'
  )
})

/**
 * @param {Record<string, unknown>} behavior
 * @param {RegExp} detail
 */
async function assertBridgeSetupFailsClosed(behavior, detail) {
  const runner = fakeDockerRunner(behavior)
  const executor = executorWith(runner, new Redactor(), {
    resources: { ...resources, networkEgress: 'bridge' },
    networkImage: 'openflare-git-runner:test',
  })
  await assert.rejects(
    executor.execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) =>
      error instanceof Error &&
      /** @type {{ code?: string }} */ (error).code === 'BUILD_NETWORK_POLICY_FAILED' &&
      detail.test(error.message)
  )
  const spec = specFixture()
  assert.equal(
    runner.calls.some(
      (call) => call.args[0] === 'run' && call.args.includes(`--name=${spec.containerName}`)
    ),
    false,
    'the untrusted build container must not start when policy setup fails'
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'exec' && call.args.includes(spec.containerName)),
    false,
    'repository commands must not execute when policy setup fails'
  )
  assert.equal(
    runner.calls.some(
      (call) => call.args[0] === 'rm' && call.args.includes(spec.networkHolderName)
    ),
    true,
    'the partially created holder is still cleaned up'
  )
}

test('bridge executor resolves the default holder image from the running runner container', async () => {
  const imageId = `sha256:${'a'.repeat(64)}`
  const runner = fakeDockerRunner({ selfInspectResult: { stdout: `${imageId}\n` } })
  const executor = executorWith(runner, new Redactor(), {
    resources: { ...resources, networkEgress: 'bridge' },
    dnsServers: ['1.1.1.1'],
  })
  await executor.execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })

  const spec = specFixture()
  const selfInspect = runner.calls.findIndex(
    (call) => call.args[0] === 'inspect' && call.args[1] === '--format'
  )
  const holderStart = runner.calls.findIndex(
    (call) => call.args[0] === 'run' && call.args.includes(`--name=${spec.networkHolderName}`)
  )
  assert.notEqual(selfInspect, -1, 'the running runner image was not inspected')
  assert.notEqual(holderStart, -1, 'the policy holder was not started')
  assert.deepEqual(runner.calls[selfInspect].args, [
    'inspect',
    '--format',
    '{{.Image}}',
    hostname(),
  ])
  assert.ok(selfInspect < holderStart, 'the holder image is resolved before holder startup')
  assert.equal(runner.calls[holderStart].args.includes(imageId), true)
})

test('bridge mode fails closed when the network exposes no gateway to deny', async () => {
  await assertBridgeSetupFailsClosed(
    { networkInspectResult: { stdout: '[]' } },
    /no IPAM configuration/
  )
})

test('bridge mode fails closed when the network inspect gateway is malformed', async () => {
  await assertBridgeSetupFailsClosed(
    {
      networkInspectResult: {
        stdout: JSON.stringify([{ Subnet: '198.51.100.0/24', Gateway: 'garbage' }]),
      },
    },
    /invalid gateway address/
  )
})

test('bridge mode fails closed when the policy holder cannot start', async () => {
  await assertBridgeSetupFailsClosed(
    { holderRunResult: { code: 1, stderr: 'nftables missing' } },
    /network holder startup/
  )
})

test('bridge mode fails closed when nftables rejects the ruleset', async () => {
  await assertBridgeSetupFailsClosed(
    { nftInstallResult: { code: 1, stderr: 'invalid ruleset' } },
    /network rule installation/
  )
})

test('bridge mode fails closed when the readback does not match the requested policy', async () => {
  await assertBridgeSetupFailsClosed({ nftVerifyResult: { stdout: '' } }, /did not match/)
})

/**
 * @param {{ runResult?: object, scanResult?: object, scannerRunResult?: object, copyInputResult?: object, copyArtifactResult?: object, volumeCreateResult?: object, networkResult?: object, networkRmResult?: object, networkInspectResult?: object, holderRunResult?: object, nftInstallResult?: object, nftVerifyResult?: object, selfInspectResult?: object, rmResult?: object | ((args: readonly string[]) => object), onBuild?: () => void | Promise<void> }} [behavior]
 */
function fakeDockerRunner(behavior = {}) {
  /** @type {{ command: string, args: readonly string[], options: Record<string, unknown> }[]} */
  const calls = []
  let installedRuleset = ''
  const success = {
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    aborted: false,
    outputTruncated: false,
  }
  const result = (override = {}) => ({ ...success, ...override })
  return {
    calls,
    /** @param {string} command @param {readonly string[]} args @param {Record<string, unknown>} [options] */
    async run(command, args, options = {}) {
      calls.push({ command, args, options })
      if (args[0] === 'rm') {
        const override =
          typeof behavior.rmResult === 'function' ? behavior.rmResult(args) : behavior.rmResult
        return result(override ?? { code: 1, stderr: 'Error: No such container: ofgb-test' })
      }
      if (args[0] === 'network' && args[1] === 'rm') {
        return result(
          behavior.networkRmResult ?? { code: 1, stderr: 'Error: network ofgb-net-test not found' }
        )
      }
      if (args[0] === 'volume' && args[1] === 'rm') {
        return result({ code: 1, stderr: 'Error: No such volume: ofgb-vol-test' })
      }
      if (args[0] === 'network' && args[1] === 'inspect') {
        return result(
          behavior.networkInspectResult ?? {
            stdout: JSON.stringify([{ Subnet: '198.51.100.0/24', Gateway: '198.51.100.1' }]),
          }
        )
      }
      if (args[0] === 'network' && args[1] === 'create') {
        return result(behavior.networkResult ?? {})
      }
      if (args[0] === 'inspect' && args[1] === '--format') {
        return result(behavior.selfInspectResult ?? { stdout: 'openflare-git-runner:test\n' })
      }
      if (args[0] === 'volume' && args[1] === 'create') {
        return result(behavior.volumeCreateResult ?? {})
      }
      if (args[0] === 'cp') {
        const outputCopy = String(args[1]).includes(':')
        return result(
          outputCopy ? (behavior.copyArtifactResult ?? {}) : (behavior.copyInputResult ?? {})
        )
      }
      if (args[0] === 'run') {
        if (args.some((arg) => arg.includes('ofgb-netpol-'))) {
          return result(behavior.holderRunResult ?? {})
        }
        const scanner = args.some((arg) => arg.includes('ofgb-scan-'))
        return result(scanner ? (behavior.scannerRunResult ?? {}) : {})
      }
      if (args[0] === 'exec') {
        if (args.includes('nft')) {
          if (args.includes('-f')) {
            installedRuleset = typeof options.stdin === 'string' ? options.stdin : ''
            return result(behavior.nftInstallResult ?? {})
          }
          return result(behavior.nftVerifyResult ?? { stdout: installedRuleset })
        }
        if (args.includes('node')) return result({ stdout: '1 1', ...(behavior.scanResult ?? {}) })
        await behavior.onBuild?.()
        return result(behavior.runResult ?? {})
      }
      return result()
    },
  }
}

/** @param {ReturnType<typeof fakeDockerRunner>} processRunner @param {Redactor} [redactor] @param {Record<string, unknown>} [extra] */
function executorWith(processRunner, redactor = new Redactor(), extra = {}) {
  return new DockerBuildExecutor({
    processRunner,
    image: 'openflare-git-builder:test',
    resources,
    runnerId: 'runner-test',
    redactor,
    hostEnv: { PATH: '/usr/bin', PLANE_ADMIN_TOKEN: 'must-not-inherit' },
    chown: async () => {},
    measureWorkspace: async () => ({ bytes: 0, entries: 0, exceeded: null }),
    sampleFilesystem: async () => ({
      freeBytes: resources.workspaceLimitBytes * 2,
      freeInodes: resources.workspaceLimitEntries * 2,
      filesystems: 1,
    }),
    ...extra,
  })
}

test('executor creates and removes per-job docker resources and never passes secrets to container argv/env', async () => {
  const runner = fakeDockerRunner()
  const executor = executorWith(runner)
  const result = await executor.execute({
    job: testJob(),
    repoDir: '/tmp/ofgit-job/repo',
    artifactDir: '/tmp/ofgit-job/artifact',
  })
  assert.deepEqual(result, { stdoutTail: '', stderrTail: '', outputTruncated: false })
  const runCall = runner.calls.find((call) => call.args[0] === 'run')
  assert.ok(runCall)
  assert.equal(runCall.args.join(' ').includes(testInstallationToken), false)
  assert.equal(runCall.args.join(' ').includes(testToken), false)
  const hostEnv = /** @type {Record<string, string>} */ (runCall.options.env)
  assert.equal(hostEnv.PLANE_ADMIN_TOKEN, undefined)
  assert.equal(hostEnv.PATH, '/usr/bin')
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'network' && call.args[1] === 'create'),
    true
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'volume' && call.args[1] === 'create'),
    true
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'volume' && call.args[1] === 'rm'),
    true
  )
  const createdResources = runner.calls.filter(
    (call) =>
      call.args[0] === 'run' ||
      (call.args[0] === 'network' && call.args[1] === 'create') ||
      (call.args[0] === 'volume' && call.args[1] === 'create')
  )
  assert.equal(createdResources.length, 4)
  for (const call of createdResources) {
    assert.equal(call.args.includes('openflare.runner=runner-test'), true)
  }
})

test('failed stale-container reconciliation still attempts every resource cleanup', async () => {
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
    ['rm', 'rm', 'network', 'volume', 'rm', 'rm', 'network', 'volume'],
    'reconciliation is best-effort across every resource, then unconditional cleanup repeats it'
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
  assert.equal(
    runner.calls.filter((call) => call.args[0] === 'run').length,
    1,
    'only the idle workspace container starts; the artifact scanner does not start after a timeout'
  )
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'volume' && call.args[1] === 'rm'),
    true
  )
})

test('a SIGKILLed build names the process memory limit in its failure', async () => {
  const runner = fakeDockerRunner({ runResult: { code: 137, stderr: 'Killed' } })
  await assert.rejects(
    executorWith(runner).execute({
      job: testJob(),
      repoDir: '/tmp/ofgit-job/repo',
      artifactDir: '/tmp/ofgit-job/artifact',
    }),
    (error) => {
      assert.equal(/** @type {any} */ (error).code, 'BUILD_FAILED')
      assert.match(/** @type {Error} */ (error).message, /exited with code 137/)
      assert.match(/** @type {Error} */ (error).message, /GIT_BUILDER_MEMORY/)
      return true
    }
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
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'volume' && call.args[1] === 'rm'),
    true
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

test('runner shutdown aborts the build process but still removes container network and volume', async () => {
  const controller = new AbortController()
  const runner = fakeDockerRunner({
    onBuild: () => controller.abort(),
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
  assert.equal(
    runner.calls.some((call) => call.args[0] === 'volume' && call.args[1] === 'rm'),
    true
  )
  const cleanupVolume = runner.calls.at(-1)
  assert.equal(cleanupVolume?.options.signal, undefined, 'cleanup is not canceled by shutdown')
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
      stdout: `\u001b[32mok\u001b[0m leaked ${testInstallationToken}\tdone`,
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
  assert.equal(result.stdoutTail.includes('\u001b'), false, 'no raw escape bytes survive')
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

test('build secrets travel only through attached stdin and ordinary diagnostics survive masking', async () => {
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
  const buildExec = runner.calls.find((c) => c.args[0] === 'exec' && !c.args.includes('node'))
  assert.ok(run)
  assert.ok(buildExec)
  assert.ok(run.args.includes('--log-driver=none'))
  assert.equal(run.args.includes('--interactive'), false)
  assert.ok(buildExec.args.includes('--interactive'))
  assert.match(String(buildExec.options.stdin), /export PUBLISH_KEY=/)
  assert.equal(run.args.join(' ').includes('PUBLISH_KEY'), false)
  assert.equal(JSON.stringify(run.options.env).includes('PUBLISH_KEY'), false)
  assert.ok(runner.calls.filter((c) => c !== buildExec).every((c) => c.options.stdin === undefined))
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
