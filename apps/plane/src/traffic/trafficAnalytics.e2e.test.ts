import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { edgeView } from '../admin/edgeSecurity.js'
import { createApp } from '../routes.js'
import { createPlaneStore } from '../store.js'
import { resolvePlaneSigningKey } from '../signing.js'
import { createSecretsCipher } from '../secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from '../metrics/testing.js'
import { ingestTraffic, rollupTrafficDay, pruneTraffic } from './store.js'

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
  const teamB = `team-b-${suffix}`
  const project = `prj_${suffix}`
  const projectB = `prj_b_${suffix}`
  const environment = `env_${suffix}`
  const environmentB = `env_b_${suffix}`
  const workerName = `worker-${suffix}`
  const workerId = `${team}:${workerName}`
  const workerBName = `worker-b-${suffix}`
  const workerBId = `${teamB}:${workerBName}`
  const hostname = `app-${suffix}.example.com`
  const dns = new Map<string, string[][]>()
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

  async function ingestAt(windows: Array<ReturnType<typeof windowSnapshot>>, nowMs: number) {
    return ingestTraffic(
      pool,
      cell,
      { schemaVersion: 1, cellId: cell, generatedAtMs: nowMs, windows },
      { now: () => nowMs }
    )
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

  async function query(params: string, teamId = team): Promise<Record<string, unknown>> {
    const res = await call('GET', `/api/v1/teams/${teamId}/analytics?${params}`)
    expect(res.status).toBe(200)
    return res.body!.data as Record<string, unknown>
  }

  const hostnamesPath = (teamId: string, name: string) =>
    `/api/v1/cells/${cell}/teams/${teamId}/workers/${name}/hostnames`

  async function verifyCustomHostname(teamId: string, name: string, host: string) {
    const claim = await call('POST', hostnamesPath(teamId, name), { hostname: host })
    expect(claim.status).toBe(201)
    const challenge = claim.body!.data as { verification: { name: string; value: string } }
    dns.set(challenge.verification.name, [[challenge.verification.value]])
    const verified = await call('POST', `${hostnamesPath(teamId, name)}/${host}/verify`)
    expect(verified.status).toBe(200)
  }

  async function addVerifiedHost(id: string, host: string) {
    await pool.query(
      `insert into plane_hostnames
         (id, hostname, worker_id, status, kind, team_id, claimed_at, verified_at)
       values ($1,$2,$3,'VERIFIED','CUSTOM',$4,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z')`,
      [id, host, workerId, team]
    )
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
      resolveHostnameTxt: async (host) => dns.get(host) ?? [],
    })
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    await pool.query(`insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)`, [
      cell,
      createHash('sha256').update(cellToken).digest('hex'),
    ])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2),($3,$4)', [
      team,
      team,
      teamB,
      teamB,
    ])
    await pool.query(
      'insert into plane_projects (project_id, team_id, name) values ($1,$2,$3),($4,$5,$3)',
      [project, team, 'app', projectB, teamB]
    )
    await pool.query(
      `insert into plane_project_environments (environment_id, project_id, name)
       values ($1,$2,'production'),($3,$4,'production')`,
      [environment, project, environmentB, projectB]
    )
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_id)
       values ($1,$2,$3,$4,$5),($6,$7,$3,$8,$9)`,
      [workerId, team, cell, workerName, environment, workerBId, teamB, workerBName, environmentB]
    )
    await pool.query(
      `insert into plane_hostnames (id, hostname, worker_id, status, kind, team_id, claimed_at)
       values ($1,$2,$3,'VERIFIED','CUSTOM',$4,'2020-01-01T00:00:00Z')`,
      [`hst_${suffix}`, hostname, workerId, team]
    )
  })

  afterAll(async () => {
    await pool.query('delete from plane_teams where team_id=any($1::text[])', [[team, teamB]])
    await pool.query('delete from plane_cells where cell_id=$1', [cell])
    await pool.end()
  })

  it('isolates HTTP security samples by authenticated cell and team', async () => {
    const sample = {
      team,
      resource: workerId,
      host: hostname,
      rule: 'edge',
      time: Date.now(),
      country: 'CA',
      asn: 123,
      action: 'block',
      simulate: true,
    }
    const report = {
      schemaVersion: 1,
      cellId: cell,
      generatedAtMs: Date.now(),
      windows: [],
      securityCounts: [
        { ...sample, count: 600 },
        { ...sample, count: 5 },
        { ...sample, count: 7, simulate: false },
        { ...sample, count: 9, simulate: false, action: 'limit' },
        { ...sample, count: 12, simulate: false, action: 'skip' },
        { ...sample, count: 8, simulate: false, action: 'log', host: 'another.test' },
        { ...sample, count: 25, time: Date.now() - 48 * 3600000 },
        { ...sample, count: 10, team: teamB },
        { ...sample, count: 10, time: Date.now() - 8 * 86400000 },
        { ...sample, count: 10, time: Date.now() + 3600000 },
      ],
      securityEvents: [sample, { ...sample, team: teamB }],
    }
    const push = (body: unknown) =>
      call('POST', '/api/internal/clusters/' + cell + '/of/traffic', body, cellHeaders)
    expect((await push({ ...report, windows: [windowSnapshot(minute(-120000))] })).status).toBe(400)
    expect(
      (await push({ ...report, securityCounts: [{ ...sample, count: 2147483648 }] })).status
    ).toBe(400)
    const res = await call(
      'POST',
      '/api/internal/clusters/' + cell + '/of/traffic',
      report,
      cellHeaders
    )
    expect(res.status).toBe(200)
    const url = '/api/v1/teams/' + team + '/edge-security?window='
    const analytics = async (path: string) =>
      edgeView.parse((await call('GET', path)).body?.data).analytics
    const rows = await analytics(
      url + '24h&resource=' + encodeURIComponent(workerId) + '&host=' + hostname
    )
    expect(rows).toHaveLength(5)
    for (const kind of ['hour', 'rule', 'host', 'asn', 'country']) {
      expect(rows).toContainEqual(
        expect.objectContaining({
          kind,
          hits: 633,
          simulated: 605,
          blocked: 7,
          limited: 9,
          skipped: 12,
          logged: 0,
        })
      )
    }
    expect(await analytics(url + '7d')).toContainEqual(
      expect.objectContaining({ kind: 'asn', key: '123', hits: 666, logged: 8 })
    )
    expect(await analytics(url + '24h&resource=other')).toEqual([])
    expect(await analytics('/api/v1/teams/' + teamB + '/edge-security?window=7d')).toEqual([])
    // A second host increments the same hour. The top ten must not cap the totals.
    expect(
      (
        await push({
          ...report,
          securityEvents: [],
          securityCounts: [
            { ...sample, count: 2 },
            ...Array.from({ length: 12 }, (_, i) => ({
              ...sample,
              rule: 'rule-' + i,
              count: i + 1,
            })),
          ],
        })
      ).status
    ).toBe(200)
    const summary = await analytics(url + '24h')
    expect(summary?.filter((r) => r.kind === 'rule')).toHaveLength(10)
    expect(summary?.find((r) => r.kind === 'rule')).toMatchObject({ key: 'edge', hits: 643 })
    expect(summary?.find((r) => r.kind === 'hour')).toMatchObject({ hits: 721 })
    expect((await call('GET', url + '30d')).status).toBe(400)
    for (const target of [team, teamB]) {
      const result = await call('GET', '/api/v1/teams/' + target + '/edge-security')
      expect(result.body?.data).toMatchObject({ events: target === team ? [sample] : [] })
    }
  })

  it('collects a snapshot idempotently and stores paths by default', async () => {
    const start = minute(-120_000)
    expect((await ingest([windowSnapshot(start)])).status).toBe(200)

    const paths = await pool.query(
      'select count(*)::int as n from plane_traffic_path_minute where hostname=$1',
      [hostname]
    )
    expect(paths.rows[0].n).toBe(2)

    const first = await query(
      `hostname=${hostname}&from=${start}&to=${start + 60_000}&granularity=minute&top=5`
    )
    expect((first.totals as { requests: number }).requests).toBe(10)
    expect((first.totals as { visitors: number }).visitors).toBe(2)
    expect(first.topPathsEnabled).toBe(true)
    expect(first.topPaths).toEqual([
      { path: '/users/:id', requests: 7, bytesOut: 1_800 },
      { path: '/', requests: 3, bytesOut: 200 },
    ])
    expect((first.points as unknown[]).length).toBe(1)

    // The same read-and-delete retry must replace, never add.
    expect((await ingest([windowSnapshot(start)])).status).toBe(200)
    const second = await query(
      `hostname=${hostname}&from=${start}&to=${start + 60_000}&granularity=minute&top=5`
    )
    expect((second.totals as { requests: number }).requests).toBe(10)
    expect((second.totals as { visitors: number }).visitors).toBe(2)
  })

  it('deletes top paths when turned off and stores none until turned on again', async () => {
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
    expect(afterOff.topPathsEnabled).toBe(false)
    expect(afterOff.topPaths).toEqual([])
    expect((await ingest([windowSnapshot(start)])).status).toBe(200)
    const stillOff = await pool.query(
      'select count(*)::int as n from plane_traffic_path_minute where hostname=$1',
      [hostname]
    )
    expect(stillOff.rows[0].n).toBe(0)
  })

  /** A pool whose next client runs `hook` around every query. */
  function hookedPool(hook: (text: string, run: () => Promise<unknown>) => Promise<unknown>): Pool {
    return {
      connect: async () => {
        const client = await pool.connect()
        return {
          query: (text: string, values?: unknown[]) =>
            hook(text, () => client.query(text, values as never[])),
          release: (destroy?: boolean) => client.release(destroy),
        }
      },
    } as unknown as Pool
  }

  async function storedPaths(): Promise<number> {
    const { rows } = await pool.query(
      `select (select count(*) from plane_traffic_path_minute where hostname=$1)
            + (select count(*) from plane_traffic_path_day where hostname=$1) as n`,
      [hostname]
    )
    return Number(rows[0].n)
  }

  const setTopPaths = (topPathsEnabled: boolean) =>
    call('PUT', `/api/v1/teams/${team}/analytics/settings`, {
      projectId: project,
      topPathsEnabled,
    })

  it('keeps no paths when Top Paths is turned off while a report is being stored', async () => {
    const start = minute(-20 * 60_000)
    const report = {
      schemaVersion: 1 as const,
      cellId: cell,
      generatedAtMs: Date.now(),
      windows: [0, 1, 2].map((i) => windowSnapshot(start + i * 60_000)),
    }

    // Between two batches: the later batch must see the new setting.
    expect((await setTopPaths(true)).status).toBe(200)
    let begins = 0
    const between = await ingestTraffic(
      hookedPool(async (text, run) => {
        if (text === 'begin' && ++begins === 2) expect((await setTopPaths(false)).status).toBe(200)
        return run()
      }),
      cell,
      report,
      { batchSize: 1 }
    )
    expect(between).toMatchObject({ windows: 3, pathsStored: 2 })
    expect(await storedPaths()).toBe(0)

    // Inside a batch: turning off waits for the batch, then deletes its rows.
    expect((await setTopPaths(true)).status).toBe(200)
    let turningOff: Promise<Snapshot> | undefined
    await ingestTraffic(
      hookedPool(async (text, run) => {
        const result = await run()
        if (!turningOff && text.includes('insert into plane_traffic_path_minute')) {
          turningOff = setTopPaths(false)
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
        return result
      }),
      cell,
      { ...report, windows: report.windows.slice(0, 1) }
    )
    expect((await turningOff)?.status).toBe(200)
    expect(await storedPaths()).toBe(0)
  })

  it('keeps no paths when Top Paths is turned off while a day is rolled up', async () => {
    expect((await setTopPaths(true)).status).toBe(200)
    const start = minute(-20 * 60_000)
    expect((await ingest([windowSnapshot(start)])).status).toBe(200)
    expect(await storedPaths()).toBeGreaterThan(0)
    let turningOff: Promise<Snapshot> | undefined
    await rollupTrafficDay(
      hookedPool(async (text, run) => {
        const result = await run()
        if (!turningOff && text.includes('insert into plane_traffic_path_day')) {
          turningOff = setTopPaths(false)
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
        return result
      }),
      new Date(start + 86_400_000)
    )
    expect((await turningOff)?.status).toBe(200)
    expect(await storedPaths()).toBe(0)
    expect((await setTopPaths(true)).status).toBe(200)
    await pool.query('delete from plane_traffic_day where hostname=$1', [hostname])
  })

  it('stores no paths for a hostname outside any project', async () => {
    const before = await pool.query('select environment_id from plane_workers where id=$1', [
      workerId,
    ])
    await pool.query('delete from plane_traffic_settings where project_id=$1', [project])
    await pool.query('update plane_workers set environment_id=null where id=$1', [workerId])
    try {
      expect((await ingest([windowSnapshot(minute(-300_000))])).status).toBe(200)
      const stored = await pool.query(
        'select count(*)::int as n from plane_traffic_path_minute where hostname=$1',
        [hostname]
      )
      expect(stored.rows[0].n).toBe(0)
    } finally {
      await pool.query('update plane_workers set environment_id=$2 where id=$1', [
        workerId,
        before.rows[0].environment_id,
      ])
    }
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
    expect((await ingestAt([windowSnapshot(start)], start + 60_000)).windows).toBe(1)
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
    expect(firstRow.rows[0].claim_id).toBe(`hst_${suffix}`)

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

  it('preserves UTC calendar dates across server time zones', async () => {
    const originalTz = process.env.TZ
    const readTrafficDays = async (host: string) => {
      const { rows } = await pool.query(
        `select to_char(day, 'YYYY-MM-DD') as day, requests, bytes_in, bytes_out, visitors,
                claim_id, xmin::text as version
           from plane_traffic_day
          where hostname=$1
          order by day`,
        [host]
      )
      return rows as Array<Record<string, unknown>>
    }
    try {
      const timeZones = [
        ['UTC', '2026-04-12T00:00:00.000Z'],
        ['Asia/Shanghai', '2026-04-11T16:00:00.000Z'],
        ['America/Los_Angeles', '2026-04-12T07:00:00.000Z'],
      ] as const
      for (const [index, [timeZone, localMidnight]] of timeZones.entries()) {
        process.env.TZ = timeZone
        expect(new Date(2026, 3, 12).toISOString()).toBe(localMidnight)
        const host = `tz-${index}-${suffix}.example.com`
        const claimId = `hst_tz_${index}_${suffix}`
        await pool.query(
          `insert into plane_hostnames (id, hostname, worker_id, status, kind, team_id, claimed_at)
           values ($1,$2,$3,'VERIFIED','CUSTOM',$4,'2020-01-01T00:00:00Z')`,
          [claimId, host, workerId, team]
        )
        try {
          await pool.query(
            `insert into plane_traffic_day
               (cell_id,hostname,day,requests,bytes_in,bytes_out,visitors,claim_id)
             values ($1,$2,'2026-04-11',7,70,140,3,$3)`,
            [cell, host, claimId]
          )
          const controlBefore = (await readTrafficDays(host)).find(
            (row) => row.day === '2026-04-11'
          )
          expect(controlBefore).toMatchObject({
            requests: '7',
            bytes_in: '70',
            bytes_out: '140',
            visitors: '3',
            claim_id: claimId,
          })

          const starts = [Date.UTC(2026, 3, 12, 12), Date.UTC(2026, 3, 12, 13)]
          const ingested = await ingestAt(
            starts.map((start) => windowSnapshot(start, { hostname: host })),
            Date.UTC(2026, 3, 12, 14)
          )
          expect(ingested.windows).toBe(2)

          const rollupNow = new Date('2026-04-13T01:00:00Z')
          expect((await rollupTrafficDay(pool, rollupNow)).hosts).toBe(1)
          const firstRows = await readTrafficDays(host)
          expect(firstRows.find((row) => row.day === '2026-04-11')).toMatchObject({
            requests: '7',
            bytes_in: '70',
            bytes_out: '140',
            visitors: '3',
            claim_id: claimId,
            version: controlBefore?.version,
          })
          expect(firstRows.find((row) => row.day === '2026-04-12')).toMatchObject({
            requests: '20',
            bytes_in: '200',
            bytes_out: '4000',
            visitors: '2',
            claim_id: claimId,
          })
          const dirty = await pool.query(
            `select to_char(day, 'YYYY-MM-DD') as day
               from plane_traffic_rollup_dirty
              where hostname=$1`,
            [host]
          )
          expect(dirty.rows).toEqual([])

          expect((await rollupTrafficDay(pool, rollupNow)).hosts).toBe(1)
          const repeatedRows = await readTrafficDays(host)
          expect(repeatedRows.find((row) => row.day === '2026-04-11')).toMatchObject({
            requests: '7',
            version: controlBefore?.version,
          })
          expect(repeatedRows.find((row) => row.day === '2026-04-12')).toMatchObject({
            requests: '20',
            visitors: '2',
          })

          const data = await query(
            `hostname=${host}&from=${Date.UTC(2026, 3, 12)}&to=${Date.UTC(2026, 3, 13)}&granularity=day&top=5`
          )
          expect((data.totals as { requests: number }).requests).toBe(20)
          const points = data.points as Array<{ t: number; requests: number }>
          expect(points).toHaveLength(1)
          expect(points[0]).toMatchObject({ t: Date.UTC(2026, 3, 12), requests: 20 })
        } finally {
          await pool.query('delete from plane_hostnames where id=$1', [claimId])
        }
      }
    } finally {
      if (originalTz === undefined) delete process.env.TZ
      else process.env.TZ = originalTz
    }
  })

  it('keeps partial-day minute and hour dimensions aligned after rollup', async () => {
    const partialHost = `partial-${suffix}.example.com`
    await addVerifiedHost(`hst_partial_${suffix}`, partialHost)
    const enable = await call('PUT', `/api/v1/teams/${team}/analytics/settings`, {
      projectId: project,
      topPathsEnabled: true,
    })
    expect(enable.status).toBe(200)
    const first = Date.UTC(2026, 3, 12, 12, 0, 0)
    const second = Date.UTC(2026, 3, 12, 13, 0, 0)
    expect(
      (await ingestAt([windowSnapshot(first, { hostname: partialHost })], first + 60_000)).windows
    ).toBe(1)
    expect(
      (
        await ingestAt(
          [windowSnapshot(second, { hostname: partialHost, visitors: ['c3'] })],
          second + 60_000
        )
      ).windows
    ).toBe(1)

    const minuteQuery = `hostname=${partialHost}&from=${first}&to=${first + 60_000}&granularity=minute&top=5`
    const hourQuery = `hostname=${partialHost}&from=${first}&to=${second}&granularity=hour&top=5`
    const beforeMinute = await query(minuteQuery)
    const beforeHour = await query(hourQuery)
    for (const data of [beforeMinute, beforeHour]) {
      expect(data.totals).toMatchObject({
        requests: 10,
        bytesIn: 100,
        bytesOut: 2_000,
        visitors: 2,
      })
      expect(data.points).toMatchObject([{ t: first, requests: 10, visitors: 2 }])
      expect(data.hosts).toEqual([
        {
          hostname: partialHost,
          requests: 10,
          bytesIn: 100,
          bytesOut: 2_000,
          visitors: 2,
          approximate: false,
        },
      ])
      expect(data.topPaths).toEqual([
        { path: '/users/:id', requests: 7, bytesOut: 1_800 },
        { path: '/', requests: 3, bytesOut: 200 },
      ])
      expect(data.topCountries).toEqual([
        { country: 'US', requests: 7 },
        { country: 'DE', requests: 2 },
        { country: 'unknown', requests: 1 },
      ])
    }

    await rollupTrafficDay(pool, new Date(Date.UTC(2026, 3, 13, 1, 0, 0)))
    const dayRow = await pool.query(
      'select requests, visitors from plane_traffic_day where hostname=$1 and day=$2',
      [partialHost, '2026-04-12']
    )
    expect(dayRow.rows[0]).toEqual({ requests: '20', visitors: '3' })
    const minutes = await pool.query(
      'select count(*)::int as n from plane_traffic_minute where hostname=$1',
      [partialHost]
    )
    expect(minutes.rows[0].n).toBe(2)

    expect(await query(minuteQuery)).toEqual(beforeMinute)
    expect(await query(hourQuery)).toEqual(beforeHour)
    const wholeDayQuery = `hostname=${partialHost}&from=${Date.UTC(2026, 3, 12)}&to=${Date.UTC(2026, 3, 13)}&granularity=day&top=5`
    const wholeDay = await query(wholeDayQuery)
    expect(wholeDay.totals).toMatchObject({ requests: 20, visitors: 3 })
    expect(wholeDay.hosts).toEqual([
      {
        hostname: partialHost,
        requests: 20,
        bytesIn: 200,
        bytesOut: 4_000,
        visitors: 3,
        approximate: false,
      },
    ])

    await pool.query('delete from plane_traffic_minute where hostname=$1', [partialHost])
    const prunedDay = await query(wholeDayQuery)
    expect(prunedDay.totals).toMatchObject({ requests: 20, visitors: 3 })
    expect(prunedDay.hosts).toEqual(wholeDay.hosts)
    expect(prunedDay.topPaths).toEqual([
      { path: '/users/:id', requests: 14, bytesOut: 3_600 },
      { path: '/', requests: 6, bytesOut: 400 },
    ])
    expect(prunedDay.topCountries).toEqual([
      { country: 'US', requests: 14 },
      { country: 'DE', requests: 4 },
      { country: 'unknown', requests: 2 },
    ])
  })

  it('keeps a 24-hour window starting at noon limited to its hours', async () => {
    const midnightHost = `midnight-${suffix}.example.com`
    await addVerifiedHost(`hst_midnight_${suffix}`, midnightHost)
    const enable = await call('PUT', `/api/v1/teams/${team}/analytics/settings`, {
      projectId: project,
      topPathsEnabled: true,
    })
    expect(enable.status).toBe(200)
    const before = Date.UTC(2026, 3, 20, 6, 0, 0)
    const insideDayOne = Date.UTC(2026, 3, 20, 13, 0, 0)
    const insideDayTwo = Date.UTC(2026, 3, 21, 1, 0, 0)
    const after = Date.UTC(2026, 3, 21, 20, 0, 0)
    for (const [start, overrides] of [
      [before, { requests: 100, visitors: ['d1'] }],
      [insideDayOne, { visitors: ['a1', 'b2'] }],
      [insideDayTwo, { visitors: ['c3'] }],
      [after, { requests: 100, visitors: ['f4'] }],
    ] as const) {
      expect(
        (
          await ingestAt(
            [windowSnapshot(start, { hostname: midnightHost, ...overrides })],
            start + 60_000
          )
        ).windows
      ).toBe(1)
    }
    const queryPath = `hostname=${midnightHost}&from=${Date.UTC(2026, 3, 20, 12)}&to=${Date.UTC(2026, 3, 21, 12)}&granularity=hour&top=5`
    const firstRead = await query(queryPath)
    expect(firstRead.totals).toMatchObject({ requests: 20, visitors: 3 })
    expect(firstRead.points).toMatchObject([
      { t: insideDayOne, requests: 10, visitors: 2 },
      { t: insideDayTwo, requests: 10, visitors: 1 },
    ])
    expect(firstRead.hosts).toEqual([
      {
        hostname: midnightHost,
        requests: 20,
        bytesIn: 200,
        bytesOut: 4_000,
        visitors: 3,
        approximate: false,
      },
    ])
    expect(firstRead.topPaths).toEqual([
      { path: '/users/:id', requests: 14, bytesOut: 3_600 },
      { path: '/', requests: 6, bytesOut: 400 },
    ])
    expect(firstRead.topCountries).toEqual([
      { country: 'US', requests: 14 },
      { country: 'DE', requests: 4 },
      { country: 'unknown', requests: 2 },
    ])

    await rollupTrafficDay(pool, new Date(Date.UTC(2026, 3, 22, 1, 0, 0)))
    const rolled = await pool.query(
      `select day::text as day, requests from plane_traffic_day
        where hostname=$1 order by day`,
      [midnightHost]
    )
    expect(rolled.rows).toEqual([
      { day: '2026-04-20', requests: '110' },
      { day: '2026-04-21', requests: '110' },
    ])
    expect(await query(queryPath)).toEqual(firstRead)
  })

  it('shows a late minute consistently before and after recomputation', async () => {
    const lateHost = `late-${suffix}.example.com`
    await addVerifiedHost(`hst_late_${suffix}`, lateHost)
    const enable = await call('PUT', `/api/v1/teams/${team}/analytics/settings`, {
      projectId: project,
      topPathsEnabled: true,
    })
    expect(enable.status).toBe(200)
    const first = Date.UTC(2026, 3, 22, 12, 0, 0)
    const late = Date.UTC(2026, 3, 22, 14, 0, 0)
    const rollupAt = new Date(Date.UTC(2026, 3, 23, 1, 0, 0))
    expect(
      (await ingestAt([windowSnapshot(first, { hostname: lateHost })], first + 60_000)).windows
    ).toBe(1)
    await rollupTrafficDay(pool, rollupAt)
    expect(
      (
        await ingestAt(
          [windowSnapshot(late, { hostname: lateHost, visitors: ['c3'] })],
          late + 60_000
        )
      ).windows
    ).toBe(1)
    const dirty = await pool.query(
      'select count(*)::int as n from plane_traffic_rollup_dirty where hostname=$1 and day=$2',
      [lateHost, '2026-04-22']
    )
    expect(dirty.rows[0].n).toBe(1)

    const lateQuery = `hostname=${lateHost}&from=${late}&to=${late + 60_000}&granularity=minute&top=5`
    const before = await query(lateQuery)
    expect(before.totals).toMatchObject({ requests: 10, visitors: 1 })
    expect(before.points).toMatchObject([{ t: late, requests: 10, visitors: 1 }])
    expect(before.hosts).toEqual([
      {
        hostname: lateHost,
        requests: 10,
        bytesIn: 100,
        bytesOut: 2_000,
        visitors: 1,
        approximate: false,
      },
    ])
    expect(before.topPaths).toEqual([
      { path: '/users/:id', requests: 7, bytesOut: 1_800 },
      { path: '/', requests: 3, bytesOut: 200 },
    ])
    expect(before.topCountries).toEqual([
      { country: 'US', requests: 7 },
      { country: 'DE', requests: 2 },
      { country: 'unknown', requests: 1 },
    ])

    await rollupTrafficDay(pool, rollupAt)
    const dayRow = await pool.query(
      'select requests, visitors from plane_traffic_day where hostname=$1 and day=$2',
      [lateHost, '2026-04-22']
    )
    expect(dayRow.rows[0]).toEqual({ requests: '20', visitors: '3' })
    expect(await query(lateQuery)).toEqual(before)
  })

  it('re-rolls a complete day after late buckets and keeps dirty minutes through pruning', async () => {
    const rollupNow = new Date()
    const utcToday = Date.UTC(
      rollupNow.getUTCFullYear(),
      rollupNow.getUTCMonth(),
      rollupNow.getUTCDate()
    )
    const dayStart = utcToday - 3 * 86_400_000 + 12 * 3_600_000
    const day = new Date(utcToday - 3 * 86_400_000).toISOString().slice(0, 10)
    const firstStart = Math.floor(dayStart / 60_000) * 60_000
    const lateStart = firstStart + 60_000
    expect((await ingestAt([windowSnapshot(firstStart)], firstStart + 60_000)).windows).toBe(1)
    await rollupTrafficDay(pool, rollupNow)
    const rolled = await pool.query(
      'select requests from plane_traffic_day where hostname=$1 and day=$2',
      [hostname, day]
    )
    expect(rolled.rowCount).toBe(1)

    // This minute arrives after the first rollup. Until the dirty marker is
    // consumed by a second rollup, pruning must not delete the only copy.
    expect(
      (await ingestAt([windowSnapshot(lateStart, { visitors: ['c3'] })], lateStart + 60_000))
        .windows
    ).toBe(1)
    await pruneTraffic(pool, 48, 400)
    const beforeRollup = await pool.query(
      'select count(*)::int as n from plane_traffic_minute where hostname=$1 and bucket = any($2::timestamptz[])',
      [hostname, [new Date(firstStart), new Date(lateStart)]]
    )
    expect(beforeRollup.rows[0].n).toBe(2)

    await rollupTrafficDay(pool, rollupNow)
    const updated = await pool.query(
      'select requests, visitors from plane_traffic_day where hostname=$1 and day=$2',
      [hostname, day]
    )
    expect(updated.rows[0].requests).toBe('20')
    expect(updated.rows[0].visitors).toBe('3')

    await pruneTraffic(pool, 48, 400)
    const afterPrune = await pool.query(
      'select count(*)::int as n from plane_traffic_minute where hostname=$1 and bucket = any($2::timestamptz[])',
      [hostname, [new Date(firstStart), new Date(lateStart)]]
    )
    expect(afterPrune.rows[0].n).toBe(0)
    const durable = await pool.query(
      'select requests from plane_traffic_day where hostname=$1 and day=$2',
      [hostname, day]
    )
    expect(durable.rows[0].requests).toBe('20')
  })

  it('drops a too-late bucket instead of overwriting a pruned day rollup', async () => {
    const rollupNow = new Date()
    const utcToday = Date.UTC(
      rollupNow.getUTCFullYear(),
      rollupNow.getUTCMonth(),
      rollupNow.getUTCDate()
    )
    const dayStart = utcToday - 4 * 86_400_000 + 12 * 3_600_000
    const day = new Date(utcToday - 4 * 86_400_000).toISOString().slice(0, 10)
    const firstStart = Math.floor(dayStart / 60_000) * 60_000
    const lateStart = firstStart + 60_000
    expect((await ingestAt([windowSnapshot(firstStart)], firstStart + 60_000)).windows).toBe(1)
    await rollupTrafficDay(pool, rollupNow)
    await pruneTraffic(pool, 48, 400)
    const pruned = await pool.query(
      'select count(*)::int as n from plane_traffic_minute where hostname=$1 and bucket=$2',
      [hostname, new Date(firstStart)]
    )
    expect(pruned.rows[0].n).toBe(0)

    const late = await ingest([windowSnapshot(lateStart, { visitors: ['c3'] })])
    expect(late.status).toBe(200)
    expect(late.body!.data).toMatchObject({ windows: 0, windowsDropped: 1 })
    const dirty = await pool.query(
      'select count(*)::int as n from plane_traffic_rollup_dirty where hostname=$1 and day=$2',
      [hostname, day]
    )
    expect(dirty.rows[0].n).toBe(0)

    await rollupTrafficDay(pool, rollupNow)
    const durable = await pool.query(
      'select requests, visitors from plane_traffic_day where hostname=$1 and day=$2',
      [hostname, day]
    )
    expect(durable.rows[0]).toMatchObject({ requests: '10', visitors: '2' })
  })

  it('backfills an older completed day that has minutes but no rollup', async () => {
    const rollupNow = new Date()
    const utcToday = Date.UTC(
      rollupNow.getUTCFullYear(),
      rollupNow.getUTCMonth(),
      rollupNow.getUTCDate()
    )
    const dayStart = utcToday - 5 * 86_400_000 + 12 * 3_600_000
    const day = new Date(utcToday - 5 * 86_400_000).toISOString().slice(0, 10)
    const start = Math.floor(dayStart / 60_000) * 60_000
    expect((await ingestAt([windowSnapshot(start)], start + 60_000)).windows).toBe(1)
    // Simulate rows written before dirty markers existed: with the marker
    // gone, only the missing-rollup backfill scan can discover this day.
    await pool.query('delete from plane_traffic_rollup_dirty where hostname=$1 and day=$2', [
      hostname,
      day,
    ])

    await rollupTrafficDay(pool, rollupNow)
    const rolled = await pool.query(
      'select requests from plane_traffic_day where hostname=$1 and day=$2',
      [hostname, day]
    )
    expect(rolled.rows[0]?.requests).toBe('10')

    // Once the day is durable and clean, the scan must not select it again.
    // Every pass also re-rolls yesterday for any host with traffic then, so
    // the pass's host count depends on the clock (just after UTC midnight
    // the earlier tests' minutes are yesterday's); a re-rolled day would be
    // deleted and re-inserted, so check this row's version instead.
    const version = 'select xmin::text as v from plane_traffic_day where hostname=$1 and day=$2'
    const before = (await pool.query(version, [hostname, day])).rows[0]?.v
    await rollupTrafficDay(pool, rollupNow)
    expect((await pool.query(version, [hostname, day])).rows[0]?.v).toBe(before)
  })

  it('deletes analytics on release and fences them from the next claimant', async () => {
    const transferHost = `transfer-${suffix}.example.com`
    await verifyCustomHostname(team, workerName, transferHost)
    await pool.query(
      `update plane_hostnames
          set claimed_at=now()-interval '30 minutes', verified_at=now()-interval '29 minutes'
        where hostname=$1`,
      [transferHost]
    )
    const enable = await call('PUT', `/api/v1/teams/${team}/analytics/settings`, {
      projectId: project,
      topPathsEnabled: true,
    })
    expect(enable.status).toBe(200)

    const start = minute(-10 * 60_000)
    const first = await ingest([windowSnapshot(start, { hostname: transferHost })])
    expect(first.status).toBe(200)
    expect(first.body!.data).toMatchObject({ windows: 1, windowsDropped: 0 })
    const {
      rows: [claim],
    } = await pool.query('select id from plane_hostnames where hostname=$1', [transferHost])
    await pool.query(
      `insert into plane_traffic_day
         (cell_id,hostname,day,requests,bytes_in,bytes_out,visitors,claim_id)
       values ($1,$2,'2026-01-02',5,10,20,2,$3)`,
      [cell, transferHost, claim.id]
    )
    await pool.query(
      `insert into plane_traffic_path_day
         (cell_id,hostname,day,path,requests,bytes_out,claim_id)
       values ($1,$2,'2026-01-02','/old',5,20,$3)`,
      [cell, transferHost, claim.id]
    )
    await pool.query(
      `insert into plane_traffic_country_day
         (cell_id,hostname,day,country,requests,claim_id)
       values ($1,$2,'2026-01-02','US',5,$3)`,
      [cell, transferHost, claim.id]
    )
    const beforeDelete = await query(
      `hostname=${transferHost}&from=${start}&to=${start + 60_000}&granularity=minute&top=5`
    )
    expect((beforeDelete.totals as { requests: number }).requests).toBe(10)
    expect((beforeDelete.topPaths as unknown[]).length).toBe(2)

    const detach = await call('DELETE', `${hostnamesPath(team, workerName)}/${transferHost}`)
    expect(detach.status).toBe(200)
    const leftover = await pool.query(
      `select
         (select count(*)::int from plane_traffic_minute where hostname=$1) as minute,
         (select count(*)::int from plane_traffic_visitor_minute where hostname=$1) as visitors,
         (select count(*)::int from plane_traffic_path_minute where hostname=$1) as paths,
         (select count(*)::int from plane_traffic_country_minute where hostname=$1) as countries,
         (select count(*)::int from plane_traffic_day where hostname=$1) as day,
         (select count(*)::int from plane_traffic_path_day where hostname=$1) as path_days,
         (select count(*)::int from plane_traffic_country_day where hostname=$1) as country_days,
         (select count(*)::int from plane_traffic_rollup_dirty where hostname=$1) as dirty`,
      [transferHost]
    )
    expect(leftover.rows[0]).toEqual({
      minute: 0,
      visitors: 0,
      paths: 0,
      countries: 0,
      day: 0,
      path_days: 0,
      country_days: 0,
      dirty: 0,
    })

    // Another team may only claim the name once the release cooldown has
    // elapsed; age the release past it rather than waiting.
    await pool.query(
      "update plane_hostname_releases set released_at=now()-interval '25 hours' where hostname=$1",
      [transferHost]
    )
    await verifyCustomHostname(teamB, workerBName, transferHost)
    const afterReclaim = await query(
      `hostname=${transferHost}&from=${start}&to=${start + 60_000}&granularity=minute&top=5`,
      teamB
    )
    expect((afterReclaim.totals as { requests: number }).requests).toBe(0)
    expect(afterReclaim.points).toEqual([])
    expect(afterReclaim.topPaths).toEqual([])
    expect(afterReclaim.topCountries).toEqual([])

    const replay = await ingest([windowSnapshot(start, { hostname: transferHost })])
    expect(replay.status).toBe(200)
    expect(replay.body!.data).toMatchObject({ windows: 0, windowsDropped: 1 })
    const afterReplay = await query(
      `hostname=${transferHost}&from=${start}&to=${start + 60_000}&granularity=minute&top=5`,
      teamB
    )
    expect((afterReplay.totals as { requests: number }).requests).toBe(0)

    const freshStart = minute(60_000)
    const fresh = await ingest([windowSnapshot(freshStart, { hostname: transferHost })])
    expect(fresh.status).toBe(200)
    expect(fresh.body!.data).toMatchObject({ windows: 1, windowsDropped: 0 })
    const freshData = await query(
      `hostname=${transferHost}&from=${freshStart}&to=${freshStart + 60_000}&granularity=minute&top=5`,
      teamB
    )
    expect((freshData.totals as { requests: number }).requests).toBe(10)
  })

  it('prunes minute and daily data outside the configured windows', async () => {
    const old = minute(-72 * 60 * 60_000)
    expect((await ingestAt([windowSnapshot(old)], old + 60_000)).windows).toBe(1)
    await pool.query(
      `insert into plane_traffic_day
         (cell_id,hostname,day,requests,bytes_in,bytes_out,visitors,claim_id)
       values ($1,$2,'2020-01-01',1,1,1,1,$3)`,
      [cell, hostname, `hst_${suffix}`]
    )
    await rollupTrafficDay(pool, new Date())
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
  it('rejects hostname-less analytics fan-out above the host cap', async () => {
    await pool.query(
      `insert into plane_hostnames (id, hostname, worker_id, status, kind, team_id, claimed_at)
       select 'hst_cap_' || i || '_${suffix}',
              'cap-' || i || '-${suffix}.example.com',
              $1, 'VERIFIED', 'CUSTOM', $2, '2020-01-01T00:00:00Z'
         from generate_series(1, 101) as i`,
      [workerBId, teamB]
    )
    const res = await call('GET', `/api/v1/teams/${teamB}/analytics?granularity=day`)
    expect(res.status).toBe(400)
    expect(res.body!.error).toMatchObject({ code: 'OF_TRAFFIC_TOO_MANY_HOSTS' })
    const oneHost = `cap-1-${suffix}.example.com`
    const resOne = await call(
      'GET',
      `/api/v1/teams/${teamB}/analytics?hostname=${oneHost}&granularity=day`
    )
    expect(resOne.status).toBe(200)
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
