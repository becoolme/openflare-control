import assert from 'node:assert/strict'
import test from 'node:test'
import { HttpResponseTooLargeError, readBoundedResponseJson } from '../lib/httpResponse.mjs'

function streamOf(...sizes) {
  return new ReadableStream({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size).fill(120))
      controller.close()
    },
  })
}

test('readBoundedResponseJson parses within the cap', async () => {
  assert.deepEqual(await readBoundedResponseJson(new Response('{"ok":true}'), 32), { ok: true })
})

test('readBoundedResponseJson rejects a chunked body crossing the cap', async () => {
  await assert.rejects(
    readBoundedResponseJson(new Response(streamOf(8, 8, 8)), 16),
    HttpResponseTooLargeError
  )
})
