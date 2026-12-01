/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * D1 migration ledger e2e: dispatch filters the ledger under the database row
 * lock, client retries reuse the same in-flight op, conflicting sets fail
 * closed, and acks record only the committed payload prefix.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'd1-migrations-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('d1 migrations ledger e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `d1m-${suffix}`.slice(0, 63)
  const team = `tm-${suffix}`.slice(0, 63)
  const base = `/api/v1/cells/${cell}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  let databaseId = ''

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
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

  const apply = (migrations: { name: string; sql: string }[]) =>
    call('POST', `${base}/d1/databases/${databaseId}/migrations`, { migrations })

  const ackSeq = async (seq: number, status: 'DONE' | 'FAILED', result: unknown) => {
    const ack = await call('POST', `/api/internal/clusters/${cell}/vrt/d1-ops/ack`, {
      acks: [{ seq, status, result }],
    })
    expect(ack.status).toBe(200)
    expect(ack.body.data.acked).toBe(1)
  }

  const ledger = async () => {
    const rows = await pool.query(
      'select name from plane_d1_migrations where database_id=$1 order by name',
      [databaseId]
    )
    return rows.rows.map((row) => row.name)
  }

  it('dispatches idempotently, records committed prefixes, and filters replays', async () => {
    const initial = [
      { name: '0001_init', sql: 'create table t(v int)' },
      { name: '0002_seed', sql: 'insert into t values (1)' },
    ]
    // Concurrent duplicate submissions serialize on the database row: exactly
    // one op exists and the retry observes the same op id.
    const [first, raced] = await Promise.all([apply(initial), apply(initial)])
    expect(first.status).toBe(202)
    expect(raced.status).toBe(202)
    expect(raced.body.data.opId).toBe(first.body.data.opId)
    expect([first.body.data.reused, raced.body.data.reused].sort()).toEqual([false, true])

    const retry = await apply(initial)
    expect(retry.status).toBe(202)
    expect(retry.body.data).toMatchObject({
      opId: first.body.data.opId,
      reused: true,
      alreadyApplied: [],
    })

    const conflict = await apply([
      ...initial,
      { name: '0003_other', sql: 'alter table t add column x int' },
    ])
    expect(conflict.status).toBe(409)

    const status = await call('GET', `${base}/d1/databases/${databaseId}/migrations/status`)
    expect(status.status).toBe(200)
    expect(status.body.data.applied).toEqual([])
    expect(status.body.data.pending).toHaveLength(1)
    expect(status.body.data.pending[0].id).toBe(first.body.data.opId)

    // DONE records exactly the declared committed prefix; the undeclared extra
    // report is dropped rather than becoming a ledger entry.
    await ackSeq(first.body.data.seq, 'DONE', {
      applied: ['0001_init', '0002_seed', '9999_evil'],
    })
    expect(await ledger()).toEqual(['0001_init', '0002_seed'])

    const list = await call('GET', `${base}/d1/databases/${databaseId}/migrations`)
    expect(list.status).toBe(200)
    expect(list.body.data.migrations.map((m: any) => m.name)).toEqual(['0001_init', '0002_seed'])

    const noop = await apply(initial)
    expect(noop.status).toBe(200)
    expect(noop.body.data).toEqual({
      status: 'NOOP',
      applied: [],
      alreadyApplied: ['0001_init', '0002_seed'],
    })

    // A FAILED ack still commits its reported prefix. The next apply sends only
    // the unapplied suffix to the cell.
    const partial = await apply([
      ...initial,
      { name: '0003_partial', sql: 'alter table t add column p int' },
      { name: '0004_rest', sql: 'alter table t add column r int' },
    ])
    expect(partial.status).toBe(202)
    let pulled = (await (
      await app.request(`/api/internal/clusters/${cell}/vrt/d1-ops`, { headers: auth })
    ).json()) as any
    let migrationOp = pulled.data.ops.find((op: any) => op.id === partial.body.data.opId)
    expect(migrationOp.payload.migrations.map((m: any) => m.name)).toEqual([
      '0003_partial',
      '0004_rest',
    ])
    await ackSeq(partial.body.data.seq, 'FAILED', { applied: ['0003_partial'] })
    expect(await ledger()).toEqual(['0001_init', '0002_seed', '0003_partial'])

    const suffixOnly = await apply([
      ...initial,
      { name: '0003_partial', sql: 'alter table t add column p int' },
      { name: '0004_rest', sql: 'alter table t add column r int' },
    ])
    expect(suffixOnly.status).toBe(202)
    expect(suffixOnly.body.data.alreadyApplied).toEqual(['0001_init', '0002_seed', '0003_partial'])
    pulled = (await (
      await app.request(`/api/internal/clusters/${cell}/vrt/d1-ops`, { headers: auth })
    ).json()) as any
    migrationOp = pulled.data.ops.find((op: any) => op.id === suffixOnly.body.data.opId)
    expect(migrationOp.payload.migrations.map((m: any) => m.name)).toEqual(['0004_rest'])

    // A report for the second name without the first is not a committed prefix
    // and must not make the first migration disappear from future retries.
    await ackSeq(suffixOnly.body.data.seq, 'FAILED', { applied: ['bogus'] })
    expect(await ledger()).toEqual(['0001_init', '0002_seed', '0003_partial'])
    const retryRest = await apply([{ name: '0004_rest', sql: 'alter table t add column r int' }])
    expect(retryRest.status).toBe(202)
    expect(retryRest.body.data.opId).not.toBe(suffixOnly.body.data.opId)

    // Manual op insertion cannot create ledger rows directly; only the ack
    // path does, and duplicate names are rejected at the write boundary.
    expect(
      (
        await apply([
          { name: 'dup', sql: 'select 1' },
          { name: 'dup', sql: 'select 2' },
        ])
      ).status
    ).toBe(400)
    await pool.query('delete from plane_d1_ops where database_id=$1', [databaseId])
    await pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload)
       values ($1,$2,$3,'EXECUTE','{}'::jsonb)`,
      [randomUUID(), cell, databaseId]
    )
    expect((await ledger()).includes('0004_rest')).toBe(false)
  })
})
