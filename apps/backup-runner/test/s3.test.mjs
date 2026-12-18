import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  deleteFromS3,
  deleteKeyFromS3,
  S3_UPLOAD_MAX_TIMEOUT_MS,
  S3_UPLOAD_MIN_TIMEOUT_MS,
  s3UploadTimeoutMs,
  scrubCredentialValues,
  uploadToS3,
} from '../lib/s3.mjs'
import { createPinnedRequest } from '../lib/pinnedRequest.mjs'

// Local fixtures dial 127.0.0.1, which the production guard refuses by design.
// These tests inject an explicitly permissive transport policy to exercise the
// request path itself; the default guard is covered separately below.
const allowLoopback = createPinnedRequest({
  isAllowed: () => true,
  isHostnameBlocked: () => false,
})

const target = {
  endpoint: 'https://s3.example.com',
  bucket: 'backups',
  accessKey: 'AKID',
  secretKey: 'secret',
  region: 'auto',
  prefix: 'ofb',
}

const md5Hex = (bytes) => createHash('md5').update(bytes).digest('hex')
const compositeEtag = (hexDigests) =>
  `${md5Hex(Buffer.concat(hexDigests.map((hex) => Buffer.from(hex, 'hex'))))}-${hexDigests.length}`
const completeResultXml = (key, etag) =>
  '<CompleteMultipartUploadResult>' +
  `<Bucket>${target.bucket}</Bucket><Key>${key}</Key><ETag>"${etag}"</ETag>` +
  '</CompleteMultipartUploadResult>'

async function artifactFile() {
  const dir = await mkdtemp(join(tmpdir(), 'backup-s3-timeout-'))
  const file = join(dir, 'artifact.tar.gz')
  await writeFile(file, 'payload')
  return { dir, file }
}

test('s3 upload and delete reject a never-resolving fetch after the configured timeout', async () => {
  const { dir, file } = await artifactFile()
  const seen = []
  const fetchImpl = (url, init) => {
    seen.push({ url, init })
    return new Promise(() => {})
  }
  try {
    await assert.rejects(
      uploadToS3(target, file, 'artifact.tar.gz', { timeoutMs: 20, fetchImpl }),
      /HTTP request timed out after 20 ms/
    )
    await assert.rejects(
      deleteFromS3(target, 'artifact.tar.gz', { timeoutMs: 20, fetchImpl }),
      /HTTP request timed out after 20 ms/
    )
    assert.equal(seen.length, 2)
    for (const call of seen) {
      assert.equal(call.init.redirect, 'error')
      assert.equal(call.init.signal.aborted, true)
    }
    assert.equal(seen[0].init.method, 'PUT')
    assert.equal(seen[1].init.method, 'DELETE')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a live s3 endpoint that accepts the upload and never responds is timed out', async () => {
  const { dir, file } = await artifactFile()
  const server = createServer((req) => {
    req.resume()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await assert.rejects(
      uploadToS3(
        { ...target, endpoint: `http://127.0.0.1:${server.address().port}` },
        file,
        'artifact.tar.gz',
        { timeoutMs: 40, requestImpl: allowLoopback }
      ),
      /HTTP request timed out after 40 ms/
    )
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('s3 upload deadlines scale with artifact size and remain capped', () => {
  assert.equal(s3UploadTimeoutMs(0), S3_UPLOAD_MIN_TIMEOUT_MS)
  assert.ok(s3UploadTimeoutMs(100 * 1024 * 1024) > S3_UPLOAD_MIN_TIMEOUT_MS)
  assert.equal(s3UploadTimeoutMs(1024 * 1024 * 1024 * 1024), S3_UPLOAD_MAX_TIMEOUT_MS)
})

test('multipart upload creates, uploads every part and completes', async () => {
  const { dir, file } = await artifactFile()
  const calls = []
  const partEtags = []
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url)
    calls.push({ method: init.method, url: parsed, body: init.body })
    if (init.method === 'POST' && parsed.searchParams.has('uploads')) {
      return new Response(
        '<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>',
        { status: 200 }
      )
    }
    if (init.method === 'PUT' && parsed.searchParams.has('partNumber')) {
      const etag = md5Hex(init.body)
      partEtags.push(etag)
      return new Response('', { status: 200, headers: { etag: `"${etag}"` } })
    }
    if (init.method === 'POST' && parsed.searchParams.get('uploadId') === 'up-1') {
      return new Response(completeResultXml('ofb/artifact.tar.gz', compositeEtag(partEtags)), {
        status: 200,
      })
    }
    if (init.method === 'DELETE' && parsed.searchParams.get('uploadId') === 'up-1') {
      return new Response('', { status: 204 })
    }
    throw new Error(`unexpected request ${init.method} ${url}`)
  }
  try {
    const result = await uploadToS3(target, file, 'artifact.tar.gz', {
      fetchImpl,
      multipartThresholdBytes: 1,
      partBytes: 3,
    })
    assert.equal(result.multipart, true)
    assert.equal(result.bytes, 'payload'.length)
    assert.equal(calls.length, 5, 'initiate + three parts + complete')
    assert.equal(calls[0].method, 'POST')
    assert.ok(calls[0].url.searchParams.has('uploads'))
    assert.deepEqual(
      calls.slice(1, -1).map((call) => call.url.searchParams.get('partNumber')),
      ['1', '2', '3']
    )
    const complete = calls.at(-1)
    assert.equal(complete.method, 'POST')
    assert.equal(complete.url.searchParams.get('uploadId'), 'up-1')
    const body = complete.body.toString()
    assert.match(body, /<ETag>&quot;[0-9a-f]{32}&quot;<\/ETag>/)
    assert.equal((body.match(/<Part>/g) ?? []).length, 3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed multipart part aborts the upload and keeps the original error', async () => {
  const { dir, file } = await artifactFile()
  const calls = []
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url)
    calls.push({ method: init.method, url: parsed })
    if (init.method === 'POST' && parsed.searchParams.has('uploads')) {
      return new Response('<UploadId>up-2</UploadId>', { status: 200 })
    }
    if (init.method === 'PUT' && parsed.searchParams.get('partNumber') === '1') {
      return new Response('', { status: 200, headers: { etag: '"one"' } })
    }
    if (init.method === 'PUT' && parsed.searchParams.get('partNumber') === '2') {
      return new Response('part failed', { status: 500 })
    }
    if (init.method === 'DELETE' && parsed.searchParams.get('uploadId') === 'up-2') {
      return new Response('', { status: 204 })
    }
    throw new Error(`unexpected request ${init.method} ${url}`)
  }
  try {
    await assert.rejects(
      uploadToS3(target, file, 'artifact.tar.gz', {
        fetchImpl,
        multipartThresholdBytes: 1,
        partBytes: 3,
      }),
      /S3 multipart part 2 failed: HTTP 500/
    )
    const abort = calls.at(-1)
    assert.equal(abort.method, 'DELETE')
    assert.equal(abort.url.searchParams.get('uploadId'), 'up-2')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a large s3 error body is canceled after its bounded prefix', async () => {
  const { dir, file } = await artifactFile()
  let pulls = 0
  let canceled = false
  const stream = new ReadableStream(
    {
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(1024).fill(120))
      },
      cancel() {
        canceled = true
      },
    },
    { highWaterMark: 0 }
  )
  const fetchImpl = async () => new Response(stream, { status: 403 })

  try {
    const error = await uploadToS3(target, file, 'artifact.tar.gz', { fetchImpl }).then(
      () => assert.fail('upload must fail'),
      (caught) => caught
    )
    assert.match(error.message, /^S3 upload failed: HTTP 403 x+$/)
    assert.ok(error.message.length < 330)
    assert.equal(canceled, true)
    assert.ok(pulls <= 3, `expected at most 3 bounded reads, got ${pulls}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('scrubCredentialValues masks exact credential values and skips short anchors', () => {
  assert.equal(
    scrubCredentialValues('err <AWSAccessKeyId>AKIDEXAMPLE123</AWSAccessKeyId> end', [
      'AKIDEXAMPLE123',
      'secretvalue999',
    ]),
    'err <AWSAccessKeyId>[redacted]</AWSAccessKeyId> end'
  )
  // Both occurrences of a repeated value go.
  assert.equal(
    scrubCredentialValues('aa secretvalue999 bb secretvalue999', ['secretvalue999']),
    'aa [redacted] bb [redacted]'
  )
  // Short values are poor anchors and never substituted; non-strings are ignored.
  assert.equal(
    scrubCredentialValues('keep abc123 in place', ['abc123', null, undefined]),
    'keep abc123 in place'
  )
})

test('an s3 upload error never echoes the destination access or secret key', async () => {
  const { dir, file } = await artifactFile()
  const accessKey = 'AKIDEXAMPLE999'
  const secretKey = `sk-credential-${Date.now()}`
  const echoBody =
    `<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code>` +
    `<AWSAccessKeyId>${accessKey}</AWSAccessKeyId>` +
    `<StringToSign>AWS4-HMAC-SHA256 Credential=${accessKey}/20261213/auto/s3/aws4_request ${secretKey}</StringToSign></Error>`
  const fetchImpl = async () =>
    new Response(echoBody, { status: 403, headers: { 'content-type': 'application/xml' } })
  try {
    const error = await uploadToS3({ ...target, accessKey, secretKey }, file, 'artifact.tar.gz', {
      timeoutMs: 5000,
      fetchImpl,
    }).then(
      () => assert.fail('upload must fail'),
      (e) => e
    )
    assert.ok(error instanceof Error)
    assert.match(error.message, /S3 upload failed: HTTP 403/)
    assert.equal(error.message.includes(accessKey), false, 'access key echoed into the error')
    assert.equal(error.message.includes(secretKey), false, 'secret key echoed into the error')
    assert.match(error.message, /\[redacted\]/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('#919 multipart upload aborts mid-flight when shouldContinue vetoes a part', async () => {
  const { dir, file } = await artifactFile()
  const calls = []
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url)
    calls.push({ method: init.method, url: parsed })
    if (init.method === 'POST' && parsed.searchParams.has('uploads')) {
      return new Response(
        '<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>',
        { status: 200 }
      )
    }
    if (init.method === 'PUT' && parsed.searchParams.has('partNumber')) {
      const number = parsed.searchParams.get('partNumber')
      return new Response('', { status: 200, headers: { etag: `"etag-${number}"` } })
    }
    if (init.method === 'DELETE' && parsed.searchParams.get('uploadId') === 'up-1') {
      return new Response('', { status: 204 })
    }
    throw new Error(`unexpected request ${init.method} ${url}`)
  }
  try {
    // The destination is revoked after the first part: the veto trips before
    // part two, the upload never completes, and the multipart session is aborted.
    let part = 0
    const shouldContinue = async () => {
      part += 1
      return part <= 1
    }
    await assert.rejects(
      uploadToS3(target, file, 'artifact.tar.gz', {
        fetchImpl,
        multipartThresholdBytes: 1,
        partBytes: 2,
        shouldContinue,
      }),
      /aborted by the caller/
    )
    assert.ok(
      !calls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.searchParams.get('uploadId') === 'up-1' &&
          !c.url.searchParams.has('uploads')
      ),
      'never completes'
    )
    const abort = calls.find((c) => c.method === 'DELETE')
    assert.ok(abort, 'multipart abort issued')
    assert.equal(abort.url.searchParams.get('uploadId'), 'up-1')
    // Only the first part went out before the veto.
    assert.equal(calls.filter((c) => c.url.searchParams.has('partNumber')).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('#1984 external cancellation stops a multipart part and still aborts the session', async () => {
  const { dir, file } = await artifactFile()
  const controller = new AbortController()
  const leaseError = new Error('backup lease lost: the plane no longer considers this job running')
  leaseError.code = 'BACKUP_LEASE_LOST'
  const calls = []
  let markPartStarted
  const partStarted = new Promise((resolve) => {
    markPartStarted = resolve
  })
  const fetchImpl = (url, init) => {
    const parsed = new URL(url)
    calls.push({ method: init.method, url: parsed, signal: init.signal })
    if (init.method === 'POST' && parsed.searchParams.has('uploads')) {
      return Promise.resolve(
        new Response(
          '<InitiateMultipartUploadResult><UploadId>up-lease</UploadId></InitiateMultipartUploadResult>',
          { status: 200 }
        )
      )
    }
    if (init.method === 'PUT' && parsed.searchParams.has('partNumber')) {
      markPartStarted()
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    }
    if (init.method === 'DELETE' && parsed.searchParams.get('uploadId') === 'up-lease') {
      return Promise.resolve(new Response('', { status: 204 }))
    }
    return Promise.reject(new Error(`unexpected request ${init.method} ${url}`))
  }
  try {
    const upload = uploadToS3(target, file, 'artifact.tar.gz', {
      fetchImpl,
      multipartThresholdBytes: 1,
      partBytes: 2,
      signal: controller.signal,
    })
    await partStarted
    controller.abort(leaseError)
    const error = await upload.then(
      () => assert.fail('upload must not succeed after lease loss'),
      (caught) => caught
    )
    assert.equal(error, leaseError, 'the typed lease-loss reason is preserved')
    const partCalls = calls.filter((call) => call.url.searchParams.has('partNumber'))
    assert.equal(partCalls.length, 1, 'no further part starts after cancellation')
    assert.equal(partCalls[0].signal.aborted, true, 'the in-flight part request is aborted')
    assert.equal(
      calls.some(
        (call) =>
          call.method === 'POST' &&
          call.url.searchParams.get('uploadId') === 'up-lease' &&
          !call.url.searchParams.has('uploads')
      ),
      false,
      'the multipart upload never completes'
    )
    const abort = calls.find((call) => call.method === 'DELETE')
    assert.ok(abort, 'multipart abort issued')
    assert.equal(abort.url.searchParams.get('uploadId'), 'up-lease')
    assert.equal(abort.signal.aborted, false, 'the multipart abort itself is not cancelled')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('#1984 pinned transport aborts an in-flight multipart part', async () => {
  const { dir, file } = await artifactFile()
  const controller = new AbortController()
  const leaseError = new Error('backup lease lost: the plane no longer considers this job running')
  leaseError.code = 'BACKUP_LEASE_LOST'
  const seen = []
  let markPartStarted
  const partStarted = new Promise((resolve) => {
    markPartStarted = resolve
  })
  const server = createServer((req, res) => {
    const parsed = new URL(req.url, 'http://localhost')
    seen.push({ method: req.method, query: parsed.searchParams })
    req.resume()
    if (req.method === 'POST' && parsed.searchParams.has('uploads')) {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(
        '<InitiateMultipartUploadResult><UploadId>up-pinned-lease</UploadId></InitiateMultipartUploadResult>'
      )
      return
    }
    if (req.method === 'PUT' && parsed.searchParams.has('partNumber')) {
      req.on('end', markPartStarted)
      return
    }
    if (req.method === 'DELETE' && parsed.searchParams.get('uploadId') === 'up-pinned-lease') {
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(500)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const upload = uploadToS3(
      { ...target, endpoint: `http://127.0.0.1:${server.address().port}` },
      file,
      'artifact.tar.gz',
      {
        multipartThresholdBytes: 1,
        partBytes: 2,
        requestImpl: allowLoopback,
        signal: controller.signal,
      }
    )
    await partStarted
    controller.abort(leaseError)
    const error = await upload.then(
      () => assert.fail('upload must not succeed after lease loss'),
      (caught) => caught
    )
    assert.equal(error, leaseError, 'the pinned transport preserves the typed lease-loss reason')
    assert.equal(
      seen.filter((call) => call.query.has('partNumber')).length,
      1,
      'no further part starts after cancellation'
    )
    assert.equal(
      seen.some(
        (call) =>
          call.method === 'POST' &&
          call.query.get('uploadId') === 'up-pinned-lease' &&
          !call.query.has('uploads')
      ),
      false,
      'the multipart upload never completes'
    )
    assert.ok(
      seen.some(
        (call) => call.method === 'DELETE' && call.query.get('uploadId') === 'up-pinned-lease'
      ),
      'multipart abort issued'
    )
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('an s3 delete error never echoes the destination access key', async () => {
  const accessKey = 'AKIDEXAMPLE777'
  const echoBody = `<Error><AWSAccessKeyId>${accessKey}</AWSAccessKeyId></Error>`
  const fetchImpl = async () => new Response(echoBody, { status: 403 })
  const error = await deleteFromS3(
    { ...target, accessKey, secretKey: 'secretvalue999' },
    'artifact.tar.gz',
    { timeoutMs: 5000, fetchImpl }
  ).then(
    () => assert.fail('delete must fail'),
    (e) => e
  )
  assert.equal(error.message.includes(accessKey), false, 'access key echoed into the delete error')
  assert.match(error.message, /\[redacted\]/)
})

test('a credential straddling the error-text cut is scrubbed before truncation', async () => {
  const secretKey = 'sk-straddle-secret-0123456789'
  // The secret starts 10 characters before the 300-character cut: truncating
  // first would leave a 10-character prefix the exact-match scrub can't see.
  const echoBody = `${'x'.repeat(290)}${secretKey}</Error>`
  const fetchImpl = async () => new Response(echoBody, { status: 403 })
  const error = await deleteFromS3({ ...target, secretKey }, 'artifact.tar.gz', {
    timeoutMs: 5000,
    fetchImpl,
  }).then(
    () => assert.fail('delete must fail'),
    (e) => e
  )
  assert.equal(error.message.includes(secretKey.slice(0, 10)), false, 'secret prefix leaked')
  assert.match(error.message, /\[redacted\]/)
})

test('a recorded key is deleted at exactly that key, with no prefix applied', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), method: init.method })
    return new Response(null, { status: 204 })
  }
  await deleteKeyFromS3(target, 'old-prefix/backup-1.tar.age', { timeoutMs: 1000, fetchImpl })
  await deleteFromS3(target, 'backup-1.tar.age', { timeoutMs: 1000, fetchImpl })
  assert.deepEqual(
    seen.map((call) => [call.method, new URL(call.url).pathname]),
    [
      ['DELETE', '/backups/old-prefix/backup-1.tar.age'],
      ['DELETE', '/backups/ofb/backup-1.tar.age'],
    ]
  )
})

test('multipart complete rejects an HTTP 200 body containing an embedded S3 error', async () => {
  const { dir, file } = await artifactFile()
  const calls = []
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url)
    calls.push({ method: init.method, url: parsed })
    if (init.method === 'POST' && parsed.searchParams.has('uploads')) {
      return new Response(
        '<InitiateMultipartUploadResult><UploadId>up-bad</UploadId></InitiateMultipartUploadResult>',
        {
          status: 200,
        }
      )
    }
    if (init.method === 'PUT' && parsed.searchParams.has('partNumber')) {
      return new Response('', { status: 200, headers: { etag: `"${md5Hex(init.body)}"` } })
    }
    if (init.method === 'POST' && parsed.searchParams.get('uploadId') === 'up-bad') {
      return new Response(
        '<Error><Code>InvalidPart</Code><Message>part missing</Message></Error>',
        { status: 200 }
      )
    }
    if (init.method === 'DELETE' && parsed.searchParams.get('uploadId') === 'up-bad') {
      return new Response('', { status: 204 })
    }
    throw new Error(`unexpected request ${init.method} ${url}`)
  }
  try {
    await assert.rejects(
      uploadToS3(target, file, 'artifact.tar.gz', {
        fetchImpl,
        multipartThresholdBytes: 1,
        partBytes: 3,
      }),
      /HTTP 200 embedded S3 error InvalidPart/
    )
    assert.equal(calls.at(-1).method, 'DELETE', 'failed completion aborts the multipart upload')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('multipart complete embedded errors never echo destination credentials', async () => {
  const { dir, file } = await artifactFile()
  const accessKey = 'AKIDCOMPLETE999'
  const secretKey = 'sk-complete-secret-0123456789'
  const sensitiveTarget = { ...target, accessKey, secretKey }
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url)
    if (init.method === 'POST' && parsed.searchParams.has('uploads')) {
      return new Response('<UploadId>up-secret</UploadId>', { status: 200 })
    }
    if (init.method === 'PUT' && parsed.searchParams.has('partNumber')) {
      return new Response('', { status: 200, headers: { etag: `"${md5Hex(init.body)}"` } })
    }
    if (init.method === 'POST' && parsed.searchParams.get('uploadId') === 'up-secret') {
      return new Response(
        `<Error><Code>AccessDenied</Code><Message>Credential=${accessKey} uses ${secretKey} ${'x'.repeat(500)}</Message></Error>`,
        { status: 200 }
      )
    }
    if (init.method === 'DELETE') return new Response('', { status: 204 })
    throw new Error(`unexpected request ${init.method} ${url}`)
  }
  try {
    const error = await uploadToS3(sensitiveTarget, file, 'artifact.tar.gz', {
      fetchImpl,
      multipartThresholdBytes: 1,
      partBytes: 3,
    }).then(
      () => assert.fail('complete must fail'),
      (caught) => caught
    )
    assert.equal(error.message.includes(accessKey), false, 'access key echoed')
    assert.equal(error.message.includes(secretKey), false, 'secret key echoed')
    assert.match(error.message, /\[redacted\]/)
    assert.ok(error.message.length < 700, `unbounded embedded error text: ${error.message.length}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('multipart complete rejects a wrong bucket, key or standard ETag', async () => {
  const cases = [
    {
      xml: (key, etag) =>
        `<CompleteMultipartUploadResult><Bucket>other</Bucket><Key>${key}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`,
      pattern: /result bucket other does not match backups/,
    },
    {
      xml: (_key, etag) =>
        `<CompleteMultipartUploadResult><Bucket>backups</Bucket><Key>ofb/other.tar.gz</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`,
      pattern: /result key .* does not match the uploaded object/,
    },
    {
      xml: (key) =>
        `<CompleteMultipartUploadResult><Bucket>backups</Bucket><Key>${key}</Key><ETag>"${'0'.repeat(32)}-3"</ETag></CompleteMultipartUploadResult>`,
      pattern: /result ETag does not match the completed parts/,
    },
  ]
  for (const variant of cases) {
    const { dir, file } = await artifactFile()
    const partEtags = []
    const fetchImpl = async (url, init) => {
      const parsed = new URL(url)
      if (init.method === 'POST' && parsed.searchParams.has('uploads')) {
        return new Response('<UploadId>up-verify</UploadId>', { status: 200 })
      }
      if (init.method === 'PUT' && parsed.searchParams.has('partNumber')) {
        const etag = md5Hex(init.body)
        partEtags.push(etag)
        return new Response('', { status: 200, headers: { etag: `"${etag}"` } })
      }
      if (init.method === 'POST' && parsed.searchParams.get('uploadId') === 'up-verify') {
        return new Response(variant.xml('ofb/artifact.tar.gz', compositeEtag(partEtags)), {
          status: 200,
        })
      }
      if (init.method === 'DELETE') return new Response('', { status: 204 })
      throw new Error(`unexpected request ${init.method} ${url}`)
    }
    try {
      await assert.rejects(
        uploadToS3(target, file, 'artifact.tar.gz', {
          fetchImpl,
          multipartThresholdBytes: 1,
          partBytes: 3,
        }),
        variant.pattern
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('multipart complete accepts a result that omits Bucket and Key', async () => {
  const { dir, file } = await artifactFile()
  const partEtags = []
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url)
    if (init.method === 'POST' && parsed.searchParams.has('uploads')) {
      return new Response('<UploadId>up-sparse</UploadId>', { status: 200 })
    }
    if (init.method === 'PUT' && parsed.searchParams.has('partNumber')) {
      const etag = md5Hex(init.body)
      partEtags.push(etag)
      return new Response('', { status: 200, headers: { etag: `"${etag}"` } })
    }
    if (init.method === 'POST' && parsed.searchParams.get('uploadId') === 'up-sparse') {
      return new Response(
        `<CompleteMultipartUploadResult><ETag>"${compositeEtag(partEtags)}"</ETag></CompleteMultipartUploadResult>`,
        { status: 200 }
      )
    }
    throw new Error(`unexpected request ${init.method} ${url}`)
  }
  try {
    await uploadToS3(target, file, 'artifact.tar.gz', {
      fetchImpl,
      multipartThresholdBytes: 1,
      partBytes: 3,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('multipart initiate response-body reads are bounded by the request deadline', async () => {
  const { dir, file } = await artifactFile()
  let canceled = false
  const stream = new ReadableStream(
    {
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        canceled = true
      },
    },
    { highWaterMark: 0 }
  )
  const fetchImpl = async () => new Response(stream, { status: 200 })
  try {
    await assert.rejects(
      uploadToS3(target, file, 'artifact.tar.gz', {
        fetchImpl,
        multipartThresholdBytes: 1,
        partBytes: 3,
        controlTimeoutMs: 20,
      }),
      /HTTP request timed out after 20 ms/
    )
    assert.equal(canceled, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stalled s3 error bodies do not extend a fetch request past its deadline', async () => {
  const { dir, file } = await artifactFile()
  let canceled = false
  const stream = new ReadableStream(
    {
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        canceled = true
      },
    },
    { highWaterMark: 0 }
  )
  const fetchImpl = async () => new Response(stream, { status: 500 })
  try {
    const started = Date.now()
    await assert.rejects(
      uploadToS3(target, file, 'artifact.tar.gz', { timeoutMs: 20, fetchImpl }),
      /S3 upload failed: HTTP 500/
    )
    assert.ok(Date.now() - started < 500, 'stalled error body escaped its deadline')
    assert.equal(canceled, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a pinned transport response that stalls after headers is still timed out', async () => {
  const { dir, file } = await artifactFile()
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.flushHeaders()
      // Never write or end the body: only the absolute body deadline may
      // unblock the reader.
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const started = Date.now()
    await assert.rejects(
      uploadToS3(
        { ...target, endpoint: `http://127.0.0.1:${server.address().port}` },
        file,
        'artifact.tar.gz',
        { timeoutMs: 40, requestImpl: allowLoopback }
      ),
      /S3 upload failed: HTTP 500/
    )
    assert.ok(Date.now() - started < 1000, 'pinned stalled body escaped its deadline')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
