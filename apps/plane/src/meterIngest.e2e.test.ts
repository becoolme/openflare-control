/**
 * Meter batch ingestion e2e: the runtime's per-worker usage batches land in
 * plane_meter_batches over the internal channel. Dedupe on the sender tuple
 * (podId, bootId, seq) — retried pushes must not double-count a window. An
 * entry is kept only when the reporting cell owned the worker for the whole
 * window (plane_worker_placements).
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { checkQuotaThresholds } from './notifications/evaluators.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'meter-ingest-token'
const INTRUDER_TOKEN = 'meter-ingest-intruder-token'
const RUN = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
const TEAM = `team-${RUN}`
const OTHER = `other-${RUN}`
const WORKER = `${TEAM}:w`
const OTHER_WORKER = `${OTHER}:x`
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0002')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const anchor = Math.floor(Date.now() / 86_400_000) * 86_400_000 - 86_400_000
const timestamp = (offset: number) => new Date(anchor + offset).toISOString()
const batch = (seq: number) => ({
  schemaVersion: 1,
  podId: 'pod-0',
  bootId: 'boot-1',
  seq,
  windowStart: timestamp(0),
  windowEnd: timestamp(30000),
  entries: [
    {
      workerId: WORKER,
      requests: 42,
      requestBytes: 1024,
      responseBytes: 4096,
      subrequests: { kv: 3 },
      cronInvocations: 0,
      errors: 1,
    },
  ],
})

maybe('meter ingest e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = RUN
  const cell = `meter-${suffix}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const path = `/api/internal/clusters/${cell}/of/meter/batch`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('meter-ingest-signing-secret-0123456789ab'),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    // The usage series is bounded below by the team's created_at (a recycled
    // team id must not read a previous owner's buckets), so the fixture team
    // predates the anchor batches it meters.
    await pool.query(
      `insert into plane_teams (team_id, name, created_at) values ($1, $1, $2)
         on conflict (team_id) do update set created_at=excluded.created_at`,
      [TEAM, new Date(anchor - 86_400_000)]
    )
    await place(WORKER, cell)
    await place(OTHER_WORKER, cell)
  })
  afterAll(async () => {
    await pool.end()
  })

  // Seed placement history directly for windows that predate the test run.
  const place = (
    workerId: string,
    cellId: string,
    placedAt: string | number = '-infinity',
    removedAt: string | number | null = null
  ) =>
    pool.query(
      'insert into plane_worker_placements (worker_id, cell_id, placed_at, removed_at) values ($1,$2,$3,$4)',
      [
        workerId,
        cellId,
        typeof placedAt === 'number' ? new Date(placedAt) : placedAt,
        typeof removedAt === 'number' ? new Date(removedAt) : removedAt,
      ]
    )

  const post = async (body: unknown, headers: Record<string, string> = json) => {
    const res = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  it('stores a valid batch and dedupes a retry', async () => {
    const first = await post(batch(7))
    expect(first.status).toBe(200)
    expect(first.body.data.stored).toBe(true)
    expect(first.body.data.entries).toBe(1)
    const retry = await post(batch(7))
    expect(retry.body.data.stored).toBe(false)
    expect(retry.body.data.duplicate).toBe(true)
    const n = await pool.query(
      'select count(*)::int as n from plane_meter_batches where cell_id=$1',
      [cell]
    )
    expect(n.rows[0].n).toBe(1)
  })

  it('rejects unknown fields and invalid shapes fail-closed', async () => {
    const extra = await post({ ...batch(8), injected: true })
    expect(extra.status).toBe(400)
    const badEntry = await post({ ...batch(9), entries: [{ workerId: 'x' }] })
    expect(badEntry.status).toBe(400)
    const badWindow = await post({ ...batch(10), windowStart: 'not-a-date' })
    expect(badWindow.status).toBe(400)
    const badCpu = await post({
      ...batch(12),
      entries: [{ ...batch(12).entries[0], cpuMs: -1 }],
    })
    expect(badCpu.status).toBe(400)
    const fractionalCpu = await post({
      ...batch(13),
      entries: [{ ...batch(13).entries[0], cpuMs: 1.5 }],
    })
    expect(fractionalCpu.status).toBe(400)
    const badColdStarts = await post({
      ...batch(14),
      entries: [{ ...batch(14).entries[0], coldStarts: -1 }],
    })
    expect(badColdStarts.status).toBe(400)
    const n = await pool.query(
      'select count(*)::int as n from plane_meter_batches where cell_id=$1',
      [cell]
    )
    expect(n.rows[0].n).toBe(1)
  })

  it('rejects without a valid cell token', async () => {
    const res = await post(batch(11), { 'content-type': 'application/json' })
    expect(res.status).toBe(401)
  })

  it('aggregates per-worker usage over the admin endpoint', async () => {
    // Two windows for the same worker plus one for another team: the usage
    // endpoint must sum the delta entries and honour the team filter.
    await post(batch(20))
    await post({
      ...batch(21),
      windowStart: timestamp(60000),
      windowEnd: timestamp(90000),
    })
    await post({
      ...batch(22),
      windowStart: timestamp(120000),
      windowEnd: timestamp(150000),
      entries: [
        {
          workerId: OTHER_WORKER,
          requests: 5,
          requestBytes: 10,
          responseBytes: 20,
          subrequests: {},
          cronInvocations: 2,
          errors: 0,
        },
      ],
    })
    const res = await app.request(`/api/v1/cells/${cell}/usage?windowMs=604800000`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    const mine = body.data.workers.find((w: { workerId: string }) => w.workerId === WORKER)
    expect(mine.requests).toBe(126)
    expect(mine.errors).toBe(3)
    expect(mine.responseBytes).toBe(12288)
    expect(mine.subrequests.kv).toBe(9)
    const other = body.data.workers.find((w: { workerId: string }) => w.workerId === OTHER_WORKER)
    expect(other.cronInvocations).toBe(2)
    const series = await app.request(
      `/api/v1/cells/${cell}/teams/${TEAM}/workers/w/usage/series?windowMs=604800000`,
      { headers: json }
    )
    const seriesData = (await series.json()).data
    // Freshness: the newest bucket for this worker is the second batch's
    // minute (anchor + 60s); the next sample is due one bucket later.
    expect(seriesData.sampledAt).toBe(new Date(anchor + 60_000).toISOString())
    expect(seriesData.sampleIntervalMs).toBe(60_000)
    expect(seriesData.nextExpectedSampleAt).toBe(new Date(anchor + 120_000).toISOString())
    expect(seriesData.points).toEqual([
      {
        startMs: anchor,
        requests: 126,
        errors: 3,
        responseBytes: 12288,
        cronInvocations: 0,
        subrequests: { kv: 9 },
        cpuMs: null,
        coldStarts: null,
      },
    ])
    const filtered = await app.request(
      `/api/v1/cells/${cell}/usage?windowMs=604800000&teamId=${TEAM}`,
      {
        headers: { authorization: `Bearer ${TOKEN}` },
      }
    )
    const filteredBody = await filtered.json()
    expect(filteredBody.data.workers.map((w: { workerId: string }) => w.workerId)).toEqual([WORKER])
  })
  it('folds per-worker CPU milliseconds and cold starts and keeps unreported buckets null', async () => {
    const team = `mxcpu-${suffix}`
    const workerId = `${team}:app`
    const nowMinute = Math.floor(Date.now() / 60_000) * 60_000
    const bucketA = new Date(nowMinute - 2 * 60_000)
    const bucketB = new Date(nowMinute - 60_000)
    const bucketC = new Date(nowMinute)
    await pool.query('insert into plane_teams (team_id, name, created_at) values ($1, $1, $2)', [
      team,
      new Date(nowMinute - 10 * 60_000),
    ])
    await place(workerId, cell)
    const postEntry = async (
      seq: number,
      bucket: Date,
      fields: { cpuMs?: number; coldStarts?: number } = {}
    ) => {
      const b = batch(seq)
      b.windowStart = bucket.toISOString()
      b.windowEnd = new Date(bucket.getTime() + 30_000).toISOString()
      Object.assign(b.entries[0]!, {
        workerId,
        requests: 1,
        requestBytes: 10,
        responseBytes: 20,
        subrequests: {},
        cronInvocations: 0,
        errors: 0,
        ...fields,
      })
      expect((await post(b)).status).toBe(200)
    }
    await postEntry(5001, bucketA, { cpuMs: 1250, coldStarts: 2 })
    // A retried batch dedupes and must not sum the measurements twice.
    await postEntry(5001, bucketA, { cpuMs: 1250, coldStarts: 2 })
    // Later batches in the same bucket add reported values; an entry that
    // omits the fields leaves the reported totals intact.
    await postEntry(5002, bucketA, { cpuMs: 500, coldStarts: 1 })
    await postEntry(5003, bucketA)
    // Older runtime entries without the fields keep the bucket null.
    await postEntry(5004, bucketB)
    // A reported zero is a measurement, never confused with missing.
    await postEntry(5005, bucketC, { cpuMs: 0, coldStarts: 0 })
    const res = await app.request(
      `/api/v1/cells/${cell}/teams/${team}/workers/app/usage/series?windowMs=3600000`,
      { headers: json }
    )
    expect(res.status).toBe(200)
    const data = (await res.json()).data
    expect(data.points).toEqual([
      {
        startMs: bucketA.getTime(),
        requests: 3,
        errors: 0,
        responseBytes: 60,
        cronInvocations: 0,
        subrequests: {},
        cpuMs: 1750,
        coldStarts: 3,
      },
      {
        startMs: bucketB.getTime(),
        requests: 1,
        errors: 0,
        responseBytes: 20,
        cronInvocations: 0,
        subrequests: {},
        cpuMs: null,
        coldStarts: null,
      },
      {
        startMs: bucketC.getTime(),
        requests: 1,
        errors: 0,
        responseBytes: 20,
        cronInvocations: 0,
        subrequests: {},
        cpuMs: 0,
        coldStarts: 0,
      },
    ])
  })

  it('bounds the usage series by the team created_at so a recycled team id cannot read the previous owner buckets', async () => {
    // Buckets the previous owner of this team id left behind predate the new
    // team row; the series must start at the new team's created_at (the same
    // bound team usage and the quota evaluator already apply), and a worker
    // whose team row is gone must not surface unguarded history either.
    const recycled = `recycled-${suffix}`
    const ghost = `ghost-${suffix}`
    const nowMinute = Math.floor(Date.now() / 60_000) * 60_000
    const createdAt = new Date(nowMinute - 10 * 60_000)
    const beforeBucket = new Date(nowMinute - 20 * 60_000)
    const afterBucket = new Date(nowMinute - 5 * 60_000)
    const rollup = (bucket: Date, workerId: string, team: string, requests: number) =>
      pool.query(
        `insert into plane_meter_usage_rollups
           (bucket_start, cell_id, worker_id, team_id, requests, first_window_start, last_window_start)
         values ($1, $2, $3, $4, $5, $1, $1)`,
        [bucket, cell, workerId, team, requests]
      )
    await pool.query('insert into plane_teams (team_id, name, created_at) values ($1, $1, $2)', [
      recycled,
      createdAt,
    ])
    await rollup(beforeBucket, `${recycled}:app`, recycled, 111)
    await rollup(afterBucket, `${recycled}:app`, recycled, 222)
    await rollup(afterBucket, `${ghost}:app`, ghost, 333)
    try {
      const series = async (teamId: string) =>
        (
          await (
            await app.request(
              `/api/v1/cells/${cell}/teams/${teamId}/workers/app/usage/series?windowMs=3600000`,
              { headers: json }
            )
          ).json()
        ).data.points
      expect(await series(recycled)).toEqual([
        {
          startMs: afterBucket.getTime(),
          requests: 222,
          errors: 0,
          responseBytes: 0,
          cronInvocations: 0,
          subrequests: {},
          cpuMs: null,
          coldStarts: null,
        },
      ])
      expect(await series(ghost)).toEqual([])
    } finally {
      await pool.query('delete from plane_meter_usage_rollups where team_id in ($1, $2)', [
        recycled,
        ghost,
      ])
      await pool.query('delete from plane_teams where team_id=$1', [recycled])
    }
  })

  it('reports exact UTC team-period totals across cells and preserves CPU through pruning and replay', async () => {
    const team = 'usage-' + suffix
    const other = team + '-b'
    const login = 'reader-' + suffix
    const api = async (method: string, path: string, body?: unknown, token = TOKEN) => {
      const res = await app.request('/api/v1/' + path, {
        method,
        headers: { ...json, authorization: 'Bearer ' + token },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, data: (await res.json()).data }
    }
    for (const id of [team, other])
      expect((await api('POST', 'teams', { teamId: id, name: id })).status).toBe(201)
    const month = new Date().toISOString().slice(0, 7)
    const start = Date.parse(month + '-01T00:00:00Z')
    const previousMonth = new Date(start - 1).toISOString().slice(0, 7)
    await pool.query('update plane_teams set created_at=$1 where team_id=any($2)', [
      new Date(start - 86_400_000),
      [team, other],
    ])
    const base = 'teams/' + team
    expect(
      (await api('PATCH', base, { quotas: { requestsMonth: 100, cpuMsMonth: 500, workersMax: 0 } }))
        .status
    ).toBe(200)
    const read = (period = month, token = TOKEN) =>
      api('GET', base + '/usage?month=' + period, undefined, token)
    const empty = await read()
    expect(empty.status).toBe(200)
    expect(empty.data.requests).toMatchObject({ used: null, limit: '100', status: null })
    expect(empty.data.currentWorkers).toMatchObject({ used: '0', limit: '0', status: 'at_limit' })
    async function meter(seq: number, ms: number, requests: number, id: string, where = cell) {
      const b = batch(seq)
      b.windowStart = new Date(ms).toISOString()
      b.windowEnd = new Date(ms + 1000).toISOString()
      Object.assign(b.entries[0]!, {
        workerId: id + ':app',
        requests,
        subrequests: { kv: 3, d1: 2 },
      })
      const res = await app.request(`/api/internal/clusters/${where}/of/meter/batch`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify(b),
      })
      expect(res.status).toBe(200)
    }
    const otherCell = cell + '-b'
    await pool.query('insert into plane_cells(cell_id,cluster_id) values($1,$1)', [otherCell])
    await pool.query(
      'insert into plane_cell_tokens(cell_id,token_hash) select $2,token_hash from plane_cell_tokens where cell_id=$1',
      [cell, otherCell]
    )
    // team:app ran in `cell` until the month start, then moved to otherCell.
    await place(team + ':app', cell, '-infinity', start + 1000)
    await place(team + ':app', otherCell, start)
    await place(other + ':app', cell)
    await meter(70, start - 1, 9007199254740991, team)
    await meter(71, start - 1, 11, team)
    await meter(72, start, 30, team)
    await meter(72, start, 30, team)
    await meter(73, start, 50, team, otherCell)
    await meter(74, start, 999, other)
    const fixture = JSON.parse(
      await readFile(
        new URL('../../../packages/control/test/fixtures/cell-report.json', import.meta.url),
        'utf8'
      )
    )
    const pod = fixture.pods[0]
    const cpuAt = Date.now()
    // CPU rides the same report as the Worker it belongs to: `cell` now hosts
    // `other:app`, while `team:app` moved to `otherCell` at the month start.
    // Neither cell may report CPU for a tenant it does not host.
    const cpuPod = (worker: string, podId: string, tenantId: string, cpuSeconds: number) => ({
      ...pod,
      podId,
      workers: [{ ...pod.workers[0], workerId: worker }],
      tenants: [{ ...pod.tenants[0], tenantId, cpuSeconds, doStorage: [] }],
    })
    const cpuReports = [
      {
        cellId: otherCell,
        report: {
          schemaVersion: 1,
          cellId: otherCell,
          sampledAtMs: cpuAt,
          windowMs: 30000,
          pods: [
            cpuPod(team + ':app', 'pod-1', team, 0.3),
            cpuPod(team + ':app', 'pod-2', team, 0.201),
          ],
        },
      },
      {
        cellId: cell,
        report: {
          schemaVersion: 1,
          cellId: cell,
          sampledAtMs: cpuAt,
          windowMs: 30000,
          pods: [cpuPod(other + ':app', 'pod-1', other, 19)],
        },
      },
    ]
    const pushCpu = async () => {
      for (const { cellId, report } of cpuReports) {
        const r = await app.request(`/api/internal/clusters/${cellId}/of/metrics`, {
          method: 'POST',
          headers: json,
          body: JSON.stringify(report),
        })
        expect(r.status).toBe(200)
      }
    }
    await pushCpu()
    const current = (await read()).data
    expect(current.requests).toMatchObject({ used: '80', status: 'near' })
    expect(current.cpuMs).toMatchObject({ used: '501', status: 'over' })
    expect(current.subrequests).toEqual({ kv: '6', d1: '4' })
    expect(
      current.workers.map((w: { cellId: string; requests: string }) => [w.cellId, w.requests])
    ).toEqual([
      [otherCell, '50'],
      [cell, '30'],
    ])
    expect((await read(previousMonth)).data.requests).toMatchObject({
      used: '9007199254741002',
      status: null,
    })
    expect((await api('POST', 'maintenance/prune', { metricsRetentionDays: 365 })).status).toBe(200)
    expect(
      (await pool.query('select cpu_ms from plane_team_cpu_usage where team_id=$1', [team])).rows
    ).toHaveLength(1)
    expect((await read()).data.cpuMs).toEqual(current.cpuMs)
    await pushCpu()
    expect((await read()).data.cpuMs).toEqual(current.cpuMs)
    const member = await api('POST', 'members', { login, teamId: team, role: 'viewer' })
    expect((await read(month, member.data.credential)).status).toBe(200)
    expect(
      (await api('GET', 'teams/' + other + '/usage', undefined, member.data.credential)).status
    ).toBe(404)
    expect(
      (await api('PATCH', base, { quotas: { workersMax: 10 } }, member.data.credential)).status
    ).toBe(403)
    expect((await read('2049-13')).status).toBe(400)
    expect((await read('9999-01')).status).toBe(400)
    expect((await api('PATCH', base, { quotas: { requestsMonth: 9007199254740991 } })).status).toBe(
      200
    )
    expect((await read()).data.requests.limit).toBe('9007199254740991')
    expect((await api('DELETE', base)).status).toBe(200)
    expect((await api('POST', 'teams', { teamId: team, name: team })).status).toBe(201)
    expect((await read()).data.requests.used).toBeNull()
    expect((await read()).data.cpuMs.used).toBeNull()
  })
  it('includes every batch in a busy cell window, including the most recent entries', async () => {
    const busy = cell + '-busy'
    const team = 'busy-' + suffix
    const payload = {
      entries: [
        {
          workerId: team + ':web',
          requests: 1,
          errors: 0,
          responseBytes: 2,
          subrequests: { kv: 1 },
        },
      ],
    }
    await pool.query(
      `insert into plane_meter_batches(cell_id,pod_id,boot_id,seq,window_start,window_end,payload)
      select $1,'pod','boot',n,now()-interval '1 minute',now(),$2::jsonb from generate_series(1,20001) n`,
      [busy, payload]
    )
    const res = await app.request('/api/v1/cells/' + busy + '/usage', { headers: json })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({
      batches: 20001,
      entries: 20001,
      workers: [{ requests: 20001, responseBytes: 40002, subrequests: { kv: 20001 } }],
    })
  })

  it('drops usage a cell forges for a worker it does not own, across moves and deletes', async () => {
    const team = 'own-' + suffix
    const owner = cell + '-own'
    const intruder = cell + '-evil'
    const id = team + ':api'
    const admin = async (method: string, path: string, body?: unknown) => {
      const res = await app.request('/api/v1/' + path, {
        method,
        headers: json,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return res.status
    }
    for (const [cellId, token] of [
      [owner, TOKEN],
      [intruder, INTRUDER_TOKEN],
    ] as const) {
      await pool.query('insert into plane_cells(cell_id,cluster_id) values($1,$1)', [cellId])
      await pool.query('insert into plane_cell_tokens(cell_id,token_hash) values($1,$2)', [
        cellId,
        createHash('sha256').update(token).digest('hex'),
      ])
    }
    expect(await admin('POST', 'teams', { teamId: team, name: team })).toBe(201)
    expect(await admin('POST', `cells/${owner}/workers`, { teamId: team, name: 'api' })).toBe(201)

    let seq = 0
    const send = async (
      where: string,
      token: string,
      ms: number,
      workers: string[],
      lengthMs = 30_000
    ) => {
      const b = batch(++seq)
      b.windowStart = new Date(ms).toISOString()
      b.windowEnd = new Date(ms + lengthMs).toISOString()
      b.entries = workers.map((workerId) => ({ ...batch(0).entries[0]!, workerId, requests: 7 }))
      const res = await app.request(`/api/internal/clusters/${where}/of/meter/batch`, {
        method: 'POST',
        headers: { ...json, authorization: 'Bearer ' + token },
        body: JSON.stringify(b),
      })
      expect(res.status).toBe(200)
      return (await res.json()).data as { stored: boolean; accepted: number; rejected: number }
    }
    const stored = async (where: string) =>
      (
        await pool.query(
          `select coalesce(sum((e->>'requests')::int),0)::int as n from plane_meter_batches b
             cross join lateral jsonb_array_elements(b.payload->'entries') e
            where b.cell_id=$1 and e->>'workerId'=$2`,
          [where, id]
        )
      ).rows[0].n

    const now = Date.now()
    // The intruder never owned the worker: its forged usage is dropped, the
    // batch itself is still recorded so a retry stays idempotent.
    expect(await send(intruder, INTRUDER_TOKEN, now, [id])).toMatchObject({
      stored: true,
      accepted: 0,
      rejected: 1,
    })
    // A cell token never vouches for another cell: the URL decides the cell.
    const crossToken = await app.request(`/api/internal/clusters/${owner}/of/meter/batch`, {
      method: 'POST',
      headers: { ...json, authorization: 'Bearer ' + INTRUDER_TOKEN },
      body: JSON.stringify(batch(++seq)),
    })
    expect(crossToken.status).toBe(401)
    // The owner's own entry is kept; a foreign entry in the same batch is not.
    expect(await send(owner, TOKEN, now, [id, OTHER_WORKER])).toMatchObject({
      accepted: 1,
      rejected: 1,
    })
    // Windows before the worker existed in the cell are not attributable.
    expect(await send(owner, TOKEN, now - 3_600_000, [id])).toMatchObject({ rejected: 1 })
    // Nor is a long window that starts before the placement and ends inside
    // it: usage is attributed to windowStart, so it would be backdated.
    expect(await send(owner, TOKEN, now - 3_600_000, [id], 3_600_000)).toMatchObject({
      rejected: 1,
    })
    const usage = await app.request(`/api/v1/cells/${intruder}/usage`, { headers: json })
    expect((await usage.json()).data.workers).toEqual([])

    // Move: delete in the owner cell, re-create in the other cell.
    expect(await admin('DELETE', `cells/${owner}/teams/${team}/workers/api`)).toBe(200)
    expect(await admin('POST', `cells/${intruder}/workers`, { teamId: team, name: 'api' })).toBe(
      201
    )
    // A late batch for the old tenure still belongs to the old owner...
    expect(await send(owner, TOKEN, now, [id])).toMatchObject({ accepted: 1 })
    // ...but the old owner cannot claim windows after the move.
    expect(await send(owner, TOKEN, Date.now() + 600_000, [id])).toMatchObject({ rejected: 1 })
    expect(await send(intruder, INTRUDER_TOKEN, Date.now(), [id])).toMatchObject({ accepted: 1 })
    expect(await stored(owner)).toBe(14)
    expect(await stored(intruder)).toBe(7)

    // History survives the worker row and is append-only.
    const history = await pool.query(
      'select cell_id, removed_at from plane_worker_placements where worker_id=$1 order by id',
      [id]
    )
    expect(history.rows.map((r) => [r.cell_id, r.removed_at !== null])).toEqual([
      [owner, true],
      [intruder, false],
    ])
    const forbidden = { code: '42501' }
    await expect(
      pool.query('update plane_worker_placements set cell_id=$1 where worker_id=$2', [owner, id])
    ).rejects.toMatchObject(forbidden)
    await expect(
      pool.query(
        'update plane_worker_placements set removed_at=null where worker_id=$1 and cell_id=$2',
        [id, owner]
      )
    ).rejects.toMatchObject(forbidden)
    await expect(
      pool.query('delete from plane_worker_placements where worker_id=$1', [id])
    ).rejects.toMatchObject(forbidden)
  })

  it('serves quota, team usage, cell usage and series from the minute rollups, not the raw batches', async () => {
    const team = 'rollup-' + suffix
    const workerId = team + ':app'
    const month = new Date().toISOString().slice(0, 7)
    const start = Date.parse(month + '-01T00:00:00Z')
    // A minute inside the current month and inside the 7d cell-usage window,
    // even when the run happens in the first minutes of a month.
    const at = Math.max(start, Math.floor(Date.now() / 60000) * 60000 - 5 * 60000)
    await place(workerId, cell)
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await app.request('/api/v1/' + path, {
        method,
        headers: json,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: res.status, data: (await res.json()).data }
    }
    expect((await api('POST', 'teams', { teamId: team, name: team })).status).toBe(201)
    await pool.query('update plane_teams set created_at=$1 where team_id=$2', [
      new Date(start - 86_400_000),
      team,
    ])
    expect((await api('PATCH', 'teams/' + team, { quotas: { requestsMonth: 100 } })).status).toBe(
      200
    )
    const b = batch(900)
    b.windowStart = new Date(at).toISOString()
    b.windowEnd = new Date(at + 30_000).toISOString()
    b.entries = [
      {
        workerId,
        requests: 85,
        requestBytes: 0,
        responseBytes: 170,
        subrequests: { kv: 2 },
        cronInvocations: 0,
        errors: 1,
      },
    ]
    expect((await post(b)).body.data.stored).toBe(true)
    // A retried push is deduped by the batch unique index and must not fold
    // into the rollups a second time.
    expect((await post(b)).body.data.stored).toBe(false)
    const teamUsage = async () => (await api('GET', 'teams/' + team + '/usage')).data
    expect((await teamUsage()).requests).toMatchObject({ used: '85', status: 'near' })
    expect((await teamUsage()).subrequests).toEqual({ kv: '2' })

    // The readers no longer expand plane_meter_batches payloads: deleting
    // the raw batch (as a future retention sweep will) cannot change them.
    await pool.query('delete from plane_meter_batches where cell_id=$1 and seq=900', [cell])
    expect((await teamUsage()).requests).toMatchObject({ used: '85', status: 'near' })
    const usageRes = await app.request(`/api/v1/cells/${cell}/usage?windowMs=604800000`, {
      headers: json,
    })
    const usage = (await usageRes.json()).data
    expect(usage.workers.find((w: { workerId: string }) => w.workerId === workerId)).toMatchObject({
      requests: 85,
      errors: 1,
      responseBytes: 170,
      subrequests: { kv: 2 },
    })
    const seriesRes = await app.request(
      `/api/v1/cells/${cell}/teams/${team}/workers/app/usage/series?windowMs=604800000`,
      { headers: json }
    )
    expect((await seriesRes.json()).data.points).toEqual([
      {
        startMs: Math.floor(at / 86_400_000) * 86_400_000,
        requests: 85,
        errors: 1,
        responseBytes: 170,
        cronInvocations: 0,
        subrequests: { kv: 2 },
        cpuMs: null,
        coldStarts: null,
      },
    ])
    const plan = await pool.query(
      `explain select sum(requests)::text from plane_meter_usage_rollups r
        where r.team_id=$1 and r.bucket_start>=$2::timestamptz and r.bucket_start<=$3`,
      [team, new Date(start), new Date()]
    )
    expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).not.toContain('plane_meter_batches')

    // The quota evaluator reads the same rollups.
    const channelId = `rollup-quota-${suffix}`
    await pool.query(
      `insert into plane_notification_channels (channel_id, kind, name, url_sealed, secret_sealed)
       values ($1, 'webhook', 'rollup-quota', 'enc:v1:x', 'enc:v1:y')`,
      [channelId]
    )
    await pool.query(
      "insert into plane_notification_subscriptions (channel_id, event_type) values ($1, 'quota.threshold')",
      [channelId]
    )
    try {
      expect(
        await checkQuotaThresholds(pool, new Date(Date.now() + 60_000))
      ).toBeGreaterThanOrEqual(1)
      const deliveries = await pool.query(
        'select payload from plane_notification_deliveries where channel_id=$1 and dedupe_key=$2',
        [channelId, `quota:${team}:requests:${month}:80`]
      )
      expect(deliveries.rows).toHaveLength(1)
      expect(deliveries.rows[0].payload.data).toMatchObject({
        metric: 'requests',
        level: 80,
        used: '85',
      })
    } finally {
      await pool.query('delete from plane_notification_channels where channel_id=$1', [channelId])
    }
  })

  it('backfills the rollups from existing batches exactly once on schema apply', async () => {
    // Simulate a pre-rollup database: batches exist, rollups and the guard
    // marker do not, and the ingest trigger is absent.
    await pool.query('drop trigger if exists plane_meter_batches_rollup on plane_meter_batches')
    await pool.query('truncate plane_meter_usage_rollups, plane_meter_batch_rollups')
    await pool.query('delete from plane_meter_rollup_backfill')
    await pool.query(
      `insert into plane_meter_batches(cell_id,pod_id,boot_id,seq,window_start,window_end,payload)
       values($1,'pod','boot',901,$2,$3,$4)`,
      [
        cell,
        new Date(anchor),
        new Date(anchor + 1000),
        {
          entries: [
            {
              workerId: WORKER,
              requests: 11,
              errors: 0,
              responseBytes: 0,
              subrequests: { kv: 1 },
            },
          ],
        },
      ]
    )
    const rolledRequests = async () =>
      (
        await pool.query(
          'select coalesce(sum(requests),0)::text as n from plane_meter_usage_rollups where worker_id=$1',
          [WORKER]
        )
      ).rows[0].n
    expect(await rolledRequests()).toBe('0')
    const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
    await pool.query(schema)
    const expected = (
      await pool.query(
        `select coalesce(sum((e->>'requests')::numeric),0)::text as n
           from plane_meter_batches b
           cross join lateral jsonb_array_elements(b.payload->'entries') e
          where e->>'workerId'=$1`,
        [WORKER]
      )
    ).rows[0].n
    expect(await rolledRequests()).toBe(expected)
    // Re-applying the schema must not fold the same batches in again.
    await pool.query(schema)
    expect(await rolledRequests()).toBe(expected)
  })
})
