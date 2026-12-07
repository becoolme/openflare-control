/**
 * Console sign-in sessions: cookie handling and request classification.
 *
 * The plane owns sessions (it verifies the password, stores only a hash of
 * the token and decides what the session may do). The console only carries
 * the opaque `ofs_` token in an HttpOnly cookie and forwards it to the plane
 * as `Authorization: Session <token>`. It never injects the admin token for a
 * session request.
 */
import { isIP } from 'node:net'

export const SESSION_TOKEN = /^ofs_[0-9a-f]{64}$/
/** Cookie for HTTPS origins. The `__Host-` prefix pins it to this exact host
 *  (no Domain), Path=/ and Secure. */
export const SECURE_COOKIE = '__Host-of_session'
/** Development fallback for plain-HTTP loopback origins only. */
export const LOCAL_COOKIE = 'of_session'
export const SIGN_IN_PATH = '/api/v1/auth/sign-in'
export const SIGN_OUT_PATH = '/api/v1/auth/sign-out'
export const SESSION_PATH = '/api/v1/auth/session'
export const AUTH_STATE_PATH = '/console-auth/state'
export const CLIENT_IP_HEADER = 'x-openflare-client-ip'
export const CONSOLE_REQUEST_HEADER = 'x-openflare-console-request'

/** Cookie pairs from a `Cookie` header. Malformed pairs are skipped. */
export function parseCookies(header) {
  const out = new Map()
  for (const part of String(header ?? '').split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (name && !out.has(name)) out.set(name, value)
  }
  return out
}

/** The session token from either cookie name, or null. The secure name wins
 *  when both are present. */
export function readSessionToken(cookieHeader) {
  const cookies = parseCookies(cookieHeader)
  for (const name of [SECURE_COOKIE, LOCAL_COOKIE]) {
    const value = cookies.get(name)
    if (value && SESSION_TOKEN.test(value)) return value
  }
  return null
}

const firstHeader = (value) => (Array.isArray(value) ? value[0] : value)

/** True when the browser reached this console over HTTPS: a TLS socket, or a
 *  trusted reverse proxy that says so. */
export function requestIsSecure(req, trustProxy) {
  if (req.socket?.encrypted) return true
  if (!trustProxy) return false
  const proto = String(firstHeader(req.headers['x-forwarded-proto']) ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase()
  return proto === 'https'
}

/** The request's Host names a loopback address (`localhost`, `*.localhost`,
 *  127.0.0.0/8 or ::1). */
export function isLoopbackHost(hostHeader) {
  const raw = String(firstHeader(hostHeader) ?? '')
    .trim()
    .toLowerCase()
  if (!raw) return false
  let host = raw
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'))
  else if (host.includes(':') && host.indexOf(':') === host.lastIndexOf(':'))
    host = host.slice(0, host.indexOf(':'))
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (isIP(host) === 4) return host.startsWith('127.')
  return host === '::1'
}

/** Which cookie this request may receive: `secure` over HTTPS, `local` over
 *  plain HTTP to a loopback host, or null (sign-in refused: a session cookie
 *  must never travel in cleartext across a network). */
export function cookieMode(req, trustProxy) {
  if (requestIsSecure(req, trustProxy)) return 'secure'
  if (isLoopbackHost(req.headers.host)) return 'local'
  return null
}

export function sessionCookie(mode, token, maxAgeSeconds) {
  const age = Math.max(0, Math.floor(maxAgeSeconds))
  const base = `; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict`
  return mode === 'secure'
    ? `${SECURE_COOKIE}=${token}${base}; Secure`
    : `${LOCAL_COOKIE}=${token}${base}`
}

/** Expire both cookie names. `__Host-` cookies can only be cleared by a
 *  Secure Set-Cookie, so the secure one is only cleared over HTTPS. */
export function clearSessionCookies(mode) {
  const local = `${LOCAL_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`
  return mode === 'secure'
    ? [`${SECURE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure`, local]
    : [local]
}

const unmapped = (ip) => (ip?.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip)

/** The browser's address. Behind a trusted proxy, the last
 *  `X-Forwarded-For` hop is the one that proxy appended itself. */
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = String(firstHeader(req.headers['x-forwarded-for']) ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .at(-1)
    if (forwarded) {
      const bare = forwarded.replace(/^\[|\]$/g, '')
      if (isIP(bare)) return unmapped(bare)
    }
  }
  const remote = unmapped(req.socket?.remoteAddress)
  return remote && isIP(remote) ? remote : ''
}

/** A same-origin path to return to after sign-in, or `/`. Rejects absolute
 *  and protocol-relative URLs, backslashes and control characters. */
export function safeNext(next) {
  if (typeof next !== 'string' || !next.startsWith('/')) return '/'
  if (next.startsWith('//') || next.startsWith('/\\')) return '/'
  // eslint-disable-next-line no-control-regex -- reject control characters
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return '/'
  try {
    const parsed = new URL(next, 'http://console.local')
    if (parsed.origin !== 'http://console.local') return '/'
    if (parsed.pathname === '/sign-in') return '/'
    return parsed.pathname + parsed.search + parsed.hash
  } catch {
    return '/'
  }
}

/** Where a signed-out browser navigation goes. */
export function signInLocation(url) {
  const next = safeNext(url)
  return next === '/' ? '/sign-in' : `/sign-in?next=${encodeURIComponent(next)}`
}

/** Pages a member session may load; everything else redirects to /workspace. */
export function memberPage(path) {
  return path === '/workspace' || path === '/workspace/'
}

/** Requests that need no session: the sign-in page itself and the static
 *  build (the SPA bundle carries no data; every API call is authorized). */
export function publicStatic(path) {
  return (
    path === '/sign-in' ||
    path === '/sign-in/' ||
    path.startsWith('/_nuxt/') ||
    path === '/favicon.ico' ||
    path === '/favicon.svg' ||
    path === '/apple-touch-icon.png' ||
    path === '/robots.txt'
  )
}

export function sendJson(res, status, body, headers = {}) {
  res
    .writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...headers,
    })
    .end(JSON.stringify(body))
}

export function sessionRequired(res, cookies) {
  sendJson(
    res,
    401,
    { data: null, error: { code: 'OF_SESSION_REQUIRED', message: 'sign in to the console' } },
    cookies ? { 'set-cookie': cookies } : {}
  )
}

/** Read a small request body, refusing anything over `limit` bytes. */
export async function readSmallBody(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
