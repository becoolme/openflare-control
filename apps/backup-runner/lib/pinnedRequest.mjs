import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import {
  BLOCKED_EGRESS_HOST_MESSAGE,
  createPinnedLookup,
  defaultResolve,
  loopbackOrMetadataHostname,
  normalizeHostname,
  privateNetworkOrPublicIp,
} from './egress.mjs'
import {
  bindResponseTimeout,
  createHttpTimeout,
  HttpRequestTimeoutError,
} from './fetchWithTimeout.mjs'

/**
 * HTTP transport for S3 requests that resolves the destination through a
 * pinned lookup. Global `fetch` (undici) does not expose its resolver without
 * an SDK dependency, and the runner image deliberately carries none, so this
 * speaks `node:http(s)` directly and returns a standard `Response`.
 *
 * `lookup` is the connect-time hook: the address guard runs on the answers
 * that are about to be dialled, so a DNS answer that changes after
 * registration (rebinding, compromised resolver, short TTL) cannot redirect a
 * signed upload to loopback or a cloud metadata endpoint. IP-literal
 * destinations skip `lookup`, so they are checked synchronously here first.
 */

const NULL_BODY_STATUS = new Set([204, 205, 304])
// Even when an upload is allowed minutes for a large artifact, a socket that
// produces no bytes for a minute is dead rather than merely slow.
const PINNED_SOCKET_IDLE_TIMEOUT_MAX_MS = 60_000

function bodyLength(body) {
  return body instanceof Uint8Array ? body.length : null
}

function responseFromNode(res) {
  const status = res.statusCode ?? 0
  if (NULL_BODY_STATUS.has(status)) {
    res.resume()
    return new Response(null, { status })
  }
  return new Response(Readable.toWeb(res), { status, headers: res.headers })
}

/**
 * @param {{ resolve?: (hostname: string, options: { all: true }) =>
 *   Promise<Array<{ address: string, family: number }>>,
 *   isAllowed?: (address: string) => boolean,
 *   isHostnameBlocked?: (hostname: string) => boolean,
 *   label?: string,
 *   socketIdleTimeoutMaxMs?: number }} [policy]
 * @returns {(url: string, init?: RequestInit, timeoutMs?: number) => Promise<Response>}
 */
export function createPinnedRequest({
  resolve = defaultResolve,
  isAllowed = privateNetworkOrPublicIp,
  isHostnameBlocked = loopbackOrMetadataHostname,
  label = 'S3 endpoint',
  socketIdleTimeoutMaxMs = PINNED_SOCKET_IDLE_TIMEOUT_MAX_MS,
} = {}) {
  if (!Number.isSafeInteger(socketIdleTimeoutMaxMs) || socketIdleTimeoutMaxMs < 1) {
    throw new Error('socket idle timeout must be a positive integer')
  }
  const lookup = createPinnedLookup(resolve, {
    label,
    isAllowed,
    blockedHostname: isHostnameBlocked,
  })

  return function pinnedRequest(url, init = {}, timeoutMs = 60_000) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error('HTTP timeout must be a positive integer')
    }
    const target = new URL(url)
    const transport =
      target.protocol === 'https:' ? httpsRequest : target.protocol === 'http:' ? httpRequest : null
    if (!transport) {
      throw new Error(`unsupported S3 endpoint protocol: ${target.protocol}`)
    }

    // IP literals never reach the DNS lookup, so vet them before connecting.
    const host = normalizeHostname(target.hostname)
    if (isIP(host) ? !isAllowed(host) : isHostnameBlocked(host)) {
      return Promise.reject(new Error(`${label} ${BLOCKED_EGRESS_HOST_MESSAGE}`))
    }

    const headers = { ...(init.headers ?? {}) }
    const length = bodyLength(init.body)
    if (length !== null && !hasHeader(headers, 'content-length')) {
      headers['content-length'] = String(length)
    }

    const timeout = createHttpTimeout(timeoutMs, init.signal)
    const socketIdleTimeoutMs = Math.min(timeoutMs, socketIdleTimeoutMaxMs)

    const request = new Promise((resolve, reject) => {
      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        init.body?.destroy?.()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
      const req = transport(target, {
        method: init.method ?? 'GET',
        headers,
        lookup,
        signal: timeout.controller.signal,
        agent: false,
      })
      // The absolute deadline alone can be minutes for a large upload. Bound
      // silence much more tightly, while any steady trickle still gets the
      // original total budget. This stays active after response headers, so a
      // stalled response body cannot pin the single-flight backup runner.
      req.setTimeout(socketIdleTimeoutMs, () => {
        timeout.fail(new HttpRequestTimeoutError(socketIdleTimeoutMs))
      })
      req.on('error', fail)
      req.on('response', (res) => {
        if (settled) return
        settled = true
        resolve(responseFromNode(res))
      })
      const body = init.body
      if (body === undefined || body === null) {
        req.end()
      } else if (typeof body.pipe === 'function') {
        body.on('error', fail)
        body.pipe(req)
      } else {
        req.end(body)
      }
    })

    return Promise.race([request, timeout.promise]).then(
      (response) => bindResponseTimeout(response, timeout),
      (error) => {
        timeout.clear()
        throw error
      }
    )
  }
}

function hasHeader(headers, name) {
  return Object.keys(headers).some((key) => key.toLowerCase() === name)
}
