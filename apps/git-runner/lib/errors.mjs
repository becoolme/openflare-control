import { replaceControlCharacters } from './text.mjs'

/**
 * Typed runner failures. `code` is the concise machine code reported back to
 * the plane; causal process output and exception objects stay in the runner.
 */
export class RunnerError extends Error {
  /**
   * @param {string} code upper-snake machine code accepted by the plane API
   * @param {string} message concise operator-safe message
   * @param {{ cause?: unknown, step?: string, metadata?: Record<string, unknown> }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RunnerError'
    this.code = code
    this.step = options.step
    this.metadata = options.metadata ?? {}
  }
}

/** A deliberate seam for functionality whose contract exists but whose implementation does not. */
export class UnimplementedBoundaryError extends RunnerError {
  /**
   * @param {string} boundary stable boundary identifier
   * @param {string} message concise explanation
   * @param {{ step?: string, metadata?: Record<string, unknown> }} [options]
   */
  constructor(boundary, message, options = {}) {
    super('ARTIFACT_DEPLOY_UNIMPLEMENTED', message, {
      step: options.step,
      metadata: { ...options.metadata, boundary },
    })
    this.name = 'UnimplementedBoundaryError'
    this.boundary = boundary
  }
}

/** Control-plane HTTP failure. The response body is never copied wholesale. */
export class PlaneApiError extends RunnerError {
  /**
   * @param {number} status HTTP status, or 0 for network/timeout failures
   * @param {string} message concise message
   * @param {{ planeCode?: string, cause?: unknown, step?: string }} [options]
   */
  constructor(status, message, options = {}) {
    super('PLANE_API_ERROR', message, {
      cause: options.cause,
      step: options.step,
      metadata: { status, ...(options.planeCode ? { planeCode: options.planeCode } : {}) },
    })
    this.name = 'PlaneApiError'
    this.status = status
    this.planeCode = options.planeCode
  }
}

/** GitHub API failure. Token-bearing response bodies are intentionally not exposed. */
export class GitHubApiError extends RunnerError {
  /**
   * @param {string} code upper-snake machine code
   * @param {number} status HTTP status, or 0 for network/timeout failures
   * @param {string} message concise message
   * @param {{ cause?: unknown, step?: string }} [options]
   */
  constructor(code, status, message, options = {}) {
    super(code, message, { cause: options.cause, step: options.step, metadata: { status } })
    this.name = 'GitHubApiError'
    this.status = status
  }
}

/**
 * Collapse control whitespace and cap a string for concise plane errors/logs.
 *
 * @param {unknown} value input text
 * @param {number} [max] maximum output length
 * @returns {string}
 */
export function conciseText(value, max = 1000) {
  const text = replaceControlCharacters(String(value ?? ''), ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Convert any exception into the exact shape reported to the plane. Unknown
 * exceptions are deliberately opaque: their messages may contain host paths,
 * command output, or copied credential material.
 *
 * @param {unknown} error thrown failure
 * @param {{ redact(input: unknown): string }} redactor secret redactor
 * @returns {{ errorCode: string, errorMessage: string, step?: string, metadata: Record<string, unknown> }}
 */
export function failurePayloadForError(error, redactor) {
  const typed = error instanceof RunnerError
  const candidateCode = typed ? error.code : 'RUNNER_INTERNAL_ERROR'
  const errorCode = /^[A-Z][A-Z0-9_]{0,63}$/.test(candidateCode)
    ? candidateCode
    : 'RUNNER_INTERNAL_ERROR'
  const rawMessage = typed ? error.message : 'unexpected runner error'
  const errorMessage = conciseText(redactor.redact(rawMessage), 1000)
  /** @type {Record<string, unknown>} */
  let metadata = {}
  if (typed && error.metadata && typeof error.metadata === 'object') {
    try {
      const encoded = JSON.stringify(error.metadata)
      metadata =
        encoded && Buffer.byteLength(encoded, 'utf8') <= 8 * 1024
          ? JSON.parse(redactor.redact(encoded))
          : { omitted: 'too-large' }
    } catch {
      metadata = { metadataRedactionFailed: true }
    }
  }
  const step = typed && typeof error.step === 'string' ? conciseText(error.step, 64) : undefined
  return {
    errorCode,
    errorMessage: errorMessage || errorCode,
    ...(step ? { step } : {}),
    metadata,
  }
}
