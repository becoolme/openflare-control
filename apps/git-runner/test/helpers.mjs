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
    build: {
      cpus: '1',
      memory: '512m',
      pidsLimit: 128,
      timeoutMs: 1000,
      outputLimitBytes: 4096,
      networkEgress: 'internal',
      user: null,
    },
    ...overrides,
  })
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
