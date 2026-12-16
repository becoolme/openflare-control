/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Metrics lifecycle purge e2e: worker and tenant series are keyed by
 * deterministic ids, so deleting a worker or team must drop its SQLite
 * metrics series — a recycled id would otherwise inherit the previous
 * incarnation's latency and counters. The latency series read is also
 * clamped to the team's creation time as a second barrier.
 *
 * Requires DATABASE_URL (CI provides Postgres); skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { applySchema } from './applySchema.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { createApp } from './routes.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'
import type { BucketName } from './metrics/types.js'
import { teardownPreview } from './gitPreviews.js'
import { randomBytes } from 'node:crypto'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'metrics-lifecycle-e2e-token'
const auth = { authorization: `Bearer ${TOKEN}` }
const json = { ...auth, 'content-type': 'application/json' }
const MIN = 60_000

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('metrics lifecycle purge e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const metrics = testMetricsStore()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`.replace(/[^a-z0-9-]/g, '-')
  const cell = `ml-${suffix}`
  const base = `/api/v1/cells/${cell}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    app = createApp({
      metrics,
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('metrics-lifecycle-secrets-key-001'),
      signing: resolvePlaneSigningKey('metrics-lifecycle-signing-0123456789'),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell]
    )
  })
  afterAll(async () => {
    await pool.query('delete from plane_workers where cluster_id=$1', [cell]).catch(() => {})
    await pool
      .query('delete from plane_teams where team_id like $1', [`%-${suffix}`])
      .catch(() => {})
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const createTeam = async (team: string, createdAt?: Date) => {
    if (createdAt) {
      await pool.query('insert into plane_teams (team_id, name, created_at) values ($1,$2,$3)', [
        team,
        team,
        createdAt,
      ])
    } else {
      expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    }
  }
  const createWorker = async (team: string, name: string) => {
    expect((await call('POST', `${base}/workers`, { teamId: team, name })).status).toBe(201)
  }
  const deleteWorker = (team: string, name: string) =>
    call('DELETE', `${base}/teams/${team}/workers/${name}`)

  /** One worker's worth of series at `ts`, across the worker, tenant and
   * resource buckets the lifecycle purges own. */
  const writeSeries = (team: string, name: string, ts: number) => {
    const workerId = `${team}:${name}`
    const labels = { cell, worker_id: workerId }
    metrics.write('worker', [
      { metric: 'requests', kind: 'counter', labels, ts, value: 9 },
      { metric: 'request_duration_count', kind: 'counter', labels, ts, value: 7 },
      { metric: 'request_duration_sum', kind: 'counter', labels, ts, value: 0.7 },
      {
        metric: 'request_duration_bucket',
        kind: 'counter',
        labels: { ...labels, le: '0.1' },
        ts,
        value: 7,
      },
      {
        metric: 'request_duration_bucket',
        kind: 'counter',
        labels: { ...labels, le: '+Inf' },
        ts,
        value: 7,
      },
    ])
    metrics.write('tenant', [
      { metric: 'cpu_seconds', kind: 'counter', labels: { cell, tenant_id: team }, ts, value: 3 },
    ])
    metrics.write('resource', [
      {
        metric: 'instances',
        kind: 'gauge',
        labels: { cell, kind: 'do', id: `${workerId}/MyClass` },
        ts,
        value: 2,
      },
    ])
  }

  const has = (bucket: BucketName, metric: string, match: Record<string, string>) =>
    metrics.query(bucket, {
      metric,
      match,
      from: Date.now() - 2 * 3_600_000,
      to: Date.now() + 1000,
    }).length > 0

  it('worker deletion drops the worker and resource series but keeps the tenant series', async () => {
    const team = `wd-${suffix}`
    await createTeam(team)
    await createWorker(team, 'api')
    writeSeries(team, 'api', Date.now() - 2 * MIN)
    expect(has('worker', 'requests', { cell, worker_id: `${team}:api` })).toBe(true)

    expect((await deleteWorker(team, 'api')).status).toBe(200)

    expect(has('worker', 'requests', { cell, worker_id: `${team}:api` })).toBe(false)
    expect(has('resource', 'instances', { cell, id: `${team}:api/MyClass` })).toBe(false)
    expect(has('tenant', 'cpu_seconds', { cell, tenant_id: team })).toBe(true)
  })

  it('still deletes the worker when the metrics purge fails', async () => {
    const team = `wf-${suffix}`
    await createTeam(team)
    await createWorker(team, 'api')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const original = metrics.deleteSeries.bind(metrics)
    metrics.deleteSeries = () => {
      throw new Error('disk full')
    }
    try {
      expect((await deleteWorker(team, 'api')).status).toBe(200)
    } finally {
      metrics.deleteSeries = original
    }
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('team deletion drops the tenant, worker and resource series a purge left behind', async () => {
    const team = `td-${suffix}`
    const other = `to-${suffix}`
    await createTeam(team)
    await createTeam(other)
    await createWorker(team, 'api')
    writeSeries(other, 'api', Date.now() - 2 * MIN)
    expect((await deleteWorker(team, 'api')).status).toBe(200)
    // Series written before the fix (or left by a failed purge) are still
    // in the store when the team itself goes away.
    writeSeries(team, 'api', Date.now() - 2 * MIN)

    expect((await call('DELETE', `/api/v1/teams/${team}`)).status).toBe(200)

    expect(has('tenant', 'cpu_seconds', { tenant_id: team })).toBe(false)
    expect(has('worker', 'requests', { worker_id: `${team}:api` })).toBe(false)
    expect(has('resource', 'instances', { id: `${team}:api/MyClass` })).toBe(false)
    expect(has('worker', 'requests', { worker_id: `${other}:api` })).toBe(true)
  })

  it('still deletes the team when the metrics purge fails', async () => {
    const team = `tf-${suffix}`
    await createTeam(team)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const original = metrics.deleteSeries.bind(metrics)
    metrics.deleteSeries = () => {
      throw new Error('disk full')
    }
    try {
      expect((await call('DELETE', `/api/v1/teams/${team}`)).status).toBe(200)
    } finally {
      metrics.deleteSeries = original
    }
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })

  it('preview teardown drops the preview worker series with the worker', async () => {
    const team = `pv-${suffix}`
    await createTeam(team)
    const workerName = 'pr-1--api'
    const workerId = `${team}:${workerName}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, workerName]
    )
    writeSeries(team, workerName, Date.now() - 2 * MIN)
    expect(has('worker', 'requests', { cell, worker_id: workerId })).toBe(true)
    const previewId = randomBytes(13).toString('hex')
    await pool.query(
      `insert into plane_git_previews
         (preview_id, team_id, cell_id, provider, pr_number, is_fork, head_sha,
          base_worker_id, worker_id, worker_name, target_type, hostname, access_mode,
          access_token_sha256, status, worker_created, expires_at)
       values ($1,$2,$3,'github',1,false,$4,$7,$5,$6,'worker','pr-1--api.preview.example.com',
               'TOKEN',$8,'TEARDOWN_PENDING',true,now()+interval '1 day')`,
      [previewId, team, cell, 'a'.repeat(40), workerId, workerName, `${team}:api`, 'b'.repeat(64)]
    )

    const outcome = await teardownPreview(
      {
        pool,
        signing: resolvePlaneSigningKey('metrics-lifecycle-signing-0123456789'),
        metrics,
      },
      previewId
    )

    expect(outcome).toBe('TORN_DOWN')
    expect(has('worker', 'requests', { cell, worker_id: workerId })).toBe(false)
    const [worker] = (
      await pool.query('select 1 as one from plane_workers where id=$1', [workerId])
    ).rows
    expect(worker).toBeUndefined()
  })

  it('clamps the latency series and worker metrics aggregate to the team creation time', async () => {
    const team = `lc-${suffix}`
    const createdAt = new Date(Date.now() - 10 * MIN)
    await createTeam(team, createdAt)
    await createWorker(team, 'api')
    const beforeTeam = createdAt.getTime() - 20 * MIN
    const afterTeam = Date.now() - 2 * MIN
    writeSeries(team, 'api', beforeTeam)
    writeSeries(team, 'api', afterTeam)
    // A cell report inside the clamped window, so the aggregate route reads
    // the runtime store instead of the log fallback.
    metrics.write('cell', [
      { metric: 'wakes_ok', kind: 'counter', labels: { cell }, ts: afterTeam, value: 1 },
    ])

    const res = await call(
      'GET',
      `${base}/teams/${team}/workers/api/usage/series?windowMs=3600000&metric=latency`
    )
    expect(res.status).toBe(200)
    const points = res.body.data.points
    for (const p of points) {
      if (p.sampledAtMs !== null) expect(p.sampledAtMs).toBeGreaterThanOrEqual(createdAt.getTime())
    }
    const fresh = points.find((p: any) => p.sampledAtMs === afterTeam)
    expect(fresh).toMatchObject({ count: 7, meanMs: 100, p50Ms: 100 })
    const staleSlot = Math.floor(beforeTeam / MIN) * MIN
    expect(points.find((p: any) => p.startMs === staleSlot)?.count).toBeNull()

    // The aggregate route reads the same worker bucket; it clamps too, so
    // the pre-creation incarnation contributes nothing there either.
    const agg = await call('GET', `${base}/teams/${team}/workers/api/metrics?windowMs=3600000`)
    expect(agg.status).toBe(200)
    expect(agg.body.data).toMatchObject({ requests: 9, durationCount: 7 })
  })
})
