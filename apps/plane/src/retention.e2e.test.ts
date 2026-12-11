/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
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
const TOKEN = 'retention-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('retention e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `ret-${suffix}`
  const provisionCellToken = async (cellId: string) => {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cellId]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cellId, createHash('sha256').update(TOKEN).digest('hex')]
    )
  }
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
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('retention-signing-secret-0123456789abcdef'),
    })
    await provisionCellToken(cell)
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

  it('prunes old logs, terminal ops and keeps pending ops', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    // Logs (old + fresh).
    for (const seq of [1, 2]) {
      await call('POST', `/api/internal/clusters/${cell}/of/logs`, {
        podId: 'p',
        bootId: 'b',
        records: [
          { seq, workerId: `${team}:w`, tsMs: Date.now(), kind: 'request', message: `m${seq}` },
        ],
      })
    }
    // D1 ops: one terminal/old, one pending/old, one fresh. Ops can only
    // target a database that exists on this cell — and the database needs
    // a real team row now.
    await call('POST', '/api/v1/teams', { teamId: team, name: 'ret' })
    const db = await call('POST', `/api/v1/cells/${cell}/d1/databases`, {
      teamId: team,
      name: `ret-db-${suffix}`.slice(0, 63),
    })
    const databaseId = db.body.data.database.database_id as string
    for (const kind of ['EXECUTE', 'EXECUTE', 'EXECUTE']) {
      await call('POST', `/api/v1/cells/${cell}/d1-ops`, {
        databaseId,
        kind,
        payload: { sql: 'select 1' },
      })
    }
    const ops = (await call('GET', `/api/v1/cells/${cell}/d1-ops`)).body.data.ops as {
      seq: number
    }[]
    // Mark the first DONE; leave the second PENDING; third fresh.
    await call('POST', `/api/internal/clusters/${cell}/of/d1-ops/ack`, {
      acks: [{ seq: ops[0]!.seq, status: 'DONE' }],
    })
    // One expired PENDING D1 op and one expired PENDING cell op: they can
    // never be dispatched, so the sweep reclaims them (one-day grace).
    await call('POST', `/api/v1/cells/${cell}/d1-ops`, {
      databaseId,
      kind: 'EXECUTE',
      payload: { sql: 'select 2' },
    })
    const expiredD1 = (await call('GET', `/api/v1/cells/${cell}/d1-ops`)).body.data.ops.findLast(
      (op: { status: string }) => op.status === 'PENDING'
    )
    await pool.query(
      `update plane_d1_ops set expires_at = now() - interval '2 days' where seq=$1`,
      [expiredD1.seq]
    )
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, status, expires_at)
       values ('expired-cell-op',$1,'','','WF_GET','{}','PENDING', now() - interval '2 days')`,
      [cell]
    )
    // Backdate all logs and the first two ops.
    await pool.query(
      `update plane_logs set created_at = now() - interval '40 days' where cell_id=$1`,
      [cell]
    )
    await pool.query(
      `update plane_d1_ops set created_at = now() - interval '40 days'
        where cell_id=$1 and seq = any($2::bigint[])`,
      [cell, [ops[0]!.seq, ops[1]!.seq]]
    )

    await pool.query(
      `insert into plane_oauth_authorization_codes
       (code_hash,client_id,redirect_uri,scope,resource,code_challenge,principal_type,principal_id,principal_credential,credential_fingerprint,expires_at,used_at)
       values ($1,'client','http://127.0.0.1/cb','mcp','http://localhost/mcp','challenge','api-key','key','sealed-secret','fingerprint',now()+interval '1 hour',now())`,
      [`code-${suffix}`]
    )
    await pool.query(
      `insert into plane_oauth_tokens
       (access_token_hash,refresh_token_hash,client_id,resource,scope,principal_type,principal_id,principal_credential,credential_fingerprint,access_token_expires_at,refresh_token_expires_at,revoked_at)
       values ($1,$2,'client','http://localhost/mcp','mcp','api-key','key','sealed-secret','fingerprint',now()+interval '1 hour',now()+interval '1 hour',now())`,
      [`access-${suffix}`, `refresh-${suffix}`]
    )

    const pruned = await call('POST', '/api/v1/maintenance/prune', {
      logRetentionDays: 7,
      opsRetentionDays: 30,
      keepPerCell: 20,
    })
    expect(pruned.status).toBe(200)
    expect(pruned.body.data.logsDeleted).toBe(2)
    expect(pruned.body.data.d1OpsDeleted).toBe(1) // terminal + old only
    expect(pruned.body.data.expiredD1OpsDeleted).toBe(1)
    expect(pruned.body.data.expiredCellOpsDeleted).toBe(1)
    const {
      rows: [oauthCode],
    } = await pool.query(
      'select principal_credential from plane_oauth_authorization_codes where code_hash=$1',
      [`code-${suffix}`]
    )
    const {
      rows: [oauthToken],
    } = await pool.query(
      'select principal_credential from plane_oauth_tokens where access_token_hash=$1',
      [`access-${suffix}`]
    )
    expect(oauthCode.principal_credential).toBeNull()
    expect(oauthToken.principal_credential).toBeNull()

    const logCount = await pool.query(
      'select count(*)::int as n from plane_logs where cell_id=$1',
      [cell]
    )
    expect(logCount.rows[0].n).toBe(0)
    const remaining = await pool.query(
      'select count(*)::int as n from plane_d1_ops where cell_id=$1',
      [cell]
    )
    expect(remaining.rows[0].n).toBe(2) // old pending + fresh
    const pending = await pool.query(
      `select count(*)::int as n from plane_d1_ops where cell_id=$1 and status='PENDING'`,
      [cell]
    )
    expect(pending.rows[0].n).toBe(2)

    expect((await call('DELETE', `/api/v1/cells/${cell}`)).status).toBe(200)
  })

  it('prunes resolved publications beyond keep-N while keeping the latest APPLIED one', async () => {
    const pruneCell = `${cell}-publications`
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [pruneCell]
    )
    const envelope = { schemaVersion: 1, payload: { tenants: [] } }
    const digest = createHash('sha256').update(`pub-${suffix}`).digest('hex')
    // One APPLIED revision far in the past, then a month of offline renewals
    // the sweeper resolved as EXPIRED, and a fresh PENDING row.
    for (let revision = 1; revision <= 32; revision += 1) {
      const status = revision === 1 ? 'APPLIED' : revision === 32 ? 'PENDING' : 'EXPIRED'
      await pool.query(
        `insert into plane_publications
           (cell_id, revision, envelope, payload_digest, envelope_digest, cause,
            issued_at, expires_at, ack_status)
         values ($1,$2,$3,$4,$4,'SYSTEM_RENEWAL',now(),now() + interval '1 hour',$5)`,
        [pruneCell, revision, envelope, digest, status]
      )
    }
    const pruned = await call('POST', '/api/v1/maintenance/prune', {
      logRetentionDays: 7,
      opsRetentionDays: 30,
      keepPerCell: 5,
    })
    expect(pruned.status).toBe(200)
    expect(pruned.body.data.publicationsDeleted).toBeGreaterThanOrEqual(25)
    const remaining = await pool.query(
      'select revision, ack_status from plane_publications where cell_id=$1 order by revision',
      [pruneCell]
    )
    expect(remaining.rows).toEqual([
      { revision: '1', ack_status: 'APPLIED' },
      { revision: '27', ack_status: 'EXPIRED' },
      { revision: '28', ack_status: 'EXPIRED' },
      { revision: '29', ack_status: 'EXPIRED' },
      { revision: '30', ack_status: 'EXPIRED' },
      { revision: '31', ack_status: 'EXPIRED' },
      { revision: '32', ack_status: 'PENDING' },
    ])
  })

  it('prunes more than the old 100k-per-pass cap of expired logs in one pass', async () => {
    const worker = `bulk-${suffix}`
    const total = 120_000
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, seq, ts_ms, created_at)
       select $1, $2, g, 1, now() - interval '40 days'
         from generate_series(1, $3::int) as g`,
      [cell, worker, total]
    )
    const pruned = await call('POST', '/api/v1/maintenance/prune', {
      logRetentionDays: 7,
      opsRetentionDays: 30,
      keepPerCell: 20,
    })
    expect(pruned.status).toBe(200)
    expect(pruned.body.data.logsDeleted).toBeGreaterThanOrEqual(total)
    const remaining = await pool.query(
      'select count(*)::int as n from plane_logs where worker_id=$1',
      [worker]
    )
    expect(remaining.rows[0].n).toBe(0)
  }, 60_000)
})
