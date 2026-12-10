import { conciseText, PlaneApiError } from 'openflare-runner-core'
import { HttpResponseTooLargeError, readBoundedResponseJson } from './httpResponse.mjs'

/**
 * Decode the plane error envelope without copying the response body into the
 * error. Error messages never include the bearer credential.
 *
 * @param {number} status HTTP status
 * @param {unknown} payload decoded JSON payload (or null)
 * @param {string} step runner step for error context
 * @returns {PlaneApiError}
 */
function planeErrorForResponse(status, payload, step) {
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
      : `HTTP ${status}`
  return new PlaneApiError(status, `plane request rejected: ${planeMessage}`, {
    planeCode,
    step,
  })
}

/**
 * Narrow client for `/api/internal/image-builds`. The bearer token is only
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
   * Core request pipeline. The runner timeout always applies; a caller signal
   * is composed so cancellation and lease loss abort in-flight plane I/O
   * promptly instead of waiting for the timeout.
   *
   * @param {string} method
   * @param {string} path absolute plane path beginning with `/`
   * @param {{ json?: Record<string, unknown>, headers?: Record<string, string>, signal?: AbortSignal, timeoutMs?: number }} input
   * @param {string} step runner step for error context
   * @returns {Promise<Record<string, unknown>>}
   */
  async requestRaw(method, path, input, step) {
    const controller = new AbortController()
    let timedOut = false
    let externallyAborted = false
    const external = input.signal
    const onExternalAbort = () => {
      externallyAborted = true
      controller.abort()
    }
    if (external?.aborted) {
      externallyAborted = true
      controller.abort()
    } else {
      external?.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timeoutMs =
      input.timeoutMs !== undefined && input.timeoutMs > this.timeoutMs
        ? input.timeoutMs
        : this.timeoutMs
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timeout)
      external?.removeEventListener('abort', onExternalAbort)
    }

    /** @type {Record<string, string>} */
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${this.token}`,
      'user-agent': 'openflare-build-runner',
      ...(input.headers ?? {}),
    }
    /** @type {string | undefined} */
    let body
    if (input.json !== undefined) {
      body = JSON.stringify(input.json)
      headers['content-type'] = 'application/json'
    }

    let response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body,
        signal: controller.signal,
      })
    } catch (cause) {
      cleanup()
      throw new PlaneApiError(
        0,
        externallyAborted
          ? 'plane request aborted by runner'
          : timedOut
            ? 'plane request timed out'
            : 'plane request failed',
        { cause, step }
      )
    }

    let payload = null
    try {
      payload = await readBoundedResponseJson(response, 4 * 1024 * 1024, 'plane response')
    } catch (cause) {
      if (externallyAborted) {
        cleanup()
        throw new PlaneApiError(0, 'plane request aborted by runner', { cause, step })
      }
      if (timedOut) {
        cleanup()
        throw new PlaneApiError(0, 'plane request timed out', { cause, step })
      }
      if (cause instanceof HttpResponseTooLargeError) {
        cleanup()
        throw new PlaneApiError(response.status, cause.message, { cause, step })
      }
      payload = null
    } finally {
      cleanup()
    }
    if (!response.ok) {
      throw planeErrorForResponse(response.status, payload, step)
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new PlaneApiError(response.status, 'plane returned an invalid JSON response', { step })
    }
    return /** @type {Record<string, unknown>} */ (payload)
  }

  /**
   * @param {string} method
   * @param {string} path absolute plane path beginning with `/`
   * @param {Record<string, unknown>} body
   * @param {string} step runner step for error context
   * @returns {Promise<Record<string, unknown>>}
   */
  async request(method, path, body, step) {
    return this.requestRaw(method, path, { json: body }, step)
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

  /**
   * Claim at most one queued build.
   *
   * @param {string} runnerId
   * @returns {Promise<Record<string, unknown> | null>} claim job or null
   */
  async claimBuild(runnerId) {
    const payload = await this.request(
      'POST',
      '/api/internal/image-builds/jobs/claim',
      { runnerId },
      'claim'
    )
    const data = this.dataObject(payload, 'claim')
    return data.job ? /** @type {Record<string, unknown>} */ (data.job) : null
  }

  /**
   * @param {string} buildId
   * @param {string} runnerId
   * @param {number} attempt
   * @returns {Promise<Record<string, unknown>>}
   */
  async heartbeatBuild(buildId, runnerId, attempt) {
    const payload = await this.request(
      'POST',
      `/api/internal/image-builds/jobs/${encodeURIComponent(buildId)}/heartbeat`,
      { runnerId, attempt },
      'heartbeat'
    )
    return /** @type {Record<string, unknown>} */ (this.dataObject(payload, 'heartbeat').job)
  }

  /**
   * @param {string} buildId
   * @param {string} runnerId
   * @param {number} attempt
   * @param {'PREPARING' | 'BUILDING' | 'PUSHING'} state
   * @param {{ step?: string, message?: string | null, metadata?: Record<string, unknown> }} [patch]
   * @returns {Promise<Record<string, unknown>>}
   */
  async transitionBuild(buildId, runnerId, attempt, state, patch = {}) {
    const payload = await this.request(
      'POST',
      `/api/internal/image-builds/jobs/${encodeURIComponent(buildId)}/state`,
      { runnerId, attempt, state, ...patch },
      patch.step ?? state.toLowerCase()
    )
    return /** @type {Record<string, unknown>} */ (
      this.dataObject(payload, patch.step ?? state.toLowerCase()).job
    )
  }

  /**
   * Store one redacted stage capture. A transient 5xx or network failure is
   * retried once with the same attempt and bytes; the plane treats an exact
   * replay as idempotent.
   *
   * @param {string} buildId
   * @param {'prepare' | 'build' | 'push'} stage
   * @param {Record<string, unknown>} data
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  async putStageLog(buildId, stage, data, signal) {
    const save = () =>
      this.requestRaw(
        'PUT',
        `/api/internal/image-builds/jobs/${encodeURIComponent(buildId)}/logs/${encodeURIComponent(stage)}`,
        { json: data, signal },
        'logs'
      )
    try {
      await save()
    } catch (error) {
      if (
        signal.aborted ||
        !(error instanceof PlaneApiError) ||
        (error.status !== 0 && error.status < 500)
      ) {
        throw error
      }
      await save()
    }
  }

  /**
   * @param {string} buildId
   * @param {string} runnerId
   * @param {{ attempt: number, errorCode: string, errorMessage?: string | null, step?: string, message?: string | null, metadata?: Record<string, unknown> }} failure
   * @returns {Promise<Record<string, unknown>>}
   */
  async failBuild(buildId, runnerId, failure) {
    const payload = await this.request(
      'POST',
      `/api/internal/image-builds/jobs/${encodeURIComponent(buildId)}/fail`,
      { runnerId, ...failure },
      failure.step ?? 'fail'
    )
    return /** @type {Record<string, unknown>} */ (
      this.dataObject(payload, failure.step ?? 'fail').job
    )
  }
}
