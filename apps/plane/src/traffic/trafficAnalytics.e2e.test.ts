import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from '../routes.js'
import { createPlaneStore } from '../store.js'
import { resolvePlaneSigningKey } from '../signing.js'
import { createSecretsCipher } from '../secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from '../metrics/testing.js'
import { rollupTrafficDay, pruneTraffic } from './store.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'traffic-analytics-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

interface Snapshot {
  status: number
  body: Record<string, unknown> | null
}

maybe('traffic analytics e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `trf-${suffix}`
  const team = `team-${suffix}`
  const project = `prj_${suffix}`
  const environment = `env_${suffix}`
  const workerId = `wrk_${suffix}`
  const hostname = `app-${suffix}.example.com`
  const cellToken = `cell-token-${suffix}`
  const adminHeaders = {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
  }
  const cellHeaders = {
    authorization: `Bearer ${cellToken}`,
    'content-type': 'application/json',
  }

  const minute = (offsetMs = 0) => {
    const value = Date.now() + offsetMs
    return Math.floor(value / 60_000) * 60_000
  }

  function windowSnapshot(start: number, overrides: Record<string, unknown> = {}) {
    return {
      hostname,
      bucketStartMs: start,
      requests: 10,
      bytesIn: 100,
      bytesOut: 2_000,
      status: { '1xx': 0, '2xx': 9, '3xx': 0, '4xx': 1, '5xx': 0 },
      methods: {
        GET: 9,
        HEAD: 0,
        POST: 1,
        PUT: 0,
        PATCH: 0,
        DELETE: 0,
        OPTIONS: 0,
        OTHER: 0,
      },
      visitors: ['a1', 'b2', 'a1'],
      approximate: false,
      paths: [
        { path: '/', requests: 3, bytesOut: 200 },
        { path: '/users/:id', requests: 7, bytesOut: 1_800 },
      ],
      countries: [
        { country: 'US', requests: 7 },
        { country: 'DE', requests: 2 },
        { country: 'unknown', requests: 1 },
      ],
      ...overrides,
    }
  }

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers = adminHeaders
  ): Promise<Snapshot> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function ingest(windows: unknown[]) {
    return call(
      'POST',
      `/api/internal/clusters/${cell}/of/traffic`,
      { schemaVersion: 1, cellId: cell, generatedAtMs: Date.now(), windows },
      cellHeaders
    )
  }

  async function query(params: string): Promise<Record<string, unknown>> {
    const res = await call('GET', `/api/v1/teams/${team}/analytics?${params}`)
    expect(res.status).toBe(200)
    return res.body!.data as Record<string, unknown>
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('traffic-signing-secret-0123456789abcdef'),
    })
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query(`insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)`, [
      cell,
      createHash('sha256').update(cellToken).digest('hex'),
    ])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, team])
    await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$3)', [
      project,
      team,
      'app',
    ])
    await pool.query(
      `insert into plane_project_environments (environment_id, project_id, name)
       values ($1,$2,'production')`,
      [environment, project]
    )
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_id)
       values ($1,$2,$3,$4,$5)`,
      [workerId, team, cell, `worker-${suffix}`, environment]
    )
    await pool.query(
      `insert into plane_hostnames (id, hostname, worker_id, status, kind, team_id)
       values ($1,$2,$3,'VERIFIED','CUSTOM',$4)`,
      [`hst_${suffix}`, hostname, workerId, team]
    )
  })

  afterAll(async () => {
    await pool.query('delete from plane_teams where team_id=$1', [team])
    await pool.query('delete from plane_cells where cell_id=$1', [cell])
    await pool.end()
  })

  it('collects a snapshot idempotently and does not store paths until opted in', async () => {
    const start = minute(-120_000)
    expect((await ingest([windowSnapshot(start)])).status).toBe(200)

    const paths = await pool.query(
      'select count(*)::int as n from plane_traffic_path_minute where hostname=$1',
      [hostname]
    )
    expect(paths.rows[0].n).toBe(0)

    const first = await query(
      `hostname=${hostname}&from=${start}&to=${start + 60_000}&granularity=minute&top=5`
    )
    expect((first.totals as { requests: number }).requests).toBe(10)
    expect((first.totals as { visitors: number }).visitors).toBe(2)
    expect(first.topPathsEnabled).toBe(false)
    expect(first.topPaths).toEqual([])
    expect((first.points as unknown[]).length).toBe(1)

    // The same read-and-delete retry must replace, never add.
    expect((await ingest([windowSnapshot(start)])).status).toBe(200)
    const second = await query(
      `hostname=${hostname}&from=${start}&to=${start + 60_000}&granularity=minute&top=5`
    )
    expect((second.totals as { requests: number }).requests).toBe(10)
    expect((second.totals as { visitors: number }).visitors).toBe(2)
  })

  it('stores top paths and countries after opt-in and deletes them on opt-out', async () => {
    const enable = await call('PUT', `/api/v1/teams/${team}/analytics/settings`, {
      projectId: project,
      topPathsEnabled: true,
    })
    expect(enable.status).toBe(200)

    const start = minute(-180_000)
    expect((await ingest([windowSnapshot(start)])).status).toBe(200)
    const data = await query(
      `hostname=${hostname}&from=${start}&to=${start + 60_000}&granularity=minute&top=5`
    )
    expect(data.topPathsEnabled).toBe(true)
    expect(data.topPaths).toEqual([
      { path: '/users/:id', requests: 7, bytesOut: 1_800 },
      { path: '/', requests: 3, bytesOut: 200 },
    ])
    expect((data.topCountries as Array<{ country: string }>)[0]?.country).toBe('US')

    const disable = await call('PUT', `/api/v1/teams/${team}/analytics/settings`, {
      projectId: project,
      topPathsEnabled: false,
    })
    expect(disable.status).toBe(200)
    expect((disable.body!.data as { deletedPaths: number }).deletedPaths).toBeGreaterThan(0)
    const leftover = await pool.query(
      `select
         (select count(*) from plane_traffic_path_minute where hostname=$1) as minute,
         (select count(*) from plane_traffic_path_day where hostname=$1) as day`,
      [hostname]
    )
    expect(leftover.rows[0]).toEqual({ minute: '0', day: '0' })
    const afterOff = await query(
      `hostname=${hostname}&from=${start}&to=${start + 60_000}&granularity=minute&top=5`
    )
    expect(afterOff.topPaths).toEqual([])
  })

  it('refuses a hostname outside the team and a future bucket', async () => {
    const start = minute(-240_000)
    const foreign = await call(
      'GET',
      `/api/v1/teams/${team}/analytics?hostname=other-${suffix}.example.com&from=${start}&to=${start + 60_000}&granularity=minute`
    )
    expect(foreign.status).toBe(404)
    const future = await ingest([windowSnapshot(minute(10 * 60_000))])
    expect(future.status).toBe(400)
  })

  it('rolls a finished day up from complete minutes and overwrites it on repeat', async () => {
    await call('PUT', `/api/v1/teams/${team}/analytics/settings`, {
      projectId: project,
      topPathsEnabled: true,
    })
    const yesterday = new Date(Date.UTC(2026, 3, 12, 12, 0, 0))
    // Rollups use the real "now"; this bucket is safely in the past.
    const start = Math.floor(yesterday.getTime() / 60_000) * 60_000
    expect((await ingest([windowSnapshot(start)])).status).toBe(200)
    const now = new Date(Date.UTC(2026, 3, 13, 6, 0, 0))
    const first = await rollupTrafficDay(pool, now)
    expect(first.hosts).toBe(1)
    const firstRow = await pool.query(
      'select * from plane_traffic_day where hostname=$1 and day=$2',
      [hostname, '2026-04-12']
    )
    expect(firstRow.rowCount).toBe(1)
    expect(firstRow.rows[0].requests).toBe('10')
    expect(firstRow.rows[0].visitors).toBe('2')

    const second = await rollupTrafficDay(pool, now)
    expect(second.hosts).toBe(1)
    const secondRow = await pool.query(
      'select * from plane_traffic_day where hostname=$1 and day=$2',
      [hostname, '2026-04-12']
    )
    expect(secondRow.rows[0]).toEqual(firstRow.rows[0])

    // Once minute rows are gone, the day query still answers from the rollup.
    await pool.query('delete from plane_traffic_minute where hostname=$1 and bucket=$2', [
      hostname,
      new Date(start),
    ])
    const data = await query(
      `hostname=${hostname}&from=${Date.UTC(2026, 3, 12)}&to=${Date.UTC(2026, 3, 13)}&granularity=day&top=5`
    )
    expect((data.totals as { requests: number }).requests).toBe(10)
    expect((data.points as Array<{ requests: number }>)[0]?.requests).toBe(10)
    expect((data.topPaths as unknown[]).length).toBe(2)
  })

  it('prunes minute and daily data outside the configured windows', async () => {
    const old = minute(-72 * 60 * 60_000)
    expect((await ingest([windowSnapshot(old)])).status).toBe(200)
    await pool.query(
      `insert into plane_traffic_day
         (cell_id,hostname,day,requests,bytes_in,bytes_out,visitors)
       values ($1,$2,'2020-01-01',1,1,1,1)`,
      [cell, hostname]
    )
    await pruneTraffic(pool, 48, 400)
    const minuteLeft = await pool.query(
      'select count(*)::int as n from plane_traffic_minute where hostname=$1 and bucket=$2',
      [hostname, new Date(old)]
    )
    expect(minuteLeft.rows[0].n).toBe(0)
    const dayLeft = await pool.query(
      "select count(*)::int as n from plane_traffic_day where hostname=$1 and day='2020-01-01'",
      [hostname]
    )
    expect(dayLeft.rows[0].n).toBe(0)
  })
  it('drops windows for hostnames the reporting cell does not own', async () => {
    // A second cell owns its own worker+hostname; a third hostname exists in
    // no plane_hostnames row at all. All three windows ride in one report.
    const foreignCell = `cell-foreign-${suffix}`
    const foreignHost = `foreign-${suffix}.example.com`
    const unknownHost = `unclaimed-${suffix}.example.com`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [foreignCell])
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_id)
       values ($1,$2,$3,$4,$5)`,
      [`${team}:foreign-${suffix}`, team, foreignCell, `foreign-${suffix}`, environment]
    )
    await pool.query(
      `insert into plane_hostnames (id, hostname, worker_id, status, kind, team_id)
       values ($1,$2,$3,'VERIFIED','CUSTOM',$4)`,
      [`hst_foreign_${suffix}`, foreignHost, `${team}:foreign-${suffix}`, team]
    )
    try {
      const start = minute(-60_000)
      const res = await ingest([
        windowSnapshot(start),
        windowSnapshot(start, { hostname: foreignHost }),
        windowSnapshot(start, { hostname: unknownHost }),
      ])
      expect(res.status).toBe(200)
      const data = (res.body as { data: { windows: number; windowsDropped: number } }).data
      expect(data.windows).toBe(1)
      expect(data.windowsDropped).toBe(2)

      // Only the owned hostname is stored; neither the foreign nor the
      // unclaimed hostname leaves rows in any traffic table.
      for (const host of [foreignHost, unknownHost]) {
        const rows = await pool.query(
          `select
             (select count(*) from plane_traffic_minute where hostname=$1) as minute,
             (select count(*) from plane_traffic_visitor_minute where hostname=$1) as visitor,
             (select count(*) from plane_traffic_path_minute where hostname=$1) as path`,
          [host]
        )
        expect(rows.rows[0]).toEqual({ minute: '0', visitor: '0', path: '0' })
      }
      const own = await pool.query(
        'select requests from plane_traffic_minute where hostname=$1 and cell_id=$2',
        [hostname, cell]
      )
      expect(own.rows.length).toBeGreaterThan(0)
    } finally {
      await pool.query('delete from plane_workers where id=$1', [`${team}:foreign-${suffix}`])
      await pool.query('delete from plane_cells where cell_id=$1', [foreignCell])
    }
  })
})
