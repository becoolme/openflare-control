/** `/ext/<id>/*`: the console's same-origin entry to an extension UI.
 *
 * For every request the console asks the plane to validate the browser's
 * session and mint a short-lived identity for exactly this extension and
 * path; the plane also answers where the extension UI lives. The request is
 * then proxied with that identity as the only credential the extension sees
 * (extensionProxy.mjs strips the cookie and every other ambient header).
 */
import { randomBytes } from 'node:crypto'
import { readBoundedResponseJson } from './httpResponse.mjs'
import { proxyExtensionRequest } from './extensionProxy.mjs'

export const EXTENSION_ROUTE_PREFIX = '/ext/'
const EXTENSION_ID = /^[a-z0-9][a-z0-9-]{0,62}$/
const MINT_TIMEOUT_MS = 10_000
const MINT_RESPONSE_LIMIT = 64 * 1024
/** Mirrors the plane's console identity endpoint
 *  (apps/plane/src/internal/consoleExtensionRoutes.ts). */
export const CONSOLE_EXTENSION_IDENTITY_PATH = '/api/internal/console/extension-identity'

/** Parse the reserved extension route as raw path+query. Extension ids are
 *  lowercase DNS-like labels; anything else under `/ext/` is invalid rather
 *  than falling through to the SPA and looking like a console page. */
export function extensionRouteTarget(url) {
  const raw = String(url)
  const queryIndex = raw.indexOf('?')
  const rawPath = queryIndex < 0 ? raw : raw.slice(0, queryIndex)
  const query = queryIndex < 0 ? '' : raw.slice(queryIndex)
  if (rawPath !== '/ext' && !rawPath.startsWith(EXTENSION_ROUTE_PREFIX)) return null
  const rest = rawPath.slice(EXTENSION_ROUTE_PREFIX.length)
  const slash = rest.indexOf('/')
  const id = slash < 0 ? rest : rest.slice(0, slash)
  if (!EXTENSION_ID.test(id)) return { invalid: true }
  const suffixPath = slash < 0 ? '' : rest.slice(slash)
  return {
    id,
    invalid: false,
    bare: slash < 0,
    // Path the plane gates by feature consoleRoutes; no query string.
    consolePath: `/ext/${id}${suffixPath}`,
    // Remainder resolved under the extension's base URL.
    suffix: suffixPath + query,
    query,
  }
}

/** A top-level browser navigation gets redirected to the right console
 *  surface; anything else (an extension page's own fetch) needs the
 *  machine-readable error a redirect would hide. */
function pageLoad(req) {
  const method = (req.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return false
  const mode = req.headers['sec-fetch-mode']
  return mode === undefined || mode === 'navigate'
}

const unavailable = (message) => ({
  data: null,
  error: { code: 'OF_EXTENSION_UNAVAILABLE', message },
})

/**
 * @param {object} deps
 * @param {string} deps.planeUrl
 * @param {string} deps.adminToken
 * @param {typeof fetch} [deps.fetch]
 * @param {(res: any, status: number, body: unknown, headers?: Record<string, string>) => void} deps.sendJson
 * @param {(res: any, cookies?: string[]) => void} deps.sessionRequired
 * @param {(res: any) => void} deps.sendCsrfRequired
 * @param {(url: string) => string} deps.signInLocation
 * @param {(mode: string) => string[]} deps.clearSessionCookies
 * @param {(req: any) => boolean} deps.hasConsoleRequestHeader
 * @param {(req: any) => boolean} deps.mutationMethod
 */
export function createExtensionRoute(deps) {
  const doFetch = deps.fetch ?? fetch
  const { sendJson } = deps

  /** Ask the plane to validate this exact console session and mint the
   *  per-request identity for one extension. The browser's token never
   *  reaches the extension; the signed token is the only credential it gets. */
  async function mintIdentity(route, session, requestId) {
    let response
    try {
      response = await doFetch(`${deps.planeUrl}${CONSOLE_EXTENSION_IDENTITY_PATH}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${deps.adminToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          extensionId: route.id,
          session,
          path: route.consolePath,
          requestId,
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
      })
    } catch {
      return { status: 502, body: null }
    }
    const body = await readBoundedResponseJson(
      response,
      MINT_RESPONSE_LIMIT,
      'extension identity response'
    ).catch(() => null)
    return { status: response.status, body }
  }

  /** Serve one `/ext/...` request for a session-mode console. */
  return async function serveExtension(req, res, url, route, token, mode) {
    const navigation = pageLoad(req)
    const redirect = (location, cookies) => {
      res
        .writeHead(302, {
          location,
          'cache-control': 'no-store',
          ...(cookies ? { 'set-cookie': cookies } : {}),
        })
        .end()
    }
    const redirectOrJson = (location, status, body) =>
      navigation ? redirect(location) : sendJson(res, status, body)

    if (route.invalid) {
      return sendJson(res, 404, {
        data: null,
        error: { code: 'OF_EXTENSION_NOT_FOUND', message: 'Extension not found' },
      })
    }
    if (!token) return navigation ? redirect(deps.signInLocation(url)) : deps.sessionRequired(res)
    // Same invariant as the management proxy: the session cookie is ambient,
    // so a mutation the console would turn into a signed identity must mark
    // itself as console-issued. Same-origin extension pages can set the
    // header from fetch; a cross-site form cannot.
    if (deps.mutationMethod(req) && !deps.hasConsoleRequestHeader(req)) {
      return deps.sendCsrfRequired(res)
    }
    if (route.bare && navigation) {
      return redirect(`/ext/${encodeURIComponent(route.id)}/${route.query}`)
    }

    const requestId = randomBytes(12).toString('hex')
    const minted = await mintIdentity(route, token, requestId)
    const error = minted.body?.error
    if (minted.status === 401) {
      const cookies = deps.clearSessionCookies(mode ?? 'local')
      return navigation
        ? redirect(deps.signInLocation(url), cookies)
        : deps.sessionRequired(res, cookies)
    }
    if (minted.status === 403 && error?.code === 'OF_SECOND_FACTOR_REQUIRED') {
      return redirectOrJson(deps.signInLocation(url), 403, minted.body)
    }
    if (minted.status === 403 && error?.code === 'OF_ENROLLMENT_REQUIRED') {
      // `/settings` carries the admin enrollment form; a member is forwarded
      // from there to `/workspace`, whose security panel carries the same form.
      return redirectOrJson('/settings', 403, minted.body)
    }
    if (minted.status === 404 && error?.code === 'OF_FEATURE_DISABLED') {
      const feature = typeof error.feature === 'string' ? error.feature : 'extensions'
      return redirectOrJson(`/feature-off?feature=${encodeURIComponent(feature)}`, 404, minted.body)
    }
    if (minted.status !== 200) {
      const status = [400, 404, 503].includes(minted.status) ? minted.status : 502
      const body =
        minted.body && typeof error?.code === 'string'
          ? { data: null, error: { code: error.code, message: String(error.message ?? '') } }
          : unavailable('Extension service is unavailable')
      return sendJson(res, status, body)
    }
    const identity = minted.body?.data?.identity
    const baseUrl = minted.body?.data?.extension?.baseUrl
    if (typeof identity !== 'string' || typeof baseUrl !== 'string') {
      return sendJson(res, 502, unavailable('Extension identity response is invalid'))
    }
    await proxyExtensionRequest(req, res, {
      baseUrl,
      suffix: route.suffix,
      identity,
      extensionId: route.id,
    })
  }
}

/** Legacy Basic-auth consoles have no per-user session to sign. */
export function sendExtensionBasicModeRefused(sendJson, res) {
  sendJson(
    res,
    403,
    unavailable(
      'Extension pages require console session sign-in; legacy Basic authentication cannot carry a user identity'
    )
  )
}
