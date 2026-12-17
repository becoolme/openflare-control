import {
  shellQuote,
  maskBuildOutput,
  conciseText,
  RunnerError,
  isValidRootDirectory,
  buildLogTailMetadata,
  redactedLogTail,
  hasControlCharacters,
  chownTree,
  sampleFileSystemSpace,
  fileSystemSpaceExceeded,
  buildEgressRuleset,
  buildNetworkInspectArguments,
  buildNetworkRulesExecArguments,
  buildNetworkVerifyExecArguments,
  parseDnsServers,
  parseDenyCidrs,
  parseNetworkGatewayAddresses,
  validateNetworkImage,
  verifyEgressRuleset,
} from 'openflare-runner-core'
import { hostname } from 'node:os'
import { isAbsolute } from 'node:path'
import { dockerMemoryBytesWithinCeiling } from './memoryLimit.mjs'
import { validRunnerId } from './runnerId.mjs'
import {
  DEFAULT_WORKSPACE_LIMIT_BYTES,
  measureWorkspaceUsage,
  workspaceBudgetFailure,
} from './workspaceBudget.mjs'
/** `uid:gid`, both numeric — never a name the image could resolve to root. */
const BUILD_USER = /^([0-9]{1,10}):([0-9]{1,10})$/

/** `ulimit -f` units in non-POSIX bash are 1024-byte blocks; dash uses 512. */
const ULIMIT_BLOCK_BYTES = 1024
const SCANNER_TMP_INODES = 16
const SCANNER_IDLE_COMMAND = 'while :; do sleep 3600; done'

/** Artifact scan result when no real output directory exists to copy. */
export const ARTIFACT_SCAN_EXIT_MISSING = 3
/** Artifact scan result when the output cannot safely cross docker cp. */
export const ARTIFACT_SCAN_EXIT_INVALID = 4

/**
 * The writable workspace is mounted below a deployment-scoped path rather than
 * a fixed `/work` root. A fresh Docker volume therefore does not inherit the
 * builder image's fixed `/work/repo` directory (root-owned in the release
 * image), and the trusted input copy creates the repository root with the
 * ownership prepared on the host instead of merging into that directory.
 *
 * @param {string} deploymentId validated lowercase alphanumeric deployment id
 * @returns {{ workspaceRoot: string, repo: string, output: string, artifact: string }}
 */
function containerWorkspacePaths(deploymentId) {
  const workspaceRoot = `/ofwork-${deploymentId}`
  const repo = `${workspaceRoot}/repo`
  const output = `${workspaceRoot}/out`
  return { workspaceRoot, repo, output, artifact: `${output}/artifact` }
}

/**
 * Trusted artifact measurement executed inside the scanner image after the
 * untrusted build container has exited. It counts logical bytes as well as
 * allocated blocks so a sparse artifact cannot expand beyond the budget while
 * docker cp materialises it on the host. The scan also confines the copy to a
 * plain directory tree: links, hard links and special files never enter the
 * host extraction path. Exit code 3 means the artifact root is absent or is
 * not a directory; ordinary artifact validation reports that shape instead of
 * hiding it behind an infrastructure error. Exit code 4 means the tree shape
 * cannot cross the trusted copy boundary.
 *
 * @param {string} outputPath container output directory
 * @param {string} artifactPath container artifact root
 * @returns {string}
 */
export function artifactScanScript(outputPath, artifactPath) {
  return [
    'const {readdir,lstat}=require("node:fs/promises")',
    'const {join}=require("node:path")',
    `const root=${JSON.stringify(artifactPath)}`,
    'let bytes=0,entries=1,invalid=false',
    'function shapeError(){const error=new Error("artifact shape");error.code="ARTIFACT_SHAPE";return error}',
    'async function walk(dir){for(const name of await readdir(dir)){entries+=1;const path=join(dir,name);const info=await lstat(path);if(info.isDirectory()){await walk(path);continue}if(info.isFile()){if(info.nlink!==1)invalid=true;const allocated=info.blocks*512;bytes+=Math.max(info.size,Number.isFinite(allocated)?allocated:0);continue}invalid=true}}',
    `(async()=>{for(const path of [${JSON.stringify(outputPath)},root]){const info=await lstat(path);if(!info.isDirectory()||info.isSymbolicLink())throw shapeError()}await walk(root)})().then(()=>{if(invalid)process.exit(${ARTIFACT_SCAN_EXIT_INVALID});console.log(bytes+" "+entries)},(error)=>process.exit(error&&(error.code==="ENOENT"||error.code==="ENOTDIR")?${ARTIFACT_SCAN_EXIT_MISSING}:error&&error.code==="ARTIFACT_SHAPE"?${ARTIFACT_SCAN_EXIT_INVALID}:1))`,
  ].join('\n')
}

/**
 * @typedef {object} DockerBuildResources
 * @property {string} cpus
 * @property {string} memory
 * @property {number} pidsLimit
 * @property {number} timeoutMs
 * @property {number} outputLimitBytes
 * @property {number} workspaceLimitBytes writable repo/artifact byte budget
 * @property {number} workspaceLimitEntries writable repo/artifact entry budget
 * @property {'internal' | 'bridge'} networkEgress
 * @property {string} user numeric `uid:gid`; untrusted builds never run as the image default
 */

/**
 * @typedef {object} DockerBuildSpec
 * @property {string} containerName
 * @property {string} networkName
 * @property {string} networkHolderName
 * @property {string} scannerName
 * @property {string} volumeName
 * @property {string} containerWorkspaceRoot
 * @property {string} containerRepoPath
 * @property {string} containerOutputPath
 * @property {string} containerArtifactPath
 * @property {string} repoDir
 * @property {string} artifactDir
 * @property {string} image
 * @property {Record<string, string>} env
 * @property {{ source: string, target: string, readOnly: boolean }[]} mounts
 * @property {string} script
 * @property {DockerBuildResources} resources
 * @property {string} deploymentId
 * @property {string} runnerId
 */

/**
 * Feed quoted assignments only to the container shell after Docker starts.
 * Values never enter the Docker client's environment, argv or inspect output.
 * @param {import('openflare-runner-core').BuildVariable[]} items
 */
export function buildEnvironmentInput(items) {
  if (!Array.isArray(items) || items.length > 64)
    throw new RunnerError('BUILD_INPUT_INVALID', 'Invalid build environment')
  if (!items.length) return undefined
  const lines = []
  for (const item of items) {
    if (
      !item ||
      typeof item.name !== 'string' ||
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(item.name) ||
      /^(?:CI|HOME|PATH|IFS|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|PS4|OPENFLARE_.*|PLANE_.*|GIT_RUNNER_.*|DOCKER_.*)$/.test(
        item.name
      ) ||
      typeof item.secret !== 'boolean' ||
      typeof item.value !== 'string' ||
      item.value.length > 8192 ||
      item.value.includes('\0') ||
      Buffer.from(item.value).toString('utf8') !== item.value
    ) {
      throw new RunnerError('BUILD_INPUT_INVALID', 'Invalid build environment entry')
    }
    lines.push('export ' + item.name + '=' + shellQuote(item.value))
  }
  lines.push('OPENFLARE_ENV_READY=1')
  return lines.join('\n') + '\n'
}

/**
 * @param {import('openflare-runner-core').GitDeploymentJob} job
 * @param {string} repoPath deployment-scoped repository root inside the container
 */
export function containerWorkdir(job, repoPath) {
  if (!isValidRootDirectory(job.rootDirectory)) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'job root directory is invalid', { step: 'build' })
  }
  return job.rootDirectory === '.' ? repoPath : `${repoPath}/${job.rootDirectory}`
}

/**
 * Build script executed inside the untrusted container. install/build commands
 * are intentionally shell fragments controlled by repository binding
 * configuration; they never execute through a host shell.
 *
 * The leading `RLIMIT_FSIZE` hard limit is a kernel-side backstop behind the
 * per-job volume quota: a process cannot raise its hard limit again, so no
 * install/build child can write one file larger than the job workspace budget.
 * `ulimit -f` counts 1024-byte
 * blocks in non-POSIX shells and 512-byte blocks in POSIX shells, so using
 * 1024-byte blocks keeps the effective cap between half and all of the budget.
 *
 * @param {import('openflare-runner-core').GitDeploymentJob} job
 * @param {{ fileSizeLimitBytes?: number, repoPath: string, artifactPath: string }} options
 * @returns {string}
 */
export function buildScriptForJob(job, options) {
  const workdir = containerWorkdir(job, options.repoPath)
  const fileSizeLimitBlocks = Math.max(
    1,
    Math.floor((options.fileSizeLimitBytes ?? DEFAULT_WORKSPACE_LIMIT_BYTES) / ULIMIT_BLOCK_BYTES)
  )
  const lines = [
    'set -eu',
    // Lower the soft limit first: leaving the inherited unlimited soft limit
    // in place while lowering the hard limit is rejected as invalid by setrlimit.
    `ulimit -S -f ${fileSizeLimitBlocks} || { echo 'build workspace file-size limit could not be applied' >&2; exit 125; }`,
    `ulimit -H -f ${fileSizeLimitBlocks} || { echo 'build workspace file-size limit could not be applied' >&2; exit 125; }`,
    `cd ${shellQuote(workdir)}`,
  ]
  if (job.installCommand !== null) lines.push(job.installCommand, `cd ${shellQuote(workdir)}`)
  if (job.buildCommand !== null) lines.push(job.buildCommand, `cd ${shellQuote(workdir)}`)
  lines.push(`mkdir -p ${shellQuote(options.artifactPath)}`)
  lines.push(`of build --format openflare-artifact --output ${shellQuote(options.artifactPath)} .`)
  return `${lines.join('\n')}\n`
}

/** @param {string} path @param {string} name */
function validateHostTransferPath(path, name) {
  if (!isAbsolute(path) || hasControlCharacters(path)) {
    throw new RunnerError('BUILD_INPUT_INVALID', `${name} is not a safe absolute transfer path`, {
      step: 'build',
    })
  }
}

/**
 * Construct the complete declarative boundary for one untrusted build. No
 * caller-controlled environment or mounts are accepted here by design.
 *
 * @param {{ image: string, resources: DockerBuildResources, runnerId: string }} options
 * @param {{ job: import('openflare-runner-core').GitDeploymentJob, repoDir: string, artifactDir: string }} request
 * @returns {DockerBuildSpec}
 */
export function createDockerBuildSpec(options, request) {
  validateHostTransferPath(request.repoDir, 'repoDir')
  validateHostTransferPath(request.artifactDir, 'artifactDir')
  if (
    typeof options.image !== 'string' ||
    options.image.length === 0 ||
    options.image.length > 255 ||
    options.image.startsWith('-') ||
    !/^[A-Za-z0-9][A-Za-z0-9._/:@+-]*$/.test(options.image)
  ) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'builder image reference is invalid', {
      step: 'build',
    })
  }
  if (!validRunnerId(options.runnerId)) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'runner id is invalid', { step: 'build' })
  }
  const resources = options.resources
  if (
    !resources ||
    (resources.networkEgress !== 'internal' && resources.networkEgress !== 'bridge') ||
    !/^([1-9][0-9]*(\.[0-9]+)?|0\.[0-9]*[1-9][0-9]*)$/.test(resources.cpus) ||
    dockerMemoryBytesWithinCeiling(resources.memory) === null ||
    !Number.isSafeInteger(resources.pidsLimit) ||
    resources.pidsLimit < 1 ||
    !Number.isSafeInteger(resources.timeoutMs) ||
    resources.timeoutMs < 1 ||
    !Number.isSafeInteger(resources.outputLimitBytes) ||
    resources.outputLimitBytes < 1 ||
    !Number.isSafeInteger(resources.workspaceLimitBytes) ||
    resources.workspaceLimitBytes < 1 ||
    !Number.isSafeInteger(resources.workspaceLimitEntries) ||
    resources.workspaceLimitEntries < 1 ||
    resources.workspaceLimitEntries > Number.MAX_SAFE_INTEGER - SCANNER_TMP_INODES ||
    typeof resources.user !== 'string' ||
    !BUILD_USER.test(resources.user)
  ) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'builder resource constraints are invalid', {
      step: 'build',
    })
  }
  const deploymentId = request.job.deploymentId
  if (!/^[a-z0-9]{26}$/.test(deploymentId)) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'deployment id is invalid', { step: 'build' })
  }
  const workspace = containerWorkspacePaths(deploymentId)
  const script = buildScriptForJob(request.job, {
    fileSizeLimitBytes: resources.workspaceLimitBytes,
    repoPath: workspace.repo,
    artifactPath: workspace.artifact,
  })
  return {
    containerName: `ofgb-${deploymentId}`,
    networkName: `ofgb-net-${deploymentId}`,
    networkHolderName: `ofgb-netpol-${deploymentId}`,
    scannerName: `ofgb-scan-${deploymentId}`,
    volumeName: `ofgb-vol-${deploymentId}`,
    containerWorkspaceRoot: workspace.workspaceRoot,
    containerRepoPath: workspace.repo,
    containerOutputPath: workspace.output,
    containerArtifactPath: workspace.artifact,
    repoDir: request.repoDir,
    artifactDir: request.artifactDir,
    image: options.image,
    deploymentId,
    runnerId: options.runnerId,
    env: {
      CI: 'true',
      HOME: '/tmp',
      OPENFLARE_ROOT_DIRECTORY: request.job.rootDirectory,
    },
    // The host workspace is copied into and out of the bounded volume by the
    // trusted runner. No host path is mounted into the untrusted container.
    mounts: [],
    script,
    resources: options.resources,
  }
}

/**
 * Fail closed if the constructed boundary ever regresses. This is a local
 * invariant check before invoking Docker and is also directly unit-testable.
 *
 * @param {DockerBuildSpec} spec
 */
export function assertBuildContainerSpecIsolated(spec) {
  /** @type {(message: string) => never} */
  const fail = (message) => {
    throw new RunnerError('BUILD_CONTAINER_BOUNDARY_INVALID', message, { step: 'build' })
  }
  const forbiddenSources = ['/var/run/docker.sock', '/opt/openflare', '/var/lib/openflare']
  if (!Array.isArray(spec.mounts) || spec.mounts.length !== 0) {
    fail('build container must not mount host paths into the writable workspace')
  }
  for (const mount of spec.mounts ?? []) {
    if (
      forbiddenSources.some(
        (forbidden) => mount.source === forbidden || mount.source.startsWith(`${forbidden}/`)
      )
    ) {
      fail('build container mount crosses the trusted-host boundary')
    }
  }
  for (const [key, value] of Object.entries(spec.env)) {
    if (/(TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|ACCESS_?KEY|_KEY|GITHUB|PLANE)/i.test(key)) {
      fail('build container environment contains a credential-shaped key')
    }
    if (/github_pat_|gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(value)) {
      fail('build container environment contains credential-shaped material')
    }
  }
  if (spec.env.DOCKER_HOST !== undefined || spec.env.GIT_RUNNER_TOKEN !== undefined) {
    fail('build container must not receive Docker or runner credentials')
  }
  if (typeof spec.resources?.user !== 'string' || !BUILD_USER.test(spec.resources.user)) {
    fail('build container must run as an explicit numeric uid:gid')
  }
}

/** Size of the build container's `/tmp` scratch tmpfs (128 MiB). */
const BUILD_TMP_TMPFS_BYTES = 128 * 1024 * 1024
/** Size of the build container's `/dev/shm`; matches `--shm-size=64m`. */
const BUILD_SHM_BYTES = 64 * 1024 * 1024

/**
 * Memory limit for the build container, in bytes. tmpfs pages are charged to
 * the memory cgroup of the process that writes them, so every byte the build
 * puts in its workspace volume, `/tmp` or `/dev/shm` counts against
 * `--memory` and cannot be reclaimed. The limit therefore adds those sizes to
 * `GIT_BUILDER_MEMORY`, which stays the budget for build processes alone; a
 * build that fills its workspace hits the tmpfs size limit (ENOSPC), not the
 * OOM killer. Host RAM is only used for bytes actually written.
 *
 * @param {DockerBuildResources} resources
 * @returns {number}
 */
export function buildContainerMemoryBytes(resources) {
  const processBytes = dockerMemoryBytesWithinCeiling(resources.memory)
  if (processBytes === null) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'build resource constraints are invalid', {
      step: 'build',
    })
  }
  return processBytes + resources.workspaceLimitBytes + BUILD_TMP_TMPFS_BYTES + BUILD_SHM_BYTES
}

/**
 * Docker CLI argv for the idle build container. The container itself runs only
 * this trusted wait loop; untrusted install/build commands enter later through
 * a bounded docker exec. Keeping the container alive lets the scanner mount
 * the same tmpfs volume before every untrusted process is force-removed.
 *
 * @param {DockerBuildSpec} spec
 * @returns {string[]}
 */
export function dockerRunArguments(spec) {
  assertBuildContainerSpecIsolated(spec)
  const args = [
    'run',
    '--detach',
    '--rm',
    `--name=${spec.containerName}`,
    `--network=${spec.resources.networkEgress === 'bridge' ? `container:${spec.networkHolderName}` : spec.networkName}`,
    '--label',
    'openflare.component=git-build',
    '--label',
    `openflare.runner=${spec.runnerId}`,
    '--label',
    `openflare.deployment=${spec.deploymentId}`,
    `--user=${spec.resources.user}`,
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--pids-limit=${spec.resources.pidsLimit}`,
    `--memory=${buildContainerMemoryBytes(spec.resources)}b`,
    `--cpus=${spec.resources.cpus}`,
    // HOME=/tmp: world-writable sticky tmpfs so the unprivileged build user
    // can write caches (corepack, npm, pnpm) despite the read-only rootfs.
    `--tmpfs=/tmp:rw,nosuid,nodev,size=${BUILD_TMP_TMPFS_BYTES},mode=1777`,
    // Docker's inherited /dev/shm default is host-dependent and can be much
    // larger than the traditional 64 MiB. Pin every writable scratch tmpfs to
    // an explicit finite size rather than leaving a second filesystem outside
    // the job's resource boundary.
    '--shm-size=64m',
    // Build output is captured by docker exec. Container logs are not needed,
    // and disabling them avoids a second host-side copy.
    '--log-driver=none',
    '--stop-timeout=5',
    `--mount=type=volume,source=${spec.volumeName},target=${spec.containerWorkspaceRoot}`,
    '--workdir=/',
  ]
  for (const [key, value] of Object.entries(spec.env)) args.push(`--env=${key}=${value}`)
  args.push('--entrypoint=/bin/sh', spec.image, '-c', SCANNER_IDLE_COMMAND)
  return args
}

/**
 * Execute the untrusted build in the already-running workspace container.
 * Secrets still travel only through stdin; the build script is one argv entry
 * and never passes through a host shell.
 *
 * @param {DockerBuildSpec} spec
 * @param {{hasInput?:boolean}} [mode]
 * @returns {string[]}
 */
export function dockerBuildExecArguments(spec, mode = {}) {
  assertBuildContainerSpecIsolated(spec)
  const args = [
    'exec',
    `--user=${spec.resources.user}`,
    ...(mode.hasInput ? ['--interactive'] : []),
    `--workdir=${spec.containerRepoPath}`,
  ]
  for (const [key, value] of Object.entries(spec.env)) args.push(`--env=${key}=${value}`)
  const initialize = mode.hasInput
    ? 'unset OPENFLARE_ENV_READY; . /dev/stdin && [ "$OPENFLARE_ENV_READY" = 1 ] || exit 125; unset OPENFLARE_ENV_READY\n'
    : ''
  args.push(spec.containerName, '/bin/sh', '-lc', initialize + spec.script)
  return args
}

/** @param {DockerBuildSpec} spec */
export function tmpfsInodeLimit(spec) {
  return spec.resources.workspaceLimitEntries + SCANNER_TMP_INODES
}

/**
 * Create the kernel-enforced writable workspace. tmpfs size accounting
 * includes data in unlinked files still held open, and inode accounting
 * includes their entries, so neither sampling nor visibility is part of the
 * hard boundary even when the writer hides them from every directory walk.
 *
 * @param {DockerBuildSpec} spec
 * @returns {string[]}
 */
export function dockerVolumeCreateArguments(spec) {
  return [
    'volume',
    'create',
    '--driver',
    'local',
    '--opt',
    'type=tmpfs',
    '--opt',
    'device=tmpfs',
    '--opt',
    `o=size=${spec.resources.workspaceLimitBytes},nr_inodes=${tmpfsInodeLimit(spec)},mode=1777`,
    '--label',
    'openflare.component=git-build',
    '--label',
    `openflare.runner=${spec.runnerId}`,
    '--label',
    `openflare.deployment=${spec.deploymentId}`,
    spec.volumeName,
  ]
}

/**
 * A short-lived trusted container keeps the volume mounted after the untrusted
 * build has exited. The volume is read-only here; this container exists only
 * so artifact measurement and docker cp read a quiescent filesystem.
 *
 * @param {DockerBuildSpec} spec
 * @returns {string[]}
 */
export function dockerScannerRunArguments(spec) {
  assertBuildContainerSpecIsolated(spec)
  return [
    'run',
    '--detach',
    '--rm',
    `--name=${spec.scannerName}`,
    '--network=none',
    '--label',
    'openflare.component=git-build',
    '--label',
    `openflare.runner=${spec.runnerId}`,
    '--label',
    `openflare.deployment=${spec.deploymentId}`,
    `--user=${spec.resources.user}`,
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--pids-limit=${spec.resources.pidsLimit}`,
    `--memory=${spec.resources.memory}`,
    `--cpus=${spec.resources.cpus}`,
    '--log-driver=none',
    '--stop-timeout=5',
    `--mount=type=volume,source=${spec.volumeName},target=${spec.containerWorkspaceRoot},readonly`,
    '--workdir=/',
    '--entrypoint=/bin/sh',
    spec.image,
    '-c',
    SCANNER_IDLE_COMMAND,
  ]
}

/** @param {DockerBuildSpec} spec @returns {string[]} */
export function dockerArtifactScanArguments(spec) {
  return [
    'exec',
    `--user=${spec.resources.user}`,
    spec.scannerName,
    'node',
    '-e',
    artifactScanScript(spec.containerOutputPath, spec.containerArtifactPath),
  ]
}

/** @param {string} path */
function directoryContentsSource(path) {
  return `${path.replace(/\/+$/, '')}/.`
}

/** @param {DockerBuildSpec} spec @returns {string[]} */
export function dockerCopyInputArguments(spec) {
  return [
    'cp',
    directoryContentsSource(spec.repoDir),
    `${spec.containerName}:${spec.containerRepoPath}`,
  ]
}

/** @param {DockerBuildSpec} spec @returns {string[]} */
export function dockerCopyArtifactArguments(spec) {
  return ['cp', `${spec.scannerName}:${spec.containerArtifactPath}`, spec.artifactDir]
}

/** @param {string} stdout */
export function parseArtifactScanUsage(stdout) {
  const match = /^([0-9]+) ([0-9]+)$/.exec(stdout.trim())
  if (!match) return null
  const bytes = Number(match[1])
  const entries = Number(match[2])
  if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(entries)) return null
  return { bytes, entries }
}

/** @param {DockerBuildSpec} spec @returns {string[]} */
export function dockerNetworkCreateArguments(spec) {
  const args = [
    'network',
    'create',
    '--driver',
    'bridge',
    '--label',
    'openflare.component=git-build',
    '--label',
    `openflare.runner=${spec.runnerId}`,
    '--label',
    `openflare.deployment=${spec.deploymentId}`,
  ]
  if (spec.resources.networkEgress === 'internal') {
    args.push('--internal')
  } else {
    // The holder is the only container with its own interface on this bridge;
    // the untrusted build later shares the holder namespace. No peer container
    // is legitimate, so disable inter-container communication as in the image
    // build network rather than relying only on the per-job network name.
    args.push('--opt', 'com.docker.network.bridge.enable_icc=false')
  }
  args.push(spec.networkName)
  return args
}

/** @param {DockerBuildSpec} spec @returns {string[]} */
export function dockerNetworkInspectArguments(spec) {
  return buildNetworkInspectArguments(spec.networkName)
}

/**
 * Docker CLI argv for the trusted network-policy holder. The holder owns the
 * build network namespace in bridge mode: the policy is installed and verified
 * before the untrusted build container joins that namespace. It runs as root
 * only because nftables needs NET_ADMIN, executes no build input and no shell,
 * and receives the pinned public resolvers the inherited Docker resolver
 * configuration may use.
 *
 * @param {DockerBuildSpec} spec
 * @param {string} image
 * @param {string[]} dnsServers
 * @returns {string[]}
 */
export function dockerNetworkHolderRunArguments(spec, image, dnsServers) {
  return [
    'run',
    '--detach',
    `--name=${spec.networkHolderName}`,
    '--label',
    'openflare.component=git-build',
    '--label',
    `openflare.runner=${spec.runnerId}`,
    '--label',
    `openflare.deployment=${spec.deploymentId}`,
    `--network=${spec.networkName}`,
    ...parseDnsServers(dnsServers, 'GIT_RUNNER_DNS_SERVERS').map((server) => `--dns=${server}`),
    '--user=0:0',
    '--read-only',
    '--cap-drop=ALL',
    '--cap-add=NET_ADMIN',
    '--security-opt=no-new-privileges',
    '--pids-limit=64',
    '--memory=64m',
    '--cpus=0.25',
    '--log-driver=none',
    '--stop-timeout=5',
    '--entrypoint=/bin/sleep',
    validateNetworkImage(image),
    'infinity',
  ]
}

/** @param {DockerBuildSpec} spec @returns {string[]} */
export function dockerNetworkRulesExecArguments(spec) {
  return buildNetworkRulesExecArguments(spec.networkHolderName)
}

/** @param {DockerBuildSpec} spec @returns {string[]} */
export function dockerNetworkVerifyExecArguments(spec) {
  return buildNetworkVerifyExecArguments(spec.networkHolderName)
}

/**
 * Host environment for the docker CLI. This is not container input; container
 * input is solely the explicit `--env` list in the spec.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string>}
 */
export function dockerHostEnvironment(env = process.env) {
  /** @type {Record<string, string>} */
  const result = { PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin' }
  for (const key of [
    'HOME',
    'DOCKER_HOST',
    'DOCKER_CONFIG',
    'DOCKER_CERT_PATH',
    'DOCKER_TLS_VERIFY',
    'XDG_RUNTIME_DIR',
  ]) {
    const value = env[key]
    if (value !== undefined) result[key] = value
  }
  return result
}

/**
 * Give the cloned repository to the build identity before it is copied into
 * the container volume. The artifact directory is not copied in and therefore
 * does not need to change ownership.
 *
 * @param {DockerBuildSpec} spec
 * @param {(path: string, uid: number, gid: number) => Promise<void>} [chown]
 */
export async function prepareBuildInput(spec, chown = chownTree) {
  const match = BUILD_USER.exec(spec.resources.user)
  if (!match) {
    throw new RunnerError('BUILD_CONTAINER_BOUNDARY_INVALID', 'build user is invalid', {
      step: 'build',
    })
  }
  const uid = Number(match[1])
  const gid = Number(match[2])
  try {
    await chown(spec.repoDir, uid, gid)
  } catch (cause) {
    throw new RunnerError(
      'BUILD_INFRASTRUCTURE_FAILED',
      `build workspace could not be handed to build user ${uid}:${gid} (the runner must run as root, or GIT_BUILDER_USER must match the runner uid)`,
      { cause, step: 'build' }
    )
  }
}

/**
 * The host-side input/output directories and their shared per-job budget.
 * These roots are measured before the untrusted build starts; after that the
 * tmpfs volume itself is the hard byte and inode boundary.
 *
 * @param {DockerBuildSpec} spec
 * @returns {{ roots: readonly string[], limits: import('./workspaceBudget.mjs').WorkspaceBudgetLimits }}
 */
export function buildWorkspaceBudget(spec) {
  return {
    roots: [spec.repoDir, spec.artifactDir],
    limits: {
      maxBytes: spec.resources.workspaceLimitBytes,
      maxEntries: spec.resources.workspaceLimitEntries,
    },
  }
}

/** Real Docker CLI executor. Tests inject a mock process runner; no Docker is required. */
export class DockerBuildExecutor {
  /**
   * @param {{ processRunner: { run(command: string, args: readonly string[], options?: object): Promise<import('openflare-runner-core').ProcessResult> }, dockerBinary?: string, image: string, resources: DockerBuildResources, runnerId: string, networkImage?: string | null, dnsServers?: string[], denyCidrs?: string[], redactor?: { redact(input: unknown): string, containsRegisteredSecret?(input: unknown): boolean }, hostEnv?: Record<string, string | undefined>, chown?: (path: string, uid: number, gid: number) => Promise<void>, measureWorkspace?: typeof measureWorkspaceUsage, sampleFilesystem?: typeof sampleFileSystemSpace }} options
   */
  constructor(options) {
    this.processRunner = options.processRunner
    this.dockerBinary = options.dockerBinary ?? 'docker'
    this.image = options.image
    this.resources = options.resources
    this.runnerId = options.runnerId
    this.networkImage =
      options.networkImage === undefined || options.networkImage === null
        ? null
        : validateNetworkImage(options.networkImage)
    this.dnsServers = parseDnsServers(options.dnsServers, 'GIT_RUNNER_DNS_SERVERS')
    this.denyCidrs = parseDenyCidrs(options.denyCidrs)
    this.redactor = options.redactor
    this.hostEnv = options.hostEnv
    this.chown = options.chown ?? chownTree
    this.measureWorkspace = options.measureWorkspace ?? measureWorkspaceUsage
    this.sampleFilesystem = options.sampleFilesystem ?? sampleFileSystemSpace
  }

  /**
   * @param {readonly string[]} args
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   * @param {{stdin?:string}} [input]
   * @returns {Promise<import('openflare-runner-core').ProcessResult>}
   */
  async runDocker(args, timeoutMs, signal, input = {}) {
    return this.processRunner.run(this.dockerBinary, args, {
      ...input,
      env: dockerHostEnvironment(this.hostEnv ?? process.env),
      timeoutMs,
      maxOutputBytes: this.resources.outputLimitBytes,
      signal,
    })
  }

  /** @param {import('openflare-runner-core').ProcessResult} result @param {string} operation */
  failureDetail(result, operation) {
    const detail = conciseText(this.redactor?.redact(result.stderr || result.stdout) ?? '', 400)
    return `${operation} exited with code ${result.code ?? 'unknown'}${detail ? `: ${detail}` : ''}`
  }

  /**
   * Run one fixed Docker operation and translate process, cancellation,
   * timeout, and nonzero-exit failures into build error types.
   *
   * @param {readonly string[]} args
   * @param {string} operation
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   * @param {{stdin?:string}} [input]
   */
  async requiredDocker(args, operation, timeoutMs, signal, input = {}) {
    /** @type {import('openflare-runner-core').ProcessResult} */
    let result
    try {
      result = await this.runDocker(args, timeoutMs, signal, input)
    } catch (cause) {
      throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', `${operation} could not be executed`, {
        cause,
        step: 'build',
      })
    }
    if (result.aborted) {
      throw new RunnerError('BUILD_CANCELED', 'build canceled by runner shutdown', {
        step: 'build',
      })
    }
    if (result.timedOut) {
      throw new RunnerError('BUILD_INFRASTRUCTURE_TIMEOUT', `${operation} timed out`, {
        step: 'build',
      })
    }
    if (result.code !== 0) {
      throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', this.failureDetail(result, operation), {
        step: 'build',
      })
    }
    return result
  }

  /**
   * Run one Docker operation in the bridge network-policy path. Every setup
   * failure is closed: untrusted input must never start on an unfiltered
   * bridge. These operations are part of the security boundary rather than
   * ordinary build infrastructure, so they keep the policy error type.
   *
   * @param {readonly string[]} args
   * @param {string} operation
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   * @param {{stdin?:string}} [input]
   */
  async requiredNetworkPolicyDocker(args, operation, timeoutMs, signal, input = {}) {
    /** @type {import('openflare-runner-core').ProcessResult} */
    let result
    try {
      result = await this.runDocker(args, timeoutMs, signal, input)
    } catch (cause) {
      throw new RunnerError('BUILD_NETWORK_POLICY_FAILED', `${operation} could not be executed`, {
        cause,
        step: 'build',
      })
    }
    if (result.aborted) {
      throw new RunnerError('BUILD_CANCELED', 'build canceled by runner shutdown', {
        step: 'build',
      })
    }
    if (result.timedOut) {
      throw new RunnerError('BUILD_NETWORK_POLICY_FAILED', `${operation} timed out`, {
        step: 'build',
      })
    }
    if (result.code !== 0) {
      throw new RunnerError('BUILD_NETWORK_POLICY_FAILED', this.failureDetail(result, operation), {
        step: 'build',
      })
    }
    return result
  }

  /**
   * Resolve the image used for the policy holder. The default is the running
   * git-runner image, which carries the pinned nftables userspace; an explicit
   * trusted operator override skips this lookup.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<string>}
   */
  async resolveNetworkImage(signal) {
    if (this.networkImage !== null) return this.networkImage
    const inspect = await this.requiredNetworkPolicyDocker(
      ['inspect', '--format', '{{.Image}}', hostname()],
      'git-runner network holder image lookup',
      10_000,
      signal
    )
    return validateNetworkImage(inspect.stdout.trim())
  }

  /**
   * Install and verify the bridge egress policy before any untrusted build
   * process exists. The holder starts directly on the per-job bridge and the
   * build container later joins `container:<holder>`; there is therefore no
   * window in which repository code can use an unfiltered bridge.
   *
   * @param {DockerBuildSpec} spec
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async installBridgeNetworkPolicy(spec, signal) {
    const inspect = await this.requiredNetworkPolicyDocker(
      dockerNetworkInspectArguments(spec),
      'git build network inspect',
      15_000,
      signal
    )
    const gatewayAddresses = parseNetworkGatewayAddresses(inspect.stdout)
    if (gatewayAddresses.length === 0) {
      throw new RunnerError(
        'BUILD_NETWORK_POLICY_FAILED',
        'the git build network did not expose a gateway address to deny',
        { step: 'build' }
      )
    }
    const image = await this.resolveNetworkImage(signal)
    // An explicit holder image can require a first local pull just like the
    // build image, so startup shares the bounded build timeout. The common
    // self-image path is already local and returns immediately.
    await this.requiredNetworkPolicyDocker(
      dockerNetworkHolderRunArguments(spec, image, this.dnsServers),
      'git build network holder startup',
      this.resources.timeoutMs,
      signal
    )
    const ruleset = buildEgressRuleset({
      denyCidrs: this.denyCidrs,
      resolvers: this.dnsServers,
      gatewayAddresses,
      publicTcpPorts: [80, 443],
    })
    await this.requiredNetworkPolicyDocker(
      dockerNetworkRulesExecArguments(spec),
      'git build network rule installation',
      15_000,
      signal,
      { stdin: ruleset }
    )
    const verify = await this.requiredNetworkPolicyDocker(
      dockerNetworkVerifyExecArguments(spec),
      'git build network rule verification',
      15_000,
      signal
    )
    if (
      !verifyEgressRuleset(verify.stdout, {
        denyCidrs: this.denyCidrs,
        resolvers: this.dnsServers,
        gatewayAddresses,
        publicTcpPorts: [80, 443],
      })
    ) {
      throw new RunnerError(
        'BUILD_NETWORK_POLICY_FAILED',
        'the installed git build network ruleset did not match the requested policy',
        { step: 'build' }
      )
    }
  }

  /**
   * Bounded redacted genuine tails of the build process output. These are
   * never a complete log: the process capture itself is byte-capped (and may
   * already be truncated, as flagged), ANSI/control sequences are
   * neutralized, registered control-plane/GitHub credentials are redacted,
   * and only the end of each stream is kept because that is where build
   * failures explain themselves.
   *
   * @param {import('openflare-runner-core').ProcessResult} result
   * @returns {{ stdoutTail: string, stderrTail: string, outputTruncated: boolean }}
   */
  logTails(result) {
    return {
      stdoutTail: redactedLogTail(result.stdout, this.redactor),
      stderrTail: redactedLogTail(result.stderr, this.redactor),
      outputTruncated: result.outputTruncated,
    }
  }

  /**
   * Measure the host-side input/output workspace before the untrusted build
   * starts. An unreadable workspace is a boundary failure, not a warning.
   *
   * @param {readonly string[]} roots
   * @param {import('./workspaceBudget.mjs').WorkspaceBudgetLimits} limits
   * @returns {Promise<import('./workspaceBudget.mjs').WorkspaceUsage>}
   */
  async measureBudget(roots, limits) {
    try {
      return await this.measureWorkspace(roots, limits)
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build workspace usage could not be measured',
        { cause, step: 'build' }
      )
    }
  }

  /**
   * Require enough host free space to copy the measured artifact while keeping
   * the same workspace-sized safety margin as the previous bind-mount design.
   * The tmpfs volume stops the untrusted build from filling the host disk, but
   * copy-out is still a trusted host write and must not consume the last free
   * bytes of a small or already-full filesystem.
   *
   * @param {DockerBuildSpec} spec
   * @param {{ bytes: number, entries: number }} usage
   */
  async assertArtifactCopyHeadroom(spec, usage) {
    const limits = {
      maxBytes: spec.resources.workspaceLimitBytes,
      maxEntries: spec.resources.workspaceLimitEntries,
    }
    const minFreeBytes = limits.maxBytes + usage.bytes
    const minFreeInodes = limits.maxEntries + usage.entries
    if (!Number.isSafeInteger(minFreeBytes) || !Number.isSafeInteger(minFreeInodes)) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build artifact copy safety margin is not a safe integer',
        { step: 'build' }
      )
    }
    /** @type {import('openflare-runner-core').FileSystemSpace} */
    let space
    try {
      space = await this.sampleFilesystem([spec.artifactDir])
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build artifact destination free space could not be measured',
        { cause, step: 'build' }
      )
    }
    if (space.filesystems !== 1) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build artifact destination free space could not be measured',
        { step: 'build' }
      )
    }
    let dimension
    try {
      dimension = fileSystemSpaceExceeded(space, { minFreeBytes, minFreeInodes })
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build artifact copy safety margin could not be evaluated',
        { cause, step: 'build' }
      )
    }
    if (dimension === null) return
    throw new RunnerError(
      'BUILD_LIMIT_EXCEEDED',
      'runner filesystem does not have enough free space to copy the build artifact within the workspace safety margin',
      {
        step: 'build',
        // Absolute host free capacity stays out of tenant-visible metadata.
        metadata: {
          workspaceBudget: {
            dimension,
            bytes: usage.bytes,
            entries: usage.entries,
            maxBytes: limits.maxBytes,
            maxEntries: limits.maxEntries,
          },
        },
      }
    )
  }

  /**
   * Force-remove the untrusted build container after the scanner has taken a
   * reference to the workspace volume. Removal kills every background process
   * in the container cgroup, so the artifact cannot mutate between measurement
   * and copy-out.
   *
   * @param {DockerBuildSpec} spec
   * @param {AbortSignal} [signal]
   */
  async removeBuildContainer(spec, signal) {
    /** @type {import('openflare-runner-core').ProcessResult} */
    let result
    try {
      result = await this.runDocker(['rm', '--force', spec.containerName], 15_000, signal)
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'docker build container removal could not be executed',
        { cause, step: 'build' }
      )
    }
    if (result.code !== 0 && missingDockerResource.test(result.stderr)) return
    if (result.aborted) {
      throw new RunnerError('BUILD_CANCELED', 'build canceled by runner shutdown', {
        step: 'build',
      })
    }
    if (result.timedOut) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_TIMEOUT',
        'docker build container removal timed out',
        {
          step: 'build',
        }
      )
    }
    if (result.code !== 0) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        this.failureDetail(result, 'docker build container removal'),
        { step: 'build' }
      )
    }
  }

  /**
   * Measure and copy the artifact from a quiescent read-only view of the
   * workspace volume. The scan is part of the hard boundary because tmpfs
   * accounts allocated blocks rather than the logical length of sparse files.
   * Copying only after the scan prevents a sparse artifact from expanding on
   * the runner filesystem beyond the workspace budget.
   *
   * @param {DockerBuildSpec} spec
   * @param {AbortSignal} [signal]
   * @returns {Promise<boolean>} whether artifact content existed to copy
   */
  async scanAndCopyArtifact(spec, signal) {
    await this.requiredDocker(
      dockerScannerRunArguments(spec),
      'docker artifact scanner startup',
      15_000,
      signal
    )
    await this.removeBuildContainer(spec, signal)
    /** @type {import('openflare-runner-core').ProcessResult} */
    let scan
    try {
      scan = await this.runDocker(
        dockerArtifactScanArguments(spec),
        this.resources.timeoutMs,
        signal
      )
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'docker artifact measurement could not be executed',
        { cause, step: 'build' }
      )
    }
    if (scan.aborted) {
      throw new RunnerError('BUILD_CANCELED', 'build canceled by runner shutdown', {
        step: 'build',
      })
    }
    if (scan.timedOut) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_TIMEOUT',
        'docker artifact measurement timed out',
        {
          step: 'build',
        }
      )
    }
    if (scan.code === ARTIFACT_SCAN_EXIT_MISSING) return false
    if (scan.code === ARTIFACT_SCAN_EXIT_INVALID) {
      throw new RunnerError(
        'BUILD_OUTPUT_INVALID',
        'build artifact contains a link or special file that cannot cross the trusted copy boundary',
        { step: 'build' }
      )
    }
    if (scan.code !== 0) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        this.failureDetail(scan, 'docker artifact measurement'),
        { step: 'build' }
      )
    }
    const usage = parseArtifactScanUsage(scan.stdout)
    if (usage === null) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'docker artifact measurement returned invalid data',
        { step: 'build' }
      )
    }
    const limits = {
      maxBytes: spec.resources.workspaceLimitBytes,
      maxEntries: spec.resources.workspaceLimitEntries,
    }
    if (usage.bytes > limits.maxBytes || usage.entries > limits.maxEntries) {
      throw workspaceBudgetFailure(
        {
          bytes: usage.bytes,
          entries: usage.entries,
          exceeded: usage.bytes > limits.maxBytes ? 'bytes' : 'entries',
        },
        limits
      )
    }
    await this.assertArtifactCopyHeadroom(spec, usage)
    await this.requiredDocker(
      dockerCopyArtifactArguments(spec),
      'docker artifact copy',
      this.resources.timeoutMs,
      signal
    )
    return true
  }

  /**
   * Execute one untrusted build inside an isolated container on a per-job
   * network. The only writable build workspace is a sized per-job tmpfs
   * volume. Trusted docker cp operations copy the clone in before the build
   * exec starts and the artifact out after every untrusted process has been
   * force-removed. Cleanup of containers, network and volume is unconditional.
   *
   * @param {{ job: import('openflare-runner-core').GitDeploymentJob, repoDir: string, artifactDir: string, signal?: AbortSignal, recordOutput?: import('openflare-runner-core').RecordOutput, buildEnvironment?: import('openflare-runner-core').BuildVariable[] }} request
   * @returns {Promise<{ stdoutTail: string, stderrTail: string, outputTruncated: boolean }>}
   */
  async execute(request) {
    const spec = createDockerBuildSpec(
      { image: this.image, resources: this.resources, runnerId: this.runnerId },
      request
    )
    const networkArgs = dockerNetworkCreateArguments(spec)
    const volumeArgs = dockerVolumeCreateArguments(spec)
    const copyInputArgs = dockerCopyInputArguments(spec)
    const env = request.buildEnvironment ?? []
    const stdin = buildEnvironmentInput(env)
    const hasInput = stdin !== undefined
    const privateOutput = env.some((item) => item.secret)
    const runArgs = dockerRunArguments(spec)
    const execArgs = dockerBuildExecArguments(spec, { hasInput })
    // Defense in depth: the plane-supplied build commands must never smuggle a
    // known control-plane/GitHub secret into the untrusted container, including
    // through a shell command line or environment assignment.
    if (
      this.redactor?.containsRegisteredSecret?.(execArgs.join('\n')) ||
      env.some((item) => this.redactor?.containsRegisteredSecret?.(item.value))
    ) {
      throw new RunnerError(
        'BUILD_CONTAINER_BOUNDARY_INVALID',
        'build command or environment contains a trusted secret',
        { step: 'build' }
      )
    }
    await prepareBuildInput(spec, this.chown)
    // Baseline before the container starts: a clone already past the budget
    // (for example a pathological repository) must not proceed to a build that
    // can write even more.
    const budget = buildWorkspaceBudget(spec)
    const preflight = await this.measureBudget(budget.roots, budget.limits)
    if (preflight.exceeded) throw workspaceBudgetFailure(preflight, budget.limits)
    // Keep the previous design's host free-space floor before starting any
    // Docker work. The exact artifact size is not known yet, so reserve one
    // full workspace budget; scanAndCopyArtifact checks the artifact size again
    // immediately before the host write.
    await this.assertArtifactCopyHeadroom(spec, { bytes: 0, entries: 0 })
    /** @type {{ stdoutTail: string, stderrTail: string, outputTruncated: boolean } | null} */
    let outcome = null
    /** @type {unknown} */
    let primaryError = null

    const cleanupOperations = dockerCleanupOperations(spec)
    try {
      // Pre-attempt reconciliation: a crashed runner can leak the fixed-name
      // containers, network or volume, and a hung build container survives the
      // process that owned its timeout. Remove leftovers before creating;
      // genuine removal failures fail the attempt honestly instead of colliding
      // later. This is inside the main try so even a reconciliation failure
      // reaches the unconditional cleanup below.
      /** @type {RunnerError | null} */
      let reconciliationError = null
      for (const cleanup of cleanupOperations) {
        try {
          const pre = await this.runDocker(cleanup.args, 15_000)
          if ((pre.code !== 0 || pre.timedOut) && !missingDockerResource.test(pre.stderr)) {
            reconciliationError ??= new RunnerError(
              'BUILD_INFRASTRUCTURE_FAILED',
              `stale build ${cleanup.resource} could not be removed before retry`,
              { step: 'build' }
            )
          }
        } catch (cause) {
          reconciliationError ??=
            cause instanceof RunnerError
              ? cause
              : new RunnerError(
                  'BUILD_INFRASTRUCTURE_FAILED',
                  'stale build resource cleanup could not be executed',
                  { cause, step: 'build' }
                )
        }
      }
      if (reconciliationError) throw reconciliationError

      await this.requiredDocker(networkArgs, 'docker network creation', 15_000, request.signal)
      if (spec.resources.networkEgress === 'bridge') {
        await this.installBridgeNetworkPolicy(spec, request.signal)
      }
      await this.requiredDocker(
        volumeArgs,
        'docker workspace volume creation',
        15_000,
        request.signal
      )
      // Image startup can include a first local pull on a freshly installed
      // runner, so it shares the bounded build timeout rather than the small
      // control-plane operation timeout used for network/volume management.
      await this.requiredDocker(
        runArgs,
        'docker build container startup',
        this.resources.timeoutMs,
        request.signal
      )
      await this.requiredDocker(
        copyInputArgs,
        'docker workspace copy',
        this.resources.timeoutMs,
        request.signal
      )

      /** @type {import('openflare-runner-core').ProcessResult} */
      let result
      try {
        result = await this.runDocker(execArgs, this.resources.timeoutMs, request.signal, {
          stdin,
        })
      } catch (cause) {
        throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'docker build could not be executed', {
          cause,
          step: 'build',
        })
      }
      await request.recordOutput?.('build', result)
      if (privateOutput) result = maskBuildOutput(result, env)
      if (result.aborted) {
        throw new RunnerError('BUILD_CANCELED', 'build canceled by runner shutdown', {
          step: 'build',
        })
      }
      if (result.timedOut) {
        throw new RunnerError('BUILD_TIMEOUT', 'build exceeded the configured timeout', {
          step: 'build',
          metadata: { buildLogTail: buildLogTailMetadata(this.logTails(result)) },
        })
      }
      if (result.code !== 0) {
        // 137 is SIGKILL. With the workspace and scratch tmpfs already added
        // to the container limit, an OOM kill means the build processes
        // themselves outgrew GIT_BUILDER_MEMORY; say so instead of leaving a
        // bare exit code.
        const detail = this.failureDetail(result, 'build')
        const message =
          result.code === 137
            ? `${detail} (killed, most often by the build memory limit; raise GIT_BUILDER_MEMORY if the build needs more process memory)`
            : detail
        throw new RunnerError('BUILD_FAILED', message, {
          step: 'build',
          metadata: { buildLogTail: buildLogTailMetadata(this.logTails(result)) },
        })
      }

      // Start the scanner while the idle workspace container still holds the
      // tmpfs mount, then remove that container. Scanner startup therefore
      // cannot lose the tmpfs contents, and removal kills every untrusted
      // background writer before measurement and copy-out.
      await this.scanAndCopyArtifact(spec, request.signal)
      outcome = this.logTails(result)
    } catch (error) {
      primaryError = error
    }

    /** @type {string[]} */
    const cleanupFailures = []
    for (const cleanup of cleanupOperations) {
      try {
        const result = await this.runDocker(cleanup.args, 15_000)
        if ((result.code !== 0 || result.timedOut) && !missingDockerResource.test(result.stderr)) {
          cleanupFailures.push(cleanup.resource)
        }
      } catch {
        cleanupFailures.push(cleanup.resource)
      }
    }

    if (primaryError) {
      if (primaryError instanceof RunnerError && cleanupFailures.length > 0) {
        primaryError.metadata = {
          ...primaryError.metadata,
          cleanupFailed: [...new Set(cleanupFailures)],
        }
      }
      throw primaryError
    }
    if (cleanupFailures.length > 0) {
      throw new RunnerError(
        'BUILD_CLEANUP_FAILED',
        `docker cleanup failed for: ${[...new Set(cleanupFailures)].join(', ')}`,
        { step: 'build' }
      )
    }
    if (!outcome) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'docker build did not produce a result',
        {
          step: 'build',
        }
      )
    }
    return outcome
  }
}

const missingDockerResource = /no such container|no such network|no such volume|not found/i

/** @param {DockerBuildSpec} spec */
function dockerCleanupOperations(spec) {
  const operations = [
    { args: ['rm', '--force', spec.containerName], resource: 'container' },
    { args: ['rm', '--force', spec.scannerName], resource: 'scanner container' },
  ]
  if (spec.resources.networkEgress === 'bridge') {
    operations.push({ args: ['rm', '--force', spec.networkHolderName], resource: 'network holder' })
  }
  operations.push(
    { args: ['network', 'rm', spec.networkName], resource: 'network' },
    { args: ['volume', 'rm', '--force', spec.volumeName], resource: 'workspace volume' }
  )
  return operations
}
