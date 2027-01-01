/**
 * Console service: serves the generated Nuxt SPA and proxies the plane's APIs
 * on the same origin. The admin token stays server-side; the browser never
 * receives it.
 *
 *   PLANE_URL=http://plane:8787 PLANE_ADMIN_TOKEN=... node server/main.mjs
 *
 * Browsers sign in on /sign-in. The plane verifies the password and issues a
 * session; the console keeps the session token in an HttpOnly cookie and
 * forwards it as `Authorization: Session <token>`, so a session request only
 * ever carries the signed-in principal's own permissions. The admin password
 * (CONSOLE_AUTH_PASSWORD) is read by the plane, not here.
 *
 * CONSOLE_LEGACY_BASIC_AUTH=true keeps the deprecated HTTP Basic gate
 * (admin:CONSOLE_AUTH_PASSWORD, with the admin token injected for every
 * request) for one release. It is refused for an admin with a second factor:
 * Basic cannot carry one, so the plane turns the relayed login away.
 *
 * M9: `<NAME>_FILE` takes precedence over `<NAME>` (Docker Compose secrets),
 * keeping the values out of the container environment.
 */
import { existsSync, readFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startCloudflareRangeSync } from './cloudflareRanges.mjs'
import { createProxy } from './proxy.mjs'
import {
  createExtensionRoute,
  extensionRouteTarget,
  sendExtensionBasicModeRefused,
} from './extensionRoute.mjs'
import { basicAuthAddress, createFailureLimiter } from './basicAuthLimiter.mjs'
import { githubAppCallbackRelay, sendGitHubAppRelayPage } from './githubAppRelay.mjs'
import { proxyTarget } from './proxyPath.mjs'
import { updateTarget } from './updatePath.mjs'
import { readBoundedResponseJson } from './httpResponse.mjs'
import { runPreUpgradeBackup as runPreUpgradeBackupRequest } from './preUpgradeBackup.mjs'
import { createBearerTokenMatcher } from './adminToken.mjs'
import { createStaticFiles } from './staticFiles.mjs'
import {
  STRICT_TRANSPORT_SECURITY,
  collectInlineScriptHashes,
  contentSecurityPolicy,
} from './securityHeaders.mjs'
import {
  AUTH_STATE_PATH,
  CLIENT_IP_HEADER,
  LEGACY_BASIC_HEADER,
  PASSKEY_PENDING_ID,
  PASSKEY_SIGN_IN_OPTIONS_PATH,
  PASSKEY_SIGN_IN_PATH,
  SESSION_PATH,
  SIGN_IN_PATH,
  SIGN_OUT_PATH,
  ROTATING_PATHS,
  SECRET_ACCOUNT_ROUTES,
  VERIFY_PATH,
  accountLinkBearerPath,
  canonicalPath,
  clearPasskeyPendingCookies,
  clearSessionCookies,
  clientIp,
  cookieMode,
  memberPage,
  passkeyPendingCookie,
  publicAccountRoute,
  publicStatic,
  readPasskeyPendingId,
  readSessionToken,
  readSmallBody,
  requestIsSecure,
  sendJson,
  sessionCookie,
  sessionRequired,
  signInLocation,
} from './session.mjs'

// Mirrors the plane's CLI_AUTH_EXCHANGE_PATH and CLI_AUTH_REGISTER_PATH
// (apps/plane/src/admin/cliAuth.ts).
const CLI_AUTH_EXCHANGE_PATH = '/api/v1/cli-auth/exchange'
const CLI_AUTH_REGISTER_PATH = '/api/v1/cli-auth/requests'
// Mirrors the plane's step-up header and the updater proxy hooks bound to the
// installation.* actions (apps/plane/src/admin/installationUpdate.ts).
const STEP_UP_HEADER = 'x-openflare-step-up'
const STEP_UP_TOKEN = /^ofsu_[0-9a-f]{64}$/
const UPDATE_STEP_UP_PATHS = Object.freeze({
  '/v1/update': '/api/v1/system/update/start',
  '/v1/update-channel': '/api/v1/system/update/channel',
  '/v1/edge-mode': '/api/v1/system/update/edge-mode',
  '/v1/scale-zero': '/api/v1/system/update/scale-zero',
  '/v1/extensions/install': '/api/v1/system/update/extensions/install',
  '/v1/extensions/upgrade': '/api/v1/system/update/extensions/upgrade',
  '/v1/extensions/remove': '/api/v1/system/update/extensions/remove',
})

const here = fileURLToPath(new URL('.', import.meta.url))
const built = resolve(here, '../public')
const generated = resolve(here, '../.output/public')
const publicDir = process.env.CONSOLE_PUBLIC_DIR ?? (existsSync(built) ? built : generated)
/** Applied to every response (SPA shell, static assets, proxied plane and
 *  updater APIs, and console-generated errors) so another origin cannot
 *  frame the console for UI redress, the browser never sniffs a static
 *  file into an active content type, and even a script-execution flaw in
 *  the SPA is contained by the policy (see ./securityHeaders.mjs). The
 *  console has no cross-origin embedding requirement. The policy hashes
 *  the inline scripts of the built SPA in `publicDir` as it stands at
 *  startup — replacing the built files without restarting the console
 *  leaves their hashes stale and the shell's inline scripts blocked.
 *  Proxied JSON/download responses are unaffected by the policy (it only
 *  governs documents), and a proxied document that sets its own policy
 *  (the plane's authorize page) keeps it: the proxy's `writeHead` headers
 *  win over this preset. */
const SECURITY_HEADERS = {
  'x-frame-options': 'DENY',
  'content-security-policy': contentSecurityPolicy(collectInlineScriptHashes(publicDir)),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
}
const { safePath, sendFile } = createStaticFiles(publicDir)
const port = Number(process.env.PORT ?? 8788)
const planeUrl = (process.env.PLANE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
const secret = (name) => {
  const file = process.env[`${name}_FILE`]
  if (file) {
    const value = readFileSync(file, 'utf8').trim()
    if (!value) throw new Error(`${name}_FILE is empty`)
    return value
  }
  return process.env[name] ?? ''
}
const adminToken = secret('PLANE_ADMIN_TOKEN')
if (!adminToken) throw new Error('PLANE_ADMIN_TOKEN is required')
const matchesAdminBearer = createBearerTokenMatcher(adminToken)
// Optional updater sidecar credential. Unlike the required console secrets,
// an empty/missing updater secret must not stop the console: deployments that
// did not opt into the `update` compose profile simply show in-panel update
// as unavailable.
const optionalSecret = (name) => {
  try {
    return secret(name)
  } catch {
    return ''
  }
}
const updaterUrl = (process.env.OPENFLARE_UPDATER_URL ?? '').replace(/\/$/, '')
const updaterToken = optionalSecret('OPENFLARE_UPDATER_TOKEN')
const flag = (name) => /^(1|true|yes|on)$/i.test(process.env[name] ?? '')
// Deprecated: the pre-session HTTP Basic gate. The admin proxy injects the
// admin credential for ANY caller that passes it, so it must never serve an
// unauthenticated request. /console-healthz stays open for liveness probes.
const legacyBasicAuth = flag('CONSOLE_LEGACY_BASIC_AUTH')
// Honor X-Forwarded-Proto / X-Forwarded-For from the reverse proxy in front
// of the console (TLS edge). Leave unset when browsers reach it directly.
const trustProxy = flag('CONSOLE_TRUST_PROXY')
let expectedAuth = null
if (legacyBasicAuth) {
  const authPassword = secret('CONSOLE_AUTH_PASSWORD')
  if (!authPassword) throw new Error('CONSOLE_AUTH_PASSWORD is required')
  if (authPassword.length < 16) {
    throw new Error('CONSOLE_AUTH_PASSWORD must be at least 16 characters')
  }
  expectedAuth = Buffer.from(`Basic ${Buffer.from(`admin:${authPassword}`).toString('base64')}`)
  console.warn(
    '[openflare-console] CONSOLE_LEGACY_BASIC_AUTH is deprecated and will be removed; unset it to sign in with console sessions'
  )
}
const wantsAuth = (req) => {
  const got = Buffer.from(req.headers.authorization ?? '')
  return got.length !== expectedAuth.length || !timingSafeEqual(got, expectedAuth)
}

/**
 * Legacy Basic compares the admin password in this process, so failed guesses
 * never reach the plane's sign-in limiter. Count them per client address with
 * backoff, answer 429 (Retry-After) while locked, and report each counted
 * failure to the plane's audit log. The report is fire-and-forget and capped
 * per minute: a flood must not turn failed guesses into an audit write flood.
 */
const basicFailures = createFailureLimiter()
const BASIC_AUDIT_PER_MINUTE = 300
const BASIC_AUDIT_MAX_IN_FLIGHT = 32
let basicAuditWindowStart = 0
let basicAuditUsed = 0
let basicAuditInFlight = 0
const takeBasicAuditBudget = (now = Date.now()) => {
  if (now - basicAuditWindowStart >= 60_000) {
    basicAuditWindowStart = now
    basicAuditUsed = 0
  }
  basicAuditUsed += 1
  return basicAuditUsed <= BASIC_AUDIT_PER_MINUTE
}
const reportBasicAuthFailure = (ip, lockedForSeconds) => {
  if (!takeBasicAuditBudget() || basicAuditInFlight >= BASIC_AUDIT_MAX_IN_FLIGHT) return
  const payload = JSON.stringify({
    action: 'console.login.failed',
    outcome: 'failed',
    actorId: 'admin',
    ...(ip ? { sourceIp: ip } : {}),
    details: {
      reason: 'invalid_credentials',
      ...(lockedForSeconds ? { lockedForSeconds } : {}),
    },
  })
  basicAuditInFlight += 1
  fetch(`${planeUrl}/api/v1/audit-events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: payload,
    signal: AbortSignal.timeout(2_000),
  })
    .then((response) => response.body?.cancel())
    .catch((error) =>
      console.error(
        '[openflare-console] basic-auth audit report failed:',
        error instanceof Error ? error.message : error
      )
    )
    .finally(() => {
      basicAuditInFlight -= 1
    })
}
const sendBasicRateLimited = (res, retryAfter) => {
  res
    .writeHead(429, { 'content-type': 'text/plain', 'retry-after': String(retryAfter) })
    .end('too many failed sign-in attempts; try again later')
}

const sendSecondFactorRequired = (res) =>
  sendJson(res, 403, {
    data: null,
    error: {
      code: 'OF_SECOND_FACTOR_REQUIRED',
      message: 'finish signing in with your second factor',
    },
  })

/** Legacy Basic mode: is the admin still allowed in without a second
 *  factor? Answers the request itself (401/503) when not. */
async function legacyAdminPermitted(res) {
  let response
  try {
    response = await fetch(planeUrl + SESSION_PATH, {
      headers: { authorization: `Bearer ${adminToken}`, [LEGACY_BASIC_HEADER]: 'admin' },
      redirect: 'manual',
    })
    await response.body?.cancel()
  } catch {
    response = null
  }
  if (response?.ok) return true
  if (response?.status === 401) {
    res
      .writeHead(401, {
        'content-type': 'text/plain',
        'www-authenticate': 'Basic realm="openflare-console"',
      })
      .end(
        'Basic sign-in is disabled for an admin with a second factor; unset CONSOLE_LEGACY_BASIC_AUTH and sign in through the console'
      )
    return false
  }
  res.writeHead(503, { 'content-type': 'text/plain' }).end('identity service unavailable')
  return false
}

// `safePath` / `sendFile` (static SPA delivery) live in ./staticFiles.mjs.

// Every admin-token request in legacy Basic mode tells the plane it relays a
// Basic browser login, so the plane can refuse it once the admin enrolled a
// second factor.
const proxy = createProxy({
  planeUrl,
  adminToken,
  extraHeaders: { [LEGACY_BASIC_HEADER]: 'admin' },
  trustProxy,
})
const scopedProxy = createProxy({ planeUrl, forwardAuthorization: true, trustProxy })

// Basic-auth browsers resend credentials cross-site. A custom header is not
// something a simple cross-site form can add, so every ambient-privileged
// mutation through the console must explicitly mark itself as console-issued.
const hasConsoleRequestHeader = (req) => req.headers['x-openflare-console-request'] === '1'
const mutationMethod = (req) => !['GET', 'HEAD'].includes((req.method ?? 'GET').toUpperCase())
const sendCsrfRequired = (res) => {
  res.writeHead(403, { 'content-type': 'application/json' }).end(
    JSON.stringify({
      error: { code: 'CSRF_REQUIRED', message: 'missing console request header' },
    })
  )
}
const serveExtension = createExtensionRoute({
  planeUrl,
  adminToken,
  sendJson,
  sessionRequired,
  sendCsrfRequired,
  signInLocation,
  clearSessionCookies,
  hasConsoleRequestHeader,
  mutationMethod,
})
// A password or one-time token must not cross a network in cleartext: the
// same floor as the session cookie (cookieMode null).
const sendInsecureOrigin = (res, action) =>
  sendJson(res, 400, {
    data: null,
    error: {
      code: 'OF_CONSOLE_INSECURE_ORIGIN',
      message: `${action} needs HTTPS. Serve the console behind TLS (set CONSOLE_TRUST_PROXY=true when a reverse proxy terminates it) or open it on localhost.`,
    },
  })

const updateProxy =
  updaterUrl && updaterToken
    ? createProxy({
        planeUrl: updaterUrl,
        adminToken: updaterToken,
        unavailableCode: 'UPDATER_UNAVAILABLE',
        unavailableMessage:
          'updater service is unavailable; enable the update compose profile and recreate the deployment',
      })
    : null
// Whether the update profile was opted into, not merely whether a URL and
// token exist: the all-in-one compose file defaults both for every install
// (so enabling the profile needs no second edit), which would otherwise
// report "configured" on loopback installs where the sidecar never runs.
// Compose passes the installer's `OPENFLARE_ENABLE_UPDATER` switch and the
// manual `COMPOSE_PROFILES` opt-in through; either one naming the updater
// counts. A deployment that sets neither (a direct `node server/main.mjs`
// run) keeps the old meaning: URL plus token present is the opt-in. The
// shell and the Settings page's first load skip `/api/update/*` when this
// is false; explicit API calls still get the honest 503/502 below.
const updaterEnableFlag = (process.env.OPENFLARE_ENABLE_UPDATER ?? '').trim()
const updaterProfiles = (process.env.COMPOSE_PROFILES ?? '')
  .split(',')
  .map((profile) => profile.trim().toLowerCase())
const updaterOptedIn =
  updaterEnableFlag === '' && updaterProfiles.every((profile) => profile === '')
    ? true
    : /^(1|true|yes|on)$/i.test(updaterEnableFlag) || updaterProfiles.includes('update')
const updaterConfigured = Boolean(updateProxy) && updaterOptedIn

const runPreUpgradeBackup = () => runPreUpgradeBackupRequest({ planeUrl, adminToken })

/**
 * Ask the plane to enforce the step-up policy of an updater mutation before
 * the pre-upgrade backup or the updater runs. The console proxy is not a
 * plane route, so the plane exposes one hook per action; it answers 403
 * `OF_STEP_UP_REQUIRED` (relayed unchanged so the console UI can confirm and
 * retry) unless the session proved a second factor within the grace window or
 * carries a single-use token bound to this session, action and hook path.
 * Returns false when the mutation must not proceed.
 */
async function authorizeUpdateStepUp(req, res, sessionToken, stepUpPath) {
  if (!sessionToken) {
    // Deprecated Basic mode: the plane refuses such a login as soon as the
    // admin holds a second factor, and a factor is what a step-up proves.
    return true
  }
  const stepUp = req.headers[STEP_UP_HEADER]
  let upstream
  try {
    upstream = await fetch(planeUrl + stepUpPath, {
      method: 'POST',
      headers: {
        authorization: `Session ${sessionToken}`,
        'x-openflare-console-request': '1',
        ...(typeof stepUp === 'string' && STEP_UP_TOKEN.test(stepUp)
          ? { [STEP_UP_HEADER]: stepUp }
          : {}),
      },
      redirect: 'manual',
    })
  } catch {
    sendJson(res, 503, {
      data: null,
      error: { code: 'PLANE_UNAVAILABLE', message: 'the control plane is unreachable' },
    })
    return false
  }
  if (upstream.ok) {
    await upstream.body?.cancel()
    return true
  }
  const result = await readBoundedResponseJson(upstream, 64 * 1024, 'step-up response').catch(
    () => null
  )
  if (!result) {
    sendJson(res, 502, {
      data: null,
      error: {
        code: 'PLANE_UNAVAILABLE',
        message: 'the control plane returned an invalid response',
      },
    })
    return false
  }
  sendJson(res, upstream.status, result)
  return false
}

async function serveUpdate(req, res, update, sessionToken) {
  // The update target itself still requires exact release confirmation
  // server-side; the custom header keeps the proxied mutation non-ambient.
  if (update.mutation && !hasConsoleRequestHeader(req)) {
    sendCsrfRequired(res)
    return
  }
  if (!updateProxy) {
    res.writeHead(503, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        error: {
          code: 'UPDATE_UNAVAILABLE',
          message:
            'in-panel update is not configured; enable the update compose profile and OPENFLARE_UPDATER_TOKEN',
        },
      })
    )
    return
  }
  const stepUpPath = UPDATE_STEP_UP_PATHS[update.upstream]
  if (stepUpPath) {
    // A channel, edge-mode, scale-zero or whole-installation update mutation
    // is a step-up action. Check it before any backup work or updater call.
    if (!(await authorizeUpdateStepUp(req, res, sessionToken, stepUpPath))) return
    delete req.headers[STEP_UP_HEADER]
  }
  if (update.upstream === '/v1/update') {
    const backup = await runPreUpgradeBackup()
    if (!backup.ok) {
      res.writeHead(409, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          error: {
            code: 'PRE_UPGRADE_BACKUP_FAILED',
            message: `${backup.error} — the update was NOT started. Resolve the backup failure first, or update through the updater API directly accepting the risk.`,
          },
        })
      )
      return
    }
  }
  await updateProxy(req, res, update.upstream)
}

function serveSpa(req, res, url) {
  // Account-link URLs carry a one-time token: the page must never pass it on
  // as a Referer, to the plane or to any other origin.
  if (accountLinkBearerPath(new URL(url, 'http://console.local').pathname))
    res.setHeader('referrer-policy', 'no-referrer')
  const file = safePath(url)
  if (file && sendFile(req, res, file)) return
  // SPA fallback (Nuxt generate emits 200.html for client routes).
  if (sendFile(req, res, join(publicDir, '200.html'), 200)) return
  if (sendFile(req, res, join(publicDir, 'index.html'), 200)) return
  res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
}

/** The session's principal, asked of the plane: `{ principal, pending }`
 *  (`pending`: password-only, the second factor is still owed), or
 *  `{ status }` when the session is not usable. */
async function sessionPrincipal(token) {
  try {
    const response = await fetch(planeUrl + SESSION_PATH, {
      headers: { authorization: `Session ${token}` },
      redirect: 'manual',
    })
    if (!response.ok) {
      await response.body?.cancel()
      return { status: response.status }
    }
    const body = await readBoundedResponseJson(response, 64 * 1024, 'session response')
    const principal = body?.data?.principal
    return principal
      ? { principal, pending: body?.data?.secondFactorRequired === true }
      : { status: 502 }
  } catch {
    return { status: 502 }
  }
}

/** POST /api/v1/auth/sign-in: the plane checks the credentials (the console
 *  relays the browser's address so the plane can rate-limit it); the token
 *  goes into the cookie and never into the response body. */
let warnedUntrustedTls = false
async function signIn(req, res) {
  const mode = signInMode(req, res)
  if (!mode) return
  const body = await readSmallBody(req, 8 * 1024)
  if (!body) return sendSignInTooLarge(res)
  const relayed = await relaySignIn(req, SIGN_IN_PATH, body)
  if (!relayed) return sendPlaneUnavailable(res)
  return finishSignIn(req, res, mode, relayed)
}

/** The cookie mode a sign-in may use (see `cookieMode`), after the CSRF
 *  header check; null once a refusal has been sent. */
function signInMode(req, res) {
  if (!hasConsoleRequestHeader(req)) {
    sendCsrfRequired(res)
    return null
  }
  const mode = cookieMode(req, trustProxy)
  if (mode === 'secure' && !requestIsSecure(req, trustProxy) && !warnedUntrustedTls) {
    warnedUntrustedTls = true
    console.warn(
      '[openflare-console] sign-in arrived from an https: origin over plain HTTP; set CONSOLE_TRUST_PROXY=true when a reverse proxy terminates TLS'
    )
  }
  if (!mode) sendInsecureOrigin(res, 'Console sign-in')
  return mode
}

const sendSignInTooLarge = (res, headers = {}) =>
  sendJson(
    res,
    413,
    {
      data: null,
      error: { code: 'OF_REQUEST_TOO_LARGE', message: 'sign-in request is too large' },
    },
    headers
  )

const sendPlaneUnavailable = (res, headers = {}) =>
  sendJson(
    res,
    502,
    {
      data: null,
      error: { code: 'PLANE_UNAVAILABLE', message: 'the control plane is unreachable' },
    },
    headers
  )

/** POST `body` to a plane sign-in route with the admin token and the
 *  browser's address: `{ upstream, result }`, or null when the plane is
 *  unreachable. */
async function relaySignIn(req, path, body) {
  let upstream
  try {
    upstream = await fetch(planeUrl + path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminToken}`,
        'content-type': 'application/json',
        [CLIENT_IP_HEADER]: clientIp(req, trustProxy),
        'user-agent': String(req.headers['user-agent'] ?? '').slice(0, 256),
      },
      body,
      redirect: 'manual',
    })
  } catch {
    return null
  }
  const result = await readBoundedResponseJson(upstream, 64 * 1024, 'sign-in response').catch(
    () => null
  )
  return { upstream, result }
}

/** Answer a relayed sign-in: the plane's refusal as is, or the new session
 *  in the cookie with the token stripped from the body. `cookies` are sent
 *  with every answer (passwordless sign-in clears its pending cookie). */
async function finishSignIn(req, res, mode, { upstream, result }, cookies = []) {
  const always = cookies.length ? { 'set-cookie': cookies } : {}
  if (upstream.status !== 201 || !result?.data?.token) {
    const retryAfter = upstream.headers.get('retry-after')
    return sendJson(
      res,
      upstream.status === 201 ? 502 : upstream.status,
      result ?? { data: null, error: { code: 'OF_SIGN_IN_FAILED', message: 'sign-in failed' } },
      { ...always, ...(retryAfter ? { 'retry-after': retryAfter } : {}) }
    )
  }
  const { token, principal, session, secondFactorRequired, secondFactorMethods } = result.data
  // Signing in again from the same browser ends the session it replaces.
  // Only issue the new cookie once the plane confirms that replacement:
  // when it does not, keep the previous cookie so the user can retry, and
  // revoke the just-issued token (never sent to the browser) best-effort.
  const previous = readSessionToken(req.headers.cookie, mode)
  if (previous && previous !== token && !(await revokeSessionOnPlane(previous))) {
    console.warn(
      '[openflare-console] sign-in did not replace the previous session; the plane did not confirm its revocation'
    )
    await revokeSessionOnPlane(token)
    return sendJson(
      res,
      502,
      {
        data: null,
        error: {
          code: 'OF_SIGN_IN_FAILED',
          message: 'the control plane did not confirm the previous session ended; retry signing in',
        },
      },
      always
    )
  }
  const maxAge = (Date.parse(session?.expiresAt ?? '') - Date.now()) / 1000
  sendJson(
    res,
    201,
    {
      data: {
        principal,
        session,
        secondFactorRequired: secondFactorRequired === true,
        secondFactorMethods: Array.isArray(secondFactorMethods)
          ? secondFactorMethods.filter((m) => typeof m === 'string')
          : [],
      },
    },
    {
      // A secure sign-in also retires a leftover plain-HTTP development cookie.
      'set-cookie': [
        sessionCookie(mode, token, Number.isFinite(maxAge) ? maxAge : 0),
        ...(mode === 'secure' ? clearSessionCookies('local') : []),
        ...cookies,
      ],
    }
  )
}

/** POST /api/v1/auth/passkey/options: usernameless WebAuthn options for a
 *  passwordless sign-in. The plane's pending id goes into a short-lived
 *  HttpOnly cookie and is stripped from the body. */
async function passkeySignInOptions(req, res) {
  const mode = signInMode(req, res)
  if (!mode) return
  if (!(await readSmallBody(req, 1024))) return sendSignInTooLarge(res)
  const relayed = await relaySignIn(req, PASSKEY_SIGN_IN_OPTIONS_PATH, '{}')
  if (!relayed) return sendPlaneUnavailable(res)
  const { upstream, result } = relayed
  const data = result?.data
  if (upstream.status !== 200 || !PASSKEY_PENDING_ID.test(String(data?.pendingId ?? ''))) {
    const retryAfter = upstream.headers.get('retry-after')
    return sendJson(
      res,
      upstream.status === 200 ? 502 : upstream.status,
      result ?? {
        data: null,
        error: { code: 'OF_PASSKEY_SIGN_IN_FAILED', message: 'passkey sign-in failed' },
      },
      retryAfter ? { 'retry-after': retryAfter } : {}
    )
  }
  const maxAge = (Date.parse(data.expiresAt ?? '') - Date.now()) / 1000
  sendJson(
    res,
    200,
    { data: { options: data.options, expiresAt: data.expiresAt } },
    {
      'set-cookie': [
        passkeyPendingCookie(mode, data.pendingId, Number.isFinite(maxAge) ? maxAge : 0),
      ],
    }
  )
}

/** POST /api/v1/auth/passkey/sign-in: the browser's assertion, answered with
 *  the pending id from the cookie. The challenge is spent whatever the
 *  outcome, so the pending cookie is cleared on every answer. */
async function passkeySignIn(req, res) {
  const mode = signInMode(req, res)
  if (!mode) return
  const clear = clearPasskeyPendingCookies(mode)
  const raw = await readSmallBody(req, 16 * 1024)
  if (!raw) return sendSignInTooLarge(res, { 'set-cookie': clear })
  let parsed
  try {
    parsed = JSON.parse(String(raw))
  } catch {
    parsed = null
  }
  const assertion = parsed && typeof parsed === 'object' ? parsed.response : null
  if (!assertion || typeof assertion !== 'object' || Array.isArray(assertion)) {
    return sendJson(
      res,
      400,
      {
        data: null,
        error: { code: 'OF_INVALID_REQUEST', message: 'send the passkey assertion as `response`' },
      },
      { 'set-cookie': clear }
    )
  }
  const pendingId = readPasskeyPendingId(req.headers.cookie, mode)
  if (!pendingId) {
    return sendJson(
      res,
      401,
      {
        data: null,
        error: {
          code: 'OF_PASSKEY_SIGN_IN_EXPIRED',
          message: 'The passkey sign-in expired or was already used; start again',
        },
      },
      { 'set-cookie': clear }
    )
  }
  const relayed = await relaySignIn(
    req,
    PASSKEY_SIGN_IN_PATH,
    JSON.stringify({ pendingId, response: assertion })
  )
  if (!relayed) return sendPlaneUnavailable(res, { 'set-cookie': clear })
  return finishSignIn(req, res, mode, relayed, clear)
}

/** First-run setup, invitations and password reset links (see
 *  PUBLIC_ACCOUNT_ROUTES): the plane serves them without a session. Relayed
 *  like sign-in, with the admin token, which the plane ignores on these routes
 *  except to trust the relayed browser address for its per-address limits.
 *  The browser's cookie and credentials are not forwarded; the answer passes
 *  through with its status and Retry-After. Routes whose body carries a
 *  password or a one-time token (SECRET_ACCOUNT_ROUTES) get sign-in's
 *  cleartext floor. */
async function relayAccountRoute(req, res, path) {
  const method = (req.method ?? 'GET').toUpperCase()
  let body
  if (method !== 'GET') {
    if (!hasConsoleRequestHeader(req)) return sendCsrfRequired(res)
    if (SECRET_ACCOUNT_ROUTES.has(`${method} ${path}`) && !cookieMode(req, trustProxy))
      return sendInsecureOrigin(res, 'Console account links')
    body = await readSmallBody(req, 16 * 1024)
    if (!body) {
      return sendJson(res, 413, {
        data: null,
        error: { code: 'OF_REQUEST_TOO_LARGE', message: 'request is too large' },
      })
    }
  }
  let upstream
  try {
    upstream = await fetch(planeUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${adminToken}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        [CLIENT_IP_HEADER]: clientIp(req, trustProxy),
        'user-agent': String(req.headers['user-agent'] ?? '').slice(0, 256),
      },
      body,
      redirect: 'manual',
    })
  } catch {
    return sendJson(res, 502, {
      data: null,
      error: { code: 'PLANE_UNAVAILABLE', message: 'the control plane is unreachable' },
    })
  }
  const result = await readBoundedResponseJson(upstream, 64 * 1024, 'account response').catch(
    // ignore: an unreadable answer is reported as an unavailable plane below
    () => null
  )
  const retryAfter = upstream.headers.get('retry-after')
  return sendJson(
    res,
    result ? upstream.status : 502,
    result ?? {
      data: null,
      error: { code: 'PLANE_UNAVAILABLE', message: 'the control plane did not answer' },
    },
    { 'cache-control': 'no-store', ...(retryAfter ? { 'retry-after': retryAfter } : {}) }
  )
}

/** POST /api/v1/auth/verify (the second sign-in step, or a step-up), POST
 *  /api/v1/auth/mfa/totp/confirm (enrolling an authenticator app) and POST
 *  /api/v1/auth/mfa/passkeys (registering a passkey). The plane checks the
 *  proof and replaces the session with a new one; the console swaps the
 *  cookie, and the new token never reaches the page. WebAuthn responses are
 *  larger than a code, hence the 16 KiB bound (the plane's own limit). */
async function rotateSession(req, res, path) {
  if (!hasConsoleRequestHeader(req)) return sendCsrfRequired(res)
  const mode = cookieMode(req, trustProxy)
  const token = mode ? readSessionToken(req.headers.cookie, mode) : null
  if (!token) return sessionRequired(res)
  const body = await readSmallBody(req, 16 * 1024)
  if (!body) {
    return sendJson(res, 413, {
      data: null,
      error: { code: 'OF_REQUEST_TOO_LARGE', message: 'verification request is too large' },
    })
  }
  // Enrolling a factor next to an existing one can itself need a step-up;
  // an `always` confirmation comes back as a single-use token the page
  // sends with the retried request.
  const stepUp = req.headers['x-openflare-step-up']
  let upstream
  try {
    upstream = await fetch(planeUrl + path, {
      method: 'POST',
      headers: {
        authorization: `Session ${token}`,
        'content-type': 'application/json',
        'x-openflare-console-request': '1',
        ...(typeof stepUp === 'string' && /^ofsu_[0-9a-f]{64}$/.test(stepUp)
          ? { 'x-openflare-step-up': stepUp }
          : {}),
      },
      body,
      redirect: 'manual',
    })
  } catch {
    return sendJson(res, 502, {
      data: null,
      error: { code: 'PLANE_UNAVAILABLE', message: 'the control plane is unreachable' },
    })
  }
  const result = await readBoundedResponseJson(upstream, 64 * 1024, 'verify response').catch(
    () => null
  )
  // A step-up (`purpose: "step_up"`) renews the existing session instead of
  // replacing it: no session token comes back, only the confirmation and,
  // for an action in `always` mode, a short-lived single-use step-up token
  // the page sends with the retried request. The cookie stays as it is.
  if (
    upstream.status === 200 &&
    path === VERIFY_PATH &&
    result?.data?.purpose === 'step_up' &&
    result.data.token === undefined
  ) {
    return sendJson(res, 200, { data: result.data })
  }
  if (upstream.status !== 200 || !result?.data?.token) {
    const retryAfter = upstream.headers.get('retry-after')
    return sendJson(
      res,
      upstream.status === 200 ? 502 : upstream.status,
      result ?? {
        data: null,
        error: { code: 'OF_SECOND_FACTOR_FAILED', message: 'verification failed' },
      },
      {
        ...(retryAfter ? { 'retry-after': retryAfter } : {}),
        // The plane already forgot the session: drop the cookie too.
        ...(upstream.status === 401 && result?.error?.code === 'OF_SESSION_INVALID'
          ? { 'set-cookie': clearSessionCookies(mode) }
          : {}),
      }
    )
  }
  const { token: rotated, ...data } = result.data
  const maxAge = (Date.parse(data.session?.expiresAt ?? '') - Date.now()) / 1000
  sendJson(
    res,
    200,
    { data },
    { 'set-cookie': [sessionCookie(mode, rotated, Number.isFinite(maxAge) ? maxAge : 0)] }
  )
}

/** Sign out `token` on the plane. Returns true only when the plane either
 *  confirmed the revocation or positively answered that no live session
 *  exists for it — a 5xx or a network failure means the row may still be
 *  live, and the caller must not claim the session ended. */
async function revokeSessionOnPlane(token) {
  try {
    const r = await fetch(planeUrl + SIGN_OUT_PATH, {
      method: 'POST',
      headers: { authorization: `Session ${token}`, 'x-openflare-console-request': '1' },
      redirect: 'manual',
    })
    await r.body?.cancel().catch(() => {})
    // 2xx: revoked. 4xx: the plane positively rejects the session token, so
    // it is useless either way — the sign-out goal is already met. Anything
    // else (5xx, redirects, oddities) is an honest unknown.
    return (r.status >= 200 && r.status < 300) || (r.status >= 400 && r.status < 500)
  } catch {
    return false
  }
}

/** POST /api/v1/auth/sign-out: end the session on the plane, then drop the
 *  cookie. When the plane never confirms the session is gone the cookie is
 *  kept so the user can retry — reporting success there would strand a
 *  stolen token as usable for the rest of the session lifetime. */
async function signOut(req, res) {
  if (!hasConsoleRequestHeader(req)) return sendCsrfRequired(res)
  const mode = cookieMode(req, trustProxy)
  const token = readSessionToken(req.headers.cookie, mode)
  if (token && !(await revokeSessionOnPlane(token))) {
    return sendJson(res, 502, {
      data: null,
      error: {
        code: 'OF_SIGN_OUT_FAILED',
        message: 'the control plane did not confirm the sign-out; retry to end the session',
      },
    })
  }
  sendJson(
    res,
    200,
    { data: { signedOut: true } },
    { 'set-cookie': clearSessionCookies(mode ?? 'local') }
  )
}

async function handleSessionRequest(req, res, url) {
  const method = (req.method ?? 'GET').toUpperCase()
  const path = new URL(url, 'http://console.local').pathname
  // Compare the path the plane will route, not the raw one: the plane
  // decodes `/api/v1/auth/sign%2Din` to sign-in, and a proxied sign-in would
  // hand the session token to the page in the response body.
  const canonical = canonicalPath(path)
  if (canonical === null) {
    return sendJson(res, 400, {
      data: null,
      error: { code: 'OF_BAD_PATH', message: 'malformed request path' },
    })
  }
  if (
    canonical === SIGN_IN_PATH ||
    canonical === SIGN_OUT_PATH ||
    canonical === PASSKEY_SIGN_IN_OPTIONS_PATH ||
    canonical === PASSKEY_SIGN_IN_PATH ||
    ROTATING_PATHS.includes(canonical)
  ) {
    if (method !== 'POST') {
      return sendJson(
        res,
        405,
        { data: null, error: { code: 'OF_METHOD_NOT_ALLOWED', message: 'use POST' } },
        { allow: 'POST' }
      )
    }
    if (ROTATING_PATHS.includes(canonical)) return rotateSession(req, res, canonical)
    if (canonical === PASSKEY_SIGN_IN_OPTIONS_PATH) return passkeySignInOptions(req, res)
    if (canonical === PASSKEY_SIGN_IN_PATH) return passkeySignIn(req, res)
    return canonical === SIGN_IN_PATH ? signIn(req, res) : signOut(req, res)
  }
  const mode = cookieMode(req, trustProxy)
  const token = readSessionToken(req.headers.cookie, mode)
  const expired = () => clearSessionCookies(mode ?? 'local')

  const extension = extensionRouteTarget(url)
  if (extension) return serveExtension(req, res, url, extension, token, mode)

  // GitHub's cross-site return carries no Strict session cookie; bounce it
  // once through a same-origin navigation so the browser attaches it.
  const relay = githubAppCallbackRelay(url, canonical, method)
  if (relay) {
    if (!token) {
      if (relay.relayed) {
        res.writeHead(302, { location: signInLocation('/settings'), 'cache-control': 'no-store' })
        res.end()
        return
      }
      return sendGitHubAppRelayPage(res, relay.relayUrl)
    }
    url = relay.url
  }

  const update = updateTarget(url, method)
  const target = update ? null : proxyTarget(url)
  if (update || target) {
    if (!token) return sessionRequired(res)
    if (mutationMethod(req) && !hasConsoleRequestHeader(req)) return sendCsrfRequired(res)
    if (update) {
      // The updater acts with the admin token: an admin session only.
      const who = await sessionPrincipal(token)
      if (!who.principal) {
        if (who.status === 401) return sessionRequired(res, expired())
        return sendJson(res, 503, {
          data: null,
          error: { code: 'PLANE_UNAVAILABLE', message: 'session check failed' },
        })
      }
      if (who.principal.kind !== 'admin') {
        return sendJson(res, 403, {
          data: null,
          error: { code: 'OF_FORBIDDEN', message: 'updates need an admin session' },
        })
      }
      if (who.pending) return sendSecondFactorRequired(res)
      return serveUpdate(req, res, update, token)
    }
    req.headers.authorization = `Session ${token}`
    return scopedProxy(req, res, target)
  }

  // Anything else under /api/ is not a console page: never answer it with
  // the SPA shell (or a redirect a script would silently follow).
  if (path.startsWith('/api/')) {
    if (!token) return sessionRequired(res)
    return sendJson(res, 404, {
      data: null,
      error: { code: 'OF_NOT_FOUND', message: 'not a console API route' },
    })
  }
  if (publicStatic(path)) return serveSpa(req, res, url)
  if (method !== 'GET' && method !== 'HEAD') {
    if (!token) return sessionRequired(res)
    res.writeHead(405, { 'content-type': 'text/plain' }).end('method not allowed')
    return
  }
  const redirect = (location, cookies) =>
    res
      .writeHead(302, {
        location,
        'cache-control': 'no-store',
        // A malformed account-link path is not a public page but can still
        // embed the token: the sign-in navigation must not get it as a Referer.
        ...(accountLinkBearerPath(path) ? { 'referrer-policy': 'no-referrer' } : {}),
        ...(cookies ? { 'set-cookie': cookies } : {}),
      })
      .end()
  if (!token) return redirect(signInLocation(url))
  const who = await sessionPrincipal(token)
  if (!who.principal) {
    if (who.status === 401) return redirect(signInLocation(url), expired())
    res.writeHead(503, { 'content-type': 'text/plain' }).end('identity service unavailable')
    return
  }
  // A password-only session finishes signing in on the sign-in page.
  if (who.pending) return redirect(signInLocation(url))
  if (who.principal.kind !== 'admin' && !memberPage(path)) return redirect('/workspace')
  serveSpa(req, res, url)
}

const server = createServer(async (req, res) => {
  try {
    // Set once here so every response path (sendJson, sendFile, redirects and
    // both proxy instances) carries the same hardening headers.
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
    // HSTS only where the browser-facing transport is TLS: exactly the
    // secure-cookie classification (a TLS socket, a trusted proxy's
    // `X-Forwarded-Proto: https`, or an `https:` Origin behind external TLS
    // termination). Plain-HTTP loopback development gets no pin.
    if (cookieMode(req, trustProxy) === 'secure')
      res.setHeader('strict-transport-security', STRICT_TRANSPORT_SECURITY)
    const url = req.url ?? '/'
    if (url === '/console-healthz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    if (url.split('?')[0] === AUTH_STATE_PATH) {
      sendJson(res, 200, { data: { legacyBasicAuth, updaterConfigured } })
      return
    }
    // `of login --browser --url <console>` reaches the plane through this
    // origin: the CLI preflights `/healthz`, registers its pending login
    // request and then redeems its one-time code. All three are
    // unauthenticated on the plane itself (registration grants nothing and
    // the PKCE verifier is the proof for the exchange), so they pass without
    // the console credential — and without one: any caller-supplied
    // authorization is dropped so the console never lends ambient privilege
    // to them.
    const path0 = url.split('?')[0]
    const publicTarget =
      (path0 === '/healthz' && (req.method ?? 'GET') === 'GET') ||
      (path0 === CLI_AUTH_EXCHANGE_PATH && req.method === 'POST') ||
      (path0 === CLI_AUTH_REGISTER_PATH && req.method === 'POST')
    if (publicTarget) {
      delete req.headers.authorization
      await scopedProxy(req, res, path0)
      return
    }
    const accountRoute = publicAccountRoute(req.method, path0)
    if (accountRoute) {
      await relayAccountRoute(req, res, accountRoute)
      return
    }
    // Forward personal, Worker, CLI-login (`ofk_`) and member API (`ofp_`) credentials to the plane
    // for scoped authorization.
    const authorization = req.headers.authorization ?? ''
    const authRoute = [
      SIGN_IN_PATH,
      SIGN_OUT_PATH,
      PASSKEY_SIGN_IN_OPTIONS_PATH,
      PASSKEY_SIGN_IN_PATH,
      ...ROTATING_PATHS,
    ].includes(canonicalPath(new URL(url, 'http://console.local').pathname))
    const bearerTarget =
      !authRoute &&
      /^Bearer (of[wm]_[0-9a-f]{64}|of[kp]_[0-9a-f]{48})$/.test(authorization) &&
      !matchesAdminBearer(authorization)
        ? proxyTarget(url)
        : null
    if (bearerTarget) {
      await scopedProxy(req, res, bearerTarget)
      return
    }
    if (!legacyBasicAuth) {
      await handleSessionRequest(req, res, url)
      return
    }
    const basicAddress = basicAuthAddress(clientIp(req, trustProxy))
    // A locked address is refused before the password comparison, so a guess
    // cannot be confirmed during the backoff. Requests without a credential
    // are not guesses and keep their plain 401.
    if (req.headers.authorization) {
      const locked = basicFailures.retryAfter(basicAddress)
      if (locked > 0) {
        sendBasicRateLimited(res, locked)
        return
      }
    }
    if (wantsAuth(req)) {
      const memberBasic =
        authorization.startsWith('Basic ') &&
        /^[a-z][a-z0-9_-]{0,62}:ofm_[0-9a-f]{64}$/.test(
          Buffer.from(authorization.slice(6), 'base64').toString('utf8')
        )
      if (memberBasic) {
        const target = proxyTarget(url)
        if (target) {
          if (mutationMethod(req) && !hasConsoleRequestHeader(req)) return sendCsrfRequired(res)
          return await scopedProxy(req, res, target)
        }
        const path = new URL(url, 'http://console.local').pathname
        if (mutationMethod(req) || path.startsWith('/api/')) {
          res.writeHead(403).end('forbidden')
          return
        }
        const identity = await fetch(planeUrl + '/api/v1/identity', {
          headers: { authorization },
          redirect: 'manual',
        })
        await identity.body?.cancel()
        if (identity.ok) {
          if (
            path === '/workspace' ||
            path === '/workspace/' ||
            path.startsWith('/_nuxt/') ||
            path === '/favicon.ico'
          ) {
            const file = safePath(url)
            if (file && sendFile(req, res, file)) return
            if (path === '/workspace' || path === '/workspace/') {
              if (
                sendFile(req, res, join(publicDir, '200.html')) ||
                sendFile(req, res, join(publicDir, 'index.html'))
              )
                return
            }
            res.writeHead(404).end()
          } else res.writeHead(302, { location: '/workspace', 'cache-control': 'no-store' }).end()
          return
        }
        if (identity.status !== 401) {
          res.writeHead(503).end('identity service unavailable')
          return
        }
      }
      const lockedFor = basicFailures.fail(basicAddress)
      reportBasicAuthFailure(clientIp(req, trustProxy), lockedFor)
      if (lockedFor > 0) {
        sendBasicRateLimited(res, lockedFor)
        return
      }
      res
        .writeHead(401, { 'www-authenticate': 'Basic realm="openflare-console"' })
        .end('unauthorized')
      return
    }
    basicFailures.succeed(basicAddress)
    if (extensionRouteTarget(url)) {
      sendExtensionBasicModeRefused(sendJson, res)
      return
    }
    const update = updateTarget(url, req.method ?? 'GET')
    const target = update ? null : proxyTarget(url)
    // Proxied API calls carry the legacy marker and the plane refuses them
    // itself; the updater and the pages ask first.
    const path = new URL(url, 'http://console.local').pathname
    if (!target && !publicStatic(path) && !(await legacyAdminPermitted(res))) return
    if (update) {
      await serveUpdate(req, res, update)
      return
    }
    if (target) {
      if (mutationMethod(req) && !hasConsoleRequestHeader(req)) {
        sendCsrfRequired(res)
        return
      }
      await proxy(req, res, target)
      return
    }
    serveSpa(req, res, url)
  } catch (error) {
    console.error('[openflare-console]', error)
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }).end('internal error')
    else res.end()
  }
})

// Keep the Cloudflare edge ranges used by clientIp() fresh in the
// background; the cache serves the built-in fallback until the first
// sync lands, and keeps the last good snapshot on fetch failures.
startCloudflareRangeSync()

server.listen(port, () => {
  const bound = server.address()?.port ?? port
  console.log(
    `openflare-console listening on :${bound} (plane ${planeUrl}, ${legacyBasicAuth ? 'legacy basic auth' : 'session sign-in'})`
  )
})
