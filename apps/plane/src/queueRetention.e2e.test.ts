/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Queue message-retention e2e: create/patch validate the whole-second bounds,
 * a requested retention mints a QUEUE_CONFIG cell-op with server-injected
 * scope, the op is refused with 409 on a cell that does not report the
 * queueMessageRetention capability, and the effective retention reported by
 * the cell surfaces in queue stats.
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
const TOKEN = 'queue-retention-e2e-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('queue message retention e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const capableCell = `qret-cap-${suffix}`
  const plainCell = `qret-plain-${suffix}`
  const team = `team-${suffix}`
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
      secrets: createSecretsCipher('test-secrets-cipher-key-0004'),
      signing: resolvePlaneSigningKey('queue-retention-signing-secret-0123456'),
    })
    for (const cell of [capableCell, plainCell]) {
      expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
      await pool.query(
        'insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2) on conflict do nothing',
        [cell, createHash('sha256').update(TOKEN).digest('hex')]
      )
    }
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      capableCell,
      JSON.stringify({ queue: true, queueMessageRetention: true }),
    ])
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      plainCell,
      JSON.stringify({ queue: true }),
    ])
    expect(
      (await call('POST', '/api/v1/teams', { teamId: team, name: 'Queue retention' })).status
    ).toBe(201)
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

  const createQueue = (cell: string, name: string, extra: Record<string, unknown> = {}) =>
    call('POST', `/api/v1/cells/${cell}/queues`, { teamId: team, name, ...extra })

  it('creates a queue with retention and mints a scoped QUEUE_CONFIG op', async () => {
    const res = await createQueue(capableCell, 'ret-set', {
      messageRetentionPeriodSeconds: 1_209_600,
    })
    expect(res.status).toBe(201)
    const queue = res.body.data.queue
    expect(queue.message_retention_period_seconds).toBe(1_209_600)
    expect(res.body.data.configOp).toBeTruthy()
    expect(res.body.data.configOp.channel).toBe('cell')
    const op = await pool.query('select * from plane_cell_ops where id=$1', [
      res.body.data.configOp.opId,
    ])
    expect(op.rowCount).toBe(1)
    const row = op.rows[0]
    expect(row.kind).toBe('QUEUE_CONFIG')
    expect(row.cell_id).toBe(capableCell)
    expect(row.resource_key).toBe(queue.queue_id)
    expect(row.payload.tenantId).toBe(team)
    expect(row.payload.queueId).toBe(queue.queue_id)
    expect(row.payload.messageRetentionPeriodSeconds).toBe(1_209_600)
    expect(row.status).toBe('PENDING')
    expect(row.expires_at).not.toBeNull()
  })

  it('creates a queue without retention and no config op', async () => {
    const res = await createQueue(plainCell, 'ret-unset')
    expect(res.status).toBe(201)
    expect(res.body.data.queue.message_retention_period_seconds).toBeNull()
    expect(res.body.data.configOp).toBeUndefined()
    const ops = await pool.query(
      "select 1 from plane_cell_ops where kind='QUEUE_CONFIG' and resource_key=$1",
      [res.body.data.queue.queue_id]
    )
    expect(ops.rowCount).toBe(0)
  })

  it('rejects out-of-range and fractional retention on create', async () => {
    for (const value of [59, 1_209_601, 60.5, '3600', 0, -60]) {
      const res = await createQueue(capableCell, `ret-bad-${JSON.stringify(value)}`.slice(0, 60), {
        messageRetentionPeriodSeconds: value,
      })
      expect(res.status).toBe(400)
    }
    // Boundary values are accepted.
    expect(
      (await createQueue(capableCell, 'ret-min', { messageRetentionPeriodSeconds: 60 })).status
    ).toBe(201)
    expect(
      (await createQueue(capableCell, 'ret-max', { messageRetentionPeriodSeconds: 1_209_600 }))
        .status
    ).toBe(201)
  })

  it('refuses a requested retention on a cell without the capability', async () => {
    const res = await createQueue(plainCell, 'ret-refused', { messageRetentionPeriodSeconds: 3600 })
    expect(res.status).toBe(409)
    expect(res.body.error.message).toContain('message retention')
    const listed = await call('GET', `/api/v1/cells/${plainCell}/queues?teamId=${team}`)
    expect(
      (listed.body.data.queues as { name: string }[]).some((q) => q.name === 'ret-refused')
    ).toBe(false)
  })

  it('replays create idempotently but conflicts on a different retention', async () => {
    const first = await createQueue(capableCell, 'ret-idem', {
      messageRetentionPeriodSeconds: 3600,
    })
    expect(first.status).toBe(201)
    const same = await createQueue(capableCell, 'ret-idem', { messageRetentionPeriodSeconds: 3600 })
    expect(same.status).toBe(200)
    expect(same.body.data.queue.queue_id).toBe(first.body.data.queue.queue_id)
    const noRetention = await createQueue(capableCell, 'ret-idem')
    expect(noRetention.status).toBe(200)
    const different = await createQueue(capableCell, 'ret-idem', {
      messageRetentionPeriodSeconds: 7200,
    })
    expect(different.status).toBe(409)
    expect(different.body.error.message).toContain('use PATCH')
    // The conflicting replay must not mint another mutation op.
    const ops = await pool.query(
      "select count(*)::int as n from plane_cell_ops where kind='QUEUE_CONFIG' and resource_key=$1",
      [first.body.data.queue.queue_id]
    )
    expect(ops.rows[0].n).toBe(1)
  })

  it('patches retention on a capable cell, ordered per queue', async () => {
    const created = await createQueue(capableCell, 'ret-patch')
    expect(created.status).toBe(201)
    const queueId = created.body.data.queue.queue_id

    const first = await call('PATCH', `/api/v1/cells/${capableCell}/queues/${queueId}`, {
      messageRetentionPeriodSeconds: 86_400,
    })
    expect(first.status).toBe(200)
    expect(first.body.data.queue.message_retention_period_seconds).toBe(86_400)
    expect(first.body.data.configOp).toBeTruthy()

    const second = await call('PATCH', `/api/v1/cells/${capableCell}/queues/${queueId}`, {
      messageRetentionPeriodSeconds: 1_209_600,
    })
    expect(second.status).toBe(200)
    expect(second.body.data.queue.message_retention_period_seconds).toBe(1_209_600)

    const ops = await pool.query(
      `select seq, payload from plane_cell_ops
        where kind='QUEUE_CONFIG' and resource_key=$1 order by seq`,
      [queueId]
    )
    expect(ops.rowCount).toBe(2)
    expect(Number(ops.rows[0].seq)).toBeLessThan(Number(ops.rows[1].seq))
    // The op stream replays in seq order on the cell, so the later value
    // must be the later row or a redelivery would end on the wrong retention.
    expect(ops.rows[0].payload.messageRetentionPeriodSeconds).toBe(86_400)
    expect(ops.rows[1].payload.messageRetentionPeriodSeconds).toBe(1_209_600)

    const listed = await call('GET', `/api/v1/cells/${capableCell}/queues?teamId=${team}`)
    const row = (
      listed.body.data.queues as { queue_id: string; message_retention_period_seconds: number }[]
    ).find((q) => q.queue_id === queueId)
    expect(row?.message_retention_period_seconds).toBe(1_209_600)
  })

  it('rejects invalid patch bodies', async () => {
    const created = await createQueue(capableCell, 'ret-patch-bad')
    const queueId = created.body.data.queue.queue_id
    for (const body of [
      {},
      { messageRetentionPeriodSeconds: 59 },
      { messageRetentionPeriodSeconds: 1_209_601 },
      { messageRetentionPeriodSeconds: 300.5 },
      { messageRetentionPeriodSeconds: null },
      { messageRetentionPeriodSeconds: 300, stray: true },
    ]) {
      const res = await call('PATCH', `/api/v1/cells/${capableCell}/queues/${queueId}`, body)
      expect(res.status).toBe(400)
    }
    // Nothing landed in the catalog or the op stream.
    const [row] = (
      await pool.query(
        'select message_retention_period_seconds from plane_queues where queue_id=$1',
        [queueId]
      )
    ).rows
    expect(row.message_retention_period_seconds).toBeNull()
    const ops = await pool.query(
      "select count(*)::int as n from plane_cell_ops where kind='QUEUE_CONFIG' and resource_key=$1",
      [queueId]
    )
    expect(ops.rows[0].n).toBe(0)
  })

  it('refuses a retention patch on a cell without the capability, atomically', async () => {
    const created = await createQueue(plainCell, 'ret-patch-refused')
    expect(created.status).toBe(201)
    const queueId = created.body.data.queue.queue_id
    const res = await call('PATCH', `/api/v1/cells/${plainCell}/queues/${queueId}`, {
      deliveryDelaySeconds: 5,
      messageRetentionPeriodSeconds: 3600,
    })
    expect(res.status).toBe(409)
    // The whole patch is refused: no partial catalog write, no op.
    const [row] = (
      await pool.query(
        'select delivery_delay_seconds, message_retention_period_seconds from plane_queues where queue_id=$1',
        [queueId]
      )
    ).rows
    expect(row.delivery_delay_seconds).toBeNull()
    expect(row.message_retention_period_seconds).toBeNull()
    const ops = await pool.query(
      "select count(*)::int as n from plane_cell_ops where resource_key=$1 and kind='QUEUE_CONFIG'",
      [queueId]
    )
    expect(ops.rows[0].n).toBe(0)
    // A delay-only patch needs no capability and still works.
    const delayOnly = await call('PATCH', `/api/v1/cells/${plainCell}/queues/${queueId}`, {
      deliveryDelaySeconds: 5,
    })
    expect(delayOnly.status).toBe(200)
    expect(delayOnly.body.data.queue.delivery_delay_seconds).toBe(5)
    expect(delayOnly.body.data.configOp).toBeUndefined()
  })

  it('exposes the cell-reported effective retention in queue stats', async () => {
    const created = await createQueue(capableCell, 'ret-stats', {
      messageRetentionPeriodSeconds: 604_800,
    })
    const queueId = created.body.data.queue.queue_id
    const statsBefore = await call('GET', `/api/v1/cells/${capableCell}/queues/${queueId}/stats`)
    expect(statsBefore.status).toBe(200)
    expect(statsBefore.body.data.messageRetentionMs).toBeNull()

    const fixture = JSON.parse(
      await readFile(
        new URL('../../../packages/control/test/fixtures/cell-report.json', import.meta.url),
        'utf8'
      )
    )
    const now = Date.now()
    fixture.cellId = capableCell
    fixture.sampledAtMs = now
    fixture.windowMs = 30_000
    fixture.resources.sampledAtMs = now
    fixture.resources.queues = {
      [queueId]: {
        backlog: 0,
        backlogBytes: 0,
        oldestMessageTimestampMs: null,
        messageRetentionMs: 604_800_000,
        visible: 0,
        inFlight: 0,
        delayed: 0,
        dead: 0,
      },
    }
    const report = await call('POST', `/api/internal/clusters/${capableCell}/of/metrics`, fixture)
    expect(report.status).toBe(200)

    const stats = await call('GET', `/api/v1/cells/${capableCell}/queues/${queueId}/stats`)
    expect(stats.status).toBe(200)
    expect(stats.body.data.messageRetentionMs).toBe(604_800_000)
  })
})
