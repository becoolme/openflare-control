/**
 * Same-site relay for the GitHub App setup callbacks.
 *
 * GitHub returns the browser to the console with a cross-site top-level GET.
 * The console session cookie is `SameSite=Strict`, so that first request
 * arrives without it and the session-bound callback cannot be authorized.
 * Instead of weakening the cookie, a signed-out callback request gets a tiny
 * page that navigates to the same URL again. That second navigation starts
 * on the console's own origin, so the browser attaches the Strict cookie.
 *
 * The relayed URL carries one marker parameter so a browser that really has
 * no session goes to sign-in instead of looping. The marker is removed before
 * the request is proxied, because the plane validates the callback query
 * strictly.
 */

export const GITHUB_APP_CALLBACK_PATHS = new Set([
  '/api/v1/git-deploy/github-app/manifest/callback',
  '/api/v1/git-deploy/github-app/install/callback',
])

export const RELAY_PARAM = 'of_relay'

/**
 * Classify a console request as a GitHub App callback. Returns `null` for any
 * other request. `canonical` is the session module's `canonicalPath` result.
 */
export function githubAppCallbackRelay(url, canonical, method) {
  if (method !== 'GET' || !GITHUB_APP_CALLBACK_PATHS.has(canonical)) return null
  const parsed = new URL(url, 'http://console.local')
  const relayed = parsed.searchParams.has(RELAY_PARAM)
  parsed.searchParams.delete(RELAY_PARAM)
  const search = parsed.searchParams.toString()
  const forward = parsed.pathname + (search ? `?${search}` : '')
  parsed.searchParams.set(RELAY_PARAM, '1')
  return { relayed, url: forward, relayUrl: parsed.pathname + '?' + parsed.searchParams.toString() }
}

const escapeHtml = (value) =>
  value.replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
  )

/** The relay document for `relayUrl` (a same-origin path and query).
 *
 *  The navigation is a meta refresh, not an inline script: the console's
 *  Content-Security-Policy allows no inline scripts without a hash, and
 *  this URL is per-request, so a script here would need a fresh hash on
 *  every response. A refresh from the console's own document is a
 *  same-site navigation all the same, so the Strict session cookie
 *  attaches to the second request exactly as it did via
 *  `location.replace`, and it also works with scripts disabled. The
 *  anchor stays as the visible (and keyboard-focusable) fallback. */
export function githubAppRelayPage(relayUrl) {
  const href = escapeHtml(relayUrl)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0; url=${href}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Returning to OpenFlare</title>
</head>
<body>
<p>Returning to the OpenFlare console… <a href="${href}">Continue</a></p>
</body>
</html>
`
}

/** Send the relay document. The URL holds a one-time code: never cache it. */
export function sendGitHubAppRelayPage(res, relayUrl) {
  res
    .writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    })
    .end(githubAppRelayPage(relayUrl))
}
