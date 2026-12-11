import { createPrivateKey, createSign } from 'node:crypto'
import {
  conciseText,
  GitHubApiError,
  isValidCommitSha,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  hasControlCharacters,
} from 'openflare-runner-core'
import { HttpResponseTooLargeError, readBoundedResponseJson } from './httpResponse.mjs'

/** @typedef {{ method: string, token: string, body?: Record<string, unknown>, failureCode: string, step: string }} GitHubRequest */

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
   * @param {GitHubRequest} request
   * @returns {Promise<{payload: unknown, hasNext: boolean}>}
   */
  async requestPage(path, request) {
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
        body: request.method === 'GET' ? undefined : JSON.stringify(request.body ?? {}),
        redirect: 'error',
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
      payload = await readBoundedResponseJson(response, 4 * 1024 * 1024, 'GitHub response')
    } catch (cause) {
      if (timedOut) {
        throw new GitHubApiError(request.failureCode, 0, 'GitHub request timed out', {
          cause,
          step: request.step,
        })
      }
      if (cause instanceof HttpResponseTooLargeError) {
        throw new GitHubApiError(request.failureCode, response.status, cause.message, {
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
    return { payload, hasNext: /;\s*rel="next"/i.test(response.headers.get('link') ?? '') }
  }

  /** @param {string} path @param {GitHubRequest} request */
  async requestJson(path, request) {
    const { payload } = await this.requestPage(path, request)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new GitHubApiError(request.failureCode, 502, 'GitHub returned an invalid response', {
        step: request.step,
      })
    }
    return /** @type {Record<string, unknown>} */ (payload)
  }

  /**
   * Exchange the App JWT for a short-lived installation access token. The
   * token is returned to the caller and intentionally not cached on `this`.
   *
   * @param {string} installationId numeric GitHub installation id
   * @param {{permissions: Record<string,string>, repository_ids?: number[]}} [scope]
   * @returns {Promise<{ token: string, expiresAt: string | null }>}
   */
  async createInstallationToken(installationId, scope) {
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
        body: scope,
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
   * The configured App as GitHub reports it. The console install URL needs the
   * public slug; the plane never receives the App private key.
   *
   * @returns {Promise<{ id: string, slug: string }>}
   */
  async appInfo() {
    const jwt = createGitHubAppJwt({
      appId: this.appId,
      privateKey: this.privateKey,
      now: this.now,
    })
    const payload = await this.requestJson('/app', {
      method: 'GET',
      token: jwt,
      failureCode: 'GITHUB_CATALOG_FAILED',
      step: 'github-catalog',
    })
    const app = /** @type {{ id?: unknown, slug?: unknown }} */ (payload)
    if (
      typeof app.id !== 'number' ||
      !Number.isSafeInteger(app.id) ||
      app.id <= 0 ||
      String(app.id) !== this.appId ||
      typeof app.slug !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,99}$/.test(app.slug)
    ) {
      throw new GitHubApiError('GITHUB_CATALOG_FAILED', 502, 'Invalid GitHub App response', {
        step: 'github-catalog',
      })
    }
    return { id: this.appId, slug: app.slug }
  }

  /**
   * One installation of the configured App. The setup callback uses this to
   * confirm the installation belongs to this App and to read the account from
   * GitHub instead of trusting callback query parameters.
   *
   * @param {string} installationId
   * @returns {Promise<{ installationId: string, appId: string, accountLogin: string, accountType: string, status: 'ACTIVE' | 'SUSPENDED' }>}
   */
  async installation(installationId) {
    if (!/^[0-9]{1,39}$/.test(installationId)) {
      throw new GitHubApiError('GITHUB_CATALOG_FAILED', 0, 'GitHub installation id is invalid', {
        step: 'github-catalog',
      })
    }
    const jwt = createGitHubAppJwt({
      appId: this.appId,
      privateKey: this.privateKey,
      now: this.now,
    })
    const payload = await this.requestJson(
      `/app/installations/${encodeURIComponent(installationId)}`,
      {
        method: 'GET',
        token: jwt,
        failureCode: 'GITHUB_CATALOG_FAILED',
        step: 'github-catalog',
      }
    )
    const row =
      /** @type {{ id?: unknown, app_id?: unknown, account?: { login?: unknown, type?: unknown }, suspended_at?: unknown }} */ (
        payload
      )
    const accountType = row.account?.type
    const accountLogin = row.account?.login
    if (
      typeof row.id !== 'number' ||
      !Number.isSafeInteger(row.id) ||
      row.id <= 0 ||
      String(row.id) !== installationId ||
      String(row.app_id) !== this.appId ||
      !['User', 'Organization'].includes(String(accountType)) ||
      !isValidGitHubOwner(String(accountLogin))
    ) {
      throw new GitHubApiError('GITHUB_CATALOG_FAILED', 502, 'Invalid GitHub installation', {
        step: 'github-catalog',
      })
    }
    return {
      installationId,
      appId: this.appId,
      accountLogin: String(accountLogin),
      accountType: String(accountType),
      status: row.suspended_at ? 'SUSPENDED' : 'ACTIVE',
    }
  }

  /** @param {number} page */
  async listInstallations(page) {
    const jwt = createGitHubAppJwt({
      appId: this.appId,
      privateKey: this.privateKey,
      now: this.now,
    })
    const { payload, hasNext } = await this.requestPage(
      '/app/installations?per_page=100&page=' + page,
      {
        method: 'GET',
        token: jwt,
        failureCode: 'GITHUB_CATALOG_FAILED',
        step: 'github-catalog',
      }
    )
    if (!Array.isArray(payload))
      throw new GitHubApiError('GITHUB_CATALOG_FAILED', 502, 'Invalid GitHub installation list')
    const installations = payload
      .filter((row) => ['User', 'Organization'].includes(row?.account?.type))
      .map((row) => {
        if (
          !Number.isSafeInteger(row.id) ||
          row.id <= 0 ||
          String(row.app_id) !== this.appId ||
          !isValidGitHubOwner(row.account.login)
        ) {
          throw new GitHubApiError('GITHUB_CATALOG_FAILED', 502, 'Invalid GitHub installation')
        }
        return {
          installationId: String(row.id),
          appId: this.appId,
          accountLogin: String(row.account.login),
          accountType: String(row.account.type),
          status: row.suspended_at ? 'SUSPENDED' : 'ACTIVE',
        }
      })
    return { installations, nextPage: hasNext ? page + 1 : null }
  }

  /**
   * The token for branch discovery can see only the selected repository. Resolve
   * its current name from GitHub; callers never supply an arbitrary repo URL.
   * @param {string} installationId @param {number} page @param {number | null} repositoryId
   */
  async catalog(installationId, page, repositoryId) {
    const paging = 'per_page=100&page=' + page
    const { token } = await this.createInstallationToken(
      installationId,
      repositoryId === null
        ? { permissions: { metadata: 'read' } }
        : { permissions: { contents: 'read' }, repository_ids: [repositoryId] }
    )
    const request = {
      method: 'GET',
      token,
      failureCode: 'GITHUB_CATALOG_FAILED',
      step: 'github-catalog',
    }
    const invalid = () =>
      new GitHubApiError(request.failureCode, 502, 'Invalid GitHub catalog response', {
        step: request.step,
      })
    const repos = await this.requestPage(
      '/installation/repositories?' + (repositoryId === null ? paging : 'per_page=1'),
      request
    )
    const list = /** @type {{repositories?: unknown}} */ (repos.payload)?.repositories
    if (!Array.isArray(list)) throw invalid()
    const repositories = list.map((row) => {
      const owner = row?.owner?.login
      if (
        !Number.isSafeInteger(row?.id) ||
        row.id <= 0 ||
        !isValidGitHubOwner(owner) ||
        !isValidGitHubRepositoryName(row?.name) ||
        typeof row.default_branch !== 'string'
      )
        throw invalid()
      return {
        id: Number(row.id),
        name: String(owner) + '/' + row.name,
        defaultBranch: String(row.default_branch),
      }
    })
    if (repositoryId === null) return { repositories, nextPage: repos.hasNext ? page + 1 : null }
    const repo = repositories[0]
    if (!repo || repo.id !== repositoryId || repositories.length !== 1) throw invalid()
    const branches = await this.requestPage('/repos/' + repo.name + '/branches?' + paging, request)
    if (!Array.isArray(branches.payload)) throw invalid()
    return {
      branches: branches.payload.map((row) => {
        if (
          typeof row?.name !== 'string' ||
          row.name.length === 0 ||
          row.name.length > 255 ||
          !isValidCommitSha(row?.commit?.sha)
        )
          throw invalid()
        return { name: String(row.name), sha: String(row.commit.sha) }
      }),
      nextPage: branches.hasNext ? page + 1 : null,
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
