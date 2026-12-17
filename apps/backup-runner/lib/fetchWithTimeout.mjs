export class HttpRequestTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`HTTP request timed out after ${timeoutMs} ms`)
    this.name = 'HttpRequestTimeoutError'
    this.code = 'HTTP_REQUEST_TIMEOUT'
  }
}

const responseTimeouts = new WeakMap()

export function abortSignalError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  if (reason === undefined) return new Error('operation cancelled')
  return new Error(String(reason))
}

/**
 * One absolute request deadline. The same promise bounds the initial response
 * and every later body read: resolving at response headers must not give a
 * stalled or endless body a fresh, unbounded lifetime.
 */
export function createHttpTimeout(timeoutMs, signal) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error('HTTP timeout must be a positive integer')
  }
  // A referenced timer (unlike AbortSignal.timeout) keeps the event loop alive
  // until the deadline, so a request that never settles still rejects.
  const controller = new AbortController()
  let timer
  let settled = false
  let rejectPromise
  let externalAbortListener = null
  const removeExternalAbortListener = () => {
    if (signal && externalAbortListener) signal.removeEventListener('abort', externalAbortListener)
    externalAbortListener = null
  }
  const expire = (error) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    removeExternalAbortListener()
    rejectPromise(error)
    controller.abort(error)
  }
  const promise = new Promise((_, reject) => {
    rejectPromise = reject
    timer = setTimeout(() => expire(new HttpRequestTimeoutError(timeoutMs)), timeoutMs)
  })
  // Promise.race callers abandon this promise when the response arrives first;
  // the catch marks the later deadline rejection as observed in that case.
  promise.catch(() => {})
  if (signal?.aborted) {
    expire(abortSignalError(signal))
  } else if (signal) {
    externalAbortListener = () => expire(abortSignalError(signal))
    signal.addEventListener('abort', externalAbortListener, { once: true })
  }
  return {
    controller,
    promise,
    timeoutMs,
    clear() {
      settled = true
      clearTimeout(timer)
      removeExternalAbortListener()
    },
    /** Fail early with a transport-specific timeout while preserving one terminal error. */
    fail(error) {
      expire(error instanceof Error ? error : new Error(String(error)))
    },
  }
}

/** Associate a live response with the unconsumed remainder of its deadline. */
export function bindResponseTimeout(response, timeout) {
  if (!response?.body) {
    timeout.clear()
    return response
  }
  responseTimeouts.set(response, timeout)
  return response
}

export function responseTimeout(response) {
  return responseTimeouts.get(response) ?? null
}

export function clearResponseTimeout(response) {
  const timeout = responseTimeouts.get(response)
  if (!timeout) return
  timeout.clear()
  responseTimeouts.delete(response)
}

export async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required')
  const timeout = createHttpTimeout(timeoutMs, init?.signal)
  const request = Promise.resolve().then(() =>
    fetchImpl(url, { ...init, signal: timeout.controller.signal })
  )
  try {
    const response = await Promise.race([request, timeout.promise])
    return bindResponseTimeout(response, timeout)
  } catch (error) {
    timeout.clear()
    throw error
  }
}
