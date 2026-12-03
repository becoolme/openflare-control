import http from 'node:http'
import net from 'node:net'

/**
 * Reverse proxy core. Deliberately small surface: extract Host, resolve
 * upstream through the route table, stream the exchange in both directions.
 * The original Host header is always preserved verbatim — vrt-host routes
 * tenants by it, so rewriting it would break the data plane's own indexing.
 *
 * Correctness rules implemented here:
 * - hop-by-hop headers never cross the proxy, including headers nominated
 *   by the Connection token (RFC 9110 §7.6.1);
 * - X-Forwarded-For is appended, never replaced: the client-visible chain
 *   (Cloudflare edge -> Traefik -> here -> vrt-host) must stay truthful;
 * - request/response bodies stream with backpressure (pipe), nothing is
 *   buffered in the router;
 * - failure taxonomy is honest: unroutable upstream connection 502,
 *   unwired cell / missing fallback 503, idle timeout 504 — never a
 *   silent hang or a misleading 500.
 */

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** Copy end-to-end headers, dropping hop-by-hop ones and Connection nominees.
 * @param {Record<string, string | string[] | undefined>} incoming
 * @param {string | null | undefined} extraXff
 * @returns {Record<string, string | string[]>}
 */
export function forwardHeaders(incoming, extraXff) {
  const nominated = new Set()
  const connection = incoming.connection
  for (const value of Array.isArray(connection) ? connection : connection ? [connection] : []) {
    for (const token of value.split(',')) {
      const name = token.trim().toLowerCase()
      if (name) nominated.add(name)
    }
  }
  /** @type {Record<string, string | string[]>} */
  const out = {}
  for (const [name, value] of Object.entries(incoming)) {
    if (HOP_BY_HOP.has(name) || nominated.has(name)) continue
    out[name] = value
  }
  if (extraXff) {
    const prior = incoming['x-forwarded-for']
    const chain = Array.isArray(prior) ? prior.join(', ') : prior
    out['x-forwarded-for'] = chain ? `${chain}, ${extraXff}` : extraXff
  }
  return out
}

/** Normalize the Host header for table lookup: strip any port, lowercase.
 * @param {string | string[] | undefined} hostHeader
 * @returns {string}
 */
export function hostKeyOf(hostHeader) {
  if (!hostHeader) return ''
  const raw = Array.isArray(hostHeader) ? (hostHeader[0] ?? '') : hostHeader
  let host = raw.trim().toLowerCase()
  if (host.startsWith('[')) {
    const close = host.indexOf(']')
    if (close >= 0) return host.slice(0, close + 1)
    return host
  }
  const split = host.lastIndexOf(':')
  // A single colon means host:port; multiple colons mean a bare IPv6 literal.
  if (split >= 0 && host.indexOf(':') === split) host = host.slice(0, split)
  return host
}

/**
 * @param {object} res
 * @param {number} status
 * @param {string} message
 */
function writeError(res, status, message) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(message)
}

/**
 * @param {(host: string) => { kind: string, cellId?: string, endpoint?: { host: string, port: number } }} resolve
 * @param {string | string[] | undefined} hostHeader
 * @param {Parameters<typeof writeError>[0]} res
 */
function resolveOrError(resolve, hostHeader, res) {
  const host = hostKeyOf(hostHeader)
  if (!host) {
    writeError(res, 400, 'cell-router: missing or invalid Host header\n')
    return null
  }
  const resolution = resolve(host)
  if (resolution.kind === 'unwired') {
    writeError(
      res,
      503,
      `cell-router: worker is placed in cell ${resolution.cellId} which has no edge endpoint\n`
    )
    return null
  }
  if (resolution.kind === 'no-fallback') {
    writeError(res, 503, 'cell-router: no route and no fallback cell endpoint available\n')
    return null
  }
  return resolution
}

/**
 * Create the HTTP request handler. `resolve(host)` implements
 * routeIndex.resolveUpstream for the incumbent table.
 */
/**
 * @param {{ resolve: (host: string) => { kind: string, cellId?: string, endpoint?: { host: string, port: number } }, idleTimeoutMs: number }} opts
 */
export function createHttpHandler({ resolve, idleTimeoutMs }) {
  /**
   * @param {object} req node IncomingMessage
   * @param {object} res node ServerResponse
   */
  return (req, res) => {
    const resolution = resolveOrError(resolve, req.headers.host, res)
    if (!resolution) return
    const { host, port } = /** @type {{ host: string, port: number }} */ (resolution.endpoint)

    const upstream = http.request(
      {
        host,
        port,
        method: req.method,
        path: req.url,
        headers: forwardHeaders(req.headers, req.socket.remoteAddress),
        timeout: idleTimeoutMs,
        agent: false,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, forwardHeaders(upRes.headers, null))
        upRes.pipe(res)
        upRes.on('error', () => res.destroy())
      }
    )
    upstream.on('timeout', () => {
      upstream.destroy(new Error('upstream idle timeout'))
    })
    upstream.on('error', (/** @type {unknown} */ error) => {
      const timeout = error instanceof Error && error.message === 'upstream idle timeout'
      writeError(
        res,
        timeout ? 504 : 502,
        `cell-router: upstream ${host}:${port} ${timeout ? 'idle timeout' : 'unreachable'}\n`
      )
    })
    res.on('error', () => upstream.destroy())
    req.on('error', () => upstream.destroy())
    req.pipe(upstream)
  }
}

/**
 * WebSocket upgrade handler. There is no message awareness here: after the
 * upstream handshake the tunnel is a raw bidirectional byte pipe, so any
 * correctly framed WebSocket traffic (including workerd's hibernation
 * control flow) crosses untouched. Liveness is deliberately not policed —
 * idle WS is a legitimate state for hibernated workers.
 */
/**
 * @param {{ resolve: (host: string) => { kind: string, cellId?: string, endpoint?: { host: string, port: number } } }} opts
 */
export function createUpgradeHandler({ resolve }) {
  /**
   * @param {object} req node IncomingMessage
   * @param {object} socket node net.Socket
   * @param {Uint8Array} head
   */
  return (req, socket, head) => {
    const hostHeader = req.headers.host
    const host = hostKeyOf(hostHeader)
    const resolution = host ? resolve(host) : { kind: 'no-fallback' }
    if (resolution.kind !== 'routed' && resolution.kind !== 'fallback') {
      // There is no status channel in an upgrade once the socket is ours;
      // answer with a plain HTTP error and close. end(), never write() +
      // destroy(): destroy discards bytes not yet flushed to the kernel,
      // so the client would see a bare reset instead of this response.
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncell-router: no upstream for websocket\n'
      )
      return
    }
    const { host: upHost, port } = /** @type {{ host: string, port: number }} */ (
      resolution.endpoint
    )
    const upstream = net.connect({ host: upHost, port })
    upstream.once('connect', () => {
      const headers = forwardHeaders(req.headers, req.socket.remoteAddress)
      let headText = `${req.method} ${req.url} HTTP/1.1\r\n`
      for (const [name, value] of Object.entries(headers)) {
        for (const v of Array.isArray(value) ? value : [value]) {
          headText += `${name}: ${v}\r\n`
        }
      }
      // upgrade/connection are hop-by-hop but REQUIRED for the upstream
      // handshake — re-add them verbatim from the client request.
      headText += `connection: upgrade\r\nupgrade: ${req.headers.upgrade ?? 'websocket'}\r\n`
      headText += '\r\n'
      upstream.write(headText)
      if (head && head.length > 0) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    upstream.once('error', () => {
      socket.destroy()
    })
    socket.once('error', () => {
      upstream.destroy()
    })
    socket.once('close', () => {
      upstream.destroy()
    })
    upstream.once('close', () => {
      socket.destroy()
    })
  }
}
