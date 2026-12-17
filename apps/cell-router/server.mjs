import http from 'node:http'
import { loadConfig } from './lib/config.mjs'
import { RouteIndexPoller, resolveUpstream, emptyTable } from './lib/routeIndex.mjs'
import { createHttpHandler, createUpgradeHandler } from './lib/proxy.mjs'
import { createUpstreamHold } from './lib/hold.mjs'

/**
 * cell-router composition. The server is the only tenant-traffic path
 * component of the multi-server edge: Traefik forwards the worker wildcard
 * here, and this process forwards to the of-host ingress of the cell the
 * worker is placed in. It holds no tenant state and no secrets beyond the
 * edge token, so it can be restarted or replaced at any time — the worst
 * case is seconds of route-index staleness.
 */
const config = loadConfig(process.env, { tolerateUnreadableToken: true })
let poller = null
let tokenRetryTimer = null
const empty = emptyTable()

function createPoller(token) {
  return new RouteIndexPoller({
    planeUrl: config.planeUrl,
    token,
    intervalMs: config.pollIntervalMs,
    fetchTimeoutMs: config.fetchTimeoutMs,
    maxResponseBytes: config.maxRouteIndexBytes,
  })
}

const resolve = (host) =>
  resolveUpstream(poller ? poller.current() : empty, host, config.fallbackCell)

// One hold budget shared by HTTP requests and WebSocket upgrades: both park
// a client connection while of-host restarts during an update.
const hold = createUpstreamHold({
  holdMs: config.upstreamHoldMs,
  maxHeld: config.upstreamHoldMaxRequests,
})

const server = http.createServer(
  createHttpHandler({ resolve, idleTimeoutMs: config.upstreamIdleTimeoutMs, hold })
)
server.on('upgrade', createUpgradeHandler({ resolve, maxTunnels: config.maxTunnels, hold }))
server.on('clientError', (error, socket) => {
  socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n')
})

// Block tenant traffic until the first poll ATTEMPT finishes: starting to
// serve with an empty table would route everything to the fallback cell,
// which is a wrong answer we can avoid — one index load takes milliseconds
// when the plane is up. If the plane is down the router still starts
// serving once that first attempt fails (tick never rejects), because the
// fallback cell answer ("unknown worker" from of-host) is more useful
// than a dead edge.
if (config.edgeToken) {
  poller = createPoller(config.edgeToken)
  await poller.start()
} else {
  // Upgrade path: the router runs as an unprivileged user while an older
  // install's edge token is still root-owned/0700 on the shared volume.
  // Bind the listener so the edge stage stays healthy, then pick up the
  // token once storage-init/cell-init repairs its permissions.
  console.error(
    '[cell-router] edge token is not readable yet; serving fallback until permissions are repaired'
  )
  tokenRetryTimer = setInterval(() => {
    let next
    try {
      next = loadConfig(process.env, { tolerateUnreadableToken: true })
    } catch (error) {
      console.error(
        `[cell-router] edge token retry failed: ${error instanceof Error ? error.message : String(error)}`
      )
      return
    }
    if (!next.edgeToken) return
    if (tokenRetryTimer) clearInterval(tokenRetryTimer)
    tokenRetryTimer = null
    const nextPoller = createPoller(next.edgeToken)
    poller = nextPoller
    void nextPoller.start()
  }, config.pollIntervalMs)
  tokenRetryTimer.unref()
}
server.listen(config.port, () => {
  console.log(
    `openflare-cell-router listening on :${config.port}; plane=${config.planeUrl} fallback=${config.fallbackCell} hold=${config.upstreamHoldMs}ms/${config.upstreamHoldMaxRequests}`
  )
})

const shutdown = (signal) => {
  console.log(`openflare-cell-router received ${signal}, draining`)
  if (tokenRetryTimer) clearInterval(tokenRetryTimer)
  if (poller) poller.stop()
  server.close(() => process.exit(0))
  const force = setTimeout(() => process.exit(1), 5_000)
  force.unref()
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
