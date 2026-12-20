/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Service resource API e2e: D1, R2, KV, queues and workflows are managed over
 * HTTP and their data operations ride the generic cell-op channel.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { collectRenderInputs } from './renderInputs.js'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'services-e2e-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0001')
const hyperdriveDnsLookup = async () => [{ address: '93.184.215.14', family: 4 }]

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('service resource API e2e', () => {
  let pool: Pool
  let store: ReturnType<typeof createPlaneStore>
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `svc-${suffix}`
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
  const worker = 'w'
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
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: TEST_SECRETS_CIPHER,
      hyperdriveDnsLookup,
      signing: resolvePlaneSigningKey('services-signing-secret-0123456789abcdef'),
      activationAckTimeoutMs: 0,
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

  it('locates selected and saved references across cells within the owning team', async () => {
    const owner = 'ref-owner-' + suffix,
      outsider = 'ref-other-' + suffix
    const entry = 'pair',
      remote = 'ref-b-' + suffix,
      local = 'ref-a-' + suffix
    await pool.query(
      'insert into plane_secrets_store (team_id,store_id,secret_name,value) values ($1,$2,$3,$4)',
      [
        owner,
        'default',
        entry,
        TEST_SECRETS_CIPHER.encrypt(
          'fixture',
          secretContexts.secretsStoreValue(owner, 'default', entry)
        ),
      ]
    )
    for (const [id, tenant, cluster, selected] of [
      ['one', owner, local, true],
      ['two', owner, remote, false],
      ['other', outsider, local, true],
    ] as const) {
      const wid = tenant + ':' + id,
        vid = 'ref-version-' + wid
      await pool.query(
        'insert into plane_workers (id,team_id,cluster_id,name,active_version_id) values ($1,$2,$3,$4,$5)',
        [wid, tenant, cluster, id, selected ? vid : null]
      )
      await pool.query(
        'insert into plane_versions (version_id,worker_id,bundle_sha256,bindings_fingerprint,row) values ($1,$2,$3,$4,$5)',
        [
          vid,
          wid,
          '0'.repeat(64),
          '1'.repeat(64),
          {
            bindings: [
              { type: 'SECRETS_STORE', name: 'FIRST', secretName: entry, storeId: 'default' },
              { type: 'SECRETS_STORE', name: 'ALIAS', secretName: entry, storeId: 'default' },
            ],
          },
        ]
      )
    }
    const refPath = (tenant: string) =>
      `/api/v1/cells/${local}/teams/${tenant}/secrets-store/default/${entry}/references`
    const response = await call('GET', refPath(owner))
    expect(response.status).toBe(200)
    expect(response.body.data.workers).toEqual([
      expect.objectContaining({ name: 'one', cellId: local, selected: true, versionCount: 1 }),
      expect.objectContaining({ name: 'two', cellId: remote, selected: false, versionCount: 1 }),
    ])
    const key = 'secrets-store:default:pair'
    await pool.query(
      "insert into plane_secrets_store (team_id,store_id,secret_name,value) values ($1,'unused','bad','enc:v1:invalid')",
      [owner]
    )
    const inputs = (cellId: string) => collectRenderInputs(pool, cellId, TEST_SECRETS_CIPHER)
    expect((await inputs(local)).tenants[owner]?.secrets[key]).toBe('fixture')
    expect((await inputs(remote)).tenants[owner]?.secrets[key]).toBeUndefined()
    expect((await inputs(local)).tenants[outsider]?.secrets[key]).toBeUndefined()
    await pool.query("update plane_workers set status='SUSPENDED' where id=$1", [owner + ':one'])
    expect((await inputs(local)).tenants[owner]?.secrets[key]).toBeUndefined()
    expect((await call('GET', refPath(outsider))).status).toBe(404)
  })

  async function ackCellOp(
    opId: string,
    result: Record<string, unknown> = { ok: true },
    cellId = cell
  ): Promise<any> {
    const listed = await call('GET', `/api/v1/cells/${cellId}/cell-ops`)
    const op = (listed.body.data.ops as { id: string; seq: number }[]).find((o) => o.id === opId)
    expect(op).toBeTruthy()
    const ack = await call('POST', `/api/internal/clusters/${cellId}/of/cell-ops/ack`, {
      acks: [{ seq: op!.seq, status: 'DONE', result }],
    })
    expect(ack.body.data.acked).toBe(1)
    return op
  }

  const enableOfSqlDrop = async (cellId = cell) => {
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cellId,
      JSON.stringify({ d1: true, d1CellOps: true, queue: true, secretsStore: true }),
    ])
  }

  it('manages D1, R2, KV, queues and workflows', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    // Versions below carry queue consumers, bindings and workflow shapes;
    // since null capabilities fail closed (#911) the cell records the
    // inventory this resource sweep exercises.
    await store.recordCellCapabilities(cell, {
      cron: true,
      assets: true,
      d1: true,
      queue: true,
      workflows: true,
      kv: true,
      r2: true,
    })
    const base = `/api/v1/cells/${cell}`
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)
    const workerId = `${team}:${worker}`

    // D1 database + query op
    const d1 = await call('POST', `/api/v1/cells/${cell}/d1/databases`, {
      teamId: team,
      name: 'main',
    })
    expect(d1.status).toBe(201)
    const databaseId = d1.body.data.database.database_id as string
    const query = await call('POST', `/api/v1/cells/${cell}/d1/databases/${databaseId}/query`, {
      sql: 'select 1 as n',
    })
    expect(query.status).toBe(202)
    const d1Op = (await call('GET', `/api/v1/cells/${cell}/d1-ops`)).body.data.ops[0]
    expect(d1Op.kind).toBe('EXECUTE')
    expect(
      (
        await call('POST', `/api/internal/clusters/${cell}/of/d1-ops/ack`, {
          acks: [{ seq: d1Op.seq, status: 'DONE', result: { results: [{ n: 1 }] } }],
        })
      ).body.data.acked
    ).toBe(1)
    const waited = await call(
      'GET',
      `/api/v1/cells/${cell}/ops/${query.body.data.opId}?waitMs=1000`
    )
    expect(waited.body.data.op.status).toBe('DONE')

    // Long-poll: a client disconnect must stop the wait promptly instead
    // of polling the database until the 30s deadline.
    const pendingQuery = await call(
      'POST',
      `/api/v1/cells/${cell}/d1/databases/${databaseId}/query`,
      {
        sql: 'select 2 as n',
      }
    )
    expect(pendingQuery.status).toBe(202)
    const controller = new AbortController()
    const startedAt = Date.now()
    const abortTimer = setTimeout(() => controller.abort(), 300)
    const abortedRes = await app.request(
      `/api/v1/cells/${cell}/ops/${pendingQuery.body.data.opId}?waitMs=8000`,
      { method: 'GET', headers: json, signal: controller.signal }
    )
    clearTimeout(abortTimer)
    expect(Date.now() - startedAt).toBeLessThan(4_000)
    expect(abortedRes.status).toBe(200)
    const abortedBody = await abortedRes.json()
    expect(abortedBody.data.op.status).toBe('PENDING')
    expect(
      (await call('GET', `/api/v1/cells/${cell}/d1/databases`)).body.data.databases
    ).toHaveLength(1)

    // R2 bucket + data op
    const r2 = await call('POST', `/api/v1/cells/${cell}/r2/buckets`, {
      teamId: team,
      bucketName: `b-${suffix}`,
    })
    expect(r2.status).toBe(201)
    const bucket = r2.body.data.bucket.bucket_name as string
    const r2Op = await call('POST', `/api/v1/cells/${cell}/r2/buckets/${bucket}/ops`, {
      kind: 'R2_PUT',
      payload: {
        key: 'hello.txt',
        bodyBase64: Buffer.from('hello').toString('base64'),
        contentType: 'text/plain',
      },
    })
    expect(r2Op.status).toBe(202)
    await ackCellOp(r2Op.body.data.opId)

    // Both HTTP boundaries must fit the pinned cell's 4 MiB inline object.
    const binary = Buffer.alloc(4 * 1024 * 1024, 0xff).toString('base64')
    const path = `/api/v1/cells/${cell}/r2/buckets/${bucket}/ops`
    const put = await call('POST', path, {
      kind: 'R2_PUT',
      payload: { key: 'raw.bin', bodyBase64: binary },
    })
    expect(put.status).toBe(202)
    const storedObject = await pool.query('select payload from plane_cell_ops where id=$1', [
      put.body.data.opId,
    ])
    expect(storedObject.rows[0].payload.bodyBase64 === binary).toBe(true)
    const get = await call('POST', path, { kind: 'R2_GET', payload: { key: 'raw.bin' } })
    await ackCellOp(get.body.data.opId, { found: true, bodyBase64: binary })
    const fetched = await call('GET', `/api/v1/cells/${cell}/ops/${get.body.data.opId}`)
    expect(fetched.body.data.op.result.bodyBase64 === binary).toBe(true)
    // The string a GET returns must PUT back unchanged (round-trip).
    const roundTrip = await call('POST', path, {
      kind: 'R2_PUT',
      payload: { key: 'raw.bin', bodyBase64: fetched.body.data.op.result.bodyBase64 },
    })
    expect(roundTrip.status).toBe(202)
    // Unpadded base64url input is normalized to the canonical padded form
    // before the op reaches the cell.
    const variantBytes = Buffer.from([0xfb, 0xff, 0xfe, 0x00])
    const variant = await call('POST', path, {
      kind: 'R2_PUT',
      payload: { key: 'variant.bin', bodyBase64: variantBytes.toString('base64url') },
    })
    expect(variant.status).toBe(202)
    const storedVariant = await pool.query('select payload from plane_cell_ops where id=$1', [
      variant.body.data.opId,
    ])
    expect(storedVariant.rows[0].payload.bodyBase64).toBe(variantBytes.toString('base64'))
    const bad = await call('POST', path, {
      kind: 'R2_PUT',
      payload: { key: 'bad', bodyBase64: '???' },
    })
    expect(bad.status).toBe(400)
    expect(bad.body.error.message).toMatch(/expected standard padded base64/)

    // KV namespace + data op
    const kv = await call('POST', `/api/v1/cells/${cell}/kv/namespaces`, {
      teamId: team,
      title: `cache-${suffix}`,
    })
    expect(kv.status).toBe(201)
    // KV namespace responses use the management API's camelCase convention.
    expect(Object.keys(kv.body.data.namespace).sort()).toEqual([
      'clusterId',
      'createdAt',
      'namespaceId',
      'physicalId',
      'sharedStorage',
      'teamId',
      'title',
    ])
    expect(kv.body.data.namespace).toMatchObject({
      teamId: team,
      clusterId: cell,
      title: `cache-${suffix}`,
      sharedStorage: true,
    })
    const namespaceId = kv.body.data.namespace.namespaceId as string
    const kvList = await call('GET', `/api/v1/cells/${cell}/kv/namespaces`)
    expect(kvList.status).toBe(200)
    expect(kvList.body.data.namespaces).toContainEqual(
      expect.objectContaining({ namespaceId, physicalId: `ofkv_${namespaceId}` })
    )
    expect(kvList.body.data.namespaces[0]).not.toHaveProperty('namespace_id')
    const kvOp = await call('POST', `/api/v1/cells/${cell}/kv/namespaces/${namespaceId}/ops`, {
      kind: 'KV_GET',
      payload: { key: 'hello' },
    })
    expect(kvOp.status).toBe(202)
    await ackCellOp(kvOp.body.data.opId)

    // Queue metadata + delay update
    const queue = await call('POST', `/api/v1/cells/${cell}/queues`, {
      teamId: team,
      name: 'jobs',
      deliveryDelaySeconds: 5,
    })
    expect(queue.status).toBe(201)
    const queueId = queue.body.data.queue.queue_id as string
    const patched = await call('PATCH', `/api/v1/cells/${cell}/queues/${queueId}`, {
      deliveryDelaySeconds: 10,
    })
    expect(patched.body.data.queue.delivery_delay_seconds).toBe(10)

    // Queue consumer + DO classes travel with the version. The bundle must
    // be uploaded first (content-addressed).
    const bundle = new TextEncoder().encode(`export default { fetch: () => new Response('svc') }`)
    const digest = createHash('sha256').update(bundle).digest('hex')
    expect(
      (
        await app.request(`/api/v1/cells/${cell}/bundles/${digest}`, {
          method: 'PUT',
          headers: auth,
          body: bundle,
        })
      ).status
    ).toBe(201)
    const version = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`,
      {
        versionId: `svc-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        vars: {},
        queueConsumers: [{ queueId, queueName: 'jobs', maxBatchSize: 10 }],
        exportedClassNames: ['MyDO'],
      }
    )
    expect(version.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions/svc-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    const doClass = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`,
      { className: 'MyDO' }
    )
    expect(doClass.status).toBe(201)
    const dos = await call(
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-objects`
    )
    expect(dos.body.data.classes).toEqual([
      expect.objectContaining({
        className: 'MyDO',
        uniqueKey: expect.stringMatching(/^[0-9a-f]{64}$/),
        enableSql: true,
      }),
    ])

    const doVersion = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`,
      {
        versionId: `do-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        queueConsumers: [{ queueId, queueName: 'jobs', maxBatchSize: 10 }],
        bindings: [
          {
            name: 'MY_DO',
            type: 'DO',
            resourceId: `${workerId}:MyDO`,
            permissionRead: true,
            permissionWrite: false,
          },
        ],
      }
    )
    expect(doVersion.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions/do-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`, {
          versionId: `bad-do-${suffix}`,
          bundleSha256: digest,
          bundleBytes: bundle.byteLength,
          bindings: [
            {
              name: 'BAD_DO',
              type: 'DO',
              resourceId: `${workerId}:MissingDO`,
              permissionRead: true,
              permissionWrite: false,
            },
          ],
        })
      ).status
    ).toBe(400)
    expect((await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'DO' })).status).toBe(201)
    const doDesired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    const doEnvelope = (await doDesired.json()) as any
    const doServed = doEnvelope.payload.tenants
      .flatMap((tenant: any) => tenant.workers)
      .find((candidate: any) => candidate.workerId === workerId)
    expect(doServed.durableObjectClasses).toEqual([
      expect.objectContaining({ className: 'MyDO', enableSql: true }),
    ])
    expect(doServed.bindings).toContainEqual(
      expect.objectContaining({ type: 'durableObject', name: 'MY_DO', className: 'MyDO' })
    )
    // Additive deploy declarations create missing classes at the version
    // write boundary, preserve server-minted keys on repeat, and refuse to
    // mutate an existing class storage mode.
    const additiveVersion = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`,
      {
        versionId: `additive-do-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        durableObjectClasses: [
          { className: 'KvDeclaredDO', enableSql: false },
          { className: 'SqlDeclaredDO', enableSql: true },
        ],
        bindings: [
          {
            name: 'SQL_DECLARED_DO',
            type: 'DO',
            resourceId: `${workerId}:SqlDeclaredDO`,
            permissionRead: true,
            permissionWrite: true,
          },
        ],
      }
    )
    expect(additiveVersion.status).toBe(201)
    const declaredRows = await call(
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`
    )
    expect(declaredRows.body.data.classes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ className: 'KvDeclaredDO', enableSql: false }),
        expect.objectContaining({ className: 'SqlDeclaredDO', enableSql: true }),
      ])
    )
    const sqlKey = declaredRows.body.data.classes.find(
      (row: any) => row.className === 'SqlDeclaredDO'
    ).uniqueKey
    const repeatAdditive = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`,
      {
        versionId: `additive-do-repeat-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        durableObjectClasses: [{ className: 'SqlDeclaredDO', enableSql: true }],
        bindings: [
          {
            name: 'SQL_DECLARED_DO_AGAIN',
            type: 'DO',
            resourceId: `${workerId}:SqlDeclaredDO`,
            permissionRead: true,
            permissionWrite: true,
          },
        ],
      }
    )
    expect(repeatAdditive.status).toBe(201)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`, {
          versionId: `additive-do-dup-${suffix}`,
          bundleSha256: digest,
          bundleBytes: bundle.byteLength,
          durableObjectClasses: [
            { className: 'DuplicateDO', enableSql: true },
            { className: 'DuplicateDO', enableSql: true },
          ],
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`, {
          versionId: `additive-do-mode-${suffix}`,
          bundleSha256: digest,
          bundleBytes: bundle.byteLength,
          durableObjectClasses: [{ className: 'SqlDeclaredDO', enableSql: false }],
        })
      ).status
    ).toBe(409)
    const afterModeConflict = await call(
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`
    )
    expect(
      afterModeConflict.body.data.classes.find((row: any) => row.className === 'SqlDeclaredDO')
    ).toEqual(expect.objectContaining({ enableSql: true, uniqueKey: sqlKey }))

    const inactiveTarget = `do-inactive-${suffix}`
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: inactiveTarget,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${inactiveTarget}/durable-object-classes`,
          { className: 'InactiveDO' }
        )
      ).status
    ).toBe(201)
    const inactiveBinding = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`,
      {
        versionId: `inactive-do-target-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        bindings: [
          {
            name: 'INACTIVE_DO',
            type: 'DO',
            resourceId: `${team}:${inactiveTarget}:InactiveDO`,
            permissionRead: true,
            permissionWrite: true,
          },
        ],
      }
    )
    expect(inactiveBinding.status).toBe(400)
    expect(JSON.stringify(inactiveBinding.body)).toContain('target worker is not active')

    const modeRow = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`,
      { className: 'ModeDO', enableSql: true }
    )
    expect(modeRow.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`,
          { className: 'ModeDO', enableSql: false }
        )
      ).status
    ).toBe(409)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/migrations`,
          { newClasses: ['ModeDO'] }
        )
      ).status
    ).toBe(409)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/migrations`,
          { newSqliteClasses: ['ModeDO'] }
        )
      ).status
    ).toBe(200)

    // Activation and class delete serialize on the same class advisory
    // lock. One side must win cleanly; they may never both succeed and
    // leave an active version pointing at a deleted class. Inactive
    // versions deliberately do not pin classes: activation revalidates.
    const raceClass = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`,
      { className: 'RaceDO', enableSql: true }
    )
    expect(raceClass.status).toBe(201)
    const raceVersion = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`,
      {
        versionId: `race-do-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        bindings: [
          {
            name: 'RACE_DO',
            type: 'DO',
            resourceId: `${workerId}:RaceDO`,
            permissionRead: true,
            permissionWrite: true,
          },
        ],
      }
    )
    expect(raceVersion.status).toBe(201)
    const [raceActivate, raceDelete] = await Promise.all([
      call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions/race-do-${suffix}/activate`,
        {}
      ),
      call(
        'DELETE',
        `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/RaceDO`
      ),
    ])
    const versionWon = raceActivate.status === 202 && raceDelete.status === 409
    const deleteWon = raceActivate.status === 409 && raceDelete.status === 200
    expect(
      versionWon || deleteWon,
      JSON.stringify({ activate: raceActivate, delete: raceDelete })
    ).toBe(true)
    // The race may legitimately activate RaceDO. Restore the MyDO version so
    // the following referenced-class assertion is deterministic whichever side won.
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions/do-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)

    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/migrations`,
          { newSqliteClasses: ['ExtraDO'] }
        )
      ).status
    ).toBe(200)
    // Rename keeps the existing storage key; re-creating the old name mints
    // a new key instead of aliasing the renamed class.
    const temp = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`,
      { className: 'TempDO' }
    )
    expect(temp.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/migrations`,
          { renamedClasses: [{ from: 'TempDO', to: 'TempDO2' }] }
        )
      ).status
    ).toBe(200)
    const recreated = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`,
      { className: 'TempDO' }
    )
    expect(recreated.body.data.uniqueKey).not.toBe(temp.body.data.uniqueKey)
    expect(
      (
        await call(
          'DELETE',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/MyDO`
        )
      ).status
    ).toBe(409)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'DO-MIGRATE' })).status
    ).toBe(201)

    // Workflow declaration + instance op
    await store.recordCellCapabilities(cell, {
      cron: true,
      assets: true,
      d1: true,
      queue: true,
      workflows: true,
      workflowsCrossWorker: true,
      flagship: true,
      secretsStore: true,
    })
    // Flagship app + binding ride the next publication.
    const flagship = await call(
      'PUT',
      `/api/v1/cells/${cell}/teams/${team}/flagship/apps/checkout`,
      {
        config: {
          flags: {
            newCheckout: {
              type: 'boolean',
              enabled: true,
              variants: { on: true, off: false },
              defaultVariant: 'off',
            },
          },
        },
      }
    )
    expect(flagship.status).toBe(201)
    const flagshipVersion = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`,
      {
        versionId: `flagship-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        queueConsumers: [{ queueId, queueName: 'jobs', maxBatchSize: 10 }],
        bindings: [
          {
            name: 'FLAGS',
            type: 'FLAGSHIP',
            resourceId: 'checkout',
            permissionRead: true,
            permissionWrite: false,
          },
          {
            name: 'MY_DO',
            type: 'DO',
            resourceId: `${workerId}:MyDO`,
            permissionRead: true,
            permissionWrite: false,
          },
        ],
      }
    )
    expect(flagshipVersion.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions/flagship-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'FLAGSHIP' })).status
    ).toBe(201)
    const flagshipDesired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    const flagshipEnvelope = (await flagshipDesired.json()) as any
    const flagshipTenant = flagshipEnvelope.payload.tenants.find(
      (tenant: any) => tenant.tenantId === team
    )
    expect(flagshipTenant.flagshipApps).toEqual([
      expect.objectContaining({
        appId: 'checkout',
        config: expect.stringContaining('newCheckout'),
      }),
    ])
    expect(flagshipTenant.flagshipApps).toEqual([
      expect.objectContaining({
        appId: 'checkout',
        config: expect.stringContaining('newCheckout'),
      }),
    ])
    expect(
      (
        await call('PUT', `/api/v1/cells/${cell}/teams/${team}/flagship/apps/bad`, {
          config: {
            flags: {
              bad: { type: 'nope', enabled: true, variants: {}, defaultVariant: 'x' },
            },
          },
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`, {
          versionId: `flagship-missing-${suffix}`,
          bundleSha256: digest,
          bundleBytes: bundle.byteLength,
          bindings: [
            {
              name: 'FLAGS',
              type: 'FLAGSHIP',
              resourceId: 'missing',
              permissionRead: true,
              permissionWrite: false,
            },
          ],
        })
      ).status
    ).toBe(400)
    expect(
      (await call('DELETE', `/api/v1/cells/${cell}/teams/${team}/flagship/apps/checkout`)).status
    ).toBe(409)

    // Secrets Store value + binding.
    expect(
      (
        await call('PUT', `/api/v1/cells/${cell}/teams/${team}/secrets-store/default/API_KEY`, {
          value: 'store-secret',
        })
      ).status
    ).toBe(200)
    const secretsVersion = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`,
      {
        versionId: `secrets-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bundle.byteLength,
        queueConsumers: [{ queueId, queueName: 'jobs', maxBatchSize: 10 }],
        bindings: [
          {
            name: 'FLAGS',
            type: 'FLAGSHIP',
            resourceId: 'checkout',
            permissionRead: true,
            permissionWrite: false,
          },
          {
            name: 'MY_DO',
            type: 'DO',
            resourceId: `${workerId}:MyDO`,
            permissionRead: true,
            permissionWrite: false,
          },
          {
            name: 'SECRETS',
            type: 'SECRETS_STORE',
            resourceId: 'default:API_KEY',
            storeId: 'default',
            secretName: 'API_KEY',
            permissionRead: true,
            permissionWrite: false,
          },
        ],
      }
    )
    expect(secretsVersion.status).toBe(201)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions/secrets-${suffix}/activate`,
          {}
        )
      ).status
    ).toBe(202)
    expect((await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'SECRETS' })).status).toBe(
      201
    )
    const secretInputs = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: auth,
    })
    const secretBody = (await secretInputs.json()) as any
    expect(secretBody.tenants[team].secrets['secrets-store:default:API_KEY']).toBe('store-secret')

    const storePath = `/api/v1/cells/${cell}/teams/${team}/secrets-store`
    const secretPath = storePath + '/default/API_KEY'
    const before = (await call('GET', secretPath + '/references')).body.data
    expect(before.workers).toEqual([
      { workerId, name: worker, cellId: cell, status: 'ACTIVE', selected: true, versionCount: 1 },
    ])
    expect(JSON.stringify(before)).not.toContain('store-secret')
    async function conditionalPut(header: Record<string, string>, value: string) {
      return app.request(secretPath, {
        method: 'PUT',
        headers: { ...json, ...header },
        body: JSON.stringify({ value }),
      })
    }
    expect((await conditionalPut({ 'If-None-Match': '*' }, 'accidental duplicate')).status).toBe(
      412
    )
    const concurrent = await Promise.all(
      [1, 2].map((n) => conditionalPut({ 'If-Match': '"' + before.etag + '"' }, 'rotated-' + n))
    )
    expect(concurrent.map((r) => r.status).sort()).toEqual([200, 412])
    const winner = concurrent.findIndex((r) => r.status === 200) + 1
    expect(
      (
        await app.request(secretPath, {
          method: 'DELETE',
          headers: { ...auth, 'If-Match': '"' + before.etag + '"' },
        })
      ).status
    ).toBe(412)
    expect((await call('DELETE', secretPath)).status).toBe(409)
    expect((await call('GET', secretPath + '/references')).body.data.etag).not.toBe(before.etag)
    const bindings = ['ONE', 'TWO'].map((name) => ({
      type: 'SECRETS_STORE',
      name,
      resourceId: 'default:API_KEY',
      storeId: 'default',
      secretName: 'API_KEY',
      permissionRead: true,
      permissionWrite: false,
    }))
    const candidate = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`
    const secretVersionDraft = { bundleSha256: digest, bundleBytes: bundle.byteLength, bindings }
    expect(
      (await call('POST', candidate, { ...secretVersionDraft, versionId: 'aliases-' + suffix }))
        .status
    ).toBe(201)
    expect(
      (await call('PUT', storePath + '/other/API_KEY', { value: 'second-store' })).status
    ).toBe(200)
    const ambiguous = await call('POST', candidate, {
      ...secretVersionDraft,
      versionId: 'ambiguous-' + suffix,
      bindings: [bindings[0], { ...bindings[1], storeId: 'other', resourceId: 'other:API_KEY' }],
    })
    expect(ambiguous.status).toBe(422)
    expect(ambiguous.body.error.code).toBe('OF_SECRETS_STORE_NAME_CONFLICT')
    expect((await call('GET', secretPath + '/references')).body.data.workers[0].versionCount).toBe(
      2
    )
    expect((await call('GET', storePath + '/other/API_KEY/references')).body.data.workers).toEqual(
      []
    )

    // A secrets-store value no active binding references must NOT ship to
    // the cell — disclosure is scoped to what deployments actually bind.
    expect(
      (
        await call('PUT', `/api/v1/cells/${cell}/teams/${team}/secrets-store/default/UNBOUND`, {
          value: 'never-ship',
        })
      ).status
    ).toBe(200)
    const reboundInputs = await app.request(`/api/internal/clusters/${cell}/of/render-inputs`, {
      headers: auth,
    })
    const reboundBody = (await reboundInputs.json()) as any
    expect(reboundBody.tenants[team].secrets['secrets-store:default:UNBOUND']).toBeUndefined()
    expect(reboundBody.tenants[team].secrets['secrets-store:default:API_KEY']).toBe(
      'rotated-' + winner
    )
    const secretsDesired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    const secretsEnvelope = (await secretsDesired.json()) as any
    const secretsServed = secretsEnvelope.payload.tenants
      .flatMap((tenant: any) => tenant.workers)
      .find((candidate: any) => candidate.workerId === workerId)
    expect(secretsServed.bindings).toContainEqual(
      expect.objectContaining({
        type: 'secretsStore',
        name: 'SECRETS',
        storeId: 'default',
        secretName: 'API_KEY',
        secretRef: 'secrets-store:default:API_KEY',
      })
    )
    const stored = await pool.query(
      'select value from plane_secrets_store where team_id=$1 and store_id=$2 and secret_name=$3',
      [team, 'default', 'API_KEY']
    )
    expect((stored.rows[0] as { value: string }).value).toMatch(/^enc:v2:/)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`, {
          versionId: `secrets-missing-${suffix}`,
          bundleSha256: digest,
          bundleBytes: bundle.byteLength,
          bindings: [
            {
              name: 'SECRETS',
              type: 'SECRETS_STORE',
              resourceId: 'default:missing',
              storeId: 'default',
              secretName: 'missing',
              permissionRead: true,
              permissionWrite: false,
            },
          ],
        })
      ).status
    ).toBe(400)
    expect(
      (await call('DELETE', `/api/v1/cells/${cell}/teams/${team}/secrets-store/default/API_KEY`))
        .status
    ).toBe(409)

    const wf = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/workflows`,
      {
        name: 'OrderWorkflow',
        className: 'OrderWorkflow',
        defaultRetention: { successRetention: '3 days', errorRetention: 86_400_000 },
        concurrencyLimit: 100,
      }
    )
    expect(wf.status).toBe(201)
    const wfPath = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/workflows`
    const wfConfig = {
      name: 'OrderWorkflow',
      className: 'OrderWorkflow',
      defaultRetention: { successRetention: '3 days', errorRetention: 86_400_000 },
      concurrencyLimit: 100,
    }
    const etag = '"' + wf.body.data.workflow.config_etag + '"'
    const conditional = (condition: Record<string, string>) =>
      app.request(wfPath, {
        method: 'POST',
        headers: { ...json, ...condition },
        body: JSON.stringify(wfConfig),
      })
    expect((await conditional({ 'if-none-match': '*' })).status).toBe(412)
    const updates = await Promise.all([
      conditional({ 'if-match': etag }),
      conditional({ 'if-match': etag }),
    ])
    expect(updates.map((r) => r.status).sort()).toEqual([201, 412])
    expect(
      (
        await app.request(wfPath + '/OrderWorkflow', {
          method: 'DELETE',
          headers: { ...json, 'if-match': etag },
        })
      ).status
    ).toBe(412)

    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/workflows`, {
          name: 'BadRetention',
          className: 'BadRetention',
          defaultRetention: { successRetention: '31 days' },
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/workflows`, {
          name: 'BadRetentionScript',
          className: 'BadRetentionScript',
          scriptName: 'missing',
          defaultRetention: { successRetention: '1 day' },
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/workflows/OrderWorkflow/ops`,
          {
            kind: 'WF_CREATE',
            instanceId: 'i-1',
            params: { orderId: 42 },
          }
        )
      ).status
    ).toBe(202)
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/workflows`, {
          name: 'BadScript',
          className: 'BadScript',
          scriptName: 'missing',
        })
      ).status
    ).toBe(404)

    expect(
      (await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'WORKFLOW' })).status
    ).toBe(201)
    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    const envelope = (await desired.json()) as any
    const served = envelope.payload.tenants
      .flatMap((tenant: any) => tenant.workers)
      .find((candidate: any) => candidate.workerId === workerId)
    expect(served.workflows).toEqual([
      expect.objectContaining({
        name: 'OrderWorkflow',
        binding: 'OrderWorkflow',
        className: 'OrderWorkflow',
        uniqueKey: expect.stringMatching(/^[0-9a-f]{64}$/),
        successRetentionMs: 259_200_000,
        errorRetentionMs: 86_400_000,
        concurrencyLimit: 100,
      }),
    ])
    expect(
      (
        await call('POST', `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/versions`, {
          versionId: `wf-collision-${suffix}`,
          bundleSha256: digest,
          bundleBytes: bundle.byteLength,
          vars: { OrderWorkflow: 1 },
        })
      ).status
    ).toBe(400)
    expect(
      (
        await call(
          'PUT',
          `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/vars/OrderWorkflow`,
          { value: 'x' }
        )
      ).status
    ).toBe(409)

    // Catalog sees every resource; bindings are ready to paste into a version.
    const services = await call('GET', `/api/v1/cells/${cell}/services`)
    expect(services.status).toBe(200)
    const ownCatalog = await call('GET', `/api/v1/cells/${cell}/services?teamId=${team}`)
    expect(ownCatalog.body.data.d1[0].binding.resourceId).toBe(databaseId)
    const otherCatalog = await call('GET', `/api/v1/cells/${cell}/services?teamId=empty-team`)
    for (const collection of Object.values(otherCatalog.body.data)) expect(collection).toEqual([])
    expect(services.body.data.d1[0].binding).toMatchObject({
      type: 'D1',
      resourceId: databaseId,
    })
    expect(services.body.data.r2[0].binding).toMatchObject({
      type: 'R2',
      resourceId: bucket,
    })
    expect(services.body.data.kv[0].binding).toMatchObject({
      type: 'KV',
      resourceId: namespaceId,
    })
    expect(services.body.data.queues[0].binding).toMatchObject({
      type: 'QUEUE',
      resourceId: queueId,
      deliveryDelaySeconds: 10,
    })
    expect(services.body.data.workflows[0]).toMatchObject({
      workerId,
      name: 'OrderWorkflow',
      successRetentionMs: 259_200_000,
      errorRetentionMs: 86_400_000,
      concurrencyLimit: 100,
    })

    // Op polling by id exposes the generic channel to management clients.
    const ops = (await call('GET', `/api/v1/cells/${cell}/cell-ops`)).body.data.ops as {
      id: string
    }[]
    const first = await call('GET', `/api/v1/cells/${cell}/ops/${ops[0]!.id}`)
    expect(first.body.data.channel).toBe('cell')

    // Teams + quotas
    const teamCreated = await call('POST', '/api/v1/teams', {
      teamId: team,
      name: 'Services Team',
      plan: 'Pro',
    })
    expect(teamCreated.status).toBe(201)
    const quota = await call('PATCH', `/api/v1/teams/${team}`, {
      quotas: { requestsMonth: 1000, workersMax: 5 },
    })
    expect(quota.body.data.team.quotas.workersMax).toBe(5)

    // Hyperdrive metadata + binding identity
    const hd = await call('POST', `/api/v1/cells/${cell}/hyperdrive`, {
      teamId: team,
      name: 'pg',
      origin: 'postgres://db.example.com:5432/app',
      caching: true,
    })
    expect(hd.status).toBe(201)
    const hdId = hd.body.data.hyperdrive.hyperdrive_id as string
    const hdBinding = await call(`GET`, `${base}/hyperdrive/${hdId}/binding`)
    expect(hdBinding.status).toBe(200)
    expect(hdBinding.body.data.binding.resourceId).toBe(`ofdb:${hdId}`)
    const catalogWithHd = await call('GET', `${base}/services`)
    expect(catalogWithHd.body.data.hyperdrive[0].hyperdriveId).toBe(hdId)

    // Stats: real control-plane counts; data-plane-only numbers are null.
    expect((await call('GET', `${base}/metrics`)).status).toBe(200)
    const d1Stats = await call('GET', `${base}/d1/databases/${databaseId}/stats`)
    expect(d1Stats.body.data.ops).toBeGreaterThanOrEqual(1)
    expect(d1Stats.body.data.sizeBytes).toBeNull()
    const r2Stats = await call('GET', `${base}/r2/buckets/${bucket}/stats`)
    expect(r2Stats.body.data.ops).toBeGreaterThanOrEqual(1)
    expect(r2Stats.body.data.objects).toBeNull()
    const qStats = await call('GET', `${base}/queues/${queueId}/stats`)
    expect(qStats.body.data.consumers).toBeGreaterThanOrEqual(1)
    const wfStats = await call(
      'GET',
      `${base}/teams/${team}/workers/${worker}/workflows/OrderWorkflow/stats`
    )
    expect(wfStats.body.data.ops).toBeGreaterThanOrEqual(1)
    const doStats = await call('GET', `${base}/durable-objects/MyDO/stats`)
    expect(doStats.body.data.workers).toBeGreaterThanOrEqual(1)
    expect(doStats.body.data.instances).toBeNull()

    // Instance listings are live once the runtime reports; before that they
    // return an empty waiting view instead of a fabricated list.
    const wfWaiting = await call('GET', `${base}/workflows/OrderWorkflow/instances`)
    expect(wfWaiting.status).toBe(200)
    expect(wfWaiting.body.data.waiting).toBe(true)
    expect(wfWaiting.body.data.instances).toEqual([])
    const doWaiting = await call('GET', `${base}/durable-objects/MyDO/instances`)
    expect(doWaiting.status).toBe(200)
    expect(doWaiting.body.data.waiting).toBe(true)
    expect(doWaiting.body.data.instances).toEqual([])

    // Unauthenticated calls are rejected before any resource lookup.
    expect((await app.request(`/api/v1/cells/${cell}/services`)).status).toBe(401)

    // Cleanup. Deleting the cell removes workers; the team can then go.
    expect((await call('DELETE', `${base}/hyperdrive/${hdId}`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/cells/${cell}`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}`)).status).toBe(200)
  })

  it('covers service validation, missing-resource and op-list edges', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: `${cell}-e` })).status).toBe(201)
    await provisionCellToken(`${cell}-e`)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'E2E' })).status).toBe(201)
    const cellE = `${cell}-e`
    const base = `/api/v1/cells/${cellE}`

    // D1
    expect(
      (await call('POST', `${base}/d1/databases`, { teamId: team, name: 'BAD NAME' })).status
    ).toBe(400)
    expect((await call('GET', `${base}/d1/databases/aaaaaaaaaaaaaaaaaaaaaaaaaa`)).status).toBe(404)
    expect((await call('DELETE', `${base}/d1/databases/aaaaaaaaaaaaaaaaaaaaaaaaaa`)).status).toBe(
      404
    )
    const db = await call('POST', `${base}/d1/databases`, { teamId: team, name: 'db2' })
    const dbId = db.body.data.database.database_id as string
    expect(
      (
        await call('POST', `${base}/d1/databases/${dbId}/migrations`, {
          migrations: [{ name: 'm1', sql: 'create table t(v int)' }],
        })
      ).status
    ).toBe(202)
    expect((await call('GET', `${base}/d1/databases/${dbId}/ops`)).status).toBe(200)
    await pool.query(`update plane_d1_ops set status='DONE' where database_id=$1`, [dbId])
    await enableOfSqlDrop(cellE)
    const dbDrop = await call('DELETE', `${base}/d1/databases/${dbId}`)
    expect(dbDrop.status).toBe(202)
    expect(dbDrop.body.data.status).toBe('PURGE_PENDING')
    const dbDropAgain = await call('DELETE', `${base}/d1/databases/${dbId}`)
    expect(dbDropAgain.status).toBe(202)
    expect(dbDropAgain.body.data.opId).toBe(dbDrop.body.data.opId)
    await ackCellOp(dbDrop.body.data.opId, { success: true, dropped: true }, cellE)
    expect((await call('GET', `${base}/d1/databases/${dbId}`)).status).toBe(404)
    const dbRecreated = await call('POST', `${base}/d1/databases`, { teamId: team, name: 'db2' })
    expect(dbRecreated.status).toBe(201)
    expect(dbRecreated.body.data.database.database_id).not.toBe(dbId)
    const recreatedId = dbRecreated.body.data.database.database_id as string

    // Rename: same id, new name, round-trips through GET and stays operable.
    const renamed = await call('PATCH', `${base}/d1/databases/${recreatedId}`, {
      name: 'db2-renamed',
    })
    expect(renamed.status).toBe(200)
    expect(renamed.body.data.database).toMatchObject({
      database_id: recreatedId,
      name: 'db2-renamed',
    })
    const gotRenamed = await call('GET', `${base}/d1/databases/${recreatedId}`)
    expect(gotRenamed.body.data.database.name).toBe('db2-renamed')
    expect(
      (
        await call('POST', `${base}/d1/databases/${recreatedId}/migrations`, {
          migrations: [{ name: 'm1', sql: 'create table t(v int)' }],
        })
      ).status
    ).toBe(202)
    await pool.query(`update plane_d1_ops set status='DONE' where database_id=$1`, [recreatedId])
    // Renaming to the current name is an idempotent no-op.
    expect(
      (await call('PATCH', `${base}/d1/databases/${recreatedId}`, { name: 'db2-renamed' })).status
    ).toBe(200)
    // Collision with a sibling database in the same team/cell is a 409, and
    // the loser keeps its name.
    const sibling = await call('POST', `${base}/d1/databases`, { teamId: team, name: 'db3' })
    expect(sibling.status).toBe(201)
    const collision = await call('PATCH', `${base}/d1/databases/${recreatedId}`, { name: 'db3' })
    expect(collision.status).toBe(409)
    expect((await call('GET', `${base}/d1/databases/${recreatedId}`)).body.data.database.name).toBe(
      'db2-renamed'
    )
    // Validation first, then the resource lookup; unknown fields are rejected.
    expect(
      (await call('PATCH', `${base}/d1/databases/${'a'.repeat(26)}`, { name: 'BAD NAME' })).status
    ).toBe(400)
    expect(
      (await call('PATCH', `${base}/d1/databases/${recreatedId}`, { name: 'ok-name', x: 1 })).status
    ).toBe(400)
    expect(
      (await call('PATCH', `${base}/d1/databases/${'a'.repeat(26)}`, { name: 'ok-name' })).status
    ).toBe(404)
    expect(
      (
        await call('PATCH', `/api/v1/cells/${cell}-elsewhere/d1/databases/${recreatedId}`, {
          name: 'ok-name',
        })
      ).status
    ).toBe(404)

    const dbDrop2 = await call(
      'DELETE',
      `${base}/d1/databases/${dbRecreated.body.data.database.database_id}`
    )
    expect(dbDrop2.status).toBe(202)
    // A rename must not slip in while the purge is pending.
    const renameWhilePurging = await call('PATCH', `${base}/d1/databases/${recreatedId}`, {
      name: 'too-late',
    })
    expect(renameWhilePurging.status).toBe(409)
    expect(JSON.stringify(renameWhilePurging.body)).toContain('deletion is pending')
    await ackCellOp(dbDrop2.body.data.opId, { success: true, dropped: true }, cellE)

    // R2
    expect(
      (await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: 'UPPER' })).status
    ).toBe(400)
    expect((await call('DELETE', `${base}/r2/buckets/none`)).status).toBe(404)
    const b = await call('POST', `${base}/r2/buckets`, {
      teamId: team,
      bucketName: `edge-${suffix}`,
    })
    const bucketName = b.body.data.bucket.bucket_name as string
    expect(
      (
        await call('POST', `${base}/r2/buckets/${bucketName}/ops`, {
          kind: 'R2_GET',
          payload: { tenantId: 'forged', key: 'x' },
        })
      ).status
    ).toBe(400)
    expect((await call('GET', `${base}/r2/buckets/${bucketName}/ops`)).status).toBe(200)
    expect((await call('DELETE', `${base}/r2/buckets/${bucketName}`)).status).toBe(409)
    expect(
      (await call('GET', `${base}/r2/buckets?teamId=${team}`)).body.data.buckets.map(
        (candidate: { bucket_name: string }) => candidate.bucket_name
      )
    ).toContain(bucketName)

    // KV
    expect((await call('POST', `${base}/kv/namespaces`, { teamId: team, title: '' })).status).toBe(
      400
    )
    expect((await call('DELETE', `${base}/kv/namespaces/bbbbbbbbbbbbbbbbbbbbbbbbbb`)).status).toBe(
      404
    )
    const kv = await call('POST', `${base}/kv/namespaces`, { teamId: team, title: 'edge' })
    const nsId = kv.body.data.namespace.namespaceId as string
    expect(
      (
        await call('POST', `${base}/kv/namespaces/${nsId}/ops`, {
          kind: 'KV_GET',
          payload: { namespaceId: 'forged', key: 'x' },
        })
      ).status
    ).toBe(400)
    expect((await call('GET', `${base}/kv/namespaces/${nsId}/ops`)).status).toBe(200)
    expect((await call('DELETE', `${base}/kv/namespaces/${nsId}`)).status).toBe(409)
    expect(
      (await call('GET', `${base}/kv/namespaces?teamId=${team}`)).body.data.namespaces.map(
        (candidate: { namespaceId: string }) => candidate.namespaceId
      )
    ).toContain(nsId)

    // Queue
    expect(
      (
        await call('POST', `${base}/queues`, {
          teamId: team,
          name: 'bad queue',
        })
      ).status
    ).toBe(400)
    expect((await call('DELETE', `${base}/queues/cccccccccccccccccccccccccc`)).status).toBe(404)
    const q = await call('POST', `${base}/queues`, { teamId: team, name: 'q2' })
    const qid = q.body.data.queue.queue_id as string
    expect(
      (
        await call('PATCH', `${base}/queues/${qid}`, {
          deliveryDelaySeconds: 90_000,
        })
      ).status
    ).toBe(400)
    await enableOfSqlDrop(cellE)
    const qDrop = await call('DELETE', `${base}/queues/${qid}`)
    expect(qDrop.status).toBe(202)
    expect(qDrop.body.data.status).toBe('PURGE_PENDING')
    const qDropAgain = await call('DELETE', `${base}/queues/${qid}`)
    expect(qDropAgain.status).toBe(202)
    expect(qDropAgain.body.data.opId).toBe(qDrop.body.data.opId)
    await ackCellOp(qDrop.body.data.opId, { success: true, dropped: true }, cellE)
    const queuesAfterDrop = await call('GET', `${base}/queues?teamId=${team}`)
    expect(
      (queuesAfterDrop.body.data.queues as { queue_id: string }[]).some((q) => q.queue_id === qid)
    ).toBe(false)
    const qRecreated = await call('POST', `${base}/queues`, { teamId: team, name: 'q2' })
    expect(qRecreated.status).toBe(201)
    expect(qRecreated.body.data.queue.queue_id).not.toBe(qid)
    const qDrop2 = await call('DELETE', `${base}/queues/${qRecreated.body.data.queue.queue_id}`)
    expect(qDrop2.status).toBe(202)
    await ackCellOp(qDrop2.body.data.opId, { success: true, dropped: true }, cellE)

    // Workflow
    expect(
      (
        await call('POST', `${base}/teams/${team}/workers/missing/workflows`, {
          name: 'W',
          className: 'W',
        })
      ).status
    ).toBe(404)
    expect((await call('DELETE', `${base}/teams/${team}/workers/missing/workflows/W`)).status).toBe(
      404
    )
    expect((await call('GET', `${base}/services`)).status).toBe(200)

    expect((await call('DELETE', `/api/v1/cells/${cellE}`)).status).toBe(200)
  })

  it('treats reordered in-flight D1 migration submissions as conflicts', async () => {
    const orderCell = `${cell}-migorder`
    const orderTeam = `${team}-migorder`
    expect((await call('POST', '/api/v1/cells', { cellId: orderCell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: orderTeam, name: 'Order' })).status).toBe(
      201
    )
    const base = `/api/v1/cells/${orderCell}`
    const db = await call('POST', `${base}/d1/databases`, { teamId: orderTeam, name: 'ordered' })
    expect(db.status).toBe(201)
    const databaseId = db.body.data.database.database_id as string
    const first = { name: '001-first', sql: 'create table first_table(v int)' }
    const second = { name: '002-second', sql: 'create table second_table(v int)' }

    const initial = await call('POST', `${base}/d1/databases/${databaseId}/migrations`, {
      migrations: [first, second],
    })
    expect(initial.status).toBe(202)
    const retry = await call('POST', `${base}/d1/databases/${databaseId}/migrations`, {
      migrations: [first, second],
    })
    expect(retry.status).toBe(202)
    expect(retry.body.data.opId).toBe(initial.body.data.opId)
    expect(retry.body.data.reused).toBe(true)

    const swapped = await call('POST', `${base}/d1/databases/${databaseId}/migrations`, {
      migrations: [second, first],
    })
    expect(swapped.status).toBe(409)
    expect(swapped.body.error.message).toContain('already being applied')
  })

  it('rolls back exported class aliases when standalone version validation fails', async () => {
    const atomicCell = `svc-tx-${suffix}`
    const atomicTeam = `svc-tt-${suffix}`
    const atomicWorker = 'w'
    const atomicWorkerId = `${atomicTeam}:${atomicWorker}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [atomicCell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      atomicTeam,
      'Atomic version test',
    ])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [atomicWorkerId, atomicTeam, atomicCell, atomicWorker]
    )
    const digest = 'b'.repeat(64)
    await pool.query(
      'insert into plane_bundle_objects (digest, bytes) values ($1,$2) on conflict do nothing',
      [digest, 1]
    )

    const rejected = await call(
      'POST',
      `/api/v1/cells/${atomicCell}/teams/${atomicTeam}/workers/${atomicWorker}/versions`,
      {
        versionId: `atomic-${suffix}`,
        bundleSha256: digest,
        bundleBytes: 1,
        exportedClassNames: ['AtomicDo'],
        bindings: [
          {
            name: 'MISSING_DO',
            type: 'DO',
            resourceId: `${atomicWorkerId}:MissingDo`,
            permissionRead: true,
            permissionWrite: false,
          },
        ],
      }
    )
    expect(rejected.status).toBe(400)
    expect(rejected.body.error.message).toContain('Durable Object class is not declared')
    // exportedClassNames are worker-scoped desired state, not inert version
    // metadata. Standalone version admission must therefore roll the alias
    // insert back together with the rejected version validation.
    expect(
      (
        await pool.query('select count(*)::int as n from plane_do_classes where worker_id=$1', [
          atomicWorkerId,
        ])
      ).rows[0].n
    ).toBe(0)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where worker_id=$1', [
          atomicWorkerId,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('rolls back a new class when another declaration conflicts on storage mode', async () => {
    const txCell = `svc-txconf-${suffix}`
    const txTeam = `svc-ttconf-${suffix}`
    const txWorker = 'w'
    const txWorkerId = `${txTeam}:${txWorker}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [txCell])
    await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [
      txTeam,
      'Atomic conflict test',
    ])
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [txWorkerId, txTeam, txCell, txWorker]
    )
    await pool.query(
      `insert into plane_do_classes (worker_id, class_name, unique_key, enable_sql)
       values ($1,'BConflictClass',$2,false)`,
      [txWorkerId, `existing-conflict-key-${suffix}`]
    )
    const digest = 'c'.repeat(64)
    await pool.query(
      'insert into plane_bundle_objects (digest, bytes) values ($1,$2) on conflict do nothing',
      [digest, 1]
    )

    const rejected = await call(
      'POST',
      `/api/v1/cells/${txCell}/teams/${txTeam}/workers/${txWorker}/versions`,
      {
        versionId: `atomic-conflict-${suffix}`,
        bundleSha256: digest,
        bundleBytes: 1,
        durableObjectClasses: [
          { className: 'ANewClass', enableSql: true },
          { className: 'BConflictClass', enableSql: true },
        ],
      }
    )
    expect(rejected.status).toBe(409)
    expect(rejected.body.error.message).toContain('storage mode')

    const classes = await pool.query(
      `select class_name, unique_key, enable_sql from plane_do_classes
        where worker_id=$1 order by class_name`,
      [txWorkerId]
    )
    expect(classes.rows).toEqual([
      {
        class_name: 'BConflictClass',
        unique_key: `existing-conflict-key-${suffix}`,
        enable_sql: false,
      },
    ])
    expect(
      (
        await pool.query('select count(*)::int as n from plane_versions where worker_id=$1', [
          txWorkerId,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('serializes storage lifecycle mutations with version creation', async () => {
    const lifeCell = `${cell}-life`
    expect((await call('POST', '/api/v1/cells', { cellId: lifeCell })).status).toBe(201)
    await provisionCellToken(lifeCell)
    const base = `/api/v1/cells/${lifeCell}`
    const lifecycleTeam = `life-${suffix}`
    const lifecycleWorker = 'lifecycle'
    expect(
      (await call('POST', '/api/v1/teams', { teamId: lifecycleTeam, name: 'Lifecycle' })).status
    ).toBe(201)
    expect(
      (
        await call('POST', `/api/v1/cells/${lifeCell}/workers`, {
          teamId: lifecycleTeam,
          name: lifecycleWorker,
        })
      ).status
    ).toBe(201)
    await enableOfSqlDrop(lifeCell)

    const source = {
      modules: [{ name: 'index.js', text: 'export default { fetch: () => new Response("ok") }' }],
      publish: false,
      activate: false,
    }
    const deploy = (extra: Record<string, unknown>) =>
      call(
        'POST',
        `/api/v1/cells/${lifeCell}/teams/${lifecycleTeam}/workers/${lifecycleWorker}/deploy-source`,
        { ...source, ...extra }
      )

    // Producer and consumer references both protect the queue catalog row.
    const protectedDb = await call('POST', `${base}/d1/databases`, {
      teamId: lifecycleTeam,
      name: 'protected-db',
    })
    expect(protectedDb.status).toBe(201)
    const protectedDbId = protectedDb.body.data.database.database_id as string
    const protectedQueue = await call('POST', `${base}/queues`, {
      teamId: lifecycleTeam,
      name: 'protected-q',
    })
    expect(protectedQueue.status).toBe(201)
    const protectedQueueId = protectedQueue.body.data.queue.queue_id as string
    const protectedDlq = await call('POST', `${base}/queues`, {
      teamId: lifecycleTeam,
      name: 'protected-dlq',
    })
    expect(protectedDlq.status).toBe(201)
    const protectedDlqId = protectedDlq.body.data.queue.queue_id as string

    const protectedDeploy = await deploy({
      bindings: [
        { type: 'D1', name: 'DB', resourceId: protectedDbId },
        { type: 'QUEUE', name: 'Q', resourceId: protectedQueueId },
      ],
      queueConsumers: [
        {
          queueId: protectedQueueId,
          queueName: 'protected-q',
          deadLetterQueueId: protectedDlqId,
        },
      ],
    })
    expect(protectedDeploy.status).toBe(201)
    expect((await call('DELETE', `${base}/d1/databases/${protectedDbId}`)).status).toBe(409)
    const boundToDb = await call('GET', `${base}/d1/databases/${protectedDbId}/workers`)
    expect(boundToDb.status).toBe(200)
    expect(boundToDb.body.data.workers).toEqual([
      expect.objectContaining({
        name: lifecycleWorker,
        teamId: lifecycleTeam,
        active: false, // deployed with activate: false
        bindingNames: ['DB'],
      }),
    ])
    expect((await call('DELETE', `${base}/queues/${protectedQueueId}`)).status).toBe(409)
    expect((await call('DELETE', `${base}/queues/${protectedDlqId}`)).status).toBe(409)

    // Direct plane writes cannot bind a missing or cross-team D1/Queue row.
    const otherTeam = `life-other-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId: otherTeam, name: 'Other' })).status).toBe(
      201
    )
    const otherDb = await call('POST', `${base}/d1/databases`, {
      teamId: otherTeam,
      name: 'other-db',
    })
    expect(otherDb.status).toBe(201)
    expect(
      (
        await deploy({
          bindings: [
            { type: 'D1', name: 'DB', resourceId: otherDb.body.data.database.database_id },
          ],
        })
      ).status
    ).toBe(400)
    expect(
      (await deploy({ bindings: [{ type: 'QUEUE', name: 'Q', resourceId: 'a'.repeat(26) }] }))
        .status
    ).toBe(400)

    // Queue version creation and purge enqueue serialize on the same lock.
    // Either deploy commits first (delete 409) or purge starts first (deploy 400);
    // they may never both succeed.
    const raceQueue = await call('POST', `${base}/queues`, {
      teamId: lifecycleTeam,
      name: 'race-q',
    })
    expect(raceQueue.status).toBe(201)
    const raceQueueId = raceQueue.body.data.queue.queue_id as string
    const [raceDeploy, raceDelete] = await Promise.all([
      deploy({ bindings: [{ type: 'QUEUE', name: 'Q', resourceId: raceQueueId }] }),
      call('DELETE', `${base}/queues/${raceQueueId}`),
    ])
    const deployWon = raceDeploy.status === 201 && raceDelete.status === 409
    const deleteWon = raceDeploy.status === 400 && raceDelete.status === 202
    expect(deployWon || deleteWon).toBe(true)
    if (deleteWon) {
      expect(JSON.stringify(raceDeploy.body)).toContain('deletion is pending')
      await ackCellOp(raceDelete.body.data.opId, { success: true, dropped: true }, lifeCell)
    }

    // Secrets Store deletion serializes with version creation on the exact
    // store/secret key. Either the version wins and delete is referenced, or
    // delete wins and the version fails closed at the write boundary.
    expect(
      (
        await call('PUT', `${base}/teams/${lifecycleTeam}/secrets-store/default/RACE_KEY`, {
          value: 'race-secret',
        })
      ).status
    ).toBe(200)
    const [secretDeploy, secretDelete] = await Promise.all([
      deploy({
        bindings: [
          {
            type: 'SECRETS_STORE',
            name: 'RACE_SECRET',
            resourceId: 'default:RACE_KEY',
            storeId: 'default',
            secretName: 'RACE_KEY',
            permissionRead: true,
            permissionWrite: false,
          },
        ],
      }),
      call('DELETE', `${base}/teams/${lifecycleTeam}/secrets-store/default/RACE_KEY`),
    ])
    const secretDeployWon = secretDeploy.status === 201 && secretDelete.status === 409
    const secretDeleteWon = secretDeploy.status === 400 && secretDelete.status === 200
    expect(secretDeployWon || secretDeleteWon).toBe(true)

    // Hyperdrive uses the same lock shape even though its unreferenced delete is
    // catalog-only (there is no cell storage purge for an external origin).
    const hyperdrive = await call('POST', `${base}/hyperdrive`, {
      teamId: lifecycleTeam,
      name: 'race-hd',
      origin: 'postgres://db.example.com:5432/app',
      credentials: { user: 'u', password: 'p' },
    })
    expect(hyperdrive.status).toBe(201)
    const hyperdriveId = hyperdrive.body.data.hyperdrive.hyperdrive_id as string
    const [hdDeploy, hdDelete] = await Promise.all([
      deploy({
        bindings: [
          {
            type: 'HYPERDRIVE',
            name: 'HD',
            resourceId: `ofdb:${hyperdriveId}`,
            permissionRead: true,
            permissionWrite: true,
          },
        ],
      }),
      call('DELETE', `${base}/hyperdrive/${hyperdriveId}`),
    ])
    const hdDeployWon = hdDeploy.status === 201 && hdDelete.status === 409
    const hdDeleteWon = hdDeploy.status === 400 && hdDelete.status === 200
    expect(hdDeployWon || hdDeleteWon).toBe(true)

    // PG uses the plane-owned tenant catalog and write-only token model. Version
    // creation validates same-team ownership plus credentialConfigured; delete
    // serializes with version creation on the same advisory-lock key.
    const pg = await call('POST', `${base}/pg`, {
      teamId: lifecycleTeam,
      name: 'race-pg',
      endpoint: 'https://pg.example.com/query',
      tenantSlug: 'tenant-race',
      token: 'initial-token',
      readOnly: false,
    })
    expect(pg.status).toBe(201)
    const pgId = pg.body.data.pgTenant.pg_id as string
    expect(pg.body.data.pgTenant.credential_token).toBeUndefined()
    expect(pg.body.data.pgTenant.credentialConfigured).toBe(true)
    expect(
      (
        await call('POST', `${base}/pg`, {
          teamId: lifecycleTeam,
          name: 'race-pg',
          endpoint: 'https://pg.example.com/query',
          tenantSlug: 'tenant-race',
          token: 'different-token',
        })
      ).status
    ).toBe(409)
    const pgBinding = await call('GET', `${base}/pg/${pgId}/binding`)
    expect(pgBinding.status).toBe(200)
    expect(pgBinding.body.data.binding).toEqual({ type: 'PG', resourceId: `ofpg:${pgId}` })
    expect(JSON.stringify(pgBinding.body)).not.toContain('initial-token')
    expect(
      (
        await call('PUT', `${base}/pg/${pgId}/credential`, {
          token: 'rotated-token',
        })
      ).status
    ).toBe(200)
    const [pgDeploy, pgDelete] = await Promise.all([
      deploy({
        bindings: [
          {
            type: 'PG',
            name: 'PG',
            resourceId: `ofpg:${pgId}`,
            permissionRead: true,
            permissionWrite: true,
          },
        ],
      }),
      call('DELETE', `${base}/pg/${pgId}`),
    ])
    const pgDeployWon = pgDeploy.status === 201 && pgDelete.status === 409
    const pgDeleteWon = pgDeploy.status === 400 && pgDelete.status === 200
    expect(pgDeployWon || pgDeleteWon).toBe(true)
    if (pgDeployWon) {
      // Once referenced, the catalog row stays protected until a new version no
      // longer references it; deletion itself remains catalog-only because PG is
      // an external HTTP database endpoint, not plane-owned cell storage.
      expect((await call('GET', `${base}/pg/${pgId}`)).status).toBe(200)
    }

    const pgNoCredential = await call('POST', `${base}/pg`, {
      teamId: lifecycleTeam,
      name: 'uncredentialed-pg',
      endpoint: 'https://pg.example.com/query',
      tenantSlug: 'tenant-no-credential',
    })
    expect(pgNoCredential.status).toBe(201)
    const pgNoCredentialId = pgNoCredential.body.data.pgTenant.pg_id as string
    expect(
      (
        await deploy({
          bindings: [
            {
              type: 'PG',
              name: 'PG_UNCONFIGURED',
              resourceId: `ofpg:${pgNoCredentialId}`,
              permissionRead: true,
              permissionWrite: true,
            },
          ],
        })
      ).status
    ).toBe(400)

    const otherPgTeam = `${lifecycleTeam}-other`
    expect(
      (await call('POST', '/api/v1/teams', { teamId: otherPgTeam, name: 'Other' })).status
    ).toBe(201)
    const otherPg = await call('POST', `${base}/pg`, {
      teamId: otherPgTeam,
      name: 'other-pg',
      endpoint: 'https://pg.example.com/query',
      tenantSlug: 'tenant-other',
      token: 'other-token',
    })
    expect(otherPg.status).toBe(201)
    expect(
      (
        await deploy({
          bindings: [
            {
              type: 'PG',
              name: 'PG_OTHER',
              resourceId: `ofpg:${otherPg.body.data.pgTenant.pg_id}`,
              permissionRead: true,
              permissionWrite: true,
            },
          ],
        })
      ).status
    ).toBe(400)

    // A contradictory DONE+failure DROP ack must not retire the catalog row;
    // a later DELETE is the explicit recovery path and gets a fresh op.
    const recoveryDb = await call('POST', `${base}/d1/databases`, {
      teamId: lifecycleTeam,
      name: 'recovery-db',
    })
    expect(recoveryDb.status).toBe(201)
    const recoveryDbId = recoveryDb.body.data.database.database_id as string
    const firstDrop = await call('DELETE', `${base}/d1/databases/${recoveryDbId}`)
    expect(firstDrop.status).toBe(202)
    expect(
      (await deploy({ bindings: [{ type: 'D1', name: 'DB', resourceId: recoveryDbId }] })).status
    ).toBe(400)
    await ackCellOp(firstDrop.body.data.opId, { success: false, error: 'drop failed' }, lifeCell)
    expect((await call('GET', `${base}/d1/databases/${recoveryDbId}`)).status).toBe(200)
    const retryDrop = await call('DELETE', `${base}/d1/databases/${recoveryDbId}`)
    expect(retryDrop.status).toBe(202)
    expect(retryDrop.body.data.opId).not.toBe(firstDrop.body.data.opId)
    await ackCellOp(retryDrop.body.data.opId, { success: true, dropped: true }, lifeCell)
    expect((await call('GET', `${base}/d1/databases/${recoveryDbId}`)).status).toBe(404)
  })

  it('removes PG tenant rows and credentials when cells and teams are deleted', async () => {
    const cleanupCell = `${cell}-pgcleanup`
    const cleanupTeam = `${team}-pgcleanup`
    const cleanupBase = `/api/v1/cells/${cleanupCell}`
    expect((await call('POST', '/api/v1/cells', { cellId: cleanupCell })).status).toBe(201)
    expect(
      (await call('POST', '/api/v1/teams', { teamId: cleanupTeam, name: 'PG cleanup' })).status
    ).toBe(201)
    const createPg = async () =>
      call('POST', `${cleanupBase}/pg`, {
        teamId: cleanupTeam,
        name: 'cleanup-pg',
        endpoint: 'https://pg.example.com/query',
        tenantSlug: 'cleanup-tenant',
        token: 'cleanup-token',
      })

    const first = await createPg()
    expect(first.status).toBe(201)
    const firstId = first.body.data.pgTenant.pg_id as string
    expect((await call('DELETE', `/api/v1/cells/${cleanupCell}`)).status).toBe(200)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_pg_tenants where pg_id=$1', [
          firstId,
        ])
      ).rows[0]!.n
    ).toBe(0)

    // Recreating the same cell must not resurrect the old tenant row or token.
    expect((await call('POST', '/api/v1/cells', { cellId: cleanupCell })).status).toBe(201)
    const recreatedInCell = await createPg()
    expect(recreatedInCell.status).toBe(201)
    expect(recreatedInCell.body.data.pgTenant.pg_id).toBe(firstId)
    expect(recreatedInCell.body.data.pgTenant.credentialConfigured).toBe(true)

    expect((await call('DELETE', `/api/v1/teams/${cleanupTeam}`)).status).toBe(200)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_pg_tenants where pg_id=$1', [
          firstId,
        ])
      ).rows[0]!.n
    ).toBe(0)

    // The same team id is equally reusable: the deterministic PG id is clean
    // state rather than a tombstoned credential belonging to the old team.
    expect(
      (await call('POST', '/api/v1/teams', { teamId: cleanupTeam, name: 'PG cleanup' })).status
    ).toBe(201)
    const recreatedInTeam = await createPg()
    expect(recreatedInTeam.status).toBe(201)
    expect(recreatedInTeam.body.data.pgTenant.pg_id).toBe(firstId)
    expect(
      (
        await pool.query(
          'select credential_version::int as credential_version from plane_pg_tenants where pg_id=$1 and team_id=$2',
          [firstId, cleanupTeam]
        )
      ).rows[0]?.credential_version
    ).toBe(1)

    await call('DELETE', `/api/v1/teams/${cleanupTeam}`)
    await call('DELETE', `/api/v1/cells/${cleanupCell}`)
  })
})
