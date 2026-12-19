/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Version activation waits for a bounded cell ACK window and reports the
 * cell's verdict truthfully: APPLIED is a confirmed activation, a rejected
 * publication (or a tenant failure targeting the Worker) fails the request,
 * and an unresolved wait returns a pointer instead of claiming success.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { bundleKeyFor, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'worker-activation-ack-token'
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key: key ?? bundleKeyFor(digest), sha256: digest }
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
  async has(key: string) {
    return this.objects.has(key.slice(key.lastIndexOf('/') + 1))
  }
}

maybe('worker activation acknowledgement e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `act-${suffix}`
  const team = `team-${suffix}`
  const worker = 'edge'
  const id = `${team}:${worker}`
  const base = `/api/v1/cells/${cell}`
  const workerPath = `${base}/teams/${team}/workers/${worker}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing: resolvePlaneSigningKey('worker-activation-ack-signing-0123456789abcdef'),
      secrets: createSecretsCipher('worker-activation-ack-secrets-key-0001'),
      activationAckTimeoutMs: 500,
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

  async function uploadBundle(label: string) {
    const bytes = new TextEncoder().encode(
      `export default { fetch: () => new Response(${JSON.stringify(label)}) }`
    )
    const digest = sha256(bytes)
    const uploaded = await app.request(`${base}/bundles/${digest}`, {
      method: 'PUT',
      headers: auth,
      body: bytes,
    })
    expect(uploaded.status).toBe(201)
    return { digest, bytes }
  }

  async function createVersion(versionId: string, label: string) {
    const bundle = await uploadBundle(label)
    const created = await call('POST', `${workerPath}/versions`, {
      versionId,
      bundleSha256: bundle.digest,
      bundleBytes: bundle.bytes.byteLength,
      compatibilityDate: '2025-01-01',
      vars: {},
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
  }

  async function latestActivationPublication(
    versionId: string,
    afterRevision = 0
  ): Promise<{
    revision: number
    payload_digest: string
    envelope_digest: string
  }> {
    const deadline = Date.now() + 2_000
    for (;;) {
      const { rows } = await pool.query(
        `select revision::int as revision, payload_digest, envelope_digest
           from plane_publications
          where cell_id=$1 and version_id=$2 and cause='ACTIVATE' and revision>$3
          order by revision desc limit 1`,
        [cell, versionId, afterRevision]
      )
      if (rows[0]) return rows[0]
      if (Date.now() >= deadline) throw new Error('activation publication was not recorded')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  async function currentMaxRevision(): Promise<number> {
    const { rows } = await pool.query(
      'select coalesce(max(revision),0)::int as revision from plane_publications where cell_id=$1',
      [cell]
    )
    return Number(rows[0]?.revision ?? 0)
  }

  async function ack(
    publication: { revision: number; payload_digest: string; envelope_digest: string },
    body: Record<string, unknown>
  ) {
    return call('POST', `/api/internal/clusters/${cell}/of/desired/ack`, {
      revision: publication.revision,
      payloadDigest: publication.payload_digest,
      envelopeDigest: publication.envelope_digest,
      fenceRevision: publication.revision,
      ...body,
    })
  }

  it('waits for a fast ACK, confirms APPLIED, and supports rollback in the same call path', async () => {
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'Ack' })).status).toBe(201)
    expect((await call('POST', `${base}/workers`, { teamId: team, name: worker })).status).toBe(201)
    await createVersion(`v1-${suffix}`, 'v1')
    await createVersion(`v2-${suffix}`, 'v2')

    const activate = async (versionId: string) => {
      const before = await currentMaxRevision()
      const pending = call('POST', `${workerPath}/versions/${versionId}/activate`, {})
      const publication = await latestActivationPublication(versionId, before)
      const acked = await ack(publication, { status: 'APPLIED' })
      expect(acked.status, JSON.stringify(acked.body)).toBe(200)
      return pending
    }

    const v1 = await activate(`v1-${suffix}`)
    expect(v1.status, JSON.stringify(v1.body)).toBe(200)
    expect(v1.body.data).toMatchObject({
      workerId: id,
      versionId: `v1-${suffix}`,
      activated: true,
      publication: {
        revision: v1.body.data.revision,
        ackStatus: 'APPLIED',
        ackReason: null,
        ackTenantFailures: [],
      },
    })
    expect(v1.body.data.deploymentState).toEqual({
      revision: v1.body.data.revision,
      path: `${workerPath}/deployment-state?revision=${v1.body.data.revision}`,
    })

    const v2 = await activate(`v2-${suffix}`)
    expect(v2.status, JSON.stringify(v2.body)).toBe(200)
    expect(v2.body.data).toMatchObject({ versionId: `v2-${suffix}`, activated: true })

    const rollback = await activate(`v1-${suffix}`)
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
    expect(rollback.body.data).toMatchObject({
      versionId: `v1-${suffix}`,
      activated: true,
      publication: { ackStatus: 'APPLIED' },
    })
  })

  it('reports a rejected activation instead of activated:true', async () => {
    const versionId = `bad-${suffix}`
    await createVersion(versionId, 'bad')
    const before = await currentMaxRevision()
    const pending = call('POST', `${workerPath}/versions/${versionId}/activate`, {})
    const publication = await latestActivationPublication(versionId, before)
    const acked = await ack(publication, {
      status: 'PARTIAL',
      reason: 'tenant-failed',
      tenantFailures: [
        {
          tenant: team,
          code: 'bundle-unavailable',
          detail: 'artifact: artifact digest mismatch',
        },
      ],
    })
    expect(acked.status, JSON.stringify(acked.body)).toBe(200)
    const rejected = await pending
    expect(rejected.status).toBe(409)
    expect(rejected.body.error.code).toBe('OF_ACTIVATION_REJECTED')
    expect(rejected.body.error.message).toContain('bundle-unavailable')
    expect(rejected.body.error.message).toContain('artifact: artifact digest mismatch')
    expect(rejected.body.error.message).toContain(`revision ${publication.revision}`)

    const pointer = await call(
      'GET',
      `${workerPath}/deployment-state?revision=${publication.revision}`
    )
    expect(pointer.status).toBe(200)
    expect(pointer.body.data.publication).toMatchObject({
      revision: publication.revision,
      ackStatus: 'PARTIAL',
      ackReason: 'tenant-failed',
      ackTenantFailures: [
        {
          tenant: team,
          code: 'bundle-unavailable',
          detail: 'artifact: artifact digest mismatch',
        },
      ],
    })
  })

  it('waits through a rollout PARTIAL and ignores failures of other tenants', async () => {
    const versionId = `rolling-${suffix}`
    await createVersion(versionId, 'rolling')
    const before = await currentMaxRevision()
    const pending = call('POST', `${workerPath}/versions/${versionId}/activate`, {})
    const publication = await latestActivationPublication(versionId, before)
    const rolling = await ack(publication, {
      status: 'PARTIAL',
      reason: 'pods-not-applied:pod-0',
      tenantFailures: [{ tenant: team, code: 'bundle-unavailable' }],
    })
    expect(rolling.status, JSON.stringify(rolling.body)).toBe(200)
    const settled = await ack(publication, {
      status: 'PARTIAL',
      reason: 'tenant-failed',
      tenantFailures: [{ tenant: `other-${suffix}`, code: 'bundle-unavailable' }],
    })
    expect(settled.status, JSON.stringify(settled.body)).toBe(200)
    const activated = await pending
    expect(activated.status, JSON.stringify(activated.body)).toBe(200)
    expect(activated.body.data).toMatchObject({
      activated: true,
      publication: { ackStatus: 'PARTIAL', ackTenantFailures: [] },
    })
  })

  it('returns a bounded pending pointer and exposes later rejection evidence', async () => {
    const versionId = `slow-${suffix}`
    await createVersion(versionId, 'slow')
    const before = await currentMaxRevision()
    const started = Date.now()
    const pending = await call('POST', `${workerPath}/versions/${versionId}/activate`, {})
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(pending.status, JSON.stringify(pending.body)).toBe(202)
    expect(pending.body.data).toMatchObject({
      workerId: id,
      versionId,
      activated: false,
      publication: {
        revision: pending.body.data.revision,
        ackStatus: 'PENDING',
        ackTenantFailures: [],
      },
    })
    const revision = pending.body.data.revision as number
    expect(pending.body.data.deploymentState).toEqual({
      revision,
      path: `${workerPath}/deployment-state?revision=${revision}`,
    })

    const publication = await latestActivationPublication(versionId, before)
    expect(publication.revision).toBe(revision)
    const acked = await ack(publication, {
      status: 'PARTIAL',
      reason: 'tenant-failed',
      tenantFailures: [
        {
          tenant: team,
          code: 'bundle-unavailable',
          detail: 'artifact: artifact digest mismatch',
        },
      ],
    })
    expect(acked.status, JSON.stringify(acked.body)).toBe(200)
    const pointer = await call('GET', `${workerPath}/deployment-state?revision=${revision}`)
    expect(pointer.body.data.publication).toMatchObject({
      revision,
      ackStatus: 'PARTIAL',
      ackReason: 'tenant-failed',
      ackTenantFailures: [
        {
          tenant: team,
          code: 'bundle-unavailable',
          detail: 'artifact: artifact digest mismatch',
        },
      ],
    })
  })
})
