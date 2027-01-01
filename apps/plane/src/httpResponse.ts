/** Bounded JSON/text consumption for outbound HTTP responses. Headers alone
 * are not enough: chunked or prematurely terminated responses must be capped
 * while streaming, before undici can buffer an unbounded body in memory. */

export class ResponseTooLargeError extends Error {
  constructor(what: string, maxBytes: number) {
    super(`${what} exceeded the ${maxBytes} byte response limit`)
    this.name = 'ResponseTooLargeError'
  }
}

export async function readBoundedResponseBody(
  response: Pick<Response, 'headers' | 'body'>,
  maxBytes: number,
  what = 'response'
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('invalid response byte cap')
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ResponseTooLargeError(what, maxBytes)
  }
  if (!response.body) throw new Error(`${what} has no response body`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let tooLarge = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        tooLarge = true
        await reader.cancel().catch(() => undefined)
        break
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (tooLarge) throw new ResponseTooLargeError(what, maxBytes)
  return Buffer.concat(chunks)
}

export async function readBoundedResponseJson(
  response: Pick<Response, 'headers' | 'body'>,
  maxBytes: number,
  what = 'response'
): Promise<unknown> {
  const body = await readBoundedResponseBody(response, maxBytes, what)
  return JSON.parse(body.toString('utf8'))
}
