import { conciseText, PlaneApiError } from 'openflare-runner-core'
import { HttpResponseTooLargeError, readBoundedResponseJson } from './httpResponse.mjs'

const COMPLETE_ATTEMPTS = 3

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
   * @param {{ baseUrl: string, token: string, timeoutMs?: number, fetchImpl?: typeof fetch, completeRetryDelayMs?: number }} options
   */
  constructor(options) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.fetchImpl = options.fetchImpl ?? fetch
    this.completeRetryDelayMs = options.completeRetryDelayMs ?? 1_000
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

    let payload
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
   * Stream the compressed build context for a claimed attempt. The runner
   * identity and attempt travel in headers so the response body stays a plain
   * gzip stream. The plane advertises the pinned digest and length; the
   * extractor re-verifies both against the claim while it writes files.
   *
   * @param {string} buildId
   * @param {string} runnerId
   * @param {number} attempt
   * @param {AbortSignal} signal
   * @returns {Promise<{ stream: AsyncIterable<Uint8Array>, sha256: string | null, bytes: number | null, close: () => void }>}
   */
  async downloadContext(buildId, runnerId, attempt, signal) {
    const controller = new AbortController()
    let timedOut = false
    let externallyAborted = false
    const onExternalAbort = () => {
      externallyAborted = true
      controller.abort()
    }
    if (signal.aborted) {
      externallyAborted = true
      controller.abort()
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    // The deadline is idle-based, not header-only: it is armed while waiting
    // for the response headers, for the error body, and again for every
    // chunk. A plane or proxy that sends headers promptly and then stalls or
    // trickles the body is aborted instead of holding the runner's only
    // build loop indefinitely while heartbeats on another connection keep
    // renewing the lease.
    /** @type {ReturnType<typeof setTimeout> | null} */
    let idleTimer = null
    const armIdle = () => {
      clearIdle()
      idleTimer = setTimeout(() => {
        idleTimer = null
        timedOut = true
        controller.abort()
      }, this.timeoutMs)
    }
    const clearIdle = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    }
    const stopListening = () => {
      clearIdle()
      signal.removeEventListener('abort', onExternalAbort)
    }

    let response
    try {
      armIdle()
      response = await this.fetchImpl(
        `${this.baseUrl}/api/internal/image-builds/jobs/${encodeURIComponent(buildId)}/context`,
        {
          method: 'GET',
          headers: {
            accept: 'application/gzip',
            authorization: `Bearer ${this.token}`,
            'user-agent': 'openflare-build-runner',
            'x-openflare-runner-id': runnerId,
            'x-openflare-build-attempt': String(attempt),
          },
          signal: controller.signal,
        }
      )
    } catch (cause) {
      stopListening()
      throw new PlaneApiError(
        0,
        externallyAborted
          ? 'plane context download aborted by runner'
          : timedOut
            ? 'plane context download timed out'
            : 'plane context download failed',
        { cause, step: 'prepare' }
      )
    }

    if (!response.ok) {
      let payload
      try {
        armIdle()
        payload = await readBoundedResponseJson(response, 4 * 1024 * 1024, 'plane response')
      } catch {
        payload = null
      } finally {
        clearIdle()
      }
      stopListening()
      if (timedOut) {
        throw new PlaneApiError(0, 'plane context download timed out', { step: 'prepare' })
      }
      throw planeErrorForResponse(response.status, payload, 'prepare')
    }
    if (response.body === null) {
      stopListening()
      throw new PlaneApiError(0, 'plane returned an empty build context', { step: 'prepare' })
    }
    // The stream generator arms the idle deadline around each read, so from
    // here it measures the network wait and not the consumer's own work.
    clearIdle()

    const advertisedSha = response.headers.get('x-openflare-context-sha256')
    const advertisedLength = response.headers.get('content-length')
    const bytes =
      advertisedLength !== null && /^[0-9]+$/.test(advertisedLength)
        ? Number(advertisedLength)
        : null
    const body = /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (response.body))
    const iterator = body[Symbol.asyncIterator]()
    // Keep one read outstanding across the handoff to the extractor. The
    // extractor prepares its destination before consuming the stream; a small
    // response can reach EOF in that gap, and the web-stream iterator has been
    // observed to report that EOF without delivering the queued chunk. Holding
    // at most this one chunk preserves the streaming backpressure boundary.
    // The consumer still observes a rejection when it awaits the same promise;
    // this branch only prevents an unhandled rejection if the download is
    // closed before consumption begins.
    const firstRead = iterator.next()
    firstRead.catch(() => {})
    const stream = (async function* () {
      try {
        let read = firstRead
        for (;;) {
          armIdle()
          const { done, value } = await read
          // Stop the clock while the consumer writes this chunk: the idle
          // deadline bounds the network, not the extractor.
          clearIdle()
          if (done) return
          yield value
          read = iterator.next()
        }
      } catch (cause) {
        if (timedOut) {
          throw new PlaneApiError(0, 'plane context download timed out', {
            cause,
            step: 'prepare',
          })
        }
        throw cause
      } finally {
        stopListening()
        // The consumer may end early (byte-cap breach, integrity mismatch,
        // cancellation); close the body so the connection is released.
        try {
          await iterator.return?.()
        } catch {
          // The body is already errored or closed.
        }
      }
    })()
    return {
      stream,
      sha256: advertisedSha !== null && /^[0-9a-f]{64}$/.test(advertisedSha) ? advertisedSha : null,
      bytes: bytes !== null && Number.isSafeInteger(bytes) ? bytes : null,
      close: () => {
        stopListening()
        controller.abort()
      },
    }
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
   * @param {{ step?: string, message?: string | null, metadata?: Record<string, unknown>, resolvedStrategy?: 'dockerfile' | 'generated', framework?: string | null, templateId?: string | null, detection?: import('openflare-app-build').AppBuildDetection | null, effectiveDockerfile?: string | null, baseImages?: readonly import('openflare-app-build').AppBaseImagePin[] }} [patch]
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
   * Report a successful digest and traceability image reference. Plane-side
   * verification and activation are owned by the completion endpoint; this
   * client only performs the fenced runner report. The exact Dockerfile bytes
   * were already reported in the PREPARING resolution, matching the state
   * schema. The plane treats an exact replay as idempotent, so a network
   * failure or 5xx is retried with the same payload: the image is already
   * pushed, and a lost response must not turn into a failure report for a
   * build the plane may have activated. A 4xx is final.
   *
   * @param {string} buildId
   * @param {string} runnerId
   * @param {{ attempt: number, digest: string, image: string }} completion
   * @returns {Promise<Record<string, unknown>>}
   */
  async completeBuild(buildId, runnerId, completion) {
    // The plane wire field is `imageRef` (its completion schema is strict);
    // the executor result names the same value `image` internally.
    const send = () =>
      this.request(
        'POST',
        `/api/internal/image-builds/jobs/${encodeURIComponent(buildId)}/complete`,
        {
          runnerId,
          attempt: completion.attempt,
          digest: completion.digest,
          imageRef: completion.image,
        },
        'complete'
      )
    let payload
    for (let attempt = 1; ; attempt += 1) {
      try {
        payload = await send()
        break
      } catch (error) {
        const transient =
          error instanceof PlaneApiError && (error.status === 0 || error.status >= 500)
        if (!transient || attempt >= COMPLETE_ATTEMPTS) throw error
        await new Promise((resolve) => setTimeout(resolve, this.completeRetryDelayMs * attempt))
      }
    }
    const data = this.dataObject(payload, 'complete')
    const job = data.job
    return /** @type {Record<string, unknown>} */ (
      job !== null && typeof job === 'object' && !Array.isArray(job) ? job : data
    )
  }

  /**
   * Release the lease without a terminal outcome, so the plane requeues
   * the build for another attempt (or fails it when the attempt budget is
   * exhausted). Used when this runner shuts down mid-build.
   *
   * @param {string} buildId
   * @param {string} runnerId
   * @param {number} attempt
   * @returns {Promise<Record<string, unknown>>}
   */
  async releaseBuild(buildId, runnerId, attempt) {
    const payload = await this.request(
      'POST',
      `/api/internal/image-builds/jobs/${encodeURIComponent(buildId)}/release`,
      { runnerId, attempt },
      'release'
    )
    return /** @type {Record<string, unknown>} */ (this.dataObject(payload, 'release').job)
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
