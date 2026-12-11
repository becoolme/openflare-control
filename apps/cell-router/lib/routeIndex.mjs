/**
 * Route-index poller. The index is the edge-global mapping the plane serves
 * at /api/internal/edge/route-index: worker hostname -> cell -> upstream
 * endpoints. Polling is deliberately simple: an unchanged content version
 * skips the swap, a failed poll keeps the last good table (the same
 * serve-what-you-have philosophy as the cell snapshot channel), and readers
 * always see one consistent table because replacement is a single reference
 * assignment.
 */
export class RouteIndexPoller {
  /**
   * @param {{ planeUrl: string, token: string, intervalMs?: number, fetchTimeoutMs?: number, logger?: typeof console }} opts
   */
  constructor({ planeUrl, token, intervalMs = 2000, fetchTimeoutMs = 5000, logger = console }) {
    this.planeUrl = planeUrl
    this.token = token
    this.intervalMs = intervalMs
    this.fetchTimeoutMs = fetchTimeoutMs
    this.logger = logger
    this.table = emptyTable()
    this.etag = null
    this.timer = null
    this.stopped = false
    this.consecutiveFailures = 0
  }

  /** @returns {{ version: string|null, loadedAt: string|null, cells: Map<string, string[]>, routes: Map<string, string> }} */
  current() {
    return this.table
  }

  /** Starts polling and returns the first tick's promise. tick() never
   *  rejects (failures are logged and the incumbent table kept), so awaiting
   *  the return is a safe gate for "the first poll attempt has finished",
   *  successful or not. */
  start() {
    if (this.timer) return Promise.resolve()
    const first = this.tick()
    this.timer = setInterval(() => void this.tick(), this.intervalMs)
    this.timer.unref()
    return first
  }

  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  async tick() {
    if (this.stopped) return
    try {
      const table = await this.fetchOnce()
      if (table !== null) this.table = table
      if (this.consecutiveFailures > 0) {
        this.logger.log(
          `[cell-router] route-index recovered after ${this.consecutiveFailures} failed poll(s)`
        )
      }
      this.consecutiveFailures = 0
    } catch (error) {
      this.consecutiveFailures += 1
      // Log the first failure and then every 30th; a plane outage must be
      // visible without flooding the log of the component that is still
      // serving its last good table.
      if (this.consecutiveFailures === 1 || this.consecutiveFailures % 30 === 0) {
        this.logger.error(
          `[cell-router] route-index poll failed (${this.consecutiveFailures}x): ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }
    }
  }

  /** @returns {object|null} new table, or null when the version is unchanged */
  async fetchOnce() {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.fetchTimeoutMs)
    try {
      const headers = { authorization: `Bearer ${this.token}`, accept: 'application/json' }
      if (this.etag) headers['if-none-match'] = this.etag
      const res = await fetch(`${this.planeUrl}/api/internal/edge/route-index`, {
        headers,
        signal: controller.signal,
      })
      if (res.status === 304) return null
      if (!res.ok) throw new Error(`plane answered HTTP ${res.status}`)
      const etag = res.headers.get('etag')
      const body = await res.json()
      const table = parseRouteIndex(body, this.table.version)
      this.etag = etag
      return table
    } finally {
      clearTimeout(timeout)
    }
  }
}

function emptyTable() {
  return { version: null, loadedAt: null, cells: new Map(), routes: new Map(), access: new Map() }
}

/**
 * Validate and normalize the wire shape strictly enough that a malformed
 * payload can never produce a half-built table — in that case we throw and
 * keep serving the previous one. Returns null when the version matches the
 * incumbent (nothing to do).
 */
/**
 * @param {unknown} body wire payload
 * @param {string | null} [incumbentVersion] version of the table currently served
 * @returns {{ version: string, loadedAt: string | null, cells: Map<string, string[]>, routes: Map<string, string>, access: Map<string, string> } | null}
 */
export function parseRouteIndex(body, incumbentVersion = null) {
  const data = body?.data
  if (!data || typeof data !== 'object') throw new Error('route-index payload has no data object')
  if (typeof data.version !== 'string' || data.version.length === 0) {
    throw new Error('route-index payload has no version')
  }
  if (!Array.isArray(data.cells) || !Array.isArray(data.routes)) {
    throw new Error('route-index payload lacks cells/routes arrays')
  }
  if (data.version === incumbentVersion) return null

  const cells = new Map()
  for (const cell of data.cells) {
    if (typeof cell?.cellId !== 'string' || !Array.isArray(cell.endpoints)) {
      throw new Error('route-index cell row is malformed')
    }
    const endpoints = cell.endpoints.map((e) => {
      if (typeof e !== 'string') throw new Error('route-index endpoint is not a string')
      return e
    })
    cells.set(cell.cellId, endpoints)
  }
  const routes = new Map()
  const access = new Map()
  for (const route of data.routes) {
    if (typeof route?.hostname !== 'string' || typeof route?.cellId !== 'string') {
      throw new Error('route-index route row is malformed')
    }
    routes.set(route.hostname, route.cellId)
    if (route.access !== undefined) {
      // A protected route whose policy cannot be read must not be served
      // openly: reject the whole table and keep the previous one.
      if (
        route.access?.mode !== 'token' ||
        typeof route.access.tokenSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(route.access.tokenSha256)
      ) {
        throw new Error('route-index route access policy is malformed')
      }
      access.set(route.hostname, route.access.tokenSha256)
    }
  }
  return {
    version: data.version,
    loadedAt: typeof data.generatedAt === 'string' ? data.generatedAt : null,
    cells,
    routes,
    access,
  }
}

/** Preview hostnames (`pr-<n>--<worker>.<zone>`) are never served by fallback. */
export const PREVIEW_HOST = /^pr-[0-9]+--[a-z0-9-]+\./

/** Split a validated `host:port` endpoint into connect parameters. Bracketed IPv6 is unbracketed. */
/** @param {string} endpoint @returns {{ host: string, port: number }} */
export function parseEndpoint(endpoint) {
  if (endpoint.startsWith('[')) {
    const close = endpoint.indexOf(']')
    return { host: endpoint.slice(1, close), port: Number(endpoint.slice(close + 2)) }
  }
  const split = endpoint.lastIndexOf(':')
  return { host: endpoint.slice(0, split), port: Number(endpoint.slice(split + 1)) }
}

/**
 * Resolution policy for one request host:
 * - exact route hit with a wired cell -> that cell's endpoints in round-robin
 *   order, so a proxy can spread load and retry connect failures;
 * - exact route hit but the cell has no registered endpoints -> 'unwired',
 *   a distinct 503: the worker exists but cannot be reached at all;
 * - no route -> the fallback cell, so of-host itself produces the correct
 *   unknown/expired-worker answer instead of the edge inventing one;
 * - no route for a preview host (`pr-<n>--...`) -> 'denied': a preview that
 *   is not (or no longer) in the index is never handed to the fallback cell,
 *   which may still hold a stale snapshot of an unprotected route.
 * A routed host carrying a token policy reports `tokenSha256` so the proxy
 * can gate it.
 */
/**
 * @param {{ cells: Map<string, string[]>, routes: Map<string, string>, access?: Map<string, string> }} table
 * @param {string} host
 * @param {string} fallbackCell
 * @returns {{ kind: 'routed' | 'fallback', cellId: string, endpoint: { host: string, port: number }, endpoints: { host: string, port: number }[], tokenSha256?: string } | { kind: 'unwired', cellId: string } | { kind: 'no-fallback' } | { kind: 'denied' }}
 */
const endpointCursors = new Map()

function rotateEndpoints(cellId, endpoints) {
  if (endpoints.length < 2) return endpoints.map(parseEndpoint)
  const cursor = endpointCursors.get(cellId) ?? 0
  endpointCursors.set(cellId, cursor + 1)
  return endpoints.map((_, index) => parseEndpoint(endpoints[(cursor + index) % endpoints.length]))
}

export function resolveUpstream(table, host, fallbackCell) {
  const cellId = table.routes.get(host)
  if (cellId !== undefined) {
    const endpoints = table.cells.get(cellId) ?? []
    if (endpoints.length === 0) return { kind: 'unwired', cellId }
    const tokenSha256 = table.access?.get(host)
    const ordered = rotateEndpoints(cellId, endpoints)
    return {
      kind: 'routed',
      cellId,
      endpoint: ordered[0],
      endpoints: ordered,
      ...(tokenSha256 ? { tokenSha256 } : {}),
    }
  }
  if (PREVIEW_HOST.test(host)) return { kind: 'denied' }
  const fallback = table.cells.get(fallbackCell) ?? []
  if (fallback.length === 0) return { kind: 'no-fallback' }
  const ordered = rotateEndpoints(fallbackCell, fallback)
  return { kind: 'fallback', cellId: fallbackCell, endpoint: ordered[0], endpoints: ordered }
}
