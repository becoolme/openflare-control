import { readFileSync } from 'node:fs'

/**
 * cell-router configuration. The router is a narrow edge component: it holds
 * exactly one credential (the edge token, file-first like every other
 * OpenFlare secret) and knows only the plane's internal API base URL.
 */
/** @param {string} name @param {Record<string, string | undefined>} env */
const envSecret = (name, env) => {
  const file = env[`${name}_FILE`]
  if (file) {
    const value = readFileSync(file, 'utf8').trim()
    if (!value) throw new Error(`${name}_FILE is empty`)
    return value
  }
  return env[name] ?? ''
}

/**
 * @param {string | undefined} value
 * @param {string} name
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
const integerInRange = (value, name, fallback, min, max) => {
  if (value === undefined || value === '') return fallback
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} must be an integer`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}`)
  }
  return parsed
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {{ tolerateUnreadableToken?: boolean }} [options] when true, an
 *   unreadable EDGE_TOKEN_FILE (EACCES, e.g. a pre-upgrade root-owned token
 *   while cell-router starts as its unprivileged user) yields an empty token
 *   so the server can bind its listener and retry until storage-init repairs
 *   the volume permissions. Missing/short tokens still fail normally.
 */
export function loadConfig(env = process.env, { tolerateUnreadableToken = false } = {}) {
  const planeUrl = env.PLANE_URL ?? 'http://plane:8787'
  let parsed
  try {
    parsed = new URL(planeUrl)
  } catch {
    throw new Error('PLANE_URL must be a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('PLANE_URL must use http or https')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('PLANE_URL must not contain credentials, query, or fragment')
  }

  let edgeToken = ''
  try {
    edgeToken = envSecret('EDGE_TOKEN', env)
  } catch (error) {
    if (!(tolerateUnreadableToken && error?.code === 'EACCES')) throw error
  }
  if (!edgeToken && !tolerateUnreadableToken) {
    throw new Error('EDGE_TOKEN_FILE/EDGE_TOKEN is required')
  }
  if (edgeToken && edgeToken.length < 32) {
    throw new Error('EDGE_TOKEN must be at least 32 characters')
  }

  const fallbackCell = env.EDGE_FALLBACK_CELL ?? 'local'
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(fallbackCell)) {
    throw new Error('EDGE_FALLBACK_CELL has an invalid cell id shape')
  }

  const port = integerInRange(env.PORT, 'PORT', 8791, 1, 65_535)
  return {
    planeUrl: parsed.toString().replace(/\/+$/, ''),
    edgeToken,
    fallbackCell,
    port,
    pollIntervalMs: integerInRange(
      env.EDGE_POLL_INTERVAL_MS,
      'EDGE_POLL_INTERVAL_MS',
      2000,
      250,
      60_000
    ),
    fetchTimeoutMs: integerInRange(
      env.EDGE_FETCH_TIMEOUT_MS,
      'EDGE_FETCH_TIMEOUT_MS',
      5000,
      500,
      30_000
    ),
    // Upper bound on one route-index response body. The poller refuses a
    // larger response before buffering it whole, keeping the incumbent table.
    maxRouteIndexBytes: integerInRange(
      env.EDGE_MAX_ROUTE_INDEX_BYTES,
      'EDGE_MAX_ROUTE_INDEX_BYTES',
      32 * 1024 * 1024,
      1024,
      1024 * 1024 * 1024
    ),
    // Idle socket timeout for proxied HTTP traffic. WebSocket tunnels are
    // exempt: their liveness is the worker/protocol's concern, and killing
    // idle-but-healthy hibernated sockets would break the WS hibernation
    // model the runtime relies on.
    upstreamIdleTimeoutMs: integerInRange(
      env.EDGE_UPSTREAM_IDLE_TIMEOUT_MS,
      'EDGE_UPSTREAM_IDLE_TIMEOUT_MS',
      120_000,
      5_000,
      3_600_000
    ),
    // Concurrent WebSocket tunnel cap. Idle tunnels are legitimate (a
    // hibernated worker keeps its socket open), so liveness is never
    // policed — but every tunnel pins two file descriptors and an
    // unauthenticated client can open them through the fallback cell.
    // Refuse new upgrades past this bound instead of letting the edge
    // exhaust its descriptors and stop accepting connections for every
    // tenant.
    maxTunnels: integerInRange(env.EDGE_MAX_TUNNELS, 'EDGE_MAX_TUNNELS', 4096, 16, 1_000_000),
    // Upgrade hold: how long a request may wait while every endpoint of its
    // cell refuses connections (of-host being recreated by an update) before
    // it is answered 503 + Retry-After. 0 disables holding. Capped below
    // Node's default 300s request timeout, which would cut a longer hold.
    upstreamHoldMs: integerInRange(
      env.EDGE_UPSTREAM_HOLD_MS,
      'EDGE_UPSTREAM_HOLD_MS',
      60_000,
      0,
      300_000
    ),
    // Requests held at once across the router. Each pins a client socket
    // and, for a request with a body, its unread body in kernel buffers;
    // past this bound a request fails fast with 503 instead of queueing.
    upstreamHoldMaxRequests: integerInRange(
      env.EDGE_UPSTREAM_HOLD_MAX_REQUESTS,
      'EDGE_UPSTREAM_HOLD_MAX_REQUESTS',
      2000,
      1,
      100_000
    ),
  }
}
