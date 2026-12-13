// Regression coverage for destination-licence revalidation during offsite
// uploads: a destination disabled after the job-start snapshot must not keep
// receiving the backup — neither a fresh upload nor the remainder of a
// multipart one — while undecidable rechecks fail open.
//
//   node --test apps/backup-runner/test/offsiteUpload.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uploadForDestination, destinationStillLicensed } from '../lib/offsiteUpload.mjs'
import { uploadToS3 } from '../lib/s3.mjs'

const dest = {
  id: 'd1',
  name: 'primary',
  endpoint: 'https://s3.example.com',
  bucket: 'b',
  accessKey: 'AK',
  secretKey: 'SK',
  region: 'auto',
  prefix: 'p',
}

const baseInput = (overrides) => ({
  dest,
  artifactPath: '/tmp/x.tar',
  artifactName: 'x.tar',
  sidecarPath: '/tmp/x.tar.sha256',
  sidecarName: 'x.tar.sha256',
  fetchDestinations: async () => [dest],
  upload: async () => ({ key: 'p/x.tar', bytes: 3 }),
  scrub: (v) => v,
  jobId: 'job1',
  log: () => {},
  errorLog: () => {},
  ...overrides,
})

test('a destination disabled before the upload starts is skipped, not uploaded', async () => {
  let uploads = 0
  const errors = []
  const report = await uploadForDestination(
    baseInput({
      fetchDestinations: async () => [], // enabled-only endpoint: absence == disabled
      upload: async () => {
        uploads++
        return { key: 'k', bytes: 1 }
      },
      errorLog: (m) => errors.push(m),
    })
  )
  assert.equal(uploads, 0, 'no object may be written to a disabled destination')
  assert.equal(report.status, 'failed')
  assert.match(report.error, /disabled before upload/)
  assert.ok(errors.some((m) => m.includes('skipped')))
})

test('an enabled destination uploads artifact and sidecar as before', async () => {
  const written = []
  const report = await uploadForDestination(
    baseInput({
      upload: async (target, path, name) => {
        written.push(name)
        return { key: `p/${name}`, bytes: 1 }
      },
    })
  )
  assert.equal(report.status, 'done')
  assert.deepEqual(written, ['x.tar', 'x.tar.sha256'])
  assert.equal(report.key, 'p/x.tar')
})

test('a mid-upload licence withdrawal surfaces as an abort report', async () => {
  const report = await uploadForDestination(
    baseInput({
      recheckIntervalMs: 0,
      upload: async (target, path, name, opts) => {
        if (name.endsWith('.sha256')) return { key: 'p/x', bytes: 1 }
        // the multipart driver asks shouldContinue; the licence is gone
        const cont = await opts?.shouldContinue?.()
        assert.equal(cont, false)
        throw Object.assign(new Error('S3 multipart aborted: upload licence withdrawn'), {
          aborted: true,
        })
      },
      fetchDestinations: (() => {
        let calls = 0
        return async () => (++calls === 1 ? [dest] : [])
      })(),
    })
  )
  assert.equal(report.status, 'failed')
  assert.match(report.error, /disabled mid-upload/)
})

test('an undecidable recheck (plane error) fails open rather than killing the copy', async () => {
  let uploads = 0
  const report = await uploadForDestination(
    baseInput({
      fetchDestinations: async () => {
        throw new Error('plane unreachable')
      },
      upload: async () => {
        uploads++
        return { key: 'p/x.tar', bytes: 1 }
      },
    })
  )
  assert.equal(report.status, 'done')
  assert.equal(uploads, 2)
})

test('multipart uploads stop mid-stream and abort when the licence is withdrawn', async () => {
  // Real S3 mock: counts part PUTs, observes the abort DELETE, and must
  // never see the completion POST.
  const seen = { parts: 0, aborted: false, completed: false }
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (
      req.method === 'POST' &&
      url.searchParams.has('uploads') &&
      !url.searchParams.has('uploadId')
    ) {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end(
        '<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>'
      )
      return
    }
    if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
      seen.parts++
      res.writeHead(200, { etag: '"e"' })
      res.end()
      return
    }
    if (req.method === 'POST' && url.searchParams.has('uploadId')) {
      seen.completed = true
      res.writeHead(200)
      res.end('<CompleteMultipartUploadResult/>')
      return
    }
    if (req.method === 'DELETE' && url.searchParams.has('uploadId')) {
      seen.aborted = true
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(400)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = await mkdtemp(join(tmpdir(), 'ofs919-'))
  try {
    const file = join(dir, 'big.tar')
    await writeFile(file, Buffer.alloc(3 * 1024 * 1024, 7)) // 3 parts at 1 MiB
    let calls = 0
    await assert.rejects(
      uploadToS3(
        {
          endpoint: `http://127.0.0.1:${server.address().port}`,
          bucket: 'b',
          accessKey: 'AK',
          secretKey: 'SK',
          region: 'auto',
          prefix: 'p',
        },
        file,
        'big.tar',
        {
          partBytes: 1024 * 1024,
          multipartThresholdBytes: 1,
          shouldContinue: async () => ++calls === 1, // licence withdrawn after the first check
        }
      ),
      /aborted/
    )
    assert.ok(seen.parts < 3, `upload must stop early, parts sent: ${seen.parts}`)
    assert.equal(seen.completed, false, 'a withdrawn upload must never complete')
    assert.equal(seen.aborted, true, 'the partial multipart upload must be aborted')
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('destinationStillLicensed keys on presence in the enabled-only list', () => {
  assert.equal(destinationStillLicensed(dest, [dest]), true)
  assert.equal(destinationStillLicensed(dest, []), false)
  assert.equal(destinationStillLicensed(dest, [{ ...dest, id: 'other' }]), false)
})
