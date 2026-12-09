export async function readResponseTextPrefix(response, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('response prefix byte cap must be a positive integer')
  }
  if (!response?.body) {
    if (typeof response?.text === 'function') {
      return (await response.text()).slice(0, maxBytes)
    }
    return ''
  }

  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read()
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
  }
  return Buffer.concat(chunks).toString('utf8')
}
