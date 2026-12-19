import { createHash, createHmac } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { abortSignalError, clearResponseTimeout, fetchWithTimeout } from './fetchWithTimeout.mjs'
import { readResponseTextPrefix } from './httpResponse.mjs'
import { createPinnedRequest } from './pinnedRequest.mjs'

/**
 * Minimal S3 SigV4 single-shot PUT. Zero-dependency on purpose: the runner
 * image carries no SDK for one idempotent upload per backup. The payload is
 * streamed once for hashing and once for the upload itself — artifacts are
 * backup-scale (small), but the discipline costs nothing.
 *
 * Path-style addressing is deliberate: every S3-compatible implementation
 * (MinIO, Ceph, Cloudflare R2) accepts it, while virtual-hosted style
 * depends on endpoint DNS shape the operator cannot always control.
 */

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const hmac = (key, data) => createHmac('sha256', key).update(data).digest()

export const S3_ERROR_BODY_READ_BYTES = 2048
export const S3_CONTROL_REQUEST_TIMEOUT_MS = 60_000
export const S3_UPLOAD_MIN_TIMEOUT_MS = 10 * 60_000
export const S3_UPLOAD_MAX_TIMEOUT_MS = 2 * 60 * 60_000
export const S3_MULTIPART_THRESHOLD_BYTES = 100 * 1024 * 1024
export const S3_MULTIPART_PART_BYTES = 64 * 1024 * 1024
const S3_UPLOAD_ASSUMED_BYTES_PER_SECOND = 128 * 1024

export function s3UploadTimeoutMs(sizeBytes) {
  const size = Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0
  const transferMs = Math.ceil((size * 1000) / S3_UPLOAD_ASSUMED_BYTES_PER_SECOND)
  return Math.min(S3_UPLOAD_MAX_TIMEOUT_MS, S3_UPLOAD_MIN_TIMEOUT_MS + transferMs)
}

/**
 * Mask URL userinfo (`scheme://user:pass@host` → `scheme://***@host`). Fetch
 * and libpq errors quote the request URL verbatim, credentials included, and
 * every runner error ends up in logs and the plane's backup history.
 * @param {string} text
 */
export function scrubUrlCredentials(text) {
  return String(text).replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*(?:@[^\s/?#@]*)*@/gi, '$1***@')
}

/**
 * Mask exact credential values in error text. S3 error bodies can echo the
 * access key back (`<AWSAccessKeyId>` in XML errors, the Credential scope in
 * signature mismatch messages), and runner errors end up in logs and the
 * plane's backup history. Exact-match replacement is race-free by
 * construction: it needs no destination inventory, so a destination deleted
 * while the job was in flight is scrubbed exactly like a live one. Values
 * shorter than 8 characters are poor anchors and never substituted — the
 * same rule the plane-side scrubbing applies.
 * @param {string} text
 * @param {readonly unknown[]} values
 */
export function scrubCredentialValues(text, values) {
  let out = String(text)
  for (const value of values) {
    if (typeof value !== 'string' || value.length < 8) continue
    out = out.split(value).join('[redacted]')
  }
  return out
}

/** The access/secret key pair of an s3 target, for scrubCredentialValues. */
const s3CredentialValues = (s3) => [s3?.accessKey, s3?.secretKey]

async function hashFile(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('data', (c) => hash.update(c))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

/**
 * Transport used unless a test injects `fetchImpl`. Unlike global fetch it
 * resolves the destination through the pinned egress lookup at connect time
 * (see pinnedRequest.mjs), so a DNS answer that changed after the plane's
 * registration check cannot redirect the signed request to loopback,
 * link-local or a cloud metadata endpoint.
 */
export const s3Request = createPinnedRequest({ label: 'S3 endpoint' })

async function sendScrubbed(url, init, timeoutMs, { fetchImpl, requestImpl }) {
  try {
    if (fetchImpl) return await fetchWithTimeout(fetchImpl, url, init, timeoutMs)
    return await requestImpl(url, init, timeoutMs)
  } catch (error) {
    if (init?.signal?.aborted && error === init.signal.reason) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(scrubUrlCredentials(message), { cause: error })
  }
}

/** Release a success response we do not read, so its socket can close. */
const discardBody = async (res) => {
  try {
    await res.body?.cancel().catch(() => {})
  } finally {
    clearResponseTimeout(res)
  }
}

const objectPath = (s3, key) =>
  `/${encodeURIComponent(s3.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`

/**
 * One SigV4-signed path-style request. `payloadHash` is the hex sha256 of
 * the body (the empty-string hash for body-less requests).
 */
async function signedRequest(
  s3,
  method,
  key,
  {
    payloadHash,
    headers = {},
    body,
    query = {},
    timeoutMs = S3_CONTROL_REQUEST_TIMEOUT_MS,
    fetchImpl,
    requestImpl = s3Request,
    signal,
  } = {}
) {
  const endpoint = new URL(s3.endpoint)
  if (endpoint.username || endpoint.password) {
    throw new Error('S3 endpoint must not embed credentials — use accessKey/secretKey')
  }
  const host = endpoint.host
  const path = objectPath(s3, key)
  const hash = payloadHash ?? sha256Hex('')

  const amzDate = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const dateStamp = amzDate.slice(0, 8)

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${hash}\nx-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(query[name] ?? '')}`)
    .join('&')
  const canonicalRequest = [
    method,
    path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    hash,
  ].join('\n')

  const scope = `${dateStamp}/${s3.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')

  // AWS4 signing key derivation: four nested HMACs.
  let keyMaterial = hmac(`AWS4${s3.secretKey}`, dateStamp)
  keyMaterial = hmac(keyMaterial, s3.region)
  keyMaterial = hmac(keyMaterial, 's3')
  keyMaterial = hmac(keyMaterial, 'aws4_request')
  const signature = createHmac('sha256', keyMaterial).update(stringToSign).digest('hex')

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${s3.accessKey}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`

  return sendScrubbed(
    `${s3.endpoint.replace(/\/+$/, '')}${path}${canonicalQuery ? `?${canonicalQuery}` : ''}`,
    {
      method,
      headers: {
        ...headers,
        authorization,
        'x-amz-date': amzDate,
        'x-amz-content-sha256': hash,
      },
      body,
      redirect: 'error',
      ...(signal ? { signal } : {}),
      ...(body ? { duplex: 'half' } : {}),
    },
    timeoutMs,
    { fetchImpl, requestImpl }
  )
}

/** Object key of an artifact under the destination prefix (the exact shape
 * uploads have always used, so retention finds older copies too). */
export const s3ObjectKey = (s3, name) => `${s3.prefix}/${name}`

const s3Failure = async (res, label, s3) => {
  const text = await readResponseTextPrefix(res, S3_ERROR_BODY_READ_BYTES).catch(() => '')
  const body = scrubCredentialValues(text, s3CredentialValues(s3)).slice(0, 300)
  return new Error(`S3 ${label} failed: HTTP ${res.status} ${body}`)
}

const xmlEscape = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

async function initiateMultipart(
  s3,
  key,
  { fetchImpl, requestImpl, controlTimeoutMs = S3_CONTROL_REQUEST_TIMEOUT_MS, signal } = {}
) {
  const res = await signedRequest(s3, 'POST', key, {
    query: { uploads: '' },
    payloadHash: sha256Hex(''),
    timeoutMs: controlTimeoutMs,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(requestImpl ? { requestImpl } : {}),
    ...(signal ? { signal } : {}),
  })
  if (!res.ok) throw await s3Failure(res, 'multipart initiate', s3)
  const text = await readResponseTextPrefix(res, 64 * 1024)
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(text)?.[1]
  if (!uploadId) throw new Error('S3 multipart initiate returned no UploadId')
  return uploadId
}

async function uploadPart(
  s3,
  key,
  uploadId,
  number,
  part,
  { fetchImpl, requestImpl, signal } = {}
) {
  const res = await signedRequest(s3, 'PUT', key, {
    query: { partNumber: String(number), uploadId },
    payloadHash: sha256Hex(part),
    headers: { 'content-length': String(part.length) },
    body: part,
    timeoutMs: s3UploadTimeoutMs(part.length),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(requestImpl ? { requestImpl } : {}),
    ...(signal ? { signal } : {}),
  })
  if (!res.ok) throw await s3Failure(res, `multipart part ${number}`, s3)
  const etag = res.headers.get('etag')
  if (!etag) {
    await discardBody(res)
    throw new Error(`S3 multipart part ${number} returned no ETag`)
  }
  await discardBody(res)
  return etag
}

const xmlUnescape = (value) =>
  String(value).replace(/&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);/gi, (entity, body) => {
    const lower = body.toLowerCase()
    if (lower === 'lt') return '<'
    if (lower === 'gt') return '>'
    if (lower === 'quot') return '"'
    if (lower === 'apos') return "'"
    if (lower === 'amp') return '&'
    const codepoint = lower.startsWith('#x')
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10)
    return Number.isInteger(codepoint) && codepoint >= 0 && codepoint <= 0x10ffff
      ? String.fromCodePoint(codepoint)
      : entity
  })

const xmlTagPattern = (tag, body = false) =>
  new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${tag}(?:\\s[^>]*)?>` +
      (body ? `([\\s\\S]*?)<\\/(?:[A-Za-z_][\\w.-]*:)?${tag}>` : '')
  )

const xmlHasTag = (xml, tag) => xmlTagPattern(tag).test(xml)

const xmlTagText = (xml, tag) => {
  const match = xmlTagPattern(tag, true).exec(xml)
  return match ? xmlUnescape(match[1].trim()) : null
}

const unquoteEtag = (etag) => {
  const trimmed = String(etag ?? '').trim()
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed
}

/**
 * Composite ETags are defined only when every part ETag is the hexadecimal
 * MD5 shape S3 uses for unencrypted multipart uploads. Some S3-compatible
 * endpoints (notably encrypted buckets) deliberately return opaque ETags;
 * those cannot be recomputed and are validated for presence instead.
 */
const expectedMultipartEtag = (parts) => {
  const digests = []
  for (const part of parts) {
    const etag = unquoteEtag(part.etag)
    if (!/^[0-9a-f]{32}$/i.test(etag)) return null
    digests.push(Buffer.from(etag, 'hex'))
  }
  if (digests.length === 0) return null
  return `${createHash('md5').update(Buffer.concat(digests)).digest('hex')}-${digests.length}`
}

const completeMultipartError = (reason, text, s3) => {
  // Embedded S3 <Message> text is peer-controlled and can echo credential
  // material; it becomes part of `reason` before the XML body is attached.
  const scrub = (value) =>
    scrubCredentialValues(scrubUrlCredentials(String(value)), s3CredentialValues(s3)).slice(0, 300)
  const cleanReason = scrub(reason)
  const body = scrub(text)
  return new Error(`S3 multipart complete failed: ${cleanReason}${body ? ` ${body}` : ''}`)
}

/**
 * CompleteMultipartUpload has one dangerous edge no other S3 operation here
 * has: the service may answer HTTP 200 while embedding an <Error> document
 * for a failure it determined asynchronously. A success status is therefore
 * not proof of the object. Validate the XML result against the object the
 * request was completing before letting the upload be recorded.
 */
function validateCompleteMultipartResult(text, s3, key, parts) {
  if (!text.trim()) throw completeMultipartError('empty success body', text, s3)
  if (xmlHasTag(text, 'Error')) {
    const code = xmlTagText(text, 'Code') ?? 'UnknownError'
    const message = xmlTagText(text, 'Message')
    throw completeMultipartError(
      `HTTP 200 embedded S3 error ${code}${message ? `: ${message}` : ''}`,
      text,
      s3
    )
  }
  if (!xmlHasTag(text, 'CompleteMultipartUploadResult')) {
    throw completeMultipartError('missing CompleteMultipartUploadResult', text, s3)
  }
  // AWS always echoes Bucket and Key, but some S3-compatible stores omit
  // them. Absence is not evidence of a wrong object; only a present value
  // that disagrees is.
  const bucket = xmlTagText(text, 'Bucket')
  if (bucket !== null && bucket !== s3.bucket) {
    throw completeMultipartError(`result bucket ${bucket} does not match ${s3.bucket}`, text, s3)
  }
  const resultKey = xmlTagText(text, 'Key')
  if (resultKey !== null && resultKey !== key) {
    throw completeMultipartError(
      `result key ${resultKey} does not match the uploaded object ${key}`,
      text,
      s3
    )
  }
  const etag = xmlTagText(text, 'ETag')
  if (!etag) throw completeMultipartError('result returned no ETag', text, s3)
  const expected = expectedMultipartEtag(parts)
  const actual = unquoteEtag(etag)
  if (expected && /^[0-9a-f]{32}-\d+$/i.test(actual) && actual.toLowerCase() !== expected) {
    throw completeMultipartError('result ETag does not match the completed parts', text, s3)
  }
  return { etag }
}

async function completeMultipart(
  s3,
  key,
  uploadId,
  parts,
  { fetchImpl, requestImpl, controlTimeoutMs = S3_CONTROL_REQUEST_TIMEOUT_MS, signal } = {}
) {
  const body = Buffer.from(
    '<CompleteMultipartUpload>' +
      parts
        .map(
          (part) =>
            `<Part><PartNumber>${part.number}</PartNumber><ETag>${xmlEscape(part.etag)}</ETag></Part>`
        )
        .join('') +
      '</CompleteMultipartUpload>'
  )
  const res = await signedRequest(s3, 'POST', key, {
    query: { uploadId },
    payloadHash: sha256Hex(body),
    headers: { 'content-type': 'application/xml' },
    body,
    timeoutMs: controlTimeoutMs,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(requestImpl ? { requestImpl } : {}),
    ...(signal ? { signal } : {}),
  })
  if (!res.ok) throw await s3Failure(res, 'multipart complete', s3)
  const text = await readResponseTextPrefix(res, 64 * 1024)
  validateCompleteMultipartResult(text, s3, key, parts)
}

async function abortMultipart(
  s3,
  key,
  uploadId,
  { fetchImpl, requestImpl, controlTimeoutMs = S3_CONTROL_REQUEST_TIMEOUT_MS } = {}
) {
  // Best effort: the original failure is the one the caller needs to see.
  await signedRequest(s3, 'DELETE', key, {
    query: { uploadId },
    timeoutMs: controlTimeoutMs,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(requestImpl ? { requestImpl } : {}),
  })
    .then((res) => discardBody(res))
    .catch(() => {})
}

async function uploadMultipart(
  s3,
  key,
  filePath,
  size,
  {
    fetchImpl,
    requestImpl,
    partBytes = S3_MULTIPART_PART_BYTES,
    shouldContinue,
    controlTimeoutMs = S3_CONTROL_REQUEST_TIMEOUT_MS,
    signal,
  } = {}
) {
  if (!Number.isSafeInteger(partBytes) || partBytes < 1) {
    throw new Error('S3 multipart part size must be a positive integer')
  }
  const handle = await open(filePath, 'r')
  try {
    const uploadId = await initiateMultipart(s3, key, {
      fetchImpl,
      requestImpl,
      controlTimeoutMs,
      ...(signal ? { signal } : {}),
    })
    try {
      const parts = []
      let offset = 0
      let number = 1
      while (offset < size) {
        // A caller-provided veto (for example a destination disabled while
        // parts are in flight) abandons the upload: the catch below issues
        // the multipart abort so no orphaned parts bill in the bucket.
        if (signal?.aborted) throw abortSignalError(signal)
        if (shouldContinue && !(await shouldContinue())) {
          if (signal?.aborted) throw abortSignalError(signal)
          throw new Error('S3 multipart upload aborted by the caller')
        }
        const length = Math.min(partBytes, size - offset)
        const part = Buffer.allocUnsafe(length)
        const { bytesRead } = await handle.read(part, 0, length, offset)
        if (bytesRead !== length) {
          throw new Error(`short read at ${offset}: got ${bytesRead} of ${length} bytes`)
        }
        parts.push({
          number,
          etag: await uploadPart(s3, key, uploadId, number, part, {
            fetchImpl,
            requestImpl,
            ...(signal ? { signal } : {}),
          }),
        })
        offset += length
        number += 1
      }
      if (signal?.aborted) throw abortSignalError(signal)
      await completeMultipart(s3, key, uploadId, parts, {
        fetchImpl,
        requestImpl,
        controlTimeoutMs,
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      await abortMultipart(s3, key, uploadId, { fetchImpl, requestImpl, controlTimeoutMs })
      throw error
    }
  } finally {
    await handle.close()
  }
}

/**
 * @param {object} s3 — { endpoint, bucket, accessKey, secretKey, region, prefix }
 * @param {string} filePath local artifact path
 * @param {string} name object name within the prefix
 */
export async function uploadToS3(
  s3,
  filePath,
  name,
  {
    timeoutMs,
    fetchImpl,
    requestImpl,
    multipartThresholdBytes = S3_MULTIPART_THRESHOLD_BYTES,
    partBytes = S3_MULTIPART_PART_BYTES,
    shouldContinue,
    controlTimeoutMs = S3_CONTROL_REQUEST_TIMEOUT_MS,
    signal,
  } = {}
) {
  if (signal?.aborted) throw abortSignalError(signal)
  const size = (await stat(filePath)).size
  const key = s3ObjectKey(s3, name)
  if (size > multipartThresholdBytes) {
    await uploadMultipart(s3, key, filePath, size, {
      fetchImpl,
      requestImpl,
      partBytes,
      shouldContinue,
      controlTimeoutMs,
      ...(signal ? { signal } : {}),
    })
    return { key, bytes: size, multipart: true }
  }
  const payloadHash = await hashFile(filePath)
  const res = await signedRequest(s3, 'PUT', key, {
    payloadHash,
    headers: {
      'content-length': String(size),
      'content-type': filePath.endsWith('.age') ? 'application/octet-stream' : 'application/gzip',
    },
    body: createReadStream(filePath),
    timeoutMs: timeoutMs ?? s3UploadTimeoutMs(size),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(requestImpl ? { requestImpl } : {}),
    ...(signal ? { signal } : {}),
  })
  if (!res.ok) {
    const text = await readResponseTextPrefix(res, S3_ERROR_BODY_READ_BYTES).catch(() => '')
    const body = scrubCredentialValues(text, s3CredentialValues(s3)).slice(0, 300)
    throw new Error(`S3 upload failed: HTTP ${res.status} ${body}`)
  }
  await discardBody(res)
  return { key, bytes: size }
}

/**
 * Delete an offsite copy (retention). A missing object is success — S3
 * answers 204 either way, and a 404 from a stricter implementation means
 * the goal is already met.
 */
export async function deleteFromS3(s3, name, options = {}) {
  return deleteKeyFromS3(s3, s3ObjectKey(s3, name), options)
}

/**
 * Delete one object by its full key, as an upload recorded it. Unlike
 * `deleteFromS3` no destination prefix is applied: the recorded key already
 * carries the prefix that was in effect at upload time.
 */
export async function deleteKeyFromS3(s3, key, { timeoutMs, fetchImpl, requestImpl } = {}) {
  const res = await signedRequest(s3, 'DELETE', key, { timeoutMs, fetchImpl, requestImpl })
  if (!res.ok && res.status !== 404) {
    const text = await readResponseTextPrefix(res, S3_ERROR_BODY_READ_BYTES).catch(() => '')
    const body = scrubCredentialValues(text, s3CredentialValues(s3)).slice(0, 300)
    throw new Error(`S3 delete failed: HTTP ${res.status} ${body}`)
  }
  await discardBody(res)
  return { key }
}
