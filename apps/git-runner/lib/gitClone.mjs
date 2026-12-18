import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import {
  resolvePrivateNetworkAddress,
  systemDnsLookup,
  unbracketIpLiteral,
} from './egressGuard.mjs'
import {
  conciseText,
  FileSystemSpaceUsageTracker,
  RunnerError,
  isValidCommitSha,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  sampleFileSystemSpace,
} from 'openflare-runner-core'
import {
  measureWorkspaceUsage,
  workspaceBudgetFailure,
  workspaceUsageWithFileSystemSpace,
  WorkspaceBudgetWatcher,
  WORKSPACE_MONITOR_INTERVAL_MS,
} from './workspaceBudget.mjs'
/**
 * Minimal host git environment. In particular, global/system credential
 * helpers are disabled and no runner control-plane environment is inherited.
 *
 * @param {string} homeDir private per-job home directory
 * @param {Record<string, string | undefined>} [env] host environment for PATH/proxy values
 * @returns {Record<string, string>}
 */
export function gitBaseEnvironment(homeDir, env = process.env) {
  /** @type {Record<string, string>} */
  const result = {
    PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
    TMPDIR: homeDir,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    // Defence in depth: every provider remote is https, so no other
    // transport (ext::, file://, ssh) may ever be reached, even via a
    // redirect or a future code path. Redirects themselves are disabled: a
    // forge must not bounce the initial ref advertisement to another host.
    GIT_ALLOW_PROTOCOL: 'https',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.followRedirects',
    GIT_CONFIG_VALUE_0: 'false',
  }
  // A deployment that serves its forges behind a private CA must be able to
  // tell git where that CA is. The variable is a single absolute path, is not
  // a credential, and the system/global config stays disabled above, so
  // forwarding it cannot reintroduce trust the runner did not choose.
  if (env.GIT_SSL_CAINFO !== undefined && env.GIT_SSL_CAINFO !== '') {
    result.GIT_SSL_CAINFO = env.GIT_SSL_CAINFO
  }
  for (const key of [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'NO_PROXY',
    'no_proxy',
  ]) {
    const value = env[key]
    if (value === undefined) continue
    if (key !== 'NO_PROXY' && key !== 'no_proxy') {
      let credentialed = false
      try {
        const proxy = new URL(value)
        credentialed = proxy.username !== '' || proxy.password !== ''
      } catch {
        credentialed = value.includes('@')
      }
      // Proxy credentials are operational secrets. Fail closed rather than
      // copying them into child environments or silently bypassing a required
      // proxy and producing a misleading network failure.
      if (credentialed) {
        throw new RunnerError(
          'GIT_CLONE_INPUT_INVALID',
          `credentialed proxy environment variable ${key} is not supported`,
          { step: 'clone' }
        )
      }
    }
    result[key] = value
  }
  return result
}

/**
 * Encode an installation token as the HTTP basic credential GitHub's git
 * smart-HTTP endpoint requires. Verified against the live service: the git
 * endpoint silently rejects `bearer` tokens (401 → credential prompt) and
 * only accepts basic auth with the `x-access-token` username — the same
 * scheme actions/checkout uses. The REST API accepting bearer tokens is
 * what masked this in every test with a mock remote.
 *
 * @param {string} installationToken memory-only token
 * @returns {string} base64 basic credential payload
 */
export function gitHubBasicCredential(installationToken) {
  return Buffer.from(`x-access-token:${installationToken}`, 'utf8').toString('base64')
}

/**
 * GitHub HTTPS authentication is supplied as ephemeral git configuration in
 * the child environment. It is not placed in the remote URL, command arguments,
 * `.git/config`, or any credential helper file.
 *
 * @param {string} installationToken memory-only token
 * @returns {Record<string, string>}
 */
export function gitHubAuthEnvironment(installationToken) {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${gitHubBasicCredential(installationToken)}`,
  }
}

/** @param {unknown} value */
function validTokenShape(value) {
  return (
    typeof value === 'string' && value.length >= 10 && value.length <= 512 && /^[!-~]+$/.test(value)
  )
}

/**
 * A provider-described remote must be plain https with no embedded
 * credentials, query or fragment; authentication only ever travels in the
 * fetch child's environment.
 *
 * @param {unknown} remote
 */
export function isSafeCloneRemote(remote) {
  if (typeof remote !== 'string' || remote.length > 2048 || !/^[!-~]+$/.test(remote)) return false
  let url
  try {
    url = new URL(remote)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '' &&
    url.hostname !== '' &&
    !remote.includes('@') &&
    url.href === remote
  )
}

/** @param {unknown} env */
function validAuthEnvironment(env) {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) return false
  return Object.entries(env).every(
    ([key, value]) =>
      /^GIT_CONFIG_(COUNT|KEY_[0-9]+|VALUE_[0-9]+)$/.test(key) && typeof value === 'string'
  )
}

/**
 * Read the counted `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` entries git will
 * actually consume. A missing pair or unbounded count is invalid rather than
 * silently re-indexed.
 *
 * @param {Record<string, string>} env
 * @returns {[string, string][] | null}
 */
function gitConfigEntries(env) {
  const countText = env.GIT_CONFIG_COUNT ?? '0'
  if (!/^[0-9]{1,2}$/.test(countText)) return null
  const count = Number(countText)
  if (!Number.isSafeInteger(count) || count > 64) return null
  /** @type {[string, string][]} */
  const entries = []
  for (let index = 0; index < count; index += 1) {
    const key = env[`GIT_CONFIG_KEY_${index}`]
    const value = env[`GIT_CONFIG_VALUE_${index}`]
    if (typeof key !== 'string' || typeof value !== 'string') return null
    entries.push([key, value])
  }
  return entries
}

/**
 * Write a counted `GIT_CONFIG_*` list into a copy of `env`, keeping the
 * non-config variables untouched.
 *
 * @param {Record<string, string>} env
 * @param {[string, string][]} entries
 */
function writeGitConfigEntries(env, entries) {
  /** @type {Record<string, string>} */
  const merged = {}
  for (const [key, value] of Object.entries(env)) {
    if (!/^GIT_CONFIG_(COUNT|KEY_[0-9]+|VALUE_[0-9]+)$/.test(key)) merged[key] = value
  }
  merged.GIT_CONFIG_COUNT = String(entries.length)
  entries.forEach(([key, value], index) => {
    merged[`GIT_CONFIG_KEY_${index}`] = key
    merged[`GIT_CONFIG_VALUE_${index}`] = value
  })
  return merged
}

/**
 * Whether a config key selects the libcurl address pin. The same option can be
 * written globally or with a URL scope, so both spellings must be replaced by
 * the runner's vetted entry.
 *
 * @param {string} key
 */
function isResolveConfigKey(key) {
  const lower = key.toLowerCase()
  return lower === 'http.curloptresolve' || /^http\..*\.curloptresolve$/.test(lower)
}

/**
 * Append counted `GIT_CONFIG_*` entries after the existing ones, re-indexing
 * the whole list. An entry for a key that already exists is replaced, so a
 * provider-supplied value cannot race a value the runner must control.
 *
 * @param {Record<string, string>} env
 * @param {[string, string][]} additions
 * @returns {Record<string, string> | null}
 */
function appendGitConfigEntries(env, additions) {
  const existing = gitConfigEntries(env)
  if (!existing) return null
  const addedKeys = new Set(additions.map(([key]) => key.toLowerCase()))
  const replacesResolve = addedKeys.has('http.curloptresolve')
  const entries = [
    ...existing.filter(
      ([key]) => !addedKeys.has(key.toLowerCase()) && !(replacesResolve && isResolveConfigKey(key))
    ),
    ...additions,
  ]
  return writeGitConfigEntries(env, entries)
}

/**
 * Combine the base no-redirect config with the provider's auth config without
 * letting same-numbered `GIT_CONFIG_*` variables overwrite each other. Auth
 * stays at index zero where providers already put it; the base entries follow.
 *
 * @param {Record<string, string>} baseEnv
 * @param {Record<string, string>} authEnv
 * @returns {Record<string, string> | null}
 */
function mergeGitConfigEnvironment(baseEnv, authEnv) {
  const baseEntries = gitConfigEntries(baseEnv)
  const authEntries = gitConfigEntries(authEnv)
  if (!baseEntries || !authEntries) return null
  return writeGitConfigEntries(baseEnv, [...authEntries, ...baseEntries])
}

/**
 * Build the `http.curloptResolve` entry that forces libcurl to connect to the
 * address the egress policy already vetted. Curl still sends the URL hostname
 * as SNI and verifies the certificate against it, so pinning does not weaken
 * TLS. An IP-literal remote needs no pin because the URL already addresses the
 * connection endpoint directly. `http.curloptResolve` requires git 2.31 or
 * newer; the runner image installs a newer distro git.
 *
 * @param {URL} url credential-free https remote
 * @param {import('./egressGuard.mjs').DnsLookupAddress} pinned
 * @returns {string | null}
 */
export function pinnedGitResolveEntry(url, pinned) {
  const hostname = unbracketIpLiteral(url.hostname)
  if (isIP(hostname)) return null
  const port = url.port || '443'
  const address = unbracketIpLiteral(pinned.address)
  return `${url.hostname}:${port}:${isIP(address) === 6 ? `[${address}]` : address}`
}

/**
 * GitHub's clone source: the public github.com remote plus the basic
 * `x-access-token` extraheader, which must never reach `.git/config`.
 *
 * @param {string} owner
 * @param {string} repo
 * @param {string} installationToken
 * @returns {import('./providers/index.mjs').GitCloneSource}
 */
export function gitHubCloneSource(owner, repo, installationToken) {
  return {
    remote: `https://github.com/${owner}/${repo}.git`,
    authEnv: gitHubAuthEnvironment(installationToken),
    secrets: [installationToken, gitHubBasicCredential(installationToken)],
    forbiddenConfigMarkers: ['x-access-token:'],
  }
}

/** @param {unknown} limits */
function validWorkspaceBudgetLimits(limits) {
  if (limits === null || typeof limits !== 'object') return false
  const budget = /** @type {{ maxBytes?: unknown, maxEntries?: unknown }} */ (limits)
  return (
    Number.isSafeInteger(budget.maxBytes) &&
    /** @type {number} */ (budget.maxBytes) > 0 &&
    Number.isSafeInteger(budget.maxEntries) &&
    /** @type {number} */ (budget.maxEntries) > 0
  )
}

/**
 * @param {import('./workspaceBudget.mjs').WorkspaceUsage} usage
 * @param {import('./workspaceBudget.mjs').WorkspaceBudgetLimits} limits
 */
function cloneWorkspaceBudgetFailure(usage, limits) {
  return workspaceBudgetFailure(usage, limits, {
    code: 'GIT_CLONE_LIMIT_EXCEEDED',
    step: 'clone',
    workspace: 'clone workspace',
    writer: 'the git clone',
  })
}

/**
 * @param {string} message operator-safe concise failure
 * @param {unknown} [cause]
 */
function cloneInfrastructureFailure(message, cause) {
  return new RunnerError('GIT_CLONE_INFRASTRUCTURE_FAILED', message, {
    ...(cause === undefined ? {} : { cause }),
    step: 'clone',
  })
}

/** Clone exact commits with shell-free git invocations. */
export class GitCloner {
  /**
   * @param {{ processRunner: { run(command: string, args: readonly string[], options?: object): Promise<import('openflare-runner-core').ProcessResult> }, gitBinary?: string, timeoutMs?: number, redactor?: { add(secret: unknown): void, redact(input: unknown): string }, readFileImpl?: (path: string) => Promise<string>, dnsLookup?: import('./egressGuard.mjs').DnsLookup, workspaceLimits: import('./workspaceBudget.mjs').WorkspaceBudgetLimits, measureWorkspace?: typeof measureWorkspaceUsage, sampleFilesystem?: typeof sampleFileSystemSpace, workspaceMonitorIntervalMs?: number }} options
   */
  constructor(options) {
    if (!validWorkspaceBudgetLimits(options.workspaceLimits)) {
      throw new Error('git clone workspace limits are invalid')
    }
    this.processRunner = options.processRunner
    this.gitBinary = options.gitBinary ?? 'git'
    this.timeoutMs = options.timeoutMs ?? 120_000
    this.redactor = options.redactor
    this.readFileImpl = options.readFileImpl ?? ((path) => readFile(path, 'utf8'))
    this.dnsLookup =
      options.dnsLookup ?? /** @type {import('./egressGuard.mjs').DnsLookup} */ (systemDnsLookup)
    this.workspaceLimits = options.workspaceLimits
    this.measureWorkspace = options.measureWorkspace ?? measureWorkspaceUsage
    this.sampleFilesystem = options.sampleFilesystem ?? sampleFileSystemSpace
    this.workspaceMonitorIntervalMs =
      options.workspaceMonitorIntervalMs ?? WORKSPACE_MONITOR_INTERVAL_MS
  }

  /**
   * Measure visible clone workspace usage first and filesystem free space
   * immediately after it, in the same order as the build executor. The fixed
   * filesystem baseline charges allocation a directory walk cannot see, while
   * the absolute free-space floor remains the host backstop on a shared
   * filesystem.
   *
   * @param {readonly string[]} roots
   * @param {import('./workspaceBudget.mjs').WorkspaceBudgetLimits} limits
   * @param {FileSystemSpaceUsageTracker | null} [usageTracker]
   * @param {{ bytes: number, entries: number } | null} [baselineVisible]
   * @returns {Promise<{ usage: import('./workspaceBudget.mjs').WorkspaceUsage, filesystem: import('openflare-runner-core').FileSystemSpace | null }>}
   */
  async measureCloneWorkspaceBudget(roots, limits, usageTracker = null, baselineVisible = null) {
    /** @type {import('./workspaceBudget.mjs').WorkspaceUsage} */
    let visible
    try {
      visible = await this.measureWorkspace(roots, limits)
    } catch (cause) {
      throw cloneInfrastructureFailure('clone workspace usage could not be measured', cause)
    }
    if (visible.exceeded !== null) return { usage: visible, filesystem: null }

    /** @type {import('openflare-runner-core').FileSystemSpace} */
    let filesystem
    try {
      filesystem = await this.sampleFilesystem(roots)
    } catch (cause) {
      throw cloneInfrastructureFailure(
        'clone workspace filesystem usage could not be measured',
        cause
      )
    }
    if (filesystem.filesystems !== 1) {
      throw cloneInfrastructureFailure('clone workspace filesystem usage could not be measured')
    }
    /** @type {import('openflare-runner-core').FileSystemSpaceUsage} */
    let filesystemUsage
    try {
      filesystemUsage = usageTracker?.observe(filesystem) ?? { usedBytes: 0, usedInodes: null }
    } catch (cause) {
      throw cloneInfrastructureFailure(
        'clone workspace filesystem usage could not be measured',
        cause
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
   * Start the clone-time enforcement window before git writes any repository
   * bytes. `repo` and `home` are the only directories git may write; both are
   * per-job directories owned by the runner workspace.
   *
   * @param {{ destination: string, homeDir: string, signal?: AbortSignal }} input
   */
  async startCloneWorkspaceBudget(input) {
    const roots = [input.destination, input.homeDir]
    const limits = this.workspaceLimits
    const baseline = await this.measureCloneWorkspaceBudget(roots, limits)
    if (baseline.usage.exceeded) throw cloneWorkspaceBudgetFailure(baseline.usage, limits)
    if (baseline.filesystem === null) {
      throw cloneInfrastructureFailure('clone workspace filesystem usage could not be measured')
    }
    const usageTracker = new FileSystemSpaceUsageTracker(baseline.filesystem)
    const baselineVisible = {
      bytes: baseline.usage.bytes,
      entries: baseline.usage.entries,
    }
    const controller = new AbortController()
    const abortInputListener = () => controller.abort()
    if (input.signal?.aborted) {
      controller.abort()
    } else {
      input.signal?.addEventListener('abort', abortInputListener, { once: true })
    }
    const watcher = new WorkspaceBudgetWatcher({
      roots,
      limits,
      intervalMs: this.workspaceMonitorIntervalMs,
      measure: async () =>
        (await this.measureCloneWorkspaceBudget(roots, limits, usageTracker, baselineVisible))
          .usage,
      onExceeded: () => controller.abort(),
    }).start()
    return {
      roots,
      limits,
      usageTracker,
      baselineVisible,
      controller,
      watcher,
      inputSignal: input.signal,
      abortInputListener,
    }
  }

  /**
   * @param {{ breach: import('./workspaceBudget.mjs').WorkspaceUsage | null, measurementError: unknown, actionError?: unknown }} watch
   * @param {import('./workspaceBudget.mjs').WorkspaceBudgetLimits} limits
   * @returns {RunnerError | null}
   */
  cloneBudgetFailureFrom(watch, limits) {
    if (watch.actionError !== null && watch.actionError !== undefined) {
      return cloneInfrastructureFailure(
        'git child processes could not be stopped after workspace enforcement',
        watch.actionError
      )
    }
    if (watch.measurementError) {
      return cloneInfrastructureFailure(
        'clone workspace usage could not be measured',
        watch.measurementError
      )
    }
    if (watch.breach) return cloneWorkspaceBudgetFailure(watch.breach, limits)
    return null
  }

  /**
   * Stop sampling, then take the final measurement that catches a clone which
   * crossed the budget and exited before the next watcher interval.
   *
   * @param {Awaited<ReturnType<GitCloner['startCloneWorkspaceBudget']>>} session
   * @returns {Promise<RunnerError | null>}
   */
  async stopCloneWorkspaceBudget(session) {
    session.inputSignal?.removeEventListener('abort', session.abortInputListener)
    const watch = await session.watcher.stop()
    const watchedFailure = this.cloneBudgetFailureFrom(watch, session.limits)
    if (watchedFailure) return watchedFailure
    const finalMeasurement = await this.measureCloneWorkspaceBudget(
      session.roots,
      session.limits,
      session.usageTracker,
      session.baselineVisible
    )
    if (finalMeasurement.usage.exceeded) {
      return cloneWorkspaceBudgetFailure(finalMeasurement.usage, session.limits)
    }
    return null
  }

  /**
   * @param {string} label operation label
   * @param {readonly string[]} args git argv
   * @param {Record<string, string>} env child environment
   * @param {string} step runner step
   * @param {AbortSignal} [signal] cancellation signal shared by runner shutdown and workspace enforcement
   * @param {import('openflare-runner-core').RecordOutput} [recordOutput]
   * @returns {Promise<import('openflare-runner-core').ProcessResult>}
   */
  async runGit(label, args, env, step, signal, recordOutput) {
    if (signal?.aborted) {
      throw new RunnerError('GIT_CLONE_CANCELED', `git ${label} canceled before execution`, {
        step,
      })
    }
    let result
    try {
      result = await this.processRunner.run(this.gitBinary, args, {
        env,
        timeoutMs: this.timeoutMs,
        maxOutputBytes: 128 * 1024,
        signal,
      })
    } catch (cause) {
      throw new RunnerError('GIT_CLONE_FAILED', `git ${label} could not be executed`, {
        cause,
        step,
      })
    }
    const logStage =
      label === 'remote configuration'
        ? 'remote'
        : label === 'commit verification'
          ? 'revision'
          : label
    await recordOutput?.('git-' + logStage, result)
    if (result.aborted) {
      throw new RunnerError('GIT_CLONE_CANCELED', `git ${label} canceled by runner shutdown`, {
        step,
      })
    }
    if (result.timedOut) {
      throw new RunnerError('GIT_CLONE_TIMEOUT', `git ${label} timed out`, { step })
    }
    if (result.code !== 0) {
      const detail = conciseText(this.redactor?.redact(result.stderr || result.stdout) ?? '', 400)
      throw new RunnerError(
        'GIT_CLONE_FAILED',
        `git ${label} exited with code ${result.code ?? 'unknown'}${detail ? `: ${detail}` : ''}`,
        { step }
      )
    }
    return result
  }

  /**
   * Clone and verify exactly `commitSha` into an empty destination. The remote
   * itself is credential-free HTTPS; authentication exists only in the fetch
   * child process environment.
   *
   * `source` is the provider-described remote. Without it the input is the
   * original GitHub shape (owner/repo/installationToken) and the GitHub
   * source is derived exactly as before.
   *
   * `fetchRef` is only for pull/merge request previews: the head commit of a
   * fork lives in the base repository solely under the provider's PR ref, so
   * that ref is fetched instead of the bare sha. The checked-out commit is
   * still verified against `commitSha`; a head that moved fails closed.
   *
   * @param {{ owner: string, repo: string, commitSha: string, destination: string, homeDir: string, installationToken: string, source?: import('./providers/index.mjs').GitCloneSource, fetchRef?: string, hostEnv?: Record<string, string | undefined>, signal?: AbortSignal, recordOutput?: import('openflare-runner-core').RecordOutput }} input
   * @returns {Promise<void>}
   */
  async cloneExactCommit(input) {
    const invalid = () =>
      new RunnerError('GIT_CLONE_INPUT_INVALID', 'git clone input has an invalid shape', {
        step: 'clone',
      })
    if (!isValidCommitSha(input.commitSha) || !validTokenShape(input.installationToken)) {
      throw invalid()
    }
    if (input.fetchRef !== undefined && !isPreviewFetchRef(input.fetchRef)) throw invalid()
    let source = input.source
    if (source === undefined) {
      if (!isValidGitHubOwner(input.owner) || !isValidGitHubRepositoryName(input.repo)) {
        throw invalid()
      }
      source = gitHubCloneSource(input.owner, input.repo, input.installationToken)
    }
    if (
      !isSafeCloneRemote(source.remote) ||
      !validAuthEnvironment(source.authEnv) ||
      !Array.isArray(source.secrets) ||
      !source.secrets.every((secret) => typeof secret === 'string' && secret.length > 0) ||
      !Array.isArray(source.forbiddenConfigMarkers)
    ) {
      throw invalid()
    }
    for (const secret of [input.installationToken, ...source.secrets]) this.redactor?.add(secret)
    const remote = source.remote
    const baseEnv = gitBaseEnvironment(input.homeDir, input.hostEnv)
    const step = 'clone'
    const remoteUrl = new URL(remote)
    // Resolve the host exactly once. The vetted address is pinned into the
    // fetch environment below, so libcurl uses it at connect time instead of
    // resolving the tenant-controlled host a second time. Disabling redirects
    // above keeps a passing remote from bouncing the initial smart-HTTP
    // request somewhere unchecked.
    const pinned = await resolvePrivateNetworkAddress(remoteUrl.hostname, this.dnsLookup, {
      timeoutMs: this.timeoutMs,
      signal: input.signal,
    })
    if (input.signal?.aborted) {
      throw new RunnerError('GIT_CLONE_CANCELED', 'git clone canceled by runner shutdown', { step })
    }
    if (!pinned) {
      throw new RunnerError(
        'GIT_CLONE_HOST_BLOCKED',
        'git remote host is blocked or does not resolve under the private-network egress policy',
        { step }
      )
    }
    let fetchEnv = mergeGitConfigEnvironment(baseEnv, source.authEnv)
    if (!fetchEnv) throw invalid()
    const resolveEntry = pinnedGitResolveEntry(remoteUrl, pinned)
    if (resolveEntry !== null) {
      fetchEnv = appendGitConfigEntries(fetchEnv, [['http.curloptResolve', resolveEntry]])
      if (!fetchEnv) throw invalid()
    }

    const budgetSession = await this.startCloneWorkspaceBudget(input)
    const budgetSignal = budgetSession.controller.signal
    /** @type {unknown} */
    let primaryError = null
    try {
      await this.runGit(
        'init',
        ['init', '--quiet', input.destination],
        baseEnv,
        step,
        budgetSignal,
        input.recordOutput
      )
      await this.runGit(
        'remote configuration',
        ['-C', input.destination, 'remote', 'add', 'origin', remote],
        baseEnv,
        step,
        budgetSignal,
        input.recordOutput
      )
      await this.runGit(
        'fetch',
        [
          '-C',
          input.destination,
          'fetch',
          '--depth=1',
          '--no-tags',
          'origin',
          input.fetchRef ?? input.commitSha,
        ],
        fetchEnv,
        step,
        budgetSignal,
        input.recordOutput
      )
      await this.runGit(
        'checkout',
        ['-C', input.destination, 'checkout', '--quiet', '--detach', 'FETCH_HEAD'],
        baseEnv,
        step,
        budgetSignal,
        input.recordOutput
      )
      const revParse = await this.runGit(
        'commit verification',
        ['-C', input.destination, 'rev-parse', 'HEAD'],
        baseEnv,
        step,
        budgetSignal,
        input.recordOutput
      )
      if (revParse.stdout.trim() !== input.commitSha) {
        throw new RunnerError(
          'GIT_COMMIT_MISMATCH',
          'checked out commit does not match webhook commit',
          {
            step,
          }
        )
      }

      let gitConfig
      try {
        gitConfig = await this.readFileImpl(join(input.destination, '.git', 'config'))
      } catch (cause) {
        throw new RunnerError(
          'GIT_CLONE_FAILED',
          'cloned repository config could not be inspected',
          {
            cause,
            step,
          }
        )
      }
      const persisted = [
        input.installationToken,
        ...source.secrets,
        ...source.forbiddenConfigMarkers,
      ]
      if (
        persisted.some((marker) => gitConfig.includes(marker)) ||
        /extraheader/i.test(gitConfig)
      ) {
        throw new RunnerError(
          'GIT_CREDENTIAL_PERSISTED',
          'git credential material persisted in clone config',
          {
            step,
          }
        )
      }
    } catch (error) {
      primaryError = error
    }

    const budgetFailure = await this.stopCloneWorkspaceBudget(budgetSession)
    if (budgetFailure) throw budgetFailure
    if (primaryError) throw primaryError
  }
}

/**
 * The only non-sha refs a clone may fetch: the provider-maintained head ref of
 * a pull request (GitHub/Gitea) or merge request (GitLab).
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function isPreviewFetchRef(value) {
  return (
    typeof value === 'string' &&
    /^refs\/(?:pull|merge-requests)\/[1-9][0-9]{0,9}\/head$/.test(value)
  )
}
