import { request as httpsRequest } from 'node:https'
import {
  createPrivateNetworkPinnedLookup,
  resolvesUnderPrivateNetworkPolicy,
  systemDnsLookup,
} from '../egressGuard.mjs'
import {
  conciseText,
  RunnerError,
  isValidForgeBaseUrl,
  hasControlCharacters,
} from 'openflare-runner-core'
/** @typedef {import('./index.mjs').GitProvider} GitProvider */
/** @typedef {import('openflare-runner-core').GitDeploymentJob} GitDeploymentJob */
/** @typedef {import('openflare-runner-core').GitJobConnection} GitJobConnection */

const DEFAULT_TOKEN_USERNAME = 'oauth2'
const DEFAULT_STATUS_TIMEOUT_MS = 10_000

/**
 * One path segment of a forge namespace or project slug (same rule as the
 * plane's `isValidForgePathSegment`).
 *
 * @param {unknown} segment
 * @param {number} max
 */
export function isValidForgePathSegment(segment, max) {
  return (
    typeof segment === 'string' &&
    segment.length > 0 &&
    segment.length <= max &&
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(segment) &&
    !segment.endsWith('.') &&
    !segment.endsWith('.git') &&
    !segment.endsWith('.atom')
  )
}

/**
 * HTTP basic credential for a forge's git smart-HTTP endpoint. GitLab and
 * Gitea both accept an access token as the basic password; GitLab needs a
 * username (`oauth2` works for personal, project and OAuth tokens) and Gitea
 * ignores it.
 *
 * @param {string} username
 * @param {string} token
 */
export function forgeBasicCredential(username, token) {
  return Buffer.from(`${username}:${token}`, 'utf8').toString('base64')
}

/**
 * @param {GitDeploymentJob} job
 * @returns {GitJobConnection}
 */
function connectionOf(job) {
  const connection = job.connection
  if (!connection || !isValidForgeBaseUrl(connection.baseUrl)) {
    throw new RunnerError('PLANE_JOB_INVALID', 'claimed deployment job has an invalid shape', {
      step: 'claim',
    })
  }
  return connection
}

/**
 * @typedef {{
 *   url: string,
 *   headers: Record<string, string>,
 *   body: string,
 *   timeoutMs: number,
 *   lookup: import('../egressGuard.mjs').PinnedLookup,
 * }} ForgeStatusTransportInput
 * @typedef {(input: ForgeStatusTransportInput) => Promise<{ status: number }>} ForgeStatusTransport
 */

/**
 * Minimal HTTPS POST transport for commit statuses. Unlike a generic fetch
 * client it never follows redirects, uses no shared agent, and accepts the
 * pinned connect-time lookup. Response bytes are drained without buffering;
 * only the status code is needed.
 *
 * @type {ForgeStatusTransport}
 */
export async function nodeHttpsStatusTransport(input) {
  return await new Promise((resolve, reject) => {
    let settled = false
    /** @type {ReturnType<typeof httpsRequest> | null} */
    let request = null
    /** @param {unknown} error @param {number} [status] */
    const finish = (error, status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve({ status: status ?? 0 })
    }
    const timer = setTimeout(() => {
      request?.destroy(new Error(`forge commit status timed out after ${input.timeoutMs}ms`))
    }, input.timeoutMs)
    try {
      const target = new URL(input.url)
      if (target.protocol !== 'https:') throw new Error('forge commit status URL must use https')
      request = httpsRequest(
        target,
        {
          method: 'POST',
          agent: false,
          lookup: input.lookup,
          headers: {
            ...input.headers,
            'content-length': String(Buffer.byteLength(input.body, 'utf8')),
          },
        },
        (response) => {
          response.on('end', () => finish(null, response.statusCode ?? 0))
          response.on('error', finish)
          // A socket torn down mid-body never emits 'end'; settle instead of
          // waiting on a timer that may no longer have a live request to abort.
          response.on('close', () =>
            finish(new Error('forge commit status response closed before completion'))
          )
          response.resume()
        }
      )
    } catch (error) {
      finish(error)
      return
    }
    request.on('error', finish)
    request.end(input.body)
  })
}

/**
 * @typedef {{
 *   url: string,
 *   headers: Record<string, string>,
 *   body: Record<string, unknown>,
 * }} ForgeStatusRequest
 * @typedef {{
 *   id: string,
 *   displayName: string,
 *   isValidRepository: (job: GitDeploymentJob) => boolean,
 *   statusRequest: (
 *     job: GitDeploymentJob,
 *     connection: GitJobConnection,
 *     token: string,
 *     status: import('./index.mjs').CommitStatusInput
 *   ) => ForgeStatusRequest,
 *   transport?: ForgeStatusTransport,
 *   dnsLookup?: import('../egressGuard.mjs').DnsLookup,
 *   timeoutMs?: number,
 * }} TokenForgeOptions
 */

/**
 * Shared runner-side implementation for token-based, self-hosted forges. The
 * credential is the connection token the plane handed out with the claim;
 * nothing is minted and nothing is cached across jobs.
 *
 * @implements {GitProvider}
 */
class TokenForgeProvider {
  /** @param {TokenForgeOptions} options */
  constructor(options) {
    this.id = options.id
    this.displayName = options.displayName
    this.validRepository = options.isValidRepository
    this.buildStatusRequest = options.statusRequest
    this.transport = options.transport ?? nodeHttpsStatusTransport
    this.dnsLookup =
      options.dnsLookup ?? /** @type {import('../egressGuard.mjs').DnsLookup} */ (systemDnsLookup)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS
    this.pinnedLookup = createPrivateNetworkPinnedLookup(
      this.dnsLookup,
      `${this.displayName} commit status`,
      { timeoutMs: this.timeoutMs }
    )
  }

  /**
   * @param {GitDeploymentJob} job
   * @returns {boolean}
   */
  isValidRepository(job) {
    return this.validRepository(job)
  }

  /**
   * @param {GitDeploymentJob} job
   * @returns {Promise<import('./index.mjs').GitCloneCredential>}
   */
  async createCloneCredential(job) {
    const connection = connectionOf(job)
    const username = connection.tokenUsername ?? DEFAULT_TOKEN_USERNAME
    return {
      token: connection.token,
      secrets: [connection.token, forgeBasicCredential(username, connection.token)],
    }
  }

  /**
   * Credential-free remote on the connection's base URL plus an ephemeral
   * basic-auth extraheader scoped to that base URL only.
   *
   * @param {GitDeploymentJob} job
   * @param {import('./index.mjs').GitCloneCredential} credential
   * @returns {import('./index.mjs').GitCloneSource}
   */
  cloneSource(job, credential) {
    const connection = connectionOf(job)
    const username = connection.tokenUsername ?? DEFAULT_TOKEN_USERNAME
    const basic = forgeBasicCredential(username, credential.token)
    return {
      remote: `${connection.baseUrl}/${job.repositoryOwner}/${job.repositoryName}.git`,
      authEnv: {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `http.${connection.baseUrl}/.extraheader`,
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
      },
      secrets: [credential.token, basic],
      forbiddenConfigMarkers: [`${username}:${credential.token}`],
    }
  }

  /**
   * @param {GitDeploymentJob} job
   * @param {import('./index.mjs').GitCloneCredential} credential
   * @param {import('./index.mjs').CommitStatusInput} status
   */
  async reportCommitStatus(job, credential, status) {
    const step = `${this.id}-status`
    const fail = (/** @type {string} */ message, /** @type {unknown} */ cause = undefined) =>
      new RunnerError(`${this.id.toUpperCase()}_STATUS_FAILED`, message, { step, cause })
    if (
      !['pending', 'success', 'failure', 'error'].includes(status.state) ||
      status.context.length > 100 ||
      hasControlCharacters(status.context)
    ) {
      throw fail('commit status input has an invalid shape')
    }
    if (status.targetUrl) {
      let target = null
      try {
        target = new URL(status.targetUrl)
      } catch {
        target = null
      }
      if (!target || (target.protocol !== 'https:' && target.protocol !== 'http:')) {
        throw fail('commit status target URL is invalid')
      }
    }
    const request = this.buildStatusRequest(job, connectionOf(job), credential.token, status)
    // Node skips custom lookups for IP literals, and test transports do not
    // implement DNS themselves, so every status request first passes the same
    // private-network policy as a standalone check. The production transport
    // then repeats the validation inside its pinned connect-time lookup.
    if (
      !(await resolvesUnderPrivateNetworkPolicy(new URL(request.url).hostname, this.dnsLookup, {
        timeoutMs: this.timeoutMs,
      }))
    ) {
      throw fail(`${this.displayName} commit status host is blocked by the egress policy`)
    }
    let response
    try {
      response = await this.transport({
        url: request.url,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...request.headers,
        },
        body: JSON.stringify(request.body),
        timeoutMs: this.timeoutMs,
        lookup: this.pinnedLookup,
      })
    } catch (cause) {
      throw fail(`${this.displayName} commit status request failed`, cause)
    }
    if (response.status < 200 || response.status >= 300) {
      throw fail(`${this.displayName} commit status returned HTTP ${response.status}`)
    }
  }
}

/** @param {string} owner */
export function isValidGitLabNamespace(owner) {
  if (typeof owner !== 'string' || owner.length === 0 || owner.length > 255) return false
  const segments = owner.split('/')
  return segments.length <= 20 && segments.every((s) => isValidForgePathSegment(s, 255))
}

/** GitLab status states: pending, running, success, failed, canceled. */
const GITLAB_STATE = /** @type {const} */ ({
  pending: 'pending',
  success: 'success',
  failure: 'failed',
  error: 'failed',
})

/**
 * `POST /api/v4/projects/:id/statuses/:sha`, with the project addressed by its
 * URL-encoded `namespace/path`.
 *
 * @type {TokenForgeOptions['statusRequest']}
 */
function gitlabStatusRequest(job, connection, token, status) {
  const project = encodeURIComponent(`${job.repositoryOwner}/${job.repositoryName}`)
  /** @type {Record<string, unknown>} */
  const body = {
    state: GITLAB_STATE[status.state],
    name: status.context,
    description: conciseText(status.description, 140),
  }
  if (status.targetUrl) body.target_url = new URL(status.targetUrl).toString()
  return {
    url: `${connection.baseUrl}/api/v4/projects/${project}/statuses/${job.commitSha}`,
    headers: { 'private-token': token },
    body,
  }
}

/**
 * `POST /api/v1/repos/:owner/:repo/statuses/:sha`; Gitea uses the same state
 * names as GitHub.
 *
 * @type {TokenForgeOptions['statusRequest']}
 */
function giteaStatusRequest(job, connection, token, status) {
  /** @type {Record<string, unknown>} */
  const body = {
    state: status.state,
    context: status.context,
    description: conciseText(status.description, 140),
  }
  if (status.targetUrl) body.target_url = new URL(status.targetUrl).toString()
  const owner = encodeURIComponent(job.repositoryOwner)
  const repo = encodeURIComponent(job.repositoryName)
  return {
    url: `${connection.baseUrl}/api/v1/repos/${owner}/${repo}/statuses/${job.commitSha}`,
    headers: { authorization: `token ${token}` },
    body,
  }
}

export class GitLabProvider extends TokenForgeProvider {
  /** @param {{ transport?: ForgeStatusTransport, dnsLookup?: import('../egressGuard.mjs').DnsLookup, timeoutMs?: number }} [options] */
  constructor(options = {}) {
    super({
      ...options,
      id: 'gitlab',
      displayName: 'GitLab',
      isValidRepository: (job) =>
        isValidGitLabNamespace(job.repositoryOwner) &&
        isValidForgePathSegment(job.repositoryName, 255),
      statusRequest: gitlabStatusRequest,
    })
  }
}

export class GiteaProvider extends TokenForgeProvider {
  /** @param {{ transport?: ForgeStatusTransport, dnsLookup?: import('../egressGuard.mjs').DnsLookup, timeoutMs?: number }} [options] */
  constructor(options = {}) {
    super({
      ...options,
      id: 'gitea',
      displayName: 'Gitea',
      isValidRepository: (job) =>
        isValidForgePathSegment(job.repositoryOwner, 40) &&
        isValidForgePathSegment(job.repositoryName, 100),
      statusRequest: giteaStatusRequest,
    })
  }
}
