import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { createHash } from 'node:crypto'
import {
  createHttpHandler,
  createUpgradeHandler,
  hostKeyOf,
  forwardHeaders,
  previewAccess,
  PREVIEW_TOKEN_PARAM,
} from '../lib/proxy.mjs'
import {
  RouteIndexPoller,
  parseRouteIndex,
  resolveUpstream,
  parseEndpoint,
} from '../lib/routeIndex.mjs'

/** Raw GET with an explicit Host header — undici/fetch overrides Host from
 *  the URL, which is exactly the header this proxy exists to honor. */
function rawGet(port, path, host, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, agent: false, headers: { host, ...headers } },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            text: Buffer.concat(chunks).toString(),
            headers: res.headers,
          })
        )
      }
    )
    req.on('error', reject)
    req.end()
  })
}

/** Send a raw HTTP/1.1 request. `http.request` refuses request targets such
 *  as `//[`, so a socket is the only way to exercise them. */
function rawHttp(port, requestText) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => socket.write(requestText))
    let buffer = ''
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => {
      buffer += chunk
    })
    socket.on('close', () => resolve(buffer))
    socket.on('error', reject)
    setTimeout(() => {
      socket.destroy()
      reject(new Error('raw request timeout'))
    }, 5000).unref()
  })
}

const silentLogger = { log() {}, error() {} }

/** Spin up the router with a static table; returns {url, close}. */
async function startRouter(
  table,
  fallbackCell = 'local',
  { maxTunnels, idleTimeoutMs = 2000, logger = silentLogger } = {}
) {
  const resolve = (host) => resolveUpstream(table, host, fallbackCell)
  const server = http.createServer(createHttpHandler({ resolve, idleTimeoutMs, logger }))
  server.on(
    'upgrade',
    createUpgradeHandler({
      resolve,
      ...(maxTunnels === undefined ? {} : { maxTunnels }),
      logger,
    })
  )
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  server.unref()
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    port: server.address().port,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.()
        server.close(() => r())
      }),
  }
}

/** Upstream double recording what it received. */
async function startUpstream(handler) {
  const server = http.createServer(
    handler ??
      ((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            host: req.headers.host,
            xff: req.headers['x-forwarded-for'] ?? null,
            url: req.url,
            connection: req.headers.connection ?? null,
          })
        )
      })
  )
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  server.unref()
  return {
    port: server.address().port,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.()
        server.close(() => r())
      }),
  }
}

function tableWith(entries) {
  return {
    version: 'v1',
    loadedAt: null,
    cells: new Map(Object.entries(entries.cells)),
    routes: new Map(Object.entries(entries.routes)),
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  if (!predicate()) throw new Error('condition not reached before timeout')
}

function writeRouteIndex(res, version, etag, endpoints = ['127.0.0.1:8080']) {
  res.writeHead(200, { 'content-type': 'application/json', etag })
  res.end(
    JSON.stringify({
      data: {
        version,
        generatedAt: '2026-01-01T00:00:00Z',
        cells: [{ cellId: 'local', endpoints }],
        routes: [],
      },
    })
  )
}

let upstreams = []
before(() => {})
after(async () => {
  for (const u of upstreams) await u.close()
  upstreams = []
})

test('hostKeyOf normalizes case and strips ports', () => {
  assert.equal(hostKeyOf('Foo.Example.com'), 'foo.example.com')
  assert.equal(hostKeyOf('foo.example.com:8443'), 'foo.example.com')
  assert.equal(hostKeyOf('[::1]:8080'), '[::1]')
  assert.equal(hostKeyOf(''), '')
  assert.equal(hostKeyOf(undefined), '')
})

test('forwardHeaders strips hop-by-hop and connection nominees, appends xff', () => {
  const out = forwardHeaders(
    {
      host: 'a.example.com',
      connection: 'keep-alive, x-custom-hop',
      'x-custom-hop': 'secret',
      'x-forwarded-for': '1.1.1.1',
      'user-agent': 'test',
    },
    '2.2.2.2'
  )
  assert.equal(out.connection, undefined)
  assert.equal(out['x-custom-hop'], undefined)
  assert.equal(out['x-forwarded-for'], '1.1.1.1, 2.2.2.2')
  assert.equal(out['user-agent'], 'test')
  assert.equal(out.host, 'a.example.com')
})

test('forwardHeaders never strips trusted headers nominated by connection', () => {
  const out = forwardHeaders(
    {
      host: 'a.example.com',
      connection:
        'host, x-forwarded-for, x-forwarded-proto, x-forwarded-host, x-real-ip, cf-connecting-ip, x-openflare-trace, x-custom-hop',
      'x-forwarded-for': '1.1.1.1',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'a.example.com',
      'x-real-ip': '198.51.100.9',
      'cf-connecting-ip': '203.0.113.4',
      'x-openflare-trace': 'trace-id',
      'x-custom-hop': 'secret',
    },
    '2.2.2.2'
  )
  assert.equal(out.host, 'a.example.com')
  assert.equal(out['x-forwarded-for'], '1.1.1.1, 2.2.2.2')
  assert.equal(out['x-forwarded-proto'], 'https')
  assert.equal(out['x-forwarded-host'], 'a.example.com')
  assert.equal(out['x-real-ip'], '198.51.100.9')
  assert.equal(out['cf-connecting-ip'], '203.0.113.4')
  assert.equal(out['x-openflare-trace'], 'trace-id')
  assert.equal(out['x-custom-hop'], undefined)
})

test('parseRouteIndex validates strictly and skips unchanged versions', () => {
  const wire = {
    data: {
      version: 'abc',
      generatedAt: '2026-01-01T00:00:00Z',
      cells: [
        {
          cellId: 'local',
          endpoints: ['127.0.0.1:8080', 'Edge-Host.example.com:443', '[fd00::1]:8080'],
        },
      ],
      routes: [{ hostname: 'a.example.com', cellId: 'local', workerId: 't:a' }],
    },
  }
  const table = parseRouteIndex(wire)
  assert.equal(table.cells.get('local')[0], '127.0.0.1:8080')
  assert.equal(table.routes.get('a.example.com'), 'local')
  assert.equal(parseRouteIndex(wire, 'abc'), null)
  assert.throws(() => parseRouteIndex({ data: { version: 'x' } }))
  assert.throws(() => parseRouteIndex({ data: { version: 'x', cells: [{}], routes: [] } }))
  assert.throws(() =>
    parseRouteIndex({ data: { version: 'x', cells: [], routes: [{ hostname: 1, cellId: 'a' }] } })
  )
  for (const endpoint of [
    'cell:abc',
    'cell:0',
    'cell:99999',
    ':80',
    'http://cell:80',
    'user@cell:80',
    'cell:80/path',
    'white space:80',
    '::1:8080',
    '[12345::]:80',
    '[fd00::1]x:80',
  ]) {
    assert.throws(
      () =>
        parseRouteIndex({
          data: {
            version: 'x',
            cells: [{ cellId: 'local', endpoints: [endpoint] }],
            routes: [],
          },
        }),
      /valid host:port/
    )
  }
})

test('route-index poller revalidates with the current ETag and accepts 304', async () => {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push({ 'if-none-match': req.headers['if-none-match'] })
    if (req.headers['if-none-match'] === '"route-index-epoch-a:plane_cells=1"') {
      res.writeHead(304, { etag: '"route-index-epoch-a:plane_cells=1"' })
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      etag: '"route-index-epoch-a:plane_cells=1"',
    })
    res.end(
      JSON.stringify({
        data: {
          version: 'abc',
          generatedAt: '2026-01-01T00:00:00Z',
          cells: [{ cellId: 'local', endpoints: ['127.0.0.1:8080'] }],
          routes: [],
        },
      })
    )
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const poller = new RouteIndexPoller({
    planeUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'e'.repeat(32),
    logger: { log() {}, error() {} },
  })
  try {
    await poller.tick()
    assert.equal(poller.current().version, 'abc')
    assert.equal(requests[0]['if-none-match'], undefined)

    poller.consecutiveFailures = 2
    await poller.tick()
    assert.equal(requests[1]['if-none-match'], '"route-index-epoch-a:plane_cells=1"')
    assert.equal(poller.current().version, 'abc')
    assert.equal(poller.consecutiveFailures, 0)
  } finally {
    poller.stop()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('route-index poller remembers a newer ETag when the content is unchanged', async () => {
  const rev1 = '"route-index-epoch-a:plane_cells=1"'
  const rev2 = '"route-index-epoch-a:plane_cells=2"'
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push({ 'if-none-match': req.headers['if-none-match'] })
    if (req.headers['if-none-match'] === rev2) {
      res.writeHead(304, { etag: rev2 })
      res.end()
      return
    }
    writeRouteIndex(res, 'same-content', requests.length === 1 ? rev1 : rev2)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const poller = new RouteIndexPoller({
    planeUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'e'.repeat(32),
    logger: { log() {}, error() {} },
  })
  try {
    await poller.tick()
    assert.equal(poller.current().version, 'same-content')
    await poller.tick()
    assert.equal(poller.current().version, 'same-content')
    await poller.tick()
    assert.equal(requests[1]['if-none-match'], rev1)
    assert.equal(requests[2]['if-none-match'], rev2)
  } finally {
    poller.stop()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('route-index poller coalesces overlapping ticks into one fetch', async () => {
  let requests = 0
  let releaseFirst = () => {}
  const firstResponse = new Promise((resolve) => {
    releaseFirst = resolve
  })
  const server = http.createServer((req, res) => {
    requests += 1
    if (requests === 1) {
      firstResponse.then(() => writeRouteIndex(res, 'v1', '"route-index-epoch-a:plane_cells=1"'))
      return
    }
    writeRouteIndex(res, 'v1', '"route-index-epoch-a:plane_cells=1"')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const poller = new RouteIndexPoller({
    planeUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'e'.repeat(32),
    logger: { log() {}, error() {} },
  })
  try {
    const first = poller.tick()
    const second = poller.tick()
    assert.strictEqual(second, first)
    await waitUntil(() => requests === 1)
    await sleep(30)
    assert.equal(requests, 1)
    releaseFirst()
    await Promise.all([first, second])
    assert.equal(poller.current().version, 'v1')
  } finally {
    releaseFirst()
    poller.stop()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('route-index polling schedules the next poll only after a slow poll settles', async () => {
  let requests = 0
  let releaseFirst = () => {}
  const firstResponse = new Promise((resolve) => {
    releaseFirst = resolve
  })
  const server = http.createServer((req, res) => {
    requests += 1
    if (requests === 1) {
      firstResponse.then(() => writeRouteIndex(res, 'v1', '"route-index-epoch-a:plane_cells=1"'))
      return
    }
    writeRouteIndex(res, 'v1', '"route-index-epoch-a:plane_cells=1"')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const poller = new RouteIndexPoller({
    planeUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'e'.repeat(32),
    intervalMs: 25,
    logger: { log() {}, error() {} },
  })
  try {
    const first = poller.start()
    await waitUntil(() => requests === 1)
    await sleep(100)
    assert.equal(requests, 1, 'a slow fetch must not overlap with later polls')
    releaseFirst()
    await first
    await waitUntil(() => requests >= 2, 5000)
  } finally {
    releaseFirst()
    poller.stop()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('route-index poller keeps the incumbent table when a response is older', async () => {
  const responses = [
    { version: 'new-table', etag: '"route-index-epoch-a:plane_cells=2"' },
    { version: 'old-table', etag: '"route-index-epoch-a:plane_cells=1"' },
  ]
  let requests = 0
  const server = http.createServer((req, res) => {
    const response = responses[Math.min(requests, responses.length - 1)]
    requests += 1
    writeRouteIndex(res, response.version, response.etag)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const poller = new RouteIndexPoller({
    planeUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'e'.repeat(32),
    logger: { log() {}, error() {} },
  })
  try {
    await poller.tick()
    assert.equal(poller.current().version, 'new-table')
    const etag = poller.etag
    await poller.tick()
    assert.equal(poller.current().version, 'new-table')
    assert.equal(poller.etag, etag)
    assert.equal(requests, 2)
  } finally {
    poller.stop()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('route-index poller keeps the incumbent table when an endpoint is malformed', async () => {
  let requests = 0
  const server = http.createServer((req, res) => {
    requests += 1
    if (requests === 1) {
      writeRouteIndex(res, 'good-table', '"route-index-epoch-a:plane_cells=1"')
      return
    }
    writeRouteIndex(res, 'bad-table', '"route-index-epoch-a:plane_cells=2"', ['127.0.0.1:99999'])
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const poller = new RouteIndexPoller({
    planeUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'e'.repeat(32),
    logger: { log() {}, error() {} },
  })
  try {
    await poller.tick()
    assert.equal(poller.current().version, 'good-table')
    const etag = poller.etag
    await poller.tick()
    assert.equal(poller.current().version, 'good-table')
    assert.equal(poller.etag, etag)
    assert.equal(poller.consecutiveFailures, 1)
  } finally {
    poller.stop()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('route-index poller rejects a response without a structured revision ETag', async () => {
  const server = http.createServer((req, res) => {
    writeRouteIndex(res, 'unrevisioned', '"route-index-7"')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const poller = new RouteIndexPoller({
    planeUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'e'.repeat(32),
    logger: { log() {}, error() {} },
  })
  try {
    await poller.tick()
    assert.equal(poller.current().version, null)
    assert.equal(poller.etag, null)
    assert.equal(poller.consecutiveFailures, 1)
  } finally {
    poller.stop()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

function routeIndexJson(version) {
  return JSON.stringify({
    data: {
      version,
      generatedAt: '2026-01-01T00:00:00Z',
      cells: [{ cellId: 'local', endpoints: ['127.0.0.1:8080'] }],
      routes: [],
    },
  })
}

test('route-index poller rejects an oversized content-length and keeps the incumbent table', async () => {
  const good = routeIndexJson('good-table')
  const cap = Buffer.byteLength(good)
  const oversized = routeIndexJson('huge-table') + ' '.repeat(cap)
  let requests = 0
  const server = http.createServer((req, res) => {
    requests += 1
    if (requests === 1) {
      res.writeHead(200, {
        'content-type': 'application/json',
        etag: '"route-index-epoch-a:plane_cells=1"',
      })
      res.end(good)
      return
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      etag: '"route-index-epoch-a:plane_cells=2"',
      'content-length': String(Buffer.byteLength(oversized)),
    })
    res.end(oversized)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const errors = []
  const poller = new RouteIndexPoller({
    planeUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'e'.repeat(32),
    maxResponseBytes: cap,
    logger: { log() {}, error: (line) => errors.push(line) },
  })
  try {
    await poller.tick()
    assert.equal(poller.current().version, 'good-table')
    assert.equal(poller.consecutiveFailures, 0)
    const etag = poller.etag

    await poller.tick()
    assert.equal(poller.current().version, 'good-table')
    assert.equal(poller.etag, etag)
    assert.equal(poller.consecutiveFailures, 1)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /route-index poll failed \(1x\): .*exceeds/)
  } finally {
    poller.stop()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('route-index poller stops reading an oversized chunked body past the cap', async () => {
  const good = routeIndexJson('good-table')
  const cap = Buffer.byteLength(good)
  const prefix = routeIndexJson('huge-table')
  let requests = 0
  let oversizedWrites = 0
  let oversizedClosed
  const closed = new Promise((resolve) => {
    oversizedClosed = resolve
  })
  const server = http.createServer((req, res) => {
    requests += 1
    if (requests === 1) {
      writeRouteIndex(res, 'good-table', '"route-index-epoch-a:plane_cells=1"')
      return
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      etag: '"route-index-epoch-a:plane_cells=2"',
    })
    res.write(prefix)
    const timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer)
        return
      }
      oversizedWrites += 1
      res.write(' '.repeat(4096))
    }, 1)
    res.on('close', () => {
      clearInterval(timer)
      oversizedClosed()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const errors = []
  const poller = new RouteIndexPoller({
    planeUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'e'.repeat(32),
    maxResponseBytes: cap,
    logger: { log() {}, error: (line) => errors.push(line) },
  })
  try {
    await poller.tick()
    assert.equal(poller.current().version, 'good-table')
    await poller.tick()
    assert.equal(poller.current().version, 'good-table')
    assert.equal(poller.etag, '"route-index-epoch-a:plane_cells=1"')
    assert.equal(poller.consecutiveFailures, 1)
    assert.match(errors[0], /exceeds/)
    await closed
    assert.ok(oversizedWrites < 1000, 'the oversized stream was cancelled early')
  } finally {
    poller.stop()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('parseEndpoint handles v4, dns and bracketed v6', () => {
  assert.deepEqual(parseEndpoint('10.0.0.1:8080'), { host: '10.0.0.1', port: 8080 })
  assert.deepEqual(parseEndpoint('edge.example.com:443'), { host: 'edge.example.com', port: 443 })
  assert.deepEqual(parseEndpoint('[fd00::1]:8080'), { host: 'fd00::1', port: 8080 })
})

test('resolveUpstream distinguishes routed, unwired and fallback', () => {
  const table = tableWith({
    cells: { local: ['127.0.0.1:1'], edge: [], far: ['10.0.0.9:80'] },
    routes: { 'a.example.com': 'far', 'b.example.com': 'edge' },
  })
  assert.equal(resolveUpstream(table, 'a.example.com', 'local').kind, 'routed')
  assert.equal(resolveUpstream(table, 'b.example.com', 'local').kind, 'unwired')
  assert.equal(resolveUpstream(table, 'unknown.example.com', 'local').kind, 'fallback')
  const empty = tableWith({ cells: {}, routes: {} })
  assert.equal(resolveUpstream(empty, 'x.example.com', 'local').kind, 'no-fallback')
})

test('proxies HTTP preserving host and appending xff', async () => {
  const upstream = await startUpstream()
  upstreams.push(upstream)
  const router = await startRouter(
    tableWith({
      cells: { local: [`127.0.0.1:${upstream.port}`] },
      routes: { 'w.example.com': 'local' },
    })
  )
  const res = await rawGet(router.port, '/some/path?q=1', 'w.example.com', {
    'x-forwarded-for': '203.0.113.7',
  })
  assert.equal(res.status, 200)
  const echo = JSON.parse(res.text)
  assert.equal(echo.host, 'w.example.com')
  assert.equal(echo.url, '/some/path?q=1')
  assert.match(echo.xff, /^203\.0\.113\.7, /)
  await router.close()
})

test('trusted headers survive connection nomination through the proxy', async () => {
  const seen = []
  const upstream = await startUpstream((req, res) => {
    seen.push({
      host: req.headers.host,
      realIp: req.headers['x-real-ip'] ?? null,
      proto: req.headers['x-forwarded-proto'] ?? null,
    })
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  const router = await startRouter(
    tableWith({
      cells: { local: [`127.0.0.1:${upstream.port}`] },
      routes: { 'trusted.example.com': 'local' },
    })
  )
  try {
    const res = await rawGet(router.port, '/', 'trusted.example.com', {
      connection: 'host, x-real-ip, x-forwarded-proto',
      'x-real-ip': '198.51.100.9',
      'x-forwarded-proto': 'https',
    })
    assert.equal(res.status, 200)
    assert.deepEqual(seen, [
      {
        host: 'trusted.example.com',
        realIp: '198.51.100.9',
        proto: 'https',
      },
    ])
  } finally {
    await router.close()
    await upstream.close()
  }
})

test('unknown host falls back to the fallback cell', async () => {
  const upstream = await startUpstream()
  upstreams.push(upstream)
  const router = await startRouter(
    tableWith({ cells: { local: [`127.0.0.1:${upstream.port}`] }, routes: {} })
  )
  const res = await rawGet(router.port, '/', 'missing.example.com')
  assert.equal(res.status, 200)
  const echo = JSON.parse(res.text)
  assert.equal(echo.host, 'missing.example.com')
  await router.close()
})

test('unwired cell and dead upstream return generic errors and log the topology', async () => {
  const errors = []
  const logger = {
    log() {},
    error(...args) {
      errors.push(args.map(String).join(' '))
    },
  }
  const router = await startRouter(
    tableWith({
      cells: { edge: [], dead: ['127.0.0.1:1'], local: ['127.0.0.1:1'] },
      routes: { 'unwired.example.com': 'edge', 'dead.example.com': 'dead' },
    }),
    'local',
    { logger }
  )
  const unwired = await rawGet(router.port, '/', 'unwired.example.com')
  assert.equal(unwired.status, 503)
  assert.equal(unwired.text, 'cell-router: no endpoint registered for this host\n')
  assert.doesNotMatch(unwired.text, /\bedge\b/)
  assert.ok(errors.includes('[cell-router] cell "edge" has no edge endpoint'))
  const dead = await rawGet(router.port, '/', 'dead.example.com')
  assert.equal(dead.status, 502)
  assert.equal(dead.text, 'cell-router: upstream unavailable\n')
  assert.doesNotMatch(dead.text, /127\.0\.0\.1/)
  assert.ok(
    errors.some((line) => line.includes('http upstream 127.0.0.1:1 connect failed (disabled)'))
  )
  await router.close()
})

test('upstream idle timeout returns a generic 504 and logs the endpoint', async () => {
  const hanging = await startUpstream(() => {})
  const errors = []
  const logger = {
    log() {},
    error(...args) {
      errors.push(args.map(String).join(' '))
    },
  }
  const router = await startRouter(
    tableWith({
      cells: { local: [`127.0.0.1:${hanging.port}`] },
      routes: { 'slow.example.com': 'local' },
    }),
    'local',
    { idleTimeoutMs: 200, logger }
  )
  try {
    const res = await rawGet(router.port, '/', 'slow.example.com')
    assert.equal(res.status, 504)
    assert.equal(res.text, 'cell-router: upstream unavailable\n')
    assert.doesNotMatch(res.text, /127\.0\.0\.1/)
    assert.ok(
      errors.some((line) => line.includes(`http upstream 127.0.0.1:${hanging.port} idle timeout`))
    )
  } finally {
    await router.close()
    await hanging.close()
  }
})

test('request bodies stream through unchanged', async () => {
  const upstream = await startUpstream((req, res) => {
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
    })
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(`bytes=${bytes}`)
    })
  })
  upstreams.push(upstream)
  const router = await startRouter(
    tableWith({
      cells: { local: [`127.0.0.1:${upstream.port}`] },
      routes: { 'w.example.com': 'local' },
    })
  )
  const payload = 'x'.repeat(256 * 1024)
  const res = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: router.port,
        path: '/upload',
        method: 'POST',
        agent: false,
        headers: { host: 'w.example.com', 'content-type': 'application/octet-stream' },
      },
      (r) => {
        const chunks = []
        r.on('data', (c) => chunks.push(c))
        r.on('end', () => resolve(Buffer.concat(chunks).toString()))
      }
    )
    req.on('error', reject)
    req.end(payload)
  })
  assert.equal(res, `bytes=${payload.length}`)
  await router.close()
})

test('websocket upgrade tunnels bidirectionally', async () => {
  // Raw upstream double: complete the WS handshake then echo any frame
  // payload back. This exercises the raw TCP pipe, not WS semantics.
  const wsUpstream = net.createServer((socket) => {
    let upgraded = false
    socket.on('data', (chunk) => {
      if (!upgraded) {
        upgraded = true
        assert.match(chunk.toString('latin1'), /^GET \/ws HTTP\/1\.1/i)
        assert.match(chunk.toString('latin1'), /upgrade: websocket/i)
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n'
        )
      } else {
        socket.write(chunk) // echo frames verbatim
      }
    })
  })
  await new Promise((r) => wsUpstream.listen(0, '127.0.0.1', r))
  wsUpstream.unref()
  upstreams.push({
    close: () =>
      new Promise((r) => {
        wsUpstream.closeAllConnections?.()
        wsUpstream.close(() => r())
      }),
  })

  const router = await startRouter(
    tableWith({
      cells: { local: [`127.0.0.1:${wsUpstream.address().port}`] },
      routes: { 'ws.example.com': 'local' },
    })
  )
  const result = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: router.port }, () => {
      socket.write(
        'GET /ws HTTP/1.1\r\nhost: ws.example.com\r\nconnection: upgrade\r\nupgrade: websocket\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n\r\n'
      )
    })
    let buffer = Buffer.alloc(0)
    let handshakeDone = false
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (!handshakeDone && buffer.includes('\r\n\r\n')) {
        handshakeDone = true
        assert.match(buffer.toString('latin1'), /101 Switching Protocols/)
        socket.write(Buffer.from([0x81, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f])) // "hello" text frame
        buffer = Buffer.alloc(0)
      } else if (handshakeDone && buffer.length >= 7) {
        socket.destroy()
        resolve(buffer.subarray(2).toString())
      }
    })
    socket.on('error', reject)
    setTimeout(() => reject(new Error('ws tunnel timeout')), 5000)
  })
  assert.equal(result, 'hello')
  await router.close()
})

test('concurrent websocket tunnels are capped and refused before upstream connect', async () => {
  // #988: idle tunnels are legitimate for hibernated workers, so liveness is
  // never policed. Each tunnel still pins two file descriptors, and an
  // unauthenticated client could otherwise open them without limit through
  // the fallback cell. Past the cap a new upgrade must be refused before the
  // router allocates an upstream socket; established tunnels keep working,
  // and closing one hands its slot back.
  let upstreamConnections = 0
  const wsUpstream = net.createServer((socket) => {
    upstreamConnections += 1
    socket.once('data', () => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n'
      )
    })
  })
  await new Promise((r) => wsUpstream.listen(0, '127.0.0.1', r))
  wsUpstream.unref()
  upstreams.push({
    close: () =>
      new Promise((r) => {
        wsUpstream.closeAllConnections?.()
        wsUpstream.close(() => r())
      }),
  })

  const router = await startRouter(
    tableWith({
      cells: { local: [`127.0.0.1:${wsUpstream.address().port}`] },
      routes: { 'ws.example.com': 'local' },
    }),
    'local',
    { maxTunnels: 1 }
  )

  const openTunnel = () =>
    new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: router.port }, () => {
        socket.write(
          'GET /ws HTTP/1.1\r\nhost: ws.example.com\r\nconnection: upgrade\r\nupgrade: websocket\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n\r\n'
        )
      })
      let buffer = ''
      socket.setEncoding('latin1')
      socket.on('data', (chunk) => {
        buffer += chunk
        if (buffer.includes('\r\n\r\n')) {
          socket.removeAllListeners('data')
          resolve({ socket, status: buffer.split('\r\n')[0] })
        }
      })
      socket.on('error', reject)
      setTimeout(() => reject(new Error('upgrade timeout')), 5000).unref()
    })

  const first = await openTunnel()
  try {
    assert.match(first.status, /^HTTP\/1\.1 101 /)
    assert.equal(upstreamConnections, 1)

    const second = await openTunnel()
    assert.match(second.status, /^HTTP\/1\.1 503 /)
    // Give a leaked connect a chance to appear before asserting it never ran.
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(upstreamConnections, 1, 'refusal happens before the upstream connect')
    assert.equal(first.socket.destroyed, false, 'the established tunnel survives the refusal')
    second.socket.destroy()

    first.socket.destroy()

    // Retry briefly: the server-side close event that frees the slot may
    // arrive just after the client observes its own close.
    let third
    for (let attempt = 0; attempt < 100; attempt += 1) {
      third = await openTunnel()
      if (/^HTTP\/1\.1 101 /.test(third.status)) break
      third.socket.destroy()
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.match(third.status, /^HTTP\/1\.1 101 /, 'a closed tunnel hands its slot back')
    third.socket.destroy()
  } finally {
    first.socket.destroy()
    await router.close()
  }
})

test('unroutable websocket upgrade receives the 503 response bytes, not a bare reset', async () => {
  // Regression: the error answer used to be socket.write() + immediate
  // socket.destroy(), which can discard the not-yet-flushed response —
  // clients then saw a connection reset with zero diagnostic content.
  const router = await startRouter(tableWith({ cells: {}, routes: {} }), 'missing-fallback')
  const response = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: router.port }, () => {
      socket.write(
        'GET /ws HTTP/1.1\r\nhost: nowhere.example.com\r\nconnection: upgrade\r\nupgrade: websocket\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n\r\n'
      )
    })
    const chunks = []
    socket.on('data', (c) => chunks.push(c))
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')))
    socket.on('error', reject)
    setTimeout(() => reject(new Error('unroutable upgrade timeout')), 5000)
  })
  assert.match(response, /^HTTP\/1\.1 503 Service Unavailable/)
  assert.match(response, /cell-router: no upstream for websocket/)
  await router.close()
})

test('an unwired websocket upgrade logs its cell id without exposing it', async () => {
  const errors = []
  const logger = {
    log() {},
    error(...args) {
      errors.push(args.map(String).join(' '))
    },
  }
  const router = await startRouter(
    tableWith({
      cells: { edge: [], local: ['127.0.0.1:1'] },
      routes: { 'unwired-ws.example.com': 'edge' },
    }),
    'local',
    { logger }
  )
  const response = await rawUpgrade(router.port, 'unwired-ws.example.com')
  assert.match(response, /^HTTP\/1\.1 503 Service Unavailable/)
  assert.equal(response.split('\r\n\r\n')[1], 'cell-router: no upstream for websocket\n')
  assert.doesNotMatch(response, /\bedge\b/)
  assert.ok(errors.includes('[cell-router] cell "edge" has no edge endpoint'))
  await router.close()
})

test('resolveUpstream rotates multiple endpoints and exposes the failover order', () => {
  const table = tableWith({
    cells: { rr: ['10.0.0.1:80', '10.0.0.2:80'], local: ['127.0.0.1:1'] },
    routes: { 'rr.example.com': 'rr' },
  })
  const first = resolveUpstream(table, 'rr.example.com', 'local')
  const second = resolveUpstream(table, 'rr.example.com', 'local')
  assert.deepEqual(
    first.endpoints.map((e) => e.host),
    ['10.0.0.1', '10.0.0.2']
  )
  assert.deepEqual(
    second.endpoints.map((e) => e.host),
    ['10.0.0.2', '10.0.0.1']
  )
})

test('idempotent HTTP requests fail over to the next endpoint on connect errors', async () => {
  const upstream = await startUpstream()
  upstreams.push(upstream)
  const router = await startRouter(
    tableWith({
      cells: { fo: ['127.0.0.1:1', `127.0.0.1:${upstream.port}`] },
      routes: { 'failover.example.com': 'fo' },
    })
  )
  const res = await rawGet(router.port, '/', 'failover.example.com')
  assert.equal(res.status, 200)
  await router.close()
})

test('HTTP failover contains a malformed endpoint reached from an async retry', async () => {
  const upstream = await startUpstream()
  upstreams.push(upstream)
  const router = await startRouter(
    tableWith({
      cells: {
        'fo-malformed-http': ['127.0.0.1:1', '127.0.0.1:99999', `127.0.0.1:${upstream.port}`],
      },
      routes: { 'malformed-failover.example.com': 'fo-malformed-http' },
    })
  )
  const res = await rawGet(router.port, '/', 'malformed-failover.example.com')
  assert.equal(res.status, 200)
  await router.close()
})

test('upstream HTTP connections are reused through the shared keep-alive agent', async () => {
  const remotePorts = []
  const upstreamServer = http.createServer((req, res) => {
    remotePorts.push(req.socket.remotePort)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r))
  upstreamServer.unref()
  upstreams.push({
    close: () =>
      new Promise((r) => {
        upstreamServer.closeAllConnections?.()
        upstreamServer.close(() => r())
      }),
  })
  const table = tableWith({
    cells: { ka: [`127.0.0.1:${upstreamServer.address().port}`] },
    routes: { 'ka.example.com': 'ka' },
  })
  const router = await startRouter(table)
  assert.equal((await rawGet(router.port, '/', 'ka.example.com')).status, 200)
  assert.equal((await rawGet(router.port, '/', 'ka.example.com')).status, 200)
  assert.equal(remotePorts.length, 2)
  assert.equal(remotePorts[0], remotePorts[1])
  await router.close()
})

/** POST `payload` through the router and resolve with the status code. */
function rawPost(routerPort, host, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: routerPort,
        path: '/submit',
        method: 'POST',
        agent: false,
        headers: { host, 'content-type': 'text/plain' },
      },
      (r) => {
        r.resume()
        r.on('end', () => resolve(r.statusCode))
      }
    )
    req.on('error', reject)
    req.end(payload)
  })
}

test('requests with a body fail over only while nothing was sent', async () => {
  const bodies = []
  const upstream = await startUpstream((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      bodies.push(body)
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    })
  })
  upstreams.push(upstream)
  const router = await startRouter(
    tableWith({
      // A cell id of its own: endpoint rotation cursors are kept per cell id,
      // so the dead endpoint is guaranteed to be tried first.
      cells: { 'fo-body': ['127.0.0.1:1', `127.0.0.1:${upstream.port}`] },
      routes: { 'post-failover.example.com': 'fo-body' },
    })
  )
  // A refused connect sent nothing: the body is not read before the
  // upstream socket connects, so moving to the next endpoint delivers it
  // exactly once.
  assert.equal(await rawPost(router.port, 'post-failover.example.com', 'payload'), 200)
  assert.deepEqual(bodies, ['payload'])
  await router.close()
})

test('requests with a body are never replayed once the upstream connected', async () => {
  // The first endpoint accepts the connection, reads, then drops it: it may
  // have processed the body, so the request must not reach the second one.
  let dropped = 0
  const dropping = net.createServer((socket) => {
    socket.once('data', () => {
      dropped += 1
      socket.destroy()
    })
  })
  await new Promise((r) => dropping.listen(0, '127.0.0.1', r))
  dropping.unref()
  let received = 0
  const upstream = await startUpstream((req, res) => {
    received += 1
    req.resume()
    req.on('end', () => res.end('ok'))
  })
  upstreams.push(upstream)
  const router = await startRouter(
    tableWith({
      cells: {
        'fo-body-drop': [`127.0.0.1:${dropping.address().port}`, `127.0.0.1:${upstream.port}`],
      },
      routes: { 'post-drop.example.com': 'fo-body-drop' },
    })
  )
  assert.equal(await rawPost(router.port, 'post-drop.example.com', 'payload'), 502)
  assert.equal(dropped, 1)
  assert.equal(received, 0)
  await router.close()
  await new Promise((r) => dropping.close(() => r(undefined)))
})

test('an idempotent request retries once when its pooled socket was closed upstream', async () => {
  // The upstream accepts keep-alive, then kills any connection the moment a
  // second request arrives on it: exactly what a router sees when a pooled
  // socket outlived the upstream's keep-alive window.
  const seen = new Set()
  let requests = 0
  const upstreamServer = http.createServer((req, res) => {
    requests += 1
    if (seen.has(req.socket)) {
      req.socket.destroy()
      return
    }
    seen.add(req.socket)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r))
  upstreamServer.unref()
  upstreams.push({
    close: () =>
      new Promise((r) => {
        upstreamServer.closeAllConnections?.()
        upstreamServer.close(() => r())
      }),
  })
  const router = await startRouter(
    tableWith({
      cells: { stale: [`127.0.0.1:${upstreamServer.address().port}`] },
      routes: { 'stale.example.com': 'stale' },
    })
  )
  assert.equal((await rawGet(router.port, '/', 'stale.example.com')).status, 200)
  const second = await rawGet(router.port, '/', 'stale.example.com')
  assert.equal(second.status, 200)
  assert.equal(requests, 3)
  await router.close()
})

function rawUpgrade(port, host, path = '/ws') {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nhost: ${host}\r\nconnection: upgrade\r\nupgrade: websocket\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n\r\n`
      )
    })
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd >= 0 && buffer.subarray(0, headerEnd).toString('latin1').includes(' 101 ')) {
        socket.destroy()
        resolve(buffer.toString('latin1'))
      }
    })
    socket.on('close', () => resolve(buffer.toString('latin1')))
    socket.on('error', reject)
    setTimeout(() => reject(new Error('upgrade timeout')), 5000)
  })
}

test('websocket upgrades fail over to the next endpoint before connecting', async () => {
  const wsUpstream = net.createServer((socket) => {
    socket.once('data', () =>
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n'
      )
    )
  })
  await new Promise((r) => wsUpstream.listen(0, '127.0.0.1', r))
  wsUpstream.unref()
  upstreams.push({ close: () => new Promise((r) => wsUpstream.close(() => r())) })
  const router = await startRouter(
    tableWith({
      cells: {
        wsfo: ['127.0.0.1:1', `127.0.0.1:${wsUpstream.address().port}`],
        wsdead: ['127.0.0.1:1'],
      },
      routes: { 'wsfo.example.com': 'wsfo', 'wsdead.example.com': 'wsdead' },
    })
  )
  assert.match(await rawUpgrade(router.port, 'wsfo.example.com'), /^HTTP\/1\.1 101 /)
  const dead = await rawUpgrade(router.port, 'wsdead.example.com')
  assert.match(dead, /^HTTP\/1\.1 502 Bad Gateway/)
  assert.match(dead, /upstream websocket unreachable/)
  await router.close()
})

const PREVIEW_TOKEN = 'preview-token-abc'
const PREVIEW_SHA = createHash('sha256').update(PREVIEW_TOKEN).digest('hex')

test('websocket failover contains a malformed endpoint reached from an async retry', async () => {
  const wsUpstream = net.createServer((socket) => {
    socket.once('data', () =>
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n'
      )
    )
  })
  await new Promise((r) => wsUpstream.listen(0, '127.0.0.1', r))
  wsUpstream.unref()
  upstreams.push({ close: () => new Promise((r) => wsUpstream.close(() => r())) })
  const router = await startRouter(
    tableWith({
      cells: {
        'fo-malformed-ws': [
          '127.0.0.1:1',
          '127.0.0.1:99999',
          `127.0.0.1:${wsUpstream.address().port}`,
        ],
      },
      routes: { 'malformed-ws.example.com': 'fo-malformed-ws' },
    })
  )
  assert.match(await rawUpgrade(router.port, 'malformed-ws.example.com'), /^HTTP\/1\.1 101 /)
  await router.close()
})

test('parseRouteIndex carries preview access policies and rejects malformed ones', () => {
  const wire = (access) => ({
    data: {
      version: 'p1',
      cells: [{ cellId: 'local', endpoints: ['127.0.0.1:8080'] }],
      routes: [{ hostname: 'pr-1--app.preview.test', cellId: 'local', access }],
    },
  })
  const table = parseRouteIndex(wire({ mode: 'token', tokenSha256: PREVIEW_SHA }))
  assert.equal(table.access.get('pr-1--app.preview.test'), PREVIEW_SHA)
  const resolved = resolveUpstream(table, 'pr-1--app.preview.test', 'local')
  assert.equal(resolved.kind, 'routed')
  assert.equal(resolved.tokenSha256, PREVIEW_SHA)
  assert.throws(() => parseRouteIndex(wire({ mode: 'open' })))
  assert.throws(() => parseRouteIndex(wire({ mode: 'token', tokenSha256: 'nope' })))
})

test('an unrouted preview host is denied instead of falling back', () => {
  const table = tableWith({ cells: { local: ['127.0.0.1:1'] }, routes: {} })
  assert.equal(resolveUpstream(table, 'pr-7--app.preview.test', 'local').kind, 'denied')
  assert.equal(resolveUpstream(table, 'vp-v2-abcd1234-app.preview.test', 'local').kind, 'denied')
  assert.notEqual(resolveUpstream(table, 'app.preview.test', 'local').kind, 'denied')
})

test('token-protected previews: 401 without token, redirect+cookie with it, token stripped upstream', async () => {
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        cookie: req.headers.cookie ?? null,
        header: req.headers['x-openflare-preview-token'] ?? null,
        url: req.url,
      })
    )
  })
  const table = tableWith({
    cells: { local: [`127.0.0.1:${upstream.port}`] },
    routes: { 'pr-1--app.preview.test': 'local', 'open.preview.test': 'local' },
  })
  table.access = new Map([['pr-1--app.preview.test', PREVIEW_SHA]])
  const router = await startRouter(table)
  const host = 'pr-1--app.preview.test'
  try {
    assert.equal((await rawGet(router.port, '/', host)).status, 401)
    assert.equal(
      (await rawGet(router.port, '/', host, { cookie: `${PREVIEW_TOKEN_PARAM}=wrong` })).status,
      401
    )
    assert.equal((await rawGet(router.port, `/?${PREVIEW_TOKEN_PARAM}=wrong`, host)).status, 401)

    const redirect = await rawGet(
      router.port,
      `/docs?a=1&${PREVIEW_TOKEN_PARAM}=${PREVIEW_TOKEN}`,
      host
    )
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.location, '/docs?a=1')

    const normalized = await rawHttp(
      router.port,
      `GET /.//evil.com?a=1&${PREVIEW_TOKEN_PARAM}=${PREVIEW_TOKEN} HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n\r\n`
    )
    assert.match(normalized, /^HTTP\/1\.1 302 /)
    assert.match(normalized, /\r\nlocation: \/evil\.com\?a=1\r\n/i)

    const setCookie = String(redirect.headers['set-cookie'])
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /Secure/)

    const viaCookie = await rawGet(router.port, '/docs', host, {
      cookie: `theme=dark; ${PREVIEW_TOKEN_PARAM}=${PREVIEW_TOKEN}`,
    })
    assert.equal(viaCookie.status, 200)
    assert.equal(JSON.parse(viaCookie.text).cookie, 'theme=dark')

    const viaHeader = await rawGet(router.port, '/', host, {
      'x-openflare-preview-token': PREVIEW_TOKEN,
    })
    assert.equal(viaHeader.status, 200)
    assert.equal(JSON.parse(viaHeader.text).header, null)

    // An unprotected route is unaffected.
    assert.equal((await rawGet(router.port, '/', 'open.preview.test')).status, 200)
    // A preview host missing from the index never reaches the fallback cell.
    assert.equal((await rawGet(router.port, '/', 'pr-2--app.preview.test')).status, 404)
  } finally {
    await router.close()
    await upstream.close()
  }
})

test('a malformed request target is refused before routing and never crashes the router', async () => {
  const hits = []
  const upstream = await startUpstream((req, res) => {
    hits.push(req.url)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  const table = tableWith({
    cells: { local: [`127.0.0.1:${upstream.port}`] },
    routes: { 'pr-1--app.preview.test': 'local', 'app.preview.test': 'local' },
  })
  table.access = new Map([['pr-1--app.preview.test', PREVIEW_SHA]])
  const router = await startRouter(table)
  try {
    const protectedHost = await rawHttp(
      router.port,
      'GET //[ HTTP/1.1\r\nhost: pr-1--app.preview.test\r\nconnection: close\r\n\r\n'
    )
    assert.match(protectedHost, /^HTTP\/1\.1 400 /)
    assert.match(protectedHost, /malformed request target/)

    // An unprotected host gets the same bounded refusal instead of being
    // forwarded upstream with a target the upstream cannot parse either.
    const openHost = await rawHttp(
      router.port,
      'GET //[ HTTP/1.1\r\nhost: app.preview.test\r\nconnection: close\r\n\r\n'
    )
    assert.match(openHost, /^HTTP\/1\.1 400 /)

    const upgrade = await rawUpgrade(router.port, 'pr-1--app.preview.test', '//[')
    assert.match(upgrade, /^HTTP\/1\.1 400 /)
    assert.match(upgrade, /malformed request target/)

    // Nothing reached the cell.
    assert.deepEqual(hits, [])

    // The router is still alive and serving after every malformed request.
    const ok = await rawGet(router.port, '/', 'pr-1--app.preview.test', {
      'x-openflare-preview-token': PREVIEW_TOKEN,
    })
    assert.equal(ok.status, 200)
  } finally {
    await router.close()
    await upstream.close()
  }
})

test('non-origin-form request targets are refused before routing or tunneling', async () => {
  const hits = []
  const upstream = net.createServer((socket) => {
    hits.push('connection')
    socket.once('data', (chunk) => {
      hits.push(chunk.toString('latin1'))
      if (chunk.toString('latin1').includes('upgrade: websocket')) {
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n'
        )
        return
      }
      socket.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok')
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  upstream.unref()
  const table = tableWith({
    cells: { local: [`127.0.0.1:${upstream.address().port}`] },
    routes: { 'pr-1--app.preview.test': 'local', 'app.preview.test': 'local' },
  })
  table.access = new Map([['pr-1--app.preview.test', PREVIEW_SHA]])
  const router = await startRouter(table)
  try {
    for (const host of ['pr-1--app.preview.test', 'app.preview.test']) {
      for (const target of ['http://a.example/', '//a.example/']) {
        const response = await rawHttp(
          router.port,
          `GET ${target} HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n\r\n`
        )
        assert.match(response, /^HTTP\/1\.1 400 /)
        assert.match(response, /malformed request target/)

        const upgrade = await rawUpgrade(router.port, host, target)
        assert.match(upgrade, /^HTTP\/1\.1 400 /)
        assert.match(upgrade, /malformed request target/)
      }
    }
    assert.deepEqual(hits, [])
  } finally {
    await router.close()
    upstream.closeAllConnections?.()
    await new Promise((r) => upstream.close(() => r()))
  }
})

test('previewAccess refuses a malformed request target with 400 instead of throwing', () => {
  for (const req of [
    { url: '//[', headers: {} },
    { url: '//[', headers: { 'x-openflare-preview-token': PREVIEW_TOKEN } },
  ]) {
    const denied = previewAccess(req, PREVIEW_SHA)
    assert.equal(denied?.status, 400)
    assert.match(denied.body, /malformed request target/)
  }
})

test('previewAccess denies tokenless upgrade-style requests', () => {
  assert.notEqual(previewAccess({ url: '/', headers: {} }, PREVIEW_SHA), null)
  assert.equal(
    previewAccess(
      { url: '/', headers: { 'x-openflare-preview-token': PREVIEW_TOKEN } },
      PREVIEW_SHA
    ),
    null
  )
})
