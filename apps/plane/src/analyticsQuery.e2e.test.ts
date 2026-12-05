/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Analytics query enqueue e2e: validation, payload shape to the cell
 * channel, terminal ack readback with inline results.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'analytics-query-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('analytics query e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `aeq-${suffix}`.slice(0, 63)
  const team = `tm-${suffix}`.slice(0, 63)
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }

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
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
       on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
  }

  it('enqueues AE_QUERY with server-constructed payload', async () => {
    const res = await call('POST', `${base}/analytics/query`, {
      teamId: team,
      dataset: 'weather',
      sql: 'SELECT blob1, avg(double1) FROM weather GROUP BY 1',
    })
    expect(res.status).toBe(202)
    const opId = res.body.data.opId as string
    const [row] = (
      await pool.query('select kind, resource_key, payload from plane_cell_ops where id=$1', [opId])
    ).rows
    expect(row.kind).toBe('AE_QUERY')
    expect(row.resource_key).toBe(`ae/${team}/weather`)
    expect(row.payload).toEqual({
      tenant: team,
      dataset: 'weather',
      sql: 'SELECT blob1, avg(double1) FROM weather GROUP BY 1',
    })

    // Readback endpoints see the op.
    const single = await call('GET', `${base}/analytics/ops/${opId}`)
    expect(single.status).toBe(200)
    expect(single.body.data.op.status).toBe('PENDING')
    const list = await call('GET', `${base}/analytics/ops?teamId=${team}`)
    expect(list.body.data.ops.some((o: any) => o.id === opId)).toBe(true)
  })

  it('rejects bad input shapes', async () => {
    for (const body of [
      { teamId: team, dataset: '../escape', sql: 'SELECT 1' },
      { teamId: team, dataset: 'weather', sql: '' },
      { teamId: team, dataset: 'weather', sql: 'SELECT 1', extra: true },
    ]) {
      expect((await call('POST', `${base}/analytics/query`, body)).status).toBe(400)
    }
    expect(
      (
        await call('POST', `${base}/analytics/query`, {
          teamId: 'no-such-team',
          dataset: 'w',
          sql: 'SELECT 1',
        })
      ).status
    ).toBe(404)
  })

  it('terminal ack carries the inline result', async () => {
    const res = await call('POST', `${base}/analytics/query`, {
      teamId: team,
      dataset: 'weather',
      sql: 'SELECT 1',
    })
    const opId = res.body.data.opId as string
    // Simulate the cell acking DONE with the inline query result.
    const seq = (await pool.query('select seq from plane_cell_ops where id=$1', [opId])).rows[0].seq
    const ack = await app.request(`/api/internal/clusters/${cell}/vrt/cell-ops/ack`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({
        acks: [
          {
            seq: Number(seq),
            status: 'DONE',
            result: { rows_json: '[{"x":1}]', rows: 1, truncated: false },
          },
        ],
      }),
    })
    expect(ack.status).toBe(200)
    const single = await call('GET', `${base}/analytics/ops/${opId}`)
    expect(single.body.data.op.status).toBe('DONE')
    expect(single.body.data.op.result.rows).toBe(1)
  })
})
