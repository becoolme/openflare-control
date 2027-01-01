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
import { MemoryAssetStore } from './assetStore.js'
import { pruneRetention, retentionFromEnv } from './retention.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'retention-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  readonly deleted: string[] = []
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body)
    return { key, sha256: key.split('/').pop()! }
  }
  async get(key: string) {
    const body = this.objects.get(key)
    if (!body) return null
    return {
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body)
          controller.close()
        },
      }),
      bytes: body.byteLength,
    }
  }
  async has(key: string) {
    return this.objects.has(key)
  }
  async delete(key: string) {
    this.deleted.push(key)
    this.objects.delete(key)
  }
}

maybe('retention e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const bundleStore = new MemoryBundles()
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
      bundleStore,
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
    await call('POST', '/api/v1/teams', { teamId: team, name: 'ret' })
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [`${team}:w`, team, cell, 'w']
    )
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

  it('keeps D1 takeover operation evidence while reconciliation is active', async () => {
    const teamId = `ret-takeover-team-${suffix}`
    const databaseId = `d1tr${suffix}`
      .replace(/[^a-z0-9]/g, '0')
      .padEnd(26, '0')
      .slice(0, 26)
    const takeoverId = `d1t-ret-${suffix}`
    const terminalOp = `d1t-op-terminal-${suffix}`
    const pendingOp = `d1t-op-pending-${suffix}`
    await pool.query(
      'insert into plane_teams (team_id, name) values ($1,$1) on conflict do nothing',
      [teamId]
    )
    const databaseName = `ret-takeover-${suffix}`.slice(0, 63)
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)`,
      [databaseId, teamId, `${cell}-src`, databaseName]
    )
    await pool.query(
      `insert into plane_d1_ops
         (id, cell_id, database_id, kind, payload, status, error, expires_at, created_at, team_id, takeover_id)
       values
         ($1,$3,$4,'TAKEOVER','{"expectedEpoch":1}','FAILED','takeover job lost writer-side',now(),now()-interval '40 days',$5,$6),
         ($2,$3,$4,'TAKEOVER','{"expectedEpoch":1}','PENDING',null,now()-interval '2 days',now(),$5,$6)`,
      [terminalOp, pendingOp, `${cell}-tgt`, databaseId, teamId, takeoverId]
    )
    await pool.query(
      `insert into plane_d1_takeovers
         (takeover_id, database_id, team_id, source_cell_id, target_cell_id,
          op_id, caller_key, state, expected_epoch, database_name)
       values ($1,$2,$3,$4,$5,$6,'retention-key','RUNNING',1,$7)`,
      [takeoverId, databaseId, teamId, `${cell}-src`, `${cell}-tgt`, pendingOp, databaseName]
    )

    const prune = () =>
      call('POST', '/api/v1/maintenance/prune', {
        logRetentionDays: 7,
        opsRetentionDays: 30,
        keepPerCell: 20,
      })
    // Disabled operation retention is the trivially safe configuration, but
    // pin it explicitly while the takeover is still active: the reconciler
    // must not depend on a particular retention mode to keep its evidence.
    const disabledActivePrune = await call('POST', '/api/v1/maintenance/prune', {
      logRetentionDays: 7,
      opsRetentionDays: 0,
      keepPerCell: 20,
    })
    expect(disabledActivePrune.status).toBe(200)
    const activePrune = await prune()
    expect(activePrune.status).toBe(200)
    const activeRows = await pool.query(
      'select id from plane_d1_ops where id = any($1::text[]) order by id',
      [[terminalOp, pendingOp]]
    )
    expect(activeRows.rows.map((row) => row.id).sort()).toEqual([pendingOp, terminalOp].sort())

    await pool.query(`update plane_d1_takeovers set state='FAILED' where takeover_id=$1`, [
      takeoverId,
    ])
    // With operation retention disabled the terminal chain is operator audit
    // history like every other operation and must not disappear either.
    const disabledPrune = await call('POST', '/api/v1/maintenance/prune', {
      logRetentionDays: 7,
      opsRetentionDays: 0,
      keepPerCell: 20,
    })
    expect(disabledPrune.status).toBe(200)
    const disabledRows = await pool.query(
      'select count(*)::int as n from plane_d1_ops where id = any($1::text[])',
      [[terminalOp, pendingOp]]
    )
    expect(disabledRows.rows[0].n).toBe(2)

    const terminalPrune = await prune()
    expect(terminalPrune.status).toBe(200)
    const remaining = await pool.query(
      'select count(*)::int as n from plane_d1_ops where id = any($1::text[])',
      [[terminalOp, pendingOp]]
    )
    expect(remaining.rows[0].n).toBe(0)
  })

  it('prunes expired unused OAuth registrations and keeps used or unexpired clients', async () => {
    const expiredUnused = `mcp_client_expunused${suffix}`.slice(0, 64)
    const expiredUsedByCode = `mcp_client_expcode${suffix}`.slice(0, 64)
    const expiredUsedByToken = `mcp_client_exptoken${suffix}`.slice(0, 64)
    const freshUnused = `mcp_client_fresh${suffix}`.slice(0, 64)
    // expiresSql is a fixed SQL fragment from this test, never user input.
    const insertClient = (clientId: string, expiresSql: string) =>
      pool.query(
        `insert into plane_oauth_clients
           (client_id,client_name,redirect_uris,grant_types,response_types,expires_at)
         values ($1,'retention-probe','[]'::jsonb,'[]'::jsonb,'[]'::jsonb,${expiresSql})
         on conflict (client_id) do update set expires_at=excluded.expires_at`,
        [clientId]
      )
    await insertClient(expiredUnused, "now() - interval '1 day'")
    await insertClient(expiredUsedByCode, "now() - interval '1 day'")
    await insertClient(expiredUsedByToken, "now() - interval '1 day'")
    await insertClient(freshUnused, "now() + interval '1 day'")
    // Used clients: an authorization code (or a token) exists for each.
    await pool.query(
      `insert into plane_oauth_authorization_codes
         (code_hash,client_id,redirect_uri,scope,resource,code_challenge,principal_type,principal_id,credential_fingerprint,expires_at)
       values ($1,$2,'http://127.0.0.1/cb','mcp','http://localhost/mcp','challenge','api-key','key','fingerprint',now()+interval '1 hour')
       on conflict (code_hash) do nothing`,
      [`code-retention-${suffix}`, expiredUsedByCode]
    )
    await pool.query(
      `insert into plane_oauth_tokens
         (access_token_hash,refresh_token_hash,client_id,resource,scope,principal_type,principal_id,credential_fingerprint,access_token_expires_at,refresh_token_expires_at)
       values ($1,$2,$3,'http://localhost/mcp','mcp','api-key','key','fingerprint',now()+interval '1 hour',now()+interval '1 hour')
       on conflict (access_token_hash) do nothing`,
      [`access-retention-${suffix}`, `refresh-retention-${suffix}`, expiredUsedByToken]
    )

    const pruned = await call('POST', '/api/v1/maintenance/prune', {
      logRetentionDays: 7,
      opsRetentionDays: 30,
      keepPerCell: 20,
    })
    expect(pruned.status).toBe(200)
    expect(pruned.body.data.oauthClientsDeleted).toBe(1)

    const survivors = async (clientId: string) =>
      (await pool.query('select client_id from plane_oauth_clients where client_id=$1', [clientId]))
        .rows[0] !== undefined
    expect(await survivors(expiredUnused)).toBe(false)
    expect(await survivors(expiredUsedByCode)).toBe(true)
    expect(await survivors(expiredUsedByToken)).toBe(true)
    expect(await survivors(freshUnused)).toBe(true)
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

  it('keeps the active version, the last N versions and publication targets, and GCs dead bundles', async () => {
    const teamId = `versions-${suffix}`
    const cluster = `versions-cell-${suffix}`
    const worker = `${teamId}:w`
    const digest = (label: string) =>
      createHash('sha256').update(`${suffix}:${label}`).digest('hex')
    const digests = {
      active: digest('active'),
      keep: digest('keep'),
      old: digest('old'),
      publication: digest('publication'),
      fresh: digest('fresh'),
    }
    await pool.query(`insert into plane_teams (team_id,name) values ($1,'versions')`, [teamId])
    await pool.query(`insert into plane_cells (cell_id,cluster_id) values ($1,$1)`, [cluster])
    await pool.query(
      `insert into plane_workers (id,team_id,cluster_id,name) values ($1,$2,$3,'w')`,
      [worker, teamId, cluster]
    )
    await pool.query(
      `insert into plane_bundle_objects (digest,bytes,created_at,last_referenced_at)
       select d,1,now()-interval '30 days',now()-interval '30 days'
         from unnest($1::text[]) as d`,
      [[digests.active, digests.keep, digests.old, digests.publication]]
    )
    // Freshly uploaded, never deployed: inside the grace window.
    await pool.query('insert into plane_bundle_objects (digest,bytes) values ($1,1)', [
      digests.fresh,
    ])
    const versions: [string, string, string, string][] = [
      ['v-active', digests.active, 'ACTIVE', '1 hour'],
      ['v-keep', digests.keep, 'UPLOADED', '2 hours'],
      ['v-old', digests.old, 'ACTIVE', '3 hours'],
      ['v-pub', digests.publication, 'UPLOADED', '4 hours'],
    ]
    for (const [versionId, bundle, status, age] of versions) {
      await pool.query(
        `insert into plane_versions (version_id,worker_id,bundle_sha256,bindings_fingerprint,status,row,created_at)
         values ($1,$2,$3,$4,$5,'{}'::jsonb,now()-($6::text)::interval)`,
        [versionId, worker, bundle, `fp-${versionId}`, status, age]
      )
    }
    await pool.query('update plane_workers set active_version_id=$2 where id=$1', [
      worker,
      'v-active',
    ])
    // A non-terminal publication still names v-pub (and its bundle), so both
    // the row and the bytes survive even though the version falls outside N.
    await pool.query(
      `insert into plane_publications
         (cell_id,revision,envelope,payload_digest,envelope_digest,cause,version_id,issued_at,expires_at)
       values ($1,1,$2,$3,$4,'TEST',$5,now(),now()+interval '1 hour')`,
      [
        cluster,
        JSON.stringify({
          payload: {
            tenants: [
              {
                tenantId: teamId,
                workers: [
                  { activeVersion: { versionId: 'v-pub', artifactDigest: digests.publication } },
                ],
              },
            ],
          },
        }),
        'a'.repeat(64),
        'b'.repeat(64),
        'v-pub',
      ]
    )

    const report = await pruneRetention(
      pool,
      createPlaneStore(pool),
      {
        ...retentionFromEnv({}),
        versionKeep: 1,
        bundleRetentionDays: 7,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { bundleStore }
    )
    expect(report.versionsDeleted).toBeGreaterThanOrEqual(1)
    expect(report.bundleObjectsDeleted).toBeGreaterThanOrEqual(1)

    const remainingVersions = (
      await pool.query('select version_id from plane_versions where worker_id=$1', [worker])
    ).rows.map((row) => row.version_id)
    expect(remainingVersions.sort()).toEqual(['v-active', 'v-keep', 'v-pub'])
    const remainingBundles = (
      await pool.query('select digest from plane_bundle_objects where digest = any($1::text[])', [
        Object.values(digests),
      ])
    ).rows.map((row) => row.digest)
    expect(remainingBundles.sort()).toEqual(
      [digests.active, digests.keep, digests.publication, digests.fresh].sort()
    )
    expect(bundleStore.deleted).toContain(`workers/v1/bundles/${digests.old}`)
    expect(bundleStore.deleted).not.toContain(`workers/v1/bundles/${digests.publication}`)
    expect(bundleStore.deleted).not.toContain(`workers/v1/bundles/${digests.fresh}`)

    await pool.query('delete from plane_publications where cell_id=$1', [cluster])
    await pool.query('delete from plane_workers where id=$1', [worker])
    await pool.query('delete from plane_teams where team_id=$1', [teamId])
    await pool.query('delete from plane_cells where cell_id=$1', [cluster])
    await pool.query('delete from plane_bundle_objects where digest = any($1::text[])', [
      Object.values(digests),
    ])
  })

  it('keeps traffic-split member versions beyond the active pointer', async () => {
    const teamId = `split-ret-${suffix}`
    const cluster = `split-ret-cell-${suffix}`
    const worker = `${teamId}:w`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cluster])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [teamId, 'S'])
    await pool.query(
      `insert into plane_workers (id,team_id,cluster_id,name) values ($1,$2,$3,'w')`,
      [worker, teamId, cluster]
    )
    const digestOf = (label: string) =>
      createHash('sha256').update(`${suffix}:split:${label}`).digest('hex')
    // The canary is the oldest version of the worker: without the
    // traffic-split protection it would rank beyond keep-N and be pruned.
    const versions: [string, string, string][] = [
      [`vsp-primary-${suffix}`, 'ACTIVE', '1 hour'],
      [`vsp-old-a-${suffix}`, 'SUPERSEDED', '2 hours'],
      [`vsp-old-b-${suffix}`, 'SUPERSEDED', '3 hours'],
      [`vsp-canary-${suffix}`, 'ACTIVE', '5 hours'],
    ]
    for (const [versionId, status, age] of versions) {
      await pool.query(
        `insert into plane_versions (version_id,worker_id,bundle_sha256,bindings_fingerprint,status,row,created_at)
         values ($1,$2,$3,$4,$5,'{}'::jsonb,now()-($6::text)::interval)`,
        [versionId, worker, digestOf(versionId), `fp-split-${versionId}`, status, age]
      )
    }
    // versionKeep 1 keeps only the newest non-active row per worker; the
    // split members must survive regardless of age or rank because the
    // weighted set on the worker row still routes traffic to them.
    await pool.query(
      `update plane_workers set active_version_id=$2,
         traffic_split=jsonb_build_array(
           jsonb_build_object('versionId', $2::text, 'percentage', 95),
           jsonb_build_object('versionId', $3::text, 'percentage', 5))
        where id=$1`,
      [worker, `vsp-primary-${suffix}`, `vsp-canary-${suffix}`]
    )

    await pruneRetention(
      pool,
      createPlaneStore(pool),
      { ...retentionFromEnv({}), versionKeep: 1, bundleRetentionDays: 0 },
      undefined,
      undefined,
      undefined,
      undefined,
      { bundleStore }
    )

    const remaining = (
      await pool.query('select version_id from plane_versions where worker_id=$1 order by 1', [
        worker,
      ])
    ).rows.map((row) => row.version_id)
    expect(remaining).toContain(`vsp-primary-${suffix}`)
    expect(remaining).toContain(`vsp-canary-${suffix}`)
    expect(remaining).toContain(`vsp-old-a-${suffix}`)
    expect(remaining).not.toContain(`vsp-old-b-${suffix}`)

    await pool.query('delete from plane_workers where id=$1', [worker])
    await pool.query('delete from plane_versions where worker_id=$1', [worker])
    await pool.query('delete from plane_teams where team_id=$1', [teamId])
    await pool.query('delete from plane_cells where cell_id=$1', [cluster])
  })

  it('keeps the newest Git deployments per target and drops old webhook receipts', async () => {
    const teamId = `git-${suffix}`
    const otherTeamId = `git-other-${suffix}`
    const cluster = `git-cell-${suffix}`
    const worker = `${teamId}:w`
    const workerName = 'w'
    const installation = `${Date.now()}${Math.floor(Math.random() * 1000)}`
    const deployId = (label: string) =>
      createHash('sha256').update(`${suffix}:${label}`).digest('hex').slice(0, 26)
    const commit = (label: string) =>
      createHash('sha256').update(`${suffix}:c:${label}`).digest('hex').slice(0, 40)
    const jobs: { id: string; status: string; ageDays: number }[] = [
      { id: deployId('newest'), status: 'SUCCEEDED', ageDays: 70 },
      { id: deployId('second'), status: 'SUCCEEDED', ageDays: 80 },
      { id: deployId('third'), status: 'FAILED', ageDays: 90 },
      { id: deployId('oldest'), status: 'CANCELED', ageDays: 100 },
      { id: deployId('running'), status: 'BUILDING', ageDays: 34 },
    ]
    const appTargets = [
      {
        teamId,
        projectId: `prj-quiet-${suffix}`,
        environmentId: `env-quiet-${suffix}`,
        containerId: `ctr-quiet-${suffix}`,
        containerName: 'quiet',
      },
      {
        teamId: otherTeamId,
        projectId: `prj-busy-${suffix}`,
        environmentId: `env-busy-${suffix}`,
        containerId: `ctr-busy-${suffix}`,
        containerName: 'busy',
      },
    ] as const
    const appJobs = {
      quietKept: {
        id: deployId('quiet-handed-off'),
        status: 'HANDED_OFF',
        ageDays: 45,
        target: appTargets[0],
      },
      quietRunning: {
        id: deployId('quiet-running'),
        status: 'PACKING',
        ageDays: 32,
        target: appTargets[0],
      },
      busyKept: {
        id: deployId('busy-handed-off'),
        status: 'HANDED_OFF',
        ageDays: 35,
        target: appTargets[1],
      },
      busySecond: {
        id: deployId('busy-second-handed-off'),
        status: 'HANDED_OFF',
        ageDays: 40,
        target: appTargets[1],
      },
      busyExcess: {
        id: deployId('busy-excess'),
        status: 'HANDED_OFF',
        ageDays: 80,
        target: appTargets[1],
      },
      busyRunning: {
        id: deployId('busy-running'),
        status: 'UPLOADING',
        ageDays: 33,
        target: appTargets[1],
      },
    } as const
    const webhookIds = {
      ignored: `wh-ignored-${suffix}`,
      deduplicated: `wh-dedup-${suffix}`,
      kept: `wh-kept-${suffix}`,
      fresh: `wh-fresh-${suffix}`,
    }
    await pool.query(`insert into plane_teams (team_id,name) values ($1,'git'),($2,'git other')`, [
      teamId,
      otherTeamId,
    ])
    await pool.query(`insert into plane_cells (cell_id,cluster_id) values ($1,$1)`, [cluster])
    await pool.query(
      `insert into plane_workers (id,team_id,cluster_id,name) values ($1,$2,$3,$4)`,
      [worker, teamId, cluster, workerName]
    )
    for (const target of appTargets) {
      await pool.query('insert into plane_projects (project_id,team_id,name) values ($1,$2,$3)', [
        target.projectId,
        target.teamId,
        target.containerName,
      ])
      await pool.query(
        'insert into plane_project_environments (environment_id,project_id,name) values ($1,$2,$3)',
        [target.environmentId, target.projectId, 'production']
      )
      await pool.query(
        `insert into plane_containers (container_id,team_id,cluster_id,environment_id,name)
         values ($1,$2,$3,$4,$5)`,
        [target.containerId, target.teamId, cluster, target.environmentId, target.containerName]
      )
    }
    await pool.query(
      `insert into plane_github_installations
         (installation_id,app_id,account_login,account_type,private_key_secret_ref,webhook_secret_ref)
       values ($1,'1','retention','User','env-file:PLANE_TEST_KEY','env-file:PLANE_TEST_WEBHOOK')`,
      [installation]
    )
    for (const job of jobs) {
      await pool.query(
        `insert into plane_git_deployments
           (deployment_id,delivery_id,installation_id,team_id,cell_id,worker_id,worker_name,
            repo_owner,repo_name,branch,ref,commit_sha,status,created_at,finished_at)
         values ($1,$2,$3,$4,$5,$6,$7,'owner','repo','main','refs/heads/main',$8,$9,
                 now()-($10::int * interval '1 day'),
                 case when $9 in ('SUCCEEDED','FAILED','CANCELED') then now()-($10::int * interval '1 day') end)`,
        [
          job.id,
          `delivery-${job.id}`,
          installation,
          teamId,
          cluster,
          worker,
          workerName,
          commit(job.id),
          job.status,
          job.ageDays,
        ]
      )
      await pool.query(
        `insert into plane_git_deployment_events (deployment_id,state) values ($1,$2)`,
        [job.id, job.status === 'BUILDING' ? 'BUILDING' : job.status]
      )
      await pool.query(
        `insert into plane_git_stage_logs (deployment_id,attempt,stage,stdout,stderr,truncated)
         values ($1,1,'build','out','err',false)`,
        [job.id]
      )
    }
    for (const job of Object.values(appJobs)) {
      await pool.query(
        `insert into plane_git_deployments
           (deployment_id,delivery_id,installation_id,team_id,cell_id,target_type,
            container_id,container_name,repo_owner,repo_name,branch,ref,commit_sha,
            status,created_at,finished_at)
         values ($1,$2,$3,$4,$5,'app',$6,$7,'owner','repo','main','refs/heads/main',$8,$9,
                 now()-($10::int * interval '1 day'),
                 case when $9 in ('HANDED_OFF','SUCCEEDED','FAILED','CANCELED') then now()-($10::int * interval '1 day') end)`,
        [
          job.id,
          `delivery-${job.id}`,
          installation,
          job.target.teamId,
          cluster,
          job.target.containerId,
          job.target.containerName,
          commit(job.id),
          job.status,
          job.ageDays,
        ]
      )
    }
    await pool.query(
      `insert into plane_git_webhook_deliveries (delivery_id,event_type,outcome,received_at)
       values ($1,'push','IGNORED_BRANCH',now()-interval '10 days'),
              ($2,'push','DEDUPLICATED',now()-interval '10 days'),
              ($3,'push','RECEIVED',now()-interval '10 days'),
              ($4,'push','RECEIVED',now())`,
      [webhookIds.ignored, webhookIds.deduplicated, webhookIds.kept, webhookIds.fresh]
    )

    const report = await pruneRetention(
      pool,
      createPlaneStore(pool),
      {
        ...retentionFromEnv({}),
        bundleRetentionDays: 0,
        gitDeploymentKeep: 2,
        gitDeploymentRetentionDays: 30,
        gitWebhookRetentionDays: 30,
        gitWebhookIgnoredRetentionDays: 7,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { bundleStore }
    )
    expect(report.gitDeploymentsDeleted).toBe(3)
    expect(report.gitWebhookDeliveriesDeleted).toBe(2)

    const remainingJobs = (
      await pool.query('select deployment_id from plane_git_deployments where worker_id=$1', [
        worker,
      ])
    ).rows.map((row) => row.deployment_id)
    expect(remainingJobs.sort()).toEqual([jobs[0]!.id, jobs[1]!.id, jobs[4]!.id].sort())
    const remainingAppJobs = (
      await pool.query(
        `select container_id,deployment_id from plane_git_deployments
          where container_id = any($1::text[])`,
        [[appTargets[0].containerId, appTargets[1].containerId]]
      )
    ).rows
    const remainingFor = (containerId: string) =>
      remainingAppJobs
        .filter((row) => row.container_id === containerId)
        .map((row) => row.deployment_id)
        .sort()
    expect(remainingFor(appTargets[0].containerId)).toEqual(
      [appJobs.quietKept.id, appJobs.quietRunning.id].sort()
    )
    expect(remainingFor(appTargets[1].containerId)).toEqual(
      [appJobs.busyKept.id, appJobs.busySecond.id, appJobs.busyRunning.id].sort()
    )
    // Events and stage logs cascade with the deleted deployment.
    expect(
      (
        await pool.query(
          'select count(*)::int as n from plane_git_deployment_events where deployment_id=$1',
          [jobs[2]!.id]
        )
      ).rows[0].n
    ).toBe(0)
    expect(
      (
        await pool.query(
          'select count(*)::int as n from plane_git_stage_logs where deployment_id=$1',
          [jobs[3]!.id]
        )
      ).rows[0].n
    ).toBe(0)
    const remainingWebhooks = (
      await pool.query(
        'select delivery_id from plane_git_webhook_deliveries where delivery_id like $1',
        [`wh-%-${suffix}`]
      )
    ).rows.map((row) => row.delivery_id)
    expect(remainingWebhooks.sort()).toEqual([webhookIds.kept, webhookIds.fresh].sort())

    await pool.query(
      'delete from plane_git_deployments where worker_id=$1 or container_id = any($2::text[])',
      [worker, [appTargets[0].containerId, appTargets[1].containerId]]
    )
    await pool.query('delete from plane_git_webhook_deliveries where delivery_id like $1', [
      `wh-%-${suffix}`,
    ])
    await pool.query('delete from plane_workers where id=$1', [worker])
    await pool.query('delete from plane_containers where container_id = any($1::text[])', [
      [appTargets[0].containerId, appTargets[1].containerId],
    ])
    await pool.query(
      'delete from plane_project_environments where environment_id = any($1::text[])',
      [[appTargets[0].environmentId, appTargets[1].environmentId]]
    )
    await pool.query('delete from plane_projects where project_id = any($1::text[])', [
      [appTargets[0].projectId, appTargets[1].projectId],
    ])
    await pool.query('delete from plane_github_installations where installation_id=$1', [
      installation,
    ])
    await pool.query('delete from plane_teams where team_id = any($1::text[])', [
      [teamId, otherTeamId],
    ])
    await pool.query('delete from plane_cells where cell_id=$1', [cluster])
  })

  it('reports orphaned asset file deletions in the pass report', async () => {
    const assets = new MemoryAssetStore()
    const orphanTeam = `retention-orphan-${suffix}`
    const bytes = new TextEncoder().encode(`retention-orphan-${suffix}`)
    const digest = createHash('sha256').update(bytes).digest('hex')
    await assets.putObject(orphanTeam, digest, bytes)
    const writeTimes = (assets as unknown as { writeTimes: Map<string, number> }).writeTimes
    for (const key of writeTimes.keys()) writeTimes.set(key, Date.now() - 2 * 86_400_000)

    const report = await pruneRetention(
      pool,
      createPlaneStore(pool),
      retentionFromEnv({}),
      assets,
      undefined,
      undefined,
      undefined,
      { bundleStore }
    )
    expect(report.orphanedAssetObjectFilesDeleted).toBe(1)
    expect(report.orphanedAssetManifestFilesDeleted).toBe(0)
  })
})
