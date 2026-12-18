import { createHash, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import {
  connectTimeoutError,
  HOLD_DISABLED,
  HOLD_RETRY_AFTER_SECONDS,
  isRetryableConnectError,
  startHoldSession,
} from './hold.mjs'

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
 *   silent hang or a misleading 500;
 * - an upstream that refuses connections (of-host being recreated by an
 *   update) can be held instead of failed, see hold.mjs: the request waits
 *   with nothing sent upstream until a connect succeeds, and a hold that runs
 *   out answers 503 + Retry-After.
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

const PROTECTED_HEADERS = new Set([
  'host',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
  'cf-connecting-ip',
])

function isProtectedHeader(name) {
  return PROTECTED_HEADERS.has(name) || name.startsWith('x-openflare-')
}

/** Base only used to give origin-form request targets a parseable absolute
 *  form; nothing derived from it reaches a response or an upstream. */
const REQUEST_TARGET_BASE = 'http://preview.invalid'

/**
 * Parse a client request target without ever throwing. Only origin-form is
 * accepted; absolute-form and network-path references must never be forwarded
 * because routing is derived from the Host header. An exception raised while
 * parsing would escape the server's request callback, where Node has no error
 * channel: the process would exit and take every tenant down with it. Callers
 * answer `null` with a 400.
 * @param {string | undefined} rawUrl
 * @returns {URL | null}
 */
function parseRequestTarget(rawUrl) {
  const target = rawUrl ?? '/'
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//')) {
    return null
  }
  try {
    return new URL(target, REQUEST_TARGET_BASE)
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
    if (HOP_BY_HOP.has(name) || (nominated.has(name) && !isProtectedHeader(name))) continue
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
 * @param {Record<string, string>} [extraHeaders]
 */
function writeError(res, status, message, extraHeaders = {}) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(message)
}

const UPSTREAM_UNAVAILABLE = 'cell-router: upstream unavailable\n'
// A worker resolved to a cell that registered no edge endpoint. Distinct from
// UPSTREAM_UNAVAILABLE, which means an endpoint exists but did not answer: the
// operator needs to tell "this cell was never wired" from "this cell is down".
// The cell id stays in the log line only, so the response leaks no topology —
// and the wording avoids the word "edge" so a cell named "edge" cannot show up
// in the body either.
const NO_EDGE_ENDPOINT = 'cell-router: no endpoint registered for this host\n'

function logUnwiredCell(logger, cellId) {
  logger.error(`[cell-router] cell ${JSON.stringify(cellId)} has no edge endpoint`)
}

/**
 * @param {(host: string) => { kind: string, cellId?: string, endpoint?: { host: string, port: number }, endpoints?: { host: string, port: number }[], tokenSha256?: string }} resolve
 * @param {string | string[] | undefined} hostHeader
 * @param {Parameters<typeof writeError>[0]} res
 * @param {typeof console} logger
 */
function resolveOrError(resolve, hostHeader, res, logger) {
  const host = hostKeyOf(hostHeader)
  if (!host) {
    writeError(res, 400, 'cell-router: missing or invalid Host header\n')
    return null
  }
  const resolution = resolve(host)
  if (resolution.kind === 'unwired') {
    logUnwiredCell(logger, resolution.cellId)
    writeError(res, 503, NO_EDGE_ENDPOINT)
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
        location: `/${url.pathname.replace(/^\/+/, '')}${url.search}`,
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

/** Endpoints of a resolution, in failover order.
 * @param {{ endpoint?: { host: string, port: number }, endpoints?: { host: string, port: number }[] }} resolution
 * @returns {{ host: string, port: number }[]} */
function endpointsOf(resolution) {
  return resolution.endpoints ?? (resolution.endpoint ? [resolution.endpoint] : [])
}

function endpointForLog(endpoint) {
  const host = typeof endpoint.host === 'string' ? endpoint.host : String(endpoint.host)
  const loggedHost = host.includes(':') ? `[${host}]` : host
  return `${loggedHost}:${endpoint.port}`
}

function logUpstreamFailure(logger, transport, endpoint, outcome, error = null) {
  const detail = error instanceof Error ? `: ${error.message}` : ''
  logger.error(
    `[cell-router] ${transport} upstream ${endpointForLog(endpoint)} ${outcome}${detail}`
  )
}

function logConnectFailure(logger, transport, verdict, endpoint, error = null) {
  const reason = verdict.reason === 'expired' ? `expired after ${verdict.heldMs}ms` : verdict.reason
  logUpstreamFailure(logger, transport, endpoint, `connect failed (${reason})`, error)
}

/** Status and body for a request whose upstream could not be connected.
 * A hold that ran out or a full hold answers 503 + Retry-After (the
 * condition is transient); a refused connect without a hold stays 502.
 * @param {{ reason: string, heldMs: number }} verdict */
function connectFailure(verdict) {
  const status = verdict.reason === 'expired' || verdict.reason === 'full' ? 503 : 502
  return { status, message: UPSTREAM_UNAVAILABLE }
}

/**
 * Create the HTTP request handler. `resolve(host)` implements
 * routeIndex.resolveUpstream for the incumbent table. `hold` (from
 * hold.mjs) decides how long a request waits while every endpoint of its
 * cell refuses connections; the default never holds.
 *
 * A connect that never completed is retried for every method — on the next
 * endpoint first, then (with a hold) on the freshly resolved endpoints after
 * a backoff — because nothing was sent upstream: the request body is only
 * piped once the upstream socket is connected. Failures after the connect
 * keep the stricter rule that only bodyless idempotent requests are replayed.
 */
/**
 * @param {{ resolve: (host: string) => { kind: string, cellId?: string, endpoint?: { host: string, port: number }, endpoints?: { host: string, port: number }[], tokenSha256?: string }, idleTimeoutMs: number, hold?: import('./hold.mjs').UpstreamHold, connectTimeoutMs?: number, httpRequest?: typeof http.request, logger?: typeof console }} opts
 */
export function createHttpHandler({
  resolve,
  idleTimeoutMs,
  hold = HOLD_DISABLED,
  connectTimeoutMs = 5000,
  httpRequest = http.request,
  logger = console,
}) {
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
    const resolution = resolveOrError(resolve, req.headers.host, res, logger)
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
    let endpoints = endpointsOf(resolution)
    const hasRequestBody =
      req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined
    const replayable = IDEMPOTENT_METHODS.has(req.method ?? '') && !hasRequestBody
    const session = startHoldSession(hold)
    /** @type {import('node:http').ClientRequest | null} */
    let current = null
    let piped = false
    res.on('error', () => current?.destroy())
    req.on('error', () => current?.destroy())
    res.once('close', () => {
      // Finished, or the client went away. Either way nothing may still be
      // held for this request, and a half-done upstream exchange is useless.
      session.end()
      if (!res.writableFinished) current?.destroy()
    })
    let awaitingFirstConnect = true
    let connectFailureAnswered = false
    let lastEndpoint = endpoints[0]
    /** Answer a request whose upstream could not be connected. */
    const failConnect = (verdict, endpoint, error = null) => {
      session.end()
      awaitingFirstConnect = false
      if (connectFailureAnswered || res.writableEnded || res.destroyed) return
      connectFailureAnswered = true
      logConnectFailure(logger, 'http', verdict, endpoint, error)
      const failure = connectFailure(verdict)
      writeError(
        res,
        failure.status,
        failure.message,
        failure.status === 503 ? { 'retry-after': String(HOLD_RETRY_AFTER_SECONDS) } : {}
      )
      // The body was never read; drain it so the client sees the answer.
      if (!piped) req.resume()
    }
    session.onExpiry((verdict) => {
      if (!awaitingFirstConnect) return
      failConnect(verdict, lastEndpoint)
      current?.destroy()
    })
    /** Every endpoint refused the connect: hold, or give up. */
    const holdOrFail = (endpoint, error = null) => {
      const verdict = session.wait(() => {
        // Re-resolve on every retry so a route change during the hold (the
        // worker moved cells, an endpoint was replaced) is honoured.
        const next = resolveOrError(resolve, req.headers.host, res, logger)
        if (!next) {
          session.end()
          if (!piped) req.resume()
          return
        }
        endpoints = endpointsOf(next)
        attempt(0)
      })
      if (verdict) failConnect(verdict, endpoint, error)
      // Held again (a stale pooled socket after an earlier connect): the
      // request is back to waiting for a connect, under the hold deadline.
      else awaitingFirstConnect = true
    }
    /**
     * @param {number} index endpoint to try
     * @param {boolean} staleRetried whether this endpoint was already retried
     *   after a stale pooled socket
     */
    const attemptConnect = (index, staleRetried = false) => {
      const endpoint = endpoints[index]
      const { host, port } = endpoint
      lastEndpoint = endpoint
      let connected = false
      /** @type {ReturnType<typeof setTimeout> | null} */
      let connectTimer = null
      const upstream = httpRequest(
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
      // With a hold, bound each connect attempt by both its own cap and the
      // request's remaining hold budget. Start the timer immediately so DNS
      // and agent work before socket assignment cannot escape that budget.
      if (hold.holdMs > 0) {
        const budgetMs = awaitingFirstConnect
          ? Math.min(connectTimeoutMs, session.remainingMs())
          : connectTimeoutMs
        connectTimer = setTimeout(() => upstream.destroy(connectTimeoutError()), budgetMs)
      }
      const onConnected = () => {
        if (connectFailureAnswered || res.writableEnded || res.destroyed) {
          upstream.destroy()
          return
        }
        connected = true
        awaitingFirstConnect = false
        if (connectTimer) clearTimeout(connectTimer)
        connectTimer = null
        // Only give the slot back: a reused pooled socket also lands here,
        // and if it turns out stale the fresh retry may still need to hold.
        session.releaseSlot()
        // Only now may the body leave the client request: until a socket is
        // connected, a failed attempt can still be retried elsewhere.
        if (!replayable && !piped) {
          piped = true
          req.pipe(upstream)
        }
      }
      upstream.once('socket', (socket) => {
        if (!socket.connecting) {
          onConnected()
          return
        }
        socket.once('connect', onConnected)
      })
      upstream.on('timeout', () => upstream.destroy(new Error('upstream idle timeout')))
      upstream.on('error', (error) => {
        if (connectTimer) clearTimeout(connectTimer)
        connectTimer = null
        if (res.writableEnded || res.destroyed) return
        const timeout = error instanceof Error && error.message === 'upstream idle timeout'
        // A connect that never completed sent nothing upstream, whatever the
        // method: fail over to the next endpoint, then hold.
        if (!timeout && !connected && !res.headersSent && isRetryableConnectError(error)) {
          if (index + 1 < endpoints.length) attempt(index + 1)
          else holdOrFail({ host, port }, error)
          return
        }
        // A pooled socket the upstream closed while idle fails the next
        // request with a reset before any response. Retry once on a fresh
        // connection to the same endpoint; only bodyless idempotent requests
        // are safe to replay.
        if (
          !timeout &&
          replayable &&
          !staleRetried &&
          upstream.reusedSocket &&
          !res.headersSent &&
          STALE_SOCKET_CODES.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? '')
        ) {
          attempt(index, true)
          return
        }
        if (!timeout && replayable && index + 1 < endpoints.length && !res.headersSent) {
          attempt(index + 1)
          return
        }
        session.end()
        logUpstreamFailure(
          logger,
          'http',
          { host, port },
          timeout ? 'idle timeout' : 'request failed',
          error
        )
        writeError(res, timeout ? 504 : 502, UPSTREAM_UNAVAILABLE)
        if (!piped) req.resume()
      })
      if (replayable) upstream.end()
    }
    // Endpoint objects normally come from a strictly validated route index.
    // Still contain a synchronous connect-construction throw here: failover
    // and hold retries call this function from emitter/timer callbacks, where
    // an uncaught throw would kill the shared router process.
    const attempt = (index, staleRetried = false) => {
      if (awaitingFirstConnect && session.expireIfDue()) return
      try {
        attemptConnect(index, staleRetried)
      } catch {
        if (res.writableEnded || res.destroyed) return
        if (index + 1 < endpoints.length) {
          attempt(index + 1)
          return
        }
        session.end()
        writeError(res, 502, 'cell-router: upstream endpoint is unusable\n')
        if (!piped) req.resume()
      }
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
      logger.error('[cell-router] request handler failed:', error)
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
 * @param {{ resolve: (host: string) => { kind: string, cellId?: string, endpoint?: { host: string, port: number }, endpoints?: { host: string, port: number }[], tokenSha256?: string }, connectTimeoutMs?: number, maxTunnels?: number, hold?: import('./hold.mjs').UpstreamHold, netConnect?: typeof net.connect, logger?: typeof console }} opts
 */
export function createUpgradeHandler({
  resolve,
  connectTimeoutMs = 5000,
  maxTunnels = 4096,
  hold = HOLD_DISABLED,
  netConnect = net.connect,
  logger = console,
}) {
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
      if (resolution.kind === 'unwired') logUnwiredCell(logger, resolution.cellId)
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
    const session = startHoldSession(hold)
    /** @type {import('node:net').Socket | null} */
    let current = null
    socket.once('close', () => {
      activeTunnels -= 1
      // The client went away (or the tunnel ended): stop any hold and drop
      // the upstream side.
      session.end()
      current?.destroy()
    })
    socket.on('error', () => current?.destroy())
    let endpoints = endpointsOf(resolution)
    let awaitingFirstConnect = true
    let connectFailureAnswered = false
    let lastEndpoint = endpoints[0]
    /** Answer an upgrade whose upstream could not be connected. */
    const answerConnectFailure = (verdict, endpoint, error = null) => {
      session.end()
      awaitingFirstConnect = false
      if (connectFailureAnswered || socket.destroyed) return
      connectFailureAnswered = true
      logConnectFailure(logger, 'websocket', verdict, endpoint, error)
      if (verdict.reason === 'disabled') {
        const timeout = error instanceof Error && error.message === 'upstream connect timeout'
        socket.end(
          `HTTP/1.1 ${timeout ? '504 Gateway Timeout' : '502 Bad Gateway'}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncell-router: upstream websocket ${timeout ? 'connect timeout' : 'unreachable'}\n`
        )
        return
      }
      const failure = connectFailure(verdict)
      const retryAfter =
        failure.status === 503 ? `retry-after: ${HOLD_RETRY_AFTER_SECONDS}\r\n` : ''
      socket.end(
        `HTTP/1.1 ${failure.status} ${failure.status === 503 ? 'Service Unavailable' : 'Bad Gateway'}\r\ncontent-type: text/plain\r\n${retryAfter}connection: close\r\n\r\n${failure.message}`
      )
    }
    session.onExpiry((verdict) => {
      if (!awaitingFirstConnect) return
      answerConnectFailure(verdict, lastEndpoint)
      current?.destroy()
    })
    /** Every endpoint refused the connect: hold, or answer the client. */
    const holdOrFail = (error, endpoint) => {
      const verdict = session.wait(() => {
        if (socket.destroyed || connectFailureAnswered) return
        try {
          // Re-resolve on every retry, as the HTTP handler does.
          const next = resolve(host)
          if (next.kind !== 'routed' && next.kind !== 'fallback') {
            if (next.kind === 'unwired') logUnwiredCell(logger, next.cellId)
            session.end()
            awaitingFirstConnect = false
            connectFailureAnswered = true
            socket.end(
              'HTTP/1.1 503 Service Unavailable\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncell-router: no upstream for websocket\n'
            )
            return
          }
          endpoints = endpointsOf(next)
          connect(0)
        } catch (thrown) {
          logger.error('[cell-router] upgrade hold retry failed:', thrown)
          socket.destroy()
        }
      })
      if (!verdict) return
      answerConnectFailure(verdict, endpoint, error)
    }
    /** @param {number} index */
    const connectOnce = (index) => {
      const endpoint = endpoints[index]
      const { host: upHost, port } = endpoint
      lastEndpoint = endpoint
      const upstream = netConnect({ host: upHost, port })
      current = upstream
      let connected = false
      const budgetMs =
        hold.holdMs > 0 && awaitingFirstConnect
          ? Math.min(connectTimeoutMs, session.remainingMs())
          : connectTimeoutMs
      upstream.setTimeout(budgetMs)
      upstream.once('timeout', () => upstream.destroy(connectTimeoutError()))
      upstream.once('connect', () => {
        if (connectFailureAnswered || socket.destroyed) {
          upstream.destroy()
          return
        }
        connected = true
        awaitingFirstConnect = false
        session.end()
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
      upstream.on('error', (error) => {
        if (connected) {
          socket.destroy()
          return
        }
        if (connectFailureAnswered || socket.destroyed) return
        // Nothing has been written upstream before the connect: fail over,
        // then hold, exactly like the HTTP path.
        if (index + 1 < endpoints.length) {
          connect(index + 1)
          return
        }
        if (isRetryableConnectError(error)) {
          holdOrFail(error, { host: upHost, port })
          return
        }
        session.end()
        awaitingFirstConnect = false
        connectFailureAnswered = true
        logUpstreamFailure(logger, 'websocket', { host: upHost, port }, 'connect failed', error)
        socket.end(
          'HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncell-router: upstream websocket unreachable\n'
        )
      })
      upstream.once('close', () => {
        if (connected) socket.destroy()
      })
    }
    // Same containment as the HTTP failover path: net.connect throws
    // synchronously for a malformed endpoint port, and this function can run
    // inside an upstream error callback or a hold timer.
    const connect = (index) => {
      if (awaitingFirstConnect && session.expireIfDue()) return
      try {
        connectOnce(index)
      } catch {
        if (socket.destroyed || connectFailureAnswered) return
        if (index + 1 < endpoints.length) {
          connect(index + 1)
          return
        }
        session.end()
        awaitingFirstConnect = false
        connectFailureAnswered = true
        socket.end(
          'HTTP/1.1 502 Bad Gateway\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncell-router: upstream websocket endpoint is unusable\n'
        )
      }
    }
    connect(0)
  }
  // Same last-resort rule as the HTTP handler: an uncaught throw here runs in
  // the server's upgrade callback and kills the whole edge.
  return (req, socket, head) => {
    try {
      handle(req, socket, head)
    } catch (error) {
      logger.error('[cell-router] upgrade handler failed:', error)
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
