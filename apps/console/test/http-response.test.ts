import { describe, expect, it } from 'vitest'
// @ts-expect-error runtime server helper is plain JavaScript
import { HttpResponseTooLargeError, readBoundedResponseJson } from '../server/httpResponse.mjs'

function streamOf(...sizes: number[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size).fill(120))
      controller.close()
    },
  })
}

describe('console bounded response reader', () => {
  it('accepts JSON within the cap', async () => {
    await expect(readBoundedResponseJson(new Response('{"ok":true}'), 32)).resolves.toEqual({
      ok: true,
    })
  })

  it('rejects a chunked response crossing the cap', async () => {
    await expect(
      readBoundedResponseJson(new Response(streamOf(8, 8, 8)), 16)
    ).rejects.toBeInstanceOf(HttpResponseTooLargeError)
  })
})
