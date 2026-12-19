import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import http from 'node:http'
import net from 'node:net'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHttpHandler, createUpgradeHandler } from '../lib/proxy.mjs'
import { createUpstreamHold, isRetryableConnectError, startHoldSession } from '../lib/hold.mjs'
import { loadConfig } from '../lib/config.mjs'
import { resolveUpstream } from '../lib/routeIndex.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const GENERIC_UPSTREAM_BODY = 'cell-router: upstream unavailable\n'
const silentLogger = { log() {}, error() {} }

async function waitUntil(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  if (!predicate()) throw new Error('condition not reached before timeout')
}

/** A loopback port that nothing listens on (yet). */
async function freePort() {
  const probe = net.createServer()
  await new Promise((r) => probe.listen(0, '127.0.0.1', r))
  const { port } = /** @type {net.AddressInfo} */ (probe.address())
  await new Promise((r) => probe.close(r))
  return port
}

/** @param {string[]} endpoints */
function tableFor(endpoints) {
  return {
    version: 'v1',
    loadedAt: null,
    cells: new Map([['local', endpoints]]),
    routes: new Map([['w.example.com', 'local']]),
  }
}

async function startRouter(
  table,
  hold,
  { connectTimeoutMs, httpRequest, netConnect, logger = silentLogger } = {}
) {
  const resolve = (host) => resolveUpstream(table.current ?? table, host, 'local')
  const server = http.createServer(
    createHttpHandler({
      resolve,
      idleTimeoutMs: 5000,
      hold,
      connectTimeoutMs,
      httpRequest,
      logger,
    })
  )
  server.on(
    'upgrade',
    createUpgradeHandler({ resolve, hold, connectTimeoutMs, netConnect, logger })
  )
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    port: /** @type {net.AddressInfo} */ (server.address()).port,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.()
        server.close(() => r(undefined))
      }),
  }
}

function request(port, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: '/p',
        agent: false,
        headers: { host: 'w.example.com' },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString(),
          })
        )
      }
    )
    req.on('error', reject)
    req.end(body)
  })
}

/** An upstream that counts requests and echoes method and body. */
function echoUpstream() {
  const state = { hits: 0 }
  const server = http.createServer((req, res) => {
    state.hits += 1
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => res.end(`got:${req.method}:${body}`))
  })
  return { server, state }
}

const connectRefusedError = () =>
  Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' })

/** HTTP double whose first connect fails fast and whose later connects never finish. */
function firstRefusedThenHangingHttpRequest(starts) {
  let calls = 0
  return (options) => {
    calls += 1
    starts.push(`${options.host}:${options.port}`)
    const upstream = new PassThrough()
    upstream.reusedSocket = false
    if (calls === 1) {
      process.nextTick(() => upstream.destroy(connectRefusedError()))
      return upstream
    }
    const socket = new EventEmitter()
    socket.connecting = true
    process.nextTick(() => upstream.emit('socket', socket))
    return upstream
  }
}

/** HTTP double: a reused pooled socket that resets, then fresh connects that are refused. */
function staleSocketThenRefusedHttpRequest(starts) {
  let calls = 0
  return (options) => {
    calls += 1
    starts.push(`${options.host}:${options.port}`)
    const upstream = new PassThrough()
    upstream.reusedSocket = calls === 1
    if (calls === 1) {
      const socket = new EventEmitter()
      socket.connecting = false
      process.nextTick(() => {
        upstream.emit('socket', socket)
        process.nextTick(() =>
          upstream.destroy(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
        )
      })
      return upstream
    }
    process.nextTick(() => upstream.destroy(connectRefusedError()))
    return upstream
  }
}

/** TCP double whose first connect fails fast and whose later connects never finish. */
function firstRefusedThenHangingNetConnect(starts, timeouts) {
  let calls = 0
  return ({ host, port }) => {
    calls += 1
    starts.push(`${host}:${port}`)
    const upstream = new PassThrough()
    upstream.setTimeout = (ms) => timeouts.push(ms)
    if (calls === 1) process.nextTick(() => upstream.destroy(connectRefusedError()))
    return upstream
  }
}

test('isRetryableConnectError only accepts "nobody listening" codes', () => {
  const err = (code) => Object.assign(new Error('x'), { code })
  assert.equal(isRetryableConnectError(err('ECONNREFUSED')), true)
  assert.equal(isRetryableConnectError(err('ENOTFOUND')), true)
  assert.equal(isRetryableConnectError(err('ETIMEDOUT')), true)
  assert.equal(isRetryableConnectError(err('EACCES')), false)
  assert.equal(isRetryableConnectError(new Error('no code')), false)
  assert.equal(isRetryableConnectError(undefined), false)
})

test('hold sessions back off, honour the deadline and release their slot', async () => {
  let now = 0
  const hold = createUpstreamHold({ holdMs: 1000, maxHeld: 1 })
  const session = startHoldSession(hold, () => now)
  let retries = 0
  assert.equal(
    session.wait(() => (retries += 1)),
    null
  )
  assert.equal(hold.heldCount(), 1)
  // A second request cannot take the only slot.
  const other = startHoldSession(hold, () => now)
  assert.deepEqual(
    other.wait(() => {}),
    { reason: 'full', heldMs: 0 }
  )
  await sleep(150)
  assert.equal(retries, 1)
  now = 1000
  assert.deepEqual(
    session.wait(() => {}),
    { reason: 'expired', heldMs: 1000 }
  )
  session.end()
  assert.equal(hold.heldCount(), 0)
  session.end()
  assert.equal(hold.heldCount(), 0, 'release is idempotent')
  const disabled = startHoldSession(createUpstreamHold({ holdMs: 0, maxHeld: 1 }))
  assert.equal(disabled.wait(() => {})?.reason, 'disabled')
})

test('a delayed retry timer expires instead of starting a late retry', async () => {
  let now = 0
  const hold = createUpstreamHold({ holdMs: 10, maxHeld: 1 })
  const session = startHoldSession(hold, () => now)
  let retries = 0
  let expired = null
  session.onExpiry((verdict) => (expired = verdict))
  assert.equal(session.remainingMs(), 10)
  assert.equal(
    session.wait(() => (retries += 1)),
    null
  )
  // The retry timer is due at the deadline, but the event loop runs it late.
  now = 11
  await sleep(40)
  assert.equal(retries, 0)
  assert.equal(session.expired, true)
  assert.equal(expired?.reason, 'expired')
  assert.ok(expired.heldMs >= 10)
  assert.equal(hold.heldCount(), 0, 'expiry releases the hold slot')
})

test('a disabled hold has no expiry budget', async () => {
  const session = startHoldSession(createUpstreamHold({ holdMs: 0, maxHeld: 1 }))
  let expired = false
  session.onExpiry(() => (expired = true))
  assert.equal(session.remainingMs(), Number.POSITIVE_INFINITY)
  assert.equal(session.wait(() => {})?.reason, 'disabled')
  await sleep(20)
  assert.equal(expired, false)
  session.end()
})

test('config parses the hold knobs with bounds', () => {
  const base = { EDGE_TOKEN: 'x'.repeat(32) }
  const defaults = loadConfig(base)
  assert.equal(defaults.upstreamHoldMs, 60_000)
  assert.equal(defaults.upstreamHoldMaxRequests, 2000)
  const custom = loadConfig({
    ...base,
    EDGE_UPSTREAM_HOLD_MS: '0',
    EDGE_UPSTREAM_HOLD_MAX_REQUESTS: '10',
  })
  assert.equal(custom.upstreamHoldMs, 0)
  assert.equal(custom.upstreamHoldMaxRequests, 10)
  assert.throws(() => loadConfig({ ...base, EDGE_UPSTREAM_HOLD_MS: '300001' }), /between/)
  assert.throws(() => loadConfig({ ...base, EDGE_UPSTREAM_HOLD_MAX_REQUESTS: '0' }), /between/)
  assert.throws(() => loadConfig({ ...base, EDGE_UPSTREAM_HOLD_MS: '1s' }), /integer/)
})

test('config tolerates an unreadable token for the upgrade path and recovers once readable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cell-router-token-'))
  const tokenFile = join(dir, 'edge-token')
  try {
    writeFileSync(tokenFile, `${'x'.repeat(64)}\n`, { mode: 0o600 })
    chmodSync(tokenFile, 0o000)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      assert.throws(
        () => loadConfig({ EDGE_TOKEN_FILE: tokenFile }),
        (error) => error.code === 'EACCES'
      )
      const pending = loadConfig({ EDGE_TOKEN_FILE: tokenFile }, { tolerateUnreadableToken: true })
      assert.equal(pending.edgeToken, '')
      chmodSync(tokenFile, 0o600)
      const recovered = loadConfig(
        { EDGE_TOKEN_FILE: tokenFile },
        { tolerateUnreadableToken: true }
      )
      assert.equal(recovered.edgeToken, 'x'.repeat(64))
    }
    chmodSync(tokenFile, 0o600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a POST to a down upstream is held and delivered exactly once when it comes back', async () => {
  const port = await freePort()
  const hold = createUpstreamHold({ holdMs: 5000, maxHeld: 10 })
  const router = await startRouter(tableFor([`127.0.0.1:${port}`]), hold)
  const { server: upstream, state } = echoUpstream()
  const started = Date.now()
  const pending = request(router.port, { method: 'POST', body: 'hello=world' })
  await sleep(400)
  assert.equal(hold.heldCount(), 1, 'the request is parked while the upstream is down')
  await new Promise((r) => upstream.listen(port, '127.0.0.1', r))
  const res = await pending
  assert.equal(res.status, 200)
  assert.equal(res.text, 'got:POST:hello=world')
  assert.equal(state.hits, 1, 'the body reached the upstream exactly once')
  assert.ok(Date.now() - started >= 400)
  assert.equal(hold.heldCount(), 0)
  upstream.closeAllConnections()
  upstream.close()
  await router.close()
})

test('a held request picks up endpoints that change during the hold', async () => {
  const deadPort = await freePort()
  const table = { current: tableFor([`127.0.0.1:${deadPort}`]) }
  const hold = createUpstreamHold({ holdMs: 5000, maxHeld: 10 })
  const router = await startRouter(table, hold)
  const { server: upstream, state } = echoUpstream()
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const livePort = /** @type {net.AddressInfo} */ (upstream.address()).port
  const pending = request(router.port, { method: 'PUT', body: 'v=2' })
  await sleep(300)
  assert.equal(hold.heldCount(), 1)
  // The cell's endpoint moved (a replaced of-host with a new address).
  table.current = tableFor([`127.0.0.1:${livePort}`])
  const res = await pending
  assert.equal(res.status, 200)
  assert.equal(res.text, 'got:PUT:v=2')
  assert.equal(state.hits, 1)
  upstream.closeAllConnections()
  upstream.close()
  await router.close()
})

test('a hold that runs out answers 503 with Retry-After', async () => {
  const port = await freePort()
  const errors = []
  const logger = {
    log() {},
    error(...args) {
      errors.push(args.map(String).join(' '))
    },
  }
  const hold = createUpstreamHold({ holdMs: 600, maxHeld: 10 })
  const router = await startRouter(tableFor([`127.0.0.1:${port}`]), hold, { logger })
  const started = Date.now()
  const res = await request(router.port, { method: 'POST', body: 'x' })
  assert.equal(res.status, 503)
  assert.equal(res.headers['retry-after'], '5')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.text, GENERIC_UPSTREAM_BODY)
  assert.ok(
    errors.some((line) => line.includes(`http upstream 127.0.0.1:${port} connect failed (expired`))
  )
  assert.ok(Date.now() - started >= 550)
  assert.equal(hold.heldCount(), 0)
  await router.close()
})

test('the HTTP hold deadline bounds the last multi-endpoint reconnect', async () => {
  const starts = []
  const table = { current: tableFor(['refused.test:1']) }
  const hold = createUpstreamHold({ holdMs: 500, maxHeld: 10 })
  const router = await startRouter(table, hold, {
    connectTimeoutMs: 2000,
    httpRequest: firstRefusedThenHangingHttpRequest(starts),
  })
  const started = Date.now()
  const pending = request(router.port)
  await waitUntil(() => hold.heldCount() === 1)
  table.current = tableFor(['hanging-one.test:2', 'hanging-two.test:2'])
  const res = await pending
  assert.equal(res.status, 503)
  assert.equal(res.headers['retry-after'], '5')
  assert.equal(starts[0], 'refused.test:1')
  assert.equal(starts.length, 2, 'no further endpoint starts once the deadline is spent')
  assert.match(starts[1], /^hanging-(one|two)\.test:2$/)
  assert.ok(Date.now() - started < 1200, 'the fixed per-attempt cap does not extend the hold')
  assert.equal(hold.heldCount(), 0)
  await router.close()
})

test('a stale pooled socket followed by a refused reconnect is still held', async () => {
  const starts = []
  const hold = createUpstreamHold({ holdMs: 300, maxHeld: 10 })
  const router = await startRouter(tableFor(['recreated.test:1']), hold, {
    connectTimeoutMs: 2000,
    httpRequest: staleSocketThenRefusedHttpRequest(starts),
  })
  try {
    const res = await request(router.port)
    assert.equal(res.status, 503, 'held until the deadline, not an immediate 502')
    assert.equal(res.headers['retry-after'], '5')
    assert.ok(starts.length >= 3, 'the stale reset is retried fresh, then held and retried')
    assert.equal(hold.heldCount(), 0)
  } finally {
    await router.close()
  }
})

test('holding disabled keeps the immediate 502', async () => {
  const port = await freePort()
  const router = await startRouter(
    tableFor([`127.0.0.1:${port}`]),
    createUpstreamHold({ holdMs: 0, maxHeld: 1 })
  )
  const started = Date.now()
  const res = await request(router.port)
  assert.equal(res.status, 502)
  assert.equal(res.headers['retry-after'], undefined)
  assert.ok(Date.now() - started < 500)
  await router.close()
})

test('the held-request cap fails new requests fast with 503', async () => {
  const port = await freePort()
  const hold = createUpstreamHold({ holdMs: 1500, maxHeld: 1 })
  const router = await startRouter(tableFor([`127.0.0.1:${port}`]), hold)
  const first = request(router.port)
  await sleep(200)
  const started = Date.now()
  const second = await request(router.port)
  assert.equal(second.status, 503)
  assert.equal(second.headers['retry-after'], '5')
  assert.equal(second.text, GENERIC_UPSTREAM_BODY)
  assert.ok(Date.now() - started < 1000)
  assert.equal((await first).status, 503)
  assert.equal(hold.heldCount(), 0)
  await router.close()
})

test('a request whose connection drops after connecting is never held or replayed', async () => {
  // A connected upstream may already have read the body: dropping the
  // connection is a 502, not a hold.
  let hits = 0
  const dropping = net.createServer((socket) => {
    hits += 1
    socket.once('data', () => socket.destroy())
  })
  await new Promise((r) => dropping.listen(0, '127.0.0.1', r))
  const port = /** @type {net.AddressInfo} */ (dropping.address()).port
  const hold = createUpstreamHold({ holdMs: 5000, maxHeld: 10 })
  const router = await startRouter(tableFor([`127.0.0.1:${port}`]), hold)
  const started = Date.now()
  const res = await request(router.port, { method: 'POST', body: 'once' })
  assert.equal(res.status, 502)
  assert.equal(hits, 1)
  assert.ok(Date.now() - started < 1000, 'not held')
  assert.equal(hold.heldCount(), 0)
  dropping.close()
  await router.close()
})

test('a client that disconnects while held releases its slot', async () => {
  const port = await freePort()
  const hold = createUpstreamHold({ holdMs: 5000, maxHeld: 10 })
  const router = await startRouter(tableFor([`127.0.0.1:${port}`]), hold)
  const req = http.request({
    host: '127.0.0.1',
    port: router.port,
    path: '/',
    agent: false,
    headers: { host: 'w.example.com' },
  })
  req.on('error', () => {})
  req.end()
  await sleep(300)
  assert.equal(hold.heldCount(), 1)
  req.destroy()
  await sleep(300)
  assert.equal(hold.heldCount(), 0)
  await router.close()
})

test('a client that disconnects during a held reconnect stops the deadline work', async () => {
  const starts = []
  const hold = createUpstreamHold({ holdMs: 500, maxHeld: 10 })
  const router = await startRouter(tableFor(['refused.test:1']), hold, {
    connectTimeoutMs: 2000,
    httpRequest: firstRefusedThenHangingHttpRequest(starts),
  })
  const req = http.request({
    host: '127.0.0.1',
    port: router.port,
    path: '/',
    agent: false,
    headers: { host: 'w.example.com' },
  })
  req.on('error', () => {})
  req.end()
  await waitUntil(() => starts.length === 2)
  assert.equal(hold.heldCount(), 1)
  req.destroy()
  await waitUntil(() => hold.heldCount() === 0)
  await sleep(550)
  assert.equal(starts.length, 2, 'neither the retry nor the expiry path starts more work')
  await router.close()
})

/** Open a raw upgrade request against the router; collects the response. */
async function rawUpgrade(routerPort) {
  const client = net.connect({ host: '127.0.0.1', port: routerPort })
  await new Promise((r) => client.once('connect', r))
  const state = { received: '', closed: false }
  client.on('data', (c) => (state.received += c))
  client.on('close', () => (state.closed = true))
  client.write(
    'GET /ws HTTP/1.1\r\nhost: w.example.com\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n'
  )
  return { client, state }
}

test('a websocket upgrade is held and then tunnels', async () => {
  const port = await freePort()
  const hold = createUpstreamHold({ holdMs: 5000, maxHeld: 10 })
  const router = await startRouter(tableFor([`127.0.0.1:${port}`]), hold)
  const { client, state } = await rawUpgrade(router.port)
  await sleep(300)
  assert.equal(hold.heldCount(), 1)
  let handshakes = 0
  const upstream = net.createServer((socket) => {
    socket.once('data', () => {
      handshakes += 1
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n'
      )
      socket.on('data', (chunk) => socket.write(chunk))
    })
  })
  await new Promise((r) => upstream.listen(port, '127.0.0.1', r))
  await sleep(1200)
  assert.match(state.received, /^HTTP\/1.1 101/)
  assert.equal(handshakes, 1)
  assert.equal(hold.heldCount(), 0)
  client.write('ping')
  await sleep(100)
  assert.match(state.received, /ping$/)
  client.destroy()
  upstream.close()
  await router.close()
})

test('a websocket client that disconnects during a held reconnect stops the deadline work', async () => {
  const starts = []
  const timeouts = []
  const hold = createUpstreamHold({ holdMs: 500, maxHeld: 10 })
  const router = await startRouter(tableFor(['refused.test:1']), hold, {
    connectTimeoutMs: 2000,
    netConnect: firstRefusedThenHangingNetConnect(starts, timeouts),
  })
  const { client } = await rawUpgrade(router.port)
  await waitUntil(() => starts.length === 2)
  assert.equal(hold.heldCount(), 1)
  client.destroy()
  await waitUntil(() => hold.heldCount() === 0)
  await sleep(550)
  assert.equal(starts.length, 2, 'neither the retry nor the expiry path starts more work')
  await router.close()
})

test('websocket holding disabled keeps the immediate 502', async () => {
  const port = await freePort()
  const router = await startRouter(
    tableFor([`127.0.0.1:${port}`]),
    createUpstreamHold({ holdMs: 0, maxHeld: 1 })
  )
  const started = Date.now()
  const { state } = await rawUpgrade(router.port)
  await waitUntil(() => state.closed)
  assert.match(state.received, /^HTTP\/1.1 502 Bad Gateway\r\n/)
  assert.equal(state.received.includes('retry-after'), false)
  assert.ok(Date.now() - started < 500)
  await router.close()
})

test('the websocket hold deadline bounds the last multi-endpoint reconnect', async () => {
  const starts = []
  const timeouts = []
  const table = { current: tableFor(['refused.test:1']) }
  const hold = createUpstreamHold({ holdMs: 500, maxHeld: 10 })
  const router = await startRouter(table, hold, {
    connectTimeoutMs: 2000,
    netConnect: firstRefusedThenHangingNetConnect(starts, timeouts),
  })
  const { client, state } = await rawUpgrade(router.port)
  await waitUntil(() => hold.heldCount() === 1)
  table.current = tableFor(['hanging-one.test:2', 'hanging-two.test:2'])
  await waitUntil(() => state.received.includes('retry-after: 5'), 1500)
  assert.match(state.received, /^HTTP\/1.1 503 Service Unavailable\r\n/)
  assert.equal(starts[0], 'refused.test:1')
  assert.equal(starts.length, 2, 'no further endpoint starts once the deadline is spent')
  assert.match(starts[1], /^hanging-(one|two)\.test:2$/)
  assert.equal(timeouts.length, 2)
  assert.ok(timeouts[1] > 0)
  assert.ok(timeouts[1] < 1000, 'the connect timeout uses the remaining hold budget')
  assert.equal(hold.heldCount(), 0)
  client.destroy()
  await router.close()
})

test('a websocket hold that runs out answers 503 with Retry-After', async () => {
  const port = await freePort()
  const errors = []
  const logger = {
    log() {},
    error(...args) {
      errors.push(args.map(String).join(' '))
    },
  }
  const hold = createUpstreamHold({ holdMs: 500, maxHeld: 10 })
  const router = await startRouter(tableFor([`127.0.0.1:${port}`]), hold, { logger })
  const { state } = await rawUpgrade(router.port)
  await sleep(1000)
  assert.match(state.received, /^HTTP\/1.1 503 Service Unavailable\r\n/)
  assert.match(state.received, /retry-after: 5\r\n/)
  assert.equal(state.received.split('\r\n\r\n')[1], GENERIC_UPSTREAM_BODY)
  assert.ok(
    errors.some((line) =>
      line.includes(`websocket upstream 127.0.0.1:${port} connect failed (expired`)
    )
  )
  assert.equal(state.closed, true)
  assert.equal(hold.heldCount(), 0)
  await router.close()
})
