import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  deleteFromS3,
  S3_UPLOAD_MAX_TIMEOUT_MS,
  S3_UPLOAD_MIN_TIMEOUT_MS,
  s3UploadTimeoutMs,
  uploadToS3,
} from '../lib/s3.mjs'
import { createPinnedFetch } from '../lib/pinnedFetch.mjs'

const target = {
  endpoint: 'https://s3.example.com',
  bucket: 'backups',
  accessKey: 'AKID',
  secretKey: 'secret',
  region: 'auto',
  prefix: 'ofb',
}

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
        { timeoutMs: 40 }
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
      const number = parsed.searchParams.get('partNumber')
      return new Response('', { status: 200, headers: { etag: `"etag-${number}"` } })
    }
    if (init.method === 'POST' && parsed.searchParams.get('uploadId') === 'up-1') {
      return new Response('<CompleteMultipartUploadResult/>', { status: 200 })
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
    assert.match(body, /<ETag>&quot;etag-1&quot;<\/ETag>/)
    assert.match(body, /<ETag>&quot;etag-3&quot;<\/ETag>/)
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

test('s3 delete releases the 2xx response body so the pinned socket is not held open', async () => {
  // The pinned transport is node http on a keep-alive agent: an unread 2xx
  // body keeps its socket checked out, so the server sees the connection
  // close only once the client lets the response go.
  let closed = 0
  const server = createServer((req, res) => {
    res.on('close', () => closed++)
    res.writeHead(200, { 'content-type': 'application/xml' })
    res.write('<DeleteResult>')
    // Never end: only a client that discards the body releases the socket.
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const fetchImpl = createPinnedFetch({ isAllowed: () => true })
    const result = await deleteFromS3(
      { ...target, endpoint: `http://127.0.0.1:${port}` },
      'artifact.tar.gz',
      { timeoutMs: 5_000, fetchImpl }
    )
    assert.equal(result.key, 'ofb/artifact.tar.gz')
    for (let i = 0; i < 50 && closed === 0; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(closed, 1, 'the unread body must be cancelled, closing the connection')
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})
