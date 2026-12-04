import { createHash, createHmac } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'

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
 * @param {object} s3 — { endpoint, bucket, accessKey, secretKey, region, prefix }
 * @param {string} filePath local artifact path
 * @param {string} name object name within the prefix
 */
export async function uploadToS3(s3, filePath, name) {
  const payloadHash = await hashFile(filePath)
  const size = (await stat(filePath)).size
  const key = `${s3.prefix}/${name}`
  const url = `${s3.endpoint}/${encodeURIComponent(s3.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`
  const host = new URL(s3.endpoint).host

  const now = new Date()
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const dateStamp = amzDate.slice(0, 8)

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [
    'PUT',
    `/${encodeURIComponent(s3.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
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

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      authorization,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      'content-length': String(size),
      'content-type': filePath.endsWith('.age') ? 'application/octet-stream' : 'application/gzip',
    },
    body: createReadStream(filePath),
    duplex: 'half',
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`S3 upload failed: HTTP ${res.status} ${text.slice(0, 300)}`)
  }
  return { key, bytes: size }
}
