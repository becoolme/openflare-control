import test from 'node:test'
import assert from 'node:assert/strict'
import { RunnerError, validateGitDeploymentJob, Redactor } from 'openflare-runner-core'
import {
  gitBaseEnvironment,
  gitHubAuthEnvironment,
  gitHubBasicCredential,
  GitCloner,
  isSafeCloneRemote,
} from '../lib/gitClone.mjs'
import { GitHubProvider } from '../lib/providers/github.mjs'
import { DEFAULT_GIT_PROVIDER, GitProviderRegistry } from '../lib/providers/index.mjs'
import {
  fakeCloneWorkspaceBudget,
  testCommitSha,
  testDeploymentId,
  testInstallationToken,
  testJob,
} from './helpers.mjs'

function githubClientMock() {
  /** @type {Record<string, unknown>[]} */
  const calls = []
  return {
    calls,
    /** @param {string} installationId @param {unknown} [scope] */
    async createInstallationToken(installationId, scope) {
      calls.push({ type: 'token', installationId, scope })
      return { token: testInstallationToken, expiresAt: null }
    },
    /** @param {Record<string, unknown>} input */
    async createCommitStatus(input) {
      calls.push({ type: 'status', input })
    },
  }
}

/** @param {() => unknown} fn @param {string} code */
function assertRunnerError(fn, code) {
  assert.throws(fn, (error) => error instanceof RunnerError && error.code === code)
}

test('registry defaults to GitHub and rejects unknown or duplicate providers', () => {
  const github = new GitHubProvider(githubClientMock())
  const registry = new GitProviderRegistry([github])
  assert.equal(DEFAULT_GIT_PROVIDER, 'github')
  assert.deepEqual(registry.ids(), ['github'])
  assert.equal(registry.get(undefined), github)
  assert.equal(registry.get(null), github)
  assert.equal(registry.forJob(/** @type {never} */ (testJob())), github)
  assertRunnerError(() => registry.get('gitlab'), 'GIT_PROVIDER_UNSUPPORTED')
  assert.throws(() => new GitProviderRegistry([github, github]), /duplicate git provider github/)
})

test('registry refuses jobs whose repository shape the provider does not accept', () => {
  const registry = new GitProviderRegistry([new GitHubProvider(githubClientMock())])
  for (const overrides of [
    { repositoryOwner: '-bad' },
    { repositoryName: '..' },
    { installationId: 'conn-1' },
  ]) {
    assertRunnerError(
      () => registry.forJob(/** @type {never} */ (testJob(overrides))),
      'PLANE_JOB_INVALID'
    )
  }
})

test('GitHub provider mints the same installation token and clone source as before', async () => {
  const client = githubClientMock()
  const provider = new GitHubProvider(client)
  const job = /** @type {never} */ (testJob())
  const credential = await provider.createCloneCredential(job)
  assert.deepEqual(client.calls, [{ type: 'token', installationId: '123456', scope: undefined }])
  assert.deepEqual(credential, {
    token: testInstallationToken,
    secrets: [testInstallationToken, gitHubBasicCredential(testInstallationToken)],
  })
  assert.deepEqual(provider.cloneSource(job, credential), {
    remote: 'https://github.com/octo-org/worker-repo.git',
    authEnv: gitHubAuthEnvironment(testInstallationToken),
    secrets: [testInstallationToken, gitHubBasicCredential(testInstallationToken)],
    forbiddenConfigMarkers: ['x-access-token:'],
  })
})

test('GitHub provider asks the plane for a job-scoped token when no key is mounted', async () => {
  /** @type {Array<{ jobId?: string, statusId?: string, runnerId: string, installationId: string, repositoryName: string }>} */
  const requests = []
  const provider = new GitHubProvider(null, {
    tokenProvider: async (job) => {
      requests.push(job)
      return { token: testInstallationToken }
    },
  })
  const credential = await provider.createCloneCredential(/** @type {never} */ (testJob()))
  assert.deepEqual(requests, [
    {
      jobId: testDeploymentId,
      runnerId: 'runner-test',
      installationId: '123456',
      repositoryName: 'worker-repo',
    },
  ])
  assert.deepEqual(credential, {
    token: testInstallationToken,
    secrets: [testInstallationToken, gitHubBasicCredential(testInstallationToken)],
  })
})

test('GitHub provider refuses a plane-token job without a runner identity', async () => {
  let requested = false
  const provider = new GitHubProvider(null, {
    tokenProvider: async () => {
      requested = true
      return { token: testInstallationToken }
    },
  })
  await assert.rejects(
    provider.createCloneCredential(/** @type {never} */ (testJob({ runnerId: null }))),
    (error) => error instanceof RunnerError && error.code === 'PLANE_JOB_INVALID'
  )
  assert.equal(requested, false)
})

test('GitHub provider reports commit status with the existing API shape', async () => {
  const client = githubClientMock()
  const provider = new GitHubProvider(client)
  await provider.reportCommitStatus(
    /** @type {never} */ (testJob()),
    { token: testInstallationToken, secrets: [] },
    {
      state: 'pending',
      description: 'deployment started',
      context: 'openflare/git-deploy',
      targetUrl: null,
    }
  )
  assert.deepEqual(client.calls, [
    {
      type: 'status',
      input: {
        token: testInstallationToken,
        owner: 'octo-org',
        repo: 'worker-repo',
        sha: testCommitSha,
        state: 'pending',
        context: 'openflare/git-deploy',
        description: 'deployment started',
        targetUrl: null,
      },
    },
  ])
})

test('plane-token GitHub provider delivers commit statuses through a status-only client', async () => {
  // Regression: a keyless runner mints tokens through the plane (client=null),
  // but commit-status delivery only needs that token, not App signing
  // credentials, so it must go through the injected status client.
  /** @type {Array<{ jobId?: string, statusId?: string, runnerId: string, installationId: string, repositoryName: string }>} */
  const tokenRequests = []
  /** @type {Record<string, unknown>[]} */
  const statusCalls = []
  const provider = new GitHubProvider(null, {
    tokenProvider: async (job) => {
      tokenRequests.push(job)
      return { token: testInstallationToken }
    },
    statusClient: {
      /** @param {Record<string, unknown>} input */
      async createCommitStatus(input) {
        statusCalls.push(input)
      },
    },
  })
  const job = /** @type {never} */ ({
    ...testJob(),
    commitStatusId: 'cs0123456789abcdef01234567',
  })
  const credential = await provider.createCloneCredential(job)
  assert.deepEqual(tokenRequests, [
    {
      statusId: 'cs0123456789abcdef01234567',
      runnerId: 'runner-test',
      installationId: '123456',
      repositoryName: 'worker-repo',
    },
  ])
  await provider.reportCommitStatus(job, credential, {
    state: 'success',
    description: 'deployment succeeded',
    context: 'openflare/git-deploy',
    targetUrl: null,
  })
  assert.deepEqual(statusCalls, [
    {
      token: testInstallationToken,
      owner: 'octo-org',
      repo: 'worker-repo',
      sha: testCommitSha,
      state: 'success',
      context: 'openflare/git-deploy',
      description: 'deployment succeeded',
      targetUrl: null,
    },
  ])
})

test('GitHub provider refuses commit status when no status client is configured', async () => {
  const provider = new GitHubProvider(null, {
    tokenProvider: async () => ({ token: testInstallationToken }),
  })
  await assert.rejects(
    provider.reportCommitStatus(
      /** @type {never} */ (testJob()),
      { token: testInstallationToken, secrets: [] },
      { state: 'success', description: 'done', context: 'openflare/git-deploy', targetUrl: null }
    ),
    (error) => error instanceof RunnerError && error.code === 'GITHUB_APP_CREDENTIALS_UNAVAILABLE'
  )
})

test('clone remotes must be credential-free https URLs', () => {
  assert.equal(isSafeCloneRemote('https://github.com/octo-org/worker-repo.git'), true)
  assert.equal(isSafeCloneRemote('https://git.example.test:8443/group/sub/app.git'), true)
  for (const remote of [
    'http://github.com/o/r.git',
    'ssh://git@github.com/o/r.git',
    'file:///etc/passwd',
    'ext::sh -c id',
    'https://user:pass@github.com/o/r.git',
    'https://token@github.com/o/r.git',
    'https://github.com/o/r.git?x=1',
    'https://github.com/o/r.git#frag',
    'https://github.com/o/../r.git',
    'https://github.com/o/r .git',
    '',
    42,
  ]) {
    assert.equal(isSafeCloneRemote(remote), false, String(remote))
  }
})

test('GIT_ALLOW_PROTOCOL stays pinned to https for every provider', () => {
  assert.equal(gitBaseEnvironment('/tmp/home', { PATH: '/bin' }).GIT_ALLOW_PROTOCOL, 'https')
})

/** @param {string} [config] */
function recordingCloner(config = '[core]\n') {
  /** @type {{ args: readonly string[], env: Record<string, string> }[]} */
  const calls = []
  const redactor = new Redactor()
  const cloner = new GitCloner({
    ...fakeCloneWorkspaceBudget(),
    redactor,
    readFileImpl: async () => config,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    processRunner: {
      /** @param {string} _command @param {readonly string[]} args @param {{ env?: Record<string, string> }} [options] */
      async run(_command, args, options = {}) {
        calls.push({ args, env: options.env ?? {} })
        return {
          code: 0,
          signal: null,
          stdout: args.includes('rev-parse') ? `${testCommitSha}\n` : '',
          stderr: '',
          timedOut: false,
          aborted: false,
          outputTruncated: false,
        }
      },
    },
  })
  return { cloner, calls, redactor }
}

const forgeToken = 'forge-token-0123456789abcdef'
const forgeSource = () => ({
  remote: 'https://git.example.test/group/sub/app.git',
  authEnv: {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://git.example.test/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${forgeToken}`,
  },
  secrets: [forgeToken],
  forbiddenConfigMarkers: ['oauth2:'],
})

/** @param {Record<string, unknown>} [overrides] */
const cloneInput = (overrides = {}) => ({
  owner: 'group/sub',
  repo: 'app',
  commitSha: testCommitSha,
  destination: '/tmp/job/repo',
  homeDir: '/tmp/job/home',
  installationToken: forgeToken,
  hostEnv: { PATH: '/bin' },
  source: forgeSource(),
  ...overrides,
})

test('cloner uses a provider source remote with auth only in the fetch environment', async () => {
  const { cloner, calls, redactor } = recordingCloner()
  await cloner.cloneExactCommit(/** @type {never} */ (cloneInput()))
  const remoteCall = calls.find((call) => call.args.includes('remote'))
  assert.equal(remoteCall?.args.at(-1), 'https://git.example.test/group/sub/app.git')
  for (const call of calls) {
    assert.equal(call.env.GIT_ALLOW_PROTOCOL, 'https')
    assert.equal(call.args.join(' ').includes(forgeToken), false)
    if (call.args.includes('fetch')) {
      assert.equal(call.env.GIT_CONFIG_KEY_0, 'http.https://git.example.test/.extraheader')
      assert.equal(call.env.GIT_CONFIG_KEY_1, 'http.followRedirects')
      assert.equal(call.env.GIT_CONFIG_VALUE_1, 'false')
      assert.equal(call.env.GIT_CONFIG_KEY_2, 'http.curloptResolve')
      assert.equal(call.env.GIT_CONFIG_VALUE_2, 'git.example.test:443:93.184.216.34')
    } else {
      assert.equal(call.env.GIT_CONFIG_KEY_0, 'http.followRedirects')
      assert.equal(call.env.GIT_CONFIG_VALUE_0, 'false')
      assert.equal(call.env.GIT_CONFIG_KEY_1, undefined)
    }
  }
  assert.equal(redactor.redact(forgeToken).includes(forgeToken), false)
})

test('cloner rejects unsafe provider sources before running git', async () => {
  for (const source of [
    { ...forgeSource(), remote: 'https://user:pw@git.example.test/a.git' },
    { ...forgeSource(), remote: 'http://git.example.test/a.git' },
    { ...forgeSource(), authEnv: { GIT_SSH_COMMAND: 'sh -c id' } },
    { ...forgeSource(), secrets: [''] },
  ]) {
    const { cloner, calls } = recordingCloner()
    await assert.rejects(
      cloner.cloneExactCommit(/** @type {never} */ (cloneInput({ source }))),
      (error) => error instanceof RunnerError && error.code === 'GIT_CLONE_INPUT_INVALID'
    )
    assert.equal(calls.length, 0)
  }
})

test('cloner fails closed when provider secrets or markers persist in .git/config', async () => {
  for (const config of [`[x]\n\tv = ${forgeToken}\n`, '[x]\n\tv = oauth2:abc\n']) {
    const { cloner } = recordingCloner(config)
    await assert.rejects(
      cloner.cloneExactCommit(/** @type {never} */ (cloneInput())),
      (error) => error instanceof RunnerError && error.code === 'GIT_CREDENTIAL_PERSISTED'
    )
  }
})

test('job validation accepts an explicit or absent provider and rejects malformed ids', () => {
  assert.equal(validateGitDeploymentJob(testJob()).provider, undefined)
  assert.equal(validateGitDeploymentJob(testJob({ provider: 'github' })).provider, 'github')
  for (const provider of ['', 'GitHub', 'x', 'a b', 7]) {
    assertRunnerError(() => validateGitDeploymentJob(testJob({ provider })), 'PLANE_JOB_INVALID')
  }
  // GitHub shape rules still apply to GitHub jobs.
  assertRunnerError(
    () => validateGitDeploymentJob(testJob({ provider: 'github', repositoryOwner: '-x' })),
    'PLANE_JOB_INVALID'
  )
})
