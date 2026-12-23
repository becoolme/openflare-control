// Narrow plane API bridge for extension lifecycle operations. The updater is
// deliberately not on the plane's network and does not hold the master token:
// like `ofctl`, it runs a small fixed Node client inside the running plane
// container through the Docker socket the updater already owns, and that
// client reads the mounted admin token and talks to loopback HTTP. Arbitrary
// plane routes are never constructed from extension input beyond the
// validated id and credential id path segments.

import { sleep } from './timers.mjs'

const PLANE_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_REGISTRATION_TIMEOUT_MS = 60_000
const DEFAULT_REGISTRATION_POLL_MS = 1_000

const PLANE_REQUEST_SCRIPT = String.raw`
const { readFileSync } = require('node:fs')
async function main() {
  const [method, path, body] = process.argv.slice(1)
  const tokenFile = process.env.PLANE_ADMIN_TOKEN_FILE || '/run/secrets/plane_admin_token'
  const token = readFileSync(tokenFile, 'utf8').trim()
  if (!token) throw new Error('plane admin token secret is empty')
  const headers = { authorization: 'Bearer ' + token }
  const init = { method, headers, signal: AbortSignal.timeout(30000) }
  if (body) {
    headers['content-type'] = 'application/json'
    init.body = body
  }
  const response = await fetch('http://127.0.0.1:8787' + path, init)
  const text = await response.text()
  process.stdout.write(JSON.stringify({ status: response.status, text }))
}
main().catch((error) => {
  process.stdout.write(
    JSON.stringify({ status: 0, error: error instanceof Error ? error.message : String(error) })
  )
})
`

export class ExtensionPlaneError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message)
    this.name = 'ExtensionPlaneError'
    this.code = code
    this.status = status
  }
}

function parsePlaneResponse(out) {
  let envelope
  try {
    envelope = JSON.parse(out)
  } catch {
    throw new ExtensionPlaneError('plane request returned an unreadable response')
  }
  let body = null
  if (typeof envelope?.text === 'string' && envelope.text.length > 0) {
    try {
      body = JSON.parse(envelope.text)
    } catch {
      body = null
    }
  }
  if (envelope?.status === 0) {
    throw new ExtensionPlaneError(
      `plane request failed: ${typeof envelope.error === 'string' ? envelope.error : 'unknown error'}`
    )
  }
  if (typeof envelope?.status !== 'number' || envelope.status >= 400) {
    const code = typeof body?.error?.code === 'string' ? body.error.code : null
    const message =
      typeof body?.error?.message === 'string'
        ? body.error.message
        : `plane request returned HTTP ${envelope?.status ?? 'unknown'}`
    const error = new ExtensionPlaneError(message, { status: envelope?.status ?? null, code })
    error.planeBody = body
    throw error
  }
  return { status: envelope.status, body }
}

export function createPlaneRequest({
  compose,
  execTextImpl,
  timeoutMs = PLANE_REQUEST_TIMEOUT_MS,
}) {
  return async (method, path, body) => {
    if (!['GET', 'POST', 'DELETE'].includes(method)) {
      throw new ExtensionPlaneError(`unsupported plane method: ${method}`)
    }
    if (typeof path !== 'string' || !path.startsWith('/api/v1/system/extensions')) {
      throw new ExtensionPlaneError('plane bridge only serves the extension system API')
    }
    const ps = await compose(['ps', '-q', 'plane'], { timeoutMs })
    const container = String(ps.stdout ?? '')
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean)
    if (!container) {
      throw new ExtensionPlaneError('the plane container is not running')
    }
    if (!/^[0-9a-f]{12,64}$/.test(container)) {
      throw new ExtensionPlaneError('compose returned an invalid plane container id')
    }
    const serialized = body === undefined ? '' : JSON.stringify(body)
    const result = await execTextImpl(
      'docker',
      ['exec', container, 'node', '-e', PLANE_REQUEST_SCRIPT, method, path, serialized],
      { timeoutMs }
    )
    return parsePlaneResponse(String(result.stdout ?? '').trim())
  }
}

function extensionListFromBody(body) {
  const list = body?.data?.extensions ?? body?.extensions
  if (!Array.isArray(list)) {
    throw new ExtensionPlaneError('plane extension list response is malformed')
  }
  return list
}

/** Plane extension administration adapter. The route paths live in one place
 *  so the updater follows the plane's extension credential API contract. */
export function createPlaneExtensionAdmin({ request }) {
  return {
    async createCredential({ id, scopes }) {
      const { body } = await request('POST', '/api/v1/system/extensions/credentials', {
        extensionId: id,
        scopes,
      })
      const credential = body?.data?.credential ?? body?.data?.key ?? body?.data
      const token =
        credential?.token ?? credential?.credential ?? credential?.key ?? credential?.secret
      const credentialId = credential?.id ?? body?.data?.id ?? credential?.credentialId
      if (typeof token !== 'string' || token.length === 0) {
        throw new ExtensionPlaneError('plane returned no extension credential token')
      }
      if (typeof credentialId !== 'string' || credentialId.length === 0) {
        throw new ExtensionPlaneError('plane returned no extension credential id')
      }
      return { token, credentialId }
    },

    async revokeCredential({ credentialId, id }) {
      try {
        await request(
          'DELETE',
          `/api/v1/system/extensions/credentials/${encodeURIComponent(credentialId)}`,
          { extensionId: id, credentialId }
        )
      } catch (error) {
        if (error instanceof ExtensionPlaneError && error.status === 404) return false
        throw error
      }
      return true
    },

    async listExtensions() {
      const { body } = await request('GET', '/api/v1/system/extensions')
      return extensionListFromBody(body)
    },
  }
}

function registrationFresh(entry, since) {
  if (!since) return true
  const timestamps = [
    entry?.registeredAt ?? entry?.registered_at,
    entry?.lastSeenAt ?? entry?.last_seen_at,
  ]
    .filter((value) => value !== null && value !== undefined && value !== '')
    .map((value) => Date.parse(String(value)))
    .filter((value) => Number.isFinite(value))
  if (timestamps.length === 0) return true
  const floor = Date.parse(since)
  if (!Number.isFinite(floor)) return true
  return timestamps.some((value) => value >= floor)
}

/** Wait for the extension to show up healthy. For an upgrade, pass `since`
 *  (the timestamp taken immediately before recreating the service) so an old
 *  healthy registration for the same id cannot satisfy the wait before the
 *  replacement container has registered. */
export async function waitForExtensionRegistration({
  planeAdmin,
  id,
  since = null,
  timeoutMs = DEFAULT_REGISTRATION_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_REGISTRATION_POLL_MS,
  sleepImpl = sleep,
  now = () => Date.now(),
}) {
  const deadline = now() + timeoutMs
  let last
  for (;;) {
    let extensions
    try {
      extensions = await planeAdmin.listExtensions()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (now() >= deadline) {
        throw new ExtensionPlaneError(
          `extension ${id} did not register within ${timeoutMs}ms: plane was unreachable (${reason})`
        )
      }
      await sleepImpl(pollIntervalMs)
      continue
    }
    const entry = extensions.find((candidate) => {
      const candidateId = candidate?.id ?? candidate?.extensionId
      return candidateId === id
    })
    if (entry) {
      const status = String(entry.status ?? '').toLowerCase()
      if (status === 'healthy' && registrationFresh(entry, since)) return entry
      last = {
        status: status || 'unknown',
        reason: entry.statusReason ?? entry.status_reason ?? null,
      }
    } else {
      last = null
    }
    if (now() >= deadline) {
      const detail = last
        ? `last status ${last.status}${last.reason ? ` (${last.reason})` : ''}`
        : 'the extension is not registered'
      throw new ExtensionPlaneError(
        `extension ${id} did not register healthy within ${timeoutMs}ms: ${detail}`
      )
    }
    await sleepImpl(pollIntervalMs)
  }
}
