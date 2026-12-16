import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HttpResponseTooLargeError,
  readBoundedResponseJson,
  readBoundedResponseText,
} from '../lib/httpResponse.mjs'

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

test('readBoundedResponseText decodes within the cap', async () => {
  assert.equal(await readBoundedResponseText(new Response('héllo'), 16), 'héllo')
})

test('readBoundedResponseText rejects a chunked body crossing the cap', async () => {
  await assert.rejects(
    readBoundedResponseText(new Response(streamOf(8, 8, 8)), 16),
    HttpResponseTooLargeError
  )
})

test('readBoundedResponseText rejects a declared oversized body before reading', async () => {
  let textReads = 0
  const response = {
    headers: { get: (name) => (name === 'content-length' ? '4096' : null) },
    body: new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(4096))
      },
    }),
    text: async () => {
      textReads += 1
      return 'x'.repeat(4096)
    },
  }
  await assert.rejects(readBoundedResponseText(response, 1024), HttpResponseTooLargeError)
  assert.equal(textReads, 0)
})
