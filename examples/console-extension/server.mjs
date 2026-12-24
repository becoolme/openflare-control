#!/usr/bin/env node
/** Minimal console-extension example.
 *
 * The process is deliberately dependency-free so it can run beside a local
 * control-plane checkout. Set PLANE_URL to the plane origin and optionally
 * EXTENSION_ID (default `example`) and PORT (default 0, printed on startup).
 * Every route requires X-OpenFlare-Identity, verifies its Ed25519 signature
 * against the plane's public identity keys, and enforces issuer, audience,
 * expiry and the expected claim shapes.
 *
 * Browser hardening contract of the proxy: cookies, Authorization and any
 * client-supplied X-OpenFlare-* or forwarding headers never reach the
 * extension, upstream cookies are not set on the console origin, and mutation
 * methods (anything but GET/HEAD) must carry the X-OpenFlare-Console-Request: 1
 * header — same-origin extension pages set it in fetch; a cross-site form
 * cannot. This example serves only GET routes.
 */
import { createServer } from 'node:http'
import { createPublicKey, verify } from 'node:crypto'

const envPlaneUrl = process.env.PLANE_URL
const envExtensionId = process.env.EXTENSION_ID || 'example'
const port = Number(process.env.PORT || 0)

async function identityKeys(planeUrl, cache, refresh = false) {
  if (!refresh && cache.keys && Date.now() - cache.at < 60_000) return cache.keys
  const response = await fetch(`${planeUrl}/api/internal/extensions/identity-keys`, {
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) throw new Error(`identity keys unavailable: ${response.status}`)
  const body = await response.json()
  const keys = body?.data?.keys
  if (!Array.isArray(keys)) throw new Error('identity key response is malformed')
  cache.keys = new Map()
  for (const entry of keys) {
    if (
      entry?.alg === 'EdDSA' &&
      entry?.crv === 'Ed25519' &&
      typeof entry?.keyId === 'string' &&
      typeof entry?.publicKey === 'string'
    ) {
      cache.keys.set(
        entry.keyId,
        createPublicKey({
          key: Buffer.from(entry.publicKey, 'base64'),
          format: 'der',
          type: 'spki',
        })
      )
    }
  }
  cache.at = Date.now()
  return cache.keys
}

function decodeJsonPart(part) {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

function validClaims(payload, extensionId) {
  if (!payload || typeof payload !== 'object') return false
  const now = Math.floor(Date.now() / 1000)
  if (payload.iss !== 'openflare-plane') return false
  if (payload.aud !== extensionId) return false
  if (
    typeof payload.exp !== 'number' ||
    payload.exp <= now ||
    typeof payload.iat !== 'number' ||
    payload.iat > now + 30 ||
    (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf > now + 30))
  )
    return false
  if (typeof payload.user_id !== 'string' || payload.user_id.length === 0) return false
  if (!['owner', 'admin', 'member'].includes(payload.platform_role)) return false
  if (typeof payload.request_id !== 'string' || payload.request_id.length === 0) return false
  if (
    !payload.team_roles ||
    typeof payload.team_roles !== 'object' ||
    Array.isArray(payload.team_roles)
  )
    return false
  return Object.values(payload.team_roles).every((role) =>
    ['viewer', 'deployer', 'owner'].includes(role)
  )
}

async function verifyIdentity(planeUrl, extensionId, cache, token, refresh = false) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return null
  const header = decodeJsonPart(parts[0])
  const payload = decodeJsonPart(parts[1])
  if (
    header?.alg !== 'EdDSA' ||
    typeof header.kid !== 'string' ||
    !validClaims(payload, extensionId)
  )
    return null
  const keys = await identityKeys(planeUrl, cache, refresh)
  const key = keys.get(header.kid)
  if (!key) return refresh ? null : verifyIdentity(planeUrl, extensionId, cache, token, true)
  const input = `${parts[0]}.${parts[1]}`
  let ok
  try {
    ok = verify(null, Buffer.from(input), key, Buffer.from(parts[2], 'base64url'))
  } catch {
    ok = false
  }
  if (!ok) return refresh ? null : verifyIdentity(planeUrl, extensionId, cache, token, true)
  return payload
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function authenticated(req, res, planeUrl, extensionId, cache) {
  try {
    const claims = await verifyIdentity(
      planeUrl,
      extensionId,
      cache,
      req.headers['x-openflare-identity']
    )
    if (claims) return claims
  } catch (error) {
    console.error('identity verification failed:', error)
  }
  sendJson(res, 401, { error: 'invalid extension identity' })
  return null
}

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenFlare example extension</title>
  <style>
    body { margin: 2rem; font-family: system-ui, sans-serif; background: #101418; color: #eef2f5; }
    main { max-width: 46rem; }
    pre { padding: 1rem; overflow: auto; background: #1b232b; border-radius: .5rem; }
  </style>
</head>
<body>
  <main>
    <h1>Example extension</h1>
    <p>This page was served through the console extension proxy.</p>
    <h2>Verified identity</h2>
    <pre id="identity">Loading…</pre>
  </main>
  <script src="app.js" defer></script>
</body>
</html>
`

const appJs = `const target = document.getElementById('identity')
fetch('identity.json')
  .then(async (response) => {
    const body = await response.json()
    target.textContent = JSON.stringify(body, null, 2)
  })
  .catch((error) => {
    target.textContent = String(error)
  })
`

export function createExampleExtensionServer({ planeUrl, extensionId = 'example' } = {}) {
  const keyCache = { keys: null, at: 0 }
  return createServer(async (req, res) => {
    const claims = await authenticated(req, res, planeUrl, extensionId, keyCache)
    if (!claims) return
    const path = new URL(req.url || '/', 'http://extension.local').pathname
    if (req.method === 'GET' && path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html)
      return
    }
    if (req.method === 'GET' && path === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(appJs)
      return
    }
    if (req.method === 'GET' && path === '/identity.json') {
      sendJson(res, 200, {
        extension: extensionId,
        user: claims.user_id,
        platformRole: claims.platform_role,
        teamRoles: claims.team_roles,
        requestId: claims.request_id,
      })
      return
    }
    if (req.method === 'GET' && path === '/headers.json') {
      sendJson(res, 200, {
        cookie: req.headers.cookie ?? null,
        authorization: req.headers.authorization ?? null,
        forwardedFor: req.headers['x-forwarded-for'] ?? null,
      })
      return
    }
    sendJson(res, 404, { error: 'not found' })
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!envPlaneUrl) {
    console.error('PLANE_URL is required')
    process.exit(2)
  }
  const server = createExampleExtensionServer({
    planeUrl: envPlaneUrl,
    extensionId: envExtensionId,
  })
  server.listen(port, '127.0.0.1', () => {
    const address = server.address()
    console.log(`example extension listening on :${address.port}`)
  })
}
