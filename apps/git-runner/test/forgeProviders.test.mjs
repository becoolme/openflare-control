import test from 'node:test'
import assert from 'node:assert/strict'
import { RunnerError } from '../lib/errors.mjs'
import { isSafeCloneRemote } from '../lib/gitClone.mjs'
import { isValidForgeBaseUrl, validateGitDeploymentJob } from '../lib/job.mjs'
import { PlaneClient } from '../lib/planeClient.mjs'
import { forgeBasicCredential, GiteaProvider, GitLabProvider } from '../lib/providers/forge.mjs'
import { GitHubProvider } from '../lib/providers/github.mjs'
import { GitProviderRegistry } from '../lib/providers/index.mjs'
import { jsonResponse, testCommitSha, testJob, testToken } from './helpers.mjs'

const CONNECTION_ID = 'gc0123456789abcdef01234567'
const FORGE_TOKEN = 'glpat-forge-token-0001'

/** @param {Record<string, unknown>} [overrides] @param {Record<string, unknown>} [connection] */
function forgeJob(overrides = {}, connection = {}) {
  const owner = /** @type {string} */ (overrides.repositoryOwner ?? 'platform/web')
  const name = /** @type {string} */ (overrides.repositoryName ?? 'site')
  return testJob({
    provider: 'gitlab',
    installationId: null,
    connectionId: CONNECTION_ID,
    repositoryOwner: owner,
    repositoryName: name,
    repository: `${owner}/${name}`,
    connection: {
      connectionId: CONNECTION_ID,
      baseUrl: 'https://git.example.test/forge',
      token: FORGE_TOKEN,
      tokenUsername: null,
      ...connection,
    },
    ...overrides,
  })
}

/** @param {() => unknown} fn @param {string} code */
function assertRunnerError(fn, code) {
  assert.throws(fn, (error) => error instanceof RunnerError && error.code === code)
}

/** @param {number} [status] */
function fetchRecorder(status = 201) {
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = []
  /** @type {typeof fetch} */
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init: /** @type {RequestInit} */ (init) })
    return new Response('{}', { status })
  }
  return { calls, fetchImpl }
}

const statusInput = /** @type {const} */ ({
  state: 'failure',
  description: 'build failed',
  context: 'openflare/git-deploy',
  targetUrl: 'https://console.example.test/workers/demo-worker',
})

test('forge base URLs must be canonical https without credentials, query or fragment', () => {
  assert.equal(isValidForgeBaseUrl('https://git.example.test'), true)
  assert.equal(isValidForgeBaseUrl('https://git.example.test:8443/forge'), true)
  for (const value of [
    'http://git.example.test',
    'https://git.example.test/',
    'https://user@git.example.test',
    'https://git.example.test?x=1',
    'https://git.example.test#x',
    'https://GIT.example.test',
    'https://git.example.test/a/../b',
    'https://git.example.test/a b',
    'file:///etc/passwd',
    42,
  ]) {
    assert.equal(isValidForgeBaseUrl(value), false, String(value))
  }
})

test('job validation requires connection scope and access for forge jobs', () => {
  const job = validateGitDeploymentJob(forgeJob())
  assert.equal(job.provider, 'gitlab')
  assert.equal(job.connection?.baseUrl, 'https://git.example.test/forge')
  assert.equal(validateGitDeploymentJob(forgeJob({ provider: 'gitea' })).provider, 'gitea')
  for (const job of [
    forgeJob({ installationId: '123456' }),
    forgeJob({ connectionId: null }),
    forgeJob({ connectionId: 'gc-bad' }),
    forgeJob({ connection: undefined }),
    forgeJob({}, { connectionId: 'gc9999999999999999999999zz' }),
    forgeJob({}, { baseUrl: 'http://git.example.test' }),
    forgeJob({}, { baseUrl: 'https://u:p@git.example.test' }),
    forgeJob({}, { token: 'short' }),
    forgeJob({}, { token: 'has space in token' }),
    forgeJob({}, { tokenUsername: 'bad user' }),
    testJob({ connectionId: CONNECTION_ID }),
  ]) {
    assertRunnerError(() => validateGitDeploymentJob(job), 'PLANE_JOB_INVALID')
  }
})

test('registry dispatches forge jobs and enforces each forge path shape', () => {
  const gitlab = new GitLabProvider()
  const gitea = new GiteaProvider()
  const registry = new GitProviderRegistry([
    new GitHubProvider({
      createInstallationToken: async () => ({ token: 'x', expiresAt: null }),
      createCommitStatus: async () => {},
    }),
    gitlab,
    gitea,
  ])
  assert.deepEqual(registry.ids(), ['github', 'gitlab', 'gitea'])
  assert.equal(registry.forJob(/** @type {never} */ (forgeJob())), gitlab)
  assert.equal(
    registry.forJob(
      /** @type {never} */ (forgeJob({ provider: 'gitea', repositoryOwner: 'team' }))
    ),
    gitea
  )
  for (const job of [
    forgeJob({ repositoryOwner: 'group/../x' }),
    forgeJob({ repositoryName: 'site.git' }),
    forgeJob({ repositoryOwner: '.hidden' }),
    // Gitea owners are single segments.
    forgeJob({ provider: 'gitea', repositoryOwner: 'nested/group' }),
  ]) {
    assertRunnerError(() => registry.forJob(/** @type {never} */ (job)), 'PLANE_JOB_INVALID')
  }
})

test('GitLab clone source keeps the token out of the remote and scopes auth to the base URL', async () => {
  const provider = new GitLabProvider()
  const job = /** @type {never} */ (forgeJob())
  const credential = await provider.createCloneCredential(job)
  const basic = forgeBasicCredential('oauth2', FORGE_TOKEN)
  assert.deepEqual(credential, { token: FORGE_TOKEN, secrets: [FORGE_TOKEN, basic] })
  const source = provider.cloneSource(job, credential)
  assert.deepEqual(source, {
    remote: 'https://git.example.test/forge/platform/web/site.git',
    authEnv: {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://git.example.test/forge/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    },
    secrets: [FORGE_TOKEN, basic],
    forbiddenConfigMarkers: [`oauth2:${FORGE_TOKEN}`],
  })
  assert.equal(isSafeCloneRemote(source.remote), true)
  assert.equal(source.remote.includes(FORGE_TOKEN), false)
  assert.equal(Buffer.from(basic, 'base64').toString(), `oauth2:${FORGE_TOKEN}`)
})

test('Gitea clone source honours the connection token username', async () => {
  const provider = new GiteaProvider()
  const job = /** @type {never} */ (
    forgeJob({ provider: 'gitea', repositoryOwner: 'team' }, { tokenUsername: 'deploy-bot' })
  )
  const credential = await provider.createCloneCredential(job)
  const source = provider.cloneSource(job, credential)
  assert.equal(source.remote, 'https://git.example.test/forge/team/site.git')
  assert.equal(
    source.authEnv.GIT_CONFIG_VALUE_0,
    `AUTHORIZATION: basic ${forgeBasicCredential('deploy-bot', FORGE_TOKEN)}`
  )
  assert.equal(isSafeCloneRemote(source.remote), true)
})

test('forge providers refuse a job without a usable connection', async () => {
  const provider = new GitLabProvider()
  const job = /** @type {never} */ (forgeJob({ connection: undefined }))
  await assert.rejects(
    () => provider.createCloneCredential(job),
    (error) => error instanceof RunnerError && error.code === 'PLANE_JOB_INVALID'
  )
})

test('GitLab commit status uses the project path, PRIVATE-TOKEN and GitLab state names', async () => {
  const { calls, fetchImpl } = fetchRecorder()
  const provider = new GitLabProvider({ fetchImpl })
  const job = /** @type {never} */ (forgeJob())
  await provider.reportCommitStatus(job, { token: FORGE_TOKEN, secrets: [] }, statusInput)
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(
    call?.url,
    `https://git.example.test/forge/api/v4/projects/platform%2Fweb%2Fsite/statuses/${testCommitSha}`
  )
  assert.equal(call?.init.method, 'POST')
  assert.equal(call?.init.redirect, 'error')
  assert.ok(call?.init.signal instanceof AbortSignal)
  assert.equal(
    /** @type {Record<string, string>} */ (call?.init.headers ?? {})['private-token'],
    FORGE_TOKEN
  )
  assert.deepEqual(JSON.parse(String(call?.init.body)), {
    state: 'failed',
    name: 'openflare/git-deploy',
    description: 'build failed',
    target_url: 'https://console.example.test/workers/demo-worker',
  })
})

test('Gitea commit status uses the repos API and a token authorization header', async () => {
  const { calls, fetchImpl } = fetchRecorder()
  const provider = new GiteaProvider({ fetchImpl })
  const job = /** @type {never} */ (forgeJob({ provider: 'gitea', repositoryOwner: 'team' }))
  await provider.reportCommitStatus(
    job,
    { token: FORGE_TOKEN, secrets: [] },
    { ...statusInput, state: 'success', targetUrl: null }
  )
  const [call] = calls
  assert.equal(
    call?.url,
    `https://git.example.test/forge/api/v1/repos/team/site/statuses/${testCommitSha}`
  )
  assert.equal(
    /** @type {Record<string, string>} */ (call?.init.headers ?? {}).authorization,
    `token ${FORGE_TOKEN}`
  )
  assert.deepEqual(JSON.parse(String(call?.init.body)), {
    state: 'success',
    context: 'openflare/git-deploy',
    description: 'build failed',
  })
})

test('forge commit status failures are RunnerErrors that never carry the token', async () => {
  const job = /** @type {never} */ (forgeJob())
  const credential = { token: FORGE_TOKEN, secrets: [] }
  const rejected = new GitLabProvider({ fetchImpl: fetchRecorder(403).fetchImpl })
  await assert.rejects(
    () => rejected.reportCommitStatus(job, credential, statusInput),
    (error) =>
      error instanceof RunnerError &&
      error.code === 'GITLAB_STATUS_FAILED' &&
      /HTTP 403/.test(error.message) &&
      !error.message.includes(FORGE_TOKEN)
  )
  const offline = new GitLabProvider({
    fetchImpl: async () => {
      throw new TypeError('fetch failed')
    },
  })
  await assert.rejects(
    () => offline.reportCommitStatus(job, credential, statusInput),
    (error) => error instanceof RunnerError && error.code === 'GITLAB_STATUS_FAILED'
  )
  const { calls, fetchImpl } = fetchRecorder()
  await assert.rejects(
    () =>
      new GitLabProvider({ fetchImpl }).reportCommitStatus(job, credential, {
        ...statusInput,
        targetUrl: 'javascript:alert(1)',
      }),
    (error) => error instanceof RunnerError
  )
  assert.equal(calls.length, 0)
})

test('plane client advertises the runner git providers on claim', async () => {
  /** @type {Record<string, string>[]} */
  const seen = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    timeoutMs: 1000,
    fetchImpl: async (_url, init) => {
      seen.push(/** @type {Record<string, string>} */ (init?.headers))
      return jsonResponse(200, { data: { job: null } })
    },
  })
  await client.claimJob('runner-test', ['github', 'gitlab', 'gitea'])
  await client.claimJob('runner-test')
  assert.equal(seen[0]?.['x-openflare-git-providers'], 'github,gitlab,gitea')
  assert.equal(seen[1]?.['x-openflare-git-providers'], undefined)
  assert.equal(seen[1]?.['x-openflare-build-environment'], '1')
})
