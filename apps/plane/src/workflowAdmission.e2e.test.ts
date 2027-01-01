/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * Queued Workflow admission coverage: declaration intake bounds, capability
 * fail-closed publication, signed declaration fields, observed queued status
 * and typed engine errors through the unified operation read.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { createWorkflowInput } from './admin/services/workflows.js'
import { mapOp, opErrorCode } from './admin/context.js'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

describe('workflow admission input validation', () => {
  const base = { name: 'order-flow', className: 'OrderFlow' }

  it('accepts absent, reject and queue admission with runtime bounds', () => {
    expect(createWorkflowInput.safeParse(base).success).toBe(true)
    expect(
      createWorkflowInput.parse({
        ...base,
        admissionMode: 'queue',
        queueDepthLimit: 100_000,
      })
    ).toMatchObject({ admissionMode: 'queue', queueDepthLimit: 100_000 })
    expect(
      createWorkflowInput.parse({ ...base, admissionMode: 'reject', queueDepthLimit: 1 })
    ).toMatchObject({ admissionMode: 'reject', queueDepthLimit: 1 })
  })

  it('rejects unknown modes, wrong types and out-of-range queue depths', () => {
    for (const bad of [
      { admissionMode: 'queued' },
      { admissionMode: 'REJECT' },
      { admissionMode: 1 },
      { queueDepthLimit: 0 },
      { queueDepthLimit: -1 },
      { queueDepthLimit: 100_001 },
      { queueDepthLimit: 1.5 },
      { queueDepthLimit: '250' },
    ]) {
      expect(createWorkflowInput.safeParse({ ...base, ...bad }).success, JSON.stringify(bad)).toBe(
        false
      )
    }
  })

  it('extracts typed engine error codes without promoting ordinary prose', () => {
    expect(opErrorCode('engine: (workflow.queue_full) Workflow admission queue is full')).toBe(
      'workflow.queue_full'
    )
    expect(
      opErrorCode('engine: (workflow.concurrency_limit) Workflow concurrency limit reached')
    ).toBe('workflow.concurrency_limit')
    expect(opErrorCode('engine: instance.not_found')).toBe('instance.not_found')
    expect(opErrorCode('no pod available')).toBeNull()
    expect(opErrorCode('timeout')).toBeNull()
    expect(opErrorCode(null)).toBeNull()
  })

  it('maps the typed code onto the public operation record', () => {
    const base = {
      id: 'op-1',
      seq: 7,
      kind: 'WF_CREATE',
      status: 'FAILED',
      result: null,
      error: 'engine: (workflow.queue_full) Workflow admission queue is full',
      worker_id: 'team:worker',
      resource_key: 'order-flow',
      database_id: null,
      expires_at: null,
      created_at: new Date('2026-01-01T00:00:00Z'),
    }
    expect(mapOp(base)).toMatchObject({
      status: 'FAILED',
      error: 'engine: (workflow.queue_full) Workflow admission queue is full',
      errorCode: 'workflow.queue_full',
    })
    expect(mapOp({ ...base, status: 'DONE', error: null })).toMatchObject({
      error: null,
      errorCode: null,
    })
    expect(mapOp({ ...base, error: 'cell failed without a code' }).errorCode).toBeNull()
  })
})

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'workflow-admission-e2e-token'
const TEST_SECRETS_CIPHER = createSecretsCipher('workflow-admission-cipher-key-0001')

maybe('queued workflow admission through the plane API', () => {
  let pool: Pool
  let store: ReturnType<typeof createPlaneStore>
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `wfadm-${suffix}`
  const team = `team-${suffix}`
  const worker = 'api'
  const workerId = `${team}:${worker}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  const caps = (admission = true) => ({
    cron: true,
    assets: true,
    d1: true,
    queue: true,
    workflows: true,
    ...(admission ? { workflowsQueueAdmission: true } : {}),
    kv: true,
    r2: true,
  })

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
      signing: resolvePlaneSigningKey('workflow-admission-signing-0123456789abcdef'),
      activationAckTimeoutMs: 0,
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: 'Workflow' })).status).toBe(
      201
    )
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)
    // Only workers with an active version are published to the cell.
    const versionId = `wfadm-version-${suffix}`
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
         values ($1,$2,$3,$4,$5)`,
      [
        versionId,
        workerId,
        '0'.repeat(64),
        '1'.repeat(64),
        {
          versionId,
          bundleSha256: '0'.repeat(64),
          compatibilityDate: '2026-01-01',
          compatibilityFlags: [],
          bindings: [],
          crons: [],
          queueConsumers: [],
          quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
        },
      ]
    )
    await pool.query('update plane_workers set active_version_id=$1 where id=$2', [
      versionId,
      workerId,
    ])
  })

  afterAll(async () => {
    await pool.end()
  })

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

  async function ackOp(
    opId: string,
    ack: { status: 'DONE' | 'FAILED'; result?: Record<string, unknown>; error?: string }
  ) {
    const listed = await call('GET', `/api/v1/cells/${cell}/cell-ops`)
    const op = (listed.body.data.ops as { id: string; seq: number }[]).find((o) => o.id === opId)
    expect(op).toBeTruthy()
    const res = await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [{ seq: op!.seq, ...ack }],
    })
    expect(res.body.data.acked).toBe(1)
  }

  it('stores, publishes, gates, lists and reports queued workflows', async () => {
    const wfPath = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/workflows`
    await store.recordCellCapabilities(cell, caps(false))
    const refused = await call('POST', wfPath, {
      name: 'order-flow',
      className: 'OrderFlow',
      binding: 'ORDER_FLOW',
      concurrencyLimit: 1,
      admissionMode: 'queue',
      queueDepthLimit: 250,
    })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(refused.body.error.message).toContain('workflowsQueueAdmission')

    await store.recordCellCapabilities(cell, caps(true))
    const created = await call('POST', wfPath, {
      name: 'order-flow',
      className: 'OrderFlow',
      binding: 'ORDER_FLOW',
      concurrencyLimit: 1,
      admissionMode: 'queue',
      queueDepthLimit: 250,
    })
    expect(created.status).toBe(201)
    expect(created.body.data.workflow).toMatchObject({
      admission_mode: 'queue',
      queue_depth_limit: 250,
    })
    const etag = '"' + created.body.data.workflow.config_etag + '"'

    const listed = await call('GET', wfPath)
    expect(listed.body.data.workflows[0]).toMatchObject({
      admission_mode: 'queue',
      queue_depth_limit: 250,
    })
    const catalog = await call('GET', `/api/v1/cells/${cell}/services?teamId=${team}`)
    expect(catalog.body.data.workflows[0]).toMatchObject({
      admissionMode: 'queue',
      queueDepthLimit: 250,
    })

    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    const envelope = (await desired.json()) as any
    const served = envelope.payload.tenants
      .flatMap((tenant: any) => tenant.workers)
      .find((candidate: any) => candidate.workerId === workerId)
    expect(served.workflows[0]).toMatchObject({
      name: 'order-flow',
      concurrencyLimit: 1,
      admissionMode: 'queue',
      queueDepthLimit: 250,
    })

    const queued = await call('POST', `${wfPath}/order-flow/ops`, {
      kind: 'WF_CREATE',
      instanceId: 'i-queued',
    })
    expect(queued.status).toBe(202)
    await ackOp(queued.body.data.opId, {
      status: 'DONE',
      result: { instanceId: 'i-queued', status: 'queued' },
    })
    const instances = await call('GET', `${wfPath}/order-flow/instances?status=queued`)
    expect(instances.body.data.instances).toEqual([
      expect.objectContaining({ id: 'i-queued', status: 'queued' }),
    ])

    const full = await call('POST', `${wfPath}/order-flow/ops`, {
      kind: 'WF_CREATE',
      instanceId: 'i-full',
    })
    expect(full.status).toBe(202)
    await ackOp(full.body.data.opId, {
      status: 'FAILED',
      error: 'engine: (workflow.queue_full) Workflow admission queue is full',
    })
    const failed = await call('GET', `/api/v1/cells/${cell}/ops/${full.body.data.opId}`)
    expect(failed.body.data.op).toMatchObject({
      status: 'FAILED',
      errorCode: 'workflow.queue_full',
    })
    const opList = await call('GET', `${wfPath}/order-flow/ops`)
    expect(opList.body.data.ops[0]).toMatchObject({ errorCode: 'workflow.queue_full' })

    for (const bad of [
      { admissionMode: 'sometimes' },
      { queueDepthLimit: 0 },
      { queueDepthLimit: 100_001 },
      { queueDepthLimit: '250' },
    ]) {
      expect(
        (
          await call('POST', wfPath, {
            name: 'order-flow',
            className: 'OrderFlow',
            binding: 'ORDER_FLOW',
            ...bad,
          })
        ).status
      ).toBe(400)
    }

    const updated = await call(
      'POST',
      wfPath,
      {
        name: 'order-flow',
        className: 'OrderFlow',
        binding: 'ORDER_FLOW',
        concurrencyLimit: 1,
        admissionMode: 'queue',
        queueDepthLimit: 10,
      },
      { ...json, 'if-match': etag }
    )
    expect(updated.status).toBe(201)
    expect(updated.body.data.workflow).toMatchObject({
      admission_mode: 'queue',
      queue_depth_limit: 10,
    })

    // Capability loss fails every publication closed.
    await store.recordCellCapabilities(cell, caps(false))
    const blockedPublish = await call('POST', `/api/v1/cells/${cell}/publish`, {
      cause: 'WORKFLOW',
    })
    expect(blockedPublish.status).toBe(409)
    expect(blockedPublish.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(blockedPublish.body.error.message).toContain('workflowsQueueAdmission')
    await store.recordCellCapabilities(cell, caps(true))
    const publish = await call('POST', `/api/v1/cells/${cell}/publish`, { cause: 'WORKFLOW' })
    expect(publish.status).toBe(201)
  })
})
