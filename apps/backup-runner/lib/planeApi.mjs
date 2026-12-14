import { fetchWithTimeout } from './fetchWithTimeout.mjs'

export const PLANE_API_TIMEOUT_MS = 15_000

export function createPlaneApi({
  planeUrl,
  backupToken,
  timeoutMs = PLANE_API_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  return async function api(method, path, body) {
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
      if (error?.code === 'HTTP_REQUEST_TIMEOUT') {
        const timeoutError = new Error(`plane ${method} ${path}: timeout after ${timeoutMs} ms`)
        timeoutError.code = error.code
        timeoutError.cause = error
        throw timeoutError
      }
      throw error
    }
    const json = await res.json().catch(() => null)
    if (!res.ok) {
      const error = new Error(`plane ${method} ${path}: HTTP ${res.status}`)
      error.status = res.status
      error.body = json
      throw error
    }
    return json?.data
  }
}
