/**
 * Streaming reverse proxy to the plane. Request and response bodies
 * flow through without buffering — bundle uploads can be hundreds of
 * MB and a buffered proxy would let a few parallel uploads exhaust the
 * console's memory. Plane keeps enforcing its own body-size limits at
 * the authoritative boundary.
 */
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { clientIp } from './session.mjs'

// Hop-by-hop headers belong to the client↔console hop only; forwarding
// them corrupts the upstream request (a stale content-length or a
// client transfer-encoding desyncs the stream).
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
])

export function createProxy({
  planeUrl,
  adminToken,
  forwardAuthorization = false,
  extraHeaders = {},
  unavailableCode = 'PLANE_UNAVAILABLE',
  unavailableMessage = 'the control plane is unreachable',
  trustProxy = false,
}) {
  const base = planeUrl.replace(/\/$/, '')
  return async function proxy(req, res, target) {
    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(key)) headers[key] = value
    }
    if (!forwardAuthorization) headers.authorization = `Bearer ${adminToken}`
    // Fixed console-set headers win over any client-supplied copy.
    for (const key of Object.keys(extraHeaders)) delete headers[key]
    Object.assign(headers, extraHeaders)
    delete headers.host
    delete headers.cookie
    // Only the console's own sign-in call may relay a client address.
    delete headers['x-openflare-client-ip']
    // Forwarding headers are client-controlled input: the plane trusts
    // X-Forwarded-For because the console is its trusted proxy, so a forged
    // client copy would become the recorded source address. Strip every
    // inbound variant; the vouched address is written below instead.
    delete headers['x-forwarded-for']
    delete headers.forwarded
    delete headers['x-real-ip']
    delete headers['x-forwarded-host']
    delete headers['x-forwarded-proto']
    // Cloudflare's client-address headers are only trustworthy when the
    // immediate peer really is a Cloudflare edge, which this hop cannot
    // establish (the console may sit behind CF, a generic proxy, or
    // nothing). The plane never bases a trust decision on them; relaying
    // a client-supplied copy would let any caller forge the recorded
    // address in downstream log/header copies. Behind a real Cloudflare
    // proxy the vouched address below is the edge hop Traefik/the socket
    // reports - safe, if less precise than the visitor address.
    delete headers['cf-connecting-ip']
    delete headers['true-client-ip']
    // Request bytes are streamed, so a client-supplied length cannot be
    // trusted across the proxy hop. undici recomputes valid upstream framing.
    delete headers['content-length']
    // undici transparently decodes compressed bodies; asking for identity
    // keeps the bytes we forward identical to what the headers describe.
    headers['accept-encoding'] = 'identity'
    // The single forwarding header the plane may read: the address the
    // console itself resolved for this hop, never client-supplied input.
    const vouched = clientIp(req, trustProxy)
    if (vouched) headers['x-forwarded-for'] = vouched
    const init = { method: req.method, headers, redirect: 'manual' }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      init.body = Readable.toWeb(req)
      init.duplex = 'half'
    }
    let upstream
    try {
      upstream = await fetch(`${base}${target}`, init)
    } catch (error) {
      console.error('[openflare-console] proxied upstream request failed:', error)
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: null,
          error: { code: unavailableCode, message: unavailableMessage },
        })
      )
      return
    }
    const out = {}
    upstream.headers.forEach((value, key) => {
      // Console sessions own every cookie on this origin. Headers.forEach
      // would also collapse multiple Set-Cookie values with ", " into one
      // invalid header, so never relay an upstream cookie.
      if (HOP_BY_HOP.has(key) || key === 'set-cookie') return
      out[key] = value
    })
    // The streamed body no longer matches a negotiated length/encoding —
    // forwarding either desyncs the client's framing.
    delete out['content-length']
    delete out['content-encoding']
    res.writeHead(upstream.status, out)
    // pipeline applies backpressure both ways and ends `res` — a slow
    // client can't pile the whole response up in memory.
    if (upstream.body) {
      try {
        await pipeline(Readable.fromWeb(upstream.body), res)
      } catch {
        if (!res.headersSent) res.writeHead(502).end()
        else res.destroy()
      }
      return
    }
    res.end()
  }
}
