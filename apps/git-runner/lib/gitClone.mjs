import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { conciseText, RunnerError } from './errors.mjs'
import { isValidCommitSha, isValidGitHubOwner, isValidGitHubRepositoryName } from './job.mjs'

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
    // Defence in depth: the remote is always https://github.com, so no other
    // transport (ext::, file://, ssh) may ever be reached, even via a
    // redirect or a future code path.
    GIT_ALLOW_PROTOCOL: 'https',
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

/** Clone exact commits with shell-free git invocations. */
export class GitCloner {
  /**
   * @param {{ processRunner: { run(command: string, args: readonly string[], options?: object): Promise<import('./process.mjs').ProcessResult> }, gitBinary?: string, timeoutMs?: number, redactor?: { add(secret: unknown): void, redact(input: unknown): string }, readFileImpl?: (path: string) => Promise<string> }} options
   */
  constructor(options) {
    this.processRunner = options.processRunner
    this.gitBinary = options.gitBinary ?? 'git'
    this.timeoutMs = options.timeoutMs ?? 120_000
    this.redactor = options.redactor
    this.readFileImpl = options.readFileImpl ?? ((path) => readFile(path, 'utf8'))
  }

  /**
   * @param {string} label operation label
   * @param {readonly string[]} args git argv
   * @param {Record<string, string>} env child environment
   * @param {string} step runner step
   * @param {AbortSignal} [signal] runner shutdown signal
   * @param {import('./stageLogs.mjs').RecordOutput} [recordOutput]
   * @returns {Promise<import('./process.mjs').ProcessResult>}
   */
  async runGit(label, args, env, step, signal, recordOutput) {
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
   * @param {{ owner: string, repo: string, commitSha: string, destination: string, homeDir: string, installationToken: string, hostEnv?: Record<string, string | undefined>, signal?: AbortSignal, recordOutput?: import('./stageLogs.mjs').RecordOutput }} input
   * @returns {Promise<void>}
   */
  async cloneExactCommit(input) {
    if (
      !isValidGitHubOwner(input.owner) ||
      !isValidGitHubRepositoryName(input.repo) ||
      !isValidCommitSha(input.commitSha) ||
      !validTokenShape(input.installationToken)
    ) {
      throw new RunnerError('GIT_CLONE_INPUT_INVALID', 'git clone input has an invalid shape', {
        step: 'clone',
      })
    }
    this.redactor?.add(input.installationToken)
    this.redactor?.add(gitHubBasicCredential(input.installationToken))
    const remote = `https://github.com/${input.owner}/${input.repo}.git`
    const baseEnv = gitBaseEnvironment(input.homeDir, input.hostEnv)
    const authEnv = { ...baseEnv, ...gitHubAuthEnvironment(input.installationToken) }
    const step = 'clone'

    await this.runGit(
      'init',
      ['init', '--quiet', input.destination],
      baseEnv,
      step,
      input.signal,
      input.recordOutput
    )
    await this.runGit(
      'remote configuration',
      ['-C', input.destination, 'remote', 'add', 'origin', remote],
      baseEnv,
      step,
      input.signal,
      input.recordOutput
    )
    await this.runGit(
      'fetch',
      ['-C', input.destination, 'fetch', '--depth=1', '--no-tags', 'origin', input.commitSha],
      authEnv,
      step,
      input.signal,
      input.recordOutput
    )
    await this.runGit(
      'checkout',
      ['-C', input.destination, 'checkout', '--quiet', '--detach', 'FETCH_HEAD'],
      baseEnv,
      step,
      input.signal,
      input.recordOutput
    )
    const revParse = await this.runGit(
      'commit verification',
      ['-C', input.destination, 'rev-parse', 'HEAD'],
      baseEnv,
      step,
      input.signal,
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
      throw new RunnerError('GIT_CLONE_FAILED', 'cloned repository config could not be inspected', {
        cause,
        step,
      })
    }
    if (
      gitConfig.includes(input.installationToken) ||
      gitConfig.includes('x-access-token:') ||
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
  }
}
