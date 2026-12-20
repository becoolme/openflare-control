/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/** Edge coverage for teams, Hyperdrive and the stats/unsupported surfaces. */
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'
import { ingestCellReport } from './metrics/ingest.js'
import type { CellReport } from './cellReport.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'stats-edge-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')
const hyperdriveDnsLookup = async () => [{ address: '93.184.215.14', family: 4 }]

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('management API stats edges', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let metricsStore: ReturnType<typeof testMetricsStore>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `stats-${suffix}`
  const provisionCellToken = async (cellId: string) => {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(TOKEN).digest('hex')]
    )
  }
  const team = `team-${suffix}`
  const otherTeam = `${team}-2`
  const recycledTeam = `re-${suffix}`
  const worker = 'w'
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  const base = `/api/v1/cells/${cell}`
  const emptyHistogram = { count: 0, sumSeconds: 0, buckets: [] }
  const runtimeReport = (
    sampledAtMs: number,
    workers: CellReport['pods'][number]['workers'],
    tenants: CellReport['pods'][number]['tenants']
  ): CellReport => ({
    schemaVersion: 1,
    cellId: cell,
    sampledAtMs,
    windowMs: 60_000,
    pods: [
      {
        podId: 'p1',
        bootId: 'b1',
        windowMs: 60_000,
        firstSample: false,
        reset: false,
        workers,
        tenants,
        launches: { ready: 0, failed: 0 },
        wakes: { ok: 0, failed: 0 },
        wakeSeconds: emptyHistogram,
      },
    ],
  })
  const workerPoint = (workerId: string, requests: number) => ({
    workerId,
    requests,
    errorRequests: 0,
    serverErrors: 0,
    exceptions: 0,
    requestBytes: 0,
    responseBytes: 0,
    inflight: 0,
    requestDuration: { count: requests, sumSeconds: 0, buckets: [] },
  })

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    metricsStore = testMetricsStore()
    app = createApp({
      metrics: metricsStore,
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      hyperdriveDnsLookup,
      signing: resolvePlaneSigningKey('stats-signing-secret-0123456789abcdef'),
    })
    await provisionCellToken(cell)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  it('covers teams, Hyperdrive and stats fail-closed paths', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)

    // Teams: validation + missing + non-empty delete + happy path.
    expect((await call('POST', '/api/v1/teams', { teamId: 'BAD', name: 'x' })).status).toBe(400)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: '' })).status).toBe(400)
    expect((await call('GET', '/api/v1/teams/nope')).status).toBe(404)
    expect((await call('PATCH', '/api/v1/teams/nope', { plan: 'Pro' })).status).toBe(404)
    expect((await call('DELETE', '/api/v1/teams/nope')).status).toBe(404)
    const beforeDuplicate = await call('GET', `/api/v1/teams/${team}`)
    const duplicateTeam = await call('POST', '/api/v1/teams', {
      teamId: team,
      name: 'Edge Team',
      plan: 'Enterprise',
    })
    expect(duplicateTeam.status).toBe(409)
    expect(duplicateTeam.body.error.code).toBe('OF_TEAM_EXISTS')
    const existingTeam = await call('GET', `/api/v1/teams/${team}`)
    expect(existingTeam.status).toBe(200)
    expect(existingTeam.body.data.team.name).toBe('E2E')
    expect(beforeDuplicate.body.data.team.plan).not.toBe('Enterprise')
    expect(existingTeam.body.data.team.plan).toBe(beforeDuplicate.body.data.team.plan)
    expect((await call('GET', '/api/v1/teams')).status).toBe(200)
    expect((await call('PATCH', `/api/v1/teams/${team}`, { name: 'Renamed' })).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}`)).status).toBe(409)

    // Hyperdrive validation + missing + identity.
    expect(
      (await call('POST', `${base}/hyperdrive`, { teamId: team, name: 'BAD', origin: 'x' })).status
    ).toBe(400)
    expect(
      (await call('POST', `${base}/hyperdrive`, { teamId: team, name: 'ok', origin: '' })).status
    ).toBe(400)
    expect((await call('GET', `${base}/hyperdrive/dddddddddddddddddddddddddd`)).status).toBe(404)
    expect((await call('DELETE', `${base}/hyperdrive/dddddddddddddddddddddddddd`)).status).toBe(404)
    const hd = await call('POST', `${base}/hyperdrive`, {
      teamId: team,
      name: 'edge',
      origin: 'postgres://db.example.com:5432/app',
    })
    const hdId = hd.body.data.hyperdrive.hyperdrive_id as string
    expect((await call('GET', `${base}/hyperdrive/${hdId}`)).status).toBe(200)
    expect((await call('GET', `${base}/hyperdrive/${hdId}/binding`)).status).toBe(200)
    expect((await call('DELETE', `${base}/hyperdrive/${hdId}`)).status).toBe(200)

    // Metrics: invalid window falls back; worker filter path.
    expect((await call('GET', `${base}/metrics?windowMs=bad`)).status).toBe(200)
    expect((await call('GET', `${base}/teams/${team}/workers/${worker}/metrics`)).status).toBe(200)

    expect((await call('POST', '/api/v1/teams', { teamId: otherTeam, name: 'Other' })).status).toBe(
      201
    )
    expect(
      (await call('POST', `${base}/workers`, { teamId: otherTeam, name: worker })).status
    ).toBe(201)
    const tsMs = Date.now()
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, seq, ts_ms, kind, message, outcome, status)
       values
        ($1,$2,1,$4,'request','','ok',200),
        ($1,$3,1,$4,'request','','ok',200),
        ($1,$3,2,$4,'request','','error',500)`,
      [cell, `${team}:${worker}`, `${otherTeam}:${worker}`, tsMs]
    )
    const allMetrics = await call('GET', `${base}/metrics`)
    expect(allMetrics.body.data.requests).toBe(3)
    const emptyTeamMetrics = await call('GET', `${base}/metrics?teamId=`)
    expect(emptyTeamMetrics.body.data.requests).toBe(3)
    const teamMetrics = await call('GET', `${base}/metrics?teamId=${encodeURIComponent(team)}`)
    expect(teamMetrics.status).toBe(200)
    expect(teamMetrics.body.data).toMatchObject({ requests: 1, errors: 0, serverErrors: 0 })
    const otherMetrics = await call(
      'GET',
      `${base}/metrics?teamId=${encodeURIComponent(otherTeam)}`
    )
    expect(otherMetrics.body.data).toMatchObject({ requests: 2, errors: 1, serverErrors: 1 })

    expect(
      (await call('POST', '/api/v1/teams', { teamId: recycledTeam, name: 'Recycled' })).status
    ).toBe(201)
    expect((await call('DELETE', `/api/v1/teams/${recycledTeam}`)).status).toBe(200)
    const beforeRecreateMs = Date.now()
    expect(
      (await call('POST', '/api/v1/teams', { teamId: recycledTeam, name: 'Recycled again' })).status
    ).toBe(201)
    const oldIncarnationMs = beforeRecreateMs - 1000
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, seq, ts_ms, kind, message, outcome, status)
       values ($1,$2,1,$3,'request','','ok',200)`,
      [cell, `${recycledTeam}:old`, oldIncarnationMs]
    )
    ingestCellReport(
      metricsStore,
      runtimeReport(
        oldIncarnationMs,
        [workerPoint(`${recycledTeam}:old`, 7)],
        [
          {
            tenantId: recycledTeam,
            cpuSeconds: 2,
            memoryRssBytes: 1000,
            hibernatedSeconds: 0,
            doStorage: [],
          },
        ]
      )
    )
    const recycledLogMetrics = await call(
      'GET',
      `${base}/metrics?teamId=${encodeURIComponent(recycledTeam)}`
    )
    expect(recycledLogMetrics.body.data).toMatchObject({ requests: 0, source: 'logs' })
    ingestCellReport(metricsStore, runtimeReport(Date.now(), [], []))
    const recycledMetrics = await call(
      'GET',
      `${base}/metrics?teamId=${encodeURIComponent(recycledTeam)}`
    )
    expect(recycledMetrics.body.data).toMatchObject({ requests: 0, cpuMs: 0, source: 'runtime' })
    expect((await call('DELETE', `/api/v1/teams/${recycledTeam}`)).status).toBe(200)

    ingestCellReport(
      metricsStore,
      runtimeReport(
        Date.now(),
        [workerPoint(`${team}:${worker}`, 5), workerPoint(`${otherTeam}:${worker}`, 7)],
        [
          {
            tenantId: team,
            cpuSeconds: 1,
            memoryRssBytes: 1000,
            hibernatedSeconds: 0,
            doStorage: [],
          },
          {
            tenantId: otherTeam,
            cpuSeconds: 2.5,
            memoryRssBytes: 1000,
            hibernatedSeconds: 0,
            doStorage: [],
          },
        ]
      )
    )
    const runtimeTeamMetrics = await call(
      'GET',
      `${base}/metrics?teamId=${encodeURIComponent(team)}`
    )
    expect(runtimeTeamMetrics.body.data).toMatchObject({
      requests: 5,
      cpuMs: 1000,
      coldStarts: null,
      launches: null,
      source: 'runtime',
    })
    const runtimeOtherMetrics = await call(
      'GET',
      `${base}/metrics?teamId=${encodeURIComponent(otherTeam)}`
    )
    expect(runtimeOtherMetrics.body.data).toMatchObject({
      requests: 7,
      cpuMs: 2500,
      source: 'runtime',
    })

    // Stats 404 branches.
    expect((await call('GET', `${base}/d1/databases/nope/stats`)).status).toBe(404)
    expect((await call('GET', `${base}/r2/buckets/nope/stats`)).status).toBe(404)
    expect((await call('GET', `${base}/queues/nope/stats`)).status).toBe(404)
    expect(
      (await call('GET', `${base}/teams/${team}/workers/${worker}/workflows/nope/stats`)).status
    ).toBe(404)
    expect((await call('GET', `${base}/durable-objects/NopeDO/stats`)).status).toBe(404)

    // Instance listings are live; unknown names fail closed with 404.
    expect((await call('GET', `${base}/workflows/x/instances`)).status).toBe(404)
    expect((await call('GET', `${base}/durable-objects/X/instances`)).status).toBe(404)

    // Cleanup: delete worker, then the now-empty team and cell.
    expect((await call('DELETE', `${base}/teams/${team}/workers/${worker}`)).status).toBe(200)
    expect((await call('DELETE', `${base}/teams/${otherTeam}/workers/${worker}`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${otherTeam}`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/cells/${cell}`)).status).toBe(200)
  })
})
