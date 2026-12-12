import { createServer } from 'node:http'

/**
 * Loopback-only Prometheus endpoint for build-cache metrics
 * (docs/build-cache.md §9.2).
 *
 * Binding is fixed to loopback: the endpoint carries per-owner identifiers
 * and must never be reachable from a build network or a published port.
 * `server.mjs` chooses the port from configuration; port `0` at this layer
 * means the OS picks an ephemeral port (used by tests), while the runner
 * configuration treats `BUILD_CACHE_METRICS_PORT=0` as "disabled" and does
 * not start a server at all.
 */

/** Default loopback port of the build-cache metrics endpoint. */
export const DEFAULT_BUILD_CACHE_METRICS_PORT = 9496
export const BUILD_CACHE_METRICS_HOST = '127.0.0.1'

/**
 * @param {import('openflare-build-cache').BuildCacheMetrics} metrics
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void}
 */
export function createBuildCacheMetricsHandler(metrics) {
  return (req, res) => {
    /** @type {URL | null} */
    let url = null
    try {
      url = new URL(req.url ?? '/', `http://${BUILD_CACHE_METRICS_HOST}`)
    } catch {
      url = null
    }
    if (url === null || url.pathname !== '/metrics') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found\n')
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(405, {
        'content-type': 'text/plain; charset=utf-8',
        allow: 'GET',
      })
      res.end('method not allowed\n')
      return
    }
    const body = metrics.render()
    res.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }
}

/**
 * Start the metrics listener and resolve once it is bound. Listen failures
 * reject so the caller can decide whether builds may continue without the
 * endpoint (the runner logs and continues; the endpoint is observability,
 * not part of the build path).
 *
 * @param {{
 *   metrics: import('openflare-build-cache').BuildCacheMetrics,
 *   port?: number,
 *   host?: string,
 * }} options
 * @returns {Promise<{ server: import('node:http').Server, host: string, port: number, close(): Promise<void> }>}
 */
export async function startBuildCacheMetricsServer(options) {
  const host = options.host ?? BUILD_CACHE_METRICS_HOST
  const port = options.port ?? DEFAULT_BUILD_CACHE_METRICS_PORT
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error('build cache metrics port must be between 0 and 65535')
  }
  const server = createServer(createBuildCacheMetricsHandler(options.metrics))
  await new Promise((resolve, reject) => {
    const onError = (/** @type {Error} */ error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve(undefined)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
  const address = server.address()
  const boundPort = address !== null && typeof address === 'object' ? address.port : port
  return {
    server,
    host,
    port: boundPort,
    close() {
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve(undefined)
          return
        }
        server.close(() => resolve(undefined))
        // A scraper holding a keep-alive socket must not block shutdown.
        server.closeIdleConnections()
      })
    },
  }
}
