/**
 * @typedef {object} BoundedResponseLike
 * @property {{ get(name: string): string | null } | undefined} [headers]
 * @property {ReadableStream<Uint8Array> | null | undefined} [body]
 * @property {() => Promise<string>} [text]
 * @property {() => Promise<unknown>} [json]
 */

/** Bounded body consumption for outbound HTTP responses. Content-Length is
 * checked first, but chunked bodies are capped while streaming before the
 * runtime can buffer an unbounded response in memory. */
export class HttpResponseTooLargeError extends Error {
  /**
   * @param {string} what
   * @param {number} maxBytes
   */
  constructor(what, maxBytes) {
    super(`${what} exceeded the ${maxBytes} byte response limit`)
    this.name = 'HttpResponseTooLargeError'
    this.code = 'HTTP_RESPONSE_TOO_LARGE'
  }
}

/**
 * @param {BoundedResponseLike} response
 * @param {number} maxBytes
 * @param {string} [what]
 */
export async function readBoundedResponseBody(response, maxBytes, what = 'response') {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('invalid response byte cap')
  const declared = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpResponseTooLargeError(what, maxBytes)
  }
  if (!response.body) {
    // Test doubles sometimes expose only the high-level Body mixin. Real
    // undici Responses always carry a stream and take the bounded path above.
    if (typeof response.text === 'function') return Buffer.from(await response.text(), 'utf8')
    throw new Error(`${what} has no response body`)
  }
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

/**
 * @param {BoundedResponseLike} response
 * @param {number} maxBytes
 * @param {string} [what]
 */
export async function readBoundedResponseText(response, maxBytes, what = 'response') {
  return (await readBoundedResponseBody(response, maxBytes, what)).toString('utf8')
}

/**
 * @param {BoundedResponseLike} response
 * @param {number} maxBytes
 * @param {string} [what]
 */
export async function readBoundedResponseJson(response, maxBytes, what = 'response') {
  if (!response.body && typeof response.json === 'function') return response.json()
  const body = await readBoundedResponseBody(response, maxBytes, what)
  return JSON.parse(body.toString('utf8'))
}
