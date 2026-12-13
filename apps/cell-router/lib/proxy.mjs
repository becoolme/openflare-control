import { createHash, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'

/**
 * Reverse proxy core. Deliberately small surface: extract Host, resolve
 * upstream through the route table, stream the exchange in both directions.
 * The original Host header is always preserved verbatim — of-host routes
 * tenants by it, so rewriting it would break the data plane's own indexing.
 *
 * Correctness rules implemented here:
 * - hop-by-hop headers never cross the proxy, including headers nominated
 *   by the Connection token (RFC 9110 §7.6.1);
 * - X-Forwarded-For is appended, never replaced: the client-visible chain
 *   (Cloudflare edge -> Traefik -> here -> of-host) must stay truthful;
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

/** Base only used to give origin-form request targets a parseable absolute
 *  form; nothing derived from it reaches a response or an upstream. */
const REQUEST_TARGET_BASE = 'http://preview.invalid'

/**
 * Parse a client request target (origin-form, absolute-form or `*`) without
 * ever throwing. A target such as `//[` is syntactically impossible, and an
 * exception raised while parsing it would escape the server's request
 * callback, where Node has no error channel: the process would exit and take
 * every tenant down with it. Callers answer `null` with a 400.
 * @param {string | undefined} rawUrl
 * @returns {URL | null}
 */
function parseRequestTarget(rawUrl) {
  try {
    return new URL(rawUrl ?? '/', REQUEST_TARGET_BASE)
  } catch {
    return null
  }
}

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
 * @param {(host: string) => { kind: string, cellId?: string, endpoint?: { host: string, port: number }, endpoints?: { host: string, port: number }[], tokenSha256?: string }} resolve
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
  if (resolution.kind === 'denied') {
    writeError(res, 404, 'cell-router: preview not found\n')
    return null
  }
  if (resolution.kind === 'no-fallback') {
    writeError(res, 503, 'cell-router: no route and no fallback cell endpoint available\n')
    return null
  }
  return resolution
}

/** Query parameter, cookie and header carrying a protected preview's token. */
export const PREVIEW_TOKEN_PARAM = 'openflare_preview_token'
const PREVIEW_TOKEN_HEADER = 'x-openflare-preview-token'
const PREVIEW_COOKIE_MAX_AGE = 7 * 24 * 60 * 60

/** @param {string} token @param {string} expectedSha256 */
function tokenMatches(token, expectedSha256) {
  if (!token || token.length > 256) return false
  const actual = createHash('sha256').update(token).digest()
  const expected = Buffer.from(expectedSha256, 'hex')
  return expected.length === actual.length && timingSafeEqual(actual, expected)
}

/** @param {string | string[] | undefined} header @returns {string[]} */
function cookieParts(header) {
  const raw = Array.isArray(header) ? header.join('; ') : (header ?? '')
  return raw
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
}

/**
 * Access gate for token-protected preview routes. Returns null when the
 * request may be proxied (after removing the token from what the Worker
 * sees), or a finished response otherwise:
 * - `?openflare_preview_token=<t>` with a valid token sets an HttpOnly cookie
 *   and redirects to the same URL without the parameter, so the token does
 *   not stay in the address bar, history or upstream logs;
 * - a valid cookie or `x-openflare-preview-token` header passes;
 * - anything else is a 401 that never reaches the cell.
 * @param {{ url?: string, headers: Record<string, string | string[] | undefined> }} req
 * @param {string} tokenSha256
 * @returns {{ status: number, headers: Record<string, string>, body: string } | null}
 */
export function previewAccess(req, tokenSha256) {
  const url = parseRequestTarget(req.url)
  // A target the URL parser rejects is refused here as well as at the handler
  // entry, because this function is also reachable from the WebSocket path.
  if (!url) {
    return { status: 400, headers: {}, body: 'cell-router: malformed request target\n' }
  }
  const queryToken = url.searchParams.get(PREVIEW_TOKEN_PARAM)
  if (queryToken !== null) {
    if (!tokenMatches(queryToken, tokenSha256)) {
      return { status: 401, headers: {}, body: 'cell-router: invalid preview token\n' }
    }
    url.searchParams.delete(PREVIEW_TOKEN_PARAM)
    return {
      status: 302,
      headers: {
        location: url.pathname + url.search,
        'set-cookie': `${PREVIEW_TOKEN_PARAM}=${encodeURIComponent(queryToken)}; Path=/; Max-Age=${PREVIEW_COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`,
      },
      body: '',
    }
  }
  const header = req.headers[PREVIEW_TOKEN_HEADER]
  const headerToken = Array.isArray(header) ? header[0] : header
  let allowed = typeof headerToken === 'string' && tokenMatches(headerToken, tokenSha256)
  const kept = []
  for (const part of cookieParts(req.headers.cookie)) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq) === PREVIEW_TOKEN_PARAM) {
      let value = part.slice(eq + 1)
      try {
        value = decodeURIComponent(value)
      } catch {
        // keep the raw value; it simply will not match
      }
      if (tokenMatches(value, tokenSha256)) allowed = true
      continue
    }
    kept.push(part)
  }
  if (!allowed) {
    return {
      status: 401,
      headers: {},
      body: `cell-router: this preview is protected; open the preview link that includes ${PREVIEW_TOKEN_PARAM}\n`,
    }
  }
  delete req.headers[PREVIEW_TOKEN_HEADER]
  if (kept.length) req.headers.cookie = kept.join('; ')
  else delete req.headers.cookie
  return null
}

// Pooled upstream connections. No maxSockets cap: a request queued inside
// the agent waiting for a socket gets no idle timeout, so a per-endpoint cap
// would let one tenant's long-lived streams silently stall every other tenant
// sharing that endpoint. Idle pooled sockets are closed after
// FREE_SOCKET_TIMEOUT_MS so they rarely outlive the upstream's own keep-alive
// window (Node also honors an upstream `Keep-Alive: timeout=` hint).
const FREE_SOCKET_TIMEOUT_MS = 4000
const upstreamAgent = new http.Agent({
  keepAlive: true,
  maxFreeSockets: 256,
  timeout: FREE_SOCKET_TIMEOUT_MS,
})

/** Errors a pooled socket reports when the upstream closed it while idle. */
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE'])

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE'])

/**
 * Create the HTTP request handler. `resolve(host)` implements
 * routeIndex.resolveUpstream for the incumbent table.
 */
/**
 * @param {{ resolve: (host: string) => { kind: string, cellId?: string, endpoint?: { host: string, port: number }, endpoints?: { host: string, port: number }[], tokenSha256?: string }, idleTimeoutMs: number }} opts
 */
export function createHttpHandler({ resolve, idleTimeoutMs }) {
  /**
   * @param {object} req node IncomingMessage
   * @param {object} res node ServerResponse
   */
  const handle = (req, res) => {
    if (!parseRequestTarget(req.url)) {
      // Never resolve, gate or forward a target we could not parse.
      writeError(res, 400, 'cell-router: malformed request target\n')
      req.resume()
      return
    }
    const resolution = resolveOrError(resolve, req.headers.host, res)
    if (!resolution) return
    if (resolution.tokenSha256) {
      const denied = previewAccess(req, resolution.tokenSha256)
      if (denied) {
        res.writeHead(denied.status, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          ...denied.headers,
        })
        res.end(denied.body)
        req.resume()
        return
      }
    }
    const endpoints = resolution.endpoints ?? [resolution.endpoint]
    const hasRequestBody =
      req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined
    const retryable = IDEMPOTENT_METHODS.has(req.method ?? '') && !hasRequestBody
    /** @type {import('node:http').ClientRequest | null} */
    let current = null
    res.on('error', () => current?.destroy())
    req.on('error', () => current?.destroy())
    /**
     * @param {number} index endpoint to try
     * @param {boolean} staleRetried whether this endpoint was already retried
     *   after a stale pooled socket
     */
    const attempt = (index, staleRetried = false) => {
      const { host, port } = endpoints[index]
      const upstream = http.request(
        {
          host,
          port,
          method: req.method,
          path: req.url,
          headers: forwardHeaders(req.headers, req.socket.remoteAddress),
          timeout: idleTimeoutMs,
          // The stale-socket retry must not draw another idle socket from
          // the same pool, which may have been closed the same way.
          agent: staleRetried ? false : upstreamAgent,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, forwardHeaders(upRes.headers, null))
          upRes.pipe(res)
          upRes.on('error', () => res.destroy())
        }
      )
      current = upstream
      upstream.on('timeout', () => upstream.destroy(new Error('upstream idle timeout')))
      upstream.on('error', (error) => {
        const timeout = error instanceof Error && error.message === 'upstream idle timeout'
        // A pooled socket the upstream closed while idle fails the next
        // request with a reset before any response. Retry once on a fresh
        // connection to the same endpoint; only bodyless idempotent requests
        // are safe to replay.
        if (
          !timeout &&
          retryable &&
          !staleRetried &&
          upstream.reusedSocket &&
          !res.headersSent &&
          STALE_SOCKET_CODES.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? '')
        ) {
          attempt(index, true)
          return
        }
        if (!timeout && retryable && index + 1 < endpoints.length && !res.headersSent) {
          attempt(index + 1)
          return
        }
        writeError(
          res,
          timeout ? 504 : 502,
          `cell-router: upstream ${host}:${port} ${timeout ? 'idle timeout' : 'unreachable'}\n`
        )
      })
      if (retryable) upstream.end()
      else req.pipe(upstream)
    }
    attempt(0)
  }
  // Last resort. A throw from a request callback is fatal to the process and
  // would deny every tenant, so any unexpected failure becomes one bounded
  // 500 instead of an uncaught exception.
  return (req, res) => {
    try {
      handle(req, res)
    } catch (error) {
      console.error('[cell-router] request handler failed:', error)
      writeError(res, 500, 'cell-router: internal proxy error\n')
    }
  }
}

/**
 * WebSocket upgrade handler. There is no message awareness here: after the
 * upstream handshake the tunnel is a raw bidirectional byte pipe, so any
 * correctly framed WebSocket traffic (including workerd's hibernation
 * control flow) crosses untouched. Liveness is deliberately not policed —
 * idle WS is a legitimate state for hibernated workers — but the number of
 * live tunnels is capped so an unauthenticated client cannot pin an
 * unbounded number of file descriptors on the shared edge.
 */
/**
 * @param {{ resolve: (host: string) => { kind: string, cellId?: string, endpoint?: { host: string, port: number }, endpoints?: { host: string, port: number }[], tokenSha256?: string }, connectTimeoutMs?: number, maxTunnels?: number }} opts
 */
export function createUpgradeHandler({ resolve, connectTimeoutMs = 5000, maxTunnels = 4096 }) {
  // Live tunnel count across the whole server. A tunnel is counted from the
  // moment it is accepted (the connect phase already pins a client fd) until
  // the client socket closes. `close` fires exactly once, and every terminal
  // path below ends or destroys the socket.
  let activeTunnels = 0
  /**
   * @param {object} req node IncomingMessage
   * @param {object} socket node net.Socket
   * @param {Uint8Array} head
   */
  const handle = (req, socket, head) => {
    if (!parseRequestTarget(req.url)) {
      socket.end(
        'HTTP/1.1 400 Bad Request\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncell-router: malformed request target\n'
      )
      return
    }
    const hostHeader = req.headers.host
    const host = hostKeyOf(hostHeader)
    const resolution = host ? resolve(host) : { kind: 'no-fallback' }
    if (resolution.tokenSha256) {
      const denied = previewAccess(req, resolution.tokenSha256)
      if (denied) {
        // A redirect (the query-token exchange) cannot be followed by a
        // WebSocket handshake, so anything short of a valid token is a 401;
        // a malformed target stays a 400.
        const status = denied.status === 400 ? '400 Bad Request' : '401 Unauthorized'
        const body =
          denied.status === 400 ? denied.body : 'cell-router: this preview is protected\n'
        socket.end(
          `HTTP/1.1 ${status}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${body}`
        )
        return
      }
    }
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
    if (activeTunnels >= maxTunnels) {
      // Refuse before opening the upstream connection: the point of the cap
      // is to keep the edge from allocating more descriptors. 503 because
      // the condition is transient — established tunnels are not touched.
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncell-router: websocket tunnel capacity exhausted\n'
      )
      return
    }
    activeTunnels += 1
    socket.once('close', () => {
      activeTunnels -= 1
    })
    const endpoints = resolution.endpoints ?? [resolution.endpoint]
    const connect = (index) => {
      const { host: upHost, port } = endpoints[index]
      const upstream = net.connect({ host: upHost, port })
      let connected = false
      upstream.setTimeout(connectTimeoutMs)
      upstream.once('timeout', () => upstream.destroy(new Error('upstream connect timeout')))
      upstream.once('connect', () => {
        connected = true
        upstream.setTimeout(0)
        const headers = forwardHeaders(req.headers, req.socket.remoteAddress)
        let headText = `${req.method} ${req.url} HTTP/1.1\r\n`
        for (const [name, value] of Object.entries(headers)) {
          for (const v of Array.isArray(value) ? value : [value]) headText += `${name}: ${v}\r\n`
        }
        headText += `connection: upgrade\r\nupgrade: ${req.headers.upgrade ?? 'websocket'}\r\n\r\n`
        upstream.write(headText)
        if (head && head.length > 0) upstream.write(head)
        socket.pipe(upstream)
        upstream.pipe(socket)
      })
      upstream.once('error', (error) => {
        if (!connected && index + 1 < endpoints.length) {
          connect(index + 1)
          return
        }
        if (!connected && !socket.destroyed) {
          const timeout = error instanceof Error && error.message === 'upstream connect timeout'
          socket.end(
            `HTTP/1.1 ${timeout ? '504 Gateway Timeout' : '502 Bad Gateway'}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncell-router: upstream websocket ${timeout ? 'connect timeout' : 'unreachable'}\n`
          )
          return
        }
        socket.destroy()
      })
      socket.once('error', () => upstream.destroy())
      socket.once('close', () => upstream.destroy())
      upstream.once('close', () => {
        if (connected) socket.destroy()
      })
    }
    connect(0)
  }
  // Same last-resort rule as the HTTP handler: an uncaught throw here runs in
  // the server's upgrade callback and kills the whole edge.
  return (req, socket, head) => {
    try {
      handle(req, socket, head)
    } catch (error) {
      console.error('[cell-router] upgrade handler failed:', error)
      if (!socket.destroyed && socket.writable) {
        socket.end(
          'HTTP/1.1 500 Internal Server Error\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncell-router: internal proxy error\n'
        )
      } else {
        socket.destroy()
      }
    }
  }
}
