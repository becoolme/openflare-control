import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'd1-op-serialization-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

type ApiResponse = { status: number; body: unknown }

const data = <T>(response: ApiResponse): T => (response.body as { data: T }).data

maybe('d1 op serialization', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `d1ser-${suffix}`.slice(0, 63)
  const team = `tm-${suffix}`.slice(0, 63)
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let databaseCounter = 0

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('d1-op-serialization-secrets-key'),
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect(
      (await call('POST', '/api/v1/teams', { teamId: team, name: 'D1 serialization' })).status
    ).toBe(201)
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      JSON.stringify({ d1: true, d1CellOps: true, d1Transfer: true }),
    ])
  })

  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown): Promise<ApiResponse> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function createDatabase(): Promise<string> {
    databaseCounter += 1
    const created = await call('POST', `${base}/d1/databases`, {
      teamId: team,
      name: `db-${databaseCounter}`,
    })
    expect(created.status).toBe(201)
    return data<{ database: { database_id: string } }>(created).database.database_id
  }

  const promote = (databaseId: string, body: unknown = {}) =>
    call('POST', `${base}/d1/databases/${databaseId}/promote`, body)
  const timeTravel = (databaseId: string, body: unknown = { atMs: 1700000000000 }) =>
    call('POST', `${base}/d1/databases/${databaseId}/time-travel`, body)
  const exportDatabase = (databaseId: string, body: unknown = {}) =>
    call('POST', `${base}/d1/databases/${databaseId}/export`, body)

  async function pendingOpCount(databaseId: string): Promise<number> {
    const legacy = await pool.query(
      `select count(*)::int as n from plane_d1_ops
        where cell_id=$1 and database_id=$2 and status='PENDING'`,
      [cell, databaseId]
    )
    const generic = await pool.query(
      `select count(*)::int as n from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and status='PENDING'
          and kind in ('EXPORT','IMPORT','DROP')`,
      [cell, databaseId]
    )
    return Number(legacy.rows[0]!.n) + Number(generic.rows[0]!.n)
  }

  it('serializes concurrent promote requests for one database', async () => {
    const databaseId = await createDatabase()
    const responses = await Promise.all([
      promote(databaseId, { reason: 'first' }),
      promote(databaseId, { reason: 'second' }),
    ])
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([202, 409])
    expect(await pendingOpCount(databaseId)).toBe(1)
  })

  it('serializes concurrent time-travel and export requests across op channels', async () => {
    const databaseId = await createDatabase()
    const responses = await Promise.all([timeTravel(databaseId), exportDatabase(databaseId)])
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([202, 409])
    expect(await pendingOpCount(databaseId)).toBe(1)
  })

  it('serializes concurrent import and export requests across op channels', async () => {
    const databaseId = await createDatabase()
    const assetId = randomBytes(13).toString('hex')
    await pool.query(
      `insert into plane_d1_transfer_artifacts
         (artifact_id, cell_id, team_id, database_id, direction, op_id, sha256, bytes)
       values ($1,$2,$3,$4,'import',null,$5,1)`,
      [assetId, cell, team, databaseId, 'f'.repeat(64)]
    )
    const responses = await Promise.all([
      call('POST', `${base}/d1/databases/${databaseId}/import`, { assetId }),
      exportDatabase(databaseId),
    ])
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([202, 409])
    expect(await pendingOpCount(databaseId)).toBe(1)
  })

  it('blocks promote and time-travel while an export is pending', async () => {
    const databaseId = await createDatabase()
    expect((await exportDatabase(databaseId)).status).toBe(202)
    expect((await promote(databaseId)).status).toBe(409)
    expect((await timeTravel(databaseId)).status).toBe(409)
    const legacy = await pool.query(
      `select count(*)::int as n from plane_d1_ops
        where cell_id=$1 and database_id=$2 and status='PENDING'`,
      [cell, databaseId]
    )
    expect(Number(legacy.rows[0]!.n)).toBe(0)
    expect(await pendingOpCount(databaseId)).toBe(1)
  })

  it('blocks queries while a restore or export op is pending', async () => {
    const databaseId = await createDatabase()
    const query = () =>
      call('POST', `${base}/d1/databases/${databaseId}/query`, { sql: 'select 1' })
    // A query racing a restore/promote/import would run against a
    // half-restored tenant database, so it serializes like every other
    // mutation. First without pending work: accepted.
    expect((await query()).status).toBe(202)
    await pool.query(
      `update plane_d1_ops set status='DONE'
        where cell_id=$1 and database_id=$2 and status='PENDING'`,
      [cell, databaseId]
    )
    // With a time-travel pending: refused.
    expect((await timeTravel(databaseId)).status).toBe(202)
    expect((await query()).status).toBe(409)
    expect(await pendingOpCount(databaseId)).toBe(1)
    await pool.query(
      `update plane_d1_ops set status='DONE'
        where cell_id=$1 and database_id=$2 and status='PENDING'`,
      [cell, databaseId]
    )
    // Concurrent query + restore: exactly one wins.
    const responses = await Promise.all([query(), timeTravel(databaseId)])
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([202, 409])
    expect(await pendingOpCount(databaseId)).toBe(1)
  })

  it('blocks migrations while a time-travel op is pending', async () => {
    const databaseId = await createDatabase()
    expect((await timeTravel(databaseId)).status).toBe(202)
    const migration = await call('POST', `${base}/d1/databases/${databaseId}/migrations`, {
      migrations: [{ name: '0001_blocked', sql: 'select 1' }],
    })
    expect(migration.status).toBe(409)
    expect(await pendingOpCount(databaseId)).toBe(1)
  })

  it('blocks drop while a time-travel op is pending', async () => {
    const databaseId = await createDatabase()
    expect((await timeTravel(databaseId)).status).toBe(202)
    expect((await call('DELETE', `${base}/d1/databases/${databaseId}`)).status).toBe(409)
    await pool.query(
      `update plane_d1_ops set status='DONE'
        where cell_id=$1 and database_id=$2 and status='PENDING'`,
      [cell, databaseId]
    )
    const drop = await call('DELETE', `${base}/d1/databases/${databaseId}`)
    expect(drop.status).toBe(202)
    const retry = await call('DELETE', `${base}/d1/databases/${databaseId}`)
    expect(retry.status).toBe(202)
    expect(data<{ opId: string }>(retry).opId).toBe(data<{ opId: string }>(drop).opId)
  })

  it('rejects out-of-range promote and time-travel expiry values', async () => {
    const databaseId = await createDatabase()
    for (const expiresAt of [-1, 4_102_444_801]) {
      expect((await promote(databaseId, { expiresAt })).status).toBe(400)
      expect((await timeTravel(databaseId, { atMs: 1700000000000, expiresAt })).status).toBe(400)
    }
    expect(await pendingOpCount(databaseId)).toBe(0)
  })
})
