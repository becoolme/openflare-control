import { createHash, createHmac } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { fetchWithTimeout } from './fetchWithTimeout.mjs'
import { readResponseTextPrefix } from './httpResponse.mjs'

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

async function hashFile(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('data', (c) => hash.update(c))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject)
  })
}

async function fetchScrubbed(url, init, timeoutMs, fetchImpl) {
  try {
    return await fetchWithTimeout(fetchImpl, url, init, timeoutMs)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(scrubUrlCredentials(message))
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
    timeoutMs = S3_CONTROL_REQUEST_TIMEOUT_MS,
    fetchImpl = fetch,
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
  const canonicalRequest = [method, path, '', canonicalHeaders, signedHeaders, hash].join('\n')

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

  return fetchScrubbed(
    `${s3.endpoint.replace(/\/+$/, '')}${path}`,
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
      ...(body ? { duplex: 'half' } : {}),
    },
    timeoutMs,
    fetchImpl
  )
}

/** Object key of an artifact under the destination prefix (the exact shape
 * uploads have always used, so retention finds older copies too). */
export const s3ObjectKey = (s3, name) => `${s3.prefix}/${name}`

/**
 * @param {object} s3 — { endpoint, bucket, accessKey, secretKey, region, prefix }
 * @param {string} filePath local artifact path
 * @param {string} name object name within the prefix
 */
export async function uploadToS3(s3, filePath, name, { timeoutMs, fetchImpl } = {}) {
  const payloadHash = await hashFile(filePath)
  const size = (await stat(filePath)).size
  const key = s3ObjectKey(s3, name)
  const res = await signedRequest(s3, 'PUT', key, {
    payloadHash,
    headers: {
      'content-length': String(size),
      'content-type': filePath.endsWith('.age') ? 'application/octet-stream' : 'application/gzip',
    },
    body: createReadStream(filePath),
    timeoutMs: timeoutMs ?? s3UploadTimeoutMs(size),
    fetchImpl,
  })
  if (!res.ok) {
    const text = await readResponseTextPrefix(res, S3_ERROR_BODY_READ_BYTES).catch(() => '')
    throw new Error(`S3 upload failed: HTTP ${res.status} ${text.slice(0, 300)}`)
  }
  return { key, bytes: size }
}

/**
 * Delete an offsite copy (retention). A missing object is success — S3
 * answers 204 either way, and a 404 from a stricter implementation means
 * the goal is already met.
 */
export async function deleteFromS3(s3, name, { timeoutMs, fetchImpl } = {}) {
  const key = s3ObjectKey(s3, name)
  const res = await signedRequest(s3, 'DELETE', key, { timeoutMs, fetchImpl })
  if (!res.ok && res.status !== 404) {
    const text = await readResponseTextPrefix(res, S3_ERROR_BODY_READ_BYTES).catch(() => '')
    throw new Error(`S3 delete failed: HTTP ${res.status} ${text.slice(0, 300)}`)
  }
  return { key }
}
