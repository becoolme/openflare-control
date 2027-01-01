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
import { isCloudflareIp } from './cloudflareRanges.mjs'
import { safeNext } from './safeNext.mjs'

export { safeNext }

export const SESSION_TOKEN = /^ofs_[0-9a-f]{64}$/
/** Cookie for HTTPS origins. The `__Host-` prefix pins it to this exact host
 *  (no Domain), Path=/ and Secure. */
export const SECURE_COOKIE = '__Host-of_session'
/** Development fallback for plain-HTTP loopback origins only. */
export const LOCAL_COOKIE = 'of_session'
export const SIGN_IN_PATH = '/api/v1/auth/sign-in'
export const SIGN_OUT_PATH = '/api/v1/auth/sign-out'
export const SESSION_PATH = '/api/v1/auth/session'
/** Second sign-in step: answers with a rotated session token. */
export const VERIFY_PATH = '/api/v1/auth/verify'
/** Confirming an authenticator app also answers with a rotated token. */
export const CONFIRM_PATH = '/api/v1/auth/mfa/totp/confirm'
/** Registering a passkey also answers with a rotated token. */
export const PASSKEY_REGISTER_PATH = '/api/v1/auth/mfa/passkeys'
/** Passwordless sign-in with a discoverable passkey: options, then the
 *  assertion (apps/plane/src/admin/passkeySignIn.ts). */
export const PASSKEY_SIGN_IN_OPTIONS_PATH = '/api/v1/auth/passkey/options'
export const PASSKEY_SIGN_IN_PATH = '/api/v1/auth/passkey/sign-in'
/** The pending passwordless sign-in id the plane binds its challenge to. It
 *  lives in its own short-lived HttpOnly cookie, never in the page, so a
 *  script cannot lift a challenge and answer it elsewhere. */
export const PASSKEY_PENDING_ID = /^ofpp_[0-9a-f]{64}$/
export const SECURE_PASSKEY_COOKIE = '__Host-of_passkey_signin'
export const LOCAL_PASSKEY_COOKIE = 'of_passkey_signin'
/** Paths whose successful answer carries a new session token: the console
 *  swaps the cookie and strips the token from the body. */
export const ROTATING_PATHS = [VERIFY_PATH, CONFIRM_PATH, PASSKEY_REGISTER_PATH]
/** Mirrors the plane's LEGACY_BASIC_HEADER (apps/plane/src/admin/authSessions.ts). */
export const LEGACY_BASIC_HEADER = 'x-openflare-legacy-basic'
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

/** The session token for a request in cookie `mode` (see `cookieMode`), or
 *  null.
 *
 *  - `secure` (and an unclassified request): only `__Host-of_session`. A
 *    plain `of_session` can be planted by a sibling subdomain or over
 *    cleartext ("cookie tossing"), so it is never a fallback here.
 *  - `local` (plain-HTTP loopback): `of_session`. A `__Host-of_session` is
 *    also honoured: browsers only accept and send it for this exact host over
 *    a secure context, so it cannot be tossed either. This keeps a TLS proxy
 *    that forwards a loopback Host (see `cookieMode`) usable. */
export function readSessionToken(cookieHeader, mode) {
  const cookies = parseCookies(cookieHeader)
  const names = mode === 'local' ? [SECURE_COOKIE, LOCAL_COOKIE] : [SECURE_COOKIE]
  for (const name of names) {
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

/** The request's `Origin` as `{ protocol, host }`, `null` when absent, or
 *  `{ protocol: '', host: '' }` when present but unusable (`null`, garbage). */
function requestOrigin(req) {
  const raw = firstHeader(req.headers.origin)
  if (raw == null || raw === '') return null
  try {
    const parsed = new URL(String(raw))
    return { protocol: parsed.protocol, host: parsed.host }
  } catch {
    return { protocol: '', host: '' }
  }
}

/** Which cookie this request may receive: `secure` over HTTPS, `local` over
 *  plain HTTP to a loopback host, or null (sign-in refused: a session cookie
 *  must never travel in cleartext across a network).
 *
 *  The Host header alone is not proof of a loopback browser: a TLS proxy
 *  without CONSOLE_TRUST_PROXY often forwards `Host: localhost`. So an
 *  `https:` Origin always means `secure` (the stricter cookie), and `local`
 *  needs a loopback Host AND, when the request carries an Origin (every
 *  browser sign-in POST does), a loopback `http:` Origin. */
export function cookieMode(req, trustProxy) {
  if (requestIsSecure(req, trustProxy)) return 'secure'
  const origin = requestOrigin(req)
  if (origin?.protocol === 'https:') return 'secure'
  if (!isLoopbackHost(req.headers.host)) return null
  if (origin && !(origin.protocol === 'http:' && isLoopbackHost(origin.host))) return null
  return 'local'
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

/** The pending passwordless sign-in id for a request in cookie `mode`, or
 *  null. Same cookie-tossing rules as `readSessionToken`. */
export function readPasskeyPendingId(cookieHeader, mode) {
  const cookies = parseCookies(cookieHeader)
  const names =
    mode === 'local' ? [SECURE_PASSKEY_COOKIE, LOCAL_PASSKEY_COOKIE] : [SECURE_PASSKEY_COOKIE]
  for (const name of names) {
    const value = cookies.get(name)
    if (value && PASSKEY_PENDING_ID.test(value)) return value
  }
  return null
}

export function passkeyPendingCookie(mode, pendingId, maxAgeSeconds) {
  const age = Math.max(0, Math.floor(maxAgeSeconds))
  const base = `; Path=/; Max-Age=${age}; HttpOnly; SameSite=Strict`
  return mode === 'secure'
    ? `${SECURE_PASSKEY_COOKIE}=${pendingId}${base}; Secure`
    : `${LOCAL_PASSKEY_COOKIE}=${pendingId}${base}`
}

export function clearPasskeyPendingCookies(mode) {
  const local = `${LOCAL_PASSKEY_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`
  return mode === 'secure'
    ? [`${SECURE_PASSKEY_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure`, local]
    : [local]
}

const unmapped = (ip) => (ip?.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip)

/** The browser's address. Behind a trusted proxy, the last
 *  `X-Forwarded-For` hop is the one that proxy appended itself.
 *
 *  Cloudflare in front of that proxy: the last hop is then a Cloudflare
 *  edge address, and Cloudflare itself sets `CF-Connecting-IP` to the
 *  visitor address (overwriting any client-supplied copy). That header
 *  is only believable when the last hop really is inside Cloudflare's
 *  published ranges - a direct caller can put anything in the header.
 *  When the range check passes we take the visitor address from the
 *  header; otherwise we keep the last-hop behavior above. If the range
 *  list goes stale, the check simply stops matching and we fall back to
 *  recording the edge hop - degraded precision, never spoofability. */
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = String(firstHeader(req.headers['x-forwarded-for']) ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .at(-1)
    if (forwarded) {
      const bare = forwarded.replace(/^\[|\]$/g, '')
      if (isIP(bare)) {
        const lastHop = unmapped(bare)
        const cfHeader = unmapped(
          String(firstHeader(req.headers['cf-connecting-ip']) ?? '')
            .trim()
            .replace(/^\[|\]$/g, '')
        )
        if (cfHeader && isIP(cfHeader) && isCloudflareIp(lastHop)) return cfHeader
        return lastHop
      }
    }
  }
  const remote = unmapped(req.socket?.remoteAddress)
  return remote && isIP(remote) ? remote : ''
}

/** A request path as the plane's router will see it: percent-decoded, with
 *  repeated slashes collapsed and no trailing slash, lower-cased. Used to
 *  recognize the console's own auth routes however the path is spelled
 *  (`/api/v1/auth/sign%2Din` is routed to sign-in by the plane). Returns
 *  null when the path cannot be decoded. */
export function canonicalPath(pathname) {
  let decoded
  try {
    decoded = decodeURIComponent(String(pathname))
  } catch {
    return null
  }
  const collapsed = decoded.replace(/\/+/g, '/')
  return (collapsed.length > 1 ? collapsed.replace(/\/$/, '') : collapsed).toLowerCase()
}

/** Any path in the account-link namespace (`/invite…`, `/reset-password…`),
 *  however it is spelled: percent-encoding and repeated slashes are decoded
 *  for the test (`/%69nvite/<token>` is still an invite link once a browser
 *  or router decodes it). Unlike accountLinkPage this also matches malformed
 *  extra segments, which can still embed a one-time token. */
export function accountLinkBearerPath(path) {
  const raw = String(path)
  return /^\/(?:invite|reset-password)(?:\/|$)/i.test(canonicalPath(raw) ?? raw)
}

/** Where a signed-out browser navigation goes. An account-link path never
 *  becomes a `next` target: copying its one-time token into a second URL
 *  would spread the very secret the page's no-referrer policy protects. Both
 *  the raw spelling and the target safeNext normalizes it to are tested, as
 *  dot segments (`/x/../invite/<token>`) collapse into the namespace. */
export function signInLocation(url) {
  const next = safeNext(url)
  if (accountLinkBearerPath(String(url).split('?')[0]) || accountLinkBearerPath(next.split('?')[0]))
    return '/sign-in'
  return next === '/' ? '/sign-in' : `/sign-in?next=${encodeURIComponent(next)}`
}

/** Pages a member session may load; everything else redirects to /workspace. */
export function memberPage(path) {
  return path === '/workspace' || path === '/workspace/'
}

/** Account routes the plane serves without a session: first-run setup,
 *  invitations and password reset links, whose request body carries the
 *  one-time token (apps/plane/src/admin/accountLinks.ts PUBLIC_ROUTES). The
 *  console relays exactly these `METHOD path` pairs, on their canonical path,
 *  without the browser's cookie. */
export const PUBLIC_ACCOUNT_ROUTES = new Set([
  'GET /api/v1/setup',
  'POST /api/v1/setup/verify',
  'POST /api/v1/setup/complete',
  'POST /api/v1/invites/inspect',
  'POST /api/v1/invites/accept',
  'POST /api/v1/auth/password-reset',
  'POST /api/v1/auth/password-reset/complete',
])

/** The canonical path of a public account route for this request, or null. */
export function publicAccountRoute(method, pathname) {
  const canonical = canonicalPath(pathname)
  if (canonical === null) return null
  return PUBLIC_ACCOUNT_ROUTES.has(`${String(method ?? 'GET').toUpperCase()} ${canonical}`)
    ? canonical
    : null
}

/** POST account routes whose body carries a password or a one-time token
 *  (the setup token, an invitation or a reset link). Like sign-in, the
 *  console refuses them over cleartext HTTP to a non-loopback host. */
export const SECRET_ACCOUNT_ROUTES = new Set([
  'POST /api/v1/setup/verify',
  'POST /api/v1/setup/complete',
  'POST /api/v1/invites/inspect',
  'POST /api/v1/invites/accept',
  'POST /api/v1/auth/password-reset/complete',
])

/** The single-segment pages emailed links point at (`/invite/<token>`,
 *  `/reset-password/<token>`). They hold no data until the token is used.
 *  Any token spelling passes, so a malformed or truncated link renders the
 *  page's own invalid-link message instead of bouncing through sign-in;
 *  extra segments do not (they are not a page). */
export function accountLinkPage(path) {
  const raw = String(path)
  return /^\/(?:invite|reset-password)\/[^/?#]+\/?$/.test(canonicalPath(raw) ?? raw)
}

/** Requests that need no session: the sign-in and account pages and the
 *  static build (the SPA bundle carries no data; every API call is
 *  authorized). */
export function publicStatic(path) {
  return (
    path === '/sign-in' ||
    path === '/sign-in/' ||
    path === '/setup' ||
    path === '/setup/' ||
    path === '/forgot-password' ||
    path === '/forgot-password/' ||
    accountLinkPage(path) ||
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
