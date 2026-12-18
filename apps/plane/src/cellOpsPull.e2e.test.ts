/**
 * Cell-ops pull page contract (#1326): the plane honours `?limit=` (default
 * 64, hard cap 100, invalid values are a 400), stamps delivery on every op
 * it offers, and lets a new op for an unrelated resource past a first page
 * of still-waiting ops on the very next pull — without ever offering a
 * later op for a resource ahead of its earlier pending op.
 *
 * Requires DATABASE_URL (CI provides Postgres); skipped otherwise.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { cellOpsPullScanLimit } from './internal/cellOpsRoutes.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'cellops-pull-e2e-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

interface PulledOp {
  id: string
  seq: number
  kind: string
  workerId: string
  resourceKey: string
}

maybe('cell-ops pull page contract e2e', () => {
  const suffix = Math.random().toString(16).slice(2, 10)
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let opCounter = 0

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: { put: async () => ({ key: 'x', sha256: 'x' }), get: async () => null } as never,
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('e2e-signing-secret-0123456789abcdef'),
    })
  })
  afterAll(async () => {
    await pool.end()
  })

  async function freshCell(label: string): Promise<string> {
    const cell = `pull-${label}-${suffix}`
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
       on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    return cell
  }

  async function insertOp(cell: string, kind: string, resourceKey: string): Promise<string> {
    const id = `pull-op-${suffix}-${opCounter++}`
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload)
       values ($1,$2,'',$3,$4,'{}'::jsonb)`,
      [id, cell, resourceKey, kind]
    )
    return id
  }

  async function insertPrefixOps(
    cell: string,
    label: string,
    count: number,
    delivered: boolean
  ): Promise<void> {
    await pool.query(
      `insert into plane_cell_ops
        (id, cell_id, worker_id, resource_key, kind, payload, delivered_at, last_delivered_at)
       select
        $2 || '-' || g,
        $1,
        '',
        $3 || '-' || g,
        'KV_PUT',
        '{}'::jsonb,
        case when $5 then now() - interval '1 minute' else null end,
        case when $5 then now() - interval '1 minute' else null end
       from generate_series(1, $4) as g`,
      [cell, `pull-prefix-${suffix}-${label}`, `ns-prefix-${label}`, count, delivered]
    )
  }

  async function pull(cell: string, query = ''): Promise<{ status: number; ops: PulledOp[] }> {
    const res = await app.request(`/api/internal/clusters/${cell}/of/cell-ops${query}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const body = (await res.json()) as { data?: { ops?: PulledOp[] } }
    return { status: res.status, ops: body.data?.ops ?? [] }
  }

  async function ackOp(cell: string, id: string): Promise<{ acked: number; malformed: number }> {
    const {
      rows: [row],
    } = await pool.query('select seq from plane_cell_ops where cell_id=$1 and id=$2', [cell, id])
    const res = await app.request(`/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ acks: [{ seq: Number(row.seq), status: 'DONE', result: {} }] }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data?: { acked?: number; malformed?: number } }
    return { acked: body.data?.acked ?? 0, malformed: body.data?.malformed ?? 0 }
  }

  async function expectScanBoundaryOrder(
    label: string,
    prefixCount: number,
    limit: number
  ): Promise<void> {
    const cell = await freshCell(label)
    await insertPrefixOps(cell, label, prefixCount, true)
    const resourceKey = `ns-scan-boundary-${label}`
    const earlierId = await insertOp(cell, 'KV_PUT', resourceKey)
    await pool.query(
      `update plane_cell_ops set delivered_at = now(), last_delivered_at = now()
       where cell_id=$1 and id=$2`,
      [cell, earlierId]
    )
    const laterId = await insertOp(cell, 'KV_PUT', resourceKey)
    const chainedId = await insertOp(cell, 'KV_PUT', resourceKey)
    const unrelatedFreshId = await insertOp(cell, 'KV_PUT', `ns-scan-unrelated-${label}`)

    const beforeAck = await pull(cell, `?limit=${limit}`)
    expect(beforeAck.status).toBe(200)
    expect(beforeAck.ops).toHaveLength(limit)
    const beforeIds = beforeAck.ops.map((op) => op.id)
    if (beforeIds.includes(laterId)) {
      expect(beforeIds).toContain(earlierId)
      expect(beforeIds.indexOf(earlierId)).toBeLessThan(beforeIds.indexOf(laterId))
    }
    if (beforeIds.includes(chainedId)) {
      expect(beforeIds).toContain(laterId)
      expect(beforeIds.indexOf(laterId)).toBeLessThan(beforeIds.indexOf(chainedId))
    }
    expect(beforeIds).toContain(unrelatedFreshId)

    const ack = await ackOp(cell, earlierId)
    expect(ack).toEqual({ acked: 1, malformed: 0 })
    const afterAck = await pull(cell, `?limit=${limit}`)
    expect(afterAck.status).toBe(200)
    expect(afterAck.ops.map((op) => op.id)).toContain(laterId)
  }

  it('honours limit 1, 64, the default, and the hard cap, and rejects invalid values', async () => {
    const cell = await freshCell('limits')
    const ids: string[] = []
    for (let i = 0; i < 130; i++) ids.push(await insertOp(cell, 'KV_PUT', `ns-limit-${i}`))

    const one = await pull(cell, '?limit=1')
    expect(one.status).toBe(200)
    expect(one.ops).toHaveLength(1)
    expect(one.ops[0]?.id).toBe(ids[0])

    const sixtyFour = await pull(cell, '?limit=64')
    expect(sixtyFour.status).toBe(200)
    expect(sixtyFour.ops).toHaveLength(64)

    const byDefault = await pull(cell)
    expect(byDefault.status).toBe(200)
    expect(byDefault.ops).toHaveLength(64)

    const aboveCap = await pull(cell, '?limit=100000')
    expect(aboveCap.status).toBe(200)
    expect(aboveCap.ops).toHaveLength(100)

    for (const bad of ['?limit=0', '?limit=-1', '?limit=abc', '?limit=1.5', '?limit=']) {
      const res = await pull(cell, bad)
      expect(res.status, bad).toBe(400)
    }

    // Every op the pulls offered is counted as delivered exactly once by now:
    // all 130 have been offered at least once across the pages above.
    const { rows } = await pool.query(
      `select count(*)::int as offered from plane_cell_ops
        where cell_id=$1 and delivered_at is not null`,
      [cell]
    )
    expect(rows[0].offered).toBe(130)
  })

  it('shows a new op for another resource on the pull right after a full first page went waiting', async () => {
    const cell = await freshCell('waiting')
    const waitingIds: string[] = []
    for (let i = 0; i < 150; i++)
      waitingIds.push(await insertOp(cell, 'CONTAINER_VOLUME_BACKUP', `vol-wait-${i}`))

    const first = await pull(cell, '?limit=64')
    expect(first.ops).toHaveLength(64)
    const firstPageIds = new Set(first.ops.map((op) => op.id))

    const freshId = await insertOp(cell, 'KV_PUT', 'ns-fresh')
    const second = await pull(cell, '?limit=64')
    expect(second.ops).toHaveLength(64)
    expect(second.ops.map((op) => op.id)).toContain(freshId)
    // At most the reserved quarter of the page is re-checks of waiting ops;
    // the rest is first claims that were queued behind the first page.
    const rechecks = second.ops.filter((op) => firstPageIds.has(op.id))
    expect(rechecks.length).toBeLessThanOrEqual(16)
    // The page itself is in seq order.
    const seqs = second.ops.map((op) => op.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
  })

  it('applies the same limit contract to the d1-ops pull', async () => {
    const cell = await freshCell('d1limit')
    for (let i = 0; i < 70; i++) {
      await pool.query(
        `insert into plane_d1_ops (id, cell_id, database_id, kind, payload)
         values ($1,$2,$3,'EXECUTE','{}'::jsonb)`,
        [`pull-d1-op-${suffix}-${i}`, cell, `db-${i}`]
      )
    }
    const pullD1 = async (query = '') => {
      const res = await app.request(`/api/internal/clusters/${cell}/of/d1-ops${query}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      const body = (await res.json()) as { data?: { ops?: unknown[] } }
      return { status: res.status, ops: body.data?.ops ?? [] }
    }
    expect((await pullD1('?limit=1')).ops).toHaveLength(1)
    expect((await pullD1('?limit=64')).ops).toHaveLength(64)
    expect((await pullD1()).ops).toHaveLength(64)
    expect((await pullD1('?limit=100000')).ops).toHaveLength(70)
    expect((await pullD1('?limit=0')).status).toBe(400)
    expect((await pullD1('?limit=abc')).status).toBe(400)
  })

  it('preserves per-resource order across pulls while a resource head waits', async () => {
    const cell = await freshCell('order')
    const headId = await insertOp(cell, 'KV_PUT', 'ns-order')
    const secondId = await insertOp(cell, 'KV_PUT', 'ns-order')
    const thirdId = await insertOp(cell, 'KV_PUT', 'ns-order')
    const otherIds: string[] = []
    for (let i = 0; i < 20; i++) otherIds.push(await insertOp(cell, 'KV_PUT', `ns-other-${i}`))
    // The resource head was delivered long ago (waiting on the cell), and
    // every other op was delivered even earlier, so rotation reaches the
    // others first: the head's successors must not jump ahead of it.
    await pool.query(
      `update plane_cell_ops set delivered_at = now() - interval '2 minutes',
        last_delivered_at = now() - interval '2 minutes'
      where cell_id=$1 and id = any($2::text[])`,
      [cell, otherIds]
    )
    await pool.query(
      `update plane_cell_ops set delivered_at = now() - interval '1 minute',
        last_delivered_at = now() - interval '1 minute'
      where id=$1`,
      [headId]
    )

    let headSeenInEarlierPage = false
    let headPageSeen = false
    for (let round = 0; round < 10; round++) {
      const page = await pull(cell, '?limit=8')
      expect(page.status).toBe(200)
      const ids = page.ops.map((op) => op.id)
      const seqs = page.ops.map((op) => op.seq)
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
      if (ids.includes(secondId)) {
        expect(headSeenInEarlierPage || ids.includes(headId)).toBe(true)
      }
      if (ids.includes(thirdId)) {
        expect(ids.includes(secondId)).toBe(true)
      }
      if (ids.includes(headId)) {
        headSeenInEarlierPage = true
        headPageSeen = true
      }
    }
    expect(headPageSeen).toBe(true)
  })

  const defaultScanLimit = cellOpsPullScanLimit(64)
  it.each([defaultScanLimit - 1, defaultScanLimit])(
    'keeps per-resource order across the recheck scan boundary with %i waiting ops',
    async (prefixCount) => {
      await expectScanBoundaryOrder(`boundary-${prefixCount}`, prefixCount, 64)
    }
  )

  it('keeps per-resource order beyond the scan window on a one-op page', async () => {
    await expectScanBoundaryOrder('boundary-limit-1', cellOpsPullScanLimit(1), 1)
  })

  it('keeps per-resource order across the first-claim scan boundary', async () => {
    const cell = await freshCell('first-claim-boundary')
    const prefixCount = cellOpsPullScanLimit(2)
    await insertPrefixOps(cell, 'first-claim-boundary', prefixCount, false)
    const resourceKey = `ns-first-claim-boundary-${suffix}`
    await insertOp(cell, 'KV_PUT', resourceKey)
    const laterId = await insertOp(cell, 'KV_PUT', resourceKey)
    await pool.query(
      `update plane_cell_ops set delivered_at = now(), last_delivered_at = now()
       where cell_id=$1 and id=$2`,
      [cell, laterId]
    )

    const page = await pull(cell, '?limit=2')
    expect(page.status).toBe(200)
    expect(page.ops).toHaveLength(2)
    expect(page.ops.map((op) => op.id)).not.toContain(laterId)
  })

  it('stamps delivered_at on the d1-ops pull and never offers expired ops (#1774)', async () => {
    const cell = await freshCell('d1pull')
    const opId = `d1-pull-op-${suffix}`
    await pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload)
       values ($1,$2,'db-pull','EXECUTE','{"sql":"select 1"}'::jsonb)`,
      [opId, cell]
    )
    const pullD1 = async () => {
      const res = await app.request(`/api/internal/clusters/${cell}/of/d1-ops`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      const body = (await res.json()) as { data?: { ops?: { id: string }[] } }
      return { status: res.status, ops: body.data?.ops ?? [] }
    }

    const first = await pullD1()
    expect(first.status).toBe(200)
    expect(first.ops.map((op) => op.id)).toContain(opId)
    const stamped = (await pool.query('select delivered_at from plane_d1_ops where id=$1', [opId]))
      .rows[0].delivered_at
    expect(stamped).not.toBeNull()

    // Re-offering a still-PENDING op does not move the first-delivery stamp.
    const second = await pullD1()
    expect(second.ops.map((op) => op.id)).toContain(opId)
    const restamped = (
      await pool.query('select delivered_at from plane_d1_ops where id=$1', [opId])
    ).rows[0].delivered_at
    expect(new Date(restamped).getTime()).toBe(new Date(stamped).getTime())

    // Past expiry the pull stops offering the op entirely.
    await pool.query(
      "update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1",
      [opId]
    )
    const expired = await pullD1()
    expect(expired.ops.map((op) => op.id)).not.toContain(opId)
  })
})
