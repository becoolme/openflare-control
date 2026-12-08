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
