/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'storage-purge-token-0123456789abcdef'
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key, sha256: sha256(body) }
  }
  async has(key: string) {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
  async get(key: string) {
    const body = this.objects.get(key.slice(key.lastIndexOf('/') + 1))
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
}

maybe('KV/R2 storage purge lifecycle', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let store: ReturnType<typeof createPlaneStore>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `sp-${suffix}`
  const team = `team-${suffix}`
  const worker = 'purge-worker'
  const base = `/api/v1/cells/${cell}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('storage-purge-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('storage-purge-secrets-key'),
      activationAckTimeoutMs: 0,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect(
      (await call('POST', '/api/v1/teams', { teamId: team, name: 'Storage purge' })).status
    ).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)
    await enablePurge()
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

  async function enablePurge() {
    await store.recordCellCapabilities(cell, {
      cron: true,
      assets: true,
      kv: true,
      r2: true,
      storagePurge: true,
    })
  }

  async function deploy(bindings: Record<string, unknown>[]) {
    return call('POST', `${base}/teams/${team}/workers/${worker}/deploy-source`, {
      modules: [{ name: 'index.js', text: 'export default { fetch: () => new Response("ok") }' }],
      bindings,
      publish: false,
      activate: false,
    })
  }

  async function ack(seq: number, result: Record<string, unknown>) {
    const res = await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [{ seq, status: 'DONE', result }],
    })
    expect(res.status).toBe(200)
    expect(res.body.data.acked).toBe(1)
  }

  async function pendingPurge(resourceKey: string) {
    const { rows: found } = await pool.query(
      `select id, seq, payload, not_before, team_id from plane_cell_ops
        where cell_id=$1 and kind='STORAGE_PURGE' and status='PENDING' and resource_key=$2
        order by seq`,
      [cell, resourceKey]
    )
    expect(found).toHaveLength(1)
    return found[0] as {
      id: string
      seq: string | number
      payload: Record<string, unknown>
      not_before: string
      team_id: string | null
    }
  }

  async function pullCellOps() {
    const res = await app.request(`/api/internal/clusters/${cell}/of/cell-ops`, { headers: auth })
    expect(res.status).toBe(200)
    return (
      (await res.json()) as { data: { ops: { id: string; payload?: Record<string, unknown> }[] } }
    ).data.ops
  }

  it('keeps a KV purge pending, blocks new uses, retries it, and retires the catalog row only on completion', async () => {
    const created = await call('POST', `${base}/kv/namespaces`, {
      teamId: team,
      title: `kv-${suffix}`.slice(0, 63),
    })
    expect(created.status).toBe(201)
    const namespace = created.body.data.namespace
    const namespaceId = namespace.namespaceId as string
    const physicalId = namespace.physicalId as string

    const inactive = await deploy([{ type: 'KV', name: 'CACHE', resourceId: namespaceId }])
    expect(inactive.status).toBe(201)
    const inactiveVersion = inactive.body.data.version.versionId as string
    const dataOp = await call('POST', `${base}/kv/namespaces/${namespaceId}/ops`, {
      kind: 'KV_PUT',
      payload: { key: 'before-delete', value: 'x' },
    })
    expect(dataOp.status).toBe(202)

    const started = await call('DELETE', `${base}/kv/namespaces/${namespaceId}`)
    expect(started.status).toBe(202)
    expect(started.body.data).toMatchObject({
      channel: 'cell',
      status: 'PURGE_PENDING',
      statusUrl: `/api/v1/cells/${cell}/ops/${started.body.data.opId}`,
    })
    expect(Number.isInteger(started.body.data.seq)).toBe(true)
    expect(
      (await pool.query('select 1 from plane_kv_namespaces where namespace_id=$1', [namespaceId]))
        .rowCount
    ).toBe(1)
    expect(
      (await pool.query('select 1 from plane_cell_ops where id=$1', [dataOp.body.data.opId]))
        .rowCount
    ).toBe(0)
    const repeated = await call('DELETE', `${base}/kv/namespaces/${namespaceId}`)
    expect(repeated.status).toBe(202)
    expect(repeated.body.data.opId).toBe(started.body.data.opId)
    expect(
      (
        await pool.query(
          `select count(*)::int as n from plane_cell_ops
            where cell_id=$1 and kind='STORAGE_PURGE' and status='PENDING' and resource_key=$2`,
          [cell, physicalId]
        )
      ).rows[0].n
    ).toBe(1)

    const writeWhilePending = await call('POST', `${base}/kv/namespaces/${namespaceId}/ops`, {
      kind: 'KV_PUT',
      payload: { key: 'too-late', value: 'x' },
    })
    expect(writeWhilePending.status).toBe(409)
    expect(JSON.stringify(writeWhilePending.body)).toContain('deletion is pending')
    expect((await deploy([{ type: 'KV', name: 'CACHE', resourceId: namespaceId }])).status).toBe(
      400
    )
    expect(
      (
        await call('POST', `${base}/kv/namespaces`, {
          teamId: team,
          title: `kv-${suffix}`.slice(0, 63),
        })
      ).status
    ).toBe(409)
    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/workers/${worker}/versions/${inactiveVersion}/activate`,
          {}
        )
      ).status
    ).toBe(409)

    await ack(Number(started.body.data.seq), { complete: false, deletedKeys: 3 })
    expect(
      (await pool.query('select 1 from plane_kv_namespaces where namespace_id=$1', [namespaceId]))
        .rowCount
    ).toBe(1)
    const retry = await pendingPurge(physicalId)
    expect(retry.id).not.toBe(started.body.data.opId)
    expect(retry.payload.purgeAttempt).toBe(1)
    // The retry continues the tenant's purge: it keeps the team attribution
    // the original op carried even though the requeue itself is system work.
    expect(retry.team_id).toBe(team)
    const repeatedRetry = await call('DELETE', `${base}/kv/namespaces/${namespaceId}`)
    expect(repeatedRetry.status).toBe(202)
    expect(repeatedRetry.body.data.opId).toBe(retry.id)

    await pool.query('update plane_cell_ops set not_before=now() where id=$1', [retry.id])
    const delivered = await pullCellOps()
    const retryDelivery = delivered.find((op) => op.id === retry.id)
    expect(retryDelivery).toBeTruthy()
    expect(retryDelivery!.payload).toEqual({
      storage: 'kv',
      storageId: physicalId,
      tenantId: team,
    })

    await ack(Number(retry.seq), { complete: true, deletedKeys: 3 })
    expect(
      (await pool.query('select 1 from plane_kv_namespaces where namespace_id=$1', [namespaceId]))
        .rowCount
    ).toBe(0)
    expect(
      (
        await pool.query('select 1 from plane_retired_kv_namespaces where namespace_id=$1', [
          namespaceId,
        ])
      ).rowCount
    ).toBe(1)
  })

  it('keeps an R2 purge pending, blocks new uses, retries it, and retires the catalog row only on completion', async () => {
    const bucketName = `purge-${suffix}`.slice(0, 63).toLowerCase()
    const created = await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName })
    expect(created.status).toBe(201)
    const bucketId = created.body.data.bucket.bucket_id as string

    const inactive = await deploy([{ type: 'R2', name: 'FILES', resourceId: bucketName }])
    expect(inactive.status).toBe(201)
    const inactiveVersion = inactive.body.data.version.versionId as string
    const dataOp = await call('POST', `${base}/r2/buckets/${bucketName}/ops`, {
      kind: 'R2_PUT',
      payload: { key: 'before-delete.txt', bodyBase64: Buffer.from('x').toString('base64') },
    })
    expect(dataOp.status).toBe(202)

    const started = await call('DELETE', `${base}/r2/buckets/${bucketName}`)
    expect(started.status).toBe(202)
    expect(started.body.data).toMatchObject({
      channel: 'cell',
      status: 'PURGE_PENDING',
      statusUrl: `/api/v1/cells/${cell}/ops/${started.body.data.opId}`,
    })
    expect(
      (await pool.query('select 1 from plane_r2_buckets where bucket_id=$1', [bucketId])).rowCount
    ).toBe(1)
    expect(
      (await pool.query('select 1 from plane_cell_ops where id=$1', [dataOp.body.data.opId]))
        .rowCount
    ).toBe(0)
    const repeated = await call('DELETE', `${base}/r2/buckets/${bucketName}`)
    expect(repeated.status).toBe(202)
    expect(repeated.body.data.opId).toBe(started.body.data.opId)

    const writeWhilePending = await call('POST', `${base}/r2/buckets/${bucketName}/ops`, {
      kind: 'R2_PUT',
      payload: { key: 'too-late.txt', bodyBase64: Buffer.from('x').toString('base64') },
    })
    expect(writeWhilePending.status).toBe(409)
    expect(JSON.stringify(writeWhilePending.body)).toContain('deletion is pending')
    expect((await deploy([{ type: 'R2', name: 'FILES', resourceId: bucketName }])).status).toBe(400)
    expect((await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName })).status).toBe(
      409
    )
    expect(
      (await call('PUT', `${base}/r2/buckets/${bucketName}/public-access`, { enabled: true }))
        .status
    ).toBe(409)
    expect(
      (
        await call(
          'POST',
          `${base}/teams/${team}/workers/${worker}/versions/${inactiveVersion}/activate`,
          {}
        )
      ).status
    ).toBe(409)

    await ack(Number(started.body.data.seq), { complete: false, deletedKeys: 2 })
    const retry = await pendingPurge(bucketId)
    expect(retry.id).not.toBe(started.body.data.opId)
    expect(retry.payload.purgeAttempt).toBe(1)
    await pool.query('update plane_cell_ops set not_before=now() where id=$1', [retry.id])
    const delivered = await pullCellOps()
    const retryDelivery = delivered.find((op) => op.id === retry.id)
    expect(retryDelivery).toBeTruthy()
    expect(retryDelivery!.payload).toEqual({
      storage: 'r2',
      storageId: bucketId,
      tenantId: team,
    })

    await ack(Number(retry.seq), { complete: true, deletedKeys: 2 })
    expect(
      (await pool.query('select 1 from plane_r2_buckets where bucket_id=$1', [bucketId])).rowCount
    ).toBe(0)
    expect(
      (await pool.query('select 1 from plane_retired_r2_buckets where bucket_id=$1', [bucketId]))
        .rowCount
    ).toBe(1)
  })

  it('submits a fresh purge when the pending op expired undelivered', async () => {
    const created = await call('POST', `${base}/kv/namespaces`, {
      teamId: team,
      title: `zombie-${suffix}`.slice(0, 63),
    })
    expect(created.status).toBe(201)
    const namespaceId = created.body.data.namespace.namespaceId as string

    const started = await call('DELETE', `${base}/kv/namespaces/${namespaceId}`)
    expect(started.status).toBe(202)

    // The cell never pulled the op before its TTL passed. The pull scan never
    // offers an expired op again, so reusing its id here would wedge the
    // deletion behind a zombie until ops retention reclaims the row: the
    // repeated delete must submit a fresh, deliverable pass instead.
    await pool.query(
      "update plane_cell_ops set expires_at=now() - interval '1 second' where id=$1",
      [started.body.data.opId]
    )
    const repeated = await call('DELETE', `${base}/kv/namespaces/${namespaceId}`)
    expect(repeated.status).toBe(202)
    expect(repeated.body.data.opId).not.toBe(started.body.data.opId)

    const offered = await pullCellOps()
    expect(offered.some((op) => op.id === started.body.data.opId)).toBe(false)
    expect(offered.some((op) => op.id === repeated.body.data.opId)).toBe(true)

    await ack(Number(repeated.body.data.seq), { complete: true, deletedKeys: 0 })
    expect(
      (await pool.query('select 1 from plane_kv_namespaces where namespace_id=$1', [namespaceId]))
        .rowCount
    ).toBe(0)
  })

  it('refuses deletion without the backend purge capability and leaves the resource intact', async () => {
    await store.recordCellCapabilities(cell, { cron: true, assets: true, kv: true, r2: true })
    const kv = await call('POST', `${base}/kv/namespaces`, {
      teamId: team,
      title: `nocap-${suffix}`.slice(0, 63),
    })
    expect(kv.status).toBe(201)
    const namespaceId = kv.body.data.namespace.namespaceId as string
    const bucketName = `nocap-${suffix}`.slice(0, 63).toLowerCase()
    const r2 = await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName })
    expect(r2.status).toBe(201)
    const bucketId = r2.body.data.bucket.bucket_id as string

    expect((await call('DELETE', `${base}/kv/namespaces/${namespaceId}`)).status).toBe(409)
    expect((await call('DELETE', `${base}/r2/buckets/${bucketName}`)).status).toBe(409)
    expect(
      (await pool.query('select 1 from plane_kv_namespaces where namespace_id=$1', [namespaceId]))
        .rowCount
    ).toBe(1)
    expect(
      (await pool.query('select 1 from plane_r2_buckets where bucket_id=$1', [bucketId])).rowCount
    ).toBe(1)
    expect(
      (
        await pool.query(
          `select count(*)::int as n from plane_cell_ops
            where cell_id=$1 and kind='STORAGE_PURGE' and resource_key=any($2::text[])`,
          [cell, [kv.body.data.namespace.physicalId, bucketId]]
        )
      ).rows[0].n
    ).toBe(0)
    await enablePurge()
  })
})
