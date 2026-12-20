// Plane-side steps of the real multi-node drill (scripts/drill-multi-node.sh).
//
// This file runs INSIDE the management node's plane container, fed on stdin:
//
//   docker exec -i -w /app -e DRILL_STEP=deploy -e DRILL_STATE='{...}' \
//     <plane> node --input-type=module - < scripts/drill-multi-node.mjs
//
// so it reuses the plane image's own node and openflare-control package
// (bundle building) and reaches the plane on loopback and the cell-router by
// its compose service name. It never touches the remote node: the shell
// script owns everything on the node side (install, partition, restart,
// token re-provisioning) and sequences these steps around those actions.
//
// One step per invocation (DRILL_STEP). The drill state comes in as JSON in
// DRILL_STATE and the updated state goes out as the LAST stdout line,
// prefixed `DRILL_STATE=`. Progress goes to stderr. A failed step exits 1
// with the reason on stderr.
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { buildRuntimeBundle } from 'openflare-control'

const PLANE = process.env.DRILL_PLANE_URL ?? 'http://127.0.0.1:8787'
const ROUTER = process.env.DRILL_CELL_ROUTER_URL ?? 'http://cell-router:8791'
const ADMIN = (
  process.env.PLANE_ADMIN_TOKEN ??
  readFileSync(process.env.PLANE_ADMIN_TOKEN_FILE ?? '/run/secrets/plane_admin_token', 'utf8')
).trim()
const step = process.env.DRILL_STEP
const state = JSON.parse(process.env.DRILL_STATE || '{}')
const log = (msg) => process.stderr.write(`  ${msg}\n`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const api = async (method, path, body, raw = false) => {
  const headers = { authorization: `Bearer ${ADMIN}` }
  if (raw) headers['content-type'] = 'application/octet-stream'
  else if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${PLANE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  })
  const text = await res.text()
  /** @type {any} */
  let parsed = text
  try {
    parsed = JSON.parse(text || 'null')
  } catch {
    // non-JSON answer: keep the text for the error message
  }
  return { status: res.status, body: parsed }
}
const must = (r, ok, what) => {
  if (!ok.includes(r.status)) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.body)}`)
  return r
}

const waitFor = async (fn, label, timeoutMs, intervalMs = 1000) => {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      last = e
    }
    await sleep(intervalMs)
  }
  throw new Error(`${label} timed out after ${timeoutMs / 1000}s${last ? `: ${last.message}` : ''}`)
}

// Raw Host-header probe through the edge cell-router (fetch forbids Host).
const throughRouter = (host, timeoutMs = 30_000) =>
  new Promise((resolve, reject) => {
    const started = Date.now()
    const req = request(new URL('/', ROUTER), { headers: { host, connection: 'close' } }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body, ms: Date.now() - started })
      )
    })
    req.setTimeout(timeoutMs, () =>
      req.destroy(new Error(`no answer within ${timeoutMs / 1000}s (black-holed)`))
    )
    req.on('error', reject)
    req.end()
  })

const pullStatus = async (cell, token) => {
  const res = await fetch(`${PLANE}/api/internal/clusters/${cell}/of/desired`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
  await res.arrayBuffer()
  return res.status
}

const bundle = () =>
  buildRuntimeBundle({
    mainModule: 'main.js',
    modules: [
      {
        type: 'esModule',
        name: 'main.js',
        text: 'export default { fetch(req, env) { return new Response(`drill:${env.DRILL_VAR}`) } }\n',
      },
    ],
    compatibilityDate: '2024-09-25',
  })

const deploy = async (value) => {
  const b = bundle()
  const versionId = `v-${Date.now().toString(36)}`
  const r = must(
    await api(
      'POST',
      `/api/v1/cells/${state.cell}/teams/${state.team}/workers/${state.worker}/deploy`,
      {
        versionId,
        bundleSha256: b.digest,
        bundleBytes: b.bytes.byteLength,
        mainModule: 'main.js',
        modules: [],
        compatibilityFlags: [],
        compatibilityDate: '2024-09-25',
        crons: [],
        vars: { DRILL_VAL: value },
        bindings: [
          {
            name: 'DRILL_VAR',
            type: 'VAR',
            resourceId: 'DRILL_VAL',
            permissionRead: true,
            permissionWrite: true,
          },
        ],
        queueConsumers: [],
        exportedClassNames: [],
        assetsRouting: null,
        assetsRunWorkerFirst: [],
        activate: true,
        publish: true,
      }
    ),
    [200, 201],
    'deploy'
  )
  return r.body.data.revision
}

const ackStatus = async (revision) => {
  const p = await api('GET', `/api/v1/cells/${state.cell}/publications/${revision}`)
  return p.body?.data?.publication?.ackStatus
}

const awaitAck = async (revision, timeoutMs) =>
  waitFor(
    async () => {
      const s = await ackStatus(revision)
      if (s === 'REJECTED') throw Object.assign(new Error('publication REJECTED'), { fatal: true })
      return s === 'APPLIED'
    },
    `publication ${revision} APPLIED by ${state.cell}`,
    timeoutMs,
    2000
  )

const awaitServing = async (value, timeoutMs) => {
  let last = 'none'
  await waitFor(
    async () => {
      const res = await throughRouter(state.host)
      last = `${res.status} ${String(res.body).slice(0, 100)}`
      return res.status === 200 && res.body === `drill:${value}`
    },
    `${state.host} serving "drill:${value}" through the cell-router`,
    timeoutMs,
    2000
  ).catch((e) => {
    throw new Error(`${e.message} (last answer: ${last})`)
  })
}

const steps = {
  // Cross-check the enrolled cell and the minted credential at the plane.
  async enrolled() {
    const r = must(await api('GET', `/api/v1/cells/${state.cell}`), [200], 'cell lookup')
    const endpoints = r.body.data.endpoints ?? []
    if (!endpoints.includes(state.endpoint))
      throw new Error(`cell endpoints ${JSON.stringify(endpoints)} lack ${state.endpoint}`)
    if (state.token) {
      const s = await pullStatus(state.cell, state.token)
      if (s !== 200 && s !== 404) throw new Error(`minted token rejected on the pull path (${s})`)
    }
    log(`cell ${state.cell} registered with endpoint ${state.endpoint}`)
  },

  // The node's own reports reach the plane: the controller acked at least
  // one pull and the runtime metrics read-path sees the cell.
  async heartbeat() {
    await waitFor(
      async () => {
        const m = await api('GET', `/api/v1/cells/${state.cell}/metrics?windowMs=300000`)
        return m.status === 200 && m.body?.data?.source === 'runtime'
      },
      `${state.cell} runtime reports in the plane metrics read-path`,
      180_000,
      3000
    )
    log('cell reports visible (source=runtime)')
  },

  async deploy() {
    const suffix = Math.random().toString(36).slice(2, 7)
    state.team = `drill-team-${suffix}`
    state.worker = `drill-${suffix}`
    must(
      await api('POST', '/api/v1/teams', { teamId: state.team, name: 'multi-node drill' }),
      [201],
      'team'
    )
    must(
      await api('POST', `/api/v1/cells/${state.cell}/workers`, {
        teamId: state.team,
        name: state.worker,
      }),
      [201],
      'worker placement'
    )
    const w = must(
      await api('GET', `/api/v1/cells/${state.cell}/teams/${state.team}/workers/${state.worker}`),
      [200],
      'worker lookup'
    )
    state.host = w.body.data.hostnames.find((h) => h.kind === 'MANAGED')?.hostname
    if (!state.host) throw new Error('no managed hostname on the new worker')
    const b = bundle()
    must(
      await api(
        'PUT',
        `/api/v1/cells/${state.cell}/bundles/${b.digest}`,
        Buffer.from(b.bytes),
        true
      ),
      [200, 201],
      'bundle upload'
    )
    const t0 = Date.now()
    const rev = await deploy('v1')
    await awaitAck(rev, 300_000)
    log(`revision ${rev} APPLIED by the remote cell in ${Math.round((Date.now() - t0) / 1000)}s`)
    await awaitServing('v1', 180_000)
    log(`${state.host} serves v1 through the edge cell-router`)
    state.serving = 'v1'
  },

  async serving() {
    await awaitServing(state.serving, Number(process.env.DRILL_TIMEOUT_MS ?? 180_000))
    log(`${state.host} serves ${state.serving}`)
  },

  // Partitioned node: the edge must answer, not hang, and a deploy made now
  // must stay unacked. With an upgrade hold the router keeps retrying the
  // black-holed connect until the hold runs out, then answers 503, so a
  // single request may take the whole hold before it is answered.
  async partitioned() {
    const holdMs = Number(process.env.DRILL_ROUTER_HOLD_MS || 60_000)
    const res = await waitFor(
      async () => {
        const r = await throughRouter(state.host, holdMs + 30_000)
        return r.status >= 500 ? r : null
      },
      'edge answering 5xx for the partitioned cell',
      2 * holdMs + 120_000,
      2000
    )
    log(
      `edge answers ${res.status} in ${res.ms}ms for the partitioned cell (upgrade hold ${holdMs}ms)`
    )
    state.partitionAnswer = { status: res.status, ms: res.ms }
    state.pending = await deploy('v2')
    state.pendingValue = 'v2'
    await sleep(45_000)
    const s = await ackStatus(state.pending)
    if (s === 'APPLIED') throw new Error('a partitioned cell acked new desired state')
    log(`revision ${state.pending} stays ${s ?? 'unacked'} while partitioned`)
  },

  // The pending revision converges once connectivity is back (or after a
  // credential is re-provisioned).
  async converged() {
    const t0 = Date.now()
    await awaitAck(state.pending, Number(process.env.DRILL_TIMEOUT_MS ?? 300_000))
    await awaitServing(state.pendingValue, 180_000)
    log(
      `revision ${state.pending} APPLIED and serving ${state.pendingValue} ${Math.round((Date.now() - t0) / 1000)}s later`
    )
    state.serving = state.pendingValue
    delete state.pending
    delete state.pendingValue
  },

  // Rotate the cell credential under the running node: old token 401, new
  // desired state never acks, the last snapshot keeps serving.
  async revoked() {
    const r = must(await api('POST', `/api/v1/cells/${state.cell}/token`), [201], 'token rotation')
    const oldStatus = await pullStatus(state.cell, state.token)
    if (oldStatus !== 401) throw new Error(`rotated-away token still answers ${oldStatus}`)
    state.token = r.body.data.token
    state.pending = await deploy('v3')
    state.pendingValue = 'v3'
    await sleep(45_000)
    const s = await ackStatus(state.pending)
    if (s === 'APPLIED') throw new Error('a revoked cell acked new desired state')
    const res = await throughRouter(state.host)
    if (res.status !== 200 || res.body !== `drill:${state.serving}`)
      throw new Error(`revoked cell stopped serving its last snapshot: ${res.status} ${res.body}`)
    log(`old token 401, ${state.pending} unacked, still serving ${state.serving}`)
  },

  // Host metrics: the remote machine shows up as a node of its own.
  async hostMetrics() {
    const nodes = await waitFor(
      async () => {
        const m = await api('GET', '/api/v1/metrics/host')
        const list = m.body?.data?.nodes ?? []
        return list.some((n) => n === state.cell || n === state.nodeName) ? list : null
      },
      `node ${state.nodeName ?? state.cell} in the host metrics node list`,
      180_000,
      5000
    )
    log(`host metrics nodes: ${nodes.join(', ')}`)
  },

  async cleanup() {
    if (state.cell) {
      const r = await api('DELETE', `/api/v1/cells/${state.cell}`)
      log(`delete cell ${state.cell}: HTTP ${r.status}`)
    }
    if (state.team) {
      const r = await api('DELETE', `/api/v1/teams/${state.team}`)
      log(`delete team ${state.team}: HTTP ${r.status}`)
    }
  },
}

if (!steps[step]) {
  process.stderr.write(`unknown DRILL_STEP '${step}' (one of: ${Object.keys(steps).join(', ')})\n`)
  process.exit(2)
}
try {
  await steps[step]()
  process.stdout.write(`DRILL_STATE=${JSON.stringify(state)}\n`)
} catch (e) {
  process.stderr.write(`  ${e.message}\n`)
  process.stdout.write(`DRILL_STATE=${JSON.stringify(state)}\n`)
  process.exit(1)
}
