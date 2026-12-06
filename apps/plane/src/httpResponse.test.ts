import { describe, expect, it } from 'vitest'
import { readBoundedResponseJson, ResponseTooLargeError } from './httpResponse.js'

function streamOf(...sizes: number[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const size of sizes) controller.enqueue(new Uint8Array(size).fill(120))
      controller.close()
    },
  })
}

describe('readBoundedResponseJson', () => {
  it('parses a response within the byte cap', async () => {
    await expect(readBoundedResponseJson(new Response('{"ok":true}'), 32)).resolves.toEqual({
      ok: true,
    })
  })

  it('rejects a declared oversize before reading', async () => {
    await expect(
      readBoundedResponseJson(
        new Response('{}', { headers: { 'content-length': '9999' } }),
        32,
        'test response'
      )
    ).rejects.toBeInstanceOf(ResponseTooLargeError)
  })

  it('aborts a chunked response that crosses the cap mid-read', async () => {
    await expect(
      readBoundedResponseJson(new Response(streamOf(8, 8, 8)), 16)
    ).rejects.toBeInstanceOf(ResponseTooLargeError)
  })
})
