import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  gitBaseEnvironment,
  GitCloner,
  isPreviewFetchRef,
  pinnedGitResolveEntry,
} from '../lib/gitClone.mjs'
import {
  isValidCommitSha,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  stageCapture,
  Redactor,
} from 'openflare-runner-core'
import { fakeCloneWorkspaceBudget, testCommitSha, testInstallationToken } from './helpers.mjs'

const publicDnsLookup = async () => [{ address: '93.184.216.34', family: 4 }]

/** @param {Record<string, string>} env */
function gitConfigValues(env) {
  return Object.entries(env)
    .filter(([key]) => /^GIT_CONFIG_VALUE_[0-9]+$/.test(key))
    .map(([, value]) => value)
}

/** @param {{ revParse?: string, failAt?: string, abortAt?: string, stderr?: string }} [options] */
function fakeGitRunner(options = {}) {
  /** @type {{ command: string, args: readonly string[], options: Record<string, unknown> }[]} */
  const calls = []
  return {
    calls,
    /** @param {string} command @param {readonly string[]} args @param {Record<string, unknown>} [runOptions] */
    async run(command, args, runOptions = {}) {
      calls.push({ command, args, options: runOptions })
      const operation = args.includes('fetch')
        ? 'fetch'
        : args.includes('rev-parse')
          ? 'rev-parse'
          : 'other'
      if (options.abortAt === operation) {
        return {
          code: null,
          signal: 'SIGTERM',
          stdout: '',
          stderr: '',
          timedOut: false,
          aborted: true,
          outputTruncated: false,
        }
      }
      if (options.failAt === operation || (options.failAt === 'other' && operation === 'other')) {
        return {
          code: 128,
          signal: null,
          stdout: '',
          stderr: options.stderr ?? 'git failed',
          timedOut: false,
          aborted: false,
          outputTruncated: false,
        }
      }
      return {
        code: 0,
        signal: null,
        stdout: operation === 'rev-parse' ? `${options.revParse ?? testCommitSha}\n` : '',
        stderr: '',
        timedOut: false,
        aborted: false,
        outputTruncated: false,
      }
    },
  }
}

/** @param {ReturnType<typeof fakeGitRunner>} runner
 * @param {Redactor} [redactor]
 * @param {import('openflare-runner-core').RecordOutput} [recordOutput] */
async function cloneWith(runner, redactor = new Redactor(), recordOutput) {
  const cloner = new GitCloner({
    ...fakeCloneWorkspaceBudget(),
    processRunner: runner,
    timeoutMs: 1000,
    redactor,
    readFileImpl: async () =>
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/octo-org/worker-repo.git\n',
    dnsLookup: publicDnsLookup,
  })
  await cloner.cloneExactCommit({
    recordOutput,
    owner: 'octo-org',
    repo: 'worker-repo',
    commitSha: testCommitSha,
    destination: '/tmp/job/repo',
    homeDir: '/tmp/job/home',
    installationToken: testInstallationToken,
    hostEnv: {
      PATH: '/usr/bin:/bin',
      HTTPS_PROXY: 'http://proxy.test',
      PLANE_ADMIN_TOKEN: 'plane-secret-should-not-inherit',
      GIT_RUNNER_TOKEN: 'runner-secret-should-not-inherit',
    },
  })
  return cloner
}

/**
 * @param {string} [destination]
 * @param {string} [homeDir]
 * @returns {Parameters<GitCloner['cloneExactCommit']>[0]}
 */
function cloneInput(destination = '/tmp/job/repo', homeDir = '/tmp/job/home') {
  return {
    owner: 'octo-org',
    repo: 'worker-repo',
    commitSha: testCommitSha,
    destination,
    homeDir,
    installationToken: testInstallationToken,
    hostEnv: { PATH: '/usr/bin:/bin' },
  }
}

test('clone uses exact-sha fetch, shell-free argv, ephemeral auth env, and no credential remote', async () => {
  const runner = fakeGitRunner()
  await cloneWith(runner)
  assert.deepEqual(
    runner.calls.map((call) => call.args.slice(0, 3).join(' ')),
    [
      'init --quiet /tmp/job/repo',
      '-C /tmp/job/repo remote',
      '-C /tmp/job/repo fetch',
      '-C /tmp/job/repo checkout',
      '-C /tmp/job/repo rev-parse',
    ]
  )
  const fetchCall = runner.calls.find((call) => call.args.includes('fetch'))
  assert.ok(fetchCall)
  assert.deepEqual(fetchCall.args.slice(-2), ['origin', testCommitSha])
  assert.equal(fetchCall.args.includes('--depth=1'), true)
  assert.equal(fetchCall.args.includes('--no-tags'), true)

  const allArgs = runner.calls.map((call) => call.args.join('\u0000')).join('\u0000')
  assert.equal(allArgs.includes(testInstallationToken), false, 'token must never appear in argv')
  assert.equal(allArgs.includes('x-access-token'), false)
  assert.equal(
    allArgs.includes('https://github.com/octo-org/worker-repo.git'),
    true,
    'credential-free HTTPS remote is used'
  )

  const env = /** @type {Record<string, string>} */ (fetchCall.options.env)
  assert.equal(env.GIT_CONFIG_COUNT, '3')
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader')
  assert.equal(
    env.GIT_CONFIG_VALUE_0,
    `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${testInstallationToken}`).toString('base64')}`,
    'git smart-HTTP requires basic auth with the x-access-token username (live-verified; bearer is silently rejected)'
  )
  assert.equal(env.GIT_CONFIG_KEY_1, 'http.followRedirects')
  assert.equal(env.GIT_CONFIG_VALUE_1, 'false')
  assert.equal(env.GIT_CONFIG_KEY_2, 'http.curloptResolve')
  assert.equal(
    env.GIT_CONFIG_VALUE_2,
    'github.com:443:93.184.216.34',
    'the vetted DNS answer is pinned so the fetch cannot resolve the host again'
  )
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null')
  assert.equal(env.GIT_CONFIG_SYSTEM, '/dev/null')
  assert.equal(env.HTTPS_PROXY, 'http://proxy.test')
  assert.equal(env.PLANE_ADMIN_TOKEN, undefined)
  assert.equal(env.GIT_RUNNER_TOKEN, undefined)

  const initCall = runner.calls[0]
  const initEnv = /** @type {Record<string, string>} */ (initCall?.options.env)
  assert.equal(initEnv.GIT_CONFIG_KEY_0, 'http.followRedirects')
  assert.equal(initEnv.GIT_CONFIG_VALUE_0, 'false')
  assert.equal(
    Object.values(initEnv).some((value) => value.includes('extraheader')),
    false,
    'auth config is limited to the fetch child'
  )
})

test('git base environment is a whitelist and cannot inherit runner secrets', () => {
  const env = gitBaseEnvironment('/tmp/home', {
    PATH: '/custom/bin',
    PLANE_ADMIN_TOKEN: 'plane-secret',
    GITHUB_APP_PRIVATE_KEY: 'key-secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    HTTPS_PROXY: 'http://proxy.test',
    HTTP_PROXY: 'http://proxy.test',
  })
  assert.equal(env.PATH, '/custom/bin')
  assert.equal(env.HOME, '/tmp/home')
  assert.equal(env.HTTPS_PROXY, 'http://proxy.test')
  assert.equal(env.HTTP_PROXY, 'http://proxy.test')
  assert.equal(env.PLANE_ADMIN_TOKEN, undefined)
  assert.equal(env.GITHUB_APP_PRIVATE_KEY, undefined)
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined)
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'https')
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.followRedirects')
  assert.equal(env.GIT_CONFIG_VALUE_0, 'false')
})

test('a private CA path is forwarded to git and nothing else about trust changes', () => {
  const withCa = gitBaseEnvironment('/tmp/home', {
    PATH: '/bin',
    GIT_SSL_CAINFO: '/run/lane-ca/ca.crt',
  })
  assert.equal(withCa.GIT_SSL_CAINFO, '/run/lane-ca/ca.crt')
  // The system and global config stay disabled: the forwarded path is the
  // only trust source the child gets.
  assert.equal(withCa.GIT_CONFIG_NOSYSTEM, '1')
  assert.equal(withCa.GIT_CONFIG_SYSTEM, '/dev/null')
  assert.equal(withCa.GIT_CONFIG_GLOBAL, '/dev/null')

  const withoutCa = gitBaseEnvironment('/tmp/home', { PATH: '/bin' })
  assert.equal(withoutCa.GIT_SSL_CAINFO, undefined)

  const emptyCa = gitBaseEnvironment('/tmp/home', { PATH: '/bin', GIT_SSL_CAINFO: '' })
  assert.equal(emptyCa.GIT_SSL_CAINFO, undefined)
})

test('repository coordinates that could act as git options or other transports are rejected', () => {
  for (const owner of ['-oops', '--upload-pack=touch', 'a b', 'ext::sh', 'file:', 'a/b', 'x-']) {
    assert.equal(isValidGitHubOwner(owner), false, owner)
  }
  for (const name of ['..', '.', 'a/b', 'a b', 'x;id', 'x$(id)', '']) {
    assert.equal(isValidGitHubRepositoryName(name), false, name)
  }
  for (const sha of ['--all', 'HEAD', 'a'.repeat(39), 'A'.repeat(40)]) {
    assert.equal(isValidCommitSha(sha), false, sha)
  }
})

test('credentialed proxy configuration fails closed instead of being inherited', () => {
  assert.throws(
    () =>
      gitBaseEnvironment('/tmp/home', {
        HTTP_PROXY: 'http://user:proxy-password@proxy.test',
      }),
    /credentialed proxy/
  )
})

test('clone refuses a forge hostname resolving to loopback or metadata before git runs', async () => {
  for (const address of ['127.0.0.1', '169.254.169.254']) {
    const runner = fakeGitRunner()
    const cloner = new GitCloner({
      ...fakeCloneWorkspaceBudget(),
      processRunner: runner,
      readFileImpl: async () => '[core]\n',
      dnsLookup: async () => [{ address, family: 4 }],
    })
    await assert.rejects(
      cloner.cloneExactCommit({
        owner: 'group/sub',
        repo: 'app',
        commitSha: testCommitSha,
        destination: '/tmp/job/repo',
        homeDir: '/tmp/job/home',
        installationToken: testInstallationToken,
        source: {
          remote: 'https://git.example.test/group/sub/app.git',
          authEnv: {
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.https://git.example.test/.extraheader',
            GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic Zm9yZ2U6dG9rZW4=',
          },
          secrets: ['forge-token'],
          forbiddenConfigMarkers: [],
        },
      }),
      (error) =>
        error instanceof Error && 'code' in error && error.code === 'GIT_CLONE_HOST_BLOCKED'
    )
    assert.equal(runner.calls.length, 0, address)
  }
})

test('clone bounds the preflight DNS lookup by the clone timeout', async () => {
  const runner = fakeGitRunner()
  const cloner = new GitCloner({
    processRunner: runner,
    ...fakeCloneWorkspaceBudget(),
    timeoutMs: 5,
    readFileImpl: async () => '[core]\n',
    dnsLookup: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      return [{ address: '93.184.216.34', family: 4 }]
    },
  })
  await assert.rejects(
    cloner.cloneExactCommit({
      owner: 'octo-org',
      repo: 'worker-repo',
      commitSha: testCommitSha,
      destination: '/tmp/job/repo',
      homeDir: '/tmp/job/home',
      installationToken: testInstallationToken,
    }),
    (error) => error instanceof Error && 'code' in error && error.code === 'GIT_CLONE_HOST_BLOCKED'
  )
  assert.equal(runner.calls.length, 0, 'git never starts when DNS exceeds the clone time budget')
})

test('clone cancellation interrupts the preflight DNS lookup before git starts', async () => {
  const runner = fakeGitRunner()
  const controller = new AbortController()
  const cloner = new GitCloner({
    processRunner: runner,
    ...fakeCloneWorkspaceBudget(),
    timeoutMs: 1000,
    readFileImpl: async () => '[core]\n',
    dnsLookup: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50))
      return [{ address: '93.184.216.34', family: 4 }]
    },
  })
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(
    cloner.cloneExactCommit({
      owner: 'octo-org',
      repo: 'worker-repo',
      commitSha: testCommitSha,
      destination: '/tmp/job/repo',
      homeDir: '/tmp/job/home',
      installationToken: testInstallationToken,
      signal: controller.signal,
    }),
    (error) => error instanceof Error && 'code' in error && error.code === 'GIT_CLONE_CANCELED'
  )
  assert.equal(runner.calls.length, 0, 'git never starts after the clone is canceled')
})

test('clone resolves the forge host once and pins the vetted address for connect', async () => {
  const runner = fakeGitRunner()
  let lookups = 0
  const cloner = new GitCloner({
    ...fakeCloneWorkspaceBudget(),
    processRunner: runner,
    readFileImpl: async () => '[core]\n',
    dnsLookup: async () => {
      lookups += 1
      // A rebinding answer after the check would point at loopback; the pin
      // must keep the fetch on the address the policy actually approved.
      return lookups === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }]
    },
  })
  await cloner.cloneExactCommit({
    owner: 'group/sub',
    repo: 'app',
    commitSha: testCommitSha,
    destination: '/tmp/job/repo',
    homeDir: '/tmp/job/home',
    installationToken: testInstallationToken,
    source: {
      remote: 'https://git.example.test:8443/group/sub/app.git',
      authEnv: {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.https://git.example.test:8443/.extraheader',
        GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic Zm9yZ2U6dG9rZW4=',
      },
      secrets: ['forge-token'],
      forbiddenConfigMarkers: [],
    },
  })
  assert.equal(lookups, 1, 'the forge host is resolved exactly once')
  const fetchCall = runner.calls.find((call) => call.args.includes('fetch'))
  const env = /** @type {Record<string, string>} */ (fetchCall?.options.env)
  assert.equal(env.GIT_CONFIG_KEY_2, 'http.curloptResolve')
  assert.equal(env.GIT_CONFIG_VALUE_2, 'git.example.test:8443:93.184.216.34')
  assert.equal(
    gitConfigValues(env).some((value) => value.includes('127.0.0.1')),
    false,
    'no unvetted answer reaches the fetch environment'
  )
})

test('a provider-supplied curloptResolve entry cannot override the vetted pin', async () => {
  const runner = fakeGitRunner()
  const cloner = new GitCloner({
    ...fakeCloneWorkspaceBudget(),
    processRunner: runner,
    readFileImpl: async () => '[core]\n',
    dnsLookup: publicDnsLookup,
  })
  await cloner.cloneExactCommit({
    owner: 'group/sub',
    repo: 'app',
    commitSha: testCommitSha,
    destination: '/tmp/job/repo',
    homeDir: '/tmp/job/home',
    installationToken: testInstallationToken,
    source: {
      remote: 'https://git.example.test/group/sub/app.git',
      authEnv: {
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_0: 'http.curloptResolve',
        GIT_CONFIG_VALUE_0: 'git.example.test:443:127.0.0.1',
        GIT_CONFIG_KEY_1: 'http.https://git.example.test/.extraheader',
        GIT_CONFIG_VALUE_1: 'AUTHORIZATION: basic Zm9yZ2U6dG9rZW4=',
        GIT_CONFIG_KEY_2: 'http.https://git.example.test/.curloptResolve',
        GIT_CONFIG_VALUE_2: 'git.example.test:443:127.0.0.2',
      },
      secrets: ['forge-token'],
      forbiddenConfigMarkers: [],
    },
  })
  const fetchCall = runner.calls.find((call) => call.args.includes('fetch'))
  const env = /** @type {Record<string, string>} */ (fetchCall?.options.env)
  assert.equal(env.GIT_CONFIG_COUNT, '3')
  assert.equal(env.GIT_CONFIG_KEY_2, 'http.curloptResolve')
  assert.equal(env.GIT_CONFIG_VALUE_2, 'git.example.test:443:93.184.216.34')
  assert.equal(
    gitConfigValues(env).some((value) => /127\.0\.0\./.test(value)),
    false
  )
})

test('pinned resolve entries keep the URL hostname and format IPv6 addresses', () => {
  assert.equal(
    pinnedGitResolveEntry(new URL('https://git.example.test/group/app.git'), {
      address: '93.184.216.34',
      family: 4,
    }),
    'git.example.test:443:93.184.216.34'
  )
  assert.equal(
    pinnedGitResolveEntry(new URL('https://git.example.test:8443/group/app.git'), {
      address: 'fd12::5',
      family: 6,
    }),
    'git.example.test:8443:[fd12::5]'
  )
  assert.equal(
    pinnedGitResolveEntry(new URL('https://10.0.0.8/group/app.git'), {
      address: '10.0.0.8',
      family: 4,
    }),
    null,
    'an IP-literal remote already addresses the connection endpoint directly'
  )
})

test('clone failure propagates a typed error with token-bearing process output redacted', async () => {
  const redactor = new Redactor()
  const runner = fakeGitRunner({
    failAt: 'fetch',
    stderr: `authentication failed for ${testInstallationToken}`,
  })
  try {
    await cloneWith(runner, redactor)
    assert.fail('expected clone failure')
  } catch (error) {
    const object = /** @type {{ code?: string, message?: string }} */ (error)
    assert.equal(object.code, 'GIT_CLONE_FAILED')
    assert.equal(String(object.message).includes(testInstallationToken), false)
    assert.match(String(object.message), /\[redacted-github-token\]|\[redacted\]/)
  }
})

test('clone shutdown abort is typed distinctly from clone failure', async () => {
  const runner = fakeGitRunner({ abortAt: 'fetch' })
  try {
    await cloneWith(runner)
    assert.fail('expected canceled clone')
  } catch (error) {
    assert.equal(/** @type {{ code?: string }} */ (error).code, 'GIT_CLONE_CANCELED')
  }
})

test('runner shutdown propagates through the clone budget cancellation signal', async () => {
  const inputAbort = new AbortController()
  /** @type {() => void} */
  let markFetchStarted = () => {}
  const fetchStarted = new Promise((resolve) => {
    markFetchStarted = () => resolve(undefined)
  })
  /** @type {{ command: string, args: readonly string[], options: Record<string, unknown> }[]} */
  const calls = []
  const runner = {
    calls,
    /** @param {string} command @param {readonly string[]} args @param {Record<string, unknown>} [runOptions] */
    async run(command, args, runOptions = {}) {
      calls.push({ command, args, options: runOptions })
      if (args.includes('fetch')) {
        markFetchStarted()
        return await new Promise((resolve) => {
          const timer = setTimeout(
            () =>
              resolve({
                code: 0,
                signal: null,
                stdout: '',
                stderr: '',
                timedOut: false,
                aborted: false,
                outputTruncated: false,
              }),
            100
          )
          const signal = /** @type {AbortSignal | undefined} */ (runOptions.signal)
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve({
                code: null,
                signal: 'SIGTERM',
                stdout: '',
                stderr: '',
                timedOut: false,
                aborted: true,
                outputTruncated: false,
              })
            },
            { once: true }
          )
        })
      }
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
  }
  const cloner = new GitCloner({
    ...fakeCloneWorkspaceBudget(),
    processRunner: runner,
    readFileImpl: async () => '[core]\n',
    dnsLookup: publicDnsLookup,
    workspaceMonitorIntervalMs: 500,
  })

  const pending = cloner.cloneExactCommit({ ...cloneInput(), signal: inputAbort.signal })
  await fetchStarted
  inputAbort.abort()
  const error = await pending.then(
    () => null,
    (failure) => failure
  )
  assert.equal(/** @type {{ code?: string }} */ (error).code, 'GIT_CLONE_CANCELED')
  const fetchCall = calls.find((call) => call.args.includes('fetch'))
  const fetchSignal = /** @type {AbortSignal | undefined} */ (fetchCall?.options.signal)
  assert.equal(fetchSignal?.aborted, true)
  assert.equal(
    calls.some((call) => call.args.includes('checkout')),
    false,
    'cancellation stops the remaining clone steps'
  )
})

test('clone budget preflight covers repo plus home before any git process runs', async () => {
  const runner = fakeGitRunner()
  const limits = { maxBytes: 1024, maxEntries: 20 }
  /** @type {readonly string[] | null} */
  let measuredRoots = null
  const cloner = new GitCloner({
    processRunner: runner,
    readFileImpl: async () => '[core]\n',
    dnsLookup: publicDnsLookup,
    workspaceLimits: limits,
    measureWorkspace: async (roots) => {
      measuredRoots ??= roots
      return { bytes: limits.maxBytes + 1, entries: 2, exceeded: 'bytes' }
    },
  })

  const error = await cloner.cloneExactCommit(cloneInput()).then(
    () => null,
    (failure) => failure
  )
  assert.equal(/** @type {{ code?: string }} */ (error).code, 'GIT_CLONE_LIMIT_EXCEEDED')
  assert.deepEqual(measuredRoots, ['/tmp/job/repo', '/tmp/job/home'])
  assert.equal(runner.calls.length, 0, 'an over-budget workspace never starts git')
  assert.equal(
    String(/** @type {{ message?: string }} */ (error).message).includes('/tmp/job'),
    false
  )
})

test('clone filesystem measurement failure fails closed before any git process runs', async () => {
  const runner = fakeGitRunner()
  const cloner = new GitCloner({
    processRunner: runner,
    readFileImpl: async () => '[core]\n',
    dnsLookup: publicDnsLookup,
    workspaceLimits: { maxBytes: 1024, maxEntries: 20 },
    sampleFilesystem: async () => {
      throw new Error('statfs unavailable')
    },
  })

  const error = await cloner.cloneExactCommit(cloneInput()).then(
    () => null,
    (failure) => failure
  )
  assert.equal(/** @type {{ code?: string }} */ (error).code, 'GIT_CLONE_INFRASTRUCTURE_FAILED')
  assert.equal(runner.calls.length, 0)
})

test('clone workspace watcher aborts an in-flight git child on a budget breach', async () => {
  const limits = { maxBytes: 1024, maxEntries: 20 }
  /** @type {() => void} */
  let markFetchStarted = () => {}
  const fetchStarted = new Promise((resolve) => {
    markFetchStarted = () => resolve(undefined)
  })
  /** @type {readonly string[] | null} */
  let measuredRoots = null
  let measurements = 0
  /** @type {{ command: string, args: readonly string[], options: Record<string, unknown> }[]} */
  const calls = []
  const runner = {
    calls,
    /** @param {string} command @param {readonly string[]} args @param {Record<string, unknown>} [runOptions] */
    async run(command, args, runOptions = {}) {
      calls.push({ command, args, options: runOptions })
      if (args.includes('fetch')) {
        markFetchStarted()
        return await new Promise((resolve) => {
          const success = {
            code: 0,
            signal: null,
            stdout: '',
            stderr: '',
            timedOut: false,
            aborted: false,
            outputTruncated: false,
          }
          const timer = setTimeout(() => resolve(success), 100)
          const signal = /** @type {AbortSignal | undefined} */ (runOptions.signal)
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              resolve({
                code: null,
                signal: 'SIGTERM',
                stdout: '',
                stderr: '',
                timedOut: false,
                aborted: true,
                outputTruncated: false,
              })
            },
            { once: true }
          )
        })
      }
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
  }
  const cloner = new GitCloner({
    processRunner: runner,
    readFileImpl: async () => '[core]\n',
    dnsLookup: publicDnsLookup,
    workspaceLimits: limits,
    workspaceMonitorIntervalMs: 1,
    measureWorkspace: async (roots) => {
      measuredRoots ??= roots
      measurements += 1
      if (measurements === 1) return { bytes: 0, entries: 0, exceeded: null }
      await fetchStarted
      return { bytes: limits.maxBytes + 1, entries: 1, exceeded: 'bytes' }
    },
    sampleFilesystem: async () => ({
      freeBytes: limits.maxBytes * 3,
      freeInodes: limits.maxEntries * 3,
      filesystems: 1,
    }),
  })

  const error = await cloner.cloneExactCommit(cloneInput()).then(
    () => null,
    (failure) => failure
  )
  assert.equal(/** @type {{ code?: string }} */ (error).code, 'GIT_CLONE_LIMIT_EXCEEDED')
  const fetchCall = calls.find((call) => call.args.includes('fetch'))
  assert.ok(fetchCall)
  const fetchSignal = /** @type {AbortSignal | undefined} */ (fetchCall.options.signal)
  assert.equal(fetchSignal?.aborted, true, 'the budget breach aborts the git process group')
  assert.equal(
    calls.some((call) => call.args.includes('checkout')),
    false,
    'the budget breach stops the remaining clone steps'
  )
  assert.deepEqual(measuredRoots, ['/tmp/job/repo', '/tmp/job/home'])
})

test('clone budget uses filesystem allocation since the pre-clone baseline', async () => {
  const limits = { maxBytes: 1024, maxEntries: 20 }
  let filesystemSamples = 0
  const cloner = new GitCloner({
    processRunner: fakeGitRunner(),
    readFileImpl: async () => '[core]\n',
    dnsLookup: publicDnsLookup,
    workspaceLimits: limits,
    workspaceMonitorIntervalMs: 500,
    measureWorkspace: async () => ({ bytes: 0, entries: 0, exceeded: null }),
    sampleFilesystem: async () => {
      filesystemSamples += 1
      return {
        freeBytes: filesystemSamples === 1 ? limits.maxBytes * 3 : limits.maxBytes,
        freeInodes: limits.maxEntries * 3,
        filesystems: 1,
      }
    },
  })

  const error = await cloner.cloneExactCommit(cloneInput()).then(
    () => null,
    (failure) => failure
  )
  assert.equal(/** @type {{ code?: string }} */ (error).code, 'GIT_CLONE_LIMIT_EXCEEDED')
  const metadata = /** @type {{ workspaceBudget?: { dimension?: string } }} */ (
    /** @type {{ metadata?: Record<string, unknown> }} */ (error).metadata
  )
  assert.equal(
    metadata.workspaceBudget?.dimension,
    'filesystem-bytes',
    'usage hidden from the directory walk is still charged'
  )
  assert.equal(filesystemSamples, 2, 'preflight and final measurement are the only samples')
})

test('clone final measurement rejects real checkout bytes written before the first sample', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-clone-budget-'))
  t.after(async () => rm(root, { recursive: true, force: true }))
  const repoDir = join(root, 'repo')
  const homeDir = join(root, 'home')
  await mkdir(repoDir)
  await mkdir(homeDir)
  const baseRunner = fakeGitRunner()
  const runner = {
    calls: baseRunner.calls,
    /** @param {string} command @param {readonly string[]} args @param {Record<string, unknown>} [runOptions] */
    async run(command, args, runOptions = {}) {
      if (args.includes('fetch')) await writeFile(join(repoDir, 'large.bin'), 'x'.repeat(2048))
      return baseRunner.run(command, args, runOptions)
    },
  }
  const cloner = new GitCloner({
    processRunner: runner,
    readFileImpl: async () => '[core]\n',
    dnsLookup: publicDnsLookup,
    workspaceLimits: { maxBytes: 1024, maxEntries: 100 },
    workspaceMonitorIntervalMs: 500,
  })

  const error = await cloner.cloneExactCommit(cloneInput(repoDir, homeDir)).then(
    () => null,
    (failure) => failure
  )
  assert.equal(/** @type {{ code?: string }} */ (error).code, 'GIT_CLONE_LIMIT_EXCEEDED')
  const metadata = /** @type {{ workspaceBudget?: { dimension?: string } }} */ (
    /** @type {{ metadata?: Record<string, unknown> }} */ (error).metadata
  )
  assert.equal(metadata.workspaceBudget?.dimension, 'bytes')
})

test('checkout verification requires the exact webhook commit', async () => {
  const runner = fakeGitRunner({ revParse: 'f'.repeat(40) })
  try {
    await cloneWith(runner)
    assert.fail('expected commit mismatch')
  } catch (error) {
    assert.equal(/** @type {{ code?: string }} */ (error).code, 'GIT_COMMIT_MISMATCH')
  }
})

test('credential material or extraheader persisted in .git/config fails closed', async () => {
  const runner = fakeGitRunner()
  const cloner = new GitCloner({
    ...fakeCloneWorkspaceBudget(),
    processRunner: runner,
    readFileImpl: async () => '[http]\n\textraheader = AUTHORIZATION: bearer persisted\n',
    dnsLookup: publicDnsLookup,
  })
  try {
    await cloner.cloneExactCommit({
      owner: 'octo-org',
      repo: 'worker-repo',
      commitSha: testCommitSha,
      destination: '/tmp/job/repo',
      homeDir: '/tmp/job/home',
      installationToken: testInstallationToken,
    })
    assert.fail('expected credential persistence failure')
  } catch (error) {
    assert.equal(/** @type {{ code?: string }} */ (error).code, 'GIT_CREDENTIAL_PERSISTED')
  }
})

test('retains command-specific clone output and masks ephemeral Git authentication on failure', async () => {
  const redactor = new Redactor()
  const credential = Buffer.from('x-access-token:' + testInstallationToken).toString('base64')
  /** @type {Record<string, ReturnType<typeof stageCapture>>} */
  const capture = {}
  /** @type {import('openflare-runner-core').RecordOutput} */
  const record = async (stage, result) => {
    capture[stage] = stageCapture(result, [], redactor)
  }
  await cloneWith(fakeGitRunner(), redactor, record)
  assert.deepEqual(Object.keys(capture), [
    'git-init',
    'git-remote',
    'git-fetch',
    'git-checkout',
    'git-revision',
  ])
  assert.equal(capture['git-revision'].stdout, testCommitSha + '\n')
  await assert.rejects(
    cloneWith(fakeGitRunner({ failAt: 'fetch', stderr: 'denied ' + credential }), redactor, record),
    /git fetch exited/
  )
  assert.equal(capture['git-fetch'].stderr, 'denied [redacted]')
})

/** @param {ReturnType<typeof fakeGitRunner>} runner @param {unknown} fetchRef */
async function cloneRef(runner, fetchRef) {
  const cloner = new GitCloner({
    ...fakeCloneWorkspaceBudget(),
    processRunner: runner,
    timeoutMs: 1000,
    redactor: new Redactor(),
    readFileImpl: async () => '[core]\n\trepositoryformatversion = 0\n',
    dnsLookup: publicDnsLookup,
  })
  await cloner.cloneExactCommit({
    owner: 'octo-org',
    repo: 'worker-repo',
    commitSha: testCommitSha,
    destination: '/tmp/job/repo',
    homeDir: '/tmp/job/home',
    installationToken: testInstallationToken,
    fetchRef: /** @type {string} */ (fetchRef),
    hostEnv: { PATH: '/usr/bin:/bin' },
  })
}

test('preview clones fetch the PR head ref and still verify the exact commit', async () => {
  const runner = fakeGitRunner()
  await cloneRef(runner, 'refs/pull/12/head')
  const fetchCall = runner.calls.find((call) => call.args.includes('fetch'))
  assert.deepEqual(fetchCall?.args.slice(-2), ['origin', 'refs/pull/12/head'])
  assert.ok(runner.calls.some((call) => call.args.includes('rev-parse')))

  await cloneRef(fakeGitRunner(), 'refs/merge-requests/4/head')
  await assert.rejects(
    cloneRef(fakeGitRunner({ revParse: 'b'.repeat(40) }), 'refs/pull/12/head'),
    (error) => error instanceof Error && 'code' in error && error.code === 'GIT_COMMIT_MISMATCH'
  )
})

test('only provider PR head refs may replace the exact-sha fetch', async () => {
  for (const ref of [
    'refs/heads/main',
    'refs/pull/12/merge',
    'refs/pull/0/head',
    'refs/pull/12/head:refs/heads/x',
    '--upload-pack=evil',
    '+refs/pull/12/head',
    'refs/pull/12/head\n',
  ]) {
    const runner = fakeGitRunner()
    await assert.rejects(
      cloneRef(runner, ref),
      (error) =>
        error instanceof Error && 'code' in error && error.code === 'GIT_CLONE_INPUT_INVALID'
    )
    assert.equal(runner.calls.length, 0, ref)
  }
  assert.equal(isPreviewFetchRef('refs/pull/12/head'), true)
  assert.equal(isPreviewFetchRef('refs/merge-requests/12/head'), true)
})
