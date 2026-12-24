/** Same-origin reverse proxy for one registered extension UI.
 *
 * Unlike the management-API proxy this module cannot use undici's global
 * fetch: the extension origin is dynamic and DNS answers must be classified
 * at connect time. It therefore uses node:http directly, pins the connection
 * to the exact vetted address, strips every ambient credential in both
 * directions and replaces the upstream content security policy with the
 * console extension baseline.
 */
import http from 'node:http'
import https from 'node:https'
import { pipeline } from 'node:stream'
import {
  unbracketIpLiteral,
  resolveInternalExtensionHost,
  EXTENSION_TARGET_BLOCKED,
} from './extensionNetwork.mjs'

/** Idle limit on the upstream socket: an extension that stops sending for
 *  this long is cut off and the browser gets a 502. */
export const EXTENSION_UPSTREAM_TIMEOUT_MS = 30_000

export const EXTENSION_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
].join('; ')

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
])
const CLIENT_ADDRESS_HEADERS = new Set([
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
])
const RESPONSE_STRIP = new Set([
  ...HOP_BY_HOP,
  'set-cookie',
  'set-cookie2',
  'clear-site-data',
  'x-frame-options',
  'x-content-type-options',
  'referrer-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'cross-origin-embedder-policy',
  'permissions-policy',
  'content-security-policy',
  'content-security-policy-report-only',
  'strict-transport-security',
  'service-worker-allowed',
  'report-to',
  'reporting-endpoints',
  'nel',
])

function decodeSegment(segment) {
  let out = segment
  // Most stacks decode once. Repeatedly decoding here is deliberately
  // stricter: it also rejects a segment that only becomes a dot or a slash
  // after a double-decoding bug downstream.
  for (let index = 0; index < 3; index++) {
    let next
    try {
      next = decodeURIComponent(out)
    } catch {
      return null
    }
    if (next === out) return out
    out = next
  }
  return null
}

function safeExtensionPath(rawPath) {
  if (!rawPath) return ''
  // eslint-disable-next-line no-control-regex -- reject control characters
  if (!rawPath.startsWith('/') || rawPath.includes('\\') || /[\u0000-\u0020]/.test(rawPath)) {
    return null
  }
  for (const segment of rawPath.split('/')) {
    if (!segment) continue
    const decoded = decodeSegment(segment)
    if (
      decoded === null ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\')
    )
      return null
  }
  return rawPath.replace(/^\/+/, '')
}

function directoryBaseUrl(base) {
  const directory = new URL(base)
  if (!directory.pathname.endsWith('/')) directory.pathname += '/'
  return directory
}

/** Resolve `/ext/<id>` remainder under the registered base URL without
 *  allowing literal or encoded dot segments to escape that base. */
export function extensionTargetUrl(baseUrl, rawSuffix) {
  let base
  try {
    base = new URL(baseUrl)
  } catch {
    return null
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return null
  const [rawPath = '', ...queryParts] = String(rawSuffix ?? '').split('?')
  base = directoryBaseUrl(base)
  const path = safeExtensionPath(rawPath)
  if (path === null) return null
  const query = queryParts.length ? `?${queryParts.join('?')}` : ''
  const target = new URL(path + query, base)
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) return null
  return target
}

function requestHeaders(req, target, identity) {
  const headers = {}
  const nominated = String(req.headers.connection ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase()
    if (
      HOP_BY_HOP.has(lower) ||
      nominated.includes(lower) ||
      CLIENT_ADDRESS_HEADERS.has(lower) ||
      lower === 'host' ||
      lower === 'cookie' ||
      lower === 'authorization' ||
      lower === 'content-length' ||
      lower.startsWith('x-openflare-') ||
      lower.startsWith('cf-')
    )
      continue
    headers[lower] = value
  }
  headers.host = target.host
  headers['accept-encoding'] = 'identity'
  headers['x-openflare-identity'] = identity
  return headers
}

function responseHeaders(upstream, target, base, extensionPrefix) {
  const headers = {}
  const nominated = String(upstream.headers.connection ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
  for (const [name, value] of Object.entries(upstream.headers)) {
    const lower = name.toLowerCase()
    if (
      RESPONSE_STRIP.has(lower) ||
      nominated.includes(lower) ||
      lower.startsWith('access-control-') ||
      lower.startsWith('x-openflare-')
    )
      continue
    if (value !== undefined) headers[lower] = value
  }
  const location = upstream.headers.location
  if (typeof location === 'string') {
    let rewritten = null
    try {
      const resolved = new URL(location, target)
      if (resolved.origin === base.origin && resolved.pathname.startsWith(base.pathname)) {
        const remainder = resolved.pathname.slice(base.pathname.length)
        rewritten = `${extensionPrefix}/${remainder}${resolved.search}${resolved.hash}`
      } else if (resolved.origin !== base.origin) {
        // A redirect to another origin is the extension's explicit navigation
        // decision and does not make the console dial it. Same-origin redirects
        // outside the registered base are suppressed so internal hostnames do
        // not leak to the browser.
        rewritten = resolved.toString()
      }
    } catch {
      rewritten = null
    }
    if (rewritten) headers.location = rewritten
    else delete headers.location
  }
  // The console origin's own policy, not the extension's: the page shares
  // the console origin, so it must not loosen framing, sniffing or
  // cross-origin exposure.
  headers['content-security-policy'] = EXTENSION_CSP
  headers['x-frame-options'] = 'DENY'
  headers['x-content-type-options'] = 'nosniff'
  headers['referrer-policy'] = 'same-origin'
  headers['cross-origin-opener-policy'] = 'same-origin'
  headers['cross-origin-resource-policy'] = 'same-origin'
  return headers
}

function sendJson(res, status, code, message) {
  if (res.headersSent) return res.end()
  res
    .writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    .end(JSON.stringify({ data: null, error: { code, message } }))
}

/**
 * Proxy one request. `suffix` is the raw path+query after `/ext/<id>` and
 * therefore starts with `/` when non-empty. `resolveHost` is injectable so
 * unit tests can exercise DNS-policy branches without depending on machine
 * resolver configuration.
 */
export async function proxyExtensionRequest(
  req,
  res,
  {
    baseUrl,
    suffix,
    identity,
    extensionId,
    resolveHost = resolveInternalExtensionHost,
    timeoutMs = EXTENSION_UPSTREAM_TIMEOUT_MS,
  }
) {
  const target = extensionTargetUrl(baseUrl, suffix)
  if (!target) {
    return sendJson(res, 400, 'OF_EXTENSION_PATH_INVALID', 'Extension path is invalid')
  }
  let addresses
  try {
    addresses = await resolveHost(target.hostname)
  } catch (error) {
    if (error?.code === EXTENSION_TARGET_BLOCKED) {
      return sendJson(
        res,
        403,
        'OF_EXTENSION_TARGET_BLOCKED',
        'Extension target is not inside the internal network'
      )
    }
    return sendJson(res, 502, 'OF_EXTENSION_UNAVAILABLE', 'Extension service is unreachable')
  }
  const address = addresses[0]
  const transport = target.protocol === 'https:' ? https : http
  const upstream = transport.request(
    {
      protocol: target.protocol,
      hostname: unbracketIpLiteral(target.hostname),
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers: requestHeaders(req, target, identity),
      agent: false,
      // Pin the socket to the vetted answer. Node asks with `all: true` when
      // it races address families, and then expects the list form.
      lookup: (_hostname, options, callback) =>
        options?.all
          ? callback(null, [{ address: address.address, family: address.family }])
          : callback(null, address.address, address.family),
    },
    (upstreamResponse) => {
      const base = directoryBaseUrl(baseUrl)
      res.writeHead(
        upstreamResponse.statusCode ?? 502,
        responseHeaders(upstreamResponse, target, base, `/ext/${encodeURIComponent(extensionId)}`)
      )
      pipeline(upstreamResponse, res, (error) => {
        if (error && !res.destroyed) res.destroy(error)
      })
    }
  )
  upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('extension response timed out')))
  upstream.on('error', (error) => {
    console.error('[openflare-console] extension upstream request failed:', error)
    if (!res.headersSent) {
      sendJson(res, 502, 'OF_EXTENSION_UNAVAILABLE', 'Extension service is unreachable')
    } else if (!res.destroyed) res.destroy()
  })
  req.on('error', () => upstream.destroy())
  res.on('close', () => {
    if (!upstream.destroyed && !res.writableFinished) upstream.destroy()
  })
  if (req.method === 'GET' || req.method === 'HEAD') upstream.end()
  else req.pipe(upstream)
}
