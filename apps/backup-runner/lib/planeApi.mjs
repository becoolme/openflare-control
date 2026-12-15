import { fetchWithTimeout } from './fetchWithTimeout.mjs'
import { readBoundedResponseText } from './httpResponse.mjs'

export const PLANE_API_TIMEOUT_MS = 15_000
// Internal backup responses are small JSON documents (the largest is the
// bounded destination list or a row's bounded upload report). The cap exists
// for a hostile or broken peer that streams forever after timely headers.
export const PLANE_API_RESPONSE_MAX_BYTES = 4 * 1024 * 1024

export function createPlaneApi({
  planeUrl,
  backupToken,
  timeoutMs = PLANE_API_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  return async function api(method, path, body) {
    const timeoutError = (cause) => {
      const error = new Error(`plane ${method} ${path}: timeout after ${timeoutMs} ms`)
      error.code = cause.code
      error.cause = cause
      return error
    }
    let res
    try {
      res = await fetchWithTimeout(
        fetchImpl,
        `${planeUrl}${path}`,
        {
          method,
          headers: {
            authorization: `Bearer ${backupToken}`,
            'content-type': 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        timeoutMs
      )
    } catch (error) {
      if (error?.code === 'HTTP_REQUEST_TIMEOUT') throw timeoutError(error)
      throw error
    }

    let text
    try {
      text = await readBoundedResponseText(res, PLANE_API_RESPONSE_MAX_BYTES, 'plane response')
    } catch (error) {
      if (error?.code === 'HTTP_REQUEST_TIMEOUT') throw timeoutError(error)
      if (error?.code === 'HTTP_RESPONSE_TOO_LARGE') {
        const wrapped = new Error(
          `plane ${method} ${path}: response exceeded the ${PLANE_API_RESPONSE_MAX_BYTES} byte response limit`
        )
        wrapped.code = error.code
        wrapped.status = res.status
        wrapped.cause = error
        throw wrapped
      }
      throw error
    }
    if (!res.ok) {
      let json = null
      if (text) {
        try {
          json = JSON.parse(text)
        } catch {
          json = null
        }
      }
      const error = new Error(`plane ${method} ${path}: HTTP ${res.status}`)
      error.status = res.status
      error.body = json
      throw error
    }
    if (!text) throw new Error(`plane ${method} ${path}: empty JSON response`)
    let json
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error(`plane ${method} ${path}: invalid or oversized JSON response`)
    }
    return json?.data
  }
}
