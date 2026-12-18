import { createServer } from 'node:http'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPlaneApi, PLANE_API_RESPONSE_MAX_BYTES } from '../lib/planeApi.mjs'

test('plane api rejects a never-resolving fetch after the configured timeout', async () => {
  let seen
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 20,
    fetchImpl: (url, init) => {
      seen = { url, init }
      return new Promise(() => {})
    },
  })

  await assert.rejects(
    api('POST', '/api/internal/backup/jobs/claim', { heartbeat: true }),
    /plane POST \/api\/internal\/backup\/jobs\/claim: timeout after 20 ms/
  )
  assert.equal(seen.url, 'http://plane.example/api/internal/backup/jobs/claim')
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.signal.aborted, true)
})

test('plane api unwraps data and preserves http error status and body', async () => {
  let calls = 0
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 100,
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) {
        return new Response(JSON.stringify({ data: { settings: { retentionCount: 7 } } }))
      }
      return new Response(JSON.stringify({ error: { code: 'OF_BACKUP_BUSY' } }), { status: 409 })
    },
  })

  assert.deepEqual(await api('GET', '/api/internal/backup/settings'), {
    settings: { retentionCount: 7 },
  })
  const error = await api('POST', '/api/internal/backup/jobs').then(
    () => assert.fail('request must fail'),
    (caught) => caught
  )
  assert.equal(error.status, 409)
  assert.deepEqual(error.body, { error: { code: 'OF_BACKUP_BUSY' } })
})

test('plane api keeps the deadline active while the response body stalls', async () => {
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
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 20,
    fetchImpl: async () => new Response(stream, { status: 200 }),
  })

  await assert.rejects(
    api('GET', '/api/internal/backup/settings'),
    /plane GET \/api\/internal\/backup\/settings: timeout after 20 ms/
  )
  assert.equal(canceled, true)
})

test('plane api caps response bodies instead of buffering them unbounded', async () => {
  let pulls = 0
  let canceled = false
  const stream = new ReadableStream(
    {
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(600 * 1024).fill(120))
      },
      cancel() {
        canceled = true
      },
    },
    { highWaterMark: 0 }
  )
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 1000,
    fetchImpl: async () => new Response(stream, { status: 200 }),
  })

  await assert.rejects(
    api('GET', '/api/internal/backup/settings'),
    /exceeded the 4194304 byte response limit/
  )
  assert.equal(canceled, true)
  assert.ok(pulls <= 8, `expected bounded reads, got ${pulls}`)
})

test('plane api rejects a declared oversized body before reading it', async () => {
  let pulls = 0
  let canceled = false
  const stream = new ReadableStream(
    {
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(1).fill(120))
      },
      cancel() {
        canceled = true
      },
    },
    { highWaterMark: 0 }
  )
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 1000,
    fetchImpl: async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-length': String(PLANE_API_RESPONSE_MAX_BYTES + 1) },
      }),
  })

  await assert.rejects(
    api('GET', '/api/internal/backup/settings'),
    /exceeded the 4194304 byte response limit/
  )
  assert.equal(pulls, 0)
  assert.equal(canceled, true)
})

test('plane api rejects otherwise valid JSON when padding crosses the response cap', async () => {
  const json = JSON.stringify({ data: { ok: true } })
  const padding = PLANE_API_RESPONSE_MAX_BYTES - Buffer.byteLength(json) + 1
  let canceled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(json))
      controller.enqueue(new Uint8Array(padding).fill(0x20))
    },
    cancel() {
      canceled = true
    },
  })
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 1000,
    fetchImpl: async () => new Response(stream, { status: 200 }),
  })

  await assert.rejects(
    api('GET', '/api/internal/backup/settings'),
    /exceeded the 4194304 byte response limit/
  )
  assert.equal(canceled, true)
})

test('plane api preserves the status when an error response is oversized', async () => {
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 1000,
    fetchImpl: async () =>
      new Response('x', {
        status: 404,
        headers: { 'content-length': String(PLANE_API_RESPONSE_MAX_BYTES + 1) },
      }),
  })

  const error = await api('POST', '/api/internal/backup/jobs/job/heartbeat').then(
    () => assert.fail('request must fail'),
    (caught) => caught
  )
  assert.equal(error.status, 404)
  assert.equal(error.code, 'HTTP_RESPONSE_TOO_LARGE')
})

test('plane api does not buffer a streamless response before enforcing the cap', async () => {
  let textReads = 0
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 1000,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: null,
      headers: { get: () => null },
      text: async () => {
        textReads += 1
        return 'x'.repeat(PLANE_API_RESPONSE_MAX_BYTES + 1)
      },
    }),
  })

  await assert.rejects(api('GET', '/api/internal/backup/settings'), /empty JSON response/)
  assert.equal(textReads, 0)
})

test('plane api accepts a response exactly at the cap only after the body ends', async () => {
  const json = JSON.stringify({ data: { ok: true } })
  const padding = PLANE_API_RESPONSE_MAX_BYTES - Buffer.byteLength(json)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(json))
      controller.enqueue(new Uint8Array(padding).fill(0x20))
      controller.close()
    },
  })
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 1000,
    fetchImpl: async () => new Response(stream, { status: 200 }),
  })

  assert.deepEqual(await api('GET', '/api/internal/backup/settings'), { ok: true })
})

test('plane api reports the typed deadline for a real fetch body stream', async () => {
  const json = JSON.stringify({ data: { ok: true } })
  const padding = PLANE_API_RESPONSE_MAX_BYTES - Buffer.byteLength(json)
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write(json + ' '.repeat(padding))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const api = createPlaneApi({
      planeUrl: `http://127.0.0.1:${server.address().port}`,
      backupToken: 'x'.repeat(32),
      timeoutMs: 80,
    })

    await assert.rejects(
      api('GET', '/api/internal/backup/settings'),
      /plane GET \/api\/internal\/backup\/settings: timeout after 80 ms/
    )
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('plane api does not finish early when a body exactly at the cap never ends', async () => {
  const json = JSON.stringify({ data: { ok: true } })
  const padding = PLANE_API_RESPONSE_MAX_BYTES - Buffer.byteLength(json)
  let canceled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(json))
      controller.enqueue(new Uint8Array(padding).fill(0x20))
    },
    cancel() {
      canceled = true
    },
  })
  const api = createPlaneApi({
    planeUrl: 'http://plane.example',
    backupToken: 'x'.repeat(32),
    timeoutMs: 50,
    fetchImpl: async () => new Response(stream, { status: 200 }),
  })

  await assert.rejects(
    api('GET', '/api/internal/backup/settings'),
    /plane GET \/api\/internal\/backup\/settings: timeout after 50 ms/
  )
  assert.equal(canceled, true)
})
