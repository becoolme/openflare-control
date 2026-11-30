import { conciseText, PlaneApiError } from './errors.mjs'

/**
 * Narrow client for the trusted-runner queue API. The bearer token is only
 * placed in the Authorization header and is never included in errors.
 */
export class PlaneClient {
  /**
   * @param {{ baseUrl: string, token: string, timeoutMs?: number, fetchImpl?: typeof fetch }} options
   */
  constructor(options) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  /**
   * @param {string} method
   * @param {string} path absolute plane path beginning with `/`
   * @param {Record<string, unknown>} body
   * @param {string} step runner step for error context
   * @returns {Promise<Record<string, unknown>>}
   */
  async request(method, path, body, step) {
    const controller = new AbortController()
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    let response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${this.token}`,
          'content-type': 'application/json',
          'user-agent': 'openflare-git-runner',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (cause) {
      clearTimeout(timeout)
      throw new PlaneApiError(0, timedOut ? 'plane request timed out' : 'plane request failed', {
        cause,
        step,
      })
    }

    let payload = null
    try {
      payload = await response.json()
    } catch (cause) {
      if (timedOut) {
        throw new PlaneApiError(0, 'plane request timed out', { cause, step })
      }
      payload = null
    } finally {
      clearTimeout(timeout)
    }
    if (!response.ok) {
      const errorObject =
        payload !== null && typeof payload === 'object' && !Array.isArray(payload)
          ? /** @type {Record<string, unknown>} */ (payload).error
          : null
      const errorRecord =
        errorObject !== null && typeof errorObject === 'object' && !Array.isArray(errorObject)
          ? /** @type {Record<string, unknown>} */ (errorObject)
          : null
      const planeCode = typeof errorRecord?.code === 'string' ? errorRecord.code : undefined
      const planeMessage =
        typeof errorRecord?.message === 'string'
          ? conciseText(errorRecord.message, 300)
          : `HTTP ${response.status}`
      throw new PlaneApiError(response.status, `plane request rejected: ${planeMessage}`, {
        planeCode,
        step,
      })
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new PlaneApiError(response.status, 'plane returned an invalid JSON response', { step })
    }
    return /** @type {Record<string, unknown>} */ (payload)
  }

  /**
   * @param {unknown} payload
   * @param {string} step
   * @returns {Record<string, unknown>}
   */
  dataObject(payload, step) {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new PlaneApiError(0, 'plane response is missing data', { step })
    }
    const data = /** @type {Record<string, unknown>} */ (payload).data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new PlaneApiError(0, 'plane response is missing data', { step })
    }
    return /** @type {Record<string, unknown>} */ (data)
  }

  /** @param {string} runnerId */
  async claimJob(runnerId) {
    const payload = await this.request(
      'POST',
      '/api/internal/git-deploy/jobs/claim',
      { runnerId },
      'claim'
    )
    const data = this.dataObject(payload, 'claim')
    return data.job ?? null
  }

  /**
   * Extend the execution lease without a state event. The returned job DTO
   * carries the fresh lease plus any operator cancellation request.
   *
   * @param {string} jobId
   * @param {string} runnerId
   */
  async heartbeatJob(jobId, runnerId) {
    const payload = await this.request(
      'POST',
      `/api/internal/git-deploy/jobs/${encodeURIComponent(jobId)}/heartbeat`,
      { runnerId },
      'heartbeat'
    )
    return this.dataObject(payload, 'heartbeat').job
  }

  /**
   * @param {string} jobId
   * @param {string} runnerId
   * @param {'BUILDING' | 'UPLOADING' | 'DEPLOYING' | 'VERIFYING'} state
   * @param {{ step?: string, message?: string | null, logRef?: string | null, metadata?: Record<string, unknown> }} [patch]
   */
  async transitionJob(jobId, runnerId, state, patch = {}) {
    const payload = await this.request(
      'POST',
      `/api/internal/git-deploy/jobs/${encodeURIComponent(jobId)}/state`,
      { runnerId, state, ...patch },
      patch.step ?? state.toLowerCase()
    )
    return this.dataObject(payload, patch.step ?? state.toLowerCase()).job
  }

  /**
   * @param {string} jobId
   * @param {string} runnerId
   * @param {{ versionId: string, artifactDigest: string, planeRevision: number, step?: string, message?: string | null, logRef?: string | null, metadata?: Record<string, unknown> }} result
   */
  async completeJob(jobId, runnerId, result) {
    const payload = await this.request(
      'POST',
      `/api/internal/git-deploy/jobs/${encodeURIComponent(jobId)}/complete`,
      { runnerId, ...result },
      result.step ?? 'complete'
    )
    return this.dataObject(payload, result.step ?? 'complete').job
  }

  /**
   * @param {string} jobId
   * @param {string} runnerId
   * @param {{ errorCode: string, errorMessage?: string | null, step?: string, message?: string | null, logRef?: string | null, metadata?: Record<string, unknown> }} failure
   */
  async failJob(jobId, runnerId, failure) {
    const payload = await this.request(
      'POST',
      `/api/internal/git-deploy/jobs/${encodeURIComponent(jobId)}/fail`,
      { runnerId, ...failure },
      failure.step ?? 'fail'
    )
    return this.dataObject(payload, failure.step ?? 'fail').job
  }
}
