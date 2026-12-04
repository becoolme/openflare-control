// e2e for the opt-in Containers feature of the all-in-one install
// (docker-compose.all-in-one.yml + docker-compose.all-in-one.containers.yml,
// profile `containers`). The workflow brings the stack up; this script talks
// HTTP to the plane and the published ingress and inspects the compose
// project only to assert the isolation contract:
//
//   1. the cell reports the `containers` capability (cell-controller
//      rendered `containers = true`),
//   2. the Container template deploys and its Durable Object starts the
//      digest-pinned nginx container through vrt-container-agent, and the
//      Worker answers through the cell ingress with nginx's body,
//   3. only vrt-container-agent mounts the Docker socket / holds NET_ADMIN.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'

const composeFiles = (
  process.env.COMPOSE_FILE ??
  'docker-compose.all-in-one.yml:docker-compose.all-in-one.containers.yml'
)
  .split(':')
  .filter(Boolean)
const composeArgs = composeFiles.flatMap((f) => ['-f', f])

const PLANE = 'http://127.0.0.1:8787'
const INGRESS = new URL(process.env.OPENFLARE_E2E_INGRESS ?? 'http://127.0.0.1:8080')
const ADMIN = process.env.PLANE_ADMIN_TOKEN
const CELL = process.env.VRT_CELL_ID ?? 'local'
const suffix = Math.random().toString(36).slice(2, 6)
const team = `ctr-${suffix}`
const name = `ctr-${suffix}`

const api = async (method, path, body) => {
  const headers = { authorization: `Bearer ${ADMIN}` }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(`${PLANE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return {
    status: res.status,
    body: (res.headers.get('content-type') ?? '').includes('json')
      ? JSON.parse(text || 'null')
      : text,
  }
}

async function data(method, path, body) {
  const res = await api(method, path, body)
  assert.ok([200, 201, 202].includes(res.status), `${method} ${path}: ${JSON.stringify(res.body)}`)
  return res.body.data
}

async function waitFor(fn, label, timeoutMs = 120_000, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      last = e
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`)
}

const ingress = (host, pathname = '/') =>
  new Promise((resolve, reject) => {
    const req = request(
      new URL(pathname, INGRESS),
      { headers: { host, connection: 'close' }, timeout: 60_000 },
      (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode, body }))
      }
    )
    req.on('timeout', () => req.destroy(new Error('ingress request timed out')))
    req.on('error', reject)
    req.end()
  })

const compose = (...args) =>
  execFileSync('docker', ['compose', ...composeArgs, ...args], { encoding: 'utf8' })

// ---- isolation contract ----------------------------------------------------
const containerIds = compose('ps', '-q').trim().split('\n').filter(Boolean)
assert.ok(containerIds.length > 0, 'compose project has containers')
const inspected = JSON.parse(
  execFileSync('docker', ['inspect', ...containerIds], { encoding: 'utf8' })
)
const serviceOf = (c) => c.Config.Labels['com.docker.compose.service']
const agent = inspected.find((c) => serviceOf(c) === 'vrt-container-agent')
assert.ok(agent, 'vrt-container-agent is running')
assert.equal(agent.HostConfig.NetworkMode, 'host')
for (const c of inspected) {
  const service = serviceOf(c)
  if (service === 'vrt-container-agent') continue
  const socket = (c.Mounts ?? []).some((m) => m.Source === '/var/run/docker.sock')
  const netAdmin = (c.HostConfig.CapAdd ?? []).includes('NET_ADMIN')
  assert.equal(socket, false, `${service} must not mount the Docker socket`)
  assert.equal(netAdmin, false, `${service} must not hold NET_ADMIN`)
}
for (const service of ['vrt-host', 'cell-controller', 'vrt-provider']) {
  const c = inspected.find((x) => serviceOf(x) === service)
  assert.equal(c?.HostConfig.NetworkMode, 'host', `${service} runs in the host netns`)
}
console.log('ok isolation: only vrt-container-agent holds docker.sock / NET_ADMIN')

// ---- capability --------------------------------------------------------------
await waitFor(async () => (await fetch(`${PLANE}/healthz`)).ok, 'plane healthz', 120_000)
await waitFor(
  async () => (await data('GET', `/api/v1/cells/${CELL}`)).capabilities?.containers === true,
  `cell ${CELL} containers capability`,
  180_000
)
console.log(`ok capability: cell ${CELL} reports containers`)

// ---- Container template -------------------------------------------------------
let r = await api('POST', '/api/v1/teams', { teamId: team, name: 'Containers E2E' })
assert.equal(r.status, 201, JSON.stringify(r.body))

const root = `/api/v1/cells/${CELL}`
const path = `${root}/teams/${team}/workers/${name}`
const created = await data('POST', `${root}/workers`, {
  teamId: team,
  name,
  creationKey: randomUUID(),
  template: 'container',
})
const receipt = await data('POST', `${path}/template-deployment`, {
  attemptId: created.worker.pendingTemplate.attemptId,
})
await waitFor(
  async () =>
    (await data('GET', `${root}/publications/${receipt.revision}`)).publication.ackStatus ===
    'APPLIED',
  `container template revision ${receipt.revision}`,
  240_000
)
const detail = await data('GET', path)
const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname
console.log(`ok deploy: ${name} applied at revision ${receipt.revision} (${host})`)

// The first request pulls nginx and boots it under the configured runtime;
// give a cold runsc start room, then require the body nginx serves.
let last
const res = await waitFor(
  async () => {
    last = await ingress(host, '/?sandbox=e2e')
    if (last.status !== 200) return false
    const body = JSON.parse(last.body)
    return body.nginx === true && body.status === 200 ? body : false
  },
  'container template answers with nginx',
  300_000,
  3000
).catch((e) => {
  throw new Error(`${e.message}; last ingress response: ${JSON.stringify(last)}`)
})
assert.deepEqual(res, { status: 200, nginx: true })
console.log('ok container: nginx answered through the cell ingress')

// The supervisor actually ran a tenant nginx container on this Docker host.
const tenantContainers = execFileSync('docker', ['ps', '--format', '{{.Image}} {{.Names}}'], {
  encoding: 'utf8',
})
assert.match(tenantContainers, /nginx/, tenantContainers)

const destroyed = await ingress(host, '/destroy?sandbox=e2e')
assert.equal(destroyed.status, 200, destroyed.body)
assert.deepEqual(JSON.parse(destroyed.body), { destroyed: true })
console.log('ok destroy: container stopped on request')
console.log('containers e2e passed')
