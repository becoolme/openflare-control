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
  const signal = AbortSignal.timeout(timeoutMs)
  const timeout = new Promise((_, reject) => {
    const rejectTimeout = () => reject(new HttpRequestTimeoutError(timeoutMs))
    if (signal.aborted) rejectTimeout()
    else signal.addEventListener('abort', rejectTimeout, { once: true })
  })
  const request = Promise.resolve().then(() => fetchImpl(url, { ...init, signal }))
  return Promise.race([request, timeout])
}
