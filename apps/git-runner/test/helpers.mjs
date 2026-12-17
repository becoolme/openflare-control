export const testToken = 'git-runner-token-0123456789abcdef'
export const testInstallationToken = 'ghs_testinstallationtoken1234567890abcdef'
export const testCommitSha = '0123456789abcdef0123456789abcdef01234567'
export const testDeploymentId = 'gd0123456789abcdef01234567'

/** @param {Record<string, unknown>} [overrides] */
export function testJob(overrides = {}) {
  return {
    deploymentId: testDeploymentId,
    installationId: '123456',
    teamId: 'team-a',
    cellId: 'cell-a',
    workerId: 'worker-id',
    workerName: 'demo-worker',
    targetType: /** @type {'worker'} */ ('worker'),
    containerId: null,
    containerName: null,
    repositoryOwner: 'octo-org',
    repositoryName: 'worker-repo',
    repository: 'octo-org/worker-repo',
    branch: 'main',
    ref: 'refs/heads/main',
    commitSha: testCommitSha,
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
 * @param {Record<string, unknown>} [overrides]
 * @returns {import('../lib/config.mjs').GitRunnerConfig}
 */
export function testConfig(overrides = {}) {
  return /** @type {import('../lib/config.mjs').GitRunnerConfig} */ ({
    planeUrl: 'http://plane.test',
    bearerToken: testToken,
    bearerTokenName: 'GIT_RUNNER_TOKEN',
    runnerId: 'runner-test',
    pollIntervalMs: 100,
    heartbeatIntervalMs: 1000,
    leaseMarginMs: 200,
    planeTimeoutMs: 1000,
    githubTimeoutMs: 1000,
    githubAppId: '12345',
    githubPrivateKey: 'unused-in-unit-tests',
    githubApiUrl: 'http://github-api.test',
    commitStatusEnabled: true,
    consoleBaseUrl: 'https://console.example.test',
    workspaceRoot: '/tmp/openflare-git-runner-test',
    gitBinary: 'git',
    cloneTimeoutMs: 1000,
    builderImage: 'openflare-git-builder:test',
    dockerBinary: 'docker',
    networkImage: null,
    dnsServers: [
      '1.1.1.1',
      '1.0.0.1',
      '8.8.8.8',
      '8.8.4.4',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
    ],
    denyCidrs: [],
    ofBinary: '/usr/local/bin/of',
    artifactVerifyTimeoutMs: 5000,
    workerBaseDomain: null,
    verifyProbeMode: 'public',
    verifyProbeTimeoutMs: 500,
    verifyProbeWindowMs: 1000,
    build: {
      cpus: '1',
      memory: '512m',
      pidsLimit: 128,
      timeoutMs: 1000,
      outputLimitBytes: 4096,
      workspaceLimitBytes: 64 * 1024 * 1024,
      workspaceLimitEntries: 10_000,
      networkEgress: 'internal',
      user: '1000:1000',
    },
    ...overrides,
  })
}

/**
 * Clone budget inputs for tests whose git process and workspace are fake. The
 * filesystem sample has three times the configured budget in free bytes and
 * inodes, and the visible workspace starts empty without depending on the
 * host's real `/tmp/job` directories.
 */
export function fakeCloneWorkspaceBudget() {
  const build = testConfig().build
  return {
    workspaceLimits: {
      maxBytes: build.workspaceLimitBytes,
      maxEntries: build.workspaceLimitEntries,
    },
    measureWorkspace: async () => ({ bytes: 0, entries: 0, exceeded: null }),
    sampleFilesystem: async () => ({
      freeBytes: build.workspaceLimitBytes * 3,
      freeInodes: build.workspaceLimitEntries * 3,
      filesystems: 1,
    }),
  }
}

export function memoryLogger() {
  /** @type {{ level: string, message: string }[]} */
  const entries = []
  return {
    entries,
    /** @param {string} message */
    info(message) {
      entries.push({ level: 'info', message })
    },
    /** @param {string} message */
    warn(message) {
      entries.push({ level: 'warn', message })
    },
    /** @param {string} message */
    error(message) {
      entries.push({ level: 'error', message })
    },
  }
}

/** @param {number} status @param {unknown} payload */
export function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** @param {number} [length] */
export function sha256Hex(length = 64) {
  return 'a'.repeat(length)
}

/**
 * Deterministic clock implementing the runner's injectable timer interface.
 * Time only advances when the test calls `advance`; due timers fire
 * synchronously in deadline order.
 *
 * @param {number} [startMs] initial epoch milliseconds
 */
export function manualClock(startMs = 1_700_000_000_000) {
  let now = startMs
  let nextId = 1
  /** @type {Map<number, { fn: () => void, at: number }>} */
  const pending = new Map()
  return {
    now: () => now,
    /**
     * @param {() => void} fn
     * @param {number} ms
     * @returns {number}
     */
    setTimeout: (fn, ms) => {
      const id = nextId
      nextId += 1
      pending.set(id, { fn, at: now + Math.max(0, ms) })
      return id
    },
    /** @param {unknown} handle */
    clearTimeout: (handle) => {
      pending.delete(/** @type {number} */ (handle))
    },
    /** @returns {number} count of pending timers */
    get pendingCount() {
      return pending.size
    },
    /** @param {number} ms advance time and fire every timer that comes due */
    advance(ms) {
      now += ms
      for (;;) {
        /** @type {{ id: number, at: number } | null} */
        let earliest = null
        for (const [id, entry] of pending) {
          if (entry.at <= now && (earliest === null || entry.at < earliest.at)) {
            earliest = { id, at: entry.at }
          }
        }
        if (earliest === null) break
        const entry = pending.get(earliest.id)
        pending.delete(earliest.id)
        entry?.fn()
      }
    },
  }
}

/**
 * Flush pending promise continuations. Heartbeat callbacks and phase mocks
 * resolve in microtasks/immediates even when the clock is manual, so tests
 * advance the clock and then flush before asserting.
 *
 * @param {number} [rounds]
 */
export async function flushAsync(rounds = 8) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => {
      setTimeout(() => resolve(undefined), 0)
    })
  }
}

/**
 * Plane job DTO shape used for heartbeat/state responses: the lease fields the
 * supervisor consumes plus the execution identity.
 *
 * @param {Record<string, unknown>} [overrides]
 */
export function planeJobDto(overrides = {}) {
  return {
    deploymentId: testDeploymentId,
    runnerId: 'runner-test',
    status: 'BUILDING',
    leaseExpiresAt: null,
    heartbeatAt: null,
    cancelRequestedAt: null,
    ...overrides,
  }
}
