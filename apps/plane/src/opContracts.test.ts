/**
 * The cell's op executors deserialize payloads with `deny_unknown_fields`
 * and expect base64-encoded values over the JSON channel. The plane owns
 * the translation at the API boundary — a payload forwarded verbatim with
 * a stray key or a plain-text value fails on the cell as "malformed
 * payload", which is exactly what happened to every browser-driven KV/R2
 * operation before this translation existed.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'e2e-admin-token'

maybe('kv/r2 op payload translation', () => {
  const suffix = Math.random().toString(16).slice(2, 10)
  const cell = `opc-cell-${suffix}`
  const team = `opc-team-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let pool: Pool
  let app: ReturnType<typeof createApp>

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: { put: async () => ({ key: 'x', sha256: 'x' }), get: async () => null } as never,
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('e2e-signing-secret-0123456789abcdef'),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1, 'x') on conflict do nothing`,
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'OPC' })).status).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function lastPayload(kind: string): Promise<Record<string, unknown>> {
    const r = await pool.query(
      'select payload from plane_cell_ops where kind=$1 order by seq desc limit 1',
      [kind]
    )
    return r.rows[0].payload as Record<string, unknown>
  }

  it('KV_PUT translates text value to valueBase64', async () => {
    const ns = await call('POST', `${base}/kv/namespaces`, { teamId: team, title: `kv-${suffix}` })
    expect(ns.status).toBe(201)
    const nsId = ns.body.data.namespace.namespaceId
    const res = await call('POST', `${base}/kv/namespaces/${nsId}/ops`, {
      kind: 'KV_PUT',
      payload: { key: 'k', value: 'hello' },
    })
    expect(res.status).toBe(202)
    const payload = await lastPayload('KV_PUT')
    expect(payload.key).toBe('k')
    expect(payload.valueBase64).toBe(Buffer.from('hello', 'utf8').toString('base64'))
    expect(payload.value).toBeUndefined()
    expect(payload.tenantId).toBe(team)
    // No client expiry: the op must still carry a bounded default, or a
    // PENDING row for an offline cell can never be reaped.
    const { rows: expiryRows } = await pool.query(
      "select expires_at from plane_cell_ops where kind='KV_PUT' order by seq desc limit 1"
    )
    expect(expiryRows[0].expires_at).not.toBeNull()
    const ttlMs = new Date(expiryRows[0].expires_at).getTime() - Date.now()
    expect(ttlMs).toBeGreaterThan(50 * 60_000)
    expect(ttlMs).toBeLessThanOrEqual(61 * 60_000)
  })

  it('KV_PUT rejects unknown options and base64 encoding before enqueueing', async () => {
    const ns = await call('POST', `${base}/kv/namespaces`, { teamId: team, title: `kv3-${suffix}` })
    expect(ns.status).toBe(201)
    const nsId = ns.body.data.namespace.namespaceId
    const path = `${base}/kv/namespaces/${nsId}/ops`
    for (const payload of [
      { key: 'rejected', value: 'hello', strayField: 'must-not-cross-the-wire' },
      { key: 'rejected', value: 'aGVsbG8=', base64: true },
    ]) {
      const res = await call('POST', path, { kind: 'KV_PUT', payload })
      expect(res.status).toBe(400)
    }
    const { rows } = await pool.query(
      "select id from plane_cell_ops where kind='KV_PUT' and payload->>'key'='rejected'"
    )
    expect(rows).toHaveLength(0)
  })

  it('KV_PUT rejects a missing value', async () => {
    const ns = await call('POST', `${base}/kv/namespaces`, { teamId: team, title: `kv2-${suffix}` })
    const nsId = ns.body.data.namespace.namespaceId
    const res = await call('POST', `${base}/kv/namespaces/${nsId}/ops`, {
      kind: 'KV_PUT',
      payload: { key: 'k' },
    })
    expect(res.status).toBe(400)
  })

  it('applies Workers KV key rules to individual and bulk ops before enqueueing', async () => {
    const ns = await call('POST', `${base}/kv/namespaces`, {
      teamId: team,
      title: `keys-${suffix}`,
    })
    const { namespaceId: id, physicalId: resource } = ns.body.data.namespace
    const path = `${base}/kv/namespaces/${id}/ops`
    const boundary = 'é'.repeat(256)
    const tooLong = boundary + 'x'
    for (const request of [
      { kind: 'KV_GET', payload: { key: '.' } },
      { kind: 'KV_DELETE', payload: { key: '..' } },
      { kind: 'KV_PUT', payload: { key: tooLong, value: '' } },
      { kind: 'KV_BULK_DELETE', payload: { keys: ['valid', ''] } },
      {
        kind: 'KV_BULK_PUT',
        payload: {
          entries: [
            { key: 'valid', value: '' },
            { key: '.', value: '' },
          ],
        },
      },
    ]) {
      expect((await call('POST', path, request)).status).toBe(400)
    }
    expect(
      (await pool.query('select id from plane_cell_ops where resource_key=$1', [resource])).rowCount
    ).toBe(0)
    const keys = [boundary, '   ', '.well-known/key']
    expect((await call('POST', path, { kind: 'KV_BULK_DELETE', payload: { keys } })).status).toBe(
      202
    )
    const queued = await pool.query('select payload from plane_cell_ops where resource_key=$1', [
      resource,
    ])
    expect(queued.rows[0].payload.keys).toEqual(keys)
  })

  it('gates HTTP pull, validates options and injects queue scope', async () => {
    const created = await call('POST', `${base}/queues`, { teamId: team, name: `pull-${suffix}` })
    const id = created.body.data.queue.queue_id
    const path = `${base}/queues/${id}`
    expect((await call('POST', `${path}/consumer/http`, { enabled: true })).status).toBe(409)
    await createPlaneStore(pool).recordCellCapabilities(cell, {
      cron: true,
      assets: true,
      queueHttpPull: true,
    })
    expect((await call('POST', `${path}/messages/pull`, {})).status).toBe(409)
    expect(
      (await call('POST', `${path}/consumer/http`, { enabled: true, dead_letter_queue: 'dlq' }))
        .status
    ).toBe(409)
    await createPlaneStore(pool).recordCellCapabilities(cell, {
      cron: true,
      assets: true,
      queueHttpPull: true,
      queueHttpDlq: true,
    })
    expect(
      (
        await call('POST', `${path}/consumer/http`, {
          enabled: true,
          dead_letter_queue: `pull-${suffix}`,
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call('POST', `${path}/consumer/http`, {
          enabled: true,
          dead_letter_queue: 'failed-jobs',
        })
      ).status
    ).toBe(202)
    const {
      rows: [target],
    } = await pool.query(
      "select * from plane_queues where team_id=$1 and cluster_id=$2 and name='failed-jobs'",
      [team, cell]
    )
    expect(target).toBeDefined()
    expect(await lastPayload('QUEUE_HTTP_CONFIG')).toMatchObject({
      deadLetterQueueId: target.queue_id,
    })
    expect((await call('DELETE', `${base}/queues/${target.queue_id}`)).status).toBe(409)
    expect((await call('POST', `${path}/consumer/http`, { enabled: true })).status).toBe(202)
    expect((await call('POST', `${path}/messages/pull`, { batch_size: 101 })).status).toBe(400)
    expect((await call('POST', `${path}/messages/pull`, { tenantId: 'other' })).status).toBe(400)
    expect((await call('POST', `${path}/messages/pull`, {})).status).toBe(202)
    expect(await lastPayload('QUEUE_PULL')).toMatchObject({
      tenantId: team,
      queueId: id,
      batch_size: 5,
      visibility_timeout_ms: 30000,
    })
    expect(
      (
        await call('POST', `${path}/messages/ack`, {
          retries: [{ lease_id: 'a', delay_seconds: -1 }],
        })
      ).status
    ).toBe(400)
    // Disabling keeps the DLQ name and retries as stored settings (the id is
    // cleared while nothing routes there); an explicit null clears the name.
    expect(
      (
        await call('POST', `${path}/consumer/http`, {
          enabled: true,
          max_retries: 7,
          dead_letter_queue: 'failed-jobs',
        })
      ).status
    ).toBe(202)
    expect((await call('POST', `${path}/consumer/http`, { enabled: false })).status).toBe(202)
    expect(await lastPayload('QUEUE_HTTP_CONFIG')).toMatchObject({
      enabled: false,
      max_retries: 7,
      deadLetterQueueId: null,
      previousDeadLetterQueueId: target.queue_id,
    })
    const stored = async () =>
      (
        await pool.query(
          'select http_pull, http_max_retries, http_dead_letter_queue, http_dead_letter_queue_id from plane_queues where queue_id=$1',
          [id]
        )
      ).rows[0]
    expect(await stored()).toEqual({
      http_pull: false,
      http_max_retries: 7,
      http_dead_letter_queue: 'failed-jobs',
      http_dead_letter_queue_id: null,
    })
    expect((await call('POST', `${path}/messages/pull`, {})).status).toBe(409)
    // Re-enabling without naming a DLQ restores the stored one (and retries).
    expect((await call('POST', `${path}/consumer/http`, { enabled: true })).status).toBe(202)
    expect(await lastPayload('QUEUE_HTTP_CONFIG')).toMatchObject({
      enabled: true,
      max_retries: 7,
      dead_letter_queue: 'failed-jobs',
      deadLetterQueueId: target.queue_id,
    })
    expect(await stored()).toEqual({
      http_pull: true,
      http_max_retries: 7,
      http_dead_letter_queue: 'failed-jobs',
      http_dead_letter_queue_id: target.queue_id,
    })
    expect((await call('POST', `${path}/consumer/http`, { enabled: false })).status).toBe(202)
    // The self-reference check applies while disabled too.
    expect(
      (
        await call('POST', `${path}/consumer/http`, {
          enabled: false,
          dead_letter_queue: `pull-${suffix}`,
        })
      ).status
    ).toBe(400)
    expect((await stored()).http_dead_letter_queue).toBe('failed-jobs')
    expect(
      (await call('POST', `${path}/consumer/http`, { enabled: false, dead_letter_queue: null }))
        .status
    ).toBe(202)
    expect((await stored()).http_dead_letter_queue).toBeNull()
    const worker = `push-${suffix}`
    const version = `push-v-${suffix}`
    await pool.query(
      'insert into plane_workers(id,team_id,cluster_id,name,active_version_id) values($1,$2,$3,$1,$4)',
      [worker, team, cell, version]
    )
    await pool.query(
      "insert into plane_versions(version_id,worker_id,bundle_sha256,bindings_fingerprint,row) values($1,$2,'test','test',$3)",
      [version, worker, { queueConsumers: [{ queueId: id }] }]
    )
    expect((await call('POST', `${path}/consumer/http`, { enabled: true })).status).toBe(409)
    expect(
      (await pool.query('select http_pull from plane_queues where queue_id=$1', [id])).rows[0]
        .http_pull
    ).toBe(false)

    // Stats list the Workers on the active version: consumers with their
    // settings, producers by their 'QUEUE' bindings (not the lowercase type).
    const producer = `prod-${suffix}`
    const producerVersion = `prod-v-${suffix}`
    await pool.query(
      'insert into plane_workers(id,team_id,cluster_id,name,active_version_id) values($1,$2,$3,$1,$4)',
      [producer, team, cell, producerVersion]
    )
    await pool.query(
      "insert into plane_versions(version_id,worker_id,bundle_sha256,bindings_fingerprint,row) values($1,$2,'test','test',$3)",
      [
        producerVersion,
        producer,
        {
          bindings: [
            { name: 'JOBS', type: 'QUEUE', resourceId: id },
            { name: 'OTHER', type: 'queue', resourceId: id },
          ],
        },
      ]
    )
    await pool.query('update plane_versions set row=$2 where version_id=$1', [
      version,
      { queueConsumers: [{ queueId: id, maxBatchSize: 25, maxRetries: 2 }] },
    ])
    const stats = await call('GET', `${path}/stats`)
    expect(stats.status).toBe(200)
    expect(stats.body.data).toMatchObject({
      producers: 1,
      consumers: 1,
      producerWorkers: [{ workerId: producer, teamId: team, name: producer, bindings: ['JOBS'] }],
      consumerWorkers: [
        {
          workerId: worker,
          teamId: team,
          name: worker,
          maxBatchSize: 25,
          maxRetries: 2,
          maxConcurrency: null,
          deadLetterQueueId: null,
        },
      ],
    })
  })

  it('pull/ack do not take the exclusive cell lock; the consumer toggle does', async () => {
    await createPlaneStore(pool).recordCellCapabilities(cell, {
      cron: true,
      assets: true,
      queueHttpPull: true,
    })
    const created = await call('POST', `${base}/queues`, {
      teamId: team,
      name: `lock-${suffix}`,
    })
    const id = created.body.data.queue.queue_id as string
    const path = `${base}/queues/${id}`
    expect((await call('POST', `${path}/consumer/http`, { enabled: true })).status).toBe(202)

    // Hold the deployment (cell row) lock the way a publish would.
    const holder = await pool.connect()
    const raced = <T>(promise: Promise<T>, ms: number) =>
      Promise.race([
        promise.then((value) => ({ done: true as const, value })),
        new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), ms)),
      ])
    try {
      await holder.query('begin')
      await holder.query('select 1 from plane_cells where cluster_id=$1 for update', [cell])

      // Pull and ack complete behind the held cell lock — they only need
      // the queue row lock.
      const pull = await raced(call('POST', `${path}/messages/pull`, {}), 4_000)
      expect(pull.done).toBe(true)
      if (pull.done) expect(pull.value.status).toBe(202)
      const ack = await raced(
        call('POST', `${path}/messages/ack`, { acks: [{ lease_id: 'l1' }] }),
        4_000
      )
      expect(ack.done).toBe(true)
      if (ack.done) expect(ack.value.status).toBe(202)

      // The consumer toggle still serializes on the cell lock: it must
      // not complete while the holder keeps it.
      const toggle = call('POST', `${path}/consumer/http`, { enabled: false })
      const blocked = await raced(toggle, 800)
      expect(blocked.done).toBe(false)
      await holder.query('rollback')
      expect((await toggle).status).toBe(202)
    } finally {
      await holder.query('rollback').catch(() => undefined)
      holder.release()
    }
  })

  it('R2_PUT translates text body and camelCases contentType', async () => {
    const bucket = await call('POST', `${base}/r2/buckets`, {
      teamId: team,
      bucketName: `bkt-${suffix}`,
    })
    expect(bucket.status).toBe(201)
    const res = await call('POST', `${base}/r2/buckets/bkt-${suffix}/ops`, {
      kind: 'R2_PUT',
      payload: { key: 'a/b.txt', body: 'object-text', contentType: 'text/plain', junk: 1 },
    })
    expect(res.status).toBe(202)
    const payload = await lastPayload('R2_PUT')
    expect(payload.bodyBase64).toBe(Buffer.from('object-text', 'utf8').toString('base64'))
    expect(payload.contentType).toBe('text/plain')
    expect(payload.body).toBeUndefined()
    expect(payload.junk).toBeUndefined()
    expect(payload.bucketId).toEqual(expect.any(String))
    const { rows: expiryRows } = await pool.query(
      "select expires_at from plane_cell_ops where kind='R2_PUT' order by seq desc limit 1"
    )
    expect(expiryRows[0].expires_at).not.toBeNull()
  })

  it('R2_DELETE accepts a singular key and emits the keys array the cell expects', async () => {
    const res = await call('POST', `${base}/r2/buckets/bkt-${suffix}/ops`, {
      kind: 'R2_DELETE',
      payload: { key: 'a/b.txt' },
    })
    expect(res.status).toBe(202)
    const payload = await lastPayload('R2_DELETE')
    expect(payload.keys).toEqual(['a/b.txt'])
    expect(payload.key).toBeUndefined()
  })
})
