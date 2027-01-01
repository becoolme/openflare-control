import { conciseText, PlaneApiError } from 'openflare-runner-core'
import { HttpResponseTooLargeError, readBoundedResponseJson } from './httpResponse.mjs'

/** Base delay before the single stage-log replay; jitter adds up to this much more. */
const STAGE_LOG_RETRY_BASE_DELAY_MS = 250
/** Base delay before a completion retry; each retry waits one base delay more. */
const COMPLETE_RETRY_BASE_DELAY_MS = 500
/** Total completion attempts, counting the first try. */
const COMPLETE_ATTEMPTS = 3

/**
 * Resolve after `ms`, or reject as soon as `signal` aborts so a cancelled job
 * never waits out a retry backoff.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('delay aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('delay aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Decode the plane error envelope out of a non-ok JSON response without ever
 * copying the response body wholesale into the error.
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
 * Narrow client for the trusted-runner queue API. The bearer token is only
 * placed in the Authorization header and is never included in errors.
 */
export class PlaneClient {
  /**
   * @param {{ baseUrl: string, token: string, timeoutMs?: number, fetchImpl?: typeof fetch, stageLogRetryDelayMs?: number, completeRetryDelayMs?: number, randomImpl?: () => number }} options
   */
  constructor(options) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.token = options.token
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.fetchImpl = options.fetchImpl ?? fetch
    const retryDelayMs = options.stageLogRetryDelayMs
    this.stageLogRetryDelayMs =
      retryDelayMs !== undefined && Number.isFinite(retryDelayMs) && retryDelayMs >= 0
        ? retryDelayMs
        : STAGE_LOG_RETRY_BASE_DELAY_MS
    const completeRetryDelayMs = options.completeRetryDelayMs
    this.completeRetryDelayMs =
      completeRetryDelayMs !== undefined &&
      Number.isFinite(completeRetryDelayMs) &&
      completeRetryDelayMs >= 0
        ? completeRetryDelayMs
        : COMPLETE_RETRY_BASE_DELAY_MS
    this.randomImpl = options.randomImpl ?? Math.random
  }

  /**
   * Core request pipeline. The runner timeout always applies; an optional
   * caller signal is composed so cancellation/lease-loss aborts in-flight
   * plane I/O promptly instead of waiting for the timeout. An externally
   * aborted request reports `plane request aborted by runner` rather than the
   * misleading timeout/network wording.
   *
   * @param {string} method
   * @param {string} path absolute plane path beginning with `/`
   * @param {{ json?: Record<string, unknown>, bytes?: Uint8Array, stream?: ReadableStream<Uint8Array>, headers?: Record<string, string>, signal?: AbortSignal, timeoutMs?: number }} input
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
      'user-agent': 'openflare-git-runner',
      ...(input.headers ?? {}),
    }
    /** @type {string | Uint8Array | ReadableStream<Uint8Array> | undefined} */
    let body
    if (input.bytes !== undefined) {
      body = input.bytes
      headers['content-type'] = 'application/octet-stream'
    } else if (input.stream !== undefined) {
      body = input.stream
    } else if (input.json !== undefined) {
      body = JSON.stringify(input.json)
      headers['content-type'] = 'application/json'
    }

    let response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        // Uint8Array is a valid undici BodyInit; the DOM lib type narrows
        // ArrayBufferView to ArrayBuffer-backed views only, so cast here.
        body: /** @type {BodyInit | undefined} */ (/** @type {unknown} */ (body)),
        signal: controller.signal,
        // Undici requires duplex for streaming request bodies.
        ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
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
   * @param {string} runnerId
   * @param {readonly string[]} [providers] git providers this runner can clone
   *   from; the plane only hands out forge jobs (and their tokens) to runners
   *   that advertise the forge. Omitted means GitHub only.
   */
  async claimJob(runnerId, providers) {
    /** @type {Record<string, string>} */
    const headers = { 'x-openflare-build-environment': '1' }
    if (providers && providers.length > 0) {
      headers['x-openflare-git-providers'] = providers.join(',')
    }
    const payload = await this.requestRaw(
      'POST',
      '/api/internal/git-deploy/jobs/claim',
      { json: { runnerId }, headers },
      'claim'
    )
    const data = this.dataObject(payload, 'claim')
    this.stageLogsSupported = data.stageLogs === true
    return data.job ?? null
  }

  /**
   * Mint a short-lived installation token scoped to one claimed job or
   * commit-status delivery. Used when the runner has no mounted App key; the
   * console-managed key stays in plane. The plane refuses the request unless
   * that job or delivery is still claimed by this runner for the same
   * installation and repository. Pass exactly one of `jobId` or `statusId`.
   *
   * @param {{ jobId?: string, statusId?: string, runnerId: string, installationId: string, repositoryName: string }} input
   * @returns {Promise<{ token: string, expiresAt: string | null }>}
   */
  async createInstallationToken(input) {
    const payload = await this.request(
      'POST',
      '/api/internal/git-deploy/installations/' +
        encodeURIComponent(input.installationId) +
        '/token',
      {
        ...(input.statusId ? { statusId: input.statusId } : { jobId: input.jobId }),
        runnerId: input.runnerId,
        repositoryName: input.repositoryName,
      },
      'github-token'
    )
    const data = this.dataObject(payload, 'github-token')
    if (
      typeof data.token !== 'string' ||
      data.token.length < 10 ||
      data.token.length > 512 ||
      !/^[!-~]+$/.test(data.token)
    ) {
      throw new PlaneApiError(0, 'plane returned an invalid installation token', {
        step: 'github-token',
      })
    }
    return {
      token: data.token,
      expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : null,
    }
  }

  /** @param {string} jobId @param {string} stage @param {Record<string,unknown>} data @param {AbortSignal} signal */
  async putStageLog(jobId, stage, data, signal) {
    if (this.stageLogsSupported === false) return
    const save = () =>
      this.requestRaw(
        'PUT',
        '/api/internal/git-deploy/jobs/' +
          encodeURIComponent(jobId) +
          '/logs/' +
          encodeURIComponent(stage),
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
      )
        throw error
      // Replaying the same attempt and bytes also covers a lost success
      // response, but an instant replay doubles the diagnostic write load on
      // an already-overloaded plane fleet-wide. Wait a small bounded,
      // jittered backoff first (base delay plus up to one base delay of
      // jitter, decorrelating runners); an abort during the wait cancels
      // the replay and surfaces the original failure instead.
      const randomSample = Number(this.randomImpl())
      const jitterFraction = Number.isFinite(randomSample)
        ? Math.min(1, Math.max(0, randomSample))
        : 0
      const delayMs = this.stageLogRetryDelayMs + this.stageLogRetryDelayMs * jitterFraction
      try {
        await abortableDelay(delayMs, signal)
      } catch {
        throw error
      }
      if (signal.aborted) throw error
      await save()
    }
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
   * Claim the oldest due commit-status delivery. GitHub deliveries carry the
   * installation id; GitLab/Gitea deliveries carry a decrypted connection.
   *
   * @param {string} runnerId
   * @param {readonly string[]} [providers]
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async claimCommitStatus(runnerId, providers) {
    /** @type {Record<string, string>} */
    const headers = {}
    if (providers && providers.length > 0) {
      headers['x-openflare-git-providers'] = providers.join(',')
    }
    const payload = await this.requestRaw(
      'POST',
      '/api/internal/git-deploy/commit-statuses/claim',
      { json: { runnerId }, headers },
      'commit-status'
    )
    const data = this.dataObject(payload, 'commit-status')
    return data.delivery ? /** @type {Record<string, unknown>} */ (data.delivery) : null
  }

  /**
   * @param {string} statusId
   * @param {string} claimId
   * @param {string} runnerId
   * @param {{ delivered: boolean, error?: string | null, statusCode?: number | null, permanent?: boolean }} result
   */
  async finishCommitStatus(statusId, claimId, runnerId, result) {
    const payload = await this.request(
      'POST',
      `/api/internal/git-deploy/commit-statuses/${encodeURIComponent(statusId)}/result`,
      { claimId, runnerId, ...result },
      'commit-status'
    )
    return this.dataObject(payload, 'commit-status')
  }

  /**
   * @param {string} jobId
   * @param {string} runnerId
   * @param {'BUILDING' | 'PACKING' | 'UPLOADING' | 'DEPLOYING' | 'VERIFYING'} state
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
    // Completion acknowledges an activation the plane already committed, so
    // it is safe to retry: a lost success response replays the stored
    // coordinates plane-side instead of erroring. Retry only transient
    // failures (network/timeout status 0, or a plane 5xx) with a bounded
    // backoff — a 4xx is a deterministic fence (mismatch, wrong runner)
    // that retrying cannot change, so it surfaces immediately and the
    // caller's failure report owns it. A partition that outlasts these
    // retries is still reconciled plane-side: the lease sweeper maps a
    // VERIFYING job with stored coordinates to SUCCEEDED.
    let lastError
    for (let attempt = 1; attempt <= COMPLETE_ATTEMPTS; attempt += 1) {
      try {
        const payload = await this.request(
          'POST',
          `/api/internal/git-deploy/jobs/${encodeURIComponent(jobId)}/complete`,
          { runnerId, ...result },
          result.step ?? 'complete'
        )
        return this.dataObject(payload, result.step ?? 'complete').job
      } catch (error) {
        lastError = error
        const transient =
          error instanceof PlaneApiError && (error.status === 0 || error.status >= 500)
        if (!transient || attempt === COMPLETE_ATTEMPTS) throw error
        await abortableDelay(this.completeRetryDelayMs * attempt)
      }
    }
    throw lastError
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

  /**
   * Upload one gzip-compressed app build context for a claimed source job.
   *
   * @param {Record<string, unknown>} job validated app source job
   * @param {string} runnerId claiming runner id
   * @param {ReadableStream<Uint8Array>} stream compressed context bytes
   * @param {number} bytes compressed byte count
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>}
   */
  async uploadBuildContext(job, runnerId, stream, bytes, signal) {
    const timeoutMs = Math.min(
      10 * 60_000,
      this.timeoutMs + Math.ceil(bytes / (1024 * 1024)) * 1000
    )
    const payload = await this.requestRaw(
      'PUT',
      `/api/internal/git-deploy/build-contexts/${encodeURIComponent(String(job.teamId))}/${encodeURIComponent(String(job.cellId))}/${encodeURIComponent(String(job.containerName))}`,
      {
        stream,
        timeoutMs,
        headers: {
          'content-type': 'application/gzip',
          'content-length': String(bytes),
          'x-git-runner-id': runnerId,
          'x-git-deployment-id': String(job.deploymentId),
        },
        ...(signal ? { signal } : {}),
      },
      'upload'
    )
    return this.dataObject(payload, 'upload')
  }

  /**
   * Atomically hand an uploaded context to the image-build queue.
   *
   * @param {Record<string, unknown>} job validated app source job
   * @param {string} runnerId claiming runner id
   * @param {string} uploadId stored upload id returned by the plane
   * @returns {Promise<Record<string, unknown>>}
   */
  async handoffBuildContext(job, runnerId, uploadId) {
    const payload = await this.request(
      'POST',
      '/api/internal/git-deploy/build-contexts/handoff',
      {
        jobId: job.deploymentId,
        teamId: job.teamId,
        cellId: job.cellId,
        name: job.containerName,
        uploadId,
        commitSha: job.commitSha,
        dockerfile: job.dockerfilePath,
        ...(job.buildTarget !== null && job.buildTarget !== undefined
          ? { target: job.buildTarget }
          : {}),
        ...(job.buildArgs !== undefined ? { buildArgs: job.buildArgs } : {}),
        ...(job.strategy !== undefined ? { strategy: job.strategy } : {}),
        ...(job.overrides !== undefined ? { overrides: job.overrides } : {}),
        runnerId,
      },
      'handoff'
    )
    return this.dataObject(payload, 'handoff')
  }

  /**
   * Job-scoped artifact object upload. The runner identity travels in the
   * `x-git-runner-id` header exactly as the scoped plane API requires; the
   * body is the canonical object byte set, nothing else.
   *
   * @param {string} jobId
   * @param {string} runnerId
   * @param {'bundles' | 'assets/objects' | 'assets/manifests'} kind object family path segment
   * @param {string} digest lowercase hex sha256/runtime digest already bound to the bytes
   * @param {Uint8Array} bytes exact canonical object bytes
   * @param {AbortSignal} [signal] job abort signal composed with the runner timeout
   * @returns {Promise<Record<string, unknown>>} decoded data object
   */
  async uploadArtifactObject(jobId, runnerId, kind, digest, bytes, signal) {
    // The runner timeout exists to bound hung connections, not transfer time:
    // a large object on a slow link legitimately exceeds it. Scale the upload
    // budget at a floor rate of 1 MiB/s plus the base timeout as margin,
    // capped at ten minutes per object.
    const transferMs = Math.ceil(bytes.byteLength / (1024 * 1024)) * 1000
    const timeoutMs = Math.min(10 * 60_000, this.timeoutMs + transferMs)
    const payload = await this.requestRaw(
      'PUT',
      `/api/internal/git-deploy/jobs/${encodeURIComponent(jobId)}/artifacts/${kind}/${encodeURIComponent(digest)}`,
      {
        bytes,
        headers: { 'x-git-runner-id': runnerId },
        timeoutMs,
        ...(signal ? { signal } : {}),
      },
      'upload'
    )
    return this.dataObject(payload, 'upload')
  }

  /**
   * Resolve the artifact's exact logical deployment references against the
   * job's cell/team/worker scope. The runner identity is a body field by
   * plane contract; no secret values ever cross this API in either direction.
   *
   * @param {string} jobId
   * @param {string} runnerId
   * @param {{ bindings: Record<string, unknown>, queueConsumers: unknown[], tailConsumers: unknown[], streamingTailConsumers: unknown[], workflows?: unknown[], durableObjectBindings?: unknown[], durableObjectMigrations?: unknown[], hostnames?: Record<string, unknown>, flagshipApps?: unknown[] }} logical exact artifact logical fields
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>} decoded data object
   */
  async resolveJobResources(jobId, runnerId, logical, signal) {
    /** @type {Record<string, unknown>} */
    const body = {
      runnerId,
      bindings: logical.bindings,
      queueConsumers: logical.queueConsumers,
      tailConsumers: logical.tailConsumers,
      streamingTailConsumers: logical.streamingTailConsumers,
    }
    if (logical.workflows !== undefined) body.workflows = logical.workflows
    if (logical.durableObjectBindings !== undefined) {
      body.durableObjectBindings = logical.durableObjectBindings
    }
    if (logical.durableObjectMigrations !== undefined) {
      body.durableObjectMigrations = logical.durableObjectMigrations
    }
    if (logical.hostnames !== undefined) body.hostnames = logical.hostnames
    if (logical.flagshipApps !== undefined) body.flagshipApps = logical.flagshipApps
    const payload = await this.requestRaw(
      'POST',
      `/api/internal/git-deploy/jobs/${encodeURIComponent(jobId)}/resources/resolve`,
      {
        json: body,
        ...(signal ? { signal } : {}),
      },
      'resolve'
    )
    return this.dataObject(payload, 'resolve')
  }

  /**
   * Atomic artifact activation. This is the point-of-no-return plane call:
   * version creation/validation plus worker activation, signed publication,
   * and the DEPLOYING→VERIFYING job fence commit in one transaction.
   *
   * @param {string} jobId
   * @param {Record<string, unknown>} body exact strict deploy body (runnerId included)
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>} decoded data object
   */
  async deployJobArtifact(jobId, body, signal) {
    const payload = await this.requestRaw(
      'POST',
      `/api/internal/git-deploy/jobs/${encodeURIComponent(jobId)}/deploy`,
      {
        json: body,
        ...(signal ? { signal } : {}),
      },
      'deploy'
    )
    return this.dataObject(payload, 'deploy')
  }

  /**
   * Stream one git-packed build context into the plane's build-context
   * store. The bytes are inert until `handoffGitBuildContext` enqueues the
   * image build for them.
   *
   * @param {{ teamId: string, cellId: string, containerName: string, runnerId: string }} scope
   * @param {ReadableStream<Uint8Array>} body compressed context stream
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>} decoded data object ({ uploadId, sha256, bytes, expiresAt })
   */
  async putGitBuildContext(scope, body, signal) {
    const payload = await this.requestRaw(
      'PUT',
      `/api/internal/git-deploy/build-contexts/${encodeURIComponent(scope.teamId)}/${encodeURIComponent(scope.cellId)}/${encodeURIComponent(scope.containerName)}`,
      {
        stream: body,
        headers: {
          'content-type': 'application/gzip',
          'x-git-runner-id': scope.runnerId,
        },
        // A streaming transfer is bounded by the plane's byte cap while it
        // reads, not by the interactive request timeout.
        timeoutMs: 10 * 60_000,
        ...(signal ? { signal } : {}),
      },
      'upload'
    )
    return this.dataObject(payload, 'upload')
  }

  /**
   * Hand a stored git-packed context off for an image build. The plane
   * enqueues a `github` build whose `sourceRef` is the context SHA-256 and
   * whose `sourceCommit` is the exact commit the context was packed from.
   *
   * @param {{ teamId: string, cellId: string, name: string, uploadId: string, commitSha: string, dockerfile?: string, target?: string, buildArgs?: Record<string, string>, runnerId?: string }} handoff
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>} decoded data object (build view plus `replayed`)
   */
  async handoffGitBuildContext(handoff, signal) {
    const payload = await this.requestRaw(
      'POST',
      '/api/internal/git-deploy/build-contexts/handoff',
      {
        json: handoff,
        ...(signal ? { signal } : {}),
      },
      'deploy'
    )
    return this.dataObject(payload, 'deploy')
  }
}
