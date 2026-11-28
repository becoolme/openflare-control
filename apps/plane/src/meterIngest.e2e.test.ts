/**
 * Meter batch ingestion e2e: the runtime's per-worker usage batches land in
 * plane_meter_batches over the internal channel. Dedupe on the sender tuple
 * (podId, bootId, seq) — retried pushes must not double-count a window.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'meter-ingest-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0002')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const batch = (seq: number) => ({
  schemaVersion: 1,
  podId: 'pod-0',
  bootId: 'boot-1',
  seq,
  windowStart: '2026-11-28T15:00:00.000Z',
  windowEnd: '2026-11-28T15:00:30.000Z',
  entries: [
    {
      workerId: 'team:w',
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
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `meter-${suffix}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const path = `/api/internal/clusters/${cell}/vrt/meter/batch`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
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
  })
  afterAll(async () => {
    await pool.end()
  })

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
      windowStart: '2026-11-28T15:01:00.000Z',
      windowEnd: '2026-11-28T15:01:30.000Z',
    })
    await post({
      ...batch(22),
      windowStart: '2026-11-28T15:02:00.000Z',
      windowEnd: '2026-11-28T15:02:30.000Z',
      entries: [
        {
          workerId: 'other:x',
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
    const mine = body.data.workers.find((w: { workerId: string }) => w.workerId === 'team:w')
    expect(mine.requests).toBe(126)
    expect(mine.errors).toBe(3)
    expect(mine.responseBytes).toBe(12288)
    expect(mine.subrequests.kv).toBe(9)
    const other = body.data.workers.find((w: { workerId: string }) => w.workerId === 'other:x')
    expect(other.cronInvocations).toBe(2)
    const filtered = await app.request(
      `/api/v1/cells/${cell}/usage?windowMs=604800000&teamId=team`,
      {
        headers: { authorization: `Bearer ${TOKEN}` },
      }
    )
    const filteredBody = await filtered.json()
    expect(filteredBody.data.workers.map((w: { workerId: string }) => w.workerId)).toEqual([
      'team:w',
    ])
  })
})
