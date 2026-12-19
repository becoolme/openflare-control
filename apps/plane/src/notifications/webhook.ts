import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { OfControlError } from 'openflare-control'
import {
  createPinnedLookup,
  globallyRoutableIp,
  internalHostname,
  resolvesGloballyRoutable,
  unbracketIpLiteral,
  type AddressGuard,
  type OutboundDnsLookup,
} from '../outboundUrl.js'

export const WEBHOOK_TIMEOUT_MS = 10_000
export const WEBHOOK_MAX_REQUEST_BYTES = 64 * 1024
export const WEBHOOK_MAX_RESPONSE_BYTES = 64 * 1024
export const WEBHOOK_MAX_URL_LENGTH = 2048

export const SIGNATURE_HEADER = 'x-openflare-signature'
export const TIMESTAMP_HEADER = 'x-openflare-timestamp'
export const EVENT_HEADER = 'x-openflare-event'
export const DELIVERY_HEADER = 'x-openflare-delivery'

/** Network policy for webhook egress. Production leaves every field unset. */
export interface WebhookNetworkPolicy {
  /** Allow plain `http://` targets (PLANE_NOTIFICATIONS_ALLOW_HTTP=1). */
  allowHttp?: boolean
  dnsLookup?: OutboundDnsLookup
  /** Test-only: permit non-public addresses (e.g. a loopback test server). */
  addressGuard?: AddressGuard
  timeoutMs?: number
}

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`
}

/**
 * Signature over `${timestamp}.${rawBody}` — binding the timestamp lets a
 * receiver reject replays older than its tolerance window.
 */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`
}

/** Reference verifier (also used by tests); mirrors docs/notifications.md. */
export function verifyWebhookSignature(
  secret: string,
  header: string,
  timestamp: string,
  body: string,
  nowS = Math.floor(Date.now() / 1000),
  toleranceS = 300
): boolean {
  const ts = Number(timestamp)
  if (!Number.isInteger(ts) || Math.abs(nowS - ts) > toleranceS) return false
  const expected = Buffer.from(signWebhook(secret, ts, body))
  return header
    .split(',')
    .map((part) => Buffer.from(part.trim()))
    .some((got) => got.length === expected.length && timingSafeEqual(got, expected))
}

/**
 * Syntactic + DNS validation at create/update time. Delivery re-validates at
 * connect time through the pinned lookup (DNS may change after creation).
 */
export async function assertWebhookUrl(raw: string, policy: WebhookNetworkPolicy): Promise<URL> {
  if (raw.length > WEBHOOK_MAX_URL_LENGTH) throw new OfControlError(400, 'webhook url is too long')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new OfControlError(400, 'webhook url must be an absolute URL')
  }
  if (url.protocol !== 'https:' && !(policy.allowHttp && url.protocol === 'http:')) {
    throw new OfControlError(
      400,
      policy.allowHttp ? 'webhook url must use http(s)' : 'webhook url must use https'
    )
  }
  if (url.username || url.password) {
    throw new OfControlError(400, 'webhook url must not embed credentials')
  }
  if (url.hash) throw new OfControlError(400, 'webhook url must not contain a fragment')
  const host = unbracketIpLiteral(url.hostname)
  if (!host || internalHostname(host)) {
    throw new OfControlError(400, 'webhook url must point at a public host')
  }
  const allowed = await resolvesGloballyRoutable(
    host,
    policy.dnsLookup ?? (dnsLookup as unknown as OutboundDnsLookup),
    policy.addressGuard ?? globallyRoutableIp
  )
  if (!allowed) {
    throw new OfControlError(
      400,
      'webhook url must resolve only to public addresses (private, loopback, link-local and metadata ranges are blocked)'
    )
  }
  return url
}

/** Display form: credential-length path segments and the query string are elided. */
export function maskWebhookUrl(raw: string): string {
  try {
    const url = new URL(raw)
    const secretMaterial = new Set(webhookUrlSecrets(raw).slice(1))
    const pathname = url.pathname
      .split('/')
      .map((segment) => (secretMaterial.has(segment) ? '…' : segment))
      .join('/')
    return `${url.protocol}//${url.host}${pathname}${url.search ? '?…' : ''}`
  } catch {
    return '***'
  }
}

export function webhookUrlSecrets(raw: string): string[] {
  const secrets = [raw]
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return secrets
  }
  const candidates = [...url.pathname.split('/').filter(Boolean), ...[...url.searchParams.values()]]
  for (const candidate of candidates) {
    if (candidate.length < 16) continue
    secrets.push(candidate)
    try {
      secrets.push(decodeURIComponent(candidate))
    } catch {
      continue
    }
  }
  return secrets
}

export interface DeliveryResult {
  ok: boolean
  statusCode?: number
  error?: string
  /** True when retrying cannot help (policy block, 4xx, redirect). */
  permanent?: boolean
}

export interface WebhookRequest {
  url: string
  secret?: string
  body: string
  eventType: string
  deliveryId: string
  timestamp?: number
  /** Notification JSON is the historical default; batched logs use NDJSON. */
  contentType?: string
  /** Transport-specific hard body cap. Defaults to the notification cap. */
  maxRequestBytes?: number
  userAgent?: string
}

function classifyStatus(status: number): DeliveryResult {
  if (status >= 200 && status < 300) return { ok: true, statusCode: status }
  if (status >= 300 && status < 400) {
    return {
      ok: false,
      statusCode: status,
      permanent: true,
      error: `receiver answered ${status}; redirects are not followed`,
    }
  }
  const retryable = status >= 500 || status === 408 || status === 429
  return {
    ok: false,
    statusCode: status,
    permanent: !retryable,
    error: `receiver answered ${status}`,
  }
}

/**
 * POST one delivery. Generic webhooks are signed; Slack messages are not,
 * because Slack authenticates the secret incoming-webhook URL instead. Never
 * follows redirects, re-validates every
 * resolved address at connect time, caps request and response size, and
 * bounds the whole exchange with a timeout.
 */
export function sendWebhook(
  req: WebhookRequest,
  policy: WebhookNetworkPolicy
): Promise<DeliveryResult> {
  return new Promise((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (result: DeliveryResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }
    const bodyBytes = Buffer.byteLength(req.body, 'utf8')
    const maxRequestBytes = req.maxRequestBytes ?? WEBHOOK_MAX_REQUEST_BYTES
    if (bodyBytes > maxRequestBytes) {
      finish({
        ok: false,
        permanent: true,
        error: `payload exceeds ${Math.floor(maxRequestBytes / 1024)} KiB`,
      })
      return
    }
    let url: URL
    try {
      url = new URL(req.url)
    } catch {
      finish({ ok: false, permanent: true, error: 'invalid webhook url' })
      return
    }
    const isHttps = url.protocol === 'https:'
    if (!isHttps && !(policy.allowHttp && url.protocol === 'http:')) {
      finish({ ok: false, permanent: true, error: 'webhook url scheme is not allowed' })
      return
    }
    if (url.username || url.password) {
      finish({ ok: false, permanent: true, error: 'webhook url must not embed credentials' })
      return
    }
    const guard = policy.addressGuard ?? globallyRoutableIp
    // Node skips the custom lookup for IP literals, so check them here.
    const literal = unbracketIpLiteral(url.hostname)
    if (isIP(literal) && !guard(literal)) {
      finish({ ok: false, permanent: true, error: 'webhook IP literal is not globally routable' })
      return
    }
    const timestamp = req.timestamp ?? Math.floor(Date.now() / 1000)
    const timeoutMs = policy.timeoutMs ?? WEBHOOK_TIMEOUT_MS
    const lookup = createPinnedLookup(
      policy.dnsLookup ?? (dnsLookup as unknown as OutboundDnsLookup),
      'webhook',
      guard
    )
    const onResponse = (response: IncomingMessage) => {
      const status = response.statusCode ?? 0
      let total = 0
      // Drain (bounded) so the socket closes cleanly; the body is not stored.
      response.on('data', (chunk: Buffer) => {
        total += chunk.byteLength
        if (total > WEBHOOK_MAX_RESPONSE_BYTES) {
          response.destroy()
          finish(classifyStatus(status))
        }
      })
      response.on('end', () => finish(classifyStatus(status)))
      response.on('error', () => finish(classifyStatus(status)))
    }
    let request: ReturnType<typeof httpsRequest>
    try {
      request = (isHttps ? httpsRequest : httpRequest)(
        url,
        {
          method: 'POST',
          agent: false,
          lookup,
          headers: {
            'content-type': req.contentType ?? 'application/json',
            'content-length': String(bodyBytes),
            'user-agent': req.userAgent ?? 'openflare-notifications/1',
            [EVENT_HEADER]: req.eventType,
            [DELIVERY_HEADER]: req.deliveryId,
            ...(req.secret
              ? {
                  [TIMESTAMP_HEADER]: String(timestamp),
                  [SIGNATURE_HEADER]: signWebhook(req.secret, timestamp, req.body),
                }
              : {}),
          },
        },
        onResponse
      )
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
      return
    }
    timer = setTimeout(() => {
      request.destroy(new Error('webhook delivery timed out'))
      finish({ ok: false, error: `timed out after ${timeoutMs}ms` })
    }, timeoutMs)
    timer.unref?.()
    request.on('error', (error) => {
      const message = error.message
      const blocked = /not globally routable|non-public|is internal/.test(message)
      finish({ ok: false, permanent: blocked, error: message })
    })
    request.end(req.body)
  })
}
