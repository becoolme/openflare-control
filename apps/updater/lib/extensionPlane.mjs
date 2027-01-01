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

/** Label the updater gives every credential it mints, so a failed install can
 *  find and revoke a credential whose create response it never received. */
export function updaterCredentialLabel(id) {
  return `updater:ext-${id}`
}

function planeErrorCode(error) {
  return error instanceof ExtensionPlaneError ? (error.code ?? null) : null
}

/** Plane extension administration adapter. The route paths live in one place
 *  so the updater follows the plane's extension API contract
 *  (apps/plane/src/admin/extensions.ts). */
export function createPlaneExtensionAdmin({ request }) {
  const base = (id) => `/api/v1/system/extensions/${encodeURIComponent(id)}`
  const admin = {
    async createCredential({ id, scopes }) {
      const { body } = await request('POST', `${base(id)}/credentials`, {
        label: updaterCredentialLabel(id),
        scopes,
      })
      const credential = body?.data?.credential
      const token = credential?.token
      const credentialId = credential?.id
      if (typeof token !== 'string' || token.length === 0) {
        throw new ExtensionPlaneError('plane returned no extension credential token')
      }
      if (typeof credentialId !== 'string' || credentialId.length === 0) {
        throw new ExtensionPlaneError('plane returned no extension credential id')
      }
      return { token, credentialId }
    },

    /** Revoke one credential. Only the plane's own "not found or already
     *  revoked" answer is idempotent: any other 404 (a route that moved, a
     *  proxy) is an error, so a live key is never reported as revoked. */
    async revokeCredential({ credentialId, id }) {
      try {
        await request('DELETE', `${base(id)}/credentials/${encodeURIComponent(credentialId)}`)
      } catch (error) {
        if (planeErrorCode(error) === 'OF_EXTENSION_CREDENTIAL_NOT_FOUND') return false
        throw error
      }
      return true
    },

    async listCredentials({ id }) {
      const { body } = await request('GET', `${base(id)}/credentials`)
      const list = body?.data?.credentials
      if (!Array.isArray(list)) {
        throw new ExtensionPlaneError('plane extension credential list response is malformed')
      }
      return list
    },

    /** Revoke every live credential this updater minted for `id`. Used when a
     *  create call may have committed without the updater seeing its answer. */
    async revokeUpdaterCredentials({ id }) {
      const label = updaterCredentialLabel(id)
      let revoked = 0
      for (const credential of await admin.listCredentials({ id })) {
        if (credential?.label !== label || credential?.revoked === true) continue
        if (typeof credential.id !== 'string') continue
        if (await admin.revokeCredential({ credentialId: credential.id, id })) revoked++
      }
      return revoked
    },

    /** Deregister the extension and revoke all of its credentials in one plane
     *  transaction. Stored config values are kept. */
    async deregister({ id }) {
      try {
        const { body } = await request('DELETE', base(id))
        return body?.data ?? { deregistered: true }
      } catch (error) {
        if (planeErrorCode(error) === 'OF_EXTENSION_NOT_FOUND') {
          return { deregistered: false, credentialsRevoked: 0 }
        }
        throw error
      }
    },

    async listExtensions() {
      const all = []
      let cursor = null
      for (let page = 0; page < 100; page++) {
        const query = `?limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
        const { body } = await request('GET', `/api/v1/system/extensions${query}`)
        all.push(...extensionListFromBody(body))
        cursor = body?.data?.hasMore ? body?.data?.nextCursor : null
        if (typeof cursor !== 'string' || cursor.length === 0) break
      }
      return all
    },

    async getExtension({ id }) {
      return (await admin.listExtensions()).find((entry) => entry?.id === id) ?? null
    },
  }
  return admin
}

/** A healthy report is fresh when the plane recorded a heartbeat after
 *  `since`, the plane's own `lastSeenAt` read once the previous container had
 *  stopped. Registration also refreshes `lastSeenAt` while preserving the
 *  previous status, so only `lastHeartbeatAt` proves the replacement itself
 *  reported health. All timestamps come from the plane's clock;
 *  `registeredAt` and `version` are not used because the plane keeps both
 *  across re-registrations. */
function healthyReportFresh(entry, since) {
  if (!since) return true
  const floor = Date.parse(since)
  if (!Number.isFinite(floor)) return true
  // A plane older than this updater (for example after a rolled-back release,
  // which keeps the newer updater sidecar) does not report `lastHeartbeatAt`
  // at all; fall back to its `lastSeenAt` rather than failing every upgrade.
  // An explicit null still means "no heartbeat yet" and is never fresh.
  const field =
    entry && Object.hasOwn(entry, 'lastHeartbeatAt') ? entry.lastHeartbeatAt : entry?.lastSeenAt
  const reported = Date.parse(String(field ?? ''))
  return Number.isFinite(reported) && reported > floor
}

/** The plane's `lastSeenAt` for `id`, or null when it has never registered. */
export async function planeLastSeen(planeAdmin, id) {
  const entry = await planeAdmin.getExtension({ id })
  const value = entry?.lastSeenAt
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Wait for the extension to report healthy. Pass `since`, the plane's
 *  `lastSeenAt` for this id read after the previous container stopped (see
 *  planeLastSeen), so an old registration or a re-registration with no fresh
 *  health report cannot satisfy the wait before the new container has
 *  heartbeated to the plane. */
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
    const entry = extensions.find((candidate) => candidate?.id === id)
    if (entry) {
      const status = String(entry.status ?? '').toLowerCase()
      const fresh = healthyReportFresh(entry, since)
      if (status === 'healthy' && fresh) return entry
      last = {
        status: status || 'unknown',
        reason: entry.statusReason ?? null,
        staleHealthy: status === 'healthy' && !fresh,
      }
    } else {
      last = null
    }
    if (now() >= deadline) {
      const detail = last
        ? `last status ${last.status}${last.reason ? ` (${last.reason})` : ''}${
            last.staleHealthy ? ' without a fresh healthy heartbeat' : ''
          }`
        : 'the extension is not registered'
      throw new ExtensionPlaneError(
        `extension ${id} did not register healthy within ${timeoutMs}ms: ${detail}`
      )
    }
    await sleepImpl(pollIntervalMs)
  }
}
