import { createHash, createHmac } from 'node:crypto'

/**
 * Minimal S3 SigV4 client for container volume backups. The plane holds the
 * destination credentials; the cell only ever sees short-lived presigned
 * part-upload URLs, never a key. Zero-dependency like the backup-runner's
 * uploader, and path-style (`${endpoint}/${bucket}/${key}`) for the same
 * reason: every S3-compatible store (MinIO, Ceph, R2) accepts it.
 */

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

const sha256Hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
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
  body?: string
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
  body?: string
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
    res = await fetch(signed.url, {
      method,
      headers: {
        ...signed.headers,
        ...(body !== undefined ? { 'content-type': 'application/xml' } : {}),
      },
      body,
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    // fetch errors quote the URL; the endpoint never carries credentials
    // (validated on write), so the message is safe to surface.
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

export async function createMultipartUpload(dest: S3Destination, key: string): Promise<string> {
  const res = await send(dest, 'POST', objectUrl(dest, key, { uploads: '' }))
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
  parts: readonly S3Part[]
): Promise<void> {
  const body =
    '<CompleteMultipartUpload>' +
    parts
      // ETags go back exactly as S3 returned them, quotes included; text
      // content needs only &, < and > escaped (what the AWS SDKs send).
      .map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${xmlText(p.etag)}</ETag></Part>`)
      .join('') +
    '</CompleteMultipartUpload>'
  const res = await send(dest, 'POST', objectUrl(dest, key, { uploadId }), body)
  // S3 may answer 200 and still report an <Error> in the body.
  if (res.status < 200 || res.status >= 300 || /<Error>/.test(res.text)) {
    throw s3Error('CompleteMultipartUpload', res.status, res.text)
  }
}

export async function abortMultipartUpload(
  dest: S3Destination,
  key: string,
  uploadId: string
): Promise<void> {
  const res = await send(dest, 'DELETE', objectUrl(dest, key, { uploadId }))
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
  key: string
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
    res = await fetch(signed.url, {
      method: 'HEAD',
      headers: signed.headers,
      signal: AbortSignal.timeout(30_000),
    })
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
  maxBytes: number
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
    res = await fetch(signed.url, {
      method: 'GET',
      headers: signed.headers,
      signal: controller.signal,
    })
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

export async function deleteObject(dest: S3Destination, key: string): Promise<void> {
  const res = await send(dest, 'DELETE', objectUrl(dest, key))
  if (res.status !== 404 && (res.status < 200 || res.status >= 300)) {
    throw s3Error('DeleteObject', res.status, res.text)
  }
}
