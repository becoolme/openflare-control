export class HttpResponseTooLargeError extends Error {
  constructor(what, maxBytes) {
    super(`${what} exceeded the ${maxBytes} byte response limit`)
    this.name = 'HttpResponseTooLargeError'
    this.code = 'HTTP_RESPONSE_TOO_LARGE'
  }
}

export async function readBoundedResponseBody(response, maxBytes, what = 'response') {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('invalid response byte cap')
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpResponseTooLargeError(what, maxBytes)
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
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
  if (tooLarge) throw new HttpResponseTooLargeError(what, maxBytes)
  return Buffer.concat(chunks)
}

export async function readBoundedResponseJson(response, maxBytes, what = 'response') {
  const body = await readBoundedResponseBody(response, maxBytes, what)
  return JSON.parse(body.toString('utf8'))
}
