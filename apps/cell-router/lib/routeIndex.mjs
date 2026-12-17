/**
 * Route-index poller. The index is the edge-global mapping the plane serves
 * at /api/internal/edge/route-index: worker hostname -> cell -> upstream
 * endpoints. Polling is deliberately simple: an unchanged content version
 * skips the swap, a failed poll keeps the last good table (the same
 * serve-what-you-have philosophy as the cell snapshot channel), and readers
 * always see one consistent table because replacement is a single reference
 * assignment.
 */
import { isIPv6 } from 'node:net'

const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024

export class RouteIndexPoller {
  /**
   * @param {{ planeUrl: string, token: string, intervalMs?: number, fetchTimeoutMs?: number, maxResponseBytes?: number, logger?: typeof console }} opts
   */
  constructor({
    planeUrl,
    token,
    intervalMs = 2000,
    fetchTimeoutMs = 5000,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    logger = console,
  }) {
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
      throw new Error('maxResponseBytes must be a positive integer')
    }
    this.planeUrl = planeUrl
    this.token = token
    this.intervalMs = intervalMs
    this.fetchTimeoutMs = fetchTimeoutMs
    this.maxResponseBytes = maxResponseBytes
    this.logger = logger
    this.table = emptyTable()
    this.etag = null
    this.timer = null
    this.stopped = false
    this.pollLoop = false
    this.inflight = null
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
    if (this.stopped || this.pollLoop) return this.inflight ?? Promise.resolve()
    this.pollLoop = true
    const first = this.tick()
    const schedule = () => {
      if (this.stopped || !this.pollLoop || this.timer) return
      this.timer = setTimeout(() => {
        this.timer = null
        // The next poll is scheduled only after this one settles: when the
        // plane is slower than the interval, the router backs off naturally
        // instead of stacking duplicate full-table fetches onto it.
        this.tick().then(schedule, schedule)
      }, this.intervalMs)
      this.timer.unref()
    }
    first.then(schedule, schedule)
    return first
  }

  stop() {
    this.stopped = true
    this.pollLoop = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  /** Run one poll, coalescing concurrent callers onto the same fetch. */
  tick() {
    if (this.stopped) return Promise.resolve()
    if (!this.inflight) {
      // tick() is documented as never rejecting: runPollerTick() catches poll
      // errors itself, and this finally-only chain only drops the in-flight
      // marker after the settled poll has been applied or logged.
      this.inflight = runPollerTick(this).finally(() => {
        this.inflight = null
      })
    }
    return this.inflight
  }

  /** Fetch and parse one index without mutating the served table.
   *  @returns {{ table: object | null, etag: string | null } | null} null on
   *    304; `table` is null when a 200 carries the incumbent content version
   *    (the newer ETag still has to be remembered by the caller). */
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
      if (!parseRouteIndexRevision(etag)) {
        throw new Error('route-index response has a malformed revision ETag')
      }
      const body = await readBoundedJson(res, this.maxResponseBytes, controller)
      const table = parseRouteIndex(body, this.table.version)
      return { table, etag }
    } finally {
      clearTimeout(timeout)
    }
  }
}

/** Read and parse a JSON body while enforcing a hard byte cap. A declared
 *  content-length over the cap is refused before any body is read; otherwise
 *  the stream is counted as it arrives and cancelled as soon as it crosses
 *  the cap, so a buggy plane or proxy cannot be buffered whole. */
async function readBoundedJson(res, maxBytes, controller) {
  const declared = res.headers.get('content-length')
  if (declared !== null) {
    if (!/^[0-9]+$/.test(declared)) {
      controller.abort()
      throw new Error('route-index response has an invalid content-length')
    }
    if (BigInt(declared) > BigInt(maxBytes)) {
      controller.abort()
      throw new Error(`route-index response exceeds ${maxBytes} bytes`)
    }
  }
  if (!res.body) throw new Error('route-index response has no body')
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        controller.abort()
        await reader.cancel().catch(() => {})
        throw new Error(`route-index response exceeds ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // The stream was already cancelled while a read was settling.
    }
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Apply one poll to a poller. Kept outside the exported class so callers
 *  cannot bypass the in-flight guard and race table replacement. */
async function runPollerTick(poller) {
  try {
    const result = await poller.fetchOnce()
    // A route-input revision must never move backwards. Concurrent polls
    // are already coalesced, but this check is the fail-closed boundary if
    // a plane/cache anomaly still hands us an older snapshot.
    if (result !== null && routeIndexRevisionNotOlder(result.etag, poller.etag)) {
      if (result.table !== null) poller.table = result.table
      poller.etag = result.etag
    }
    if (poller.consecutiveFailures > 0) {
      poller.logger.log(
        `[cell-router] route-index recovered after ${poller.consecutiveFailures} failed poll(s)`
      )
    }
    poller.consecutiveFailures = 0
  } catch (error) {
    poller.consecutiveFailures += 1
    // Log the first failure and then every 30th; a plane outage must be
    // visible without flooding the log of the component that is still
    // serving its last good table.
    if (poller.consecutiveFailures === 1 || poller.consecutiveFailures % 30 === 0) {
      poller.logger.error(
        `[cell-router] route-index poll failed (${poller.consecutiveFailures}x): ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
}

export function emptyTable() {
  return { version: null, loadedAt: null, cells: new Map(), routes: new Map(), access: new Map() }
}

const ROUTE_INDEX_ETAG_PREFIX = '"route-index-'

/** Parse the structured revision inside the internal route-index ETag.
 *  The plane always emits `epoch:` even when the counter list is empty. */
function parseRouteIndexRevision(etag) {
  if (
    typeof etag !== 'string' ||
    !etag.startsWith(ROUTE_INDEX_ETAG_PREFIX) ||
    !etag.endsWith('"')
  ) {
    return null
  }
  const revision = etag.slice(ROUTE_INDEX_ETAG_PREFIX.length, -1)
  const separator = revision.indexOf(':')
  if (separator <= 0) return null
  const epoch = revision.slice(0, separator)
  const counterText = revision.slice(separator + 1)
  const counters = new Map()
  if (counterText) {
    for (const pair of counterText.split(';')) {
      const equals = pair.indexOf('=')
      if (equals <= 0 || !/^[0-9]+$/.test(pair.slice(equals + 1))) return null
      const source = pair.slice(0, equals)
      if (counters.has(source)) return null
      counters.set(source, BigInt(pair.slice(equals + 1)))
    }
  }
  return { epoch, counters }
}

/** Whether the candidate route-input revision is not older than the incumbent.
 *  A changed epoch is a plane restore/boot boundary and always wins, matching
 *  the plane's own cache ordering. Candidates without a parseable revision are
 *  rejected before this point; an unparseable incumbent only means there is no
 *  ordered baseline yet. */
function routeIndexRevisionNotOlder(candidateEtag, incumbentEtag) {
  const candidate = parseRouteIndexRevision(candidateEtag)
  const incumbent = parseRouteIndexRevision(incumbentEtag)
  if (!candidate) return false
  if (!incumbent) return true
  if (candidate.epoch !== incumbent.epoch) return true
  for (const [source, version] of incumbent.counters) {
    if ((candidate.counters.get(source) ?? -1n) < version) return false
  }
  return true
}

const ENDPOINT_IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function validIpv4Host(host) {
  const match = ENDPOINT_IPV4.exec(host)
  return match !== null && match.slice(1).every((octet) => Number(octet) <= 255)
}

function validDnsHost(host) {
  if (host.length > 253) return false
  return host
    .split('.')
    .every(
      (label) =>
        label.length >= 1 &&
        label.length <= 63 &&
        /^[a-z0-9-]+$/.test(label) &&
        !label.startsWith('-') &&
        !label.endsWith('-')
    )
}

/** Shape validation for the endpoints the plane registry writes: a bare
 *  host:port (or [v6]:port) with no scheme, credentials, path or whitespace.
 *  The router must never let a malformed port reach the socket layer, where
 *  it throws synchronously outside the request handler's try/catch. */
function validEndpointShape(endpoint) {
  if (endpoint.length === 0 || endpoint.length > 300) return false
  if (/\s/.test(endpoint) || /[@/\\?#]/.test(endpoint)) return false

  let host
  let portText
  if (endpoint.startsWith('[')) {
    const close = endpoint.indexOf(']')
    if (close < 0 || endpoint[close + 1] !== ':') return false
    host = endpoint.slice(1, close)
    portText = endpoint.slice(close + 2)
    if (!isIPv6(host)) return false
  } else {
    const split = endpoint.lastIndexOf(':')
    if (split < 0) return false
    host = endpoint.slice(0, split)
    portText = endpoint.slice(split + 1)
    if (host.includes(':')) return false
    host = host.toLowerCase().replace(/\.$/, '')
    if (!validIpv4Host(host) && !validDnsHost(host)) return false
  }

  if (!/^[0-9]+$/.test(portText)) return false
  const port = Number(portText)
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535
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
      if (!validEndpointShape(e)) {
        throw new Error('route-index endpoint is not a valid host:port')
      }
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

/** Preview hostnames (`pr-<n>--<worker>.<zone>`, `vp-...-<digest>-<worker>.<zone>`) are never served by fallback. */
export const PREVIEW_HOST = /^(?:pr-[0-9]+--[a-z0-9-]+|vp-[a-z0-9-]*-[0-9a-f]{8}-[a-z0-9-]+)\./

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
 * - no route for a preview host (`pr-<n>--...` or `vp-<slug>-<digest>-...`) -> 'denied': a preview that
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
