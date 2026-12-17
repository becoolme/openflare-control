import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireCosignBinary,
  fetchReleaseSignatureBundle,
  ReleaseSignatureError,
} from '../lib/releaseSignatureVerification.mjs'
import { HttpResponseTooLargeError } from '../lib/httpResponse.mjs'
import { redirectThenSuccessFetch } from './redirectFetchHelpers.mjs'

const bundleTemplate = 'https://example.invalid/{tag}/image-digests.txt'
const cosignUrl = 'https://example.invalid/cosign'

/** A reusable chunk keeps the oversized-body cases cheap to construct while
 *  still streaming far more bytes than the cap. */
function countedStream({ chunkBytes, chunks }) {
  const chunk = new Uint8Array(chunkBytes).fill(120)
  let pulls = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1
      if (pulls > chunks) {
        controller.close()
        return
      }
      controller.enqueue(chunk)
    },
  })
  return { response: new Response(stream), pulls: () => pulls }
}

async function withWorkDir(run) {
  const workDir = await mkdtemp(join(tmpdir(), 'openflare-cosign-'))
  try {
    return await run(workDir)
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

test('fetchReleaseSignatureBundle reads a normal-size streamed bundle', async () => {
  const text = JSON.stringify({
    mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
    messageSignature: {},
  })
  const bundle = await fetchReleaseSignatureBundle('v1.2.3', {
    fetchImpl: async () => new Response(text),
    template: bundleTemplate,
  })
  assert.equal(bundle.text, text)
  assert.match(bundle.url, /^https:\/\/example\.invalid\/v1\.2\.3\//)
})

test('fetchReleaseSignatureBundle rejects an oversized streamed bundle without buffering it', async () => {
  const body = countedStream({ chunkBytes: 64 * 1024, chunks: 1000 })
  await assert.rejects(
    fetchReleaseSignatureBundle('v1.2.3', {
      fetchImpl: async () => body.response,
      template: bundleTemplate,
    }),
    (error) => {
      assert.ok(error instanceof ReleaseSignatureError)
      assert.equal(error.code, 'SIGNATURE_BUNDLE_MALFORMED')
      assert.ok(error.cause instanceof HttpResponseTooLargeError)
      return true
    }
  )
  // 256 KiB cap / 64 KiB chunks; the stream may pre-pull one chunk but the
  // remaining chunks are never read.
  assert.ok(body.pulls() <= 7, `pulled ${body.pulls()} chunks`)
})

test('acquireCosignBinary downloads a normal-size verifier and verifies its pin', async () => {
  const binary = Buffer.from('#!/bin/sh\n# fixture cosign\n')
  const sha256 = createHash('sha256').update(binary).digest('hex')
  await withWorkDir(async (workDir) => {
    const result = await acquireCosignBinary({
      workDir,
      fetchImpl: async () => new Response(binary),
      url: cosignUrl,
      sha256,
    })
    assert.equal(result.sha256, sha256)
    assert.equal(result.path, join(workDir, 'cosign'))
  })
})

test('acquireCosignBinary rejects an oversized streamed download without writing the verifier', async () => {
  const body = countedStream({ chunkBytes: 64 * 1024, chunks: 20_000 })
  await withWorkDir(async (workDir) => {
    await assert.rejects(
      acquireCosignBinary({
        workDir,
        fetchImpl: async () => body.response,
        url: cosignUrl,
      }),
      (error) => {
        assert.ok(error instanceof ReleaseSignatureError)
        assert.equal(error.code, 'COSIGN_UNAVAILABLE')
        assert.ok(error.cause instanceof HttpResponseTooLargeError)
        return true
      }
    )
    // 512 MiB cap / 64 KiB chunks; the stream may pre-pull one chunk but the
    // remaining chunks are never read.
    assert.ok(body.pulls() <= 8196, `pulled ${body.pulls()} chunks`)
    await assert.rejects(access(join(workDir, 'cosign')))
  })
})

test('fetchReleaseSignatureBundle refuses an http redirect before requesting its target', async () => {
  const text = JSON.stringify({
    mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
    messageSignature: {},
  })
  const redirect = redirectThenSuccessFetch({
    location: 'http://169.254.169.254/latest/meta-data',
    finalBody: text,
  })

  await assert.rejects(
    fetchReleaseSignatureBundle('v1.2.3', {
      fetchImpl: redirect.fetchImpl,
      template: bundleTemplate,
    }),
    /non-https/
  )

  assert.deepEqual(redirect.calls, [
    {
      url: 'https://example.invalid/v1.2.3/image-digests.txt.sigstore.json',
      redirect: 'manual',
    },
  ])
})

test('fetchReleaseSignatureBundle bounds redirect chains before the sixth target', async () => {
  const text = JSON.stringify({
    mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
    messageSignature: {},
  })
  const redirect = redirectThenSuccessFetch({
    location: '/redirect-next',
    finalBody: text,
    hops: 7,
  })

  await assert.rejects(
    fetchReleaseSignatureBundle('v1.2.3', {
      fetchImpl: redirect.fetchImpl,
      template: bundleTemplate,
    }),
    /redirect limit/
  )

  assert.equal(redirect.calls.length, 6)
  assert.ok(redirect.calls.every((call) => call.redirect === 'manual'))
})

test('acquireCosignBinary refuses an http redirect before requesting its target', async () => {
  const binary = Buffer.from('#!/bin/sh\n# fixture cosign\n')
  const sha256 = createHash('sha256').update(binary).digest('hex')
  const redirect = redirectThenSuccessFetch({
    location: 'http://169.254.169.254/latest/meta-data',
    finalBody: binary,
  })

  await withWorkDir(async (workDir) => {
    await assert.rejects(
      acquireCosignBinary({
        workDir,
        fetchImpl: redirect.fetchImpl,
        url: cosignUrl,
        sha256,
      }),
      /non-https/
    )
  })

  assert.deepEqual(redirect.calls, [{ url: cosignUrl, redirect: 'manual' }])
})

test('acquireCosignBinary bounds redirect chains before the sixth target', async () => {
  const binary = Buffer.from('#!/bin/sh\n# fixture cosign\n')
  const sha256 = createHash('sha256').update(binary).digest('hex')
  const redirect = redirectThenSuccessFetch({
    location: '/redirect-next',
    finalBody: binary,
    hops: 7,
  })

  await withWorkDir(async (workDir) => {
    await assert.rejects(
      acquireCosignBinary({
        workDir,
        fetchImpl: redirect.fetchImpl,
        url: cosignUrl,
        sha256,
      }),
      /redirect limit/
    )
  })

  assert.equal(redirect.calls.length, 6)
  assert.ok(redirect.calls.every((call) => call.redirect === 'manual'))
})
