/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * API key lifecycle: master-only management, one-time plaintext, scope
 * enforcement matrix across the management surface, revoke/expiry semantics.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'apikey-admin-token-0123456789abcdef0'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('api keys e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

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
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  async function mintKey(label: string, scopes: string[]): Promise<Record<string, string>> {
    const created = await call('POST', '/api/v1/api-keys', { label, scopes })
    expect(created.status).toBe(201)
    return {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('apikey-signing-secret-test-000000001'),
      secrets: createSecretsCipher('apikey-secrets-key-test-000000000001'),
      bundleStore: new NoBundles(),
    })
  })

  it('issues keys with one-time plaintext and master-only management', async () => {
    const created = await call('POST', '/api/v1/api-keys', {
      label: 'ci deployer',
      scopes: ['workers:write', 'workers:read'],
    })
    expect(created.status).toBe(201)
    expect(created.body.data.key.token).toMatch(/^ofk_[0-9a-f]{48}$/)
    // list output never carries the plaintext or the hash
    const listed = await call('GET', '/api/v1/api-keys')
    expect(JSON.stringify(listed.body)).not.toContain(created.body.data.key.token)
    expect(listed.body.data.keys[0].label).toBe('ci deployer')

    // a scoped key may not manage keys — not even read them
    const keyAuth = {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
    expect((await call('GET', '/api/v1/api-keys', undefined, keyAuth)).status).toBe(403)
    expect(
      (await call('POST', '/api/v1/api-keys', { label: 'x', scopes: ['*'] }, keyAuth)).status
    ).toBe(403)
  })

  it('enforces scopes per resource and method', async () => {
    const created = await call('POST', '/api/v1/api-keys', {
      label: 'kv reader',
      scopes: ['kv:read'],
    })
    const auth = {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
    // kv read passes scope enforcement (404/200 downstream of authz is fine —
    // the point is it is NOT a 401/403)
    const kvRead = await call('GET', '/api/v1/cells/cell-a/kv/namespaces', undefined, auth)
    expect([200, 404, 400]).toContain(kvRead.status)
    // kv write is forbidden for a read-only key
    expect(
      (await call('POST', '/api/v1/cells/cell-a/teams/t/kv/namespaces', { title: 'x' }, auth))
        .status
    ).toBe(403)
    // other resources forbidden even for read
    expect((await call('GET', '/api/v1/backups', undefined, auth)).status).toBe(403)
    // surface with no resource segment is master-only
    expect((await call('GET', '/api/v1/api-keys', undefined, auth)).status).toBe(403)
    // garbage tokens stay unauthorized
    expect(
      (
        await call('GET', '/api/v1/backups', undefined, {
          authorization: 'Bearer ofk_' + '0'.repeat(48),
        })
      ).status
    ).toBe(401)
  })

  it('requires vectorize scopes for vectorize indexes and their purge op, not cells scopes', async () => {
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    const cell = `vxk-${suffix}`
    const team = `vxt-${suffix}`
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    await pool.query(
      `update plane_cells
          set capabilities = coalesce(capabilities, '{}'::jsonb) ||
            '{"storagePurge":true,"vectorizePurge":true}'::jsonb
        where cluster_id=$1`,
      [cell]
    )
    const base = `/api/v1/cells/${cell}/vectorize/indexes`
    const created = await call('POST', base, {
      teamId: team,
      name: 'docs-index',
      dimensions: 8,
      metric: 'cosine',
    })
    expect(created.status).toBe(201)
    const indexId = created.body.data.index.index_id as string

    const cellsRead = await mintKey('vx cells reader', ['cells:read'])
    const cellsWrite = await mintKey('vx cells writer', ['cells:write'])
    const vectorizeRead = await mintKey('vx reader', ['vectorize:read'])
    const vectorizeWrite = await mintKey('vx writer', ['vectorize:write'])

    // A cells-scoped key inherits nothing: reads, binding reads, creates and
    // purges for a caller-chosen team are all refused before the handler.
    const deniedList = await call('GET', base, undefined, cellsRead)
    expect(deniedList.status).toBe(403)
    expect(deniedList.body.error.code).toBe('OF_API_KEY_SCOPE')
    expect(JSON.stringify(deniedList.body)).not.toContain(indexId)
    expect((await call('GET', `${base}/${indexId}/binding`, undefined, cellsRead)).status).toBe(403)
    expect(
      (
        await call(
          'POST',
          base,
          { teamId: team, name: 'stolen-index', dimensions: 8, metric: 'cosine' },
          cellsWrite
        )
      ).status
    ).toBe(403)
    expect((await call('DELETE', `${base}/${indexId}`, undefined, cellsWrite)).status).toBe(403)
    const stolen = await pool.query(
      'select 1 from plane_vectorize_indexes where cluster_id=$1 and name=$2',
      [cell, 'stolen-index']
    )
    expect(stolen.rowCount).toBe(0)

    // vectorize:read reads but cannot create or purge.
    const listed = await call('GET', base, undefined, vectorizeRead)
    expect(listed.status).toBe(200)
    expect(listed.body.data.indexes.map((index: any) => index.index_id)).toContain(indexId)
    expect((await call('GET', `${base}/${indexId}/binding`, undefined, vectorizeRead)).status).toBe(
      200
    )
    expect(
      (
        await call(
          'POST',
          base,
          { teamId: team, name: 'read-only-index', dimensions: 8, metric: 'cosine' },
          vectorizeRead
        )
      ).status
    ).toBe(403)
    expect((await call('DELETE', `${base}/${indexId}`, undefined, vectorizeRead)).status).toBe(403)

    // vectorize:write creates and purges; the purge op is then pollable only
    // with vectorize:write, not with the cells scope that used to own it.
    const purgeIndex = await call(
      'POST',
      base,
      { teamId: team, name: 'purge-me', dimensions: 8, metric: 'cosine' },
      vectorizeWrite
    )
    expect(purgeIndex.status).toBe(201)
    const purgeId = purgeIndex.body.data.index.index_id as string
    expect((await call('DELETE', `${base}/${purgeId}`, undefined, cellsWrite)).status).toBe(403)
    const forged = await pool.query(
      "select 1 from plane_cell_ops where cell_id=$1 and kind='STORAGE_PURGE' and resource_key=$2",
      [cell, purgeId]
    )
    expect(forged.rowCount).toBe(0)

    const started = await call('DELETE', `${base}/${purgeId}`, undefined, vectorizeWrite)
    expect(started.status).toBe(202)
    const opId = started.body.data.opId as string
    const pollPath = `/api/v1/cells/${cell}/ops/${opId}`
    expect((await call('GET', pollPath, undefined, vectorizeWrite)).status).toBe(200)
    expect((await call('GET', pollPath, undefined, vectorizeRead)).status).toBe(403)
    expect((await call('GET', pollPath, undefined, cellsWrite)).status).toBe(403)

    const ledger = await call('GET', `/api/v1/cells/${cell}/cell-ops`, undefined, vectorizeWrite)
    expect(ledger.status).toBe(200)
    expect(ledger.body.data.ops.map((op: any) => op.id)).toContain(opId)
    const cellsLedger = await call('GET', `/api/v1/cells/${cell}/cell-ops`, undefined, cellsRead)
    expect(cellsLedger.status).toBe(200)
    expect(cellsLedger.body.data.ops.map((op: any) => op.id)).not.toContain(opId)
  })

  it('requires observability read rather than cell read for legacy cell logs', async () => {
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    const cell = `akl-${suffix}`
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `insert into plane_logs (cell_id,worker_id,seq,ts_ms,level,message)
       values ($1,'tenant-a:worker',1,100,'info','tenant log contents')`,
      [cell]
    )

    const cellsRead = await mintKey('cell metadata reader', ['cells:read'])
    const observabilityRead = await mintKey('observability reader', ['observability:read'])
    const path = `/api/v1/cells/${cell}/logs?workerId=tenant-a:worker`

    const denied = await call('GET', path, undefined, cellsRead)
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('OF_API_KEY_SCOPE')
    const allowed = await call('GET', path, undefined, observabilityRead)
    expect(allowed.status).toBe(200)
    expect(allowed.body.data.logs.map((log: any) => log.message)).toEqual(['tenant log contents'])
  })

  describe('resource operation authorization', () => {
    let fixture: any

    beforeAll(async () => {
      const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
      const cell = `akc-${suffix}`
      const team = `akt-${suffix}`
      const workerName = 'w'
      const workflowName = 'wfop'
      await pool.query(
        'insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2) on conflict (cell_id) do nothing',
        [cell, JSON.stringify({ cron: true, assets: true, analyticsEngine: true })]
      )
      await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'keys'])
      await pool.query(
        'insert into plane_workers (id,team_id,cluster_id,name) values ($1,$2,$3,$4)',
        [`${team}:${workerName}`, team, cell, workerName]
      )
      await pool.query(
        `insert into plane_workflows (workflow_id, worker_id, team_id, cluster_id, name, class_name)
         values ($1,$2,$3,$4,$5,$6)`,
        [`wf-${suffix}`, `${team}:${workerName}`, team, cell, workflowName, 'WfOp']
      )
      const base = `/api/v1/cells/${cell}`
      const kv = await call('POST', `${base}/kv/namespaces`, {
        teamId: team,
        title: `kv-${suffix}`,
      })
      expect(kv.status).toBe(201)
      const r2 = await call('POST', `${base}/r2/buckets`, {
        teamId: team,
        bucketName: `b${suffix}`,
      })
      expect(r2.status).toBe(201)
      const d1 = await call('POST', `${base}/d1/databases`, {
        teamId: team,
        name: `d${suffix}`,
      })
      expect(d1.status).toBe(201)
      const queue = await call('POST', `${base}/queues`, {
        teamId: team,
        name: `q${suffix}`,
      })
      expect(queue.status).toBe(201)
      fixture = {
        cell,
        team,
        base,
        namespaceId: kv.body.data.namespace.namespaceId,
        bucket: r2.body.data.bucket.bucket_name,
        databaseId: d1.body.data.database.database_id,
        queueId: queue.body.data.queue.queue_id,
        workerName,
        workflowName,
      }
    })

    it('requires kv read for read-kind ops, kv write for write-kind ops, and exact polling scope', async () => {
      const kvRead = await mintKey('kv read', ['kv:read'])
      const kvReadOther = await mintKey('kv read other', ['kv:read'])
      const kvWrite = await mintKey('kv write', ['kv:write'])
      const unrelated = await mintKey('unrelated', ['backups:read'])
      const cellsRead = await mintKey('cells reader', ['cells:read'])
      const path = `${fixture.base}/kv/namespaces/${fixture.namespaceId}/ops`

      // Both non-mutating kinds are submittable with read scope even though
      // submission itself is a POST.
      const get = await call('POST', path, { kind: 'KV_GET', payload: { key: 'a' } }, kvRead)
      expect(get.status).toBe(202)
      const list = await call('POST', path, { kind: 'KV_LIST', payload: {} }, kvRead)
      expect(list.status).toBe(202)

      // A write-only or unrelated key cannot perform a read; a read-only key
      // cannot mutate. The middleware admits resource holders, then the route
      // re-checks the validated server-side kind before any op is minted.
      expect(
        (await call('POST', path, { kind: 'KV_GET', payload: { key: 'a' } }, kvWrite)).status
      ).toBe(403)
      expect(
        (await call('POST', path, { kind: 'KV_GET', payload: { key: 'a' } }, unrelated)).status
      ).toBe(403)
      expect(
        (await call('POST', path, { kind: 'KV_PUT', payload: { key: 'a', value: 'b' } }, kvRead))
          .status
      ).toBe(403)
      const put = await call(
        'POST',
        path,
        { kind: 'KV_PUT', payload: { key: 'a', value: 'b' } },
        kvWrite
      )
      expect(put.status).toBe(202)

      // Unified polling follows the stored op kind, never the `cells` path
      // segment. Another key with the same resource scope can poll: scopes are
      // type-wide operator grants, not per-creator object capabilities.
      const getPoll = `${fixture.base}/ops/${get.body.data.opId}`
      expect((await call('GET', getPoll, undefined, kvRead)).status).toBe(200)
      expect((await call('GET', getPoll, undefined, kvReadOther)).status).toBe(200)
      expect((await call('GET', getPoll, undefined, kvWrite)).status).toBe(403)
      expect((await call('GET', getPoll, undefined, cellsRead)).status).toBe(403)
      const putPoll = `${fixture.base}/ops/${put.body.data.opId}`
      expect((await call('GET', putPoll, undefined, kvWrite)).status).toBe(200)
      expect((await call('GET', putPoll, undefined, kvRead)).status).toBe(403)

      // Op history endpoints admit either side of the resource but filter each
      // row to the caller's exact kind scope, so they cannot become a readback
      // bypass for the unified endpoint.
      const readHistory = await call('GET', path, undefined, kvRead)
      expect(readHistory.status).toBe(200)
      const readIds = readHistory.body.data.ops.map((op: any) => op.id)
      expect(readIds).toContain(get.body.data.opId)
      expect(readIds).toContain(list.body.data.opId)
      expect(readIds).not.toContain(put.body.data.opId)
      const writeHistory = await call('GET', path, undefined, kvWrite)
      const writeIds = writeHistory.body.data.ops.map((op: any) => op.id)
      expect(writeIds).toContain(put.body.data.opId)
      expect(writeIds).not.toContain(get.body.data.opId)

      // The generic cross-resource ledger is filtered the same way; a cell
      // reader no longer has an indirect all-resource result channel.
      const kvLedger = await call('GET', `${fixture.base}/cell-ops`, undefined, kvRead)
      expect(kvLedger.status).toBe(200)
      const kvLedgerIds = kvLedger.body.data.ops.map((op: any) => op.id)
      expect(kvLedgerIds).toContain(get.body.data.opId)
      expect(kvLedgerIds).not.toContain(put.body.data.opId)
      const cellLedger = await call('GET', `${fixture.base}/cell-ops`, undefined, cellsRead)
      expect(cellLedger.status).toBe(200)
      expect(cellLedger.body.data.ops).toHaveLength(0)

      // The cell in the URL remains authoritative. For a scoped key an op id
      // that does not resolve in that cell has no classifiable origin, so it
      // fails closed; broad/master credentials retain the ordinary 404.
      const otherCell = `ako-${fixture.cell}`
      await pool.query(
        'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
        [otherCell]
      )
      expect(
        (
          await call(
            'GET',
            `/api/v1/cells/${otherCell}/ops/${get.body.data.opId}`,
            undefined,
            kvRead
          )
        ).status
      ).toBe(403)
      expect(
        (await call('GET', `/api/v1/cells/${otherCell}/ops/${get.body.data.opId}`)).status
      ).toBe(404)
    })

    it('applies the same kind/resource matrix to r2 and denies cross-resource polling', async () => {
      const kvRead = await mintKey('kv read', ['kv:read'])
      const r2Read = await mintKey('r2 read', ['r2:read'])
      const r2Write = await mintKey('r2 write', ['r2:write'])
      const path = `${fixture.base}/r2/buckets/${fixture.bucket}/ops`

      const list = await call('POST', path, { kind: 'R2_LIST', payload: {} }, r2Read)
      expect(list.status).toBe(202)
      expect(
        (await call('POST', path, { kind: 'R2_GET', payload: { key: 'a' } }, r2Write)).status
      ).toBe(403)
      expect(
        (await call('POST', path, { kind: 'R2_PUT', payload: { key: 'a', body: 'b' } }, r2Read))
          .status
      ).toBe(403)
      const put = await call(
        'POST',
        path,
        { kind: 'R2_PUT', payload: { key: 'a', body: 'b' } },
        r2Write
      )
      expect(put.status).toBe(202)
      const kvGet = await call(
        'POST',
        `${fixture.base}/kv/namespaces/${fixture.namespaceId}/ops`,
        { kind: 'KV_GET', payload: { key: 'cross' } },
        kvRead
      )
      expect(kvGet.status).toBe(202)

      // Correct-resource exact kind passes; cross-resource ids are opaque.
      expect(
        (await call('GET', `${fixture.base}/ops/${list.body.data.opId}`, undefined, r2Read)).status
      ).toBe(200)
      expect(
        (await call('GET', `${fixture.base}/ops/${put.body.data.opId}`, undefined, r2Write)).status
      ).toBe(200)
      expect(
        (await call('GET', `${fixture.base}/ops/${list.body.data.opId}`, undefined, kvRead)).status
      ).toBe(403)
      expect(
        (await call('GET', `${fixture.base}/ops/${kvGet.body.data.opId}`, undefined, r2Read)).status
      ).toBe(403)
      expect(
        (await call('GET', `${fixture.base}/ops/${put.body.data.opId}`, undefined, r2Read)).status
      ).toBe(403)
    })

    it('scopes KV and R2 storage-purge ops to their resource write scopes', async () => {
      await pool.query(
        `update plane_cells
            set capabilities = coalesce(capabilities, '{}'::jsonb) ||
              '{"storagePurge":true,"kv":true,"r2":true}'::jsonb
          where cluster_id=$1`,
        [fixture.cell]
      )
      const kvWrite = await mintKey('kv purge writer', ['kv:write'])
      const kvRead = await mintKey('kv purge reader', ['kv:read'])
      const r2Write = await mintKey('r2 purge writer', ['r2:write'])
      const cellsWrite = await mintKey('cells purge writer', ['cells:write'])
      const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`

      const kv = await call('POST', `${fixture.base}/kv/namespaces`, {
        teamId: fixture.team,
        title: `purge-key-${suffix}`.slice(0, 63),
      })
      expect(kv.status).toBe(201)
      const namespaceId = kv.body.data.namespace.namespaceId as string
      expect(
        (
          await call(
            'DELETE',
            `${fixture.base}/kv/namespaces/${namespaceId}`,
            undefined,
            cellsWrite
          )
        ).status
      ).toBe(403)
      const kvPurge = await call(
        'DELETE',
        `${fixture.base}/kv/namespaces/${namespaceId}`,
        undefined,
        kvWrite
      )
      expect(kvPurge.status).toBe(202)
      const kvPoll = `${fixture.base}/ops/${kvPurge.body.data.opId}`
      expect((await call('GET', kvPoll, undefined, kvWrite)).status).toBe(200)
      expect((await call('GET', kvPoll, undefined, kvRead)).status).toBe(403)
      expect((await call('GET', kvPoll, undefined, r2Write)).status).toBe(403)
      expect((await call('GET', kvPoll, undefined, cellsWrite)).status).toBe(403)

      const bucketName = `purge-key-${suffix}`.slice(0, 63).toLowerCase()
      const r2 = await call('POST', `${fixture.base}/r2/buckets`, {
        teamId: fixture.team,
        bucketName,
      })
      expect(r2.status).toBe(201)
      expect(
        (await call('DELETE', `${fixture.base}/r2/buckets/${bucketName}`, undefined, cellsWrite))
          .status
      ).toBe(403)
      const r2Purge = await call(
        'DELETE',
        `${fixture.base}/r2/buckets/${bucketName}`,
        undefined,
        r2Write
      )
      expect(r2Purge.status).toBe(202)
      const r2Poll = `${fixture.base}/ops/${r2Purge.body.data.opId}`
      expect((await call('GET', r2Poll, undefined, r2Write)).status).toBe(200)
      expect((await call('GET', r2Poll, undefined, kvWrite)).status).toBe(403)
      expect((await call('GET', r2Poll, undefined, cellsWrite)).status).toBe(403)

      const kvLedger = await call('GET', `${fixture.base}/cell-ops`, undefined, kvWrite)
      expect(kvLedger.body.data.ops.map((op: any) => op.id)).toContain(kvPurge.body.data.opId)
      expect(kvLedger.body.data.ops.map((op: any) => op.id)).not.toContain(r2Purge.body.data.opId)
    })

    it('re-authorizes a waited op result against key revocation and narrowing', async () => {
      const queryPath = `${fixture.base}/d1/databases/${fixture.databaseId}/query`
      const queryBody = { sql: 'select 1 as n' }

      async function mintScoped(label: string, scopes: string[]) {
        const created = await call('POST', '/api/v1/api-keys', { label, scopes })
        expect(created.status).toBe(201)
        return {
          id: created.body.data.key.id as string,
          auth: {
            authorization: `Bearer ${created.body.data.key.token}`,
            'content-type': 'application/json',
          },
        }
      }

      // Fire one waited poll and return only once it is certainly inside the
      // wait loop: the op stays PENDING (no cell executes in this harness),
      // so after 350ms the long poll has passed its initial authorization and
      // is sleeping between re-reads. The caller then mutates the key and
      // completes the row, in that order.
      async function startWaitedPoll(auth: Record<string, string>) {
        const created = await call('POST', queryPath, queryBody, auth)
        expect(created.status).toBe(202)
        const opId = created.body.data.opId as string
        const waiting = call('GET', `${fixture.base}/ops/${opId}?waitMs=8000`, undefined, auth)
        await new Promise((resolve) => setTimeout(resolve, 350))
        return { waiting, opId }
      }

      async function completeOp(opId: string) {
        await pool.query(
          `update plane_d1_ops set status='DONE', result='{"results":[]}'::jsonb where id=$1`,
          [opId]
        )
      }

      // Revocation mid-wait: the terminal result must not reach the dead key.
      const revoked = await mintScoped('revoked mid wait', ['d1:write'])
      const revokedPoll = await startWaitedPoll(revoked.auth)
      expect((await call('DELETE', `/api/v1/api-keys/${revoked.id}`)).status).toBe(200)
      await completeOp(revokedPoll.opId)
      expect((await revokedPoll.waiting).status).toBe(401)

      // Narrowing mid-wait: dropping the admitting scope is the same failure
      // even though the key itself stays alive.
      const narrowed = await mintScoped('narrowed mid wait', ['d1:write'])
      const narrowedPoll = await startWaitedPoll(narrowed.auth)
      expect(
        (
          await call('PATCH', `/api/v1/api-keys/${narrowed.id}`, {
            scopes: ['kv:read'],
          })
        ).status
      ).toBe(200)
      await completeOp(narrowedPoll.opId)
      expect((await narrowedPoll.waiting).status).toBe(403)

      // Control: a key that stays live and scoped still receives its result.
      const live = await mintScoped('live key control', ['d1:write'])
      const livePoll = await startWaitedPoll(live.auth)
      await completeOp(livePoll.opId)
      const finished = await livePoll.waiting
      expect(finished.status).toBe(200)
      expect(finished.body.data.op.status).toBe('DONE')
    })

    it('re-authorizes a waited R2 stats scan against key revocation and narrowing', async () => {
      await pool.query(
        `update plane_cells set capabilities = coalesce(capabilities, '{}'::jsonb) || '{"r2":true}'::jsonb
          where cell_id=$1`,
        [fixture.cell]
      )
      const statsPath = `${fixture.base}/r2/buckets/${fixture.bucket}/stats?refresh=1&waitMs=8000`

      async function mintR2(label: string) {
        const created = await call('POST', '/api/v1/api-keys', { label, scopes: ['r2:read'] })
        expect(created.status).toBe(201)
        return {
          id: created.body.data.key.id as string,
          auth: {
            authorization: `Bearer ${created.body.data.key.token}`,
            'content-type': 'application/json',
          },
        }
      }

      // Start a refreshing stats read and return once its R2_STATS op
      // exists and the handler is inside the wait loop.
      async function startWaitedStats(auth: Record<string, string>) {
        const waiting = call('GET', statsPath, undefined, auth)
        let opId: string | null = null
        for (let i = 0; i < 100 && !opId; i++) {
          const found = await pool.query(
            `select id from plane_cell_ops
              where cell_id=$1 and kind='R2_STATS' and status='PENDING'
              order by seq desc limit 1`,
            [fixture.cell]
          )
          opId = (found.rows[0]?.id as string | undefined) ?? null
          if (!opId) await new Promise((resolve) => setTimeout(resolve, 50))
        }
        expect(opId).toBeTruthy()
        await new Promise((resolve) => setTimeout(resolve, 300))
        return { waiting, opId: opId! }
      }

      async function completeStatsOp(opId: string) {
        await pool.query(
          `update plane_cell_ops
              set status='DONE',
                  result=$2::jsonb
            where id=$1`,
          [
            opId,
            JSON.stringify({
              objects: 7,
              sizeBytes: 70,
              truncated: false,
              sampledAtMs: Date.now(),
            }),
          ]
        )
      }

      // Revocation mid-wait: the completed scan must not reach the dead key.
      const revoked = await mintR2('r2 stats revoked mid wait')
      const revokedPoll = await startWaitedStats(revoked.auth)
      expect((await call('DELETE', `/api/v1/api-keys/${revoked.id}`)).status).toBe(200)
      await completeStatsOp(revokedPoll.opId)
      const revokedResult = await revokedPoll.waiting
      expect(revokedResult.status).toBe(401)
      expect(JSON.stringify(revokedResult.body)).not.toContain('"objects":7')

      // Narrowing mid-wait: dropping r2:read is the same failure.
      const narrowed = await mintR2('r2 stats narrowed mid wait')
      const narrowedPoll = await startWaitedStats(narrowed.auth)
      expect(
        (
          await call('PATCH', `/api/v1/api-keys/${narrowed.id}`, {
            scopes: ['kv:read'],
          })
        ).status
      ).toBe(200)
      await completeStatsOp(narrowedPoll.opId)
      const narrowedResult = await narrowedPoll.waiting
      expect(narrowedResult.status).toBe(403)
      expect(JSON.stringify(narrowedResult.body)).not.toContain('"objects":7')

      // Control: a key that stays live and scoped receives the scan.
      const live = await mintR2('r2 stats live control')
      const livePoll = await startWaitedStats(live.auth)
      await completeStatsOp(livePoll.opId)
      const finished = await livePoll.waiting
      expect(finished.status).toBe(200)
      expect(finished.body.data).toMatchObject({ objects: 7, sizeBytes: 70, pending: false })
    })

    it('fails closed for ambiguous d1 sql and mutating queue operations', async () => {
      const d1Read = await mintKey('d1 read', ['d1:read'])
      const d1Write = await mintKey('d1 write', ['d1:write'])
      const queuesRead = await mintKey('queues read', ['queues:read'])
      const queuesWrite = await mintKey('queues write', ['queues:write'])

      // Even a SELECT is write-scoped: the EXECUTE kind does not encode a
      // trustworthy read/write split, and the plane does not attempt SQL
      // analysis as an authorization boundary.
      const queryBody = { sql: 'select 1 as n' }
      const queryPath = `${fixture.base}/d1/databases/${fixture.databaseId}/query`
      expect((await call('POST', queryPath, queryBody, d1Read)).status).toBe(403)
      const query = await call('POST', queryPath, queryBody, d1Write)
      expect(query.status).toBe(202)
      expect(
        (await call('GET', `${fixture.base}/ops/${query.body.data.opId}`, undefined, d1Write))
          .status
      ).toBe(200)
      expect(
        (await call('GET', `${fixture.base}/ops/${query.body.data.opId}`, undefined, d1Read)).status
      ).toBe(403)

      // Rename is a d1:write mutation: the read key is refused and the row
      // keeps its name; the write key renames in place (same database_id).
      const renamePath = `${fixture.base}/d1/databases/${fixture.databaseId}`
      const newName = `renamed-${fixture.databaseId.slice(0, 10)}`
      expect((await call('PATCH', renamePath, { name: newName }, d1Read)).status).toBe(403)
      const renamed = await call('PATCH', renamePath, { name: newName }, d1Write)
      expect(renamed.status).toBe(200)
      expect(renamed.body.data.database).toMatchObject({
        database_id: fixture.databaseId,
        name: newName,
      })

      const messagePath = `${fixture.base}/queues/${fixture.queueId}/messages`
      const messageBody = { messages: [{ body: 'hello' }] }
      expect((await call('POST', messagePath, messageBody, queuesRead)).status).toBe(403)
      const send = await call('POST', messagePath, messageBody, queuesWrite)
      expect(send.status).toBe(202)
      expect(
        (await call('GET', `${fixture.base}/ops/${send.body.data.opId}`, undefined, queuesWrite))
          .status
      ).toBe(200)
      expect(
        (await call('GET', `${fixture.base}/ops/${send.body.data.opId}`, undefined, queuesRead))
          .status
      ).toBe(403)
    })

    it('classifies workflow kinds, validates generic submission kinds, and preserves broad credentials', async () => {
      const workflowsRead = await mintKey('workflows read', ['workflows:read'])
      const workflowsWrite = await mintKey('workflows write', ['workflows:write'])
      const wildcard = await mintKey('wildcard', ['*'])
      const wfPath = `${fixture.base}/teams/${fixture.team}/workers/${fixture.workerName}/workflows/${fixture.workflowName}/ops`

      const wfGet = await call('POST', wfPath, { kind: 'WF_GET', instanceId: 'i-1' }, workflowsRead)
      expect(wfGet.status).toBe(202)
      expect(
        (await call('POST', wfPath, { kind: 'WF_GET', instanceId: 'i-1' }, workflowsWrite)).status
      ).toBe(403)
      expect(
        (
          await call(
            'POST',
            wfPath,
            { kind: 'WF_EVENT', instanceId: 'i-1', eventType: 'approval' },
            workflowsRead
          )
        ).status
      ).toBe(403)
      const wfEvent = await call(
        'POST',
        wfPath,
        { kind: 'WF_EVENT', instanceId: 'i-1', eventType: 'approval' },
        workflowsWrite
      )
      expect(wfEvent.status).toBe(202)
      expect(
        (await call('GET', `${fixture.base}/ops/${wfGet.body.data.opId}`, undefined, workflowsRead))
          .status
      ).toBe(200)
      expect(
        (
          await call(
            'GET',
            `${fixture.base}/ops/${wfEvent.body.data.opId}`,
            undefined,
            workflowsWrite
          )
        ).status
      ).toBe(200)
      expect(
        (
          await call(
            'GET',
            `${fixture.base}/ops/${wfEvent.body.data.opId}`,
            undefined,
            workflowsRead
          )
        ).status
      ).toBe(403)

      // Analytics query is also read-kind despite POST submission: cell-read
      // can submit and poll it, while write-only cell access cannot read data.
      const cellsRead = await mintKey('cells read', ['cells:read'])
      const cellsWrite = await mintKey('cells write', ['cells:write'])
      const analyticsBody = { teamId: fixture.team, dataset: 'usage', sql: 'select 1' }
      expect(
        (await call('POST', `${fixture.base}/analytics/query`, analyticsBody, cellsWrite)).status
      ).toBe(403)
      const analytics = await call(
        'POST',
        `${fixture.base}/analytics/query`,
        analyticsBody,
        cellsRead
      )
      expect(analytics.status).toBe(202)
      expect(
        (await call('GET', `${fixture.base}/ops/${analytics.body.data.opId}`, undefined, cellsRead))
          .status
      ).toBe(200)

      // The low-level generic cell-op endpoint uses the same server-side kind
      // matrix. It still refuses resource-scoped kinds outright; a client
      // cannot shape resourceKey/payload into a forged KV authorization carrier.
      const genericWf = await call(
        'POST',
        `${fixture.base}/cell-ops`,
        { kind: 'WF_GET', payload: {} },
        workflowsRead
      )
      expect(genericWf.status).toBe(201)
      expect(
        (
          await call(
            'GET',
            `${fixture.base}/ops/${genericWf.body.data.id}`,
            undefined,
            workflowsRead
          )
        ).status
      ).toBe(200)
      expect(
        (
          await call(
            'POST',
            `${fixture.base}/cell-ops`,
            { kind: 'KV_GET', resourceKey: 'forged', payload: {} },
            workflowsRead
          )
        ).status
      ).toBe(400)

      // Wildcard and master credentials retain the broad operator view. For
      // an unknown op id narrow keys fail closed at classification time,
      // while full-access credentials reach the ordinary 404 semantics.
      expect(
        (await call('GET', `${fixture.base}/ops/${wfEvent.body.data.opId}`, undefined, wildcard))
          .status
      ).toBe(200)
      expect((await call('GET', `${fixture.base}/ops/${wfEvent.body.data.opId}`)).status).toBe(200)
      const missing = '00000000-0000-4000-8000-000000000000'
      expect(
        (await call('GET', `${fixture.base}/ops/${missing}`, undefined, workflowsRead)).status
      ).toBe(403)
      expect(
        (await call('GET', `${fixture.base}/ops/${missing}`, undefined, wildcard)).status
      ).toBe(404)
      expect((await call('GET', `${fixture.base}/ops/${missing}`)).status).toBe(404)
    })
  })

  it('wildcard scope covers resources but never key management', async () => {
    const created = await call('POST', '/api/v1/api-keys', { label: 'ops', scopes: ['*'] })
    const auth = {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
    const backups = await call('GET', '/api/v1/backups', undefined, auth)
    expect([200, 404]).toContain(backups.status)
    expect((await call('GET', '/api/v1/api-keys', undefined, auth)).status).toBe(403)
  })

  it('revocation and expiry cut access immediately', async () => {
    const created = await call('POST', '/api/v1/api-keys', { label: 'temp', scopes: ['*'] })
    const id = created.body.data.key.id
    const auth = {
      authorization: `Bearer ${created.body.data.key.token}`,
      'content-type': 'application/json',
    }
    expect((await call('DELETE', `/api/v1/api-keys/${id}`)).status).toBe(200)
    expect((await call('GET', '/api/v1/backups', undefined, auth)).status).toBe(401)

    // A key cannot be created already expired; an existing key is expired
    // by moving its expiry into the past, after which it stops authenticating.
    const pastExpiry = new Date(Date.now() - 1000).toISOString()
    expect(
      (
        await call('POST', '/api/v1/api-keys', {
          label: 'expired',
          scopes: ['*'],
          expiresAt: pastExpiry,
        })
      ).status
    ).toBe(400)
    const expiring = await call('POST', '/api/v1/api-keys', {
      label: 'expired',
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    })
    expect(expiring.status).toBe(201)
    const expiringAuth = { authorization: `Bearer ${expiring.body.data.key.token}` }
    expect((await call('GET', '/api/v1/backups', undefined, expiringAuth)).status).toBe(200)
    expect(
      (
        await call('PATCH', `/api/v1/api-keys/${expiring.body.data.key.id}`, {
          expiresAt: pastExpiry,
        })
      ).status
    ).toBe(200)
    expect((await call('GET', '/api/v1/backups', undefined, expiringAuth)).status).toBe(401)
  })

  describe('identity introspection', () => {
    it('reports the master token and member credentials by their auth type', async () => {
      const master = await call('GET', '/api/v1/identity')
      expect(master.status).toBe(200)
      expect(master.body.data).toEqual({ login: 'admin', authType: 'master' })

      const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
      const team = `aki-${suffix}`
      const login = `intro${suffix.slice(-8)}`.replace(/[^a-z0-9]/g, 'x')
      await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'intro'])
      const member = await call('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
      expect(member.status).toBe(201)
      const memberIdentity = await call('GET', '/api/v1/identity', undefined, {
        authorization: `Bearer ${member.body.data.credential}`,
      })
      expect(memberIdentity.status).toBe(200)
      expect(memberIdentity.body.data).toEqual({ login, authType: 'member' })
    })

    it('introspects scoped keys without leaking secret material or other keys', async () => {
      const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
      const expiresAt = new Date(Date.now() + 86_400_000).toISOString()
      const created = await call('POST', '/api/v1/api-keys', {
        label: `ci key ${suffix}`,
        scopes: ['workers:write'],
        expiresAt,
      })
      expect(created.status).toBe(201)
      const token = created.body.data.key.token
      const other = await call('POST', '/api/v1/api-keys', {
        label: `other key ${suffix}`,
        scopes: ['*'],
      })
      expect(other.status).toBe(201)

      const identity = await call('GET', '/api/v1/identity', undefined, {
        authorization: `Bearer ${token}`,
      })
      expect(identity.status).toBe(200)
      const data = identity.body.data
      expect(data.authType).toBe('api-key')
      // The display identity is composite so it can never collide with
      // `admin` or a member login — even for a key whose label is `admin`.
      expect(data.login).toBe(`api-key:ci key ${suffix}`)
      // Introspection is self-knowledge: a `workers:write`-only key is
      // admitted although it cannot read a single resource listing.
      expect(data.key.id).toBe(created.body.data.key.id)
      expect(data.key.label).toBe(`ci key ${suffix}`)
      expect(data.key.scopes).toEqual(['workers:write'])
      expect(Date.parse(data.key.createdAt)).not.toBeNaN()
      expect(Date.parse(data.key.expiresAt)).toBe(Date.parse(expiresAt))
      // Never secret material, never the management shape's revokedAt, and
      // never another key's row — the response mentions exactly one key.
      const serialized = JSON.stringify(identity.body)
      const tokenHash = createHash('sha256').update(token).digest('hex')
      expect(serialized).not.toContain(token)
      expect(serialized).not.toContain(tokenHash)
      expect(serialized).not.toContain('tokenHash')
      expect(serialized).not.toContain('token_hash')
      expect(serialized).not.toContain('revokedAt')
      expect(serialized).not.toContain(other.body.data.key.id)
      expect(serialized).not.toContain(`other key ${suffix}`)
    })

    it('reports lastUsedAt honestly across uses and throttles repeated touches', async () => {
      const auth = await mintKey('last used probe', ['*'])
      // The very first introspection predates any completed use.
      const first = await call('GET', '/api/v1/identity', undefined, auth)
      expect(first.status).toBe(200)
      expect(first.body.data.key.lastUsedAt).toBeNull()
      const keyId = first.body.data.key.id
      // Bookkeeping is fire-and-forget; a later introspection reflects the
      // earlier requests once the write has landed.
      await expect
        .poll(
          async () =>
            (await call('GET', '/api/v1/identity', undefined, auth)).body.data.key.lastUsedAt,
          { interval: 50, timeout: 5000 }
        )
        .not.toBeNull()

      const read = async () =>
        (await pool.query('select last_used_at from plane_api_keys where id=$1', [keyId])).rows[0]
          ?.last_used_at as Date | null
      const firstUsed = await read()
      if (!firstUsed) throw new Error('first API key use did not land')
      await call('GET', '/api/v1/identity', undefined, auth)
      // The fire-and-forget write is normally fast. Give a regression enough
      // time to land, then prove a request inside the same minute did not
      // rewrite the hot row.
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect((await read())?.getTime()).toBe(firstUsed.getTime())

      await pool.query(
        `update plane_api_keys set last_used_at=now() - interval '2 minutes' where id=$1`,
        [keyId]
      )
      const stale = (await read())?.getTime()
      await call('GET', '/api/v1/identity', undefined, auth)
      await expect
        .poll(
          async () => {
            const current = await read()
            return current != null && current.getTime() !== stale
          },
          { interval: 25, timeout: 5000 }
        )
        .toBe(true)
    })

    it('keeps member surface and non-GET methods refused for keys', async () => {
      const auth = await mintKey('identity boundary', ['*'])
      // `/api/v1/identity/workers` classifies as `workers:read` surface by
      // path segment: broad keys are admitted but hold no team memberships,
      // so the response is honestly empty; keys without the scope stay out.
      const memberSurface = await call('GET', '/api/v1/identity/workers', undefined, auth)
      expect(memberSurface.status).toBe(200)
      expect(memberSurface.body.data).toEqual({ workers: [], teams: [] })
      const noWorkers = await mintKey('identity no workers', ['kv:read'])
      expect((await call('GET', '/api/v1/identity/workers', undefined, noWorkers)).status).toBe(403)
      expect((await call('POST', '/api/v1/identity', {}, auth)).status).toBe(403)
      // Garbage and revoked keys keep the exact pre-introspection 401.
      expect(
        (
          await call('GET', '/api/v1/identity', undefined, {
            authorization: 'Bearer ofk_' + '0'.repeat(48),
          })
        ).status
      ).toBe(401)
      const doomed = await call('POST', '/api/v1/api-keys', { label: 'doomed', scopes: ['*'] })
      const doomedAuth = {
        authorization: `Bearer ${doomed.body.data.key.token}`,
        'content-type': 'application/json',
      }
      expect((await call('GET', '/api/v1/identity', undefined, doomedAuth)).status).toBe(200)
      expect((await call('DELETE', `/api/v1/api-keys/${doomed.body.data.key.id}`)).status).toBe(200)
      expect((await call('GET', '/api/v1/identity', undefined, doomedAuth)).status).toBe(401)
      // Expiry enforcement matches what introspection reports: an expired
      // key is refused authentication entirely rather than introspected.
      const expired = await call('POST', '/api/v1/api-keys', {
        label: 'expired introspectee',
        scopes: ['*'],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      })
      expect(expired.status).toBe(201)
      expect(
        (
          await call('PATCH', `/api/v1/api-keys/${expired.body.data.key.id}`, {
            expiresAt: new Date(Date.now() - 1000).toISOString(),
          })
        ).status
      ).toBe(200)
      expect(
        (
          await call('GET', '/api/v1/identity', undefined, {
            authorization: `Bearer ${expired.body.data.key.token}`,
          })
        ).status
      ).toBe(401)
    })
  })

  describe('openapi document', () => {
    it('is readable by the master token, any API key and members, but not anonymously', async () => {
      const master = await app.request('/api/v1/openapi.json', {
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      expect(master.status).toBe(200)
      expect(master.headers.get('content-type')).toContain('application/json')
      const doc = (await master.json()) as any
      expect(doc.openapi).toBe('3.1.0')
      expect(doc.paths['/api/v1/teams'].post['x-openflare-scope']).toEqual(['teams:write'])

      // The narrowest possible key still reads the whole description.
      const narrow = await mintKey('openapi reader', ['kv:read'])
      expect((await call('GET', '/api/v1/openapi.json', undefined, narrow)).status).toBe(200)
      expect((await call('POST', '/api/v1/openapi.json', {}, narrow)).status).toBe(403)

      const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
      const team = `oas-${suffix}`
      const login = `oas${suffix.slice(-8)}`.replace(/[^a-z0-9]/g, 'x')
      await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [team, 'oas'])
      const member = await call('POST', '/api/v1/members', { login, teamId: team, role: 'viewer' })
      expect(member.status).toBe(201)
      const asMember = await call('GET', '/api/v1/openapi.json', undefined, {
        authorization: `Bearer ${member.body.data.credential}`,
      })
      expect(asMember.status).toBe(200)

      expect((await call('GET', '/api/v1/openapi.json', undefined, {})).status).toBe(401)
    })
  })
})
