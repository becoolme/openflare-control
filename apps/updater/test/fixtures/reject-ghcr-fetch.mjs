// Test-only process preload: GHCR requests fail immediately with network
// detail that must stay in the server log and never reach an HTTP response.
const nativeFetch = globalThis.fetch
globalThis.fetch = (input, init = {}) => {
  const url = typeof input === 'string' ? input : input?.url
  if (String(url ?? '').startsWith('https://ghcr.io/')) {
    throw new Error('registry dial 10.23.4.5:443 refused')
  }
  return nativeFetch(input, init)
}
