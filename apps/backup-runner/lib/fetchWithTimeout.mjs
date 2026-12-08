export class HttpRequestTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`HTTP request timed out after ${timeoutMs} ms`)
    this.name = 'HttpRequestTimeoutError'
    this.code = 'HTTP_REQUEST_TIMEOUT'
  }
}

export function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error('HTTP timeout must be a positive integer')
  }
  // A referenced timer (unlike AbortSignal.timeout) keeps the event loop alive
  // until the deadline, so a request that never settles still rejects.
  const controller = new AbortController()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new HttpRequestTimeoutError(timeoutMs))
    }, timeoutMs)
  })
  const request = Promise.resolve().then(() =>
    fetchImpl(url, { ...init, signal: controller.signal })
  )
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer))
}
