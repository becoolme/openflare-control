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
  FileSystemSpaceUsageTracker,
  sampleFileSystemSpace,
} from 'openflare-runner-core'
import { isAbsolute } from 'node:path'
import { dockerMemoryBytesWithinCeiling } from './memoryLimit.mjs'
import {
  DEFAULT_WORKSPACE_LIMIT_BYTES,
  measureWorkspaceUsage,
  workspaceBudgetFailure,
  workspaceUsageWithFileSystemSpace,
  WorkspaceBudgetWatcher,
  WORKSPACE_MONITOR_INTERVAL_MS,
} from './workspaceBudget.mjs'
/** `uid:gid`, both numeric — never a name the image could resolve to root. */
const BUILD_USER = /^([0-9]{1,10}):([0-9]{1,10})$/

/** `ulimit -f` units in non-POSIX bash are 1024-byte blocks; dash uses 512. */
const ULIMIT_BLOCK_BYTES = 1024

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
 * @property {string} image
 * @property {Record<string, string>} env
 * @property {{ source: string, target: string, readOnly: boolean }[]} mounts
 * @property {string} script
 * @property {DockerBuildResources} resources
 * @property {string} deploymentId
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

/** @param {import('openflare-runner-core').GitDeploymentJob} job */
export function containerWorkdir(job) {
  if (!isValidRootDirectory(job.rootDirectory)) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'job root directory is invalid', { step: 'build' })
  }
  return job.rootDirectory === '.' ? '/work/repo' : `/work/repo/${job.rootDirectory}`
}

/**
 * Build script executed inside the untrusted container. install/build commands
 * are intentionally shell fragments controlled by repository binding
 * configuration; they never execute through a host shell.
 *
 * The leading `RLIMIT_FSIZE` hard limit is a kernel-side backstop for the
 * single-file flood that bypasses sampling-based workspace budgets: a process
 * cannot raise its hard limit again, so no install/build child can write one
 * file larger than the job workspace budget. `ulimit -f` counts 1024-byte
 * blocks in non-POSIX shells and 512-byte blocks in POSIX shells, so using
 * 1024-byte blocks keeps the effective cap between half and all of the budget.
 *
 * @param {import('openflare-runner-core').GitDeploymentJob} job
 * @param {{ fileSizeLimitBytes?: number }} [options]
 * @returns {string}
 */
export function buildScriptForJob(job, options = {}) {
  const workdir = containerWorkdir(job)
  const fileSizeLimitBlocks = Math.max(
    1,
    Math.floor((options.fileSizeLimitBytes ?? DEFAULT_WORKSPACE_LIMIT_BYTES) / ULIMIT_BLOCK_BYTES)
  )
  const lines = [
    'set -eu',
    `ulimit -H -f ${fileSizeLimitBlocks} || { echo 'build workspace file-size limit could not be applied' >&2; exit 125; }`,
    `ulimit -S -f ${fileSizeLimitBlocks} || { echo 'build workspace file-size limit could not be applied' >&2; exit 125; }`,
    `cd ${shellQuote(workdir)}`,
  ]
  if (job.installCommand !== null) lines.push(job.installCommand, `cd ${shellQuote(workdir)}`)
  if (job.buildCommand !== null) lines.push(job.buildCommand, `cd ${shellQuote(workdir)}`)
  lines.push('mkdir -p /out/artifact')
  lines.push('of build --format openflare-artifact --output /out/artifact .')
  return `${lines.join('\n')}\n`
}

/** @param {string} path @param {string} name */
function validateBindPath(path, name) {
  if (!isAbsolute(path) || hasControlCharacters(path) || path.includes(',')) {
    throw new RunnerError('BUILD_INPUT_INVALID', `${name} is not a safe absolute bind path`, {
      step: 'build',
    })
  }
}

/**
 * Construct the complete declarative boundary for one untrusted build. No
 * caller-controlled environment or mounts are accepted here by design.
 *
 * @param {{ image: string, resources: DockerBuildResources }} options
 * @param {{ job: import('openflare-runner-core').GitDeploymentJob, repoDir: string, artifactDir: string }} request
 * @returns {DockerBuildSpec}
 */
export function createDockerBuildSpec(options, request) {
  validateBindPath(request.repoDir, 'repoDir')
  validateBindPath(request.artifactDir, 'artifactDir')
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
  const script = buildScriptForJob(request.job, {
    fileSizeLimitBytes: resources.workspaceLimitBytes,
  })
  return {
    containerName: `ofgb-${deploymentId}`,
    networkName: `ofgb-net-${deploymentId}`,
    image: options.image,
    deploymentId,
    env: {
      CI: 'true',
      HOME: '/tmp',
      OPENFLARE_ROOT_DIRECTORY: request.job.rootDirectory,
    },
    mounts: [
      { source: request.repoDir, target: '/work/repo', readOnly: false },
      { source: request.artifactDir, target: '/out', readOnly: false },
    ],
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
  const targets = spec.mounts.map((mount) => mount.target).sort()
  if (targets.length !== 2 || targets[0] !== '/out' || targets[1] !== '/work/repo') {
    fail('build container must mount exactly the job repo and artifact directories')
  }
  for (const mount of spec.mounts) {
    if (
      forbiddenSources.some(
        (forbidden) => mount.source === forbidden || mount.source.startsWith(`${forbidden}/`)
      )
    ) {
      fail('build container mount crosses the trusted-host boundary')
    }
  }
  for (const [key, value] of Object.entries(spec.env)) {
    if (/(TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|GITHUB|PLANE)/i.test(key)) {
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

/**
 * Docker CLI argv for the spec. argv construction is shell-free and includes
 * runtime resource constraints; wall-clock timeout is enforced by the runner.
 *
 * @param {DockerBuildSpec} spec
 * @param {{hasInput?:boolean, privateOutput?:boolean}} [mode]
 * @returns {string[]}
 */
export function dockerRunArguments(spec, mode = {}) {
  assertBuildContainerSpecIsolated(spec)
  const args = [
    'run',
    '--rm',
    `--name=${spec.containerName}`,
    `--network=${spec.networkName}`,
    '--label',
    'openflare.component=git-build',
    '--label',
    `openflare.deployment=${spec.deploymentId}`,
    `--user=${spec.resources.user}`,
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--pids-limit=${spec.resources.pidsLimit}`,
    `--memory=${spec.resources.memory}`,
    `--cpus=${spec.resources.cpus}`,
    // HOME=/tmp: world-writable sticky tmpfs so the unprivileged build user
    // can write caches (corepack, npm, pnpm) despite the read-only rootfs.
    '--tmpfs=/tmp:rw,nosuid,nodev,size=134217728,mode=1777',
    ...(mode.privateOutput
      ? ['--log-driver=none']
      : ['--log-driver=json-file', '--log-opt=max-size=8m', '--log-opt=max-file=1']),
    ...(mode.hasInput ? ['--interactive'] : []),
    '--stop-timeout=5',
  ]
  for (const mount of spec.mounts) {
    args.push(
      `--mount=type=bind,source=${mount.source},target=${mount.target}${mount.readOnly ? ',readonly' : ''}`
    )
  }
  args.push('--workdir=/work/repo')
  for (const [key, value] of Object.entries(spec.env)) args.push(`--env=${key}=${value}`)
  const initialize = mode.hasInput
    ? 'unset OPENFLARE_ENV_READY; . /dev/stdin && [ "$OPENFLARE_ENV_READY" = 1 ] || exit 125; unset OPENFLARE_ENV_READY\n'
    : ''
  args.push('--entrypoint=/bin/sh', spec.image, '-lc', initialize + spec.script)
  return args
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
    `openflare.deployment=${spec.deploymentId}`,
  ]
  if (spec.resources.networkEgress === 'internal') args.push('--internal')
  args.push(spec.networkName)
  return args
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
 * Give the two bind-mount sources to the build identity before the container
 * starts. The clone is written by the runner (root), so without this an
 * unprivileged build could not install dependencies or write /out.
 *
 * @param {DockerBuildSpec} spec
 * @param {(path: string, uid: number, gid: number) => Promise<void>} [chown]
 */
export async function prepareBuildMounts(spec, chown = chownTree) {
  const match = BUILD_USER.exec(spec.resources.user)
  if (!match) {
    throw new RunnerError('BUILD_CONTAINER_BOUNDARY_INVALID', 'build user is invalid', {
      step: 'build',
    })
  }
  const uid = Number(match[1])
  const gid = Number(match[2])
  for (const mount of spec.mounts) {
    try {
      await chown(mount.source, uid, gid)
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        `build workspace could not be handed to build user ${uid}:${gid} (the runner must run as root, or GIT_BUILDER_USER must match the runner uid)`,
        { cause, step: 'build' }
      )
    }
  }
}

/**
 * The writable bind-mount sources and their shared per-job budget.
 *
 * @param {DockerBuildSpec} spec
 * @returns {{ roots: readonly string[], limits: import('./workspaceBudget.mjs').WorkspaceBudgetLimits }}
 */
export function buildWorkspaceBudget(spec) {
  return {
    roots: spec.mounts.map((mount) => mount.source),
    limits: {
      maxBytes: spec.resources.workspaceLimitBytes,
      maxEntries: spec.resources.workspaceLimitEntries,
    },
  }
}

/** Real Docker CLI executor. Tests inject a mock process runner; no Docker is required. */
export class DockerBuildExecutor {
  /**
   * @param {{ processRunner: { run(command: string, args: readonly string[], options?: object): Promise<import('openflare-runner-core').ProcessResult> }, dockerBinary?: string, image: string, resources: DockerBuildResources, redactor?: { redact(input: unknown): string, containsRegisteredSecret?(input: unknown): boolean }, hostEnv?: Record<string, string | undefined>, chown?: (path: string, uid: number, gid: number) => Promise<void>, measureWorkspace?: typeof measureWorkspaceUsage, sampleFilesystem?: typeof sampleFileSystemSpace, workspaceMonitorIntervalMs?: number }} options
   */
  constructor(options) {
    this.processRunner = options.processRunner
    this.dockerBinary = options.dockerBinary ?? 'docker'
    this.image = options.image
    this.resources = options.resources
    this.redactor = options.redactor
    this.hostEnv = options.hostEnv
    this.chown = options.chown ?? chownTree
    this.measureWorkspace = options.measureWorkspace ?? measureWorkspaceUsage
    this.sampleFilesystem = options.sampleFilesystem ?? sampleFileSystemSpace
    this.workspaceMonitorIntervalMs =
      options.workspaceMonitorIntervalMs ?? WORKSPACE_MONITOR_INTERVAL_MS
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
   * Measure the writable workspace mounts. An unreadable workspace is a
   * boundary failure, not a warning: the budget cannot be proven while a
   * hostile build may be writing.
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
   * Sample filesystem-level free-space counters for the workspace filesystem. This is
   * part of the enforcement boundary, so unsupported or unreadable counters
   * fail the build closed rather than silently re-enabling the gap they close.
   *
   * @param {readonly string[]} roots
   * @returns {Promise<import('openflare-runner-core').FileSystemSpace>}
   */
  async measureFilesystem(roots) {
    try {
      return await this.sampleFilesystem(roots)
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build workspace filesystem usage could not be measured',
        { cause, step: 'build' }
      )
    }
  }

  /**
   * Measure visible workspace usage first and filesystem free space
   * immediately after it. That order reduces the rename race in the sampling
   * itself: bytes written to an unlinked-but-open file before or during the
   * walk are still charged in the later kernel counters.
   *
   * The returned filesystem sample is exposed so the executor can retain the
   * pre-write baseline. When no tracker is supplied the usage delta is zero
   * and the absolute free-space floor is the filesystem preflight check.
   *
   * @param {readonly string[]} roots
   * @param {import('./workspaceBudget.mjs').WorkspaceBudgetLimits} limits
   * @param {FileSystemSpaceUsageTracker | null} [usageTracker]
   * @param {{ bytes: number, entries: number } | null} [baselineVisible] visible usage captured with the filesystem baseline
   * @returns {Promise<{ usage: import('./workspaceBudget.mjs').WorkspaceUsage, filesystem: import('openflare-runner-core').FileSystemSpace | null }>}
   */
  async measureBudgetWithFileSystemSpace(
    roots,
    limits,
    usageTracker = null,
    baselineVisible = null
  ) {
    const visible = await this.measureBudget(roots, limits)
    if (visible.exceeded !== null) return { usage: visible, filesystem: null }
    const filesystem = await this.measureFilesystem(roots)
    if (filesystem.filesystems !== 1) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build workspace filesystem usage could not be measured',
        { step: 'build' }
      )
    }
    /** @type {import('openflare-runner-core').FileSystemSpaceUsage} */
    let filesystemUsage
    try {
      filesystemUsage = usageTracker?.observe(filesystem) ?? { usedBytes: 0, usedInodes: null }
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build workspace filesystem usage could not be measured',
        { cause, step: 'build' }
      )
    }
    return {
      usage: workspaceUsageWithFileSystemSpace(
        visible,
        filesystemUsage,
        filesystem,
        limits,
        baselineVisible
      ),
      filesystem,
    }
  }

  /**
   * Stop the untrusted container once its workspace crosses the budget. The
   * `docker run` client then exits; the typed limit failure is raised by
   * `execute` after the watcher state and final measurement are known.
   *
   * @param {string} containerName
   */
  async killBuildContainer(containerName) {
    const missing = /no such container|not found/i
    let stopNeeded = false
    try {
      const killed = await this.runDocker(['kill', containerName], 15_000)
      if (missing.test(killed.stderr)) return
      stopNeeded = killed.code !== 0 || killed.timedOut || killed.aborted
    } catch {
      stopNeeded = true
    }
    if (!stopNeeded) return
    /** @type {unknown} */
    let lastError = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const removed = await this.runDocker(['rm', '--force', containerName], 15_000)
        if (
          (removed.code === 0 && !removed.timedOut && !removed.aborted) ||
          missing.test(removed.stderr)
        ) {
          return
        }
        lastError = new Error('docker rm --force did not stop the build container')
      } catch (error) {
        lastError = error
      }
    }
    throw new RunnerError(
      'BUILD_INFRASTRUCTURE_FAILED',
      'build container could not be stopped after workspace enforcement',
      { cause: lastError, step: 'build' }
    )
  }

  /**
   * @param {{ breach: import('./workspaceBudget.mjs').WorkspaceUsage | null, measurementError: unknown, actionError?: unknown }} watch
   * @param {import('./workspaceBudget.mjs').WorkspaceBudgetLimits} limits
   * @returns {RunnerError | null}
   */
  budgetFailureFrom(watch, limits) {
    if (watch.actionError !== null && watch.actionError !== undefined) {
      return new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build container could not be stopped after workspace enforcement',
        { cause: watch.actionError, step: 'build' }
      )
    }
    if (watch.measurementError) {
      return new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build workspace usage could not be measured',
        { cause: watch.measurementError, step: 'build' }
      )
    }
    if (watch.breach) return workspaceBudgetFailure(watch.breach, limits)
    return null
  }

  /**
   * Execute one untrusted build inside a one-shot container on a per-job
   * network. Cleanup of both container and network is unconditional.
   *
   * @param {{ job: import('openflare-runner-core').GitDeploymentJob, repoDir: string, artifactDir: string, signal?: AbortSignal, recordOutput?: import('openflare-runner-core').RecordOutput, buildEnvironment?: import('openflare-runner-core').BuildVariable[] }} request
   * @returns {Promise<{ stdoutTail: string, stderrTail: string, outputTruncated: boolean }>}
   */
  async execute(request) {
    const spec = createDockerBuildSpec({ image: this.image, resources: this.resources }, request)
    const networkArgs = dockerNetworkCreateArguments(spec)
    const env = request.buildEnvironment ?? []
    const stdin = buildEnvironmentInput(env)
    const privateOutput = env.some((item) => item.secret)
    const runArgs = dockerRunArguments(spec, { hasInput: stdin !== undefined, privateOutput })
    // Defense in depth: the plane-supplied build commands must never smuggle a
    // known control-plane/GitHub secret into the untrusted container, including
    // through a shell command line or environment assignment.
    if (
      this.redactor?.containsRegisteredSecret?.(runArgs.join('\n')) ||
      env.some((item) => this.redactor?.containsRegisteredSecret?.(item.value))
    ) {
      throw new RunnerError(
        'BUILD_CONTAINER_BOUNDARY_INVALID',
        'build command or environment contains a trusted secret',
        { step: 'build' }
      )
    }
    await prepareBuildMounts(spec, this.chown)
    // Baseline before the container starts: a clone already past the budget
    // (for example a pathological repository) must not proceed to a build that
    // can write even more.
    const budget = buildWorkspaceBudget(spec)
    const preflight = await this.measureBudgetWithFileSystemSpace(budget.roots, budget.limits)
    if (preflight.usage.exceeded) throw workspaceBudgetFailure(preflight.usage, budget.limits)
    /** @type {{ stdoutTail: string, stderrTail: string, outputTruncated: boolean } | null} */
    let outcome = null
    /** @type {unknown} */
    let primaryError = null

    try {
      // Pre-attempt reconciliation: a crashed runner can leak the fixed-name
      // container/network, and a hung build container survives the process that
      // owned its timeout. Remove leftovers before creating; genuine removal
      // failures fail the attempt honestly instead of colliding later. This is
      // inside the main try so even a reconciliation failure reaches the
      // unconditional container/network cleanup below.
      /** @type {RunnerError | null} */
      let reconciliationError = null
      for (const args of [
        ['rm', '--force', spec.containerName],
        ['network', 'rm', spec.networkName],
      ]) {
        try {
          const pre = await this.runDocker(args, 15_000)
          const missing = /no such container|not found|no such network/i.test(pre.stderr)
          if ((pre.code !== 0 || pre.timedOut) && !missing) {
            reconciliationError ??= new RunnerError(
              'BUILD_INFRASTRUCTURE_FAILED',
              `stale build ${args[0] === 'rm' ? 'container' : 'network'} could not be removed before retry`,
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

      let network
      try {
        network = await this.runDocker(networkArgs, 15_000, request.signal)
      } catch (cause) {
        throw new RunnerError(
          'BUILD_INFRASTRUCTURE_FAILED',
          'docker network creation could not be executed',
          {
            cause,
            step: 'build',
          }
        )
      }
      if (network.aborted) {
        throw new RunnerError('BUILD_CANCELED', 'build canceled by runner shutdown', {
          step: 'build',
        })
      }
      if (network.code !== 0 || network.timedOut) {
        throw new RunnerError(
          network.timedOut ? 'BUILD_INFRASTRUCTURE_TIMEOUT' : 'BUILD_INFRASTRUCTURE_FAILED',
          network.timedOut
            ? 'docker network creation timed out'
            : this.failureDetail(network, 'docker network creation'),
          { step: 'build' }
        )
      }

      // Rebase the filesystem counters immediately before the untrusted
      // writer starts. The first preflight keeps an already-over-budget clone
      // from creating Docker resources; this second sample minimises trusted
      // setup noise inside the allocation window without allowing the
      // untrusted container to start when the safety margin is gone.
      const baselineMeasurement = await this.measureBudgetWithFileSystemSpace(
        budget.roots,
        budget.limits
      )
      if (baselineMeasurement.usage.exceeded) {
        throw workspaceBudgetFailure(baselineMeasurement.usage, budget.limits)
      }
      if (baselineMeasurement.filesystem === null) {
        throw new RunnerError(
          'BUILD_INFRASTRUCTURE_FAILED',
          'build workspace filesystem usage could not be measured',
          { step: 'build' }
        )
      }
      const filesystemUsageTracker = new FileSystemSpaceUsageTracker(baselineMeasurement.filesystem)
      // Filesystem deltas begin after the clone and context pack, while the
      // workspace budget is a total per-job budget. Carry the baseline's
      // visible usage into the filesystem-accounted total so a build cannot
      // spend the same budget once in checked-out content and again in writes
      // hidden from the directory walk.
      const baselineVisible = {
        bytes: baselineMeasurement.usage.bytes,
        entries: baselineMeasurement.usage.entries,
      }
      const measureWithFileSystemSpace = async () =>
        (
          await this.measureBudgetWithFileSystemSpace(
            budget.roots,
            budget.limits,
            filesystemUsageTracker,
            baselineVisible
          )
        ).usage

      let result
      const watcher = new WorkspaceBudgetWatcher({
        roots: budget.roots,
        limits: budget.limits,
        intervalMs: this.workspaceMonitorIntervalMs,
        measure: measureWithFileSystemSpace,
        onExceeded: () => this.killBuildContainer(spec.containerName),
      }).start()
      /** @type {{ breach: import('./workspaceBudget.mjs').WorkspaceUsage | null, measurementError: unknown, actionError: unknown } | null} */
      let watch = null
      try {
        result = await this.runDocker(runArgs, this.resources.timeoutMs, request.signal, {
          stdin,
        })
      } catch (cause) {
        watch = await watcher.stop()
        const limited = this.budgetFailureFrom(watch, budget.limits)
        if (limited) throw limited
        throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'docker build could not be executed', {
          cause,
          step: 'build',
        })
      }
      watch = await watcher.stop()
      await request.recordOutput?.('build', result)
      if (privateOutput) result = maskBuildOutput(result, env)
      // A breach the sampler saw kills the container, but a build can also
      // finish (or be killed) before the next sample. The final measurement
      // rejects visible allocation the polling loop did not observe plus any
      // filesystem allocation still charged at that point; transient writes
      // already released by container exit are why the live watcher is primary.
      const watchedFailure = this.budgetFailureFrom(watch, budget.limits)
      if (watchedFailure) throw watchedFailure
      const finalUsage = await measureWithFileSystemSpace()
      if (finalUsage.exceeded) throw workspaceBudgetFailure(finalUsage, budget.limits)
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
        throw new RunnerError('BUILD_FAILED', this.failureDetail(result, 'build'), {
          step: 'build',
          metadata: { buildLogTail: buildLogTailMetadata(this.logTails(result)) },
        })
      }
      outcome = this.logTails(result)
    } catch (error) {
      primaryError = error
    }

    /** @type {string[]} */
    const cleanupFailures = []
    const cleanupCommands = [
      ['rm', '--force', spec.containerName],
      ['network', 'rm', spec.networkName],
    ]
    for (const args of cleanupCommands) {
      try {
        const cleanup = await this.runDocker(args, 15_000)
        const missingResource =
          args[0] === 'rm'
            ? /no such container|not found/i.test(cleanup.stderr)
            : /no such network|not found/i.test(cleanup.stderr)
        if ((cleanup.code !== 0 || cleanup.timedOut) && !missingResource) {
          cleanupFailures.push(args[0] === 'rm' ? 'container' : 'network')
        }
      } catch {
        cleanupFailures.push(args[0] === 'rm' ? 'container' : 'network')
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
