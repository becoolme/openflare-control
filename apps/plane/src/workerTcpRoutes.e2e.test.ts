/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Inbound TCP routes for Workers against real Postgres: the labs feature
 * gate (instance and team), the cell capability and port range, per-cell
 * port allocation, the open-to-internet confirmation, and the cell snapshot
 * carrying `tcpRoutes` only while the feature and capability allow it.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { FeatureFlags } from './featureFlags.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { testMetricsStore } from './metrics/testing.js'
import { resolvePlaneSigningKey } from './signing.js'

const databaseUrl = process.env.DATABASE_URL
const maybe = databaseUrl ? describe : describe.skip
const TOKEN = 'worker-tcp-routes-test-admin-token-0123456789'
const SECRETS_KEY = 'worker-tcp-routes-test-secrets-key-000001'
const schemaSql = readFile(new URL('./schema.sql', import.meta.url), 'utf8')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(_key: string, body: Uint8Array) {
    const digest = createHash('sha256').update(body).digest('hex')
    this.objects.set(digest, body)
    return { key: bundleKeyFor(digest), sha256: digest }
  }
  async get(key: string) {
    const body = this.objects.get(key.slice(key.lastIndexOf('/') + 1))
    if (!body) return null
    return {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body)
          controller.close()
        },
      }),
      bytes: body.byteLength,
    }
  }
}

const TCP_CAPS = { tcpIngress: true, tcpIngressPorts: { portRange: [30000, 30002] } }

maybe('worker TCP routes', () => {
  const schema = `wtcp_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
  const cell = 'wtcp-cell'
  const team = 'wtcp-team'
  const otherTeam = 'wtcp-other'
  let pool: Pool
  let features: FeatureFlags
  let app: ReturnType<typeof createApp>

  async function call(
    method: string,
    path: string,
    payload?: unknown
  ): Promise<{ status: number; body: any; text: string }> {
    const res = await app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null, text }
  }

  const routes = (worker: string, owner = team) =>
    `/api/v1/cells/${cell}/teams/${owner}/workers/${worker}/tcp-routes`

  async function deploy(worker: string, owner = team) {
    const created = await call('POST', `/api/v1/cells/${cell}/workers`, {
      teamId: owner,
      name: worker,
    })
    expect(created.status, created.text).toBe(201)
    const deployed = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${owner}/workers/${worker}/deploy-source`,
      {
        modules: [
          {
            name: 'index.js',
            text: 'export default { fetch: () => new Response("ok"), connect() {} }',
          },
        ],
        publish: true,
      }
    )
    expect(deployed.status, deployed.text).toBe(201)
  }

  async function servingRoutes(worker: string, owner = team) {
    const result = await pool.query(
      `select envelope from plane_publications
        where cell_id=$1 order by revision desc limit 1`,
      [cell]
    )
    const envelope = result.rows[0]?.envelope
    const tenant = envelope?.payload.tenants.find((row: any) => row.tenantId === owner)
    const serving = tenant?.workers.find((row: any) => row.workerId === `${owner}:${worker}`)
    expect(serving, `worker ${owner}:${worker} in the snapshot`).toBeTruthy()
    return serving.tcpRoutes as { port: number; allowCidrs: string[] }[] | undefined
  }

  async function setFeature(scope: 'instance' | 'team', enabled: boolean, owner = team) {
    const path =
      scope === 'instance'
        ? '/api/v1/system/features/tcpIngress'
        : `/api/v1/teams/${owner}/features/tcpIngress`
    const current = await pool.query(
      `select revision from plane_feature_overrides
        where scope=$1 and scope_id=$2 and feature_id='tcpIngress'`,
      [scope, scope === 'instance' ? 'instance' : owner]
    )
    const updated = await call('PUT', path, {
      enabled,
      revision: Number(current.rows[0]?.revision ?? 0),
    })
    expect(updated.status, updated.text).toBe(200)
  }

  beforeAll(async () => {
    pool = new Pool({
      connectionString: databaseUrl,
      options: '-c search_path=' + schema + ',public',
    })
    await pool.query('create schema ' + schema)
    await pool.query(await schemaSql)
    features = new FeatureFlags(pool, { provisioning: {} })
    await features.refresh()
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('test-worker-tcp-routes-signing-key-0123456789'),
      secrets: createSecretsCipher(SECRETS_KEY),
      featureFlags: features,
    })
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    for (const id of [team, otherTeam]) {
      const created = await call('POST', '/api/v1/teams', { teamId: id, name: id })
      expect(created.status, created.text).toBe(201)
    }
    await deploy('echo')
    await deploy('relay')
    await deploy('foreign', otherTeam)
  }, 60000)

  afterAll(async () => {
    await pool?.query('drop schema ' + schema + ' cascade')
    await pool?.end()
  })

  it('hides the routes while the labs feature is off', async () => {
    const hidden = await call('GET', routes('echo'))
    expect(hidden.status).toBe(404)
    expect(hidden.body.error.code).toBe('OF_FEATURE_DISABLED')
  })

  it('refuses to enable the feature until the cell reports the capability', async () => {
    const refused = await call('PUT', '/api/v1/system/features/tcpIngress', {
      enabled: true,
      revision: 0,
    })
    expect(refused.status, refused.text).toBe(409)
    expect(refused.body.error.code).toBe('OF_FEATURE_UNAVAILABLE')

    await pool.query('update plane_cells set capabilities=$1 where cell_id=$2', [
      JSON.stringify(TCP_CAPS),
      cell,
    ])
    await setFeature('instance', true)
    await setFeature('team', true)
    await setFeature('team', true, otherTeam)
    const listed = await call('GET', routes('echo'))
    expect(listed.status, listed.text).toBe(200)
    expect(listed.body.data).toMatchObject({
      routes: [],
      portRange: [30000, 30002],
      maxRoutes: 16,
    })
  })

  it('refuses a route when the cell stops claiming the capability', async () => {
    await pool.query('update plane_cells set capabilities=$1 where cell_id=$2', [
      JSON.stringify({ kv: true }),
      cell,
    ])
    const refused = await call('POST', routes('echo'), { allowCidrs: ['203.0.113.0/24'] })
    expect(refused.status, refused.text).toBe(409)
    expect(refused.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
  })

  it('allocates ports inside the cell range and publishes them in the snapshot', async () => {
    await pool.query('update plane_cells set capabilities=$1 where cell_id=$2', [
      JSON.stringify(TCP_CAPS),
      cell,
    ])
    const first = await call('POST', routes('echo'), { allowCidrs: ['203.0.113.0/24'] })
    expect(first.status, first.text).toBe(201)
    expect(first.body.data.route).toMatchObject({ port: 30000, allowCidrs: ['203.0.113.0/24'] })

    const outOfRange = await call('POST', routes('echo'), {
      port: 31000,
      allowCidrs: ['203.0.113.0/24'],
    })
    expect(outOfRange.body.error?.code, outOfRange.text).toBe('OF_TCP_ROUTE_PORT_OUT_OF_RANGE')

    // Ports are unique per cell, across workers and teams.
    const taken = await call('POST', routes('foreign', otherTeam), {
      port: 30000,
      allowCidrs: ['198.51.100.0/24'],
    })
    expect(taken.body.error?.code, taken.text).toBe('OF_TCP_ROUTE_PORT_TAKEN')

    const badLabel = await call('POST', routes('relay'), {
      hostname: 'not a hostname!',
      allowCidrs: ['203.0.113.0/24'],
    })
    expect(badLabel.status, badLabel.text).toBe(400)

    const open = await call('POST', routes('relay'), { allowCidrs: ['0.0.0.0/0'] })
    expect(open.status).toBe(400)
    expect(open.body.error.code).toBe('OF_CONFIRMATION_REQUIRED')
    const confirmed = await call('POST', routes('relay'), {
      hostname: 'relay.example.com',
      allowCidrs: ['0.0.0.0/0'],
      confirmOpenToInternet: true,
    })
    expect(confirmed.status, confirmed.text).toBe(201)
    expect(confirmed.body.data.route).toMatchObject({ port: 30001, hostname: 'relay.example.com' })

    const last = await call('POST', routes('echo'), { allowCidrs: ['203.0.113.7/32'] })
    expect(last.status, last.text).toBe(201)
    expect(last.body.data.route.port).toBe(30002)
    const exhausted = await call('POST', routes('relay'), { allowCidrs: ['203.0.113.0/24'] })
    expect(exhausted.body.error?.code, exhausted.text).toBe('OF_TCP_ROUTE_POOL_EXHAUSTED')

    expect(await servingRoutes('echo')).toEqual([
      { port: 30000, allowCidrs: ['203.0.113.0/24'] },
      { port: 30002, allowCidrs: ['203.0.113.7/32'] },
    ])
    expect(await servingRoutes('relay')).toEqual([{ port: 30001, allowCidrs: ['0.0.0.0/0'] }])
  })

  it('updates and deletes a route and republishes the cell', async () => {
    const patched = await call('PATCH', `${routes('echo')}/30002`, {
      allowCidrs: ['192.0.2.0/24'],
    })
    expect(patched.status, patched.text).toBe(200)
    expect(patched.body.data.route.allowCidrs).toEqual(['192.0.2.0/24'])
    expect(await servingRoutes('echo')).toContainEqual({
      port: 30002,
      allowCidrs: ['192.0.2.0/24'],
    })

    const missing = await call('DELETE', `${routes('relay')}/30000`)
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_TCP_ROUTE_NOT_FOUND')

    const removed = await call('DELETE', `${routes('echo')}/30002`)
    expect(removed.status, removed.text).toBe(200)
    expect(await servingRoutes('echo')).toEqual([{ port: 30000, allowCidrs: ['203.0.113.0/24'] }])
  })

  it('drops the routes from the snapshot when the team turns the feature off', async () => {
    await setFeature('team', false)
    expect(await servingRoutes('echo')).toBeUndefined()
    expect(await servingRoutes('relay')).toBeUndefined()
    const stored = await pool.query(
      'select count(*)::int as n from plane_worker_tcp_routes where released_at is null'
    )
    expect(stored.rows[0].n).toBe(2)

    await setFeature('team', true)
    expect(await servingRoutes('echo')).toEqual([{ port: 30000, allowCidrs: ['203.0.113.0/24'] }])
  })
})
