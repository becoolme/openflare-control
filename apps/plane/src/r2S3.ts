import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { OfControlError, validOfBucketName } from 'openflare-control'
import type { AppDeps } from './routes.js'
import { secretContexts } from './secretContexts.js'
import { FailureBudget, insertAuditEvent, requestIdOf, requestIp } from './audit.js'
import { r2CellPayload } from './admin/services/r2.js'
import { rfc3986 } from './s3Client.js'
import { xmlEscape, xmlUnescape } from './r2S3Xml.js'

/**
 * S3-compatible data endpoint for R2 buckets (path style).
 *
 * The endpoint is plane-proxied so credentials stay in the control plane and
 * cells keep their own storage-isolation boundary: every object operation is
 * submitted as a scoped R2 cell op against the physical bucket id resolved
 * from the signed token's team, never from a caller-supplied scope field.
 *
 * Supported: SigV4 header and query-string (presigned URL) verification,
 * ListBuckets, HeadBucket, GetBucketLocation, ListObjectsV2, GET/HEAD/PUT/
 * DELETE object, and DeleteObjects (POST ?delete). Multipart uploads are not
 * implemented here because the cell op channel has no multipart operation.
 */

const MAX_OBJECT_BYTES = 4 * 1024 * 1024
const MAX_XML_BYTES = 1024 * 1024
const MAX_SKEW_MS = 15 * 60_000
const MAX_PRESIGN_EXPIRES_SEC = 7 * 24 * 60 * 60
const OP_WAIT_MS = 25_000
const MAX_LIST_PAGES = 1000
const MAX_LIST_EMPTY_PAGES = 5
const LIST_BUDGET_MS = 30_000
const RESERVED_TOP_LEVEL = new Set([
  'api',
  'healthz',
  'mcp',
  'oauth',
  '.well-known',
  'metrics',
  's3',
  'robots.txt',
  'favicon.ico',
])

const authFailureBudget = new FailureBudget(1000, 60_000, 'r2-s3-auth-failure')

export class S3Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {}
  ) {
    super(message)
    this.name = 'S3Error'
  }
}

export interface R2S3Token {
  id: string
  team_id: string
  label: string
  access_key_id: string
  bucket_id: string | null
  bucket_name: string | null
  secret_enc: string
}

interface R2S3Bucket {
  bucket_name: string
  bucket_id: string
  team_id: string
  cluster_id: string
  created_at: unknown
}

interface ParsedSigV4 {
  scheme: 'header' | 'query'
  accessKeyId: string
  dateStamp: string
  region: string
  service: string
  signedHeaders: string[]
  signature: string
  amzDate: string
  issuedAtMs: number
  expiresSec?: number
  payloadHashHeader?: string
}

const sha256Hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()

function signingKey(secret: string, dateStamp: string, region: string, service: string): Buffer {
  let key = hmac(`AWS4${secret}`, dateStamp)
  key = hmac(key, region)
  key = hmac(key, service)
  return hmac(key, 'aws4_request')
}

function parseAmzDate(value: string): number | null {
  if (!/^\d{8}T\d{6}Z$/.test(value)) return null
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new S3Error(400, 'InvalidURI', 'Could not parse the specified URI.')
  }
}

/** Canonical URI for S3 SigV4: each path segment encoded once, slashes kept. */
export function canonicalS3Uri(rawPath: string): string {
  return rawPath
    .split('/')
    .map((segment) => {
      let decoded = segment
      try {
        decoded = decodeURIComponent(segment)
      } catch {
        // ignore: keep the raw segment; the request parser rejects malformed escapes
      }
      return rfc3986(decoded)
    })
    .join('/')
}

/** Canonical query per SigV4: percent-decode then RFC 3986 encode and sort. */
export function canonicalS3Query(rawQuery: string, excludeSignature = false): string {
  if (!rawQuery) return ''
  const pairs: Array<[string, string]> = []
  for (const part of rawQuery.split('&')) {
    if (part === '') continue
    const index = part.indexOf('=')
    const rawKey = index < 0 ? part : part.slice(0, index)
    const rawValue = index < 0 ? '' : part.slice(index + 1)
    const key = decodeComponent(rawKey)
    if (excludeSignature && key === 'X-Amz-Signature') continue
    pairs.push([rfc3986(key), rfc3986(decodeComponent(rawValue))])
  }
  return pairs
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')
}

function headerValue(headers: Headers, name: string, url: URL): string | null {
  const value = headers.get(name)
  if (value !== null) return value
  return name === 'host' ? url.host : null
}

function canonicalHeaders(headers: Headers, url: URL, signedHeaders: readonly string[]): string {
  return signedHeaders
    .map((name) => {
      const raw = headerValue(headers, name, url)
      if (raw === null) {
        throw new S3Error(403, 'SignatureDoesNotMatch', `Signed header ${name} is missing.`)
      }
      return `${name}:${raw.trim().replace(/\s+/g, ' ')}\n`
    })
    .join('')
}

function parseCredential(credential: string): {
  accessKeyId: string
  dateStamp: string
  region: string
  service: string
  terminator: string
} {
  const parts = credential.split('/')
  if (parts.length !== 5) {
    throw new S3Error(
      400,
      'AuthorizationHeaderMalformed',
      'The authorization header or query credential is malformed.'
    )
  }
  const [accessKeyId, dateStamp, region, service, terminator] = parts as [
    string,
    string,
    string,
    string,
    string,
  ]
  if (!accessKeyId || !/^\d{8}$/.test(dateStamp) || !/^[A-Za-z0-9-]{1,64}$/.test(region)) {
    throw new S3Error(
      400,
      'AuthorizationHeaderMalformed',
      'The authorization header or query credential is malformed.'
    )
  }
  if (service !== 's3' || terminator !== 'aws4_request') {
    throw new S3Error(
      400,
      'AuthorizationHeaderMalformed',
      'The credential scope must target the s3 service with aws4_request.'
    )
  }
  return { accessKeyId, dateStamp, region, service, terminator }
}

function parseHeaderAuth(header: string): ParsedSigV4 {
  if (!header.startsWith('AWS4-HMAC-SHA256')) {
    throw new S3Error(400, 'AuthorizationHeaderMalformed', 'The authorization header is malformed.')
  }
  const rest = header.slice('AWS4-HMAC-SHA256'.length).trim()
  let credential: string | null = null
  let signedHeaders: string | null = null
  let signature: string | null = null
  for (const part of rest.split(',')) {
    const item = part.trim()
    const eq = item.indexOf('=')
    if (eq < 0) continue
    const key = item.slice(0, eq).trim()
    const value = item.slice(eq + 1).trim()
    if (key === 'Credential') credential = value
    else if (key === 'SignedHeaders') signedHeaders = value
    else if (key === 'Signature') signature = value
  }
  if (!credential || !signedHeaders || !signature || !/^[0-9a-fA-F]{64}$/.test(signature)) {
    throw new S3Error(400, 'AuthorizationHeaderMalformed', 'The authorization header is malformed.')
  }
  const scope = parseCredential(credential)
  const headers = signedHeaders.split(';').filter(Boolean)
  validateSignedHeaders(headers)
  return {
    scheme: 'header',
    accessKeyId: scope.accessKeyId,
    dateStamp: scope.dateStamp,
    region: scope.region,
    service: scope.service,
    signedHeaders: headers,
    signature: signature.toLowerCase(),
    amzDate: '',
    issuedAtMs: 0,
  }
}

function validateSignedHeaders(headers: string[]): void {
  if (headers.length === 0 || !headers.includes('host')) {
    throw new S3Error(403, 'SignatureDoesNotMatch', 'SignedHeaders must include host.')
  }
  if (headers.join(';') !== [...new Set(headers)].sort().join(';')) {
    throw new S3Error(
      400,
      'AuthorizationHeaderMalformed',
      'SignedHeaders must be lowercase, sorted, and unique.'
    )
  }
  for (const name of headers) {
    if (!/^[a-z0-9-]+$/.test(name)) {
      throw new S3Error(400, 'AuthorizationHeaderMalformed', 'Invalid SignedHeaders entry.')
    }
  }
}

function singleQueryParam(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name)
  if (values.length > 1) {
    throw new S3Error(400, 'AuthorizationQueryParametersError', `Duplicate ${name} parameter.`)
  }
  return values[0] ?? null
}

function parseQueryAuth(params: URLSearchParams): ParsedSigV4 | null {
  const algorithm = singleQueryParam(params, 'X-Amz-Algorithm')
  const signature = singleQueryParam(params, 'X-Amz-Signature')
  if (algorithm === null && signature === null) return null
  if (algorithm !== 'AWS4-HMAC-SHA256') {
    throw new S3Error(
      400,
      'AuthorizationQueryParametersError',
      'X-Amz-Algorithm must be AWS4-HMAC-SHA256.'
    )
  }
  const credential = singleQueryParam(params, 'X-Amz-Credential')
  const amzDate = singleQueryParam(params, 'X-Amz-Date')
  const expiresRaw = singleQueryParam(params, 'X-Amz-Expires')
  const signedHeadersRaw = singleQueryParam(params, 'X-Amz-SignedHeaders')
  if (!credential || !amzDate || !expiresRaw || !signedHeadersRaw || !signature) {
    throw new S3Error(
      400,
      'AuthorizationQueryParametersError',
      'The presigned URL is missing required X-Amz-* parameters.'
    )
  }
  if (!/^[0-9a-fA-F]{64}$/.test(signature)) {
    throw new S3Error(400, 'AuthorizationQueryParametersError', 'X-Amz-Signature is malformed.')
  }
  const expiresSec = Number(expiresRaw)
  if (!/^\d+$/.test(expiresRaw) || !Number.isSafeInteger(expiresSec) || expiresSec < 1) {
    throw new S3Error(
      400,
      'AuthorizationQueryParametersError',
      'X-Amz-Expires must be a positive integer.'
    )
  }
  if (expiresSec > MAX_PRESIGN_EXPIRES_SEC) {
    throw new S3Error(
      400,
      'AuthorizationQueryParametersError',
      'X-Amz-Expires must be at most 604800 seconds.'
    )
  }
  const scope = parseCredential(credential)
  const headers = signedHeadersRaw.split(';').filter(Boolean)
  validateSignedHeaders(headers)
  return {
    scheme: 'query',
    accessKeyId: scope.accessKeyId,
    dateStamp: scope.dateStamp,
    region: scope.region,
    service: scope.service,
    signedHeaders: headers,
    signature: signature.toLowerCase(),
    amzDate,
    issuedAtMs: 0,
    expiresSec,
  }
}

export const parseR2S3HeaderAuth = parseHeaderAuth
export const parseR2S3QueryAuth = parseQueryAuth

function parseRequestAuth(c: Context, url: URL): ParsedSigV4 {
  const authorization = c.req.header('authorization')
  if (authorization) return parseHeaderAuth(authorization)
  const queryAuth = parseQueryAuth(url.searchParams)
  if (queryAuth) return queryAuth
  throw new S3Error(403, 'AccessDenied', 'Access Denied')
}

interface VerifySigV4Input {
  parsed: ParsedSigV4
  method: string
  rawPath: string
  rawQuery: string
  headers: Headers
  url: URL
  body: Buffer
  secretAccessKey: string
}

export function validateR2S3SigV4Timestamp(
  parsed: ParsedSigV4,
  headers: Headers,
  nowMs: number
): void {
  const amzDate = parsed.scheme === 'header' ? (headers.get('x-amz-date') ?? '') : parsed.amzDate
  const malformedCode =
    parsed.scheme === 'header'
      ? 'AuthorizationHeaderMalformed'
      : 'AuthorizationQueryParametersError'
  const issuedAtMs = parseAmzDate(amzDate)
  if (issuedAtMs === null) {
    throw new S3Error(400, malformedCode, 'X-Amz-Date is missing or malformed.')
  }
  if (amzDate.slice(0, 8) !== parsed.dateStamp) {
    throw new S3Error(400, malformedCode, 'The credential date does not match X-Amz-Date.')
  }
  if (parsed.scheme === 'header') {
    if (Math.abs(nowMs - issuedAtMs) > MAX_SKEW_MS) {
      throw new S3Error(
        403,
        'RequestTimeTooSkewed',
        'The difference between the request time and the current time is too large.'
      )
    }
  } else {
    if (issuedAtMs - nowMs > MAX_SKEW_MS) {
      throw new S3Error(403, 'RequestTimeTooSkewed', 'The request date is in the future.')
    }
    if (nowMs > issuedAtMs + (parsed.expiresSec ?? 0) * 1000) {
      throw new S3Error(403, 'AccessDenied', 'Request has expired')
    }
  }
}

/**
 * Verify a parsed SigV4 request signature against the token secret and body.
 * Timestamp skew and expiry are checked before the body is read.
 */
export function verifySigV4(input: VerifySigV4Input): void {
  const { parsed, method, rawPath, rawQuery, headers, url, body, secretAccessKey } = input
  const amzDate = parsed.scheme === 'header' ? (headers.get('x-amz-date') ?? '') : parsed.amzDate

  const contentSha = headers.get('x-amz-content-sha256')
  const payloadHash =
    parsed.scheme === 'query'
      ? parsed.signedHeaders.includes('x-amz-content-sha256')
        ? (contentSha ?? 'UNSIGNED-PAYLOAD')
        : 'UNSIGNED-PAYLOAD'
      : (contentSha ?? sha256Hex(body))

  const canonicalUri = canonicalS3Uri(rawPath)
  const canonicalQuery = canonicalS3Query(rawQuery, parsed.scheme === 'query')
  const canonicalHeaderText = canonicalHeaders(headers, url, parsed.signedHeaders)
  const signedHeaders = parsed.signedHeaders.join(';')
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaderText,
    signedHeaders,
    payloadHash,
  ].join('\n')
  const scope = `${parsed.dateStamp}/${parsed.region}/${parsed.service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const expected = createHmac(
    'sha256',
    signingKey(secretAccessKey, parsed.dateStamp, parsed.region, parsed.service)
  )
    .update(stringToSign)
    .digest()
  const actual = Buffer.from(parsed.signature, 'hex')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new S3Error(
      403,
      'SignatureDoesNotMatch',
      'The request signature we calculated does not match the signature you provided.'
    )
  }

  if (contentSha !== null && contentSha !== 'UNSIGNED-PAYLOAD') {
    if (contentSha.startsWith('STREAMING-')) {
      throw new S3Error(
        501,
        'NotImplemented',
        'Streaming SigV4 payloads are not supported; send a fixed-length body.'
      )
    }
    if (!/^[0-9a-fA-F]{64}$/.test(contentSha)) {
      throw new S3Error(400, 'InvalidRequest', 'x-amz-content-sha256 is malformed.')
    }
    const bodyHash = Buffer.from(sha256Hex(body), 'hex')
    const declared = Buffer.from(contentSha.toLowerCase(), 'hex')
    if (bodyHash.length !== declared.length || !timingSafeEqual(bodyHash, declared)) {
      throw new S3Error(
        400,
        'XAmzContentSHA256Mismatch',
        'The provided content hash does not match the body.'
      )
    }
  }
}

type CheckedR2S3Auth = { parsed: ParsedSigV4; token: R2S3Token; secretAccessKey: string }

async function loadAndCheckAuthHeader(
  c: Context,
  deps: AppDeps,
  url: URL,
  nowMs: number
): Promise<CheckedR2S3Auth> {
  const parsed = parseRequestAuth(c, url)
  validateR2S3SigV4Timestamp(parsed, c.req.raw.headers, nowMs)
  const {
    rows: [token],
  } = await deps.pool.query<R2S3Token>(
    `select t.id,t.team_id,t.label,t.access_key_id,t.bucket_id,b.bucket_name,t.secret_enc
       from plane_r2_s3_tokens t
       left join plane_r2_buckets b on b.bucket_id=t.bucket_id
      where t.access_key_id=$1 and t.revoked_at is null
        and (t.expires_at is null or t.expires_at > now())`,
    [parsed.accessKeyId]
  )
  const invalidAccessKeyMessage = 'The access key id you provided does not exist or is disabled.'
  if (!token) {
    throw new S3Error(403, 'InvalidAccessKeyId', invalidAccessKeyMessage)
  }
  let secretAccessKey: string
  try {
    secretAccessKey = deps.secrets.decrypt(
      String(token.secret_enc),
      secretContexts.r2S3TokenSecret(String(token.id))
    )
  } catch {
    throw new S3Error(403, 'InvalidAccessKeyId', invalidAccessKeyMessage)
  }
  return { parsed, token, secretAccessKey }
}

async function readRequestBody(c: Context, maxBytes: number): Promise<Buffer> {
  const declared = Number(c.req.header('content-length') ?? NaN)
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new S3Error(
      413,
      'EntityTooLarge',
      'Your proposed upload exceeds the maximum allowed object size.'
    )
  }
  const stream = c.req.raw.body
  if (!stream) return Buffer.alloc(0)
  const reader = stream.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new S3Error(
          413,
          'EntityTooLarge',
          'Your proposed upload exceeds the maximum allowed object size.'
        )
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function loadBucket(
  deps: AppDeps,
  token: R2S3Token,
  bucketName: string
): Promise<R2S3Bucket> {
  if (token.bucket_name !== null && token.bucket_name !== bucketName) {
    throw new S3Error(403, 'AccessDenied', 'Access Denied')
  }
  const {
    rows: [bucket],
  } = await deps.pool.query<R2S3Bucket>(
    `select bucket_name,bucket_id,team_id,cluster_id,created_at
       from plane_r2_buckets where bucket_name=$1 and team_id=$2`,
    [bucketName, token.team_id]
  )
  if (!bucket) {
    throw new S3Error(404, 'NoSuchBucket', 'The specified bucket does not exist')
  }
  if (token.bucket_id !== null && token.bucket_id !== bucket.bucket_id) {
    throw new S3Error(403, 'AccessDenied', 'Access Denied')
  }
  const {
    rows: [purging],
  } = await deps.pool.query(
    `select 1 from plane_cell_ops
      where cell_id=$1 and kind='STORAGE_PURGE' and status='PENDING'
        and resource_key=$2 and payload->>'storage'='r2' limit 1`,
    [bucket.cluster_id, bucket.bucket_id]
  )
  if (purging) {
    throw new S3Error(404, 'NoSuchBucket', 'The specified bucket does not exist')
  }
  const {
    rows: [notReady],
  } = await deps.pool.query(
    `select 1 from plane_r2_mounts
      where bucket_id=$1 and (not initialized or detach_op is not null) limit 1`,
    [bucket.bucket_id]
  )
  if (notReady) {
    throw new S3Error(503, 'ServiceUnavailable', 'The bucket backend is not ready; retry shortly.')
  }
  return bucket
}

async function callR2Op(
  c: Context,
  deps: AppDeps,
  token: R2S3Token,
  bucket: R2S3Bucket,
  kind: 'R2_GET' | 'R2_HEAD' | 'R2_PUT' | 'R2_DELETE' | 'R2_LIST',
  payload: Record<string, unknown>,
  deadlineAt?: number
): Promise<unknown> {
  const cellPayload = r2CellPayload(kind, payload)
  const opId = randomUUID()
  // Admit the op under the same bucket-name lock and purge/mount predicates
  // as the management R2 ops route, so a request racing bucket deletion can
  // never queue behind STORAGE_PURGE and write into a retired bucket.
  const client = await deps.pool.connect()
  let admitted: boolean
  try {
    await client.query('begin')
    await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [
      'r2:' + bucket.bucket_name,
    ])
    const inserted = await client.query(
      `with b as (
         select bucket_id from plane_r2_buckets
          where bucket_id=$3 and cluster_id=$2 and team_id=$6 for share)
       insert into plane_cell_ops
         (id,cell_id,worker_id,resource_key,kind,payload,expires_at,team_id,
          submitter_kind,submitter_id,submitter_label)
       select $1,$2,null,b.bucket_id,$4,$5::jsonb,now()+interval '5 minutes',$6,'r2_token',$7,$8
         from b
        where not exists (
                select 1 from plane_r2_mounts m
                 where m.bucket_id=$3 and (not m.initialized or m.detach_op is not null))
          and not exists (
                select 1 from plane_cell_ops purge
                 where purge.cell_id=$2 and purge.kind='STORAGE_PURGE' and purge.status='PENDING'
                   and purge.resource_key=$3 and purge.payload->>'storage'='r2')`,
      [
        opId,
        bucket.cluster_id,
        bucket.bucket_id,
        kind,
        { ...cellPayload, tenantId: bucket.team_id, bucketId: bucket.bucket_id },
        bucket.team_id,
        token.id,
        token.label,
      ]
    )
    admitted = (inserted.rowCount ?? 0) > 0
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
  if (!admitted) {
    // Deleted or purge-pending buckets are gone from the S3 client's view;
    // anything else is a backend mount that is not ready yet.
    await loadBucket(deps, token, bucket.bucket_name)
    throw new S3Error(503, 'ServiceUnavailable', 'The bucket backend is not ready; retry shortly.')
  }
  const deadline =
    deadlineAt === undefined
      ? Date.now() + OP_WAIT_MS
      : Math.min(Date.now() + OP_WAIT_MS, deadlineAt)
  const signal = c.req.raw.signal
  let delayMs = 25
  for (;;) {
    const {
      rows: [op],
    } = await deps.pool.query<{
      status: string
      result: unknown
      error: string | null
      expired: boolean
    }>(
      `select status,result,error,
              (status='PENDING' and delivered_at is null and expires_at is not null
               and expires_at <= now()) as expired
         from plane_cell_ops where id=$1 and cell_id=$2`,
      [opId, bucket.cluster_id]
    )
    if (!op) {
      throw new S3Error(500, 'InternalError', 'We encountered an internal error. Please try again.')
    }
    if (op.status === 'DONE') return op.result
    if (op.status === 'FAILED') {
      throw new S3Error(
        500,
        'InternalError',
        typeof op.error === 'string' && op.error
          ? op.error.slice(0, 512)
          : 'The storage operation failed.'
      )
    }
    if (op.expired) {
      throw new S3Error(503, 'SlowDown', 'The storage cell did not pick up the operation; retry.')
    }
    if (Date.now() >= deadline || signal?.aborted) {
      throw new S3Error(503, 'SlowDown', 'Timed out waiting for the storage cell; retry.')
    }
    await sleepUnlessAborted(delayMs, signal)
    delayMs = Math.min(delayMs * 2, 250)
  }
}

function safeHeaderValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  let clean = ''
  for (const ch of value) {
    clean += ch === '\r' || ch === '\n' || ch === '\0' ? ' ' : ch
  }
  clean = clean.trim()
  return clean || null
}

function baseHeaders(requestId: string): Record<string, string> {
  return {
    'x-amz-request-id': requestId,
    'x-amz-id-2': requestId,
  }
}

function xmlResponse(
  requestId: string,
  status: number,
  body: string,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(body, {
    status,
    headers: {
      ...baseHeaders(requestId),
      'content-type': 'application/xml; charset=utf-8',
      ...extraHeaders,
    },
  })
}

function errorResponse(requestId: string, error: S3Error, head: boolean): Response {
  const body =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Error><Code>${xmlEscape(error.code)}</Code>` +
    `<Message>${xmlEscape(error.message)}</Message>` +
    `<RequestId>${xmlEscape(requestId)}</RequestId></Error>`
  return new Response(head ? null : body, {
    status: error.status,
    headers: {
      ...baseHeaders(requestId),
      'content-type': 'application/xml; charset=utf-8',
      ...error.headers,
    },
  })
}

function normalizeError(error: unknown): S3Error {
  if (error instanceof S3Error) return error
  if (error instanceof OfControlError) {
    if (error.status === 413) {
      return new S3Error(413, 'EntityTooLarge', error.message)
    }
    if (
      error.status === 400 ||
      error.status === 401 ||
      error.status === 403 ||
      error.status === 404
    ) {
      return new S3Error(
        error.status,
        error.status === 404
          ? 'NoSuchKey'
          : error.status === 403
            ? 'AccessDenied'
            : 'InvalidArgument',
        error.message
      )
    }
  }
  console.warn('[openflare-plane] r2 s3 request failed', {
    error: error instanceof Error ? error.message : String(error),
  })
  return new S3Error(500, 'InternalError', 'We encountered an internal error. Please try again.')
}

interface AuditInfo {
  action: string
  resourceKind: string
  resourceId: string
  bucket: string | null
  key: string | null
}

async function auditRequest(
  c: Context,
  deps: AppDeps,
  token: R2S3Token | null,
  info: AuditInfo,
  outcome: 'success' | 'denied' | 'failed',
  method: string
): Promise<void> {
  try {
    await insertAuditEvent(deps.pool, {
      actorKind: 'r2_token',
      actorId: token ? String(token.id) : '',
      teamId: token ? String(token.team_id) : null,
      action: info.action,
      resourceKind: info.resourceKind,
      resourceId: info.resourceId,
      outcome,
      requestId: requestIdOf(c),
      sourceIp: requestIp(c, deps.trustProxy === true),
      details: { method, bucket: info.bucket, key: info.key },
    })
  } catch (error) {
    console.warn('[openflare-plane] r2 s3 audit write failed', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function isoDate(value: unknown): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString()
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString()
  }
  return new Date().toISOString()
}

function quotedEtag(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const trimmed = value.trim().replace(/^W\//, '')
  return trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed
    : `"${trimmed.replaceAll('"', '')}"`
}

function etagMatches(header: string, etag: string | null): boolean {
  if (!etag) return false
  const normalized = etag.replace(/^W\//, '')
  return header.split(',').some((part) => {
    const candidate = part.trim()
    return candidate === '*' || candidate.replace(/^W\//, '') === normalized
  })
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

interface ObjectMetadata {
  contentType: string | null
  etag: string | null
  uploaded: unknown
  size: number | null
  httpMetadata: Record<string, unknown>
  customMetadata: Record<string, string>
}

function objectMetadata(result: Record<string, unknown>): ObjectMetadata {
  const rawObject =
    result.object && typeof result.object === 'object' && !Array.isArray(result.object)
      ? (result.object as Record<string, unknown>)
      : {}
  const httpRaw = rawObject.httpMetadata ?? result.httpMetadata
  const httpMetadata =
    httpRaw && typeof httpRaw === 'object' && !Array.isArray(httpRaw)
      ? (httpRaw as Record<string, unknown>)
      : {}
  const customRaw = rawObject.customMetadata ?? result.customMetadata
  const customMetadata: Record<string, string> = {}
  if (customRaw && typeof customRaw === 'object' && !Array.isArray(customRaw)) {
    for (const [key, value] of Object.entries(customRaw as Record<string, unknown>)) {
      if (typeof value === 'string' && /^[a-z0-9!#$&'*+.^_`|~-]+$/i.test(key)) {
        customMetadata[key.toLowerCase()] = value
      }
    }
  }
  const sizeValue = rawObject.size ?? result.size
  const size =
    typeof sizeValue === 'number' && Number.isSafeInteger(sizeValue) && sizeValue >= 0
      ? sizeValue
      : null
  return {
    contentType:
      typeof httpMetadata.contentType === 'string'
        ? httpMetadata.contentType
        : typeof rawObject.contentType === 'string'
          ? rawObject.contentType
          : null,
    etag: quotedEtag(rawObject.etag ?? rawObject.httpEtag ?? result.etag),
    uploaded: rawObject.uploaded ?? result.uploaded,
    size,
    httpMetadata,
    customMetadata,
  }
}

function objectHeaders(
  meta: ObjectMetadata,
  size: number,
  extra: Record<string, string> = {}
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-length': String(size),
    'accept-ranges': 'bytes',
    ...extra,
  }
  headers['content-type'] = safeHeaderValue(meta.contentType) ?? 'application/octet-stream'
  const etag = quotedEtag(meta.etag)
  if (etag) headers.etag = etag
  if (meta.uploaded !== undefined && meta.uploaded !== null) {
    const parsed = new Date(isoDate(meta.uploaded))
    if (Number.isFinite(parsed.getTime())) headers['last-modified'] = parsed.toUTCString()
  }
  const mapping: Array<[string, string]> = [
    ['cacheControl', 'cache-control'],
    ['contentDisposition', 'content-disposition'],
    ['contentEncoding', 'content-encoding'],
    ['contentLanguage', 'content-language'],
  ]
  for (const [source, target] of mapping) {
    const value = safeHeaderValue(meta.httpMetadata[source])
    if (value) headers[target] = value
  }
  if (meta.httpMetadata.cacheExpiry != null) {
    const expires = new Date(isoDate(meta.httpMetadata.cacheExpiry))
    if (Number.isFinite(expires.getTime())) headers.expires = expires.toUTCString()
  }
  for (const [key, value] of Object.entries(meta.customMetadata)) {
    const clean = safeHeaderValue(value)
    if (clean !== null) headers[`x-amz-meta-${key}`] = clean
  }
  return headers
}

function applyResponseOverrides(url: URL, headers: Record<string, string>): void {
  const overrides: Array<[string, string]> = [
    ['response-content-type', 'content-type'],
    ['response-content-disposition', 'content-disposition'],
    ['response-cache-control', 'cache-control'],
    ['response-content-language', 'content-language'],
    ['response-content-encoding', 'content-encoding'],
    ['response-expires', 'expires'],
  ]
  for (const [param, header] of overrides) {
    const value = safeHeaderValue(url.searchParams.get(param))
    if (value) headers[header] = value
  }
}

function parseRange(
  header: string | undefined,
  size: number
): { start: number; end: number } | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, rawStart = '', rawEnd = ''] = match
  if (rawStart === '' && rawEnd === '') return null
  if (size <= 0) {
    throw new S3Error(416, 'InvalidRange', 'The requested range is not satisfiable', {
      'content-range': 'bytes */0',
    })
  }
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    const start = Math.max(0, size - suffix)
    return { start, end: size - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd === '' ? size - 1 : Number(rawEnd)
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= size ||
    end < start
  ) {
    throw new S3Error(416, 'InvalidRange', 'The requested range is not satisfiable', {
      'content-range': `bytes */${size}`,
    })
  }
  return { start, end: Math.min(end, size - 1) }
}

function parseQueryContinuation(
  raw: string | null
): { cellCursor?: string; after?: string } | null {
  if (raw === null) return null
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error('invalid token')
    }
    const record = decoded as Record<string, unknown>
    if (typeof record.c === 'string' && record.c.length <= 4096) return { cellCursor: record.c }
    if (typeof record.a === 'string' && record.a.length <= 1024) return { after: record.a }
  } catch {
    // ignore: malformed tokens fall through to the typed InvalidArgument below
  }
  throw new S3Error(400, 'InvalidArgument', 'The continuation token provided is incorrect')
}

function encodeContinuation(value: { c?: string; a?: string }): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

async function listBuckets(
  c: Context,
  deps: AppDeps,
  token: R2S3Token,
  requestId: string
): Promise<Response> {
  const { rows: buckets } = await deps.pool.query<{
    bucket_name: string
    created_at: unknown
  }>(
    `select b.bucket_name,b.created_at
       from plane_r2_buckets b
      where b.team_id=$1 and ($2::text is null or b.bucket_id=$2)
        and not exists (
          select 1 from plane_r2_mounts m
           where m.bucket_id=b.bucket_id and (not m.initialized or m.detach_op is not null)
        )
        and not exists (
          select 1 from plane_cell_ops purge
           where purge.cell_id=b.cluster_id and purge.kind='STORAGE_PURGE'
             and purge.status='PENDING' and purge.resource_key=b.bucket_id
             and purge.payload->>'storage'='r2'
        )
      order by b.bucket_name`,
    [token.team_id, token.bucket_id]
  )
  const items = buckets
    .map(
      (bucket) =>
        `<Bucket><Name>${xmlEscape(bucket.bucket_name)}</Name>` +
        `<CreationDate>${xmlEscape(isoDate(bucket.created_at))}</CreationDate></Bucket>`
    )
    .join('')
  const body =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
    `<Owner><ID>${xmlEscape(token.team_id)}</ID><DisplayName>${xmlEscape(token.team_id)}</DisplayName></Owner>` +
    `<Buckets>${items}</Buckets></ListAllMyBucketsResult>`
  return xmlResponse(requestId, 200, body)
}

async function listObjectsV2(
  c: Context,
  deps: AppDeps,
  token: R2S3Token,
  bucket: R2S3Bucket,
  url: URL,
  requestId: string
): Promise<Response> {
  const params = url.searchParams
  const prefix = params.get('prefix') ?? ''
  const delimiter = params.get('delimiter') ?? ''
  if (Buffer.byteLength(prefix, 'utf8') > 512) {
    throw new S3Error(400, 'InvalidArgument', 'prefix exceeds 512 bytes')
  }
  if (Buffer.byteLength(delimiter, 'utf8') > 512) {
    throw new S3Error(400, 'InvalidArgument', 'delimiter exceeds 512 bytes')
  }
  const encodingType = params.get('encoding-type')
  if (encodingType !== null && encodingType !== 'url') {
    throw new S3Error(400, 'InvalidArgument', 'encoding-type must be url')
  }
  const maxKeysRaw = params.get('max-keys') ?? '1000'
  if (!/^\d+$/.test(maxKeysRaw)) {
    throw new S3Error(400, 'InvalidArgument', 'max-keys must be a non-negative integer')
  }
  const maxKeys = Math.min(1000, Number(maxKeysRaw))
  const continuationRaw = params.get('continuation-token')
  const continuation = parseQueryContinuation(continuationRaw)
  const startAfterRaw = params.get('start-after') ?? undefined
  let after = continuation?.after ?? (continuationRaw === null ? startAfterRaw : undefined)
  let cellCursor = continuation?.cellCursor
  let isTruncated = false
  let nextToken: string | null = null
  const objects: Record<string, unknown>[] = []
  const prefixes: string[] = []
  let lastEntryKey: string | null = null
  let pages = 0
  let emptyPages = 0
  const listDeadline = Date.now() + LIST_BUDGET_MS

  while (objects.length + prefixes.length < maxKeys) {
    if (pages >= MAX_LIST_PAGES) {
      throw new S3Error(500, 'InternalError', 'Too many pages while listing objects.')
    }
    if (Date.now() >= listDeadline) {
      if (cellCursor !== undefined) {
        isTruncated = true
        nextToken = encodeContinuation({ c: cellCursor })
        break
      }
      throw new S3Error(503, 'SlowDown', 'Timed out listing objects; retry.')
    }
    pages++
    const remaining = maxKeys - objects.length - prefixes.length
    const payload: Record<string, unknown> = {
      limit: Math.min(1000, Math.max(remaining, 1)),
    }
    if (prefix) payload.prefix = prefix
    if (delimiter) payload.delimiter = delimiter
    if (cellCursor !== undefined) payload.cursor = cellCursor
    const result = await callR2Op(c, deps, token, bucket, 'R2_LIST', payload, listDeadline)
    const page =
      result && typeof result === 'object' && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : {}
    const pageObjects = Array.isArray(page.objects)
      ? page.objects.filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === 'object' && !Array.isArray(item)
        )
      : []
    const pagePrefixesRaw = page.delimitedPrefixes ?? page.prefixes
    const pagePrefixes = Array.isArray(pagePrefixesRaw)
      ? pagePrefixesRaw.filter((item): item is string => typeof item === 'string')
      : []
    const entries: Array<{
      kind: 'object' | 'prefix'
      key: string
      object?: Record<string, unknown>
    }> = [
      ...pageObjects
        .filter((object) => typeof object.key === 'string')
        .map((object) => ({ kind: 'object' as const, key: String(object.key), object })),
      ...pagePrefixes.map((prefixKey) => ({ kind: 'prefix' as const, key: prefixKey })),
    ].sort((a, b) => compareUtf8(a.key, b.key))

    let consumed = 0
    let stoppedMidPage = false
    for (const entry of entries) {
      if (after !== undefined && compareUtf8(entry.key, after) <= 0) {
        consumed++
        continue
      }
      if (objects.length + prefixes.length >= maxKeys) {
        stoppedMidPage = true
        break
      }
      if (entry.kind === 'object') objects.push(entry.object!)
      else prefixes.push(entry.key)
      lastEntryKey = entry.key
      consumed++
    }
    const pageHasMoreEntries = entries.length > consumed
    if (stoppedMidPage || pageHasMoreEntries) {
      isTruncated = true
      nextToken = encodeContinuation({ a: lastEntryKey ?? after ?? '' })
      break
    }
    const cellTruncated = page.truncated === true
    if (!cellTruncated) {
      isTruncated = false
      nextToken = null
      break
    }
    if (typeof page.cursor !== 'string' || !page.cursor) {
      throw new S3Error(500, 'InternalError', 'The storage cell list result is missing a cursor.')
    }
    if (objects.length + prefixes.length >= maxKeys) {
      isTruncated = true
      nextToken = encodeContinuation({ c: page.cursor })
      break
    }
    cellCursor = page.cursor
    if (entries.length === 0) {
      // The cell made progress but returned no entries. Allow only a few
      // consecutive empty pages so a stuck cursor cannot enqueue hundreds of
      // sequential cell ops in one request.
      emptyPages++
      if (emptyPages >= MAX_LIST_EMPTY_PAGES) {
        throw new S3Error(500, 'InternalError', 'Too many empty pages while listing objects.')
      }
    } else {
      emptyPages = 0
    }
  }

  const encodeKey = (value: string) => (encodingType === 'url' ? encodeURIComponent(value) : value)
  const contentXml = objects
    .map((object) => {
      const key = encodeKey(String(object.key ?? ''))
      const meta = objectMetadata({ object })
      const size =
        meta.size ??
        (typeof object.size === 'number' && Number.isFinite(object.size) ? object.size : 0)
      const etag = quotedEtag(meta.etag) ?? '""'
      return (
        `<Contents><Key>${xmlEscape(key)}</Key>` +
        `<LastModified>${xmlEscape(isoDate(meta.uploaded))}</LastModified>` +
        `<ETag>${xmlEscape(etag)}</ETag>` +
        `<Size>${size}</Size><StorageClass>STANDARD</StorageClass></Contents>`
      )
    })
    .join('')
  const prefixesXml = prefixes
    .map(
      (prefixKey) =>
        `<CommonPrefixes><Prefix>${xmlEscape(encodeKey(prefixKey))}</Prefix></CommonPrefixes>`
    )
    .join('')
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
    `<Name>${xmlEscape(bucket.bucket_name)}</Name>` +
    `<Prefix>${xmlEscape(encodeKey(prefix))}</Prefix>` +
    `<KeyCount>${objects.length + prefixes.length}</KeyCount>` +
    `<MaxKeys>${maxKeys}</MaxKeys>` +
    (delimiter ? `<Delimiter>${xmlEscape(encodeKey(delimiter))}</Delimiter>` : '') +
    (encodingType === 'url' ? '<EncodingType>url</EncodingType>' : '') +
    (continuationRaw !== null
      ? `<ContinuationToken>${xmlEscape(continuationRaw)}</ContinuationToken>`
      : '') +
    (startAfterRaw !== undefined && continuationRaw === null
      ? `<StartAfter>${xmlEscape(encodeKey(startAfterRaw))}</StartAfter>`
      : '') +
    `<IsTruncated>${isTruncated ? 'true' : 'false'}</IsTruncated>` +
    (nextToken ? `<NextContinuationToken>${xmlEscape(nextToken)}</NextContinuationToken>` : '') +
    contentXml +
    prefixesXml +
    `</ListBucketResult>`
  return xmlResponse(requestId, 200, xml)
}

async function putObject(
  c: Context,
  deps: AppDeps,
  token: R2S3Token,
  bucket: R2S3Bucket,
  key: string,
  body: Buffer,
  requestId: string
): Promise<Response> {
  const contentMd5 = c.req.header('content-md5')
  if (contentMd5) {
    let declared: Buffer
    try {
      declared = Buffer.from(contentMd5, 'base64')
    } catch {
      throw new S3Error(400, 'BadDigest', 'The Content-MD5 you specified was invalid.')
    }
    const actual = createHash('md5').update(body).digest()
    if (declared.length !== actual.length || !timingSafeEqual(declared, actual)) {
      throw new S3Error(
        400,
        'BadDigest',
        'The Content-MD5 you specified did not match what we received.'
      )
    }
  }
  const contentTypeRaw = c.req.header('content-type')
  const contentType = contentTypeRaw ? safeHeaderValue(contentTypeRaw) : null
  if (contentType && contentType.length > 1024) {
    throw new S3Error(400, 'InvalidArgument', 'content-type is too long')
  }
  const customMetadata: Record<string, string> = {}
  let metadataBytes = 0
  c.req.raw.headers.forEach((value, name) => {
    if (!name.toLowerCase().startsWith('x-amz-meta-')) return
    const metaKey = name.toLowerCase().slice('x-amz-meta-'.length)
    if (!/^[a-z0-9!#$&'*+.^_`|~-]+$/.test(metaKey)) return
    const clean = safeHeaderValue(value)
    if (clean === null) return
    metadataBytes += Buffer.byteLength(metaKey) + Buffer.byteLength(clean)
    customMetadata[metaKey] = clean
  })
  if (metadataBytes > 2048) {
    throw new S3Error(
      400,
      'MetadataTooLarge',
      'Your metadata headers exceed the maximum allowed metadata size.'
    )
  }
  const putPayload: Record<string, unknown> = {
    key,
    bodyBase64: body.toString('base64'),
  }
  if (contentType) putPayload.contentType = contentType
  if (Object.keys(customMetadata).length > 0) putPayload.customMetadata = customMetadata
  const result = await callR2Op(c, deps, token, bucket, 'R2_PUT', putPayload)
  const record =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : {}
  const rawObject =
    record.object && typeof record.object === 'object' && !Array.isArray(record.object)
      ? (record.object as Record<string, unknown>)
      : {}
  const etag =
    quotedEtag(rawObject.etag ?? record.etag ?? record.httpEtag) ??
    `"${createHash('md5').update(body).digest('hex')}"`
  return new Response(null, {
    status: 200,
    headers: {
      ...baseHeaders(requestId),
      etag,
    },
  })
}

async function getOrHeadObject(
  c: Context,
  deps: AppDeps,
  token: R2S3Token,
  bucket: R2S3Bucket,
  key: string,
  url: URL,
  requestId: string,
  head: boolean
): Promise<Response> {
  const result = await callR2Op(c, deps, token, bucket, head ? 'R2_HEAD' : 'R2_GET', { key })
  const record =
    result && typeof result === 'object' && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : {}
  if (record.found !== true) {
    throw new S3Error(404, 'NoSuchKey', 'The specified key does not exist.')
  }
  const meta = objectMetadata(record)
  let bytes: Buffer | null = null
  if (!head) {
    if (typeof record.bodyBase64 === 'string') {
      bytes = Buffer.from(record.bodyBase64, 'base64')
    } else if (typeof record.body === 'string') {
      bytes = Buffer.from(record.body, 'utf8')
    } else {
      bytes = Buffer.alloc(0)
    }
  }
  const totalSize = bytes ? bytes.length : (meta.size ?? 0)
  if (bytes && !meta.etag) meta.etag = `"${createHash('md5').update(bytes).digest('hex')}"`
  const ifMatch = c.req.header('if-match')
  if (ifMatch && !etagMatches(ifMatch, meta.etag)) {
    throw new S3Error(
      412,
      'PreconditionFailed',
      'At least one of the pre-conditions you specified did not hold'
    )
  }
  const ifNoneMatch = c.req.header('if-none-match')
  if (ifNoneMatch && etagMatches(ifNoneMatch, meta.etag)) {
    const headers: Record<string, string> = { ...baseHeaders(requestId) }
    if (meta.etag) headers.etag = quotedEtag(meta.etag)!
    return new Response(null, { status: 304, headers })
  }
  let status = 200
  let start = 0
  let end = totalSize - 1
  const range = parseRange(c.req.header('range'), totalSize)
  if (range) {
    status = 206
    start = range.start
    end = range.end
  }
  const length = totalSize === 0 ? 0 : end - start + 1
  const headers = objectHeaders(meta, length, {
    ...baseHeaders(requestId),
    ...(range ? { 'content-range': `bytes ${start}-${end}/${totalSize}` } : {}),
  })
  applyResponseOverrides(url, headers)
  if (head) return new Response(null, { status, headers })
  const sliced = bytes!.subarray(start, end + 1)
  return new Response(new Uint8Array(sliced), { status, headers })
}

async function deleteObject(
  c: Context,
  deps: AppDeps,
  token: R2S3Token,
  bucket: R2S3Bucket,
  key: string,
  requestId: string
): Promise<Response> {
  await callR2Op(c, deps, token, bucket, 'R2_DELETE', { keys: [key] })
  return new Response(null, {
    status: 204,
    headers: baseHeaders(requestId),
  })
}

async function deleteObjects(
  c: Context,
  deps: AppDeps,
  token: R2S3Token,
  bucket: R2S3Bucket,
  body: Buffer,
  requestId: string
): Promise<Response> {
  const xml = body.toString('utf8')
  if (!/<Delete[\s>]/.test(xml)) {
    throw new S3Error(
      400,
      'MalformedXML',
      'The XML you provided was not well-formed or did not validate against our published schema.'
    )
  }
  const keys: string[] = []
  for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
    const key = xmlUnescape(match[1] ?? '')
    if (!key || Buffer.byteLength(key, 'utf8') > 1024) {
      throw new S3Error(400, 'InvalidArgument', 'One or more object keys are invalid')
    }
    keys.push(key)
  }
  if (keys.length === 0) {
    throw new S3Error(400, 'MalformedXML', 'The Delete request did not include any Key elements.')
  }
  if (keys.length > 1000) {
    throw new S3Error(400, 'MalformedXML', 'A Delete request may contain at most 1000 keys.')
  }
  await callR2Op(c, deps, token, bucket, 'R2_DELETE', { keys })
  const quiet = /<Quiet>\s*true\s*<\/Quiet>/i.test(xml)
  const deleted = quiet
    ? ''
    : keys.map((key) => `<Deleted><Key>${xmlEscape(key)}</Key></Deleted>`).join('')
  const response =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${deleted}</DeleteResult>`
  return xmlResponse(requestId, 200, response)
}

function parseBucketPath(rawPath: string): {
  bucketName: string
  key: string
} {
  let rest = rawPath
  if (rawPath === '/s3' || rawPath.startsWith('/s3/')) {
    rest = rawPath === '/s3' ? '/' : rawPath.slice(3)
  }
  if (rest === '' || rest === '/') throw new S3Error(400, 'InvalidRequest', 'Not a bucket request')
  const trimmed = rest.startsWith('/') ? rest.slice(1) : rest
  const segments = trimmed.split('/')
  const bucketName = decodeComponent(segments[0] ?? '')
  if (!validOfBucketName(bucketName)) {
    throw new S3Error(400, 'InvalidBucketName', 'The specified bucket is not valid.')
  }
  const keySegments = segments.slice(1).map(decodeComponent)
  return { bucketName, key: keySegments.join('/') }
}

async function dispatch(
  c: Context,
  deps: AppDeps,
  token: R2S3Token,
  method: string,
  rawPath: string,
  url: URL,
  body: Buffer,
  audit: AuditInfo,
  requestId: string
): Promise<Response> {
  const isS3Base = rawPath === '/s3' || rawPath === '/s3/'
  const isRoot = rawPath === '/' || rawPath === ''
  if (isS3Base || isRoot) {
    audit.action = 'r2.bucket.list'
    audit.resourceKind = 'r2_bucket'
    if (method !== 'GET') {
      throw new S3Error(
        405,
        'MethodNotAllowed',
        'The specified method is not allowed against this resource.'
      )
    }
    return listBuckets(c, deps, token, requestId)
  }
  const { bucketName, key } = parseBucketPath(rawPath)
  audit.bucket = bucketName
  const bucket = await loadBucket(deps, token, bucketName)
  if (key === '') {
    if (method === 'HEAD') {
      audit.action = 'r2.bucket.read'
      audit.resourceKind = 'r2_bucket'
      audit.resourceId = bucketName
      return new Response(null, {
        status: 200,
        headers: {
          ...baseHeaders(requestId),
          'x-amz-bucket-region': 'auto',
        },
      })
    }
    if (method === 'GET') {
      if (url.searchParams.has('location')) {
        audit.action = 'r2.bucket.read'
        audit.resourceKind = 'r2_bucket'
        audit.resourceId = bucketName
        return xmlResponse(
          requestId,
          200,
          `<?xml version="1.0" encoding="UTF-8"?>\n` +
            `<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/">auto</LocationConstraint>`
        )
      }
      audit.action = 'r2.object.list'
      audit.resourceKind = 'r2_bucket'
      audit.resourceId = bucketName
      return listObjectsV2(c, deps, token, bucket, url, requestId)
    }
    if (method === 'POST' && url.searchParams.has('delete')) {
      audit.action = 'r2.object.delete'
      audit.resourceKind = 'r2_bucket'
      audit.resourceId = bucketName
      return deleteObjects(c, deps, token, bucket, body, requestId)
    }
    if (
      method === 'POST' &&
      (url.searchParams.has('uploads') || url.searchParams.has('uploadId'))
    ) {
      throw new S3Error(
        501,
        'NotImplemented',
        'Multipart uploads are not supported by this endpoint.'
      )
    }
    throw new S3Error(
      501,
      'NotImplemented',
      'The specified operation is not supported by this endpoint.'
    )
  }

  audit.key = key
  if (Buffer.byteLength(key, 'utf8') > 1024) {
    throw new S3Error(400, 'KeyTooLongError', 'Your key is too long')
  }
  audit.resourceId = `${bucketName}/${key}`
  if (method === 'POST' && (url.searchParams.has('uploads') || url.searchParams.has('uploadId'))) {
    throw new S3Error(
      501,
      'NotImplemented',
      'Multipart uploads are not supported by this endpoint.'
    )
  }
  if (method === 'PUT') {
    audit.action = 'r2.object.write'
    audit.resourceKind = 'r2_object'
    return putObject(c, deps, token, bucket, key, body, requestId)
  }
  if (method === 'GET' || method === 'HEAD') {
    audit.action = 'r2.object.read'
    audit.resourceKind = 'r2_object'
    return getOrHeadObject(c, deps, token, bucket, key, url, requestId, method === 'HEAD')
  }
  if (method === 'DELETE') {
    audit.action = 'r2.object.delete'
    audit.resourceKind = 'r2_object'
    return deleteObject(c, deps, token, bucket, key, requestId)
  }
  throw new S3Error(
    405,
    'MethodNotAllowed',
    'The specified method is not allowed against this resource.'
  )
}

function hasSigV4Auth(c: Context): boolean {
  const authorization = c.req.header('authorization') ?? ''
  if (authorization.startsWith('AWS4-HMAC-SHA256')) return true
  const url = new URL(c.req.url)
  return url.searchParams.has('X-Amz-Algorithm') || url.searchParams.has('X-Amz-Signature')
}

function isR2S3Request(c: Context): boolean {
  const method = c.req.method.toUpperCase()
  if (!['GET', 'HEAD', 'PUT', 'POST', 'DELETE'].includes(method)) return false
  const path = new URL(c.req.url).pathname
  if (path === '/s3' || path.startsWith('/s3/')) return true
  // Root path-style (`/<bucket>/<key>`) is only claimed when the request
  // actually carries SigV4 material, so ordinary unknown paths keep the
  // management API's JSON 404 instead of turning into S3 XML errors.
  if (!hasSigV4Auth(c)) return false
  if (path === '/' || path === '') return true
  const first = path.slice(1).split('/', 1)[0] ?? ''
  return !RESERVED_TOP_LEVEL.has(first.toLowerCase())
}

export async function handleR2S3Request(c: Context, deps: AppDeps): Promise<Response> {
  const requestId = requestIdOf(c)
  const method = c.req.method.toUpperCase()
  const url = new URL(c.req.url)
  const rawPath = url.pathname
  const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : ''
  const audit: AuditInfo = {
    action: 'r2.s3.auth_failed',
    resourceKind: 'r2_bucket',
    resourceId: '',
    bucket: null,
    key: null,
  }
  let token: R2S3Token | null = null
  try {
    const nowMs = Date.now()
    const auth = await loadAndCheckAuthHeader(c, deps, url, nowMs)
    const body =
      method === 'PUT'
        ? await readRequestBody(c, MAX_OBJECT_BYTES)
        : method === 'POST'
          ? await readRequestBody(c, MAX_XML_BYTES)
          : Buffer.alloc(0)
    verifySigV4({
      parsed: auth.parsed,
      method,
      rawPath,
      rawQuery,
      headers: c.req.raw.headers,
      url,
      body,
      secretAccessKey: auth.secretAccessKey,
    })
    await deps.pool
      .query(
        `update plane_r2_s3_tokens set last_used_at=now()
          where id=$1 and (last_used_at is null or last_used_at <= now()-interval '1 minute')`,
        [auth.token.id]
      )
      .catch(() => undefined)
    token = auth.token
    const response = await dispatch(c, deps, token, method, rawPath, url, body, audit, requestId)
    const outcome =
      response.status >= 400 ? (response.status === 403 ? 'denied' : 'failed') : 'success'
    await auditRequest(c, deps, token, audit, outcome, method)
    return response
  } catch (error) {
    const s3Error = normalizeError(error)
    if (token) {
      await auditRequest(
        c,
        deps,
        token,
        audit,
        s3Error.status === 403 || s3Error.status === 401 ? 'denied' : 'failed',
        method
      )
    } else if (authFailureBudget.take()) {
      await auditRequest(c, deps, null, audit, 'denied', method)
    }
    return errorResponse(requestId, s3Error, method === 'HEAD')
  }
}

/**
 * Register the S3-compatible endpoint. It responds on both `/s3/...` and
 * root-level path style (`/<bucket>/<key>`), which is what AWS CLI and SDKs
 * address when pointed at `--endpoint-url <platform>`.
 */
export function registerR2S3(app: Hono, deps: AppDeps): void {
  app.use('*', async (c, next) => {
    if (!isR2S3Request(c)) return next()
    return handleR2S3Request(c, deps)
  })
}
