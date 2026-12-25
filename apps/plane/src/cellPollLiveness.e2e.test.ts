/**
 * Cell liveness: successful authenticated desired-state polls (200 and 304)
 * record last_poll_at, failed auth leaves it untouched, and the stored write
 * is throttled so a fast poll loop does not rewrite the cell row every call.
 * A publish holding the cell row lock never delays the poll.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import type { Point } from './metrics/types.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'cell-poll-liveness-admin-token-0123456789'
const CELL_TOKEN = 'cell-poll-liveness-cell-token-0123456789'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('cell desired poll liveness (real Postgres)', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const metricsStore = testMetricsStore()
  const alertConfig = { cellSilentPeriods: 3 }
  const created: string[] = []
  const suffix = randomUUID().slice(0, 8)
  const adminAuth = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const cellAuth = { authorization: `Bearer ${CELL_TOKEN}` }

  async function provisionCell(cellId: string) {
    created.push(cellId)
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(CELL_TOKEN).digest('hex')]
    )
  }

  function poll(cellId: string, headers: Record<string, string> = cellAuth) {
    return app.request(`/api/internal/clusters/${cellId}/of/desired`, { headers })
  }

  function writeReportSample(cellId: string, latestAgoMs: number, windowMs = 30_000): number {
    const latest = Date.now() - latestAgoMs
    const points: Point[] = [
      { metric: 'launches_ready', kind: 'counter', labels: { cell: cellId }, ts: latest, value: 0 },
    ]
    if (windowMs > 0) {
      points.push({
        metric: 'report_window_ms',
        kind: 'gauge',
        labels: { cell: cellId },
        ts: latest,
        value: windowMs,
      })
    }
    metricsStore.write('cell', points)
    return latest
  }

  async function cellRow(cellId: string): Promise<{ lastPollAt: Date | null; xmin: string }> {
    const { rows } = await pool.query(
      'select last_poll_at, xmin::text as xmin from plane_cells where cell_id=$1',
      [cellId]
    )
    return { lastPollAt: rows[0]?.last_poll_at ?? null, xmin: String(rows[0]?.xmin ?? '') }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: metricsStore,
      alertConfig,
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: createSecretsCipher('cell-poll-liveness-secrets-key-0001'),
      signing: resolvePlaneSigningKey('cell-poll-liveness-signing-secret-0123456789'),
    })
  })

  afterAll(async () => {
    await pool.query('delete from plane_cells where cell_id = any($1::text[])', [created])
    await pool.end()
  })

  it('records a successful poll and returns lastPollAt from list and detail', async () => {
    const cell = `poll-ok-${suffix}`
    await provisionCell(cell)

    const beforeDetail = await app.request(`/api/v1/cells/${cell}`, { headers: adminAuth })
    expect(beforeDetail.status).toBe(200)
    expect((await beforeDetail.json()).data.lastPollAt).toBeNull()
    const beforeList = await app.request('/api/v1/cells', { headers: adminAuth })
    expect(beforeList.status).toBe(200)
    const beforeRow = (await beforeList.json()).data.cells.find(
      (row: { cellId: string }) => row.cellId === cell
    )
    expect(beforeRow.lastPollAt).toBeNull()

    const startedAt = Date.now()
    const res = await poll(cell)
    expect(res.status).toBe(200)
    const finishedAt = Date.now()
    const row = await cellRow(cell)
    expect(row.lastPollAt).not.toBeNull()
    expect(row.lastPollAt!.getTime()).toBeGreaterThanOrEqual(startedAt - 1_000)
    expect(row.lastPollAt!.getTime()).toBeLessThanOrEqual(finishedAt + 1_000)
    const expected = row.lastPollAt!.toISOString()

    const detail = await app.request(`/api/v1/cells/${cell}`, { headers: adminAuth })
    expect(detail.status).toBe(200)
    expect((await detail.json()).data.lastPollAt).toBe(expected)
    const list = await app.request('/api/v1/cells', { headers: adminAuth })
    expect(list.status).toBe(200)
    const listed = (await list.json()).data.cells.find(
      (entry: { cellId: string }) => entry.cellId === cell
    )
    expect(listed.lastPollAt).toBe(expected)
  })

  it('returns report heartbeat and health from list and detail', async () => {
    const healthy = `report-healthy-${suffix}`
    const stale = `report-stale-${suffix}`
    const silent = `report-silent-${suffix}`
    const never = `report-never-${suffix}`
    for (const cell of [healthy, stale, silent, never]) await provisionCell(cell)
    const healthyTs = writeReportSample(healthy, 0)
    const staleTs = writeReportSample(stale, 45_000)
    const silentTs = writeReportSample(silent, 95_000)

    const expected = new Map([
      [healthy, { health: 'healthy', lastHeartbeatAt: new Date(healthyTs).toISOString() }],
      [stale, { health: 'stale', lastHeartbeatAt: new Date(staleTs).toISOString() }],
      [silent, { health: 'silent', lastHeartbeatAt: new Date(silentTs).toISOString() }],
      [never, { health: 'silent', lastHeartbeatAt: null }],
    ])
    const list = await app.request('/api/v1/cells', { headers: adminAuth })
    expect(list.status).toBe(200)
    const rows = (await list.json()).data.cells
    for (const [cell, want] of expected) {
      const listed = rows.find((row: { cellId: string }) => row.cellId === cell)
      expect(listed).toMatchObject(want)
      const detail = await app.request(`/api/v1/cells/${cell}`, { headers: adminAuth })
      expect(detail.status).toBe(200)
      expect((await detail.json()).data).toMatchObject(want)
    }
  })

  it('uses the mutable missed-report threshold shared with the alert rule', async () => {
    const cell = `report-custom-threshold-${suffix}`
    await provisionCell(cell)
    writeReportSample(cell, 45_000)
    alertConfig.cellSilentPeriods = 1
    try {
      const detail = await app.request(`/api/v1/cells/${cell}`, { headers: adminAuth })
      expect(detail.status).toBe(200)
      expect((await detail.json()).data.health).toBe('silent')
    } finally {
      alertConfig.cellSilentPeriods = 3
    }
  })

  it('records a 304 not-modified poll', async () => {
    const cell = `poll-304-${suffix}`
    await provisionCell(cell)

    const first = await poll(cell)
    expect(first.status).toBe(200)
    const etag = first.headers.get('etag')
    expect(etag).toBeTruthy()
    await pool.query('update plane_cells set last_poll_at=null where cell_id=$1', [cell])
    expect((await cellRow(cell)).lastPollAt).toBeNull()

    const second = await poll(cell, { ...cellAuth, 'if-none-match': etag! })
    expect(second.status).toBe(304)
    expect((await cellRow(cell)).lastPollAt).not.toBeNull()
  })

  it('does not record a failed authentication', async () => {
    const cell = `poll-unauth-${suffix}`
    await provisionCell(cell)

    const wrong = await poll(cell, { authorization: 'Bearer not-the-cell-token' })
    expect(wrong.status).toBe(401)
    expect((await cellRow(cell)).lastPollAt).toBeNull()

    const missing = await poll(cell, {})
    expect(missing.status).toBe(401)
    expect((await cellRow(cell)).lastPollAt).toBeNull()
  })

  it('writes at most once for two polls inside the throttle interval', async () => {
    const cell = `poll-throttle-${suffix}`
    await provisionCell(cell)

    expect((await poll(cell)).status).toBe(200)
    const first = await cellRow(cell)
    expect(first.lastPollAt).not.toBeNull()

    expect((await poll(cell)).status).toBe(200)
    const second = await cellRow(cell)
    expect(second.lastPollAt!.getTime()).toBe(first.lastPollAt!.getTime())
    expect(second.xmin).toBe(first.xmin)

    // Once the stored timestamp is older than the interval, the next poll updates it.
    await pool.query(
      "update plane_cells set last_poll_at = now() - interval '10 seconds' where cell_id=$1",
      [cell]
    )
    const stale = await cellRow(cell)
    expect((await poll(cell)).status).toBe(200)
    const third = await cellRow(cell)
    expect(third.lastPollAt!.getTime()).toBeGreaterThan(stale.lastPollAt!.getTime())
  })

  it('serves the poll without waiting while a publish holds the cell row lock', async () => {
    const cell = `poll-locked-${suffix}`
    await provisionCell(cell)
    // The first pull bootstraps the initial publication under the row lock.
    expect((await poll(cell)).status).toBe(200)
    await pool.query(
      "update plane_cells set last_poll_at = now() - interval '10 seconds' where cell_id=$1",
      [cell]
    )
    const stale = await cellRow(cell)

    const holder = await pool.connect()
    try {
      await holder.query('begin')
      await holder.query('select 1 from plane_cells where cluster_id=$1 for update', [cell])
      const started = Date.now()
      expect((await poll(cell)).status).toBe(200)
      expect(Date.now() - started).toBeLessThan(2_000)
    } finally {
      await holder.query('rollback')
      holder.release()
    }
    // The locked row was skipped, not waited on; the next poll records it.
    expect((await cellRow(cell)).lastPollAt!.getTime()).toBe(stale.lastPollAt!.getTime())
    expect((await poll(cell)).status).toBe(200)
    expect((await cellRow(cell)).lastPollAt!.getTime()).toBeGreaterThan(stale.lastPollAt!.getTime())
  })

  it('returns lastPollAt to an API key with cells:read', async () => {
    const cell = `poll-key-${suffix}`
    await provisionCell(cell)
    expect((await poll(cell)).status).toBe(200)
    const expected = (await cellRow(cell)).lastPollAt!.toISOString()

    const created = await app.request('/api/v1/api-keys', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        label: `cell poll reader ${suffix}`,
        scopes: ['cells:read'],
      }),
    })
    expect(created.status).toBe(201)
    const keyAuth = {
      authorization: `Bearer ${(await created.json()).data.key.token}`,
    }

    const detail = await app.request(`/api/v1/cells/${cell}`, { headers: keyAuth })
    expect(detail.status).toBe(200)
    expect((await detail.json()).data.lastPollAt).toBe(expected)
    const list = await app.request('/api/v1/cells', { headers: keyAuth })
    expect(list.status).toBe(200)
    const listed = (await list.json()).data.cells.find(
      (entry: { cellId: string }) => entry.cellId === cell
    )
    expect(listed.lastPollAt).toBe(expected)
  })
})
