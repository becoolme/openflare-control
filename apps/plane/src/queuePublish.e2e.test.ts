/**
 * Queue publish e2e: POST /queues/:id/messages mints a QUEUE_SEND cell-op
 * with server-injected scope (tenantId/queueId from the signed registry
 * row, never the client) and hex-encoded bodies for the of-sql wire shape.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'queue-publish-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0003')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('queue publish e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `qpub-${suffix}`
  const team = `team-${suffix}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let queueId = ''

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
      signing: resolvePlaneSigningKey('queue-publish-signing-secret-0123456789'),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      'insert into plane_teams (team_id, name) values ($1,$2) on conflict (team_id) do nothing',
      [team, 'qpub']
    )
    const res = await app.request(`/api/v1/cells/${cell}/queues`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ teamId: team, name: 'pubq' }),
    })
    expect(res.status).toBe(201)
    queueId = (await res.json()).data.queue.queue_id
  })
  afterAll(async () => {
    await pool.end()
  })

  const publish = (body: unknown) =>
    app.request(`/api/v1/cells/${cell}/queues/${queueId}/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify(body),
    })

  it('mints a QUEUE_SEND op with server-injected scope and hex bodies', async () => {
    const res = await publish({ messages: [{ body: 'hello queue', contentType: 'text' }] })
    expect(res.status).toBe(202)
    const body = await res.json()
    expect(body.data.channel).toBe('cell')
    expect(body.data.messages).toBe(1)
    const op = await pool.query('select * from plane_cell_ops where id=$1', [body.data.opId])
    expect(op.rowCount).toBe(1)
    const row = op.rows[0]
    expect(row.kind).toBe('QUEUE_SEND')
    expect(row.resource_key).toBe(queueId)
    expect(row.payload.tenantId).toBe(team)
    expect(row.payload.queueId).toBe(queueId)
    expect(row.payload.messages[0].body).toBe(Buffer.from('hello queue', 'utf8').toString('hex'))
    expect(row.payload.messages[0].delaySecs).toBe(0)
    expect(row.status).toBe('PENDING')
    // No client expiry: bounded default, or a lost op never reaps.
    expect(row.expires_at).not.toBeNull()
    const ttlMs = new Date(row.expires_at).getTime() - Date.now()
    expect(ttlMs).toBeGreaterThan(50 * 60_000)
    expect(ttlMs).toBeLessThanOrEqual(61 * 60_000)
  })

  it('decodes base64 bodies for bytes messages and rejects bad base64', async () => {
    const raw = Buffer.from([0, 1, 2, 0xfe, 0xff])
    const res = await publish({
      messages: [{ body: raw.toString('base64'), contentType: 'bytes', encoding: 'base64' }],
    })
    expect(res.status).toBe(202)
    const { data } = await res.json()
    const op = await pool.query('select payload from plane_cell_ops where id=$1', [data.opId])
    expect(op.rows[0].payload.messages[0].body).toBe(raw.toString('hex'))
    expect(op.rows[0].payload.messages[0].contentType).toBe('bytes')
    await pool.query('delete from plane_cell_ops where id=$1', [data.opId])

    const bad = [
      { body: 'not base64!', contentType: 'bytes', encoding: 'base64' },
      { body: 'AAE=', contentType: 'text', encoding: 'base64' },
      { body: 'AAE', contentType: 'bytes', encoding: 'base64' },
    ]
    for (const m of bad) expect((await publish({ messages: [m] })).status).toBe(400)
  })

  it('rejects invalid shapes fail-closed', async () => {
    expect((await publish({ messages: [] })).status).toBe(400)
    expect((await publish({ messages: [{ body: '' }] })).status).toBe(400)
    expect((await publish({ messages: [{ body: 'x', delaySecs: 86401 }] })).status).toBe(400)
    expect((await publish({ messages: [{ body: 'x', injected: true }] })).status).toBe(400)
    const ops = await pool.query(
      "select count(*)::int as n from plane_cell_ops where kind='QUEUE_SEND' and cell_id=$1",
      [cell]
    )
    expect(ops.rows[0].n).toBe(1)
  })

  it('rejects oversized aggregates and unknown queues', async () => {
    const big = 'x'.repeat(200 * 1024)
    const res = await publish({ messages: [{ body: big }, { body: big }] })
    expect(res.status).toBe(400)
    const missingId = queueId.slice(0, -1) + (queueId.endsWith('0') ? '1' : '0')
    const missing = await app.request(`/api/v1/cells/${cell}/queues/${missingId}/messages`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ messages: [{ body: 'x' }] }),
    })
    expect(missing.status).toBe(404)
  })

  it('replays the original op for a retried keyed send', async () => {
    const body = { messages: [{ body: 'pay once' }], idempotencyKey: `send-${suffix}` }
    const first = await publish(body)
    expect(first.status).toBe(202)
    const firstBody = await first.json()
    // The response was "lost": the client retries the identical POST.
    const retry = await publish(body)
    expect(retry.status).toBe(202)
    const retryBody = await retry.json()
    expect(retryBody.data.opId).toBe(firstBody.data.opId)
    const ops = await pool.query('select count(*)::int as n from plane_cell_ops where id=$1', [
      firstBody.data.opId,
    ])
    expect(ops.rows[0].n).toBe(1)

    // The header form is the same key space.
    const headerRetry = await app.request(`/api/v1/cells/${cell}/queues/${queueId}/messages`, {
      method: 'POST',
      headers: { ...json, 'idempotency-key': `send-${suffix}` },
      body: JSON.stringify({ messages: [{ body: 'pay once' }] }),
    })
    expect(headerRetry.status).toBe(202)
    expect((await headerRetry.json()).data.opId).toBe(firstBody.data.opId)

    // Same key, different payload: a client bug, not a retry — refuse
    // rather than silently dropping the new messages or duplicating.
    const conflict = await publish({
      messages: [{ body: 'different' }],
      idempotencyKey: `send-${suffix}`,
    })
    expect(conflict.status).toBe(409)
    const mismatch = await app.request(`/api/v1/cells/${cell}/queues/${queueId}/messages`, {
      method: 'POST',
      headers: { ...json, 'idempotency-key': 'one-key' },
      body: JSON.stringify({ messages: [{ body: 'pay once' }], idempotencyKey: 'other-key' }),
    })
    expect(mismatch.status).toBe(400)
  })

  it('requires admin auth', async () => {
    const res = await app.request(`/api/v1/cells/${cell}/queues/${queueId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ body: 'x' }] }),
    })
    expect(res.status).toBe(401)
  })
})
