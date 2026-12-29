import { createHash, createHmac } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import {
  createPinnedLookup,
  loopbackOrMetadataHostname,
  privateNetworkOrPublicIp,
  unbracketIpLiteral,
  type AddressGuard,
  type OutboundDnsLookup,
} from './outboundUrl.js'

/**
 * Minimal S3 SigV4 client for container volume backups. The plane holds the
 * destination credentials; the cell only ever sees short-lived presigned
 * part-upload URLs, never a key. Zero-dependency like the backup-runner's
 * uploader, and path-style (`${endpoint}/${bucket}/${key}`) for the same
 * reason: every S3-compatible store (MinIO, Ceph, R2) accepts it.
 *
 * Plane-dialed requests (everything except the presign helpers, which only
 * build a URL for the cell) go through a pinned transport: the destination
 * hostname is resolved through `createPinnedLookup` under the
 * `private-network` guard at connect time, so a hostname that passed the
 * creation-time check in `admin/backups.ts` and later rebinds to loopback,
 * link-local or a cloud metadata address is refused before any signed
 * request is dialed — the same policy the backup-runner applies. Redirects
 * are not followed.
 */

/** Network policy for plane-dialed S3 requests. Production leaves every
 *  field unset; tests inject a loopback-permitting guard / resolver. */
export interface S3TransportOptions {
  dnsLookup?: OutboundDnsLookup
  addressGuard?: AddressGuard
  blockedHostname?: (hostname: string) => boolean
}

const NULL_BODY_STATUS = new Set([204, 205, 304])

interface PinnedRequestInit {
  method: string
  headers: Record<string, string>
  body?: string | Uint8Array
  signal?: AbortSignal
}

/**
 * One SIGV4-signed request over `node:http(s)` whose DNS answer is vetted in
 * the connect-time lookup. IP literals never reach that lookup, so they are
 * checked synchronously here against the same guard.
 */
function pinnedRequest(
  urlString: string,
  init: PinnedRequestInit,
  options?: S3TransportOptions
): Promise<Response> {
  const url = new URL(urlString)
  const transport =
    url.protocol === 'https:' ? httpsRequest : url.protocol === 'http:' ? httpRequest : null
  if (!transport) throw new Error(`S3 endpoint protocol is not allowed: ${url.protocol}`)
  const guard = options?.addressGuard ?? privateNetworkOrPublicIp
  const blockedHostname = options?.blockedHostname ?? loopbackOrMetadataHostname
  const host = unbracketIpLiteral(url.hostname)
  if (
    !host ||
    (isIP(host) ? !guard(host) : blockedHostname(host) || host.includes(':') || host.includes('%'))
  ) {
    throw new Error(
      'S3 endpoint host is not allowed — loopback, link-local and cloud metadata endpoints are rejected'
    )
  }
  const lookup = createPinnedLookup(
    options?.dnsLookup ?? (dnsLookup as unknown as OutboundDnsLookup),
    'S3 endpoint',
    guard,
    blockedHostname
  )
  const headers: Record<string, string> = { ...init.headers }
  if (
    init.body !== undefined &&
    !Object.keys(headers).some((name) => name.toLowerCase() === 'content-length')
  ) {
    headers['content-length'] = String(Buffer.byteLength(init.body))
  }
  return new Promise<Response>((resolvePromise, rejectPromise) => {
    let settled = false
    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      rejectPromise(error instanceof Error ? error : new Error(String(error)))
    }
    const req = transport(
      url,
      {
        method: init.method,
        headers,
        lookup,
        agent: false,
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (res) => {
        settled = true
        const statusCode = res.statusCode ?? 0
        const status = statusCode >= 200 && statusCode <= 599 ? statusCode : 502
        const responseHeaders: Record<string, string> = {}
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue
          responseHeaders[name] = Array.isArray(value) ? value.join(', ') : value
        }
        if (NULL_BODY_STATUS.has(status) || init.method.toUpperCase() === 'HEAD') {
          res.resume()
          resolvePromise(new Response(null, { status, headers: responseHeaders }))
          return
        }
        resolvePromise(
          new Response(Readable.toWeb(res) as ReadableStream, { status, headers: responseHeaders })
        )
      }
    )
    req.on('error', fail)
    if (init.body === undefined) req.end()
    else req.end(init.body)
  })
}

export interface S3Destination {
  endpoint: string
  bucket: string
  accessKey: string
  secretKey: string
  region: string
  prefix: string
}

export interface S3Part {
  n: number
  etag: string
}

const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()

/** RFC 3986 unreserved-only encoding, as SigV4 canonicalization requires. */
export function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase()
  )
}

function amzDates(now: Date): { amzDate: string; dateStamp: string } {
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  return { amzDate, dateStamp: amzDate.slice(0, 8) }
}

function signingKey(secretKey: string, dateStamp: string, region: string, service: string) {
  let key = hmac(`AWS4${secretKey}`, dateStamp)
  key = hmac(key, region)
  key = hmac(key, service)
  return hmac(key, 'aws4_request')
}

function canonicalQuery(params: Array<[string, string]>): string {
  return params
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

/** Path of an object URL as S3 canonicalizes it: each segment encoded once. */
function canonicalPath(pathname: string): string {
  return pathname
    .split('/')
    .map((seg) => rfc3986(decodeURIComponent(seg)))
    .join('/')
}

/**
 * SigV4 query-string presign (`X-Amz-Signature` in the URL, only `host`
 * signed, `UNSIGNED-PAYLOAD`). Generic over the URL so it can be checked
 * against AWS's published example verbatim.
 */
export function presignUrl(input: {
  method: string
  url: string
  region: string
  accessKey: string
  secretKey: string
  expiresSec: number
  now?: Date
  service?: string
}): string {
  const url = new URL(input.url)
  const service = input.service ?? 's3'
  const { amzDate, dateStamp } = amzDates(input.now ?? new Date())
  const scope = `${dateStamp}/${input.region}/${service}/aws4_request`
  const params: Array<[string, string]> = [...url.searchParams.entries()]
  params.push(
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${input.accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(Math.trunc(input.expiresSec))],
    ['X-Amz-SignedHeaders', 'host']
  )
  const query = canonicalQuery(params)
  const path = canonicalPath(url.pathname)
  const canonicalRequest = [
    input.method.toUpperCase(),
    path,
    query,
    `host:${url.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const signature = createHmac(
    'sha256',
    signingKey(input.secretKey, dateStamp, input.region, service)
  )
    .update(stringToSign)
    .digest('hex')
  return `${url.protocol}//${url.host}${path}?${query}&X-Amz-Signature=${signature}`
}

/** Header-signed SigV4 request (server-side calls the plane makes itself). */
export function signRequest(input: {
  method: string
  url: string
  region: string
  accessKey: string
  secretKey: string
  body?: string | Uint8Array
  now?: Date
  service?: string
}): { url: string; headers: Record<string, string> } {
  const url = new URL(input.url)
  const service = input.service ?? 's3'
  const { amzDate, dateStamp } = amzDates(input.now ?? new Date())
  const payloadHash = sha256Hex(input.body ?? '')
  const scope = `${dateStamp}/${input.region}/${service}/aws4_request`
  const query = canonicalQuery([...url.searchParams.entries()])
  const path = canonicalPath(url.pathname)
  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [
    input.method.toUpperCase(),
    path,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const signature = createHmac(
    'sha256',
    signingKey(input.secretKey, dateStamp, input.region, service)
  )
    .update(stringToSign)
    .digest('hex')
  return {
    url: `${url.protocol}//${url.host}${path}${query ? `?${query}` : ''}`,
    headers: {
      authorization:
        `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
    },
  }
}

/** Path-style object URL with an optional query (`uploads`, `uploadId=…`). */
export function objectUrl(dest: S3Destination, key: string, query?: Record<string, string>) {
  const base = dest.endpoint.replace(/\/+$/, '')
  const path = `/${rfc3986(dest.bucket)}/${key.split('/').map(rfc3986).join('/')}`
  const qs = query
    ? Object.entries(query)
        .map(([k, v]) => (v === '' ? rfc3986(k) : `${rfc3986(k)}=${rfc3986(v)}`))
        .join('&')
    : ''
  return `${base}${path}${qs ? `?${qs}` : ''}`
}

/** Object key under the destination prefix. */
export function prefixedKey(dest: S3Destination, rest: string): string {
  const prefix = dest.prefix.replace(/^\/+|\/+$/g, '')
  return prefix ? `${prefix}/${rest}` : rest
}

export class S3RequestError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

const xmlText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function xmlTag(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)
  return m
    ? m[1]!
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
    : null
}

async function send(
  dest: S3Destination,
  method: string,
  url: string,
  body?: string,
  options?: S3TransportOptions,
  signal?: AbortSignal
): Promise<{ status: number; text: string }> {
  const signed = signRequest({
    method,
    url,
    region: dest.region,
    accessKey: dest.accessKey,
    secretKey: dest.secretKey,
    body,
  })
  let res: Response
  try {
    res = await pinnedRequest(
      signed.url,
      {
        method,
        headers: {
          ...signed.headers,
          ...(body !== undefined ? { 'content-type': 'application/xml' } : {}),
        },
        body,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
      },
      options
    )
  } catch (error) {
    // Transport errors quote the URL host only; the endpoint never carries
    // credentials (rejected on write, and signing rebuilds the URL without
    // userinfo), so the message is safe to surface.
    throw new S3RequestError(
      `S3 ${method} failed: ${error instanceof Error ? error.message : String(error)}`,
      0
    )
  }
  const text = await res.text().catch(() => '')
  return { status: res.status, text }
}

function s3Error(op: string, status: number, text: string): S3RequestError {
  const code = xmlTag(text, 'Code')
  const message = xmlTag(text, 'Message')
  return new S3RequestError(
    `S3 ${op} failed: HTTP ${status}${code ? ` ${code}` : ''}${message ? `: ${message.slice(0, 200)}` : ''}`,
    status
  )
}

export async function createMultipartUpload(
  dest: S3Destination,
  key: string,
  options?: S3TransportOptions
): Promise<string> {
  const res = await send(dest, 'POST', objectUrl(dest, key, { uploads: '' }), undefined, options)
  if (res.status < 200 || res.status >= 300)
    throw s3Error('CreateMultipartUpload', res.status, res.text)
  const uploadId = xmlTag(res.text, 'UploadId')
  if (!uploadId)
    throw new S3RequestError('S3 CreateMultipartUpload returned no UploadId', res.status)
  return uploadId
}

export function presignUploadPart(
  dest: S3Destination,
  key: string,
  uploadId: string,
  partNumber: number,
  expiresSec: number,
  now?: Date
): string {
  return presignUrl({
    method: 'PUT',
    url: objectUrl(dest, key, { partNumber: String(partNumber), uploadId }),
    region: dest.region,
    accessKey: dest.accessKey,
    secretKey: dest.secretKey,
    expiresSec,
    now,
  })
}

export function presignGetObject(
  dest: S3Destination,
  key: string,
  expiresSec: number,
  now?: Date
): string {
  return presignUrl({
    method: 'GET',
    url: objectUrl(dest, key),
    region: dest.region,
    accessKey: dest.accessKey,
    secretKey: dest.secretKey,
    expiresSec,
    now,
  })
}

export async function completeMultipartUpload(
  dest: S3Destination,
  key: string,
  uploadId: string,
  parts: readonly S3Part[],
  options?: S3TransportOptions
): Promise<void> {
  const body =
    '<CompleteMultipartUpload>' +
    parts
      // ETags go back exactly as S3 returned them, quotes included; text
      // content needs only &, < and > escaped (what the AWS SDKs send).
      .map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${xmlText(p.etag)}</ETag></Part>`)
      .join('') +
    '</CompleteMultipartUpload>'
  const res = await send(dest, 'POST', objectUrl(dest, key, { uploadId }), body, options)
  // S3 may answer 200 and still report an <Error> in the body.
  if (res.status < 200 || res.status >= 300 || /<Error>/.test(res.text)) {
    throw s3Error('CompleteMultipartUpload', res.status, res.text)
  }
}

export async function abortMultipartUpload(
  dest: S3Destination,
  key: string,
  uploadId: string,
  options?: S3TransportOptions
): Promise<void> {
  const res = await send(dest, 'DELETE', objectUrl(dest, key, { uploadId }), undefined, options)
  // 404 NoSuchUpload: already completed/aborted — the goal state.
  if (res.status !== 404 && (res.status < 200 || res.status >= 300)) {
    throw s3Error('AbortMultipartUpload', res.status, res.text)
  }
}

/** Independent object measurement for post-completion verification. Uses
 * the same SigV4 signing as every other request but reads headers, so it
 * does not go through the text-only send() helper. */
export async function headObject(
  dest: S3Destination,
  key: string,
  options?: S3TransportOptions
): Promise<{ contentLength: number; etag: string | null; encrypted: boolean }> {
  const url = objectUrl(dest, key)
  const signed = signRequest({
    method: 'HEAD',
    url,
    region: dest.region,
    accessKey: dest.accessKey,
    secretKey: dest.secretKey,
  })
  let res: Response
  try {
    res = await pinnedRequest(
      signed.url,
      { method: 'HEAD', headers: signed.headers, signal: AbortSignal.timeout(30_000) },
      options
    )
  } catch (error) {
    throw new S3RequestError(
      `S3 HEAD failed: ${error instanceof Error ? error.message : String(error)}`,
      0
    )
  }
  if (res.status < 200 || res.status >= 300) {
    throw new S3RequestError(`S3 HeadObject failed: HTTP ${res.status}`, res.status)
  }
  const contentLength = Number(res.headers.get('content-length') ?? -1)
  // SSE-KMS and SSE-C objects carry ETags that are not md5-derived.
  const sse = res.headers.get('x-amz-server-side-encryption') ?? ''
  const encrypted =
    sse.startsWith('aws:kms') ||
    res.headers.get('x-amz-server-side-encryption-customer-algorithm') !== null
  return { contentLength, etag: res.headers.get('etag'), encrypted }
}

/** Idle bound for streaming an object body: the read is aborted when no
 * chunk arrives for this long, so a stalled store cannot hold the call
 * forever while steady progress on a large object is never cut off. */
const OBJECT_READ_IDLE_TIMEOUT_MS = 30_000

/**
 * Stream an object and compute its SHA-256 without buffering it. Reading
 * stops once more than `maxBytes` bytes have arrived: the returned byte
 * count is then already past any acceptable length, so the caller treats
 * the digest as a mismatch rather than reading an unbounded body.
 */
export async function getObjectSha256(
  dest: S3Destination,
  key: string,
  maxBytes: number,
  options?: S3TransportOptions
): Promise<{ sha256: string; bytes: number }> {
  const url = objectUrl(dest, key)
  const signed = signRequest({
    method: 'GET',
    url,
    region: dest.region,
    accessKey: dest.accessKey,
    secretKey: dest.secretKey,
  })
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const armIdleTimer = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => controller.abort(), OBJECT_READ_IDLE_TIMEOUT_MS)
    timer.unref?.()
  }
  armIdleTimer()
  let res: Response
  try {
    res = await pinnedRequest(
      signed.url,
      { method: 'GET', headers: signed.headers, signal: controller.signal },
      options
    )
  } catch (error) {
    if (timer) clearTimeout(timer)
    throw new S3RequestError(
      `S3 GET failed: ${error instanceof Error ? error.message : String(error)}`,
      0
    )
  }
  if (res.status < 200 || res.status >= 300) {
    if (timer) clearTimeout(timer)
    await res.body?.cancel().catch(() => undefined)
    throw new S3RequestError(`S3 GetObject failed: HTTP ${res.status}`, res.status)
  }
  if (!res.body) {
    if (timer) clearTimeout(timer)
    throw new S3RequestError('S3 GetObject returned no body', res.status)
  }
  const hash = createHash('sha256')
  let bytes = 0
  const reader = res.body.getReader()
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        chunk = await reader.read()
      } catch (error) {
        throw new S3RequestError(
          `S3 GetObject failed: ${error instanceof Error ? error.message : String(error)}`,
          0
        )
      }
      if (chunk.done) break
      armIdleTimer()
      bytes += chunk.value.byteLength
      hash.update(chunk.value)
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
  } finally {
    if (timer) clearTimeout(timer)
    reader.releaseLock()
  }
  return { sha256: hash.digest('hex'), bytes }
}

/** Read at most `maxBytes` of a response body, then cancel the rest. S3
 * errors only need enough XML to extract `Code` and `Message`; a broken or
 * malicious destination must not be able to turn one failed PUT into an
 * unbounded plane-memory allocation. */
async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      if (remaining <= 0) {
        await reader.cancel().catch(() => undefined)
        break
      }
      const chunk = value.byteLength > remaining ? value.slice(0, remaining) : value
      chunks.push(chunk)
      total += chunk.byteLength
      if (chunk.byteLength < value.byteLength || total >= maxBytes) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
  } catch {
    // ignore: error detail is best-effort; the status code is the authoritative part.
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

/** Write one complete object. Log export batches are small enough for a
 * single PUT; multipart remains the large volume-backup path. */
export async function putObject(
  dest: S3Destination,
  key: string,
  body: string | Uint8Array,
  contentType: string,
  options?: S3TransportOptions,
  timeoutMs = 30_000
): Promise<{ etag: string | null }> {
  return putBytes(dest, objectUrl(dest, key), body, contentType, 'PutObject', options, timeoutMs)
}

/** Upload one part of a multipart upload the plane itself drives (the
 * part body is signed, unlike the presigned parts a cell uploads). */
export async function uploadPart(
  dest: S3Destination,
  key: string,
  uploadId: string,
  partNumber: number,
  body: Uint8Array,
  options?: S3TransportOptions,
  timeoutMs = 5 * 60_000
): Promise<S3Part> {
  const { etag } = await putBytes(
    dest,
    objectUrl(dest, key, { partNumber: String(partNumber), uploadId }),
    body,
    'application/octet-stream',
    'UploadPart',
    options,
    timeoutMs
  )
  if (!etag) throw new S3RequestError('S3 UploadPart returned no ETag', 0)
  return { n: partNumber, etag }
}

async function putBytes(
  dest: S3Destination,
  url: string,
  body: string | Uint8Array,
  contentType: string,
  op: string,
  options: S3TransportOptions | undefined,
  timeoutMs: number
): Promise<{ etag: string | null }> {
  const signed = signRequest({
    method: 'PUT',
    url,
    region: dest.region,
    accessKey: dest.accessKey,
    secretKey: dest.secretKey,
    body,
  })
  let res: Response
  try {
    res = await pinnedRequest(
      signed.url,
      {
        method: 'PUT',
        headers: { ...signed.headers, 'content-type': contentType },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      },
      options
    )
  } catch (error) {
    throw new S3RequestError(
      `S3 PUT failed: ${error instanceof Error ? error.message : String(error)}`,
      0
    )
  }
  if (res.status < 200 || res.status >= 300) {
    const text = await readBoundedResponseText(res, 16 * 1024)
    throw s3Error(op, res.status, text)
  }
  // A PUT success carries no XML the caller needs. Do not let a broken
  // endpoint keep the batch open by streaming an unnecessary success body.
  await res.body?.cancel().catch(() => undefined)
  return { etag: res.headers.get('etag') }
}

export async function deleteObject(
  dest: S3Destination,
  key: string,
  options?: S3TransportOptions,
  signal?: AbortSignal
): Promise<void> {
  const res = await send(dest, 'DELETE', objectUrl(dest, key), undefined, options, signal)
  if (res.status !== 404 && (res.status < 200 || res.status >= 300)) {
    throw s3Error('DeleteObject', res.status, res.text)
  }
}

/**
 * Stream one object. `null` = the object does not exist (404). The body is
 * handed to the caller unbuffered; a pending read that sees no chunk for
 * OBJECT_READ_IDLE_TIMEOUT_MS errors the stream, so a stalled store cannot
 * pin a cell fetch forever while a steady large transfer is never cut off.
 */
export async function getObjectStream(
  dest: S3Destination,
  key: string,
  options?: S3TransportOptions,
  idleTimeoutMs = OBJECT_READ_IDLE_TIMEOUT_MS
): Promise<{ body: ReadableStream<Uint8Array>; contentLength: number | null } | null> {
  const signed = signRequest({
    method: 'GET',
    url: objectUrl(dest, key),
    region: dest.region,
    accessKey: dest.accessKey,
    secretKey: dest.secretKey,
  })
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const armIdleTimer = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => controller.abort(new Error('S3 GetObject stalled')), idleTimeoutMs)
    timer.unref?.()
  }
  const stopIdleTimer = () => {
    if (timer) clearTimeout(timer)
    timer = undefined
  }
  armIdleTimer()
  let res: Response
  try {
    res = await pinnedRequest(
      signed.url,
      { method: 'GET', headers: signed.headers, signal: controller.signal },
      options
    )
  } catch (error) {
    stopIdleTimer()
    throw new S3RequestError(
      `S3 GET failed: ${error instanceof Error ? error.message : String(error)}`,
      0
    )
  }
  if (res.status === 404) {
    stopIdleTimer()
    await res.body?.cancel().catch(() => undefined)
    return null
  }
  if (res.status < 200 || res.status >= 300 || !res.body) {
    stopIdleTimer()
    const text = await readBoundedResponseText(res, 16 * 1024)
    throw s3Error('GetObject', res.status, text)
  }
  // Headers arrived. From here the timer runs only while a read is pending,
  // so a slow downstream consumer is never mistaken for a stalled store.
  stopIdleTimer()
  const header = res.headers.get('content-length')
  const contentLength = header !== null && /^\d+$/.test(header) ? Number(header) : null
  const reader = res.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(stream) {
      try {
        armIdleTimer()
        const chunk = await reader.read()
        stopIdleTimer()
        if (chunk.done) {
          stream.close()
          return
        }
        stream.enqueue(chunk.value)
      } catch (error) {
        stopIdleTimer()
        // A throw from pull() errors the stream for the consumer.
        throw new S3RequestError(
          `S3 GetObject failed: ${error instanceof Error ? error.message : String(error)}`,
          0
        )
      }
    },
    async cancel(reason) {
      stopIdleTimer()
      await reader.cancel(reason).catch(() => undefined)
    },
  })
  return { body, contentLength }
}

/** Read one object fully into memory, refusing bodies past `maxBytes`.
 * `null` = absent. */
export async function getObjectBytes(
  dest: S3Destination,
  key: string,
  maxBytes: number,
  options?: S3TransportOptions
): Promise<Uint8Array | null> {
  const object = await getObjectStream(dest, key, options)
  if (!object) return null
  if (object.contentLength !== null && object.contentLength > maxBytes) {
    await object.body.cancel().catch(() => undefined)
    throw new S3RequestError(`S3 object exceeds ${maxBytes} bytes`, 0)
  }
  const reader = object.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new S3RequestError(`S3 object exceeds ${maxBytes} bytes`, 0)
    }
    chunks.push(value)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

/** Existence + size probe. `null` = absent (404); other failures throw. */
export async function statObject(
  dest: S3Destination,
  key: string,
  options?: S3TransportOptions
): Promise<{ contentLength: number } | null> {
  try {
    const head = await headObject(dest, key, options)
    return { contentLength: head.contentLength }
  } catch (error) {
    if (error instanceof S3RequestError && error.status === 404) return null
    throw error
  }
}

export interface S3ListedObject {
  key: string
  lastModified: Date
  size: number
}

/** Bucket-level URL (no object key) for bucket operations such as list. */
function bucketUrl(dest: S3Destination, query: Array<[string, string]>): string {
  const base = dest.endpoint.replace(/\/+$/, '')
  const qs = query.map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).join('&')
  return `${base}/${rfc3986(dest.bucket)}${qs ? `?${qs}` : ''}`
}

/**
 * One ListObjectsV2 page under `prefix` (an absolute key prefix, already
 * including the destination prefix). Returns the continuation token for the
 * next page, or `null` once the listing is complete.
 */
export async function listObjectsV2(
  dest: S3Destination,
  prefix: string,
  continuationToken: string | null,
  options?: S3TransportOptions,
  maxKeys = 1000
): Promise<{ objects: S3ListedObject[]; nextContinuationToken: string | null }> {
  const query: Array<[string, string]> = [
    ['list-type', '2'],
    ['max-keys', String(maxKeys)],
    ['prefix', prefix],
  ]
  if (continuationToken) query.push(['continuation-token', continuationToken])
  const res = await send(dest, 'GET', bucketUrl(dest, query), undefined, options)
  if (res.status < 200 || res.status >= 300) throw s3Error('ListObjectsV2', res.status, res.text)
  const objects: S3ListedObject[] = []
  for (const match of res.text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1]!
    const key = xmlTag(block, 'Key')
    const lastModified = xmlTag(block, 'LastModified')
    const size = xmlTag(block, 'Size')
    if (key === null || lastModified === null) continue
    const modified = new Date(lastModified)
    if (Number.isNaN(modified.getTime())) continue
    objects.push({ key, lastModified: modified, size: size === null ? 0 : Number(size) })
  }
  const truncated = xmlTag(res.text, 'IsTruncated') === 'true'
  const next = truncated ? xmlTag(res.text, 'NextContinuationToken') : null
  if (truncated && !next) {
    throw new S3RequestError('S3 ListObjectsV2 truncated without a continuation token', res.status)
  }
  return { objects, nextContinuationToken: next }
}
