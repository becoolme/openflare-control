/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Management-operation observability: provenance, latency, filtering, payload
 * redaction and scoped visibility of key/object names across the two op
 * channels. Requires DATABASE_URL.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { expireUndeliveredOps } from './jobSweeper.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'ops-observability-admin-token-000000001'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('management operation observability e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `obops-${suffix}`
  const team = `obteam-${suffix}`
  const kvTitle = `kv-${suffix}`
  const r2Name = `b${suffix}`.slice(0, 63).replace(/[^a-z0-9-]/g, '0')
  const d1Name = `d${suffix}`.slice(0, 62).replace(/[^a-z0-9-]/g, '0')
  const queueName = `q${suffix}`
  const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const base = `/api/v1/cells/${cell}`
  let namespaceId: string
  let bucketName: string
  let databaseId: string
  let queueId: string
  let writerKey: any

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

  async function mintKey(label: string, scopes: string[]) {
    const created = await call('POST', '/api/v1/api-keys', { label, scopes })
    expect(created.status).toBe(201)
    const key = created.body.data.key
    return {
      id: key.id as string,
      label: key.label as string,
      token: key.token as string,
      auth: { authorization: `Bearer ${key.token}`, 'content-type': 'application/json' },
    }
  }

  async function operations(query = '', headers: Record<string, string> = json) {
    const path = `/api/v1/observability/operations${query ? `?${query}` : ''}`
    const res = await call('GET', path, undefined, headers)
    expect(res.status).toBe(200)
    return res.body.data
  }

  async function ackCellOp(
    opId: string,
    status: 'DONE' | 'FAILED' | 'EXPIRED' = 'DONE',
    result: unknown = {},
    error?: string
  ) {
    const {
      rows: [op],
    } = await pool.query('select seq from plane_cell_ops where id=$1', [opId])
    expect(op).toBeTruthy()
    const ack = await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [{ seq: Number(op.seq), status, result, ...(error ? { error } : {}) }],
    })
    expect(ack.status).toBe(200)
    expect(ack.body.data.acked).toBe(1)
  }

  async function ackD1Op(opId: string, status: 'DONE' | 'FAILED' = 'DONE', error?: string) {
    const {
      rows: [op],
    } = await pool.query('select seq from plane_d1_ops where id=$1', [opId])
    expect(op).toBeTruthy()
    const ack = await call('POST', `/api/internal/clusters/${cell}/of/d1-ops/ack`, {
      acks: [{ seq: Number(op.seq), status, result: {}, ...(error ? { error } : {}) }],
    })
    expect(ack.status).toBe(200)
    expect(ack.body.data.acked).toBe(1)
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('ops-observability-signing-secret-00001'),
      secrets: createSecretsCipher('ops-observability-secrets-key-00000001'),
      bundleStore: new NoBundles(),
    })
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)
         on conflict (cell_id) do update set capabilities=excluded.capabilities`,
      [cell, JSON.stringify({ d1: true, d1CellOps: true })]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(ADMIN).digest('hex')]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'Operations' })).status).toBe(
      201
    )
    const kv = await call('POST', `${base}/kv/namespaces`, {
      teamId: team,
      title: kvTitle,
    })
    expect(kv.status).toBe(201)
    namespaceId = kv.body.data.namespace.namespaceId
    const r2 = await call('POST', `${base}/r2/buckets`, {
      teamId: team,
      bucketName: r2Name,
    })
    expect(r2.status).toBe(201)
    bucketName = r2.body.data.bucket.bucket_name
    const d1 = await call('POST', `${base}/d1/databases`, {
      teamId: team,
      name: d1Name,
    })
    expect(d1.status).toBe(201)
    databaseId = d1.body.data.database.database_id
    const queue = await call('POST', `${base}/queues`, { teamId: team, name: queueName })
    expect(queue.status).toBe(201)
    queueId = queue.body.data.queue.queue_id
    writerKey = await mintKey('kv writer fixture', ['kv:write'])
  })

  afterAll(async () => {
    await pool.end()
  })

  it('records submitter, completion latency and redacted targets for every storage family', async () => {
    const writerAuth = writerKey.auth
    const kvPut = await call(
      'POST',
      `${base}/kv/namespaces/${namespaceId}/ops`,
      { kind: 'KV_PUT', payload: { key: 'customer:42', value: 'secret-kv-value' } },
      writerAuth
    )
    expect(kvPut.status).toBe(202)
    await new Promise((resolve) => setTimeout(resolve, 5))
    await ackCellOp(kvPut.body.data.opId)

    const r2Put = await call('POST', `${base}/r2/buckets/${bucketName}/ops`, {
      kind: 'R2_PUT',
      payload: { key: 'reports/secret.txt', body: 'secret-r2-body' },
    })
    expect(r2Put.status).toBe(202)
    await ackCellOp(r2Put.body.data.opId)

    const queueSend = await call('POST', `${base}/queues/${queueId}/messages`, {
      messages: [{ body: 'secret-queue-body' }],
    })
    expect(queueSend.status).toBe(202)
    await ackCellOp(queueSend.body.data.opId)

    const d1Query = await call('POST', `${base}/d1/databases/${databaseId}/query`, {
      sql: "select 'secret-sql-text'",
    })
    expect(d1Query.status).toBe(202)
    await ackD1Op(d1Query.body.data.opId, 'FAILED', 'unrecognized token: "\'secret-sql-text\'"')

    const bulkPut = await call(
      'POST',
      `${base}/kv/namespaces/${namespaceId}/ops`,
      {
        kind: 'KV_BULK_PUT',
        payload: {
          entries: Array.from({ length: 101 }, (_, index) => ({
            key: `bulk-${index}`,
            value: 'secret-bulk-value',
          })),
        },
      },
      writerAuth
    )
    expect(bulkPut.status).toBe(202)

    await pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, team_id)
       values ($1,$2,$3,'MIGRATIONS_APPLY',$4::jsonb,$5)`,
      [
        randomUUID(),
        cell,
        databaseId,
        JSON.stringify({
          migrations: [
            { name: '001.sql', sql: 'select secret-migration-sql' },
            { name: '002.sql', sql: 'select secret-migration-sql-2' },
          ],
        }),
        team,
      ]
    )
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, resource_key, kind, payload, team_id)
       values ($1,$2,$3,'EXPORT',$4::jsonb,$5)`,
      [randomUUID(), cell, databaseId, JSON.stringify({ tables: ['one', 'two'] }), team]
    )

    const unfiltered = await operations()
    expect(unfiltered.operations.length).toBeGreaterThan(0)

    const data = await operations(`team=${team}`)
    const byKind = new Map<string, any>(data.operations.map((op: any) => [op.kind, op]))
    for (const kind of ['KV_PUT', 'R2_PUT', 'QUEUE_SEND', 'EXECUTE']) {
      expect(byKind.has(kind), kind).toBe(true)
    }
    expect(byKind.get('KV_PUT').resource).toEqual({ type: 'kv', id: namespaceId, name: kvTitle })
    expect(byKind.get('R2_PUT').resource).toEqual({ type: 'r2', id: bucketName, name: r2Name })
    expect(byKind.get('QUEUE_SEND').resource).toEqual({
      type: 'queue',
      id: queueId,
      name: queueName,
    })
    expect(byKind.get('EXECUTE').resource).toEqual({ type: 'd1', id: databaseId, name: d1Name })

    const put = byKind.get('KV_PUT')
    expect(put.submitter).toMatchObject({
      kind: 'api_key',
      id: writerKey.id,
      label: 'kv writer fixture',
    })
    expect(typeof put.latencyMs).toBe('number')
    expect(put.latencyMs).toBeGreaterThanOrEqual(0)
    expect(put.finishedAt).toBeTruthy()
    expect(put.target.key).toBe('customer:42')
    expect(byKind.get('R2_PUT').target.key).toBe('reports/secret.txt')
    expect(byKind.get('QUEUE_SEND').target.messageCount).toBe(1)
    expect(byKind.get('EXECUTE').error).toBe('D1 operation failed; error details redacted')
    expect(byKind.get('KV_BULK_PUT').target.keyCount).toBe(101)
    expect(byKind.get('KV_BULK_PUT').target.keys).toHaveLength(100)
    expect(byKind.get('MIGRATIONS_APPLY').target).toEqual({ migrationCount: 2 })
    expect(byKind.get('EXPORT').target).toEqual({ tableCount: 2 })
    const d1Only = await operations(`team=${team}&kind=EXECUTE`)
    expect(d1Only.operations.some((op: any) => op.id === d1Query.body.data.opId)).toBe(true)
    const mismatched = await operations(`team=${team}&resource=kv&kind=EXECUTE`)
    expect(mismatched.operations).toHaveLength(0)

    const wire = JSON.stringify(data)
    for (const secret of [
      'secret-kv-value',
      'secret-r2-body',
      'secret-queue-body',
      'secret-sql-text',
      'secret-bulk-value',
      'secret-migration-sql',
      'bodyBase64',
      '"payload"',
    ]) {
      expect(wire).not.toContain(secret)
    }

    // History is bounded by operation retention, not by a hidden one-hour UI
    // window: old rows remain visible and cursor-pagination can reach them.
    await pool.query("update plane_cell_ops set created_at=now()-interval '2 hours' where id=$1", [
      kvPut.body.data.opId,
    ])
    const old = await operations(`team=${team}&kind=KV_PUT`)
    expect(old.operations.some((op: any) => op.id === kvPut.body.data.opId)).toBe(true)
  })

  it('distinguishes failed and expired operations and filters by status, kind and API key', async () => {
    const failed = await call('POST', `${base}/kv/namespaces/${namespaceId}/ops`, {
      kind: 'KV_GET',
      payload: { key: 'missing' },
    })
    expect(failed.status).toBe(202)
    await ackCellOp(
      failed.body.data.opId,
      'FAILED',
      null,
      'local disk failed while reading customer:42'
    )

    const expired = await call('POST', `${base}/kv/namespaces/${namespaceId}/ops`, {
      kind: 'KV_GET',
      payload: { key: 'late' },
      expiresAt: Math.floor(Date.now() / 1000) - 2,
    })
    expect(expired.status).toBe(202)

    const failedData = await operations(`team=${team}&status=FAILED&kind=KV_GET`)
    expect(failedData.operations).toHaveLength(1)
    expect(failedData.operations[0].kind).toBe('KV_GET')
    expect(failedData.operations[0].error).toBe('KV operation failed')
    expect(JSON.stringify(failedData)).not.toContain('customer:42')

    const r2Failed = await call('POST', `${base}/r2/buckets/${bucketName}/ops`, {
      kind: 'R2_GET',
      payload: { key: 'reports/secret.txt' },
    })
    expect(r2Failed.status).toBe(202)
    await ackCellOp(
      r2Failed.body.data.opId,
      'FAILED',
      {},
      'R2_PROVIDER_AUTH: upstream 403 AccessDenied: reports/secret.txt'
    )
    const r2Data = await operations(`team=${team}&status=FAILED&kind=R2_GET`)
    expect(r2Data.operations).toHaveLength(1)
    expect(r2Data.operations[0].error).toBe('R2_PROVIDER_AUTH')

    const ackExpired = await call('POST', `${base}/kv/namespaces/${namespaceId}/ops`, {
      kind: 'KV_DELETE',
      payload: { key: 'expired-after-dispatch' },
    })
    expect(ackExpired.status).toBe(202)
    await ackCellOp(ackExpired.body.data.opId, 'EXPIRED', {}, 'dispatch deadline passed')
    const ackExpiredData = await operations(`team=${team}&status=EXPIRED&kind=KV_DELETE`)
    expect(ackExpiredData.operations).toHaveLength(1)
    expect(ackExpiredData.operations[0].error).toBe('dispatch deadline passed')
    expect(typeof ackExpiredData.operations[0].latencyMs).toBe('number')

    const expiredData = await operations(`team=${team}&status=EXPIRED&kind=KV_GET`)
    expect(expiredData.operations).toHaveLength(1)
    expect(expiredData.operations[0].id).toBe(expired.body.data.opId)
    expect(expiredData.operations[0].error).toBe('operation expired before completion')

    const kindData = await operations(`team=${team}&kind=KV_PUT`)
    expect(kindData.operations.map((op: any) => op.kind)).toEqual(['KV_PUT'])
    const keyData = await operations(`team=${team}&apiKey=${encodeURIComponent('kv writer')}`)
    expect(keyData.operations).toHaveLength(2)
    expect(keyData.operations.every((op: any) => op.submitter.id === writerKey.id)).toBe(true)

    const scopedCell = await operations(`team=${team}&cell=${cell}&resource=kv`)
    expect(scopedCell.operations.length).toBeGreaterThanOrEqual(3)
    const wrongCell = await operations(`team=${team}&cell=no-such-cell&resource=kv`)
    expect(wrongCell.operations).toHaveLength(0)
  })

  it('hides key names without the resource read scope and paginates without duplicates', async () => {
    for (let index = 0; index < 3; index++) {
      const op = await call('POST', `${base}/kv/namespaces/${namespaceId}/ops`, {
        kind: 'KV_GET',
        payload: { key: `page-${index}` },
      })
      expect(op.status).toBe(202)
    }

    const r2Read = await call('POST', `${base}/r2/buckets/${bucketName}/ops`, {
      kind: 'R2_GET',
      payload: { key: 'object-name-needs-r2-read' },
    })
    expect(r2Read.status).toBe(202)

    const observer = await mintKey('operations observer', ['observability:read'])
    const hidden = await operations(`team=${team}&resource=kv`, observer.auth)
    expect(hidden.operations.length).toBeGreaterThan(0)
    expect(hidden.operations.every((op: any) => op.target === null)).toBe(true)
    const hiddenQueue = await operations(
      `team=${team}&resource=queue&kind=QUEUE_SEND`,
      observer.auth
    )
    expect(hiddenQueue.operations[0]?.target).toEqual({ messageCount: 1 })
    const hiddenR2 = await operations(`team=${team}&resource=r2&kind=R2_GET`, observer.auth)
    expect(hiddenR2.operations.length).toBeGreaterThan(0)
    expect(hiddenR2.operations.every((op: any) => op.target === null)).toBe(true)

    const reader = await mintKey('operations kv reader', ['observability:read', 'kv:read'])
    const visible = await operations(`team=${team}&resource=kv&kind=KV_GET`, reader.auth)
    expect(visible.operations.length).toBeGreaterThan(0)
    expect(visible.operations.some((op: any) => op.target?.key === 'page-2')).toBe(true)
    expect(JSON.stringify(visible)).not.toContain('secret-kv-value')
    const r2Reader = await mintKey('operations r2 reader', ['observability:read', 'r2:read'])
    const visibleR2 = await operations(`team=${team}&resource=r2&kind=R2_GET`, r2Reader.auth)
    expect(
      visibleR2.operations.some((op: any) => op.target?.key === 'object-name-needs-r2-read')
    ).toBe(true)

    const first = await operations(`team=${team}&limit=1`)
    expect(first.operations).toHaveLength(1)
    expect(first.hasMore).toBe(true)
    expect(first.nextCursor).toBeTruthy()
    const second = await operations(
      `team=${team}&limit=2&before=${encodeURIComponent(first.nextCursor)}`
    )
    expect(second.operations.length).toBeGreaterThan(0)
    expect(second.operations.map((op: any) => op.id)).not.toContain(first.operations[0].id)

    const interleaved = `interleaved-${suffix}`
    const newerKv = randomUUID()
    const middleD1 = randomUUID()
    const olderKv = randomUUID()
    await pool.query(
      `insert into plane_cell_ops
         (id, cell_id, resource_key, kind, payload, status, team_id, submitter_kind, submitter_id, submitter_label, created_at)
       values
         ($1,$2,'kv-interleaved','KV_GET','{}'::jsonb,'DONE',$3,'api_key',$4,$5,now()-interval '1 minute'),
         ($6,$2,'kv-interleaved','KV_GET','{}'::jsonb,'DONE',$3,'api_key',$4,$5,now()-interval '3 minutes')`,
      [newerKv, cell, team, randomUUID(), interleaved, olderKv]
    )
    await pool.query(
      `insert into plane_d1_ops
         (id, cell_id, database_id, kind, payload, status, team_id, submitter_kind, submitter_id, submitter_label, created_at)
       values ($1,$2,$3,'EXECUTE','{}'::jsonb,'DONE',$4,'api_key',$5,$6,now()-interval '2 minutes')`,
      [middleD1, cell, databaseId, team, randomUUID(), interleaved]
    )
    const merged = await operations(
      `team=${team}&apiKey=${encodeURIComponent(interleaved)}&limit=2`
    )
    expect(merged.operations.map((op: any) => op.id)).toEqual([newerKv, middleD1])
    expect(merged.hasMore).toBe(true)
    const remaining = await operations(
      `team=${team}&apiKey=${encodeURIComponent(interleaved)}&limit=2&before=${encodeURIComponent(merged.nextCursor)}`
    )
    expect(remaining.operations.map((op: any) => op.id)).toEqual([olderKv])
  })

  it('narrows member-key history to its team grants', async () => {
    const otherTeam = `obother-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId: otherTeam, name: 'Other' })).status).toBe(
      201
    )
    const otherKv = await call('POST', `${base}/kv/namespaces`, {
      teamId: otherTeam,
      title: `other-kv-${suffix}`,
    })
    expect(otherKv.status).toBe(201)
    const otherOp = await call(
      'POST',
      `${base}/kv/namespaces/${otherKv.body.data.namespace.namespaceId}/ops`,
      { kind: 'KV_PUT', payload: { key: 'other-team-key', value: 'other-team-secret' } }
    )
    expect(otherOp.status).toBe(202)

    const login = `obops${createHash('sha256').update(`member-${suffix}`).digest('hex').slice(0, 16)}`
    const credentialHash = createHash('sha256').update(`credential-${suffix}`).digest('hex')
    await pool.query('insert into plane_members (login, credential_hash) values ($1,$2)', [
      login,
      credentialHash,
    ])
    await pool.query('insert into plane_team_members (team_id, login, role) values ($1,$2,$3)', [
      team,
      login,
      'viewer',
    ])
    const token = `ofp_${createHash('sha256').update(`member-key-${suffix}`).digest('hex').slice(0, 48)}`
    await pool.query(
      `insert into plane_member_api_keys
         (id, login, label, token_hash, token_prefix, scopes, team_ids, expires_at)
       values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,now()+interval '1 hour')`,
      [
        randomUUID(),
        login,
        'team observability',
        createHash('sha256').update(token).digest('hex'),
        token.slice(0, 12),
        JSON.stringify(['observability:read']),
        JSON.stringify([team]),
      ]
    )
    const memberAuth = { authorization: `Bearer ${token}` }

    const legacyId = randomUUID()
    const otherLegacyId = randomUUID()
    const unattributedLegacyId = randomUUID()
    const {
      rows: [namespaceRow],
    } = await pool.query('select physical_id from plane_kv_namespaces where namespace_id=$1', [
      namespaceId,
    ])
    const {
      rows: [otherNamespaceRow],
    } = await pool.query('select physical_id from plane_kv_namespaces where namespace_id=$1', [
      otherKv.body.data.namespace.namespaceId,
    ])
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, resource_key, kind, payload, status)
       values ($1,$2,$3,'KV_GET',$4::jsonb,'DONE'),($5,$2,$6,'KV_GET',$7::jsonb,'DONE')`,
      [
        legacyId,
        cell,
        namespaceRow.physical_id,
        JSON.stringify({ tenantId: team }),
        otherLegacyId,
        otherNamespaceRow.physical_id,
        JSON.stringify({ tenantId: otherTeam }),
      ]
    )
    await pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, status)
       values ($1,$2,$3,'EXECUTE',$4::jsonb,'DONE')`,
      [unattributedLegacyId, cell, `legacy-${suffix}`, JSON.stringify({})]
    )

    const visible = await operations('', memberAuth)
    expect(visible.operations.length).toBeGreaterThan(0)
    expect(visible.operations.every((op: any) => op.teamId === team)).toBe(true)
    expect(visible.operations.map((op: any) => op.id)).toContain(legacyId)
    expect(visible.operations.map((op: any) => op.id)).not.toContain(otherOp.body.data.opId)
    expect(visible.operations.map((op: any) => op.id)).not.toContain(otherLegacyId)
    expect(visible.operations.map((op: any) => op.id)).not.toContain(unattributedLegacyId)

    const denied = await call(
      'GET',
      `/api/v1/observability/operations?team=${otherTeam}`,
      undefined,
      memberAuth
    )
    expect(denied.status).toBe(403)
  })

  it('does not widen worker log tokens into management operation history', async () => {
    const workerId = `${team}:ops-worker`
    await pool.query(
      'insert into plane_workers (id,team_id,cluster_id,name) values ($1,$2,$3,$4)',
      [workerId, team, cell, 'ops-worker']
    )
    const token = `ofw_${createHash('sha256').update(`worker-${suffix}`).digest('hex')}`
    await pool.query(
      `insert into plane_worker_tokens (id,cell_id,worker_id,label,scopes,token_hash,expires_at)
       values ($1,$2,$3,$4,$5,$6,now()+interval '1 hour')`,
      [
        randomUUID(),
        cell,
        workerId,
        'worker logs',
        ['logs:read'],
        createHash('sha256').update(token).digest('hex'),
      ]
    )
    const denied = await call('GET', `/api/v1/observability/operations?team=${team}`, undefined, {
      authorization: `Bearer ${token}`,
    })
    expect(denied.status).toBe(403)
  })

  it('rejects inconsistent time ranges and malformed cursors', async () => {
    const reversed = await call(
      'GET',
      `/api/v1/observability/operations?since=2000&until=1000`,
      undefined,
      json
    )
    expect(reversed.status).toBe(400)
    const cursor = await call(
      'GET',
      `/api/v1/observability/operations?before=not-a-cursor`,
      undefined,
      json
    )
    expect(cursor.status).toBe(400)
  })

  it('surfaces R2 stats failures and keeps only the newest failure per bucket', async () => {
    const bucketId = (
      await pool.query('select bucket_id from plane_r2_buckets where bucket_name=$1', [bucketName])
    ).rows[0].bucket_id as string
    const insertStats = async (status: 'PENDING' | 'FAILED', error: string | null, age: string) => {
      const id = randomUUID()
      await pool.query(
        `insert into plane_cell_ops
           (id,cell_id,worker_id,resource_key,kind,payload,status,error,team_id,
            submitter_kind,submitter_id,submitter_label,created_at)
         values ($1,$2,'',$3,'R2_STATS',$4,$5,$6,$7,
                 'system','r2-stats-observation','R2 stats observation',now()-($8::text)::interval)`,
        [id, cell, bucketId, { tenantId: team, bucketId }, status, error, team, age]
      )
      return id
    }
    await insertStats('FAILED', 'R2_PROVIDER_AUTH: upstream 401 Unauthorized', '3 hours')
    await insertStats('FAILED', 'R2_PROVIDER_AUTH: upstream 401 Unauthorized', '2 hours')
    await insertStats('FAILED', 'R2_PROVIDER_AUTH: upstream 401 Unauthorized', '1 hour')

    const history = await operations(`team=${team}&status=FAILED&kind=R2_STATS`)
    expect(history.operations).toHaveLength(3)
    expect(history.operations[0].error).toBe('R2_PROVIDER_AUTH')

    const newestFailure = await insertStats('PENDING', null, '0 seconds')
    await ackCellOp(newestFailure, 'FAILED', {}, 'R2_PROVIDER_AUTH: upstream 401 Unauthorized')
    const collapsed = await operations(`team=${team}&status=FAILED&kind=R2_STATS`)
    expect(collapsed.operations).toHaveLength(1)
    expect(collapsed.operations[0]).toMatchObject({
      id: newestFailure,
      kind: 'R2_STATS',
      error: 'R2_PROVIDER_AUTH',
      resource: { type: 'r2', name: bucketName, id: bucketName },
    })

    const recovered = await insertStats('PENDING', null, '0 seconds')
    await ackCellOp(recovered, 'DONE', {
      objects: 1,
      sizeBytes: 2,
      truncated: false,
      sampledAtMs: Date.now(),
    })
    const cleared = await operations(`team=${team}&status=FAILED&kind=R2_STATS`)
    expect(cleared.operations).toHaveLength(0)
    const success = await operations(`team=${team}&status=DONE&kind=R2_STATS`)
    expect(success.operations.some((op: any) => op.id === recovered)).toBe(true)

    // Undelivered scans expire in the sweeper instead of the ack path; the
    // same one-row bound must apply there.
    for (const age of ['3 hours', '2 hours', '1 hour']) {
      await pool.query(
        `insert into plane_cell_ops
           (id,cell_id,worker_id,resource_key,kind,payload,status,expires_at,team_id,
            submitter_kind,submitter_id,created_at)
         values ($1,$2,'',$3,'R2_STATS',$4,'PENDING',now()-($5::text)::interval,$6,
                 'system','r2-stats-observation',now()-($5::text)::interval)`,
        [randomUUID(), cell, bucketId, { tenantId: team, bucketId }, age, team]
      )
    }
    const swept = await expireUndeliveredOps(pool)
    expect(swept.cellOps).toBeGreaterThanOrEqual(3)
    const { rows: expired } = await pool.query(
      `select count(*)::int as n from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and kind='R2_STATS' and status='EXPIRED'`,
      [cell, bucketId]
    )
    expect(expired[0].n).toBe(1)
  })

  it('classifies queue deletion operations and keeps their submitter provenance', async () => {
    const deleted = await call('DELETE', `${base}/queues/${queueId}`)
    expect(deleted.status).toBe(202)
    const data = await operations(`team=${team}&resource=queue&kind=DROP`)
    expect(data.operations).toHaveLength(1)
    expect(data.operations[0]).toMatchObject({
      kind: 'DROP',
      resource: { type: 'queue', id: queueId },
      submitter: { kind: 'admin', id: 'master' },
    })
  })

  it('does not admit scoped keys without observability read', async () => {
    const kvOnly = await mintKey('kv only observer', ['kv:read'])
    const denied = await call(
      'GET',
      `/api/v1/observability/operations?team=${team}`,
      undefined,
      kvOnly.auth
    )
    expect(denied.status).toBe(403)
  })
})
