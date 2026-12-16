import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { sweepStuckJobs } from './jobSweeper.js'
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

  it('rejects queries while structural work is pending but not for sibling queries (#883)', async () => {
    const databaseId = await createDatabase()
    const query = (sql: string) => call('POST', `${base}/d1/databases/${databaseId}/query`, { sql })
    // Concurrent queries are the normal case and must not conflict.
    const concurrent = await Promise.all([query('select 1'), query('select 2')])
    expect(concurrent.map((response) => response.status)).toEqual([202, 202])

    // Structural ops serialize against in-flight queries by design; consume
    // them the way the cell would before the export can proceed.
    await pool.query(
      `update plane_d1_ops set status='DONE'
        where cell_id=$1 and database_id=$2 and kind='EXECUTE'`,
      [cell, databaseId]
    )
    expect((await exportDatabase(databaseId)).status).toBe(202)
    const blocked = await query('select 3')
    expect(blocked.status).toBe(409)
    expect((blocked.body as { error: { message?: string } }).error.message ?? '').toContain(
      'OF_D1_OPS_PENDING'
    )
  })

  it('serializes generic d1-ops submissions against pending work (#883)', async () => {
    const databaseId = await createDatabase()
    const generic = (kind: string, payload: unknown = { sql: 'select 1' }) =>
      call('POST', `${base}/d1-ops`, { databaseId, kind, payload })
    const consumeExecutes = () =>
      pool.query(
        `update plane_d1_ops set status='DONE'
          where cell_id=$1 and database_id=$2 and kind='EXECUTE'`,
        [cell, databaseId]
      )

    // Sibling EXECUTE ops through the generic endpoint are the normal
    // case and must not conflict with each other.
    const concurrent = await Promise.all([generic('EXECUTE'), generic('EXECUTE')])
    expect(concurrent.map((response) => response.status)).toEqual([201, 201])

    // Structural kinds through the generic endpoint serialize against the
    // pending EXECUTE ops, exactly like their dedicated counterparts.
    expect((await generic('PROMOTE', {})).status).toBe(409)
    expect(
      (await generic('MIGRATIONS_APPLY', { migrations: [{ name: 'm1', sql: 'select 1' }] })).status
    ).toBe(409)

    await consumeExecutes()
    expect((await generic('EXECUTE')).status).toBe(201)
    await consumeExecutes()

    // A pending structural op from a dedicated endpoint blocks every kind
    // submitted through the generic endpoint for the same database.
    expect((await timeTravel(databaseId)).status).toBe(202)
    for (const response of [
      await generic('EXECUTE'),
      await generic('PROMOTE', {}),
      await generic('MIGRATIONS_APPLY', { migrations: [{ name: 'm2', sql: 'select 1' }] }),
    ]) {
      expect(response.status).toBe(409)
      expect((response.body as { error: { message?: string } }).error.message ?? '').toContain(
        'OF_D1_OPS_PENDING'
      )
    }
    expect(await pendingOpCount(databaseId)).toBe(1)

    await pool.query(
      `update plane_d1_ops set status='DONE'
        where cell_id=$1 and database_id=$2 and status='PENDING'`,
      [cell, databaseId]
    )

    // Pending work on the generic channel (EXPORT) blocks the generic
    // endpoint too, not only the dedicated query endpoint.
    expect((await exportDatabase(databaseId)).status).toBe(202)
    expect((await generic('EXECUTE')).status).toBe(409)
    expect((await generic('PROMOTE', {})).status).toBe(409)
    expect(await pendingOpCount(databaseId)).toBe(1)
  })

  it('serializes concurrent generic and dedicated submissions (#883)', async () => {
    // The sequential cases above would also pass with an assertion outside
    // the transaction; racing the two registration sites pins the shared
    // row lock, so exactly one submission wins either way.
    const first = await createDatabase()
    const genericExecute = () =>
      call('POST', `${base}/d1-ops`, {
        databaseId: first,
        kind: 'EXECUTE',
        payload: { sql: 'select 1' },
      })
    const raced = await Promise.all([genericExecute(), promote(first)])
    const racedStatuses = raced.map((response) => response.status).sort((a, b) => a - b)
    expect([201, 202]).toContain(racedStatuses[0])
    expect(racedStatuses[1]).toBe(409)
    expect(await pendingOpCount(first)).toBe(1)

    const second = await createDatabase()
    const genericPromote = () =>
      call('POST', `${base}/d1-ops`, { databaseId: second, kind: 'PROMOTE', payload: {} })
    const racedStructural = await Promise.all([genericPromote(), timeTravel(second)])
    const structuralStatuses = racedStructural
      .map((response) => response.status)
      .sort((a, b) => a - b)
    expect([201, 202]).toContain(structuralStatuses[0])
    expect(structuralStatuses[1]).toBe(409)
    expect(await pendingOpCount(second)).toBe(1)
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

  it('stamps a bounded default expiry and an expired pending op no longer wedges the database', async () => {
    const databaseId = await createDatabase()
    expect((await promote(databaseId, { reason: 'expires' })).status).toBe(202)
    const { rows: minted } = await pool.query(
      `select id, expires_at from plane_d1_ops
        where cell_id=$1 and database_id=$2 and kind='PROMOTE' and status='PENDING'`,
      [cell, databaseId]
    )
    expect(minted).toHaveLength(1)
    expect(minted[0].expires_at).not.toBeNull()
    const ttlMs = new Date(minted[0].expires_at).getTime() - Date.now()
    expect(ttlMs).toBeGreaterThan(50 * 60_000)
    expect(ttlMs).toBeLessThanOrEqual(61 * 60_000)

    // The ack is lost and the expiry passes: the next structural op must
    // proceed, not 409 forever. The row itself stays PENDING until the
    // job sweeper expires never-delivered ops (asserted below); delivered
    // ops keep PENDING so a late ack is not dropped.
    await pool.query(
      "update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1",
      [minted[0].id]
    )
    expect((await promote(databaseId, { reason: 'after-expiry' })).status).toBe(202)
    const { rows: kept } = await pool.query('select status from plane_d1_ops where id=$1', [
      minted[0].id,
    ])
    expect(kept[0].status).toBe('PENDING')
    expect(await pendingOpCount(databaseId)).toBe(2)
  })

  it('an expired generic-channel transfer op no longer wedges structural work', async () => {
    const databaseId = await createDatabase()
    expect((await exportDatabase(databaseId)).status).toBe(202)
    const { rows: minted } = await pool.query(
      `select id, expires_at from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and kind='EXPORT' and status='PENDING'`,
      [cell, databaseId]
    )
    expect(minted).toHaveLength(1)
    expect(minted[0].expires_at).not.toBeNull()
    await pool.query(
      "update plane_cell_ops set expires_at = now() - interval '1 minute' where id=$1",
      [minted[0].id]
    )
    expect((await timeTravel(databaseId)).status).toBe(202)
    const { rows: kept } = await pool.query('select status from plane_cell_ops where id=$1', [
      minted[0].id,
    ])
    expect(kept[0].status).toBe('PENDING')
  })

  it('replays a query op for the same idempotency key instead of enqueueing twice (#1774)', async () => {
    const databaseId = await createDatabase()
    const send = (key: string, sql = 'insert into t values (1)') =>
      call('POST', `${base}/d1/databases/${databaseId}/query`, {
        sql,
        params: [],
        idempotencyKey: key,
      })
    const executeCount = async () =>
      Number(
        (
          await pool.query(
            `select count(*)::int as n from plane_d1_ops
              where cell_id=$1 and database_id=$2 and kind='EXECUTE'`,
            [cell, databaseId]
          )
        ).rows[0]!.n
      )

    const first = await send('retry-1')
    expect(first.status).toBe(202)
    const firstId = data<{ opId: string }>(first).opId
    const replay = await send('retry-1')
    expect(replay.status).toBe(202)
    expect(data<{ opId: string }>(replay).opId).toBe(firstId)
    expect(await executeCount()).toBe(1)

    // Omitting `params` on the retry is the same statement, not a mismatch.
    const omitted = await call('POST', `${base}/d1/databases/${databaseId}/query`, {
      sql: 'insert into t values (1)',
      idempotencyKey: 'retry-1',
    })
    expect(omitted.status).toBe(202)
    expect(data<{ opId: string }>(omitted).opId).toBe(firstId)
    expect(await executeCount()).toBe(1)

    // The same key with a different payload is a client bug, not a retry.
    expect((await send('retry-1', 'insert into t values (2)')).status).toBe(409)
    expect(await executeCount()).toBe(1)

    // A new key is a new intent, even for the identical statement.
    const other = await send('retry-2')
    expect(other.status).toBe(202)
    expect(data<{ opId: string }>(other).opId).not.toBe(firstId)
    expect(await executeCount()).toBe(2)

    // Racing retries with one key still enqueue exactly one op.
    const raced = await Promise.all([send('retry-3'), send('retry-3')])
    expect(raced.map((r) => r.status)).toEqual([202, 202])
    expect(data<{ opId: string }>(raced[0]!).opId).toBe(data<{ opId: string }>(raced[1]!).opId)
    expect(await executeCount()).toBe(3)
  })

  it('reads an expired never-delivered op as EXPIRED and the sweeper makes it durable (#1774)', async () => {
    const databaseId = await createDatabase()
    const queued = await call('POST', `${base}/d1/databases/${databaseId}/query`, {
      sql: 'select 1',
    })
    expect(queued.status).toBe(202)
    const opId = data<{ opId: string }>(queued).opId
    await pool.query(
      "update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1",
      [opId]
    )

    // Read path: EXPIRED (not PENDING) in the single-op read and in lists,
    // with the reason, even before any sweep ran.
    const read = await call('GET', `${base}/ops/${opId}`)
    expect(read.status).toBe(200)
    const readOp = data<{ op: { id: string; status: string; error: string | null } }>(read).op
    expect(readOp).toMatchObject({
      id: opId,
      status: 'EXPIRED',
    })
    expect(readOp.error).toContain('expired before the cell received it')
    const listed = await call('GET', `${base}/d1-ops?status=EXPIRED`)
    expect(listed.status).toBe(200)
    expect(data<{ ops: { id: string }[] }>(listed).ops.map((op) => op.id)).toContain(opId)
    const pendingListed = await call('GET', `${base}/d1-ops?status=PENDING`)
    expect(data<{ ops: { id: string }[] }>(pendingListed).ops.map((op) => op.id)).not.toContain(
      opId
    )

    const swept = await sweepStuckJobs(pool)
    expect(swept.ops.d1Ops).toBeGreaterThanOrEqual(1)
    const { rows } = await pool.query('select status from plane_d1_ops where id=$1', [opId])
    expect(rows[0].status).toBe('EXPIRED')
  })

  it('keeps delivered expired ops PENDING for a late ack, on both channels (#1774)', async () => {
    const databaseId = await createDatabase()
    const queued = await call('POST', `${base}/d1/databases/${databaseId}/query`, {
      sql: 'select 1',
    })
    const d1OpId = data<{ opId: string }>(queued).opId
    await pool.query(
      `update plane_d1_ops set expires_at = now() - interval '1 minute', delivered_at = now()
        where id=$1`,
      [d1OpId]
    )
    const deliveredRead = await call('GET', `${base}/ops/${d1OpId}`)
    expect(data<{ op: { status: string } }>(deliveredRead).op.status).toBe('PENDING')

    const cellOpId = `expiry-cell-${Date.now()}`
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, resource_key, kind, payload, expires_at, delivered_at)
       values ($1,$2,'','WF_GET','{}'::jsonb, now() - interval '1 minute', now())`,
      [cellOpId, cell]
    )
    const cellRead = await call('GET', `${base}/ops/${cellOpId}`)
    expect(data<{ op: { status: string } }>(cellRead).op.status).toBe('PENDING')

    await sweepStuckJobs(pool)
    const d1Row = await pool.query('select status from plane_d1_ops where id=$1', [d1OpId])
    expect(d1Row.rows[0].status).toBe('PENDING')
    const cellRow = await pool.query('select status from plane_cell_ops where id=$1', [cellOpId])
    expect(cellRow.rows[0].status).toBe('PENDING')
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
