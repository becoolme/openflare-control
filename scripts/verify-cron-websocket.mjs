import assert from 'node:assert/strict'
import WebSocket from 'ws'

const CRON_EXPRESSION = '* * * * *'

/**
 * One real WebSocket echo through a host-header-routing edge endpoint. The
 * `ws` client connects to the router's numeric address while `host` carries
 * the worker hostname — the same split the raw HTTP probes use, and the part
 * the built-in browser-style WebSocket client cannot express.
 */
async function echoOnce({ cellRouter, host, pathname, message }) {
  const url = new URL(cellRouter)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = pathname
  url.search = ''
  url.hash = ''
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { host },
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
    })
    let settled = false
    const timer = setTimeout(() => finish(new Error('websocket echo timed out')), 10_000)
    function finish(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // The echo has already been received (or the attempt failed); teardown
      // is not part of the assertion, so do not leave a close handshake alive.
      ws.terminate()
      if (error) reject(error)
      else resolve(value)
    }
    ws.once('open', () => ws.send(message))
    ws.once('message', (data, isBinary) => {
      if (isBinary) finish(new Error('websocket echo returned a binary frame'))
      else finish(null, data.toString())
    })
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      finish(new Error(`websocket handshake returned HTTP ${res.statusCode}`))
    })
    ws.on('error', (error) => finish(error))
    ws.on('close', (code, reason) => {
      finish(new Error(`websocket closed before echo: ${code} ${reason.toString()}`))
    })
  })
}

/**
 * Cover the two always-on runtime event paths with one worker deployment:
 * tenant HTTP upgrade -> vrt-host websocket proxy -> cell-router byte tunnel,
 * and controller cron leadership -> host cron facade -> real scheduled().
 * The all-in-one lane reuses its primary worker deliberately: every earlier
 * mutation of that worker is complete when this helper runs, and this final
 * version keeps the fixture count (and lane time) down.
 */
export async function verifyCronWebSocket({
  api,
  waitFor,
  ingress,
  throughCellRouter,
  cellRouter,
  cell,
  team,
  name,
}) {
  const root = '/api/v1/cells/' + cell
  const path = root + '/teams/' + team + '/workers/' + name
  async function data(method, url, body) {
    const response = await api(method, url, body)
    assert.ok([200, 201, 202].includes(response.status), JSON.stringify(response.body?.error))
    return response.body.data
  }
  async function applied(revision) {
    await waitFor(
      async () =>
        (await data('GET', root + '/publications/' + revision)).publication.ackStatus === 'APPLIED',
      'cron/websocket revision ' + revision,
      180000
    )
  }

  // Cron and KV are wired capabilities of the all-in-one cell. Check them
  // before deployment so a regression reports the missing bit rather than an
  // opaque VRT_CELL_CAPABILITY_MISSING deploy rejection.
  const cellInfo = await data('GET', root)
  for (const capability of ['cron', 'kv']) {
    assert.equal(
      cellInfo.capabilities?.[capability],
      true,
      `all-in-one cell must report ${capability} capability`
    )
  }

  const detail = await data('GET', path)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname
  const { namespace } = await data('POST', root + '/kv/namespaces', {
    teamId: team,
    title: 'cron-' + name,
  })

  const source = `export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    if (url.pathname === '/ws') {
      if ((req.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
        return new Response('websocket upgrade required', { status: 400 })
      }
      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      server.accept()
      server.addEventListener('message', (event) => server.send(event.data))
      return new Response(null, { status: 101, webSocket: client })
    }
    if (url.pathname === '/cron-events') {
      const raw = await env.CRON_OUT.get('events')
      return Response.json({ events: raw ? JSON.parse(raw) : [] })
    }
    return new Response('cron-websocket-ready')
  },
  async scheduled(event, env) {
    const raw = await env.CRON_OUT.get('events')
    const events = raw ? JSON.parse(raw) : []
    events.push({ cron: event.cron, scheduledTime: event.scheduledTime })
    await env.CRON_OUT.put('events', JSON.stringify(events.slice(-4)))
  },
}
`

  const deployed = await data('POST', path + '/deploy-source', {
    compatibilityDate: '2025-04-01',
    modules: [{ name: 'main.js', type: 'esModule', text: source }],
    bindings: [
      {
        name: 'CRON_OUT',
        type: 'KV',
        resourceId: namespace.namespace_id,
        permissionRead: true,
        permissionWrite: true,
      },
    ],
    crons: [{ scheduleId: 'every-minute', expression: CRON_EXPRESSION }],
  })
  await applied(deployed.revision)

  // A plain HTTP request to the upgrade endpoint stays an ordinary request
  // end-to-end: it crosses the same router/host path and receives the
  // worker's typed 400 rather than being half-upgraded or reset.
  await waitFor(
    async () => {
      const response = await throughCellRouter(host, '/ws')
      return response.status === 400 && response.body === 'websocket upgrade required'
    },
    'non-upgrade websocket endpoint response',
    120000
  )

  const message = 'ws-echo-' + name
  await waitFor(
    async () => (await echoOnce({ cellRouter, host, pathname: '/ws', message })) === message,
    'websocket echo through cell-router',
    120000,
    1000
  )

  const events = await waitFor(
    async () => {
      const response = await ingress(host, '/cron-events')
      if (response.status !== 200) return false
      const parsed = JSON.parse(response.body)
      return Array.isArray(parsed.events) && parsed.events.length > 0 && parsed.events
    },
    'cron scheduled() firing evidence',
    150000,
    1000
  )
  const last = events.at(-1)
  assert.equal(last.cron, CRON_EXPRESSION)
  assert.ok(Number.isFinite(last.scheduledTime), 'scheduledTime must be epoch milliseconds')
  assert.equal(last.scheduledTime % 60000, 0, 'cron must fire on a canonical minute')
}
