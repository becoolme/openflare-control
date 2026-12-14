import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPlaneApi } from '../lib/planeApi.mjs'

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
    /invalid or oversized JSON response/
  )
  assert.equal(canceled, true)
  assert.ok(pulls <= 3, `expected bounded reads, got ${pulls}`)
})
