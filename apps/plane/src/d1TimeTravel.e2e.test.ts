/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * D1 time-travel enqueue e2e: target validation, pending-op conflict, payload
 * passthrough to the cell dispatch channel, and terminal ack visibility.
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
const TOKEN = 'd1-time-travel-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('d1 time travel e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `d1tt-${suffix}`.slice(0, 63)
  const team = `tm-${suffix}`.slice(0, 63)
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let databaseId = ''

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
    const db = await call('POST', `${base}/d1/databases`, { teamId: team, name: 'main' })
    expect(db.status).toBe(201)
    databaseId = db.body.data.database.database_id
  })

  afterAll(async () => {
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const tt = (body: unknown) => call('POST', `${base}/d1/databases/${databaseId}/time-travel`, body)

  it('validates the target shape', async () => {
    for (const body of [
      {},
      { atMs: 1, bookmark: 'x' },
      { atMs: 0 },
      { atMs: 'now' },
      { bookmark: '' },
      { atMs: 1, unexpected: true },
      // One past the largest ECMAScript Date: rendering the stored op in the
      // console would throw RangeError and break the whole history view.
      { atMs: 8640000000000001 },
      { atMs: Number.MAX_SAFE_INTEGER },
      // Inside the Date range but meaningfully in the future: not a commit
      // timestamp, only a poison pill for the ops listing.
      { atMs: Date.now() + 60 * 60 * 1000 },
    ]) {
      const res = await tt(body)
      expect(res.status).toBe(400)
    }
  })

  it('accepts a target within the client clock skew and stores it', async () => {
    // Just inside the future skew allowance: drifted client clocks must not
    // be rejected. A past timestamp is covered by the payload test below.
    const atMs = Date.now() + 60 * 1000
    const res = await tt({ atMs, dryRun: true })
    expect(res.status).toBe(202)
    const row = await pool.query('select payload from plane_d1_ops where id=$1', [
      res.body.data.opId,
    ])
    expect(row.rows[0].payload).toEqual({ atMs, dryRun: true })

    // Ack it terminal so the pending op does not conflict the rest of the suite.
    const dispatch = await call('GET', `/api/internal/clusters/${cell}/of/d1-ops`)
    const seq = dispatch.body.data.ops.find((o: any) => o.id === res.body.data.opId)?.seq
    expect(seq).toBeGreaterThan(0)
    const ack = await call('POST', `/api/internal/clusters/${cell}/of/d1-ops/ack`, {
      acks: [
        {
          seq,
          status: 'DONE',
          result: { newEpoch: 1, newLsn: 1, previousBookmark: 'pb', newBookmark: 'nb' },
        },
      ],
    })
    expect(ack.status).toBe(200)
  })

  it('enqueues with payload passthrough and blocks on pending ops', async () => {
    const res = await tt({ atMs: 1700000000000, dryRun: true })
    expect(res.status).toBe(202)
    expect(res.body.data.channel).toBe('d1')
    const opId = res.body.data.opId

    // The exact payload reaches the cell dispatch channel unchanged.
    const row = await pool.query('select kind, payload from plane_d1_ops where id=$1', [opId])
    expect(row.rows[0].kind).toBe('TIME_TRAVEL')
    expect(row.rows[0].payload).toEqual({ atMs: 1700000000000, dryRun: true })

    // While it is pending, a second time travel conflicts (a restore discards
    // everything after the target -- it must never race other work).
    const conflict = await tt({ bookmark: 'bm' })
    expect(conflict.status).toBe(409)

    // The op is visible in the database ops listing — with its payload, so a
    // console restore history can show the target of pending/failed ops that
    // have no outcome yet.
    const ops = await call('GET', `${base}/d1/databases/${databaseId}/ops`)
    expect(ops.status).toBe(200)
    const mine = ops.body.data.ops.find((o: any) => o.id === opId)
    expect(mine).toMatchObject({
      kind: 'TIME_TRAVEL',
      status: 'PENDING',
      payload: { atMs: 1700000000000, dryRun: true },
    })

    // Acking it terminal (simulating the cell) unblocks further restores.
    const dispatch = await call('GET', `/api/internal/clusters/${cell}/of/d1-ops`)
    const seq = dispatch.body.data.ops.find((o: any) => o.id === opId)?.seq
    expect(seq).toBeGreaterThan(0)
    const ack = await call('POST', `/api/internal/clusters/${cell}/of/d1-ops/ack`, {
      acks: [
        {
          seq,
          status: 'DONE',
          result: { newEpoch: 2, newLsn: 5, previousBookmark: 'pb', newBookmark: 'nb' },
        },
      ],
    })
    expect(ack.status).toBe(200)

    const after = await tt({ bookmark: 'pb' })
    expect(after.status).toBe(202)
    const row2 = await pool.query('select payload from plane_d1_ops where id=$1', [
      after.body.data.opId,
    ])
    expect(row2.rows[0].payload).toEqual({ bookmark: 'pb' })

    // Ack the follow-up restore too: a pending structural op also blocks
    // queries (#883), and the next test runs one against this database.
    const dispatch2 = await call('GET', `/api/internal/clusters/${cell}/of/d1-ops`)
    const seq2 = dispatch2.body.data.ops.find((o: any) => o.id === after.body.data.opId)?.seq
    expect(seq2).toBeGreaterThan(0)
    const ack2 = await call('POST', `/api/internal/clusters/${cell}/of/d1-ops/ack`, {
      acks: [
        {
          seq: seq2,
          status: 'DONE',
          result: { newEpoch: 3, newLsn: 6, previousBookmark: 'nb', newBookmark: 'pb2' },
        },
      ],
    })
    expect(ack2.status).toBe(200)
  })

  it('keeps user-SQL op payloads out of the ops listing', async () => {
    // EXECUTE/MIGRATIONS_APPLY payloads carry user SQL: unlike TIME_TRAVEL
    // target metadata they must stay server-side.
    const query = await call('POST', `${base}/d1/databases/${databaseId}/query`, {
      sql: 'select 1',
    })
    expect(query.status).toBe(202)
    const ops = await call('GET', `${base}/d1/databases/${databaseId}/ops`)
    const mine = ops.body.data.ops.find((o: any) => o.id === query.body.data.opId)
    expect(mine).toMatchObject({ kind: 'EXECUTE' })
    expect(mine).not.toHaveProperty('payload')
    // clean up: never leave a PENDING op behind — it would 409 the next test's restores
    const dispatch = await call('GET', `/api/internal/clusters/${cell}/of/d1-ops`)
    const seq = dispatch.body.data.ops.find((o: any) => o.id === query.body.data.opId)?.seq
    expect(seq).toBeGreaterThan(0)
    await call('POST', `/api/internal/clusters/${cell}/of/d1-ops/ack`, {
      acks: [{ seq, status: 'DONE', result: { results: [] } }],
    })
  })
})
