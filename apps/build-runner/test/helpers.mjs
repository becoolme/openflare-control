import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { IMAGE_BUILD_STAGE_LOG_BYTES } from 'openflare-runner-core'

export const RUNNER_ID = 'build-runner-test'
export const BUILD_ID = 'bld_0123456789abcdef01234567'
export const DEPLOYMENT_ID = 'dep_0123456789abcdef0123'
export const BUILD_SECRET = 'build-secret-0123456789abcdef'
export const PUSH_PASSWORD = 'push-password-0123456789abcdef'

/** @param {Partial<import('../lib/config.mjs').BuildRunnerConfig>} [overrides] */
export function config(overrides = {}) {
  return /** @type {import('../lib/config.mjs').BuildRunnerConfig} */ ({
    planeUrl: 'http://plane.test',
    bearerToken: 'b'.repeat(32),
    runnerId: RUNNER_ID,
    pollIntervalMs: 10,
    heartbeatIntervalMs: 1000,
    leaseMarginMs: 100,
    planeTimeoutMs: 1000,
    shutdownGraceMs: 30_000,
    workspaceRoot: '/tmp/openflare-build-runner-test',
    cacheRoot: '/tmp/openflare-build-cache-test',
    cacheMode: 'off',
    cacheConfig: {
      mode: 'off',
      enabled: false,
      maxPercent: 20,
      maxBytes: 0,
      minBytes: 2 * 1024 ** 3,
      ttlHours: 168,
      ttlMs: 168 * 3_600_000,
      targetPercent: 90,
      perOwnerMaxBytes: 0,
      perOwnerMaxEntries: 64,
      evictionIntervalMs: 900_000,
      workerIdleMs: 600_000,
      filesystemTotalBytes: 100 * 1024 ** 3,
      capBytes: 20 * 1024 ** 3,
      targetBytes: 18 * 1024 ** 3,
    },
    cacheWorkerIdleMs: 600_000,
    cacheLeaseMs: 120_000,
    runtime: 'auto',
    ...overrides,
  })
}

/**
 * @param {Record<string, unknown>} [overrides]
 * @returns {import('../lib/claim.mjs').BuildClaim}
 */
export function buildClaim(overrides = {}) {
  return /** @type {import('../lib/claim.mjs').BuildClaim} */ (
    /** @type {unknown} */ ({
      buildId: BUILD_ID,
      runnerId: RUNNER_ID,
      status: 'PREPARING',
      deploymentId: DEPLOYMENT_ID,
      teamId: 'team-a',
      projectId: 'prj_1',
      environmentId: 'env_1',
      cellId: 'cell-a',
      containerId: 'ctr_1',
      containerName: 'api',
      strategy: 'dockerfile',
      strategyVersion: 'dockerfile-v1',
      templateId: null,
      cachePolicy: { mode: 'off' },
      protectedOwners: [],
      protectedOwnersAvailable: true,
      context: {
        sha256: 'a'.repeat(64),
        bytes: 4096,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      dockerfile: 'Dockerfile',
      target: null,
      buildArgs: { NODE_ENV: 'production' },
      buildEnvironment: [{ name: 'NPM_TOKEN', secret: true, value: BUILD_SECRET }],
      push: {
        registry: 'registry.example.test',
        username: 'builder',
        password: PUSH_PASSWORD,
        repository: 'team-a/api',
        tag: `build-${BUILD_ID}`,
      },
      limits: {
        cpus: '2',
        memory: '2g',
        pidsLimit: 512,
        diskMb: 10_240,
        timeoutMs: 1_200_000,
        outputLimitBytes: 2 * 1024 * 1024,
        maxImageBytes: 5 * 1024 * 1024 * 1024,
      },
      attempt: 1,
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      heartbeatIntervalMs: 1000,
      ...overrides,
    })
  )
}

/** @param {Record<string, unknown>} [overrides] */
export function leaseView(overrides = {}) {
  return {
    buildId: BUILD_ID,
    runnerId: RUNNER_ID,
    deploymentId: DEPLOYMENT_ID,
    status: 'PREPARING',
    attempt: 1,
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    cancelRequested: false,
    supersedeRequested: false,
    ...overrides,
  }
}

export class FakePlaneClient {
  /**
   * @param {{
   *   claim?: unknown,
   *   heartbeat?: (buildId: string, runnerId: string, attempt: number) => Promise<Record<string, unknown>>,
   *   context?: import('../lib/context.mjs').ContextDownload,
   * }} [options]
   */
  constructor(options = {}) {
    this.claim = options.claim ?? null
    this.heartbeat = options.heartbeat ?? (async () => leaseView())
    this.context = options.context ?? null
    /** @type {string[]} */
    this.contextDownloads = []
    /** @type {string[]} */
    this.claimCalls = []
    /** @type {number} */
    this.heartbeats = 0
    /** @type {{ buildId: string, runnerId: string, attempt: number, state: string, patch: Record<string, unknown> }[]} */
    this.transitions = []
    /** @type {{ buildId: string, stage: string, data: Record<string, unknown> }[]} */
    this.stageLogs = []
    /** @type {{ buildId: string, runnerId: string, completion: { attempt: number, digest: string, image: string } }[]} */
    this.completions = []
    /** @type {{ buildId: string, runnerId: string, failure: { attempt: number, errorCode: string, errorMessage?: string | null, step?: string, message?: string | null, metadata?: Record<string, unknown> } }[]} */
    this.failures = []
    /** @type {{ buildId: string, runnerId: string, attempt: number }[]} */
    this.releases = []
    /** @type {Error | null} */
    this.failError = null
    /** @type {Error | null} */
    this.releaseError = null
  }

  /**
   * @param {string} runnerId
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async claimBuild(runnerId) {
    this.claimCalls.push(runnerId)
    return /** @type {Record<string, unknown> | null} */ (this.claim)
  }

  /**
   * @param {string} buildId
   * @param {string} runnerId
   * @param {number} attempt
   * @param {AbortSignal} signal
   * @returns {Promise<import('../lib/context.mjs').ContextDownload>}
   */
  async downloadContext(buildId, runnerId, attempt, signal) {
    if (signal.aborted) throw new Error('context download aborted')
    this.contextDownloads.push(buildId)
    if (this.context === null) throw new Error('fake plane has no build context')
    return this.context
  }

  /**
   * @param {string} buildId
   * @param {string} runnerId
   * @param {number} attempt
   */
  async heartbeatBuild(buildId, runnerId, attempt) {
    this.heartbeats += 1
    return this.heartbeat(buildId, runnerId, attempt)
  }

  /**
   * @param {string} buildId
   * @param {string} runnerId
   * @param {number} attempt
   * @param {string} state
   * @param {Record<string, unknown>} [patch]
   */
  async transitionBuild(buildId, runnerId, attempt, state, patch = {}) {
    this.transitions.push({ buildId, runnerId, attempt, state, patch })
    return leaseView({ status: state })
  }

  /**
   * @param {string} buildId
   * @param {string} stage
   * @param {Record<string, unknown>} data
   */
  async putStageLog(buildId, stage, data) {
    // Mirror the plane bound so a runner-side oversize capture fails here
    // the way it would against the real endpoint.
    const bytes =
      Buffer.byteLength(String(data.stdout ?? '')) + Buffer.byteLength(String(data.stderr ?? ''))
    if (bytes > IMAGE_BUILD_STAGE_LOG_BYTES) {
      throw new Error(`stage log exceeds the ${IMAGE_BUILD_STAGE_LOG_BYTES}-byte plane limit`)
    }
    this.stageLogs.push({ buildId, stage, data })
  }

  /**
   * Release a claimed attempt the way the plane does: requeue it for the
   * next attempt while budget remains, otherwise leave nothing claimable.
   *
   * @param {string} buildId
   * @param {string} runnerId
   * @param {number} attempt
   */
  async releaseBuild(buildId, runnerId, attempt) {
    if (this.releaseError) throw this.releaseError
    this.releases.push({ buildId, runnerId, attempt })
    if (attempt < 2) {
      this.claim = buildClaim({ attempt: attempt + 1 })
      return leaseView({ status: 'QUEUED', attempt })
    }
    this.claim = null
    return leaseView({ status: 'FAILED', attempt })
  }

  /**
   * @param {string} buildId
   * @param {string} runnerId
   * @param {{ attempt: number, digest: string, image: string }} completion
   */
  async completeBuild(buildId, runnerId, completion) {
    this.completions.push({ buildId, runnerId, completion })
    return leaseView({ status: 'SUCCEEDED' })
  }

  /**
   * @param {string} buildId
   * @param {string} runnerId
   * @param {{ attempt: number, errorCode: string, errorMessage?: string | null, step?: string, message?: string | null, metadata?: Record<string, unknown> }} failure
   */
  async failBuild(buildId, runnerId, failure) {
    if (this.failError) throw this.failError
    this.failures.push({ buildId, runnerId, failure })
    return leaseView({ status: 'FAILED' })
  }
}

export class FakeWorkspaceManager {
  /**
   * @param {{ files?: Record<string, string> }} [options] context files written
   *   into every workspace. Defaults to one readable Dockerfile so the runner's
   *   build-time strategy resolution succeeds.
   */
  constructor(options = {}) {
    /** @type {string[]} */
    this.created = []
    /** @type {string[]} */
    this.cleaned = []
    this.files = options.files ?? { Dockerfile: 'FROM scratch\n' }
    /** @type {string[]} */
    this.roots = []
  }

  /** @param {string} id */
  async create(id) {
    this.created.push(id)
    const rootDir = await mkdtemp(join(tmpdir(), 'ofbr-workspace-'))
    const repoDir = join(rootDir, 'repo')
    const artifactDir = join(rootDir, 'artifact')
    const homeDir = join(rootDir, 'home')
    for (const directory of [repoDir, artifactDir, homeDir]) {
      await mkdir(directory, { recursive: true })
    }
    for (const [path, content] of Object.entries(this.files)) {
      const target = join(repoDir, path)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content)
    }
    this.roots.push(rootDir)
    return {
      rootDir,
      repoDir,
      artifactDir,
      homeDir,
      cleanup: async () => {
        this.cleaned.push(id)
        await rm(rootDir, { recursive: true, force: true })
      },
    }
  }
}

/** @param {string[]} [messages] */
export function muteLogger(messages = []) {
  return {
    /** @param {string} message */
    info: (message) => messages.push(message),
    /** @param {string} message */
    warn: (message) => messages.push(message),
    /** @param {string} message */
    error: (message) => messages.push(message),
  }
}

export class BlockingExecutor {
  /** @param {(() => void)} [onStart] */
  constructor(onStart) {
    this.started = false
    this.aborted = false
    this.completed = false
    this.onStart = onStart
  }

  /**
   * @param {import('../lib/executor.mjs').BuildExecutorInput} input
   * @returns {Promise<import('../lib/executor.mjs').BuildSuccess>}
   */
  async execute(input) {
    this.started = true
    this.onStart?.()
    input.assertActive('build')
    await new Promise((_, reject) => {
      const abort = () => {
        this.aborted = true
        reject(new Error('blocking executor aborted'))
      }
      if (input.signal.aborted) abort()
      else input.signal.addEventListener('abort', abort, { once: true })
    })
    this.completed = true
    return {
      outcome: 'succeeded',
      digest: `sha256:${'0'.repeat(64)}`,
      image: 'registry.example.test/team-a/api:build',
      effectiveDockerfile: 'FROM scratch\n',
    }
  }
}

export function deferred() {
  /** @type {(value?: unknown) => void} */
  let resolve = () => {}
  /** @type {(reason?: unknown) => void} */
  let reject = () => {}
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
