/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Queue DROP ack e2e: the plane must not retire a queue when the cell reports
 * `success:true,dropped:false` after the plane observed queue state.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'queue-drop-e2e-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('queue DROP ack e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `qdrop-${suffix}`
  const team = `team-${suffix}`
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
      signing: resolvePlaneSigningKey('queue-drop-signing-secret-0123456789'),
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query('insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)', [
      cell,
      createHash('sha256').update(TOKEN).digest('hex'),
    ])
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'Queue drop' })).status).toBe(
      201
    )
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      JSON.stringify({ d1: true, d1CellOps: true, queue: true }),
    ])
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

  async function ackCellOp(opId: string, result: Record<string, unknown>): Promise<void> {
    const listed = await call('GET', `${base}/cell-ops`)
    const op = (listed.body.data.ops as { id: string; seq: number }[]).find((o) => o.id === opId)
    expect(op).toBeTruthy()
    const ack = await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [{ seq: op!.seq, status: 'DONE', result }],
    })
    expect(ack.body.data.acked).toBe(1)
  }

  it('does not retire a queue when a DROP ack contradicts observed state', async () => {
    const create = await call('POST', `${base}/queues`, { teamId: team, name: 'used' })
    expect(create.status).toBe(201)
    const queueId = create.body.data.queue.queue_id as string
    const publish = await call('POST', `${base}/queues/${queueId}/messages`, {
      messages: [{ body: 'undelivered', contentType: 'text' }],
    })
    expect(publish.status).toBe(202)
    await ackCellOp(publish.body.data.opId, { sent: 1 })

    const firstDrop = await call('DELETE', `${base}/queues/${queueId}`)
    expect(firstDrop.status).toBe(202)
    await ackCellOp(firstDrop.body.data.opId, { success: true, dropped: false })
    const failed = await call('GET', `${base}/ops/${firstDrop.body.data.opId}`)
    expect(failed.body.data.op.status).toBe('FAILED')
    expect(failed.body.data.op.error).toContain('observed queue state')
    const stillListed = await call('GET', `${base}/queues?teamId=${team}`)
    expect(
      (stillListed.body.data.queues as { queue_id: string }[]).some((q) => q.queue_id === queueId)
    ).toBe(true)

    // The failed op is actionable: a later DELETE submits a fresh purge op.
    const retryDrop = await call('DELETE', `${base}/queues/${queueId}`)
    expect(retryDrop.status).toBe(202)
    expect(retryDrop.body.data.opId).not.toBe(firstDrop.body.data.opId)
    await ackCellOp(retryDrop.body.data.opId, { success: true, dropped: true })
    expect(
      (await call('GET', `${base}/queues?teamId=${team}`)).body.data.queues.some(
        (q: { queue_id: string }) => q.queue_id === queueId
      )
    ).toBe(false)

    // A cell that reports failure inside a DONE ack is also non-success, not
    // a successful drop that happened to drop nothing.
    const broken = await call('POST', `${base}/queues`, { teamId: team, name: 'broken' })
    expect(broken.status).toBe(201)
    const brokenId = broken.body.data.queue.queue_id as string
    const brokenDrop = await call('DELETE', `${base}/queues/${brokenId}`)
    expect(brokenDrop.status).toBe(202)
    await ackCellOp(brokenDrop.body.data.opId, { success: false, error: 'cell could not drop' })
    const brokenOp = await call('GET', `${base}/ops/${brokenDrop.body.data.opId}`)
    expect(brokenOp.body.data.op.status).toBe('FAILED')
    expect(brokenOp.body.data.op.error).toContain('cell could not drop')
    expect(
      (await call('GET', `${base}/queues?teamId=${team}`)).body.data.queues.some(
        (q: { queue_id: string }) => q.queue_id === brokenId
      )
    ).toBe(true)
  })

  it('accepts an untouched queue no-op and ignores later activity', async () => {
    const empty = await call('POST', `${base}/queues`, { teamId: team, name: 'never-used' })
    expect(empty.status).toBe(201)
    const emptyId = empty.body.data.queue.queue_id as string
    const emptyDrop = await call('DELETE', `${base}/queues/${emptyId}`)
    expect(emptyDrop.status).toBe(202)

    // A send racing the DELETE gets a later seq. It cannot prove the queue
    // existed before the DROP, and the DROP must stay an idempotent no-op.
    const raced = await call('POST', `${base}/queues/${emptyId}/messages`, {
      messages: [{ body: 'raced', contentType: 'text' }],
    })
    expect(raced.status).toBe(202)

    await ackCellOp(emptyDrop.body.data.opId, { success: true, dropped: false })
    const noop = await call('GET', `${base}/ops/${emptyDrop.body.data.opId}`)
    expect(noop.body.data.op.status).toBe('DONE')
    expect(noop.body.data.op.result).toEqual({
      success: true,
      dropped: false,
      reason: 'not-found',
    })
    expect(
      (await call('GET', `${base}/queues?teamId=${team}`)).body.data.queues.some(
        (q: { queue_id: string }) => q.queue_id === emptyId
      )
    ).toBe(false)
  })

  it('ignores a send that expired before delivery', async () => {
    const queue = await call('POST', `${base}/queues`, { teamId: team, name: 'expired-send' })
    expect(queue.status).toBe(201)
    const queueId = queue.body.data.queue.queue_id as string
    const send = await call('POST', `${base}/queues/${queueId}/messages`, {
      messages: [{ body: 'never-delivered', contentType: 'text' }],
    })
    expect(send.status).toBe(202)
    await pool.query("update plane_cell_ops set expires_at=now()-interval '1 hour' where id=$1", [
      send.body.data.opId,
    ])

    const drop = await call('DELETE', `${base}/queues/${queueId}`)
    expect(drop.status).toBe(202)
    await ackCellOp(drop.body.data.opId, { success: true, dropped: false })
    const noop = await call('GET', `${base}/ops/${drop.body.data.opId}`)
    expect(noop.body.data.op.status).toBe('DONE')
    expect(noop.body.data.op.result).toEqual({
      success: true,
      dropped: false,
      reason: 'not-found',
    })
  })
})
