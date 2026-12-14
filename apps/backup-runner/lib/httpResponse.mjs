import { clearResponseTimeout, responseTimeout } from './fetchWithTimeout.mjs'

async function readWithDeadline(read, timeout) {
  if (!timeout) return await read()
  return await Promise.race([read(), timeout.promise])
}

/**
 * Read at most maxBytes of a response body. When the response came from one
 * of this runner's bounded transports, the request's original absolute
 * deadline applies to these reads too — headers do not reset the clock. On
 * expiry the reader is cancelled so a dripping or endless body cannot pin a
 * job forever.
 */
export async function readResponseTextPrefix(response, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('response prefix byte cap must be a positive integer')
  }
  const timeout = responseTimeout(response)
  if (!response?.body) {
    try {
      if (typeof response?.text === 'function') {
        const text = await readWithDeadline(() => response.text(), timeout)
        return String(text).slice(0, maxBytes)
      }
      return ''
    } finally {
      clearResponseTimeout(response)
    }
  }

  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (total < maxBytes) {
      let read
      try {
        read = await readWithDeadline(() => reader.read(), timeout)
      } catch (error) {
        if (error?.code === 'HTTP_REQUEST_TIMEOUT') await reader.cancel().catch(() => undefined)
        throw error
      }
      const { done, value } = read
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      const taken = Math.min(value.byteLength, remaining)
      chunks.push(Buffer.from(value.subarray(0, taken)))
      total += taken
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
  } finally {
    reader.releaseLock()
    clearResponseTimeout(response)
  }
  return Buffer.concat(chunks).toString('utf8')
}
