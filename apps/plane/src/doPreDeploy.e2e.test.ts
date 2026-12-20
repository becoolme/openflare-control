/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Durable Object pre-deploy snapshot operations: capability gate, scoped cell
 * op handoff, two-step restore acknowledgement contract and audit. Execution
 * itself is runtime-side; these tests simulate the cell pull/ack boundary.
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

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'do-pre-deploy-e2e-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('durable object pre-deploy snapshots e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let uniqueKey = ''
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `dop-${suffix}`
  const team = `dop-team-${suffix}`
  const worker = 'api'
  const workerId = `${team}:${worker}`
  const className = 'Counter'
  const base = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/${className}`
  const internal = `/api/internal/clusters/${cell}/of/cell-ops`

  async function call(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  const setCapabilities = async (capabilities: unknown) => {
    await pool.query('update plane_cells set capabilities=$2::jsonb where cell_id=$1', [
      cell,
      JSON.stringify(capabilities),
    ])
  }
  const opRow = async (opId: string) =>
    (await pool.query('select * from plane_cell_ops where id=$1', [opId])).rows[0]
  const pullOp = async (opId: string) => {
    const pulled = await app.request(internal, { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(pulled.status).toBe(200)
    const op = ((await pulled.json()) as any).data.ops.find((x: any) => x.id === opId)
    expect(op, opId).toBeDefined()
    return op
  }
  const ack = async (acks: unknown[]) =>
    call('POST', `${internal}/ack`, { acks }, `Bearer ${TOKEN}`)
  const readOp = async (opId: string) => call('GET', `/api/v1/cells/${cell}/ops/${opId}`)

  const snapshot = {
    epoch: 7,
    seq: 42,
    manifest: `do/${'a'.repeat(64)}/7/snap-42.json`,
    files: 3,
    bytes: 4096,
    snapshotAtMs: 1_700_000_000_000,
    pinnedAtMs: 1_700_000_001_000,
    expiresAtMs: 1_700_086_401_000,
    replacedVersion: 'version-old',
    version: 'version-new',
    writesLostMs: 65_000,
    writesLostMsAtMs: 1_700_000_065_000,
  }
  const unattributedSnapshot = {
    ...snapshot,
    seq: snapshot.seq + 1,
    replacedVersion: '',
    version: '',
  }
  const confirmation = {
    confirmationRequired: true,
    writesLostMs: 65_000,
    snapshotAtMs: snapshot.snapshotAtMs,
    replacedVersion: snapshot.replacedVersion,
    version: snapshot.version,
  }
  const restored = {
    epoch: snapshot.epoch,
    seq: snapshot.seq,
    manifest: snapshot.manifest,
    writesLostMs: 65_001,
    replacedVersion: snapshot.replacedVersion,
    version: snapshot.version,
    fencedEpoch: 7,
    resumedEpoch: 8,
    backupKept: true,
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('do-pre-deploy-test-secrets-key'),
      signing: resolvePlaneSigningKey('do-pre-deploy-signing-secret-0123456789'),
      activationAckTimeoutMs: 0,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell]
    )
    await pool.query(
      'insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2) on conflict do nothing',
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)
    const created = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`,
      { className, enableSql: true }
    )
    expect(created.status).toBe(201)
    uniqueKey = created.body.data.uniqueKey
    expect(uniqueKey).toMatch(/^[0-9a-f]{64}$/)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('fails closed on a missing or false capability before minting an op', async () => {
    await setCapabilities(null)
    const missing = await call('POST', `${base}/pre-deploy-snapshots`, {})
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(missing.body.error.message).toContain('doPreDeploySnapshots')

    await setCapabilities({ doPreDeploySnapshots: false })
    const restore = await call('POST', `${base}/pre-deploy-restore`, {
      epoch: snapshot.epoch,
      seq: snapshot.seq,
    })
    expect(restore.status).toBe(409)
    expect(restore.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    const count = await pool.query(
      `select count(*)::int as n from plane_cell_ops where cell_id=$1 and kind like 'DO_PRE_DEPLOY%'`,
      [cell]
    )
    expect(count.rows[0].n).toBe(0)
    await setCapabilities({ doPreDeploySnapshots: true })
  })

  it('rejects caller-injected scope, malformed identities and unknown classes', async () => {
    for (const body of [
      { tenantId: 'other' },
      { workerId: 'other:worker' },
      { uniqueKey: '0'.repeat(64) },
    ]) {
      expect((await call('POST', `${base}/pre-deploy-snapshots`, body)).status).toBe(400)
    }
    for (const body of [
      {},
      { epoch: snapshot.epoch },
      { epoch: -1, seq: snapshot.seq },
      { epoch: snapshot.epoch, seq: 1.5 },
      { epoch: snapshot.epoch, seq: snapshot.seq, tenantId: team },
    ]) {
      expect((await call('POST', `${base}/pre-deploy-restore`, body)).status).toBe(400)
    }
    const missingWorker = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/missing/durable-object-classes/${className}/pre-deploy-snapshots`,
      {}
    )
    expect(missingWorker.status).toBe(404)
    const missingClass = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes/Missing/pre-deploy-snapshots`,
      {}
    )
    expect(missingClass.status).toBe(404)
  })

  it('enqueues a list op with server-injected scope and returns a validated snapshot list', async () => {
    const res = await app.request(`${base}/pre-deploy-snapshots`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(res.status).toBe(202)
    const accepted = (await res.json()) as any
    const opId = accepted.data.opId
    expect(accepted.data.statusUrl).toBe(`/api/v1/cells/${cell}/ops/${opId}`)
    const row = await opRow(opId)
    expect(row).toMatchObject({
      cell_id: cell,
      worker_id: workerId,
      resource_key: uniqueKey,
      kind: 'DO_PRE_DEPLOY_SNAPSHOTS',
      status: 'PENDING',
      team_id: team,
      submitter_kind: 'admin',
      submitter_id: 'master',
    })
    expect(row.payload).toEqual({ tenantId: team, workerId, uniqueKey })

    const zeroExpiry = await call('POST', `${base}/pre-deploy-snapshots`, { expiresAt: 0 })
    expect(zeroExpiry.status).toBe(202)
    const zeroExpiryRow = await opRow(zeroExpiry.body.data.opId)
    expect(new Date(zeroExpiryRow.expires_at).getTime()).toBe(0)

    const pulled = await pullOp(opId)
    expect(pulled).toMatchObject({
      id: opId,
      kind: 'DO_PRE_DEPLOY_SNAPSHOTS',
      workerId,
      resourceKey: uniqueKey,
    })
    expect(pulled.payload).toEqual({ tenantId: team, workerId, uniqueKey })

    const malformed = await ack([{ seq: pulled.seq, status: 'DONE', result: { snapshots: [{}] } }])
    expect(malformed.body.data).toMatchObject({ acked: 0, malformed: 1 })
    expect((await opRow(opId)).status).toBe('PENDING')

    const done = await ack([
      {
        seq: pulled.seq,
        status: 'DONE',
        result: { snapshots: [snapshot, unattributedSnapshot] },
      },
    ])
    expect(done.body.data).toMatchObject({ acked: 1, malformed: 0 })
    const readback = await readOp(opId)
    expect(readback.status).toBe(200)
    expect(readback.body.data.op).toMatchObject({ status: 'DONE', kind: 'DO_PRE_DEPLOY_SNAPSHOTS' })
    expect(readback.body.data.op.result.snapshots).toEqual([snapshot, unattributedSnapshot])
  })

  it('runs the restore estimate step and refuses a mismatched DONE shape', async () => {
    const res = await call('POST', `${base}/pre-deploy-restore`, {
      epoch: snapshot.epoch,
      seq: snapshot.seq,
    })
    expect(res.status).toBe(202)
    const opId = res.body.data.opId
    const row = await opRow(opId)
    expect(row.payload).toEqual({
      tenantId: team,
      workerId,
      uniqueKey,
      epoch: snapshot.epoch,
      seq: snapshot.seq,
      confirm: false,
    })

    const pulled = await pullOp(opId)
    const wrong = await ack([{ seq: pulled.seq, status: 'DONE', result: restored }])
    expect(wrong.body.data).toMatchObject({ acked: 0, malformed: 1 })
    const done = await ack([{ seq: pulled.seq, status: 'DONE', result: confirmation }])
    expect(done.body.data).toMatchObject({ acked: 1, malformed: 0 })
    const readback = await readOp(opId)
    expect(readback.body.data.op.result).toEqual(confirmation)

    const audit = await pool.query(
      `select action,resource_kind,resource_id,outcome,details from plane_audit_events
        where action='durable_object.pre_deploy_restore' and details->>'opId'=$1`,
      [opId]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0]).toMatchObject({
      resource_kind: 'durable_object',
      resource_id: `${workerId}/${className}`,
      outcome: 'success',
    })
    expect(audit.rows[0].details).toMatchObject({
      className,
      epoch: snapshot.epoch,
      seq: snapshot.seq,
      confirm: false,
    })
  })

  it('accepts only the completed-restore shape for a confirmed restore', async () => {
    const res = await call('POST', `${base}/pre-deploy-restore`, {
      epoch: snapshot.epoch,
      seq: snapshot.seq,
      confirm: true,
    })
    expect(res.status).toBe(202)
    const opId = res.body.data.opId
    expect((await opRow(opId)).payload.confirm).toBe(true)
    const pulled = await pullOp(opId)

    const wrong = await ack([{ seq: pulled.seq, status: 'DONE', result: confirmation }])
    expect(wrong.body.data).toMatchObject({ acked: 0, malformed: 1 })
    const wrongIdentity = await ack([
      {
        seq: pulled.seq,
        status: 'DONE',
        result: { ...restored, epoch: restored.epoch + 1 },
      },
    ])
    expect(wrongIdentity.body.data).toMatchObject({ acked: 0, malformed: 1 })
    const done = await ack([{ seq: pulled.seq, status: 'DONE', result: restored }])
    expect(done.body.data).toMatchObject({ acked: 1, malformed: 0 })
    const readback = await readOp(opId)
    expect(readback.body.data.op.result).toEqual(restored)

    const audit = await pool.query(
      `select details from plane_audit_events
        where action='durable_object.pre_deploy_restore' and details->>'opId'=$1`,
      [opId]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].details.confirm).toBe(true)
  })

  it('refuses a second confirmed restore while one can still be running', async () => {
    const submit = (epochOffset: number) =>
      call('POST', `${base}/pre-deploy-restore`, {
        epoch: snapshot.epoch + epochOffset,
        seq: snapshot.seq + epochOffset,
        confirm: true,
      })
    const [first, overlapping] = await Promise.all([submit(10), submit(11)])
    expect([first.status, overlapping.status].sort()).toEqual([202, 409])
    const conflict = first.status === 409 ? first : overlapping
    expect(conflict.body.error.message).toContain('already pending')
    const accepted = first.status === 202 ? first : overlapping

    const estimate = await call('POST', `${base}/pre-deploy-restore`, {
      epoch: snapshot.epoch + 10,
      seq: snapshot.seq + 10,
    })
    expect(estimate.status).toBe(202)
    const estimatePulled = await pullOp(estimate.body.data.opId)
    await ack([{ seq: estimatePulled.seq, status: 'FAILED', error: 'estimate test cleanup' }])

    const pulled = await pullOp(accepted.body.data.opId)
    const failed = await ack([{ seq: pulled.seq, status: 'FAILED', error: 'restore precondition' }])
    expect(failed.body.data).toMatchObject({ acked: 1, malformed: 0 })

    const retry = await call('POST', `${base}/pre-deploy-restore`, {
      epoch: snapshot.epoch + 11,
      seq: snapshot.seq + 11,
      confirm: true,
    })
    expect(retry.status).toBe(202)
    const retryPulled = await pullOp(retry.body.data.opId)
    await ack([{ seq: retryPulled.seq, status: 'FAILED', error: 'test cleanup' }])
  })

  it('keeps failed precondition reports truthful as FAILED ops', async () => {
    const res = await call('POST', `${base}/pre-deploy-restore`, {
      epoch: snapshot.epoch,
      seq: snapshot.seq + 1,
      confirm: true,
    })
    expect(res.status).toBe(202)
    const pulled = await pullOp(res.body.data.opId)
    const failed = await ack([
      { seq: pulled.seq, status: 'FAILED', error: 'no pinned pre-deploy snapshot at epoch/seq' },
    ])
    expect(failed.body.data).toMatchObject({ acked: 1, malformed: 0 })
    const readback = await readOp(res.body.data.opId)
    expect(readback.body.data.op).toMatchObject({
      status: 'FAILED',
      error: 'no pinned pre-deploy snapshot at epoch/seq',
    })
  })

  it('uses durable-objects scopes for submission and unified polling', async () => {
    const key = async (label: string, scopes: string[]) => {
      const res = await call('POST', '/api/v1/api-keys', { label: `${label}-${suffix}`, scopes })
      expect(res.status).toBe(201)
      return `Bearer ${res.body.data.key.token}`
    }
    const reader = await key('dop-reader', ['durable-objects:read'])
    const writer = await key('dop-writer', ['durable-objects:write'])

    expect(
      (await call('POST', `${base}/pre-deploy-restore`, { epoch: 1, seq: 1 }, reader)).status
    ).toBe(403)
    expect((await call('POST', `${base}/pre-deploy-snapshots`, {}, writer)).status).toBe(403)

    const listed = await call('POST', `${base}/pre-deploy-snapshots`, {}, reader)
    expect(listed.status).toBe(202)
    const restoredOp = await call(
      'POST',
      `${base}/pre-deploy-restore`,
      { epoch: 1, seq: 1, confirm: true },
      writer
    )
    expect(restoredOp.status).toBe(202)

    expect((await readOp(listed.body.data.opId)).status).toBe(200)
    const readerPoll = await call(
      'GET',
      `/api/v1/cells/${cell}/ops/${listed.body.data.opId}`,
      undefined,
      reader
    )
    expect(readerPoll.status).toBe(200)
    const writerPoll = await call(
      'GET',
      `/api/v1/cells/${cell}/ops/${restoredOp.body.data.opId}`,
      undefined,
      writer
    )
    expect(writerPoll.status).toBe(200)
    const crossPoll = await call(
      'GET',
      `/api/v1/cells/${cell}/ops/${restoredOp.body.data.opId}`,
      undefined,
      reader
    )
    expect(crossPoll.status).toBe(403)
  })
})
