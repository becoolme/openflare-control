import { createPrivateKey, createSign } from 'node:crypto'
import { conciseText, GitHubApiError } from './errors.mjs'
import { isValidCommitSha, isValidGitHubOwner, isValidGitHubRepositoryName } from './job.mjs'
import { hasControlCharacters } from './text.mjs'

/** @param {string | Uint8Array} value */
function base64url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

/** @param {string} value */
function assertAppId(value) {
  if (!/^[0-9]{1,39}$/.test(value)) throw new Error('GitHub App id must be numeric')
  return value
}

/** @param {string} value */
function normalizePrivateKey(value) {
  try {
    return createPrivateKey(value)
  } catch {
    throw new Error('GITHUB_APP_PRIVATE_KEY is not a valid PEM private key')
  }
}

/**
 * Mint a short-lived RS256 GitHub App JWT using only Node core crypto. The
 * JWT is returned to the caller for immediate use and is never persisted.
 *
 * @param {{ appId: string, privateKey: string | import('node:crypto').KeyObject, now?: () => number }} options
 * @returns {string}
 */
export function createGitHubAppJwt(options) {
  const appId = assertAppId(options.appId)
  const nowSeconds = Math.floor((options.now?.() ?? Date.now()) / 1000)
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64url(
    JSON.stringify({
      iss: appId,
      iat: nowSeconds - 60,
      exp: nowSeconds + 9 * 60,
    })
  )
  const unsigned = `${header}.${payload}`
  const signer = createSign('RSA-SHA256')
  signer.update(unsigned)
  signer.end()
  const signature = signer.sign(options.privateKey)
  return `${unsigned}.${base64url(signature)}`
}

/** GitHub App installation-token and commit-status client. Tokens remain memory-only. */
export class GitHubAppClient {
  /**
   * @param {{ appId: string, privateKey: string, apiBaseUrl?: string, timeoutMs?: number, fetchImpl?: typeof fetch, now?: () => number }} options
   */
  constructor(options) {
    this.appId = assertAppId(options.appId)
    this.privateKey = normalizePrivateKey(options.privateKey)
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * @param {string} path API path beginning with `/`
   * @param {{ method: string, token: string, body?: Record<string, unknown>, failureCode: string, step: string }} request
   * @returns {Promise<Record<string, unknown>>}
   */
  async requestJson(path, request) {
    const controller = new AbortController()
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    let response
    try {
      response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
        method: request.method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${request.token}`,
          'content-type': 'application/json',
          'user-agent': 'openflare-git-runner',
          'x-github-api-version': '2022-11-28',
        },
        body: JSON.stringify(request.body ?? {}),
        signal: controller.signal,
      })
    } catch (cause) {
      clearTimeout(timeout)
      throw new GitHubApiError(
        request.failureCode,
        0,
        timedOut ? 'GitHub request timed out' : 'GitHub request failed',
        { cause, step: request.step }
      )
    }

    let payload = null
    try {
      payload = await response.json()
    } catch (cause) {
      if (timedOut) {
        throw new GitHubApiError(request.failureCode, 0, 'GitHub request timed out', {
          cause,
          step: request.step,
        })
      }
      payload = null
    } finally {
      clearTimeout(timeout)
    }
    if (!response.ok) {
      throw new GitHubApiError(
        request.failureCode,
        response.status,
        `GitHub request rejected with HTTP ${response.status}`,
        { step: request.step }
      )
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new GitHubApiError(
        request.failureCode,
        response.status,
        'GitHub returned an invalid response',
        {
          step: request.step,
        }
      )
    }
    return /** @type {Record<string, unknown>} */ (payload)
  }

  /**
   * Exchange the App JWT for a short-lived installation access token. The
   * token is returned to the caller and intentionally not cached on `this`.
   *
   * @param {string} installationId numeric GitHub installation id
   * @returns {Promise<{ token: string, expiresAt: string | null }>}
   */
  async createInstallationToken(installationId) {
    if (!/^[0-9]{1,39}$/.test(installationId)) {
      throw new GitHubApiError(
        'GITHUB_TOKEN_EXCHANGE_FAILED',
        0,
        'GitHub installation id has an invalid shape',
        { step: 'github-token' }
      )
    }
    const jwt = createGitHubAppJwt({
      appId: this.appId,
      privateKey: this.privateKey,
      now: this.now,
    })
    const payload = await this.requestJson(
      `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: 'POST',
        token: jwt,
        failureCode: 'GITHUB_TOKEN_EXCHANGE_FAILED',
        step: 'github-token',
      }
    )
    const token = payload.token
    if (
      typeof token !== 'string' ||
      token.length < 10 ||
      token.length > 512 ||
      !/^[!-~]+$/.test(token)
    ) {
      throw new GitHubApiError(
        'GITHUB_TOKEN_EXCHANGE_FAILED',
        0,
        'GitHub token exchange returned an invalid token shape',
        { step: 'github-token' }
      )
    }
    return {
      token,
      expiresAt: typeof payload.expires_at === 'string' ? payload.expires_at : null,
    }
  }

  /**
   * Write a GitHub commit status. This is deliberately small and optional:
   * deployment truth remains the plane job state machine.
   *
   * @param {{ token: string, owner: string, repo: string, sha: string, state: 'pending' | 'success' | 'failure' | 'error', description: string, context?: string, targetUrl?: string | null }} input
   * @returns {Promise<void>}
   */
  async createCommitStatus(input) {
    if (
      !isValidGitHubOwner(input.owner) ||
      !isValidGitHubRepositoryName(input.repo) ||
      !isValidCommitSha(input.sha) ||
      !['pending', 'success', 'failure', 'error'].includes(input.state)
    ) {
      throw new GitHubApiError(
        'GITHUB_STATUS_FAILED',
        0,
        'commit status target has an invalid shape',
        {
          step: 'github-status',
        }
      )
    }
    const context = input.context ?? 'openflare/git-deploy'
    if (context.length > 100 || hasControlCharacters(context)) {
      throw new GitHubApiError(
        'GITHUB_STATUS_FAILED',
        0,
        'commit status context has an invalid shape',
        {
          step: 'github-status',
        }
      )
    }
    /** @type {Record<string, unknown>} */
    const body = {
      state: input.state,
      context,
      description: conciseText(input.description, 140),
    }
    if (input.targetUrl) {
      let target
      try {
        target = new URL(input.targetUrl)
      } catch {
        target = null
      }
      if (!target || (target.protocol !== 'https:' && target.protocol !== 'http:')) {
        throw new GitHubApiError('GITHUB_STATUS_FAILED', 0, 'commit status target URL is invalid', {
          step: 'github-status',
        })
      }
      body.target_url = target.toString()
    }
    await this.requestJson(
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/statuses/${encodeURIComponent(input.sha)}`,
      {
        method: 'POST',
        token: input.token,
        body,
        failureCode: 'GITHUB_STATUS_FAILED',
        step: 'github-status',
      }
    )
  }
}
