import { clearResponseTimeout, responseTimeout } from './fetchWithTimeout.mjs'

async function readWithDeadline(read, timeout) {
  if (!timeout) return await read()
  return await Promise.race([read(), timeout.promise])
}

function validateByteCap(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('response byte cap must be a positive integer')
  }
}

export class HttpResponseTooLargeError extends Error {
  constructor(what, maxBytes) {
    super(`${what} exceeded the ${maxBytes} byte response limit`)
    this.name = 'HttpResponseTooLargeError'
    this.code = 'HTTP_RESPONSE_TOO_LARGE'
  }
}

async function cancelWithDeadline(cancel, timeout) {
  await readWithDeadline(cancel, timeout).catch(() => undefined)
}

async function readChunk(reader, timeout) {
  try {
    return await readWithDeadline(() => reader.read(), timeout)
  } catch (error) {
    if (error?.code === 'HTTP_REQUEST_TIMEOUT') {
      await cancelWithDeadline(() => reader.cancel(), timeout)
    }
    throw error
  }
}

async function readFallbackText(response, maxBytes, timeout, { strict, what }) {
  try {
    if (typeof response?.text !== 'function') return ''
    // Test doubles sometimes expose only the high-level Body mixin. Real
    // undici Responses carry a stream and take the bounded path below.
    const text = String(await readWithDeadline(() => response.text(), timeout))
    if (strict && Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new HttpResponseTooLargeError(what, maxBytes)
    }
    return strict ? text : text.slice(0, maxBytes)
  } finally {
    clearResponseTimeout(response)
  }
}

async function readResponseText(response, maxBytes, { strict, what }) {
  validateByteCap(maxBytes)
  const timeout = responseTimeout(response)
  const declaredHeader = response?.headers?.get?.('content-length')
  const declared = declaredHeader == null ? Number.NaN : Number(declaredHeader)
  if (strict && Number.isFinite(declared) && declared > maxBytes) {
    try {
      timeout?.controller.abort()
      if (response?.body && typeof response.body.cancel === 'function') {
        await cancelWithDeadline(() => response.body.cancel(), timeout)
      }
    } finally {
      clearResponseTimeout(response)
    }
    throw new HttpResponseTooLargeError(what, maxBytes)
  }
  if (!response?.body) {
    if (strict) {
      // A standards-compliant response with a null body has no bytes. Do not
      // fall back to response.text() here: a nonstandard transport object
      // without a stream cannot be capped before it has already buffered the
      // whole body, so the strict reader fails closed instead.
      try {
        return ''
      } finally {
        clearResponseTimeout(response)
      }
    }
    return await readFallbackText(response, maxBytes, timeout, { strict, what })
  }

  let reader
  const chunks = []
  let total = 0
  let tooLarge = false
  try {
    reader = response.body.getReader()
    if (strict) {
      for (;;) {
        const { done, value } = await readChunk(reader, timeout)
        if (done) break
        if (!value || value.byteLength === 0) continue
        total += value.byteLength
        if (total > maxBytes) {
          tooLarge = true
          timeout?.controller.abort()
          await cancelWithDeadline(() => reader.cancel(), timeout)
          break
        }
        chunks.push(Buffer.from(value))
      }
    } else {
      while (total < maxBytes) {
        const { done, value } = await readChunk(reader, timeout)
        if (done) break
        if (!value || value.byteLength === 0) continue
        const remaining = maxBytes - total
        const taken = Math.min(value.byteLength, remaining)
        chunks.push(Buffer.from(value.subarray(0, taken)))
        total += taken
        if (total >= maxBytes) {
          await cancelWithDeadline(() => reader.cancel(), timeout)
          break
        }
      }
    }
  } finally {
    reader?.releaseLock()
    clearResponseTimeout(response)
  }
  if (tooLarge) throw new HttpResponseTooLargeError(what, maxBytes)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Read a response body only up to maxBytes, then cancel the remainder. This is
 * for diagnostic or error text where a prefix is useful and exact end-of-body
 * validation is not.
 */
export async function readResponseTextPrefix(response, maxBytes) {
  return await readResponseText(response, maxBytes, { strict: false, what: 'response' })
}

/**
 * Read a complete response body with a strict byte cap. Unlike a prefix read,
 * exactly maxBytes is not enough: end-of-body must be observed so a padded or
 * endless response cannot be accepted as valid merely because its first bytes
 * happened to parse. When the response came from one of this runner's bounded
 * transports, the request's original absolute deadline applies to these reads
 * too — headers do not reset the clock.
 */
export async function readBoundedResponseText(response, maxBytes, what = 'response') {
  return await readResponseText(response, maxBytes, { strict: true, what })
}
