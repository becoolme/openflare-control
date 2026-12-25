/**
 * Browser-reachable in-panel update API. These endpoints are proxied to the
 * internal updater sidecar, never to Docker directly. Mutations additionally
 * require a custom header in server/main.mjs so a cross-site form cannot
 * trigger them with the browser's ambient Basic-auth credentials. Every
 * installation mutation (update start, channel, edge mode, scale-to-zero)
 * goes through the matching plane step-up hook first.
 */
export function updateTarget(url, method) {
  try {
    // URL normalization removes literal `..` before pathname inspection, so
    // reject it in the raw path as well as after decoding.
    const rawPath = String(url).split('?')[0] ?? ''
    if (rawPath.split('/').includes('..')) return null
    const parsed = new URL(url, 'http://console.local')
    const decoded = decodeURIComponent(parsed.pathname)
    if (decoded.split('/').includes('..')) return null

    if (method === 'GET' && decoded === '/api/update/status') {
      return { upstream: '/v1/status', mutation: false }
    }
    if (method === 'POST' && decoded === '/api/update/check') {
      return { upstream: '/v1/check', mutation: true }
    }
    if (method === 'POST' && decoded === '/api/update/start') {
      return { upstream: '/v1/update', mutation: true }
    }
    if (method === 'POST' && decoded === '/api/update/edge-mode') {
      return { upstream: '/v1/edge-mode', mutation: true }
    }
    if (method === 'POST' && decoded === '/api/update/scale-zero') {
      return { upstream: '/v1/scale-zero', mutation: true }
    }
    if (method === 'POST' && decoded === '/api/update/channel') {
      return { upstream: '/v1/update-channel', mutation: true }
    }
    if (method === 'GET' && decoded === '/api/update/extensions') {
      return { upstream: '/v1/extensions', mutation: false }
    }
    if (method === 'POST' && decoded === '/api/update/extensions/install') {
      return { upstream: '/v1/extensions/install', mutation: true }
    }
    if (method === 'POST' && decoded === '/api/update/extensions/upgrade') {
      return { upstream: '/v1/extensions/upgrade', mutation: true }
    }
    if (method === 'POST' && decoded === '/api/update/extensions/remove') {
      return { upstream: '/v1/extensions/remove', mutation: true }
    }
    const job = /^\/api\/update\/jobs\/([a-z0-9-]+)$/.exec(decoded)
    if (method === 'GET' && job) {
      return { upstream: `/v1/jobs/${job[1]}`, mutation: false }
    }
    return null
  } catch {
    return null
  }
}
