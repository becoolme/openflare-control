// Test-only process preload: GHCR requests never answer on their own. The
// production timeout/abort path must be what makes them fail. Timeouts are
// clamped so the server integration test stays fast while exercising the same
// production code path.
const nativeTimeout = AbortSignal.timeout.bind(AbortSignal)
AbortSignal.timeout = (ms) => nativeTimeout(Math.min(ms, 25))
const nativeSetTimeout = globalThis.setTimeout
globalThis.setTimeout = (callback, ms, ...args) =>
  nativeSetTimeout(callback, Math.min(ms, 25), ...args)

const nativeFetch = globalThis.fetch
globalThis.fetch = (input, init = {}) => {
  const url = typeof input === 'string' ? input : input?.url
  if (String(url ?? '').startsWith('https://ghcr.io/')) {
    return new Promise((_, reject) => {
      const abort = () => reject(new Error('fixture GHCR request aborted'))
      if (init.signal?.aborted) abort()
      else init.signal?.addEventListener('abort', abort, { once: true })
    })
  }
  return nativeFetch(input, init)
}
