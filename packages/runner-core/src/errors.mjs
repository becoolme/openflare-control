import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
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

const RUNNER_CORE_MODULE_ROOT = fileURLToPath(new URL('./', import.meta.url))
const INTERNAL_ERROR_FRAME_LIMIT = 5
const SAFE_CONSTRUCTOR_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/
const SAFE_ERRNO = /^-?\d{1,10}$/
const SAFE_SYSCALL = /^[a-z][a-z0-9_]{0,63}$/
const SAFE_MODULE_PATH = /^[A-Za-z0-9_.-]{1,100}(?:\/[A-Za-z0-9_.-]{1,100})*$/
const SAFE_MODULE_PATH_MAX_CHARS = 160

/**
 * @param {unknown} error
 * @param {string} key
 * @returns {unknown}
 */
function errorProperty(error, key) {
  if ((typeof error !== 'object' && typeof error !== 'function') || error === null) {
    return undefined
  }
  try {
    return /** @type {Record<string, unknown>} */ (error)[key]
  } catch {
    return undefined
  }
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorTypeName(error) {
  if (error === null) return 'null'
  const kind = typeof error
  if (kind !== 'object' && kind !== 'function') return kind
  try {
    const prototype = Object.getPrototypeOf(error)
    const name = prototype?.constructor?.name
    if (typeof name === 'string' && SAFE_CONSTRUCTOR_NAME.test(name)) return name
  } catch {
    return 'unknown'
  }
  return 'unknown'
}

/**
 * @param {string} line
 * @returns {{ filePath: string, lineNumber: number } | null}
 */
function stackFrameLocation(line) {
  const parenthesized = line.match(/\((.+):(\d+):\d+\)\s*$/)
  /** @type {string | undefined} */
  let filePath
  /** @type {string | undefined} */
  let lineNumberText
  if (parenthesized) {
    filePath = parenthesized[1]
    lineNumberText = parenthesized[2]
  } else {
    const bare = line.match(/^\s*at\s+(?:async\s+)?(.+):(\d+):\d+\s*$/)
    if (!bare) return null
    filePath = bare[1].trim()
    lineNumberText = bare[2]
  }
  if (filePath.startsWith('file://')) {
    try {
      filePath = fileURLToPath(filePath)
    } catch {
      return null
    }
  }
  if (!isAbsolute(filePath)) return null
  const lineNumber = Number(lineNumberText)
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return null
  return { filePath, lineNumber }
}

/**
 * @param {unknown} root
 * @returns {string | null}
 */
function normalizeModuleRoot(root) {
  try {
    if (root instanceof URL) return resolve(fileURLToPath(root))
    if (typeof root === 'string' && root.length > 0) return resolve(root)
  } catch {
    return null
  }
  return null
}

/**
 * @param {{ filePath: string, lineNumber: number }} frame
 * @param {readonly string[]} roots
 * @returns {string | null}
 */
function internalFrameLocation(frame, roots) {
  for (const root of roots) {
    const inside = relative(root, frame.filePath)
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      continue
    }
    const modulePath = inside.split(sep).join('/')
    if (modulePath.length > SAFE_MODULE_PATH_MAX_CHARS || !SAFE_MODULE_PATH.test(modulePath)) {
      continue
    }
    return `${modulePath}:${frame.lineNumber}`
  }
  return null
}

/**
 * Build a redaction-safe diagnostic for an untyped exception. The error
 * message is never included; system fields and constructor names are emitted
 * only when they match their platform-safe shapes, and stack output is
 * limited to line locations in runner-owned modules.
 *
 * @param {unknown} error thrown failure
 * @param {{ moduleRoots?: readonly (string | URL)[] }} [options] additional runner module roots
 * @returns {string}
 */
export function untypedErrorDiagnostic(error, options = {}) {
  const parts = [`type=${errorTypeName(error)}`]
  const code = errorProperty(error, 'code')
  if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) parts.push(`code=${code}`)
  const errno = errorProperty(error, 'errno')
  const errnoText =
    typeof errno === 'number' && Number.isSafeInteger(errno)
      ? String(errno)
      : typeof errno === 'string'
        ? errno
        : null
  if (errnoText !== null && SAFE_ERRNO.test(errnoText)) parts.push(`errno=${errnoText}`)
  const syscall = errorProperty(error, 'syscall')
  if (typeof syscall === 'string' && SAFE_SYSCALL.test(syscall)) parts.push(`syscall=${syscall}`)

  /** @type {string[]} */
  const roots = []
  const seenRoots = new Set()
  for (const candidate of [RUNNER_CORE_MODULE_ROOT, ...(options.moduleRoots ?? [])]) {
    const root = normalizeModuleRoot(candidate)
    if (root === null || seenRoots.has(root)) continue
    seenRoots.add(root)
    roots.push(root)
  }
  const stack = errorProperty(error, 'stack')
  if (typeof stack === 'string') {
    /** @type {string[]} */
    const frames = []
    const seenFrames = new Set()
    for (const line of stack.split('\n')) {
      const location = stackFrameLocation(line)
      if (location === null) continue
      const internal = internalFrameLocation(location, roots)
      if (internal === null || seenFrames.has(internal)) continue
      seenFrames.add(internal)
      frames.push(internal)
      if (frames.length >= INTERNAL_ERROR_FRAME_LIMIT) break
    }
    if (frames.length > 0) parts.push(`at=${frames.join(',')}`)
  }
  return parts.join(' ')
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
