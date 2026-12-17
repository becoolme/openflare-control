import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BuildCacheMetrics } from 'openflare-build-cache'
import { Redactor, RunnerError, sampleFileSystemSpace } from 'openflare-runner-core'
import {
  assertBuildKitDaemonSpecIsolated,
  BuildKitExecutor,
  buildctlBuildArguments,
  buildctlFailureReason,
  buildKitContainerName,
  buildKitDaemonRunArguments,
  createBuildKitDaemonSpec,
  parseBuildKitDaemonList,
  DEFAULT_BUILDKIT_IMAGE,
  EFFECTIVE_DOCKERFILE_BYTES,
  hasRunscRuntime,
  parseBuildMetadataDigest,
  parseRootlessImageConfig,
  readEffectiveDockerfile,
  resetBuildKitRuntimeWarningForTests,
  REGISTRY_CA_TARGET,
  validateBuildKitImage,
  validateRegistryCaFile,
  writeBuildSecretFiles,
} from '../lib/buildkit.mjs'
import { deriveCacheIdentityForClaim } from '../lib/cacheIdentity.mjs'
import { BuildCacheSlotManager, buildCacheSlotContainerName } from '../lib/cacheSlots.mjs'
import { buildNetworkHolderName, buildNetworkName } from '../lib/networkPolicy.mjs'
import { BUILD_ID, BUILD_SECRET, buildClaim, PUSH_PASSWORD } from './helpers.mjs'

/**
 * @param {unknown} error
 * @param {string} code
 * @returns {error is RunnerError}
 */
function isRunnerError(error, code) {
  return error instanceof RunnerError && error.code === code
}

const CONTAINER = 'ofbk-0123456789abcdef01234567'
const HOLDER = buildNetworkHolderName(BUILD_ID)
const NETWORK = buildNetworkName(BUILD_ID)
const IMAGE_NAME = `registry.example.test/team-a/api:build-${BUILD_ID}`
const DIGEST = `sha256:${'f'.repeat(64)}`
const ROOTLESS_CONFIG = JSON.stringify({
  User: '1000:1000',
  Entrypoint: ['rootlesskit', 'buildkitd'],
})

/** @param {Partial<import('openflare-runner-core').ProcessResult>} [overrides] */
function processResult(overrides = {}) {
  return {
    code: 0,
    signal: null,
    stdout: '',
    stderr: '',
    timedOut: false,
    aborted: false,
    outputTruncated: false,
    ...overrides,
  }
}

/** @param {Record<string, unknown>} value */
function rawJsonEvent(value) {
  return `${JSON.stringify(value)}\n`
}

/**
 * Small valid BuildKit rawjson stream with two cacheable Dockerfile steps.
 * Internal vertices are present so the integration path exercises the same
 * filtering as the unit fixture.
 *
 * @param {{ cached?: boolean }} [options]
 */
function rawBuildKitProgress(options = {}) {
  const cached = options.cached === true
  /** @param {string} digest @param {string} name */
  const completeVertex = (digest, name) => ({
    digest,
    name,
    started: '2026-12-10T00:00:00Z',
    completed: '2026-12-10T00:00:01Z',
    ...(cached ? { cached: true } : {}),
  })
  return [
    rawJsonEvent({
      vertexes: [
        {
          digest: 'sha256:internal',
          name: '[internal] load build definition from Dockerfile',
          completed: '2026-12-10T00:00:00Z',
          cached: true,
        },
      ],
    }),
    // BuildKit reports the base-image source DONE but never CACHED; it is
    // not a cacheable step and must not cap a warm rebuild below 100%.
    rawJsonEvent({
      vertexes: [
        {
          digest: 'sha256:from',
          name: '[1/3] FROM docker.io/library/alpine',
          started: '2026-12-10T00:00:00Z',
          completed: '2026-12-10T00:00:01Z',
        },
      ],
    }),
    rawJsonEvent({ vertexes: [completeVertex('sha256:copy', '[2/3] COPY . /app')] }),
    rawJsonEvent({ vertexes: [completeVertex('sha256:run', '[3/3] RUN echo ok')] }),
  ].join('')
}

/**
 * Fake docker/buildctl process boundary. Records every invocation and answers
 * with the happy-path contract unless a test overrides one operation.
 *
 * @param {(command: string, args: readonly string[], options: { env?: Record<string, string>, stdin?: string }, count: number) => Promise<import('openflare-runner-core').ProcessResult | undefined> | import('openflare-runner-core').ProcessResult | undefined} [override]
 */
function fakeProcesses(override) {
  /** @type {{ command: string, args: string[], options: { env?: Record<string, string>, stdin?: string } }[]} */
  const calls = []
  /**
   * @param {string} command
   * @param {readonly string[]} args
   * @param {{ env?: Record<string, string>, stdin?: string }} [options]
   * @returns {Promise<import('openflare-runner-core').ProcessResult>}
   */
  const handler = async (command, args, options = {}) => {
    const call = { command, args: [...args], options }
    calls.push(call)
    if (override) {
      const result = await override(command, args, options, calls.length)
      if (result !== undefined) return result
    }
    if (command === 'docker') {
      if (args[0] === 'image') return processResult({ stdout: `${ROOTLESS_CONFIG}\n` })
      if (args[0] === 'info') return processResult({ stdout: '{}\n' })
      if (args[0] === 'inspect') return processResult({ stdout: `sha256:${'a'.repeat(64)}\n` })
      if (args[0] === 'ps') return processResult()
      if (args[0] === 'rm') return processResult()
      if (args[0] === 'run') return processResult({ stdout: 'container-id\n' })
      if (args[0] === 'pull') return processResult()
      if (args[0] === 'cp') return processResult()
      if (args[0] === 'exec') {
        if (args.includes('list')) {
          return processResult({
            stdout:
              'table inet openflare_build {\n  chain output {\n    type filter hook output priority 0; policy drop;\n    ip daddr @deny_v4 drop\n    ip6 daddr @deny_v6 drop\n  }\n}\n',
          })
        }
        return processResult()
      }
      if (args[0] === 'network') {
        if (args[1] === 'create') return processResult({ stdout: 'network-id\n' })
        if (args[1] === 'inspect') {
          return processResult({
            stdout: JSON.stringify([{ Subnet: '198.51.100.0/24', Gateway: '198.51.100.1' }]),
          })
        }
        return processResult()
      }
    }
    if (command === 'buildctl') {
      const metadataIndex = args.indexOf('--metadata-file')
      if (metadataIndex !== -1) {
        const outputArg = args.find((arg) => arg.startsWith('type=image,name='))
        const imageName = outputArg
          ? outputArg.slice('type=image,name='.length).replace(/,push=true$/, '')
          : IMAGE_NAME
        await writeFile(
          args[metadataIndex + 1],
          JSON.stringify({
            'containerimage.digest': DIGEST,
            'image.name': imageName,
          })
        )
      }
      const progressIndex = args.indexOf('--progress')
      const progress = progressIndex === -1 ? 'plain' : args[progressIndex + 1]
      return processResult(
        progress === 'rawjson' ? { stderr: rawBuildKitProgress() } : { stdout: '#1 DONE\n' }
      )
    }
    throw new Error(`unexpected command ${command} ${args.join(' ')}`)
  }
  return { calls, run: handler }
}

async function fixture() {
  const rootDir = await mkdtemp(join(tmpdir(), 'ofbk-test-'))
  const repoDir = join(rootDir, 'repo')
  const artifactDir = join(rootDir, 'artifact')
  const homeDir = join(rootDir, 'home')
  for (const directory of [repoDir, artifactDir, homeDir]) {
    await mkdir(directory, { recursive: true })
  }
  await writeFile(join(repoDir, 'Dockerfile'), 'FROM scratch\nCOPY . /\n')
  return {
    rootDir,
    workspace: { rootDir, repoDir, artifactDir, homeDir },
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  }
}

/**
 * @param {{
 *   processes: ReturnType<typeof fakeProcesses>,
 *   workspace: { rootDir: string, repoDir: string, artifactDir: string, homeDir: string },
 *   claim?: import('../lib/claim.mjs').BuildClaim,
 *   executorOptions?: Record<string, unknown>,
 *   signal?: AbortSignal,
 *   events?: string[],
 *   dockerfile?: { directory: string, filename: string },
 *   renewals?: (((() => Promise<boolean>) | null)[]),
 *   logs?: { stage: string, stdout: string, stderr: string, outputTruncated: boolean }[],
 * }} input
 */
function executeInput(input) {
  const controller = new AbortController()
  return {
    claim: input.claim ?? buildClaim(),
    workspace: input.workspace,
    ...(input.dockerfile ? { dockerfile: input.dockerfile } : {}),
    signal: input.signal ?? controller.signal,
    /** @param {(() => Promise<boolean>) | null} renewal */
    registerCacheLeaseRenewal: (renewal) => {
      input.renewals?.push(renewal)
    },
    /** @param {'prepare' | 'build' | 'push'} stage @param {import('../lib/executor.mjs').StageOutput} output */
    recordOutput: async (stage, output) => {
      input.events?.push(`record:${stage}`)
      input.logs?.push({ stage, ...output })
    },
    /** @param {'PUSHING'} state */
    enterPhase: async (state) => {
      input.events?.push(`phase:${state}`)
    },
    /** @param {string} step */
    assertActive: (step) => {
      if ((input.signal ?? controller.signal).aborted) {
        throw new Error(`assertActive(${step}) on aborted input`)
      }
    },
  }
}

/** @param {ReturnType<typeof fakeProcesses>} processes @param {Record<string, unknown>} [options] */
function executor(processes, options = {}) {
  const redactor = new Redactor()
  redactor.addStatic(BUILD_SECRET)
  redactor.addStatic(PUSH_PASSWORD)
  return new BuildKitExecutor({
    processRunner: processes,
    runtime: null,
    hostEnv: { PATH: '/usr/bin:/bin', HOME: '/home/tester' },
    networkImage: 'openflare-build-runner:test',
    // The fake registry name never resolves for real; every execution test
    // pins it to one public address instead.
    resolveHost: async () => ['203.0.113.10'],
    redactor,
    registryClient: fakeRegistryClient().client,
    sampleFilesystemSpace: async () => ({
      freeBytes: 1024 * 1024 * 1024 * 1024,
      freeInodes: null,
      filesystems: 1,
    }),
    ...options,
  })
}

/**
 * Fake registry used by the executor tests. The default reports a clean
 * image; leak tests replace the configuration or the methods.
 *
 * @param {{ imageConfig?: unknown, deleteResult?: 'tag' | 'digest' | null, readError?: Error, deleteError?: Error }} [options]
 */
function fakeRegistryClient(options = {}) {
  /** @type {Record<string, unknown>[]} */
  const reads = []
  /** @type {Record<string, unknown>[]} */
  const deletes = []
  const client = {
    /** @param {Record<string, unknown>} input */
    async readImageConfiguration(input) {
      reads.push(input)
      if (options.readError) throw options.readError
      return {
        imageConfig: options.imageConfig ?? {
          architecture: 'amd64',
          os: 'linux',
          config: { Env: ['PATH=/usr/bin'], Labels: {} },
          history: [],
        },
        manifest: { schemaVersion: 2, config: { digest: DIGEST } },
        configDigest: DIGEST,
        manifestDigest: DIGEST,
      }
    },
    /** @param {Record<string, unknown>} input */
    async deleteCandidateTag(input) {
      deletes.push(input)
      if (options.deleteError) throw options.deleteError
      return options.deleteResult === undefined ? 'tag' : options.deleteResult
    },
  }
  return { client, reads, deletes }
}

test('the daemon argv is the exact hardened rootless boundary', () => {
  const spec = createBuildKitDaemonSpec({
    claim: buildClaim(),
    image: DEFAULT_BUILDKIT_IMAGE,
    runtime: null,
    networkName: NETWORK,
    dnsServers: ['1.1.1.1', '8.8.8.8'],
  })
  const args = buildKitDaemonRunArguments(spec)
  assert.deepEqual(args, [
    'run',
    '--detach',
    `--name=${CONTAINER}`,
    '--label',
    'openflare.component=image-buildkit',
    '--label',
    `openflare.build=${BUILD_ID}`,
    '--label',
    'openflare.runner=build-runner-test',
    `--network=${NETWORK}`,
    '--dns=1.1.1.1',
    '--dns=8.8.8.8',
    '--user=1000:1000',
    '--read-only',
    '--cap-drop=ALL',
    '--cap-add=SETUID',
    '--cap-add=SETGID',
    '--security-opt=seccomp=unconfined',
    '--security-opt=apparmor=unconfined',
    '--security-opt=systempaths=unconfined',
    '--pids-limit=512',
    '--memory=2g',
    '--cpus=2',
    '--log-driver=json-file',
    '--log-opt=max-size=2m',
    '--log-opt=max-file=1',
    '--stop-timeout=5',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    '--tmpfs=/run/user/1000:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000',
    '--tmpfs=/home/user/.local/tmp:rw,noexec,nosuid,nodev,size=256m,mode=0700,uid=1000,gid=1000',
    '--tmpfs=/home/user/.local/share/buildkit:rw,exec,nosuid,nodev,size=10240m,mode=0700,uid=1000,gid=1000',
    DEFAULT_BUILDKIT_IMAGE,
  ])
  const serialized = args.join('\n')
  for (const forbidden of [
    '--privileged',
    '/var/run/docker.sock',
    '--mount',
    '--volume',
    'no-new-privileges',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `daemon argv contains ${forbidden}`)
  }
})

test('the daemon pins the registry host and mounts only the registry CA file read-only', () => {
  const spec = createBuildKitDaemonSpec({
    claim: buildClaim(),
    image: DEFAULT_BUILDKIT_IMAGE,
    runtime: null,
    networkName: NETWORK,
    dnsServers: ['1.1.1.1'],
    registryEndpoint: { hostname: 'registry.example.test', port: 5000, addresses: ['172.31.42.9'] },
    registryCaFile: '/run/secrets/build-registry-ca.pem',
  })
  const args = buildKitDaemonRunArguments(spec)
  assert.ok(args.includes('--add-host=registry.example.test:172.31.42.9'))
  assert.ok(args.includes(`--env=SSL_CERT_FILE=${REGISTRY_CA_TARGET}`))
  assert.ok(
    args.includes(
      `--mount=type=bind,src=/run/secrets/build-registry-ca.pem,dst=${REGISTRY_CA_TARGET},readonly`
    )
  )
  // The CA mount stays the only extra mount, and the invariant accepts it.
  assert.equal(spec.mounts.length, 1)
  assertBuildKitDaemonSpecIsolated(spec)

  // A writable CA mount, a missing env pin, or any other mount target fails closed.
  assert.throws(
    () =>
      assertBuildKitDaemonSpecIsolated({
        ...spec,
        mounts: [
          {
            type: 'bind',
            source: '/run/secrets/build-registry-ca.pem',
            target: REGISTRY_CA_TARGET,
          },
        ],
      }),
    /host mounts/
  )
  assert.throws(() => assertBuildKitDaemonSpecIsolated({ ...spec, env: {} }), /host mounts/)
  assert.throws(
    () =>
      assertBuildKitDaemonSpecIsolated({
        ...spec,
        mounts: [
          {
            type: 'bind',
            source: '/run/secrets/build-registry-ca.pem',
            target: REGISTRY_CA_TARGET,
            readOnly: true,
          },
          { type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' },
        ],
      }),
    /host mounts/
  )
  assert.throws(
    () =>
      assertBuildKitDaemonSpecIsolated({
        ...spec,
        addHosts: [{ hostname: 'bad host', address: '172.31.42.9' }],
      }),
    /add-host/
  )
  assert.throws(() => validateRegistryCaFile('relative/ca.pem'), /absolute path/)
  assert.throws(() => validateRegistryCaFile('/run/secrets/a,b.pem'), /absolute path/)
})

test('runsc keeps only the seccomp relaxation rootlesskit needs and the rest of the boundary', () => {
  const spec = createBuildKitDaemonSpec({
    claim: buildClaim(),
    image: DEFAULT_BUILDKIT_IMAGE,
    runtime: 'runsc',
    networkName: NETWORK,
    dnsServers: ['1.1.1.1'],
  })
  const args = buildKitDaemonRunArguments(spec)
  assert.ok(args.includes('--runtime=runsc'))
  // rootlesskit cannot create its user namespace under the engine's default
  // seccomp profile, inside gVisor too.
  assert.ok(args.includes('--security-opt=seccomp=unconfined'))
  for (const relaxation of ['apparmor=unconfined', 'systempaths=unconfined']) {
    assert.equal(args.join('\n').includes(relaxation), false)
  }
  assert.ok(args.includes('--user=1000:1000'))
  assert.ok(args.includes('--read-only'))
  assert.ok(args.includes('--cap-drop=ALL'))
})

test('the sandbox invariant check fails closed on root users, mounts and credential-shaped env', () => {
  const base = createBuildKitDaemonSpec({
    claim: buildClaim(),
    image: DEFAULT_BUILDKIT_IMAGE,
    runtime: null,
    networkName: NETWORK,
    dnsServers: ['1.1.1.1'],
  })
  assert.throws(
    () => assertBuildKitDaemonSpecIsolated({ ...base, networkName: 'bridge' }),
    /runner-owned build network/
  )
  assert.throws(
    () => assertBuildKitDaemonSpecIsolated({ ...base, networkName: `${NETWORK}`, dnsServers: [] }),
    /public resolvers/
  )
  assert.throws(
    () => assertBuildKitDaemonSpecIsolated({ ...base, user: '0:0' }),
    /numeric non-root/
  )
  assert.throws(
    () => assertBuildKitDaemonSpecIsolated({ ...base, user: 'user' }),
    /numeric non-root/
  )
  assert.throws(
    () =>
      assertBuildKitDaemonSpecIsolated(
        /** @type {Parameters<typeof assertBuildKitDaemonSpecIsolated>[0]} */ (
          /** @type {unknown} */ ({
            ...base,
            mounts: [{ source: '/var/run/docker.sock' }],
          })
        )
      ),
    /host mounts/
  )
  assert.throws(
    () =>
      assertBuildKitDaemonSpecIsolated({
        ...base,
        env: { NPM_TOKEN: 'x' },
      }),
    /credential-shaped key/
  )
  assert.throws(
    () =>
      assertBuildKitDaemonSpecIsolated({
        ...base,
        env: { OF_R2_ACCESS_KEY: 'x' },
      }),
    /credential-shaped key/
  )
  assert.throws(
    () =>
      assertBuildKitDaemonSpecIsolated({
        ...base,
        env: { APP_KEY: 'x' },
      }),
    /credential-shaped key/
  )
  assert.throws(
    () =>
      assertBuildKitDaemonSpecIsolated({
        ...base,
        env: { NOTE: 'uses gh' + 'p_' + 'a'.repeat(30) },
      }),
    /credential-shaped material/
  )
  assert.throws(
    () =>
      assertBuildKitDaemonSpecIsolated({
        ...base,
        image: 'moby/buildkit:latest',
      }),
    /digest-pinned/
  )
})

test('the image reference must be immutable and digest-pinned', () => {
  assert.equal(validateBuildKitImage(DEFAULT_BUILDKIT_IMAGE), DEFAULT_BUILDKIT_IMAGE)
  assert.throws(() => validateBuildKitImage('moby/buildkit:v0.35.1-rootless'), /digest-pinned/)
  assert.throws(() => validateBuildKitImage('moby/buildkit@sha256:xyz'), /digest is invalid/)
  assert.throws(() => validateBuildKitImage('bad ref@sha256:' + 'a'.repeat(64)), /digest-pinned/)
})

test('the rootless image config check fails closed on rootful or foreign images', () => {
  assert.deepEqual(parseRootlessImageConfig(ROOTLESS_CONFIG), {
    user: '1000:1000',
    entrypoint: ['rootlesskit', 'buildkitd'],
  })
  assert.throws(
    () => parseRootlessImageConfig(JSON.stringify({ User: '', Entrypoint: ['buildkitd'] })),
    /numeric non-root/
  )
  assert.throws(
    () =>
      parseRootlessImageConfig(JSON.stringify({ User: '1000:1000', Entrypoint: ['buildkitd'] })),
    /rootlesskit buildkitd/
  )
  assert.throws(() => parseRootlessImageConfig('not json'), /inspect output is invalid/)
})

test('runsc detection only trusts an exact runtime key', () => {
  assert.equal(hasRunscRuntime('{"runsc":{"path":"runsc"}}'), true)
  assert.equal(hasRunscRuntime('{"runc":{"path":"runc"}}'), false)
  assert.equal(hasRunscRuntime('garbage'), false)
})

test('buildctl argv is exact, carries no secret value and separates the two passes', () => {
  const repoDir = '/tmp/ofbk-workspace/repo'
  const secretFiles = [{ id: 'NPM_TOKEN', path: '/tmp/ofbk-workspace/build-secrets/NPM_TOKEN' }]
  const shared = {
    claim: buildClaim(),
    repoDir,
    containerName: CONTAINER,
    secretFiles,
  }
  const build = buildctlBuildArguments({ ...shared, metadataFile: null, output: 'cacheonly' })
  assert.deepEqual(build, [
    '--addr',
    `docker-container://${CONTAINER}`,
    '--timeout',
    '10',
    '--wait',
    'build',
    '--progress',
    'plain',
    '--frontend',
    'dockerfile.v0',
    '--local',
    `context=${repoDir}`,
    '--local',
    `dockerfile=${repoDir}`,
    '--opt',
    'filename=Dockerfile',
    '--opt',
    'build-arg:NODE_ENV=production',
    '--secret',
    'id=NPM_TOKEN,src=/tmp/ofbk-workspace/build-secrets/NPM_TOKEN',
  ])
  // The cache-building pass must not export, so the push pass is the sole
  // invocation that can publish anything.
  assert.equal(build.includes('--output'), false)

  const push = buildctlBuildArguments({
    ...shared,
    metadataFile: '/tmp/ofbk-workspace/artifact/buildkit-metadata.json',
    output: 'image',
  })
  assert.deepEqual(push.slice(-4), [
    '--metadata-file',
    '/tmp/ofbk-workspace/artifact/buildkit-metadata.json',
    '--output',
    `type=image,name=${IMAGE_NAME},push=true`,
  ])
  assert.equal(push.join('\n').includes(BUILD_SECRET), false)
  assert.equal(push.join('\n').includes(PUSH_PASSWORD), false)
})

test('buildctl refuses an image name that could inject exporter attributes', () => {
  const claim = buildClaim()
  claim.push = { ...claim.push, repository: 'team-a/api,registry.insecure=true' }
  assert.throws(
    () =>
      buildctlBuildArguments({
        claim,
        repoDir: '/tmp/ofbk-workspace/repo',
        containerName: CONTAINER,
        secretFiles: [],
        metadataFile: null,
        output: 'image',
      }),
    (error) => error instanceof Error && 'code' in error && error.code === 'PLANE_JOB_INVALID'
  )
})

test('build metadata parsing requires the exact sha256 digest and image name', () => {
  assert.equal(
    parseBuildMetadataDigest(
      JSON.stringify({ 'containerimage.digest': DIGEST, 'image.name': IMAGE_NAME }),
      IMAGE_NAME
    ),
    DIGEST
  )
  assert.throws(
    () =>
      parseBuildMetadataDigest(
        JSON.stringify({ 'containerimage.digest': 'sha256:short' }),
        IMAGE_NAME
      ),
    /sha256 image digest/
  )
  assert.throws(
    () =>
      parseBuildMetadataDigest(
        JSON.stringify({ 'containerimage.digest': DIGEST, 'image.name': 'evil.example.test/x' }),
        IMAGE_NAME
      ),
    /unexpected image name/
  )
  assert.throws(() => parseBuildMetadataDigest('nope', IMAGE_NAME), /not valid JSON/)
})

test('secret files are written with mode 0600 in a 0700 directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofbk-secrets-'))
  try {
    const directory = join(root, 'build-secrets')
    const files = await writeBuildSecretFiles(directory, [
      { name: 'NPM_TOKEN', secret: true, value: BUILD_SECRET },
      { name: 'PUBLIC_FLAG', secret: false, value: 'visible' },
      { name: 'ALPHA_KEY', secret: true, value: 'alpha-secret-value' },
    ])
    // Every entry travels the same protected channel; ordering is stable.
    assert.deepEqual(
      files.map((file) => file.id),
      ['ALPHA_KEY', 'NPM_TOKEN', 'PUBLIC_FLAG']
    )
    assert.equal((await stat(directory)).mode & 0o777, 0o700)
    for (const file of files) {
      assert.equal((await stat(file.path)).mode & 0o777, 0o600)
    }
    assert.equal(await readFile(join(directory, 'NPM_TOKEN'), 'utf8'), BUILD_SECRET)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the effective Dockerfile is capped before reading and must be valid UTF-8', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofbk-dockerfile-'))
  try {
    const oversized = join(root, 'big')
    await mkdir(oversized, { recursive: true })
    const oversizedFile = join(oversized, 'Dockerfile')
    await writeFile(oversizedFile, Buffer.alloc(EFFECTIVE_DOCKERFILE_BYTES + 1, 65))
    await chmod(oversizedFile, 0)
    await assert.rejects(
      () => readEffectiveDockerfile(oversized, 'Dockerfile'),
      (error) =>
        isRunnerError(error, 'BUILD_LIMIT_EXCEEDED') &&
        error.metadata.dockerfileBytes === EFFECTIVE_DOCKERFILE_BYTES + 1
    )
    const invalid = join(root, 'invalid')
    await mkdir(invalid, { recursive: true })
    await writeFile(join(invalid, 'Dockerfile'), Buffer.from([0xff, 0xfe, 0x00, 0x80]))
    await assert.rejects(
      () => readEffectiveDockerfile(invalid, 'Dockerfile'),
      (error) => isRunnerError(error, 'BUILD_INPUT_INVALID')
    )
    const valid = join(root, 'valid')
    await mkdir(valid, { recursive: true })
    await writeFile(join(valid, 'Dockerfile'), 'FROM scratch\n')
    assert.equal(await readEffectiveDockerfile(valid, 'Dockerfile'), 'FROM scratch\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the effective Dockerfile follows an in-root symlink but must be a file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofbk-dockerfile-type-'))
  try {
    const linked = join(root, 'linked')
    await mkdir(linked, { recursive: true })
    await writeFile(join(linked, 'real'), 'FROM scratch\n')
    await symlink('real', join(linked, 'Dockerfile'))
    assert.equal(await readEffectiveDockerfile(linked, 'Dockerfile'), 'FROM scratch\n')

    const bigLink = join(root, 'big-link')
    await mkdir(bigLink, { recursive: true })
    await writeFile(join(bigLink, 'real'), Buffer.alloc(EFFECTIVE_DOCKERFILE_BYTES + 1, 65))
    await symlink('real', join(bigLink, 'Dockerfile'))
    await assert.rejects(
      () => readEffectiveDockerfile(bigLink, 'Dockerfile'),
      (error) =>
        isRunnerError(error, 'BUILD_LIMIT_EXCEEDED') &&
        error.metadata.dockerfileBytes === EFFECTIVE_DOCKERFILE_BYTES + 1
    )

    const directory = join(root, 'directory')
    await mkdir(join(directory, 'Dockerfile'), { recursive: true })
    await assert.rejects(
      () => readEffectiveDockerfile(directory, 'Dockerfile'),
      (error) => isRunnerError(error, 'BUILD_INPUT_INVALID') && /regular file/.test(error.message)
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a successful build uses the exact process sequence and cleans every secret artifact', async () => {
  const { rootDir, workspace, cleanup } = await fixture()
  /** @type {string[]} */
  const events = []
  /** @type {{
   *   secretModes: Record<string, number>,
   *   authConfig: { auths: Record<string, { auth?: string }> } | null,
   *   authMode: number | null,
   *   secretDirMode: number | null,
   * }} */
  const observed = { secretModes: {}, authConfig: null, authMode: null, secretDirMode: null }
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'buildctl' && !args.includes('--output')) {
      const secretDir = join(rootDir, 'build-secrets')
      const authDir = join(rootDir, 'registry-auth')
      observed.secretDirMode = (await stat(secretDir)).mode & 0o777
      observed.secretModes.NPM_TOKEN = (await stat(join(secretDir, 'NPM_TOKEN'))).mode & 0o777
      observed.authMode = (await stat(join(authDir, 'config.json'))).mode & 0o777
      observed.authConfig = JSON.parse(await readFile(join(authDir, 'config.json'), 'utf8'))
    }
    return undefined
  })
  try {
    const result = await executor(processes).execute(
      executeInput({
        processes,
        workspace,
        events,
      })
    )

    assert.deepEqual(result, {
      outcome: 'succeeded',
      digest: DIGEST,
      image: IMAGE_NAME,
      effectiveDockerfile: 'FROM scratch\nCOPY . /\n',
    })

    const sequence = processes.calls.map((call) => {
      if (call.command === 'buildctl') return 'buildctl build'
      if (call.command === 'docker' && call.args[0] === 'network') {
        return `docker network ${call.args[1]}`
      }
      return `${call.command} ${call.args[0]}`
    })
    assert.deepEqual(sequence, [
      'docker image',
      'docker rm',
      'docker rm',
      'docker network rm',
      'docker network create',
      'docker network inspect',
      'docker run',
      'docker rm',
      'docker run',
      'docker exec',
      'docker exec',
      'buildctl build',
      'buildctl build',
      'docker rm',
      'docker rm',
      'docker network rm',
    ])

    // The daemon pre-clean and final cleanup target the fixed per-build name.
    assert.deepEqual(processes.calls[1].args, ['rm', '--force', CONTAINER])
    assert.deepEqual(processes.calls[13].args, ['rm', '--force', CONTAINER])
    assert.deepEqual(processes.calls[14].args, ['rm', '--force', HOLDER])
    assert.deepEqual(processes.calls[15].args, ['network', 'rm', NETWORK])

    // The daemon argv is the hardened boundary on the runner-owned bridge.
    const runArgs = processes.calls[6].args
    assert.ok(runArgs.includes('--read-only'))
    assert.ok(runArgs.includes('--user=1000:1000'))
    assert.ok(runArgs.includes(`--network=${NETWORK}`))
    assert.ok(runArgs.includes('--dns=1.1.1.1'))
    assert.equal(runArgs[runArgs.length - 1], DEFAULT_BUILDKIT_IMAGE)

    // The holder joins the daemon namespace before the policy is installed.
    const holderArgs = processes.calls[8].args
    assert.ok(holderArgs.includes(`--network=container:${CONTAINER}`))
    assert.ok(holderArgs.includes('--cap-add=NET_ADMIN'))

    // Both buildctl passes connect through the per-build container helper.
    for (const index of [11, 12]) {
      const args = processes.calls[index].args
      assert.equal(args[0], '--addr')
      assert.equal(args[1], `docker-container://${CONTAINER}`)
    }
    assert.equal(processes.calls[11].args.includes('--output'), false)
    assert.ok(processes.calls[12].args.includes('--output'))
    assert.equal(
      processes.calls[11].args[processes.calls[11].args.indexOf('--progress') + 1],
      'rawjson'
    )
    assert.equal(
      processes.calls[12].args[processes.calls[12].args.indexOf('--progress') + 1],
      'plain'
    )

    // PUSHING is entered exactly at the boundary between the two passes.
    assert.deepEqual(events, ['record:build', 'phase:PUSHING', 'record:push'])

    // No secret or push credential ever reaches argv or the process environment.
    for (const call of processes.calls) {
      const argvText = call.args.join('\n')
      const envText = Object.entries(call.options.env ?? {})
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')
      for (const secret of [BUILD_SECRET, PUSH_PASSWORD]) {
        assert.equal(argvText.includes(secret), false, `${call.command} argv leaked a secret`)
        assert.equal(envText.includes(secret), false, `${call.command} env leaked a secret`)
      }
      // The runner/plane environment is not inherited wholesale.
      assert.equal(Object.keys(call.options.env ?? {}).includes('BUILD_RUNNER_TOKEN'), false)
    }
    // The per-build docker config is the only credential source and lives outside the context.
    for (const call of processes.calls) {
      assert.equal((call.options.env ?? {}).DOCKER_CONFIG, join(rootDir, 'registry-auth'))
    }

    // While the build ran, secret artifacts existed with exact restrictive modes.
    assert.equal(observed.secretDirMode, 0o700)
    assert.equal(observed.secretModes.NPM_TOKEN, 0o600)
    assert.equal(observed.authMode, 0o600)
    assert.ok(observed.authConfig)
    assert.equal(
      observed.authConfig.auths['registry.example.test'].auth,
      Buffer.from(`builder:${PUSH_PASSWORD}`, 'utf8').toString('base64')
    )
    // The secret file is outside the build context.
    assert.equal(join(rootDir, 'build-secrets', 'NPM_TOKEN').startsWith(workspace.repoDir), false)

    // Every secret artifact is removed after the success path.
    await assert.rejects(() => stat(join(rootDir, 'build-secrets')))
    await assert.rejects(() => stat(join(rootDir, 'registry-auth')))
  } finally {
    await cleanup()
  }
})

test('the build network installs and verifies the egress ruleset before any build', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses()
  try {
    await executor(processes).execute(executeInput({ processes, workspace }))
    const install = processes.calls.find(
      (call) => call.command === 'docker' && call.args[0] === 'exec' && call.args.includes('-i')
    )
    assert.ok(install, 'nftables install command missing')
    assert.deepEqual(install.args, ['exec', '-i', HOLDER, 'nft', '-f', '-'])
    assert.ok(install.options.stdin)
    assert.match(install.options.stdin, /table inet openflare_build/)
    assert.match(install.options.stdin, /policy drop/)
    assert.match(install.options.stdin, /ip daddr 127\.0\.0\.11 accept/)
    assert.match(install.options.stdin, /169\.254\.169\.254/)
    assert.match(install.options.stdin, /fd00:ec2::254/)
    assert.match(install.options.stdin, /198\.51\.100\.1\/32/)
    const verify = processes.calls.find(
      (call) => call.command === 'docker' && call.args[0] === 'exec' && call.args.includes('list')
    )
    assert.ok(verify, 'nftables readback command missing')
    assert.deepEqual(verify.args, [
      'exec',
      HOLDER,
      'nft',
      'list',
      'table',
      'inet',
      'openflare_build',
    ])
  } finally {
    await cleanup()
  }
})

test('the installed ruleset allows only the resolved registry endpoint and unresolvable registries fail closed', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses()
  try {
    // The default test resolver pins registry.example.test to 203.0.113.10
    // on the claim's default port.
    await executor(processes).execute(executeInput({ processes, workspace }))
    const install = processes.calls.find(
      (call) => call.command === 'docker' && call.args[0] === 'exec' && call.args.includes('-i')
    )
    assert.ok(install?.options.stdin?.includes('tcp dport 443 ip daddr 203.0.113.10 accept'))
    const daemonRun = processes.calls.find(
      (call) =>
        call.command === 'docker' &&
        call.args[0] === 'run' &&
        call.args.some((arg) => arg.startsWith('--add-host='))
    )
    assert.ok(daemonRun?.args.includes('--add-host=registry.example.test:203.0.113.10'))
  } finally {
    await cleanup()
  }

  // Resolution failure and a loopback answer both fail closed before any
  // daemon, network or buildctl command runs.
  for (const resolveHost of [
    async () => {
      throw new Error('ENOTFOUND')
    },
    async () => ['127.0.0.1'],
    async () => ['169.254.169.254'],
    async () => [],
  ]) {
    const fixture2 = await fixture()
    const failing = fakeProcesses()
    try {
      await assert.rejects(
        () =>
          executor(failing, { resolveHost }).execute(
            executeInput({ processes: failing, workspace: fixture2.workspace })
          ),
        (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED')
      )
      assert.equal(
        failing.calls.some((call) => call.args[0] === 'run' || call.command === 'buildctl'),
        false,
        'no daemon or build may start on an unproven registry endpoint'
      )
    } finally {
      await fixture2.cleanup()
    }
  }
})

/**
 * Fake Docker answers for a build registry running as a labelled container on
 * the runner's host: its address on the compose network is what the runner
 * resolves, and `network connect` gives it a second address on the bridge.
 *
 * @param {{ ids?: string[], composeAddress?: string, bridgeAddress?: string, removeFailsOnce?: boolean }} [options]
 */
function localRegistryDocker(options = {}) {
  const ids = options.ids ?? ['b'.repeat(64)]
  const composeAddress = options.composeAddress ?? '172.22.0.2'
  const bridgeAddress = options.bridgeAddress ?? '10.89.0.3'
  let attached = false
  let removeFailures = options.removeFailsOnce === false ? 0 : 1
  /** @param {string} command @param {readonly string[]} args */
  return async (command, args) => {
    if (command !== 'docker') return undefined
    if (args[0] === 'ps' && args.includes('label=openflare.build-registry=true')) {
      return processResult({ stdout: ids.map((id) => `${id}\n`).join('') })
    }
    if (args[0] === 'inspect' && args[2] === '{{.Id}} {{json .NetworkSettings.Networks}}') {
      return processResult({
        stdout: args
          .slice(3)
          .map((id) => {
            /** @type {Record<string, { IPAddress: string, GlobalIPv6Address: string }>} */
            const networks = {
              openflare_builds: { IPAddress: composeAddress, GlobalIPv6Address: '' },
            }
            if (attached) networks[NETWORK] = { IPAddress: bridgeAddress, GlobalIPv6Address: '' }
            return `${id} ${JSON.stringify(networks)}\n`
          })
          .join(''),
      })
    }
    if (args[0] === 'network' && args[1] === 'connect') {
      attached = true
      return processResult()
    }
    if (args[0] === 'network' && args[1] === 'rm' && attached && removeFailures > 0) {
      removeFailures -= 1
      return processResult({
        code: 1,
        stderr: `Error response from daemon: error while removing network: network ${NETWORK} has active endpoints`,
      })
    }
    if (args[0] === 'network' && args[1] === 'inspect' && args[3]?.includes('.Containers')) {
      return processResult({ stdout: attached ? `${ids[0]}\n` : '' })
    }
    if (args[0] === 'network' && args[1] === 'disconnect') {
      attached = false
      return processResult()
    }
    return undefined
  }
}

test('a registry container on the runner host is attached to the build bridge instead of dialled across bridges', async () => {
  const { workspace, cleanup } = await fixture()
  const registryId = 'b'.repeat(64)
  const processes = fakeProcesses(localRegistryDocker())
  try {
    await executor(processes, { resolveHost: async () => ['172.22.0.2'] }).execute(
      executeInput({ processes, workspace })
    )
    const kinds = processes.calls.map((call) => call.args.slice(0, 2).join(' '))
    const create = processes.calls.find((call) => call.args[1] === 'create')
    // The bridge lets its two peers talk; the daemon's egress chain still
    // limits them to the registry port.
    assert.ok(create?.args.includes('com.docker.network.bridge.enable_icc=true'))
    const connectIndex = processes.calls.findIndex(
      (call) => call.args[0] === 'network' && call.args[1] === 'connect'
    )
    assert.deepEqual(processes.calls[connectIndex].args, [
      'network',
      'connect',
      NETWORK,
      registryId,
    ])
    assert.ok(connectIndex > kinds.indexOf('network create'))
    const daemonRun = processes.calls.find(
      (call) => call.args[0] === 'run' && call.args.some((arg) => arg.startsWith('--add-host='))
    )
    assert.ok(processes.calls.indexOf(/** @type {any} */ (daemonRun)) > connectIndex)
    // The daemon dials the registry's address on its own bridge, never the
    // compose-network address that Linux Docker would drop.
    assert.ok(daemonRun?.args.includes('--add-host=registry.example.test:10.89.0.3'))
    assert.equal(daemonRun?.args.includes('--add-host=registry.example.test:172.22.0.2'), false)
    const install = processes.calls.find(
      (call) => call.args[0] === 'exec' && call.args.includes('-i')
    )
    assert.ok(install?.options.stdin?.includes('tcp dport 443 ip daddr 10.89.0.3 accept'))
    assert.equal(install?.options.stdin?.includes('172.22.0.2'), false)
    // Cleanup detaches the registry, then removes the bridge.
    const tail = processes.calls.slice(-4).map((call) => `${call.args[0]} ${call.args[1]}`)
    assert.deepEqual(tail, ['network rm', 'network inspect', 'network disconnect', 'network rm'])
    assert.deepEqual(processes.calls.at(-2)?.args, [
      'network',
      'disconnect',
      '--force',
      NETWORK,
      registryId,
    ])
  } finally {
    await cleanup()
  }
})

test('a labelled container at another address leaves a registry dialled as before', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(localRegistryDocker({ composeAddress: '172.22.0.9' }))
  try {
    await executor(processes, { resolveHost: async () => ['172.22.0.2'] }).execute(
      executeInput({ processes, workspace })
    )
    assert.equal(
      processes.calls.some((call) => call.args[0] === 'network' && call.args[1] === 'connect'),
      false
    )
    const create = processes.calls.find((call) => call.args[1] === 'create')
    assert.ok(create?.args.includes('com.docker.network.bridge.enable_icc=false'))
    const daemonRun = processes.calls.find(
      (call) => call.args[0] === 'run' && call.args.some((arg) => arg.startsWith('--add-host='))
    )
    assert.ok(daemonRun?.args.includes('--add-host=registry.example.test:172.22.0.2'))
  } finally {
    await cleanup()
  }
})

test('a public registry address never queries Docker for a local registry', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(localRegistryDocker())
  try {
    await executor(processes).execute(executeInput({ processes, workspace }))
    assert.equal(
      processes.calls.some((call) => call.args.includes('label=openflare.build-registry=true')),
      false
    )
  } finally {
    await cleanup()
  }
})

test('an ambiguous or unreadable local registry fails closed before any daemon starts', async () => {
  for (const override of [
    localRegistryDocker({ ids: ['b'.repeat(64), 'c'.repeat(64)] }),
    /** @param {string} command @param {readonly string[]} args */
    async (command, args) =>
      command === 'docker' &&
      args[0] === 'ps' &&
      args.includes('label=openflare.build-registry=true')
        ? processResult({ code: 1, stderr: 'permission denied' })
        : undefined,
    /** @param {string} command @param {readonly string[]} args */
    async (command, args) => {
      if (command !== 'docker') return undefined
      if (args[0] === 'ps' && args.includes('label=openflare.build-registry=true')) {
        return processResult({ stdout: `${'b'.repeat(64)}\n` })
      }
      if (args[2] === '{{.Id}} {{json .NetworkSettings.Networks}}') {
        return processResult({ stdout: 'not-an-id {}\n' })
      }
      return undefined
    },
  ]) {
    const { workspace, cleanup } = await fixture()
    const processes = fakeProcesses(override)
    try {
      await assert.rejects(
        () =>
          executor(processes, { resolveHost: async () => ['172.22.0.2'] }).execute(
            executeInput({ processes, workspace })
          ),
        (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED')
      )
      assert.equal(
        processes.calls.some((call) => call.args[0] === 'run' || call.command === 'buildctl'),
        false
      )
    } finally {
      await cleanup()
    }
  }
})

test('buildctl receives the registry CA pin because it fetches the push token', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses()
  try {
    await executor(processes, { registryCaFile: '/run/secrets/build-registry-ca.pem' }).execute(
      executeInput({ processes, workspace })
    )
    const buildctlCalls = processes.calls.filter((call) => call.command === 'buildctl')
    assert.ok(buildctlCalls.length > 0)
    for (const call of buildctlCalls) {
      assert.equal(call.options.env?.SSL_CERT_FILE, '/run/secrets/build-registry-ca.pem')
    }
    // Docker CLI calls (daemon pull against public registries) stay on the
    // system bundle.
    for (const call of processes.calls.filter((call) => call.command === 'docker')) {
      assert.equal(call.options.env?.SSL_CERT_FILE, undefined)
    }
  } finally {
    await cleanup()
  }
})

test('a daemon that exits before the holder joins logs its redacted tail for operators only', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(async (command, args) => {
    if (command !== 'docker') return undefined
    if (args[0] === 'run' && args.includes('openflare.component=image-build-network-holder')) {
      return processResult({
        code: 125,
        stderr: 'cannot join network namespace of a non running container',
      })
    }
    if (args[0] === 'inspect' && String(args[2]).includes('.State.Status')) {
      return processResult({ stdout: 'exited exit=1 \n' })
    }
    if (args[0] === 'logs') {
      return processResult({ stderr: '[rootlesskit] newuidmap failed token=sekret-value' })
    }
    return undefined
  })
  /** @type {string[]} */
  const warnings = []
  const originalWarn = console.warn
  console.warn = (/** @type {unknown} */ message) => warnings.push(String(message))
  const redactor = {
    redact: (/** @type {unknown} */ input) =>
      String(input).replaceAll('sekret-value', '[redacted]'),
  }
  try {
    await assert.rejects(
      () => executor(processes, { redactor }).execute(executeInput({ processes, workspace })),
      (error) =>
        isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED') && !/rootlesskit/.test(error.message)
    )
    const line = warnings.find((message) => message.includes('stopped during startup'))
    assert.ok(line, JSON.stringify(warnings))
    assert.match(line, /exited exit=1/)
    assert.match(line, /newuidmap failed token=\[redacted\]/)
    assert.doesNotMatch(line, /sekret-value/)
  } finally {
    console.warn = originalWarn
    await cleanup()
  }
})

test('a failed rule installation fails the build closed before buildctl', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'exec' && args.includes('-i')) {
      return processResult({ code: 1, stderr: 'nft: permission denied' })
    }
    return undefined
  })
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED')
    )
    assert.equal(
      processes.calls.some((call) => call.command === 'buildctl'),
      false
    )
    assert.equal(
      processes.calls.some(
        (call) =>
          call.command === 'docker' &&
          call.args[0] === 'run' &&
          call.args.includes(`--name=${HOLDER}`)
      ),
      true
    )
    // Rollback removes the holder, the daemon and the network.
    assert.ok(processes.calls.some((call) => call.args.includes(HOLDER) && call.args[0] === 'rm'))
    assert.ok(
      processes.calls.some((call) => call.args.includes(CONTAINER) && call.args[0] === 'rm')
    )
    assert.ok(
      processes.calls.some(
        (call) => call.args[0] === 'network' && call.args[1] === 'rm' && call.args.includes(NETWORK)
      )
    )
  } finally {
    await cleanup()
  }
})

test('an empty ruleset readback fails the build closed', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'exec' && args.includes('list')) {
      return processResult({ stdout: 'table inet other { }\n' })
    }
    return undefined
  })
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) =>
        isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED') && /did not match/.test(error.message)
    )
    assert.equal(
      processes.calls.some((call) => call.command === 'buildctl'),
      false
    )
  } finally {
    await cleanup()
  }
})

test('the daemon receives only the configured public resolvers', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses()
  try {
    await executor(processes, {
      dnsServers: ['1.1.1.1', '2606:4700:4700::1111'],
    }).execute(executeInput({ processes, workspace }))
    const daemon = processes.calls.find(
      (call) =>
        call.command === 'docker' &&
        call.args[0] === 'run' &&
        call.args.includes(`--name=${CONTAINER}`)
    )
    assert.ok(daemon)
    assert.ok(daemon.args.includes('--dns=1.1.1.1'))
    assert.ok(daemon.args.includes('--dns=2606:4700:4700::1111'))
    assert.equal(
      daemon.args.some((arg) => arg.startsWith('--dns=127.') || arg.startsWith('--dns=10.')),
      false
    )
  } finally {
    await cleanup()
  }
})

test('the holder image falls back to the running runner image and fails closed', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses()
  try {
    await executor(processes, { networkImage: null }).execute(
      executeInput({ processes, workspace })
    )
    const inspect = processes.calls.find(
      (call) => call.command === 'docker' && call.args[0] === 'inspect'
    )
    assert.ok(inspect)
    const holder = processes.calls.find(
      (call) =>
        call.command === 'docker' &&
        call.args[0] === 'run' &&
        call.args.includes(`--name=${HOLDER}`)
    )
    assert.ok(holder)
    assert.equal(holder.args[holder.args.length - 1], 'infinity')
    assert.equal(holder.args[holder.args.length - 2], `sha256:${'a'.repeat(64)}`)
  } finally {
    await cleanup()
  }

  const failing = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'inspect') {
      return processResult({ code: 1, stderr: 'no such object' })
    }
    return undefined
  })
  const second = await fixture()
  try {
    await assert.rejects(
      () =>
        executor(failing, { networkImage: null }).execute(
          executeInput({ processes: failing, workspace: second.workspace })
        ),
      (error) => isRunnerError(error, 'BUILD_NETWORK_POLICY_FAILED')
    )
  } finally {
    await second.cleanup()
  }
})

test('runsc is detected and applied when the host offers it', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'info') {
      return processResult({ stdout: '{"runsc":{"path":"runsc"}}\n' })
    }
    return undefined
  })
  try {
    // runtime is left undefined so the executor probes the host.
    await executor(processes, { runtime: undefined }).execute(
      executeInput({ processes, workspace })
    )
    const infoIndex = processes.calls.findIndex(
      (call) => call.command === 'docker' && call.args[0] === 'info'
    )
    assert.notEqual(infoIndex, -1)
    const run = processes.calls.find(
      (call) =>
        call.command === 'docker' &&
        call.args[0] === 'run' &&
        call.args.includes(`--name=${CONTAINER}`)
    )
    assert.ok(run)
    assert.ok(run.args.includes('--runtime=runsc'))
    assert.ok(run.args.includes('--security-opt=seccomp=unconfined'))
    assert.equal(run.args.join('\n').includes('apparmor=unconfined'), false)
  } finally {
    await cleanup()
  }
})

test('BUILD_RUNNER_RUNTIME=runsc refuses to start a build daemon when dockerd lacks runsc', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'info') {
      return processResult({ stdout: '{"runc":{"path":"runc"}}\n' })
    }
    return undefined
  })
  try {
    await assert.rejects(
      () =>
        executor(processes, { runtime: 'runsc' }).execute(executeInput({ processes, workspace })),
      (error) =>
        isRunnerError(error, 'BUILD_INFRASTRUCTURE_FAILED') &&
        /BUILD_RUNNER_RUNTIME=runsc requires .*runsc/.test(error.message)
    )
    const startedDaemon = processes.calls.some(
      (call) => call.command === 'docker' && call.args[0] === 'run'
    )
    assert.equal(startedDaemon, false, 'no BuildKit daemon may start without runsc')
  } finally {
    await cleanup()
  }
})

test('BUILD_RUNNER_RUNTIME=auto warns once and runs the runc argument set without runsc', async () => {
  resetBuildKitRuntimeWarningForTests()
  const first = await fixture()
  const second = await fixture()
  /** @type {string[]} */
  const warnings = []
  const logger = {
    info: () => {},
    warn: (/** @type {string} */ message) => warnings.push(message),
    error: () => {},
  }
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'info') {
      return processResult({ stdout: '{"runc":{"path":"runc"}}\n' })
    }
    return undefined
  })
  try {
    await executor(processes, { runtime: 'auto', logger }).execute(
      executeInput({ processes, workspace: first.workspace })
    )
    // A second executor instance in the same process must not repeat the
    // fallback warning.
    await executor(processes, { runtime: 'auto', logger }).execute(
      executeInput({ processes, workspace: second.workspace })
    )
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /no runsc runtime/)
    assert.match(warnings[0], /falling back to runc/)
    const run = processes.calls.find(
      (call) =>
        call.command === 'docker' &&
        call.args[0] === 'run' &&
        call.args.includes(`--name=${CONTAINER}`)
    )
    assert.ok(run)
    assert.equal(run.args.includes('--runtime=runsc'), false)
    assert.ok(run.args.includes('--security-opt=apparmor=unconfined'))
    assert.ok(run.args.includes('--security-opt=systempaths=unconfined'))
  } finally {
    resetBuildKitRuntimeWarningForTests()
    await first.cleanup()
    await second.cleanup()
  }
})

test('BUILD_RUNNER_RUNTIME=runc is explicit and never probes dockerd', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses()
  try {
    await executor(processes, { runtime: 'runc' }).execute(executeInput({ processes, workspace }))
    const info = processes.calls.find(
      (call) => call.command === 'docker' && call.args[0] === 'info'
    )
    assert.equal(info, undefined)
    const run = processes.calls.find(
      (call) =>
        call.command === 'docker' &&
        call.args[0] === 'run' &&
        call.args.includes(`--name=${CONTAINER}`)
    )
    assert.ok(run)
    assert.equal(run.args.includes('--runtime=runsc'), false)
    assert.ok(run.args.includes('--security-opt=apparmor=unconfined'))
  } finally {
    await cleanup()
  }
})

test('a missing image is pulled once and re-inspected', async () => {
  const { workspace, cleanup } = await fixture()
  let inspected = 0
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'image') {
      inspected += 1
      if (inspected === 1) return processResult({ code: 1, stderr: 'No such image' })
    }
    return undefined
  })
  try {
    await executor(processes).execute(executeInput({ processes, workspace }))
    const kinds = processes.calls.map((call) => `${call.command} ${call.args[0]}`)
    assert.deepEqual(kinds.slice(0, 3), ['docker image', 'docker pull', 'docker image'])
    const pull = processes.calls[1]
    assert.deepEqual(pull.args, ['pull', DEFAULT_BUILDKIT_IMAGE])
  } finally {
    await cleanup()
  }
})

test('a rootful or foreign image fails closed before any container starts', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'image') {
      return processResult({ stdout: JSON.stringify({ User: '', Entrypoint: ['buildkitd'] }) })
    }
    return undefined
  })
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) =>
        isRunnerError(error, 'BUILD_SANDBOX_INVALID') && /numeric non-root/.test(error.message)
    )
    assert.equal(
      processes.calls.some((call) => call.args[0] === 'run' && call.command === 'docker'),
      false
    )
    assert.equal(
      processes.calls.some((call) => call.command === 'buildctl'),
      false
    )
  } finally {
    await cleanup()
  }
})

test('cancellation kills the build and still removes the container and secret files', async () => {
  const { rootDir, workspace, cleanup } = await fixture()
  const controller = new AbortController()
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'buildctl' && !args.includes('--output')) {
      controller.abort()
      return processResult({ aborted: true })
    }
    return undefined
  })
  try {
    await assert.rejects(
      () =>
        executor(processes).execute({
          ...executeInput({ processes, workspace }),
          signal: controller.signal,
          assertActive: () => {},
        }),
      (error) => isRunnerError(error, 'BUILD_ABORTED')
    )
    const kinds = processes.calls.map((call) => `${call.command} ${call.args[0]}`)
    // The forced removals run after the aborted build even though the signal is set.
    assert.deepEqual(kinds.slice(-3), ['docker rm', 'docker rm', 'docker network'])
    await assert.rejects(() => stat(join(rootDir, 'build-secrets')))
    await assert.rejects(() => stat(join(rootDir, 'registry-auth')))
  } finally {
    await cleanup()
  }
})

test('a wall-clock timeout is BUILD_TIMEOUT and cleans up the same way', async () => {
  const { rootDir, workspace, cleanup } = await fixture()
  const processes = fakeProcesses(async (command) => {
    if (command === 'buildctl') return processResult({ timedOut: true })
    return undefined
  })
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) => isRunnerError(error, 'BUILD_TIMEOUT')
    )
    const kinds = processes.calls.map((call) => `${call.command} ${call.args[0]}`)
    assert.deepEqual(kinds.slice(-3), ['docker rm', 'docker rm', 'docker network'])
    await assert.rejects(() => stat(join(rootDir, 'build-secrets')))
    await assert.rejects(() => stat(join(rootDir, 'registry-auth')))
  } finally {
    await cleanup()
  }
})

test('truncated output and resource-pressure failures are limit violations', async () => {
  /** @type {[import('openflare-runner-core').ProcessResult, string][]} */
  const cases = [
    [processResult({ outputTruncated: true }), 'output limit'],
    [processResult({ code: 1, stderr: 'write /layer.tar: no space left on device' }), 'disk limit'],
    [processResult({ code: 1, stderr: 'rpc error: shim error: OOM-killed' }), 'memory limit'],
  ]
  for (const [result, message] of cases) {
    const { workspace, cleanup } = await fixture()
    const processes = fakeProcesses(async (command) => {
      if (command === 'buildctl') return result
      return undefined
    })
    try {
      await assert.rejects(
        () => executor(processes).execute(executeInput({ processes, workspace })),
        (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED'),
        message
      )
    } finally {
      await cleanup()
    }
  }
})

test('a build failure is BUILD_FAILED and a push failure is BUILD_PUSH_FAILED', async () => {
  const { workspace, cleanup } = await fixture()
  let buildctlCalls = 0
  const processes = fakeProcesses(async (command) => {
    if (command === 'buildctl') {
      buildctlCalls += 1
      if (buildctlCalls === 2) return processResult({ code: 1, stderr: 'push denied' })
    }
    return undefined
  })
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) => isRunnerError(error, 'BUILD_PUSH_FAILED') && error.step === 'push'
    )
  } finally {
    await cleanup()
  }

  const second = await fixture()
  const failing = fakeProcesses(async (command) => {
    if (command === 'buildctl') return processResult({ code: 1, stderr: 'compile error' })
    return undefined
  })
  try {
    await assert.rejects(
      () =>
        executor(failing).execute(
          executeInput({ processes: failing, workspace: second.workspace })
        ),
      (error) => isRunnerError(error, 'BUILD_FAILED') && error.step === 'build'
    )
  } finally {
    await second.cleanup()
  }
})

test('a buildctl failure is summarised by its trailing error, not its first progress steps', async () => {
  const progress = Array.from(
    { length: 30 },
    (_, index) => `#${index + 1} [internal] load metadata for docker.io/library/node:22-alpine`
  ).join('\n')
  const reason =
    'error: failed to push registry.test:5443/team/app:v1: unexpected status 401 Unauthorized'
  assert.equal(buildctlFailureReason(`${progress}\n${reason}\n`), `${reason}\n`)
  assert.equal(
    buildctlFailureReason(`${progress}\n#31 ERROR: failed to copy: EOF\n------\n > exporting:\n`),
    '#31 ERROR: failed to copy: EOF\n------\n > exporting:\n'
  )
  const noErrorLine = buildctlFailureReason(`${progress}\nconnection reset by peer`)
  assert.ok(noErrorLine.endsWith('connection reset by peer'))
  assert.ok(noErrorLine.length <= 400)

  const { workspace, cleanup } = await fixture()
  let buildctlCalls = 0
  const processes = fakeProcesses(async (command) => {
    if (command === 'buildctl') {
      buildctlCalls += 1
      if (buildctlCalls === 2) {
        return processResult({ code: 1, stderr: `${progress}\n${reason}\n` })
      }
    }
    return undefined
  })
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) =>
        isRunnerError(error, 'BUILD_PUSH_FAILED') &&
        error.message.includes('unexpected status 401 Unauthorized') &&
        !error.message.includes('[internal] load metadata')
    )
  } finally {
    await cleanup()
  }
})

test('a missing or invalid digest in the metadata fails the build', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'buildctl') {
      const metadataIndex = args.indexOf('--metadata-file')
      if (metadataIndex !== -1) {
        await writeFile(args[metadataIndex + 1], JSON.stringify({ 'containerimage.digest': 'bad' }))
        return processResult()
      }
    }
    return undefined
  })
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) => isRunnerError(error, 'BUILD_RESULT_INVALID')
    )
  } finally {
    await cleanup()
  }
})

test('an uncleanable container fails even a successful build', async () => {
  const { workspace, cleanup } = await fixture()
  let removals = 0
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'rm' && args.includes(CONTAINER)) {
      removals += 1
      // The first daemon removal is the pre-clean; the second is cleanup.
      if (removals === 2) return processResult({ code: 1, stderr: 'driver error' })
    }
    return undefined
  })
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) =>
        isRunnerError(error, 'BUILD_CLEANUP_FAILED') && /buildkit-container/.test(error.message)
    )
  } finally {
    await cleanup()
  }
})

test('a stale container that cannot be removed blocks the build before it starts', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'rm' && args.includes(CONTAINER)) {
      return processResult({ code: 1, stderr: 'removal failed' })
    }
    return undefined
  })
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) =>
        isRunnerError(error, 'BUILD_INFRASTRUCTURE_FAILED') && /stale BuildKit/.test(error.message)
    )
    assert.equal(
      processes.calls.some(
        (call) =>
          call.command === 'docker' &&
          call.args[0] === 'run' &&
          call.args.includes(`--name=${CONTAINER}`)
      ),
      false
    )
  } finally {
    await cleanup()
  }
})

test('an oversized effective Dockerfile fails before any docker or buildctl process runs', async () => {
  const { rootDir, workspace, cleanup } = await fixture()
  await writeFile(
    join(workspace.repoDir, 'Dockerfile'),
    Buffer.alloc(EFFECTIVE_DOCKERFILE_BYTES + 1, 65)
  )
  const processes = fakeProcesses()
  try {
    await assert.rejects(
      () => executor(processes).execute(executeInput({ processes, workspace })),
      (error) => isRunnerError(error, 'BUILD_LIMIT_EXCEEDED')
    )
    assert.equal(
      processes.calls.some((call) => call.command === 'buildctl'),
      false
    )
    assert.equal(
      processes.calls.some((call) => call.command === 'docker' && call.args[0] === 'run'),
      false
    )
    await assert.rejects(() => stat(join(rootDir, 'build-secrets')))
  } finally {
    await cleanup()
  }
})

test('the container name derives only from the hex build id', () => {
  assert.equal(buildKitContainerName(BUILD_ID), CONTAINER)
  assert.match(buildKitContainerName(BUILD_ID), /^ofbk-[0-9a-f]{24}$/)
})

test('a generated Dockerfile is read from the private directory, not the context', () => {
  const repoDir = '/tmp/ofbk-workspace/repo'
  const dockerfileDir = '/tmp/ofbk-workspace/app-build'
  const args = buildctlBuildArguments({
    claim: buildClaim(),
    repoDir,
    dockerfileDir,
    dockerfilePath: 'Dockerfile',
    containerName: CONTAINER,
    secretFiles: [],
    metadataFile: null,
    output: 'cacheonly',
  })
  assert.equal(args[args.indexOf(`context=${repoDir}`) - 1], '--local')
  assert.equal(args[args.indexOf(`dockerfile=${dockerfileDir}`) - 1], '--local')
  assert.equal(args[args.indexOf('filename=Dockerfile') - 1], '--opt')
})

test('the executor reads the effective Dockerfile from the private directory', async () => {
  const { rootDir, workspace, cleanup } = await fixture()
  const privateDir = join(rootDir, 'app-build')
  await mkdir(privateDir)
  await writeFile(join(privateDir, 'Dockerfile'), 'FROM scratch\nRUN echo generated\n')
  try {
    const processes = fakeProcesses()
    const result = await executor(processes).execute(
      executeInput({
        processes,
        workspace,
        dockerfile: { directory: privateDir, filename: 'Dockerfile' },
      })
    )
    assert.equal(result.effectiveDockerfile, 'FROM scratch\nRUN echo generated\n')
    const build = processes.calls.find(
      (call) => call.command === 'buildctl' && !call.args.includes('--output')
    )
    assert.ok(build)
    assert.equal(build.args[build.args.indexOf(`dockerfile=${privateDir}`) - 1], '--local')
  } finally {
    await cleanup()
  }
})

test('startup reconciliation removes a crashed runner leftover and spares active builds', async () => {
  const orphanId = 'a'.repeat(64)
  const activeId = 'b'.repeat(64)
  const activeBuildId = 'bld_abcdef0123456789abcdef01'
  const processes = fakeProcesses(async (command, args) => {
    if (
      command === 'docker' &&
      args[0] === 'ps' &&
      args.includes('label=openflare.component=image-buildkit')
    ) {
      return processResult({
        stdout: `${orphanId}\t${BUILD_ID}\n${activeId}\t${activeBuildId}\n`,
      })
    }
    return undefined
  })

  const result = await executor(processes).sweepOrphanedDaemons({
    runnerId: 'build-runner-test',
    activeBuildIds: [activeBuildId],
  })

  assert.deepEqual(result, {
    listed: 2,
    removed: [orphanId],
    skipped: 1,
    failed: [],
    holders: { listed: 0, removed: [], skipped: 0, failed: [] },
    networks: { listed: 0, removed: [], skipped: 0, failed: [] },
  })
  const ps = processes.calls.find((call) => call.command === 'docker' && call.args[0] === 'ps')
  assert.ok(ps)
  assert.ok(ps.args.includes('label=openflare.component=image-buildkit'))
  assert.ok(ps.args.includes('label=openflare.runner=build-runner-test'))
  const removals = processes.calls.filter(
    (call) => call.command === 'docker' && call.args[0] === 'rm'
  )
  assert.deepEqual(
    removals.map((call) => call.args.at(-1)),
    [orphanId]
  )
  assert.equal(
    removals.some((call) => call.args.at(-1) === activeId),
    false
  )
})

test('startup reconciliation removes crashed holders and bridges after the daemons', async () => {
  const daemonId = 'a'.repeat(64)
  const holderId = 'b'.repeat(64)
  const networkId = 'c'.repeat(64)
  const processes = fakeProcesses(async (command, args) => {
    if (command !== 'docker') return undefined
    if (args[0] === 'ps' && args.includes('label=openflare.component=image-buildkit')) {
      return processResult({ stdout: `${daemonId}\t${BUILD_ID}\n` })
    }
    if (args[0] === 'ps' && args.includes('label=openflare.component=image-build-network-holder')) {
      return processResult({ stdout: `${holderId}\t${BUILD_ID}\n` })
    }
    if (args[0] === 'network' && args[1] === 'ls') {
      return processResult({ stdout: `${networkId}\t${BUILD_ID}\n` })
    }
    return undefined
  })

  const result = await executor(processes).sweepOrphanedDaemons({ runnerId: 'build-runner-test' })

  assert.deepEqual(result, {
    listed: 1,
    removed: [daemonId],
    skipped: 0,
    failed: [],
    holders: { listed: 1, removed: [holderId], skipped: 0, failed: [] },
    networks: { listed: 1, removed: [networkId], skipped: 0, failed: [] },
  })

  const holderList = processes.calls.find(
    (call) =>
      call.command === 'docker' &&
      call.args[0] === 'ps' &&
      call.args.includes('label=openflare.component=image-build-network-holder')
  )
  assert.ok(holderList)
  assert.ok(holderList.args.includes('label=openflare.runner=build-runner-test'))
  const networkList = processes.calls.find(
    (call) => call.command === 'docker' && call.args[0] === 'network' && call.args[1] === 'ls'
  )
  assert.ok(networkList)
  assert.ok(networkList.args.includes('label=openflare.component=image-build-network'))
  assert.ok(networkList.args.includes('label=openflare.runner=build-runner-test'))

  // Dependency order: the daemon goes first, then the holder, then its bridge.
  const removals = processes.calls
    .filter(
      (call) =>
        call.command === 'docker' &&
        (call.args[0] === 'rm' || (call.args[0] === 'network' && call.args[1] === 'rm'))
    )
    .map((call) => call.args.at(-1))
  assert.deepEqual(removals, [daemonId, holderId, networkId])
})

test('startup reconciliation spares holders and bridges of an active build', async () => {
  const activeBuildId = 'bld_abcdef0123456789abcdef01'
  const holderId = 'b'.repeat(64)
  const networkId = 'c'.repeat(64)
  const processes = fakeProcesses(async (command, args) => {
    if (command !== 'docker') return undefined
    if (args[0] === 'ps' && args.includes('label=openflare.component=image-build-network-holder')) {
      return processResult({ stdout: `${holderId}\t${activeBuildId}\n` })
    }
    if (args[0] === 'network' && args[1] === 'ls') {
      return processResult({ stdout: `${networkId}\t${activeBuildId}\n` })
    }
    return undefined
  })

  const result = await executor(processes).sweepOrphanedDaemons({
    runnerId: 'build-runner-test',
    activeBuildIds: [activeBuildId],
  })

  assert.deepEqual(result.holders, { listed: 1, removed: [], skipped: 1, failed: [] })
  assert.deepEqual(result.networks, { listed: 1, removed: [], skipped: 1, failed: [] })
  assert.equal(
    processes.calls.some(
      (call) =>
        call.command === 'docker' &&
        (call.args[0] === 'rm' || (call.args[0] === 'network' && call.args[1] === 'rm'))
    ),
    false
  )
})

test('startup reconciliation is scoped by runner label and never removes another runner directly', async () => {
  const otherRunnerId = 'build-runner-other'
  const processes = fakeProcesses()
  const result = await executor(processes).sweepOrphanedDaemons({ runnerId: otherRunnerId })
  assert.deepEqual(result, {
    listed: 0,
    removed: [],
    skipped: 0,
    failed: [],
    holders: { listed: 0, removed: [], skipped: 0, failed: [] },
    networks: { listed: 0, removed: [], skipped: 0, failed: [] },
  })
  const ps = processes.calls.find((call) => call.command === 'docker' && call.args[0] === 'ps')
  assert.ok(ps)
  assert.ok(ps.args.includes(`label=openflare.runner=${otherRunnerId}`))
  assert.equal(
    processes.calls.some(
      (call) =>
        call.command === 'docker' &&
        (call.args[0] === 'rm' || (call.args[0] === 'network' && call.args[1] === 'rm'))
    ),
    false
  )
})

test('the startup daemon listing parser rejects malformed docker output', () => {
  assert.deepEqual(parseBuildKitDaemonList(`${'c'.repeat(64)}\t${BUILD_ID}\n`), [
    { containerId: 'c'.repeat(64), buildId: BUILD_ID },
  ])
  assert.throws(
    () => parseBuildKitDaemonList('not-a-container-id\n'),
    (error) => isRunnerError(error, 'BUILD_INFRASTRUCTURE_FAILED')
  )
})

const RUNNER_CACHE_KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
const OTHER_BUILD_ID = 'bld_89abcdef0123456789abcdef'

/** @param {{ command: string, args: string[] }} call */
function callKind(call) {
  if (call.command === 'buildctl') return 'buildctl build'
  if (call.command === 'docker' && call.args[0] === 'network') {
    return `docker network ${call.args[1]}`
  }
  return `${call.command} ${call.args[0]}`
}

test('a cache-mode daemon binds only its owner state directory, nowhere else', () => {
  const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const cacheRoot = '/tmp/of-cache-spec-cache'
  const stateDir = join(cacheRoot, 'state', identity.storageId)
  const spec = createBuildKitDaemonSpec({
    claim,
    image: DEFAULT_BUILDKIT_IMAGE,
    runtime: null,
    networkName: NETWORK,
    dnsServers: ['1.1.1.1'],
    cacheStateDir: stateDir,
    cacheRoot,
    containerName: buildCacheSlotContainerName(identity.owner, identity.storageId),
  })
  assertBuildKitDaemonSpecIsolated(spec)
  const args = buildKitDaemonRunArguments(spec)
  assert.ok(args.includes(`--mount=type=bind,src=${stateDir},dst=/home/user/.local/share/buildkit`))
  assert.equal(
    args.some(
      (arg) => arg.includes('ofbk-') && arg.startsWith('--tmpfs=/home/user/.local/share/buildkit')
    ),
    false
  )
  assert.equal(
    args.some((arg) => arg.startsWith('--tmpfs=/home/user/.local/share/buildkit:')),
    false
  )

  // A state directory outside `<cacheRoot>/state/<hex>` is a host mount,
  // not a cache mount, and fails closed.
  const foreign = createBuildKitDaemonSpec({
    claim,
    image: DEFAULT_BUILDKIT_IMAGE,
    runtime: null,
    networkName: NETWORK,
    dnsServers: ['1.1.1.1'],
    cacheStateDir: join('/tmp', 'elsewhere', identity.storageId),
    cacheRoot,
    containerName: spec.containerName,
  })
  assert.throws(() => assertBuildKitDaemonSpecIsolated(foreign), /host mounts/)
})

test('two builds for the same owner reuse the slot worker and keep its state', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-exec-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const stateDir = join(cacheRoot, 'state', identity.storageId)
  const warmMarker = join(stateDir, 'fake-buildkit-warm')
  const processes = fakeProcesses(async (command, args) => {
    if (command !== 'buildctl' || !args.includes('rawjson')) return undefined
    const warm = await stat(warmMarker).then(
      () => true,
      () => false
    )
    if (!warm) await writeFile(warmMarker, 'warm')
    return processResult({ stderr: rawBuildKitProgress({ cached: warm }) })
  })
  const slotName = buildCacheSlotContainerName(identity.owner, identity.storageId)
  const slotNetwork = `ofbn-${slotName.slice(5)}`
  const slotHolder = `ofnh-${slotName.slice(5)}`
  /** @type {((( ) => Promise<boolean>) | null)[]} */
  const renewals = []
  /** @type {{ stage: string, stdout: string, stderr: string, outputTruncated: boolean }[]} */
  const logs = []
  const cacheMetrics = new BuildCacheMetrics()
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    cacheMetrics,
  })
  try {
    await exec.execute(executeInput({ processes, workspace, claim, renewals, logs }))
    const firstSequence = processes.calls.map(callKind)
    // The worker starts behind its own policed build network, named after
    // the slot, and nothing is removed when the build finishes.
    assert.deepEqual(firstSequence, [
      'docker image',
      'docker rm',
      'docker rm',
      'docker network rm',
      'docker network create',
      'docker network inspect',
      'docker run',
      'docker rm',
      'docker run',
      'docker exec',
      'docker exec',
      'buildctl build',
      'buildctl build',
    ])
    const runArgs = processes.calls[6].args
    assert.ok(runArgs.includes(`--name=${slotName}`))
    assert.ok(runArgs.includes(`--network=${slotNetwork}`))
    assert.ok(processes.calls[8].args.includes(`--network=container:${slotName}`))
    assert.ok(processes.calls[8].args.includes(`--name=${slotHolder}`))
    assert.ok(
      runArgs.includes(
        `--mount=type=bind,src=${join(cacheRoot, 'state', identity.storageId)},dst=/home/user/.local/share/buildkit`
      )
    )
    assert.equal(runArgs.join('\n').includes('storageId'), false)
    // The renewal was registered during the build and cleared on release.
    assert.equal(renewals.length, 2)
    assert.equal(typeof renewals[0], 'function')
    assert.equal(renewals[1], null)
    assert.equal(await /** @type {() => Promise<boolean>} */ (renewals[0])(), false)

    const meta = JSON.parse(
      await readFile(join(cacheRoot, 'meta', `${identity.storageId}.json`), 'utf8')
    )
    assert.equal(meta.lease, null)
    assert.deepEqual(meta.owner, identity.owner)
    assert.equal(meta.lastBuildId, claim.buildId)
    assert.equal(meta.lastDeploymentId, claim.deploymentId)
    assert.ok(meta.sizeBytes > 0, 'completion did not record the measured cache size')
    assert.equal((await stat(join(cacheRoot, 'state', identity.storageId))).isDirectory(), true)
    await assert.rejects(() => stat(join(workspace.rootDir, 'build-secrets')))

    const callsBeforeSecond = processes.calls.length
    const secondClaim = buildClaim({
      cachePolicy: { mode: 'per-project' },
      buildId: OTHER_BUILD_ID,
      attempt: 2,
      context: {
        sha256: '9'.repeat(64),
        bytes: 4096,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      push: {
        ...buildClaim().push,
        tag: `build-${OTHER_BUILD_ID}`,
      },
    })
    const secondIdentity = deriveCacheIdentityForClaim(
      secondClaim,
      RUNNER_CACHE_KEY,
      DEFAULT_BUILDKIT_IMAGE
    )
    // The context digest and build id are deliberately outside the cache
    // scope: an unchanged tree in a new commit attaches the same state.
    assert.equal(secondIdentity.storageId, identity.storageId)
    assert.equal(secondIdentity.metadata.cacheScope, identity.metadata.cacheScope)
    await exec.execute(
      executeInput({
        processes,
        workspace,
        claim: secondClaim,
        renewals,
        logs,
      })
    )
    const secondCalls = processes.calls.slice(callsBeforeSecond)
    // Worker reuse: no image check and no second `docker run`; both
    // buildctl passes address the same slot container.
    assert.deepEqual(
      secondCalls.map((call) => call.command),
      ['buildctl', 'buildctl']
    )
    for (const call of secondCalls) {
      assert.equal(call.args[1], `docker-container://${slotName}`)
    }
    assert.equal(
      processes.calls.filter(
        (call) => call.args[0] === 'run' && call.args.includes(`--name=${slotName}`)
      ).length,
      1
    )

    const buildLogs = logs.filter((entry) => entry.stage === 'build')
    assert.equal(buildLogs.length, 2)
    assert.match(buildLogs[0].stdout, /cache: 0\/2 steps reused \(0\.0%\)/)
    assert.equal(buildLogs[0].stdout.includes('size unknown'), false)
    assert.match(buildLogs[1].stdout, /cache: 2\/2 steps reused \(100\.0%\)/)
    assert.match(
      buildLogs[1].stdout,
      new RegExp(`owner scope ${identity.metadata.cacheScope.slice(0, 12)}`)
    )
    for (const entry of buildLogs) {
      assert.equal(entry.stdout.includes(identity.storageId), false)
      assert.equal(entry.stdout.includes(identity.metadata.secretGeneration), false)
    }
    // Metrics mirror the same two solves: the first build starts cold, the
    // unchanged rebuild attaches the state and hits every step.
    const metricsText = cacheMetrics.render()
    assert.match(metricsText, /openflare_build_cache_builds_total\{cache="cold"\} 1/)
    assert.match(metricsText, /openflare_build_cache_builds_total\{cache="hit"\} 1/)
    assert.match(metricsText, /openflare_build_cache_steps_total\{result="hit"\} 2/)
    assert.match(metricsText, /openflare_build_cache_steps_total\{result="miss"\} 2/)

    const callsBeforeClose = processes.calls.length
    await slots.close()
    // Stopping the worker removes it, its holder and its network, and the
    // stop call does not see the build's registry credentials directory.
    const stopCalls = processes.calls.slice(callsBeforeClose)
    assert.deepEqual(
      stopCalls.map((call) => call.args.join(' ')),
      [`rm --force ${slotName}`, `rm --force ${slotHolder}`, `network rm ${slotNetwork}`]
    )
    for (const call of stopCalls) {
      const dockerConfig = call.options.env?.DOCKER_CONFIG ?? ''
      assert.ok(dockerConfig.startsWith(tmpdir()))
      assert.equal(dockerConfig.startsWith(cacheRoot), false)
      await assert.rejects(() => stat(dockerConfig))
    }
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a cache-mode build counts a real unlinked file still open in cache state', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-real-open-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  // Scale the executor input down so the local fixture does not need to write
  // gigabytes; claim bound validation is covered separately.
  const claim = buildClaim({
    cachePolicy: { mode: 'per-project' },
    limits: { ...buildClaim().limits, diskMb: 2 },
  })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const stateDir = join(cacheRoot, 'state', identity.storageId)
  const hiddenPath = join(stateDir, 'hidden-write')
  const slotName = buildCacheSlotContainerName(identity.owner, identity.storageId)
  let workerStarted = false
  let workerStopRequested = false
  let stopObservedDuringBuild = false
  /** @type {{ handle: Awaited<ReturnType<typeof open>> | null }} */
  const hidden = { handle: null }
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'run' && args.includes(`--name=${slotName}`)) {
      workerStarted = true
    }
    if (command === 'docker' && args[0] === 'rm' && args.includes(slotName) && workerStarted) {
      workerStopRequested = true
    }
    if (command === 'buildctl' && args.includes('rawjson')) {
      hidden.handle = await open(hiddenPath, 'w')
      await hidden.handle.writeFile(randomBytes(8 * 1024 * 1024))
      await hidden.handle.sync()
      await unlink(hiddenPath)
      // Keep the descriptor open while the simulated build is still running.
      // The state-directory walk cannot see this allocation, but statfs can.
      const deadline = Date.now() + 500
      while (!workerStopRequested && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      if (workerStopRequested) {
        stopObservedDuringBuild = true
        return processResult({ code: 1, stderr: 'buildkit worker unavailable\n' })
      }
    }
    return undefined
  })
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    filesystemMonitorIntervalMs: 1,
    // Exercise real statfs byte accounting while disabling the inode dimension:
    // filesystem-wide inode churn outside the fixture is not stable test input.
    sampleFilesystemSpace: async (/** @type {readonly string[]} */ roots) => ({
      ...(await sampleFileSystemSpace(roots)),
      freeInodes: null,
    }),
  })
  try {
    await assert.rejects(
      exec.execute(executeInput({ processes, workspace, claim })),
      (error) =>
        isRunnerError(error, 'BUILD_LIMIT_EXCEEDED') &&
        /filesystem-accounted byte budget/.test(error.message)
    )
    assert.equal(workerStopRequested, true, 'filesystem enforcement stops the writer')
    assert.equal(
      stopObservedDuringBuild,
      true,
      'the live watcher stops the writer before the client-side build exits'
    )
    assert.notEqual(hidden.handle, null, 'the fixture really holds the unlinked file open')
    assert.equal(
      (await stat(stateDir)).isDirectory(),
      true,
      'the reusable cache state is preserved'
    )
  } finally {
    await hidden.handle?.close().catch(() => {})
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a cache-mode build stops its worker when filesystem-accounted usage crosses the budget', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-fspace-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const stateDir = join(cacheRoot, 'state', identity.storageId)
  const slotName = buildCacheSlotContainerName(identity.owner, identity.storageId)
  let workerStarted = false
  let workerStopRequested = false
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'run' && args.includes(`--name=${slotName}`)) {
      workerStarted = true
    }
    if (command === 'docker' && args[0] === 'rm' && args.includes(slotName) && workerStarted) {
      workerStopRequested = true
    }
    if (command === 'buildctl' && args.includes('rawjson')) {
      await new Promise((resolve) => setTimeout(resolve, 30))
      if (workerStopRequested) {
        return processResult({ code: 1, stderr: 'buildkit worker unavailable\n' })
      }
    }
    return undefined
  })
  let samples = 0
  const high = {
    freeBytes: claim.limits.diskMb * 1024 * 1024 * 3,
    freeInodes: null,
    filesystems: 1,
  }
  const low = {
    freeBytes: claim.limits.diskMb * 1024 * 1024 * 2 - 1,
    freeInodes: null,
    filesystems: 1,
  }
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    filesystemMonitorIntervalMs: 1,
    sampleFilesystemSpace: async () => {
      samples += 1
      return samples === 1 ? high : low
    },
  })
  try {
    await assert.rejects(
      exec.execute(executeInput({ processes, workspace, claim })),
      (error) =>
        isRunnerError(error, 'BUILD_LIMIT_EXCEEDED') &&
        /filesystem-accounted byte budget/.test(error.message)
    )
    assert.equal(workerStopRequested, true, 'the safety breach stops the writer')
    assert.equal(
      processes.calls.filter((call) => call.command === 'buildctl').length,
      1,
      'the push pass never starts after the first-pass breach'
    )
    assert.equal(
      (await stat(stateDir)).isDirectory(),
      true,
      'the reusable cache state is preserved'
    )
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a cache-mode build stops its worker when hidden entry allocation crosses the budget', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-fentries-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const stateDir = join(cacheRoot, 'state', identity.storageId)
  const slotName = buildCacheSlotContainerName(identity.owner, identity.storageId)
  let workerStarted = false
  let workerStopRequested = false
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'run' && args.includes(`--name=${slotName}`)) {
      workerStarted = true
    }
    if (command === 'docker' && args[0] === 'rm' && args.includes(slotName) && workerStarted) {
      workerStopRequested = true
    }
    if (command === 'buildctl' && args.includes('rawjson')) {
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    return undefined
  })
  let samples = 0
  const freeBytes = claim.limits.diskMb * 1024 * 1024 * 3
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    filesystemMonitorIntervalMs: 1,
    sampleFilesystemSpace: async () => {
      samples += 1
      return {
        freeBytes,
        freeInodes: samples === 1 ? 1_000_000 : 799_999,
        filesystems: 1,
      }
    },
  })
  try {
    await assert.rejects(
      exec.execute(executeInput({ processes, workspace, claim })),
      (error) =>
        isRunnerError(error, 'BUILD_LIMIT_EXCEEDED') &&
        /filesystem-accounted entry budget/.test(error.message)
    )
    assert.equal(workerStopRequested, true, 'the entry-accounting breach stops the writer')
    assert.equal(
      processes.calls.filter((call) => call.command === 'buildctl').length,
      1,
      'the push pass never starts after the first-pass breach'
    )
    assert.equal(
      (await stat(stateDir)).isDirectory(),
      true,
      'the reusable cache state is preserved'
    )
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a cache-mode enforcement stop failure is not reported as a completed budget stop', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-fspace-stop-error-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const slotName = buildCacheSlotContainerName(identity.owner, identity.storageId)
  let workerStarted = false
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'run' && args.includes(`--name=${slotName}`)) {
      workerStarted = true
    }
    if (command === 'docker' && args[0] === 'rm' && args.includes(slotName) && workerStarted) {
      return processResult({ code: 1, stderr: 'docker daemon unavailable\n' })
    }
    if (command === 'buildctl' && args.includes('rawjson')) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return undefined
  })
  let samples = 0
  const high = {
    freeBytes: claim.limits.diskMb * 1024 * 1024 * 3,
    freeInodes: null,
    filesystems: 1,
  }
  const low = {
    freeBytes: claim.limits.diskMb * 1024 * 1024 * 2 - 1,
    freeInodes: null,
    filesystems: 1,
  }
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    filesystemMonitorIntervalMs: 1,
    sampleFilesystemSpace: async () => {
      samples += 1
      return samples === 1 ? high : low
    },
  })
  try {
    await assert.rejects(
      exec.execute(executeInput({ processes, workspace, claim })),
      (error) =>
        isRunnerError(error, 'BUILD_INFRASTRUCTURE_FAILED') &&
        /writer could not be stopped/.test(error.message)
    )
    assert.equal(
      processes.calls.filter(
        (call) => call.command === 'docker' && call.args[0] === 'rm' && call.args.includes(slotName)
      ).length >= 2,
      true,
      'enforcement retries the idempotent worker stop before reporting failure'
    )
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a cache-mode terminal filesystem measurement stops the long-lived worker', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-fspace-terminal-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const slotName = buildCacheSlotContainerName(identity.owner, identity.storageId)
  let workerStarted = false
  let workerStopRequested = false
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'docker' && args[0] === 'run' && args.includes(`--name=${slotName}`)) {
      workerStarted = true
    }
    if (command === 'docker' && args[0] === 'rm' && args.includes(slotName) && workerStarted) {
      workerStopRequested = true
    }
    return undefined
  })
  let samples = 0
  const high = {
    freeBytes: claim.limits.diskMb * 1024 * 1024 * 3,
    freeInodes: null,
    filesystems: 1,
  }
  const low = {
    freeBytes: claim.limits.diskMb * 1024 * 1024 * 2 - 1,
    freeInodes: null,
    filesystems: 1,
  }
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    sampleFilesystemSpace: async () => {
      samples += 1
      return samples === 1 ? high : low
    },
  })
  try {
    await assert.rejects(
      exec.execute(executeInput({ processes, workspace, claim })),
      (error) =>
        isRunnerError(error, 'BUILD_LIMIT_EXCEEDED') &&
        /filesystem-accounted byte budget/.test(error.message)
    )
    assert.equal(workerStopRequested, true, 'the terminal enforcement stops the writer')
    assert.equal(
      processes.calls.filter((call) => call.command === 'buildctl').length,
      1,
      'the push pass never starts after the terminal breach'
    )
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a cache-mode build enforces the filesystem floor before tenant steps', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-floor-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const claim = buildClaim({
    cachePolicy: { mode: 'per-project' },
    limits: { ...buildClaim().limits, diskMb: 1024 },
  })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const slotName = buildCacheSlotContainerName(identity.owner, identity.storageId)
  let workerStarted = false
  let workerStopRequested = false
  const processes = fakeProcesses((command, args) => {
    if (command === 'docker' && args[0] === 'run' && args.includes(`--name=${slotName}`)) {
      workerStarted = true
    }
    if (command === 'docker' && args[0] === 'rm' && args.includes(slotName) && workerStarted) {
      workerStopRequested = true
    }
    return undefined
  })
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    sampleFilesystemSpace: async () => ({
      freeBytes: 1024 * 1024 * 1024 - 1,
      freeInodes: 500_000,
      filesystems: 1,
    }),
  })
  try {
    await assert.rejects(
      exec.execute(executeInput({ processes, workspace, claim })),
      (error) =>
        isRunnerError(error, 'BUILD_LIMIT_EXCEEDED') &&
        /filesystem safety margin/.test(error.message)
    )
    assert.equal(workerStopRequested, true, 'the writer boundary is stopped')
    assert.equal(
      processes.calls.some((call) => call.command === 'buildctl' && call.args.includes('rawjson')),
      false,
      'tenant-controlled build steps never start'
    )
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a cache-mode build fails closed when cache filesystem headroom cannot be measured', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-fspace-error-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const processes = fakeProcesses()
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    sampleFilesystemSpace: async () => {
      throw Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' })
    },
  })
  try {
    await assert.rejects(
      exec.execute(
        executeInput({
          processes,
          workspace,
          claim: buildClaim({ cachePolicy: { mode: 'per-project' } }),
        })
      ),
      (error) =>
        isRunnerError(error, 'BUILD_INFRASTRUCTURE_FAILED') &&
        /filesystem usage could not be measured/.test(error.message)
    )
    assert.equal(
      processes.calls.some((call) => call.command === 'buildctl'),
      false,
      'tenant-controlled build steps never start without a measurement'
    )
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('changing a build secret selects a new storage id and reports only the redacted change flag', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-secret-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const processes = fakeProcesses()
  const exec = executor(processes, { cacheSlots: slots, runnerCacheKey: RUNNER_CACHE_KEY })
  const firstClaim = buildClaim({
    cachePolicy: { mode: 'per-project' },
    buildEnvironment: [{ name: 'NPM_TOKEN', secret: true, value: 'first-secret-value' }],
  })
  const secondClaim = buildClaim({
    cachePolicy: { mode: 'per-project' },
    buildId: OTHER_BUILD_ID,
    attempt: 2,
    buildEnvironment: [{ name: 'NPM_TOKEN', secret: true, value: 'rotated-secret-value' }],
    push: {
      ...buildClaim().push,
      tag: `build-${OTHER_BUILD_ID}`,
    },
  })
  const firstIdentity = deriveCacheIdentityForClaim(
    firstClaim,
    RUNNER_CACHE_KEY,
    DEFAULT_BUILDKIT_IMAGE
  )
  const secondIdentity = deriveCacheIdentityForClaim(
    secondClaim,
    RUNNER_CACHE_KEY,
    DEFAULT_BUILDKIT_IMAGE
  )
  /** @type {{ stage: string, stdout: string, stderr: string, outputTruncated: boolean }[]} */
  const logs = []
  try {
    assert.notEqual(firstIdentity.storageId, secondIdentity.storageId)
    assert.equal(firstIdentity.metadata.cacheScope, secondIdentity.metadata.cacheScope)
    assert.notEqual(
      firstIdentity.metadata.secretGeneration,
      secondIdentity.metadata.secretGeneration
    )

    await exec.execute(executeInput({ processes, workspace, claim: firstClaim, logs }))
    await exec.execute(executeInput({ processes, workspace, claim: secondClaim, logs }))

    const workerRuns = processes.calls.filter(
      (call) =>
        call.command === 'docker' &&
        call.args[0] === 'run' &&
        call.args.some((arg) => arg.startsWith('--name=ofbk-'))
    )
    assert.equal(workerRuns.length, 2)
    assert.ok(
      workerRuns[0].args.includes(
        `--mount=type=bind,src=${join(cacheRoot, 'state', firstIdentity.storageId)},dst=/home/user/.local/share/buildkit`
      )
    )
    assert.ok(
      workerRuns[1].args.includes(
        `--mount=type=bind,src=${join(cacheRoot, 'state', secondIdentity.storageId)},dst=/home/user/.local/share/buildkit`
      )
    )
    // Rotating forward does not delete the old state: rotating back can still
    // reuse it until ordinary eviction. Neither state id may appear in logs.
    assert.equal(
      (await stat(join(cacheRoot, 'state', firstIdentity.storageId))).isDirectory(),
      true
    )
    assert.equal(
      (await stat(join(cacheRoot, 'state', secondIdentity.storageId))).isDirectory(),
      true
    )

    const buildLogs = logs.filter((entry) => entry.stage === 'build')
    assert.equal(buildLogs.length, 2)
    assert.match(buildLogs[0].stdout, /secret generation changed: no/)
    assert.match(buildLogs[1].stdout, /secret generation changed: yes/)
    for (const entry of buildLogs) {
      for (const forbidden of [
        firstIdentity.storageId,
        secondIdentity.storageId,
        firstIdentity.metadata.secretGeneration,
        secondIdentity.metadata.secretGeneration,
        'first-secret-value',
        'rotated-secret-value',
      ]) {
        assert.equal(entry.stdout.includes(forbidden), false, `build summary leaked ${forbidden}`)
        assert.equal(entry.stderr.includes(forbidden), false, `build summary leaked ${forbidden}`)
      }
    }
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

/**
 * Execute the shared foreign/corrupt metadata scenario. The fake BuildKit
 * reports warm vertices only when its marker survived in the state directory,
 * so a wrong attach is visible as a warm second build.
 *
 * @param {'foreign' | 'corrupt' | 'missing'} kind
 */
async function metadataQuarantineCase(kind) {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), `of-cache-${kind}-`))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const stateDir = join(cacheRoot, 'state', identity.storageId)
  const warmMarker = join(stateDir, 'fake-buildkit-warm')
  const processes = fakeProcesses(async (command, args) => {
    if (command !== 'buildctl' || !args.includes('rawjson')) return undefined
    const warm = await stat(warmMarker).then(
      () => true,
      () => false
    )
    if (!warm) await writeFile(warmMarker, 'warm')
    return processResult({ stderr: rawBuildKitProgress({ cached: warm }) })
  })
  const exec = executor(processes, { cacheSlots: slots, runnerCacheKey: RUNNER_CACHE_KEY })
  const slotName = buildCacheSlotContainerName(identity.owner, identity.storageId)
  /** @type {{ stage: string, stdout: string, stderr: string, outputTruncated: boolean }[]} */
  const logs = []
  try {
    await exec.execute(executeInput({ processes, workspace, claim, logs }))
    assert.match(
      logs.find((entry) => entry.stage === 'build')?.stdout ?? '',
      /cache: 0\/2 steps reused/
    )
    await writeFile(join(stateDir, 'stale-layer'), 'must not be reused')

    const metadataPath = join(cacheRoot, 'meta', `${identity.storageId}.json`)
    if (kind === 'foreign') {
      const stored = JSON.parse(await readFile(metadataPath, 'utf8'))
      stored.owner = { ...stored.owner, containerId: 'ctr_foreign' }
      await writeFile(metadataPath, JSON.stringify(stored))
    } else if (kind === 'corrupt') {
      await writeFile(metadataPath, '{not-json')
    } else {
      await rm(metadataPath, { force: true })
    }

    await exec.execute(
      executeInput({
        processes,
        workspace,
        claim: buildClaim({
          cachePolicy: { mode: 'per-project' },
          buildId: OTHER_BUILD_ID,
          attempt: 2,
          push: { ...buildClaim().push, tag: `build-${OTHER_BUILD_ID}` },
        }),
        logs,
      })
    )

    const buildLogs = logs.filter((entry) => entry.stage === 'build')
    assert.equal(buildLogs.length, 2)
    assert.match(buildLogs[1].stdout, /cache: 0\/2 steps reused \(0\.0%\)/)
    assert.equal(buildLogs[1].stdout.includes(identity.storageId), false)
    assert.equal(buildLogs[1].stdout.includes(identity.metadata.secretGeneration), false)
    // The worker was stopped and restarted, the poisoned state is gone, and
    // the freshly written metadata is owned by the real cache owner again.
    assert.equal(
      processes.calls.filter(
        (call) => call.args[0] === 'run' && call.args.includes(`--name=${slotName}`)
      ).length,
      2
    )
    await assert.rejects(() => stat(join(stateDir, 'stale-layer')))
    const repaired = JSON.parse(await readFile(metadataPath, 'utf8'))
    assert.deepEqual(repaired.owner, identity.owner)
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
}

test('foreign cache metadata is quarantined and the build runs cold', async () => {
  await metadataQuarantineCase('foreign')
})

test('corrupt cache metadata is quarantined and the build runs cold', async () => {
  await metadataQuarantineCase('corrupt')
})

test('missing cache metadata cannot prove state provenance and the build runs cold', async () => {
  await metadataQuarantineCase('missing')
})

test('rawjson parse failure reports cacheStatsUnavailable without failing the build', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-stats-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'buildctl' && args.includes('rawjson')) {
      return processResult({ stderr: '{not-json\n' })
    }
    return undefined
  })
  /** @type {{ stage: string, stdout: string, stderr: string, outputTruncated: boolean }[]} */
  const logs = []
  try {
    const exec = executor(processes, { cacheSlots: slots, runnerCacheKey: RUNNER_CACHE_KEY })
    const result = await exec.execute(
      executeInput({
        processes,
        workspace,
        claim: buildClaim({ cachePolicy: { mode: 'per-project' } }),
        logs,
      })
    )
    assert.equal(result.outcome, 'succeeded')
    const buildLog = logs.find((entry) => entry.stage === 'build')
    assert.ok(buildLog)
    assert.match(buildLog.stdout, /cache: cacheStatsUnavailable/)
    assert.equal(buildLog.stdout.includes('cache: skipped'), false)
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('rawjson capture gets a larger budget while the reconstructed log keeps the claim limit', async () => {
  const outputLimitBytes = 64 * 1024
  const claim = buildClaim({
    cachePolicy: { mode: 'per-project' },
    limits: { ...buildClaim().limits, outputLimitBytes },
  })
  // Repeated status ticks for one vertex: a large raw stream that renders to
  // a few lines of plain log.
  const tick = rawJsonEvent({
    vertexes: [
      { digest: 'sha256:run', name: '[1/1] RUN echo ok', started: '2026-12-10T00:00:00Z' },
    ],
  })
  const rawStderr = `${tick.repeat(Math.ceil((outputLimitBytes * 2) / tick.length))}${rawBuildKitProgress()}`
  assert.ok(Buffer.byteLength(rawStderr) > outputLimitBytes)

  /** @param {string} stderr */
  const run = async (stderr) => {
    const { workspace, cleanup } = await fixture()
    const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-rawjson-limit-'))
    const slots = new BuildCacheSlotManager({
      cacheRoot,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    const processes = fakeProcesses(async (command, args) => {
      if (command === 'buildctl' && args.includes('rawjson')) return processResult({ stderr })
      return undefined
    })
    /** @type {{ stage: string, stdout: string, stderr: string, outputTruncated: boolean }[]} */
    const logs = []
    const exec = executor(processes, { cacheSlots: slots, runnerCacheKey: RUNNER_CACHE_KEY })
    /** @type {string | null} */
    let outcome = null
    /** @type {unknown} */
    let error = null
    try {
      outcome = (await exec.execute(executeInput({ processes, workspace, claim, logs }))).outcome
    } catch (cause) {
      error = cause
    } finally {
      await slots.close().catch(() => {})
      await cleanup()
      await rm(cacheRoot, { recursive: true, force: true })
    }
    return { outcome, error, processes, logs }
  }

  const small = await run(rawStderr)
  assert.equal(small.error, null)
  assert.equal(small.outcome, 'succeeded')
  const rawCall = small.processes.calls.find(
    (call) => call.command === 'buildctl' && call.args.includes('rawjson')
  )
  assert.ok(rawCall)
  assert.equal(
    /** @type {{ maxOutputBytes?: number }} */ (rawCall.options).maxOutputBytes,
    outputLimitBytes * 8
  )
  const buildLog = small.logs.find((entry) => entry.stage === 'build')
  assert.ok(buildLog)
  assert.equal(buildLog.outputTruncated, false)
  assert.ok(Buffer.byteLength(buildLog.stdout) < outputLimitBytes)

  const bigLog = rawJsonEvent({
    logs: [
      {
        vertex: 'sha256:run',
        stream: 1,
        data: Buffer.from('x'.repeat(outputLimitBytes + 1)).toString('base64'),
      },
    ],
  })
  const big = await run(`${rawBuildKitProgress()}${bigLog}`)
  assert.ok(isRunnerError(big.error, 'BUILD_LIMIT_EXCEEDED'))
})

test('a build with no cacheable vertices reports no ratio and still succeeds', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-no-steps-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const processes = fakeProcesses(async (command, args) => {
    if (command === 'buildctl' && args.includes('rawjson')) {
      return processResult({
        stderr: rawJsonEvent({
          vertexes: [
            {
              digest: 'sha256:internal',
              name: '[internal] load build definition from Dockerfile',
              completed: '2026-12-10T00:00:00Z',
              cached: true,
            },
          ],
        }),
      })
    }
    return undefined
  })
  /** @type {{ stage: string, stdout: string, stderr: string, outputTruncated: boolean }[]} */
  const logs = []
  try {
    const exec = executor(processes, { cacheSlots: slots, runnerCacheKey: RUNNER_CACHE_KEY })
    const result = await exec.execute(
      executeInput({
        processes,
        workspace,
        claim: buildClaim({ cachePolicy: { mode: 'per-project' } }),
        logs,
      })
    )
    assert.equal(result.outcome, 'succeeded')
    assert.match(
      logs.find((entry) => entry.stage === 'build')?.stdout ?? '',
      /cache: no cacheable steps/
    )
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('two owners get separate slot workers and state directories', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-exec-owners-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const processes = fakeProcesses()
  const exec = executor(processes, { cacheSlots: slots, runnerCacheKey: RUNNER_CACHE_KEY })
  const claimA = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const claimB = buildClaim({
    cachePolicy: { mode: 'per-project' },
    containerId: 'ctr_2',
    buildId: OTHER_BUILD_ID,
    push: {
      ...buildClaim().push,
      tag: `build-${OTHER_BUILD_ID}`,
    },
  })
  const identityA = deriveCacheIdentityForClaim(claimA, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const identityB = deriveCacheIdentityForClaim(claimB, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  assert.notEqual(identityA.storageId, identityB.storageId)
  try {
    await exec.execute(executeInput({ processes, workspace, claim: claimA }))
    await exec.execute(executeInput({ processes, workspace, claim: claimB }))

    // Each worker start runs the daemon and then its network holder.
    const runs = processes.calls.filter(
      (call) =>
        call.command === 'docker' &&
        call.args[0] === 'run' &&
        call.args.some((arg) => arg.startsWith('--name=ofbk-'))
    )
    assert.equal(runs.length, 2)
    const nameA = buildCacheSlotContainerName(identityA.owner, identityA.storageId)
    const nameB = buildCacheSlotContainerName(identityB.owner, identityB.storageId)
    assert.notEqual(nameA, nameB)
    assert.ok(runs[0].args.includes(`--name=${nameA}`))
    assert.ok(runs[1].args.includes(`--name=${nameB}`))
    assert.ok(
      runs[0].args.includes(
        `--mount=type=bind,src=${join(cacheRoot, 'state', identityA.storageId)},dst=/home/user/.local/share/buildkit`
      )
    )
    assert.ok(
      runs[1].args.includes(
        `--mount=type=bind,src=${join(cacheRoot, 'state', identityB.storageId)},dst=/home/user/.local/share/buildkit`
      )
    )
    // Neither build removed the other's worker: each daemon name was only
    // removed by the pre-clean before its own start.
    const daemonRemovals = () =>
      processes.calls
        .filter((call) => call.command === 'docker' && call.args[0] === 'rm')
        .map((call) => call.args[2])
        .filter((name) => name === nameA || name === nameB)
    assert.deepEqual(daemonRemovals(), [nameA, nameB])
    await slots.close()
    assert.equal(daemonRemovals().length, 4)
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a cache-off claim stays on the per-build daemon even when slots exist', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-exec-off-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const processes = fakeProcesses()
  const cacheMetrics = new BuildCacheMetrics()
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    cacheMetrics,
  })
  /** @type {{ stage: string, stdout: string, stderr: string, outputTruncated: boolean }[]} */
  const logs = []
  try {
    await exec.execute(executeInput({ processes, workspace, logs }))
    assert.match(
      logs.find((entry) => entry.stage === 'build')?.stdout ?? '',
      /cache: skipped \(cache disabled\)/
    )
    assert.match(cacheMetrics.render(), /openflare_build_cache_builds_total\{cache="skipped"\} 1/)
    const run = processes.calls.find((call) => call.command === 'docker' && call.args[0] === 'run')
    assert.ok(run)
    assert.ok(run.args.includes(`--name=${CONTAINER}`))
    assert.equal(
      run.args.some((arg) => arg.startsWith('--mount=')),
      false
    )
    assert.deepEqual(
      processes.calls.slice(-3).map((call) => call.args.join(' ')),
      [`rm --force ${CONTAINER}`, `rm --force ${HOLDER}`, `network rm ${NETWORK}`]
    )
    assert.equal(slots.runningWorkerCount(), 0)
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('an over-capacity cache claim runs uncached without touching its attached worker', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-exec-cap-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const processes = fakeProcesses()
  /** @type {string[]} */
  const messages = []
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    cacheAdmission: { admitNewWrites: () => false },
    logger: {
      info: () => {},
      warn: (/** @type {string} */ message) => messages.push(message),
      error: () => {},
    },
  })
  try {
    const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
    await exec.execute(executeInput({ processes, workspace, claim }))
    const run = processes.calls.find((call) => call.command === 'docker' && call.args[0] === 'run')
    assert.ok(run)
    // The per-build daemon (hex build id), not the owner slot name.
    assert.ok(run.args.includes(`--name=${CONTAINER}`))
    assert.equal(
      run.args.some((arg) => arg.startsWith('--mount=')),
      false
    )
    assert.equal(slots.runningWorkerCount(), 0)
    assert.equal(
      messages.some((message) => message.includes('cache_over_capacity')),
      true
    )
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a cache build that fails before acquiring its slot leaves the shared worker running', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-exec-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const processes = fakeProcesses()
  const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const slotName = buildCacheSlotContainerName(identity.owner, identity.storageId)
  const slotNetwork = `ofbn-${slotName.slice(5)}`
  const slotHolder = `ofnh-${slotName.slice(5)}`
  const exec = executor(processes, { cacheSlots: slots, runnerCacheKey: RUNNER_CACHE_KEY })
  try {
    // The first build starts the owner's slot worker.
    await exec.execute(executeInput({ processes, workspace, claim }))
    assert.equal(slots.runningWorkerCount(), 1)

    // The second build for the same owner fails before it acquires the
    // slot: its Dockerfile does not exist.
    const callsBeforeFailure = processes.calls.length
    await assert.rejects(() =>
      exec.execute(
        executeInput({
          processes,
          workspace,
          claim: buildClaim({ cachePolicy: { mode: 'per-project' }, attempt: 2 }),
          dockerfile: { directory: workspace.repoDir, filename: 'Missing.Dockerfile' },
        })
      )
    )
    const failureCalls = processes.calls.slice(callsBeforeFailure)
    for (const call of failureCalls) {
      assert.equal(call.args.includes(slotName), false, call.args.join(' '))
      assert.equal(call.args.includes(slotHolder), false, call.args.join(' '))
      assert.equal(call.args.includes(slotNetwork), false, call.args.join(' '))
    }
    assert.equal(slots.runningWorkerCount(), 1)

    // The next build reuses the still-running worker without starting it.
    const callsBeforeThird = processes.calls.length
    await exec.execute(
      executeInput({
        processes,
        workspace,
        claim: buildClaim({ cachePolicy: { mode: 'per-project' }, attempt: 3 }),
      })
    )
    const thirdCalls = processes.calls.slice(callsBeforeThird)
    assert.deepEqual(
      thirdCalls.map((call) => call.command),
      ['buildctl', 'buildctl']
    )
    for (const call of thirdCalls) {
      assert.equal(call.args[1], `docker-container://${slotName}`)
    }
    await slots.close()
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})

test('a secret in ENV, a label or history fails BUILD_SECRET_LEAK and never reports a digest', async () => {
  const cases = [
    {
      name: 'ENV',
      imageConfig: {
        architecture: 'amd64',
        os: 'linux',
        config: { Env: [`NPM_TOKEN=${BUILD_SECRET}`], Labels: {} },
        history: [],
      },
      field: 'env',
    },
    {
      name: 'label',
      imageConfig: {
        architecture: 'amd64',
        os: 'linux',
        config: {
          Env: [],
          Labels: { 'com.example.token': Buffer.from(BUILD_SECRET, 'utf8').toString('base64') },
        },
        history: [],
      },
      field: 'labels',
    },
    {
      name: 'history',
      imageConfig: {
        architecture: 'amd64',
        os: 'linux',
        config: { Env: [], Labels: {} },
        history: [{ created_by: `RUN echo ${encodeURIComponent(BUILD_SECRET)}` }],
      },
      field: 'history',
    },
  ]
  for (const entry of cases) {
    const { workspace, cleanup } = await fixture()
    const processes = fakeProcesses()
    const registry = fakeRegistryClient({ imageConfig: entry.imageConfig })
    try {
      await assert.rejects(
        () =>
          executor(processes, { registryClient: registry.client }).execute(
            executeInput({ processes, workspace })
          ),
        (error) => {
          assert.ok(isRunnerError(error, 'BUILD_SECRET_LEAK'), entry.name)
          assert.equal(error.message.includes(BUILD_SECRET), false, entry.name)
          assert.equal(JSON.stringify(error.metadata).includes(BUILD_SECRET), false, entry.name)
          const secretLeak = /** @type {{ fields: string[], candidateTagDeleted: boolean }} */ (
            error.metadata.secretLeak
          )
          assert.deepEqual(secretLeak.fields, [entry.field], entry.name)
          assert.equal(secretLeak.candidateTagDeleted, true, entry.name)
          return true
        }
      )
      assert.equal(registry.deletes.length, 1, entry.name)
      assert.equal(registry.deletes[0].tag, `build-${BUILD_ID}`, entry.name)
      assert.equal(registry.deletes[0].digest, DIGEST, entry.name)
    } finally {
      await cleanup()
    }
  }
})

test('a leak keeps the build failed even when the candidate tag cannot be deleted', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses()
  const registry = fakeRegistryClient({
    imageConfig: {
      architecture: 'amd64',
      os: 'linux',
      config: { Env: [`NPM_TOKEN=${BUILD_SECRET}`], Labels: {} },
      history: [],
    },
    deleteResult: null,
  })
  try {
    await assert.rejects(
      () =>
        executor(processes, { registryClient: registry.client }).execute(
          executeInput({ processes, workspace })
        ),
      (error) => {
        assert.ok(isRunnerError(error, 'BUILD_SECRET_LEAK'))
        const secretLeak = /** @type {{ candidateTagDeleted: boolean }} */ (
          error.metadata.secretLeak
        )
        assert.equal(secretLeak.candidateTagDeleted, false)
        assert.equal(JSON.stringify(error.metadata).includes(BUILD_SECRET), false)
        return true
      }
    )
  } finally {
    await cleanup()
  }
})

test('an unreadable pushed image configuration fails closed before reporting a digest', async () => {
  const { workspace, cleanup } = await fixture()
  const processes = fakeProcesses()
  const registry = fakeRegistryClient({
    readError: new Error(`registry denied ${BUILD_SECRET}`),
  })
  try {
    await assert.rejects(
      () =>
        executor(processes, { registryClient: registry.client }).execute(
          executeInput({ processes, workspace })
        ),
      (error) => {
        assert.ok(isRunnerError(error, 'BUILD_SECRET_SCAN_FAILED'))
        assert.equal(error.message.includes(BUILD_SECRET), false)
        assert.equal(JSON.stringify(error.metadata).includes(BUILD_SECRET), false)
        return true
      }
    )
  } finally {
    await cleanup()
  }
})

test('a stalled registry read in the secret scan is bounded by the claim deadline', async () => {
  /** @type {{ signal: AbortSignal | null }} */
  const seen = { signal: null }
  const client = {
    /** @param {{ signal: AbortSignal }} input */
    async readImageConfiguration(input) {
      seen.signal = input.signal
      return new Promise((_resolve, reject) => {
        // A registry that stalls without honoring the signal would otherwise
        // hold this test (and the build) forever; fail with a clear message.
        const fallback = setTimeout(
          () => reject(new Error('registry read was not bounded by the claim deadline')),
          5_000
        )
        input.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(fallback)
            reject(input.signal.reason)
          },
          { once: true }
        )
      })
    },
  }
  const exec = executor(fakeProcesses(), { registryClient: client })
  await assert.rejects(
    () =>
      exec.enforceSecretLeakGuard({
        claim: buildClaim(),
        digest: DIGEST,
        slotHandle: null,
        signal: new AbortController().signal,
        deadline: Date.now() + 60,
      }),
    (error) => isRunnerError(error, 'BUILD_TIMEOUT')
  )
  assert.ok(seen.signal)
  assert.equal(seen.signal.aborted, true)
})

test('a leak quarantines the owner cache state through the scoped deletion path', async () => {
  const { workspace, cleanup } = await fixture()
  const cacheRoot = await mkdtemp(join(tmpdir(), 'of-cache-leak-'))
  const slots = new BuildCacheSlotManager({
    cacheRoot,
    workerIdleMs: 600_000,
    leaseMs: 120_000,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const claim = buildClaim({ cachePolicy: { mode: 'per-project' } })
  const identity = deriveCacheIdentityForClaim(claim, RUNNER_CACHE_KEY, DEFAULT_BUILDKIT_IMAGE)
  const stateDir = join(cacheRoot, 'state', identity.storageId)
  const metadataPath = join(cacheRoot, 'meta', `${identity.storageId}.json`)
  const processes = fakeProcesses()
  const registry = fakeRegistryClient({
    imageConfig: {
      architecture: 'amd64',
      os: 'linux',
      config: { Env: [`NPM_TOKEN=${BUILD_SECRET}`], Labels: {} },
      history: [],
    },
  })
  const exec = executor(processes, {
    cacheSlots: slots,
    runnerCacheKey: RUNNER_CACHE_KEY,
    registryClient: registry.client,
  })
  try {
    await slots.initialize()
    await assert.rejects(
      () => exec.execute(executeInput({ processes, workspace, claim })),
      (error) => isRunnerError(error, 'BUILD_SECRET_LEAK')
    )
    await assert.rejects(() => stat(stateDir))
    await assert.rejects(() => stat(metadataPath))
    assert.equal(slots.runningWorkerCount(), 0)
  } finally {
    await slots.close().catch(() => {})
    await cleanup()
    await rm(cacheRoot, { recursive: true, force: true })
  }
})
