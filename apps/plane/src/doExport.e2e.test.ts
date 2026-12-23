/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Durable Object export: capability gate, class/id validation, team
 * admission limits, cell op handoff (the plane derives the stem), artifact
 * upload through the shared transfer channel, strict DONE acknowledgement
 * validation, signed download, audit and the artifact TTL. Execution is
 * runtime-side; these tests simulate the cell pull/upload/ack boundary.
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
import {
  D1_TRANSFER_BYTES_HEADER,
  D1_TRANSFER_SHA256_HEADER,
  MemoryD1TransferArtifactStore,
} from './d1TransferArtifacts.js'
import { durableObjectIdFromName, expireDoExportArtifacts } from './doExport.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'do-export-e2e-token'
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('durable object export e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let uniqueKey = ''
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `doe-${suffix}`
  const team = `doe-team-${suffix}`
  const worker = 'api'
  const workerId = `${team}:${worker}`
  const className = 'Room'
  const kvClass = 'Cache'
  const classes = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-object-classes`
  const exportsPath = (cls = className) =>
    `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/durable-objects/${cls}/exports`
  const internal = `/api/internal/clusters/${cell}/of/cell-ops`

  async function call(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as any) : null,
    }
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
  const ack = async (acks: unknown[]) => call('POST', `${internal}/ack`, { acks })
  const upload = async (opId: string, bytes: Uint8Array) =>
    app.request(`/api/internal/clusters/${cell}/of/d1-transfer-artifacts/${opId}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/octet-stream',
        [D1_TRANSFER_SHA256_HEADER]: sha256(bytes),
        [D1_TRANSFER_BYTES_HEADER]: String(bytes.byteLength),
      },
      body: bytes.slice().buffer as ArrayBuffer,
    })
  const finishOp = async (opId: string) => {
    const pulled = await pullOp(opId)
    await ack([{ seq: pulled.seq, status: 'FAILED', error: 'test cleanup' }])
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
      secrets: createSecretsCipher('do-export-test-secrets-key'),
      signing: resolvePlaneSigningKey('do-export-signing-secret-0123456789'),
      d1TransferArtifactStore: new MemoryD1TransferArtifactStore(),
      activationAckTimeoutMs: 0,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell]
    )
    await pool.query(
      'insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2) on conflict do nothing',
      [cell, sha256(TOKEN)]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    expect(
      (await call('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })).status
    ).toBe(201)
    const created = await call('POST', classes, { className, enableSql: true })
    expect(created.status).toBe(201)
    uniqueKey = created.body.data.uniqueKey
    expect((await call('POST', classes, { className: kvClass, enableSql: false })).status).toBe(201)
  })

  afterAll(async () => {
    await pool?.end()
  })

  it('refuses cells without the doExport capability', async () => {
    await setCapabilities({})
    const res = await call('POST', exportsPath(), { name: 'lobby' })
    expect(res.status).toBe(409)
    await setCapabilities({ doExport: true })
  })

  it('validates the selector, the class and its storage kind', async () => {
    expect((await call('POST', exportsPath(), {})).status).toBe(400)
    expect((await call('POST', exportsPath(), { name: 'a', id: 'b' })).status).toBe(400)
    expect((await call('POST', exportsPath(), { name: 'a', stem: 'b' })).status).toBe(400)
    expect((await call('POST', exportsPath('Missing'), { name: 'a' })).status).toBe(404)
    const kv = await call('POST', exportsPath(kvClass), { name: 'a' })
    expect(kv.status).toBe(403)
    expect(kv.body.error.code).toBe('OF_DO_EXPORT_UNSUPPORTED')
    const foreign = durableObjectIdFromName('f'.repeat(64), 'lobby')
    const bad = await call('POST', exportsPath(), { id: foreign })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('OF_DO_EXPORT_INVALID_ID')
  })

  it('mints a DO_EXPORT op, verifies upload and ack, and serves a signed ZIP', async () => {
    const res = await call('POST', exportsPath(), { name: 'lobby' })
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    const opId = res.body.data.opId as string
    const stem = durableObjectIdFromName(uniqueKey, 'lobby')
    const row = await opRow(opId)
    expect(row).toMatchObject({
      kind: 'DO_EXPORT',
      status: 'PENDING',
      worker_id: workerId,
      resource_key: uniqueKey,
      team_id: team,
    })
    expect(row.payload).toEqual({ workerId, classKey: uniqueKey, stem })
    expect(row.expires_at).not.toBeNull()
    expect(JSON.stringify(row.payload)).not.toContain('lobby')

    const audit = await pool.query(
      `select details from plane_audit_events where action='durable_object.export' and team_id=$1`,
      [team]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].details).toMatchObject({ opId, className, target: 'name', stem })
    expect(JSON.stringify(audit.rows[0].details)).not.toContain('lobby')

    const pulled = await pullOp(opId)
    expect(pulled.kind).toBe('DO_EXPORT')

    // No download before DONE.
    expect((await call('POST', `${exportsPath()}/${opId}/download-url`, {})).status).toBe(404)

    const zip = new TextEncoder().encode('PK\u0003\u0004 fake zip bytes')
    const uploaded = await upload(opId, zip)
    expect(uploaded.status, await uploaded.clone().text()).toBe(200)

    const result = {
      bytes: zip.byteLength,
      sha256: sha256(zip),
      incomplete: false,
      stop: 'latest',
      snapshot: { epoch: 2, seq: 5 },
      replayedThroughLsn: 12,
      artifactRef: { kind: 'plane-d1-transfer-artifact', opId },
    }
    const wrongDigest = await ack([
      { seq: pulled.seq, status: 'DONE', result: { ...result, sha256: 'b'.repeat(64) } },
    ])
    expect(wrongDigest.body.data.acked).toBe(0)
    expect((await opRow(opId)).status).toBe('PENDING')
    const malformed = await ack([
      { seq: pulled.seq, status: 'DONE', result: { ...result, incomplete: undefined } },
    ])
    expect(malformed.body.data).toMatchObject({ acked: 0, malformed: 1 })
    const done = await ack([{ seq: pulled.seq, status: 'DONE', result }])
    expect(done.body.data).toMatchObject({ acked: 1, malformed: 0 })

    const minted = await call('POST', `${exportsPath()}/${opId}/download-url`, {})
    expect(minted.status, JSON.stringify(minted.body)).toBe(200)
    const path = minted.body.data.path as string
    expect(path.startsWith('/api/d1-transfer-download/')).toBe(true)
    const dl = await app.request(path)
    expect(dl.status).toBe(200)
    expect(dl.headers.get('content-type')).toBe('application/zip')
    expect(dl.headers.get(D1_TRANSFER_SHA256_HEADER)).toBe(sha256(zip))
    expect(sha256(new Uint8Array(await dl.arrayBuffer()))).toBe(sha256(zip))
    const downloadAudit = await pool.query(
      `select details from plane_audit_events
        where action='durable_object.export_download' and team_id=$1`,
      [team]
    )
    expect(downloadAudit.rows[0]?.details).toMatchObject({ opId, incomplete: false })

    // Another class of the same worker cannot mint for this op.
    expect((await call('POST', `${exportsPath(kvClass)}/${opId}/download-url`, {})).status).toBe(
      404
    )

    // Past the TTL the URL stops working and the retention sweep drops the row.
    await pool.query(
      `update plane_d1_transfer_artifacts set created_at = now() - interval '2 hours'
        where op_id=$1`,
      [opId]
    )
    expect((await app.request(path)).status).toBe(404)
    expect((await call('POST', `${exportsPath()}/${opId}/download-url`, {})).status).toBe(404)
    expect(await expireDoExportArtifacts(pool)).toBeGreaterThanOrEqual(1)
    const left = await pool.query('select 1 from plane_d1_transfer_artifacts where op_id=$1', [
      opId,
    ])
    expect(left.rows).toHaveLength(0)
  })

  it('accepts canonical ids and enforces per-team admission limits', async () => {
    const id = durableObjectIdFromName(uniqueKey, 'room alpha')
    const first = await call('POST', exportsPath(), { id })
    expect(first.status).toBe(202)
    expect((await opRow(first.body.data.opId)).payload.stem).toBe(id)
    const second = await call('POST', exportsPath(), { name: 'b' })
    expect(second.status).toBe(202)
    const third = await call('POST', exportsPath(), { name: 'c' })
    expect(third.status).toBe(429)
    expect(third.body.error.code).toBe('OF_RATE_LIMITED')
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0)
    await finishOp(first.body.data.opId)
    await finishOp(second.body.data.opId)

    // Rolling window: 10 submissions per minute per team, in flight or not.
    const window = await pool.query(
      `select count(*)::int as n from plane_cell_ops
        where team_id=$1 and kind='DO_EXPORT' and created_at > now() - interval '1 minute'`,
      [team]
    )
    let submitted = window.rows[0].n as number
    while (submitted < 10) {
      const res = await call('POST', exportsPath(), { name: `w${submitted}` })
      expect(res.status, JSON.stringify(res.body)).toBe(202)
      await finishOp(res.body.data.opId)
      submitted += 1
    }
    const limited = await call('POST', exportsPath(), { name: 'over' })
    expect(limited.status).toBe(429)
    const retryAfter = Number(limited.headers.get('retry-after'))
    expect(retryAfter).toBeGreaterThan(0)
    expect(retryAfter).toBeLessThanOrEqual(60)
  })

  it('requires the durable-objects write scope', async () => {
    await pool.query(
      `update plane_cell_ops set created_at = now() - interval '2 minutes'
        where team_id=$1 and kind='DO_EXPORT'`,
      [team]
    )
    const key = async (label: string, scopes: string[]) => {
      const res = await call('POST', '/api/v1/api-keys', { label: `${label}-${suffix}`, scopes })
      expect(res.status).toBe(201)
      return `Bearer ${res.body.data.key.token}`
    }
    const reader = await key('doe-reader', ['durable-objects:read'])
    const writer = await key('doe-writer', ['durable-objects:write'])
    expect((await call('POST', exportsPath(), { name: 'x' }, reader)).status).toBe(403)
    const ok = await call('POST', exportsPath(), { name: 'x' }, writer)
    expect(ok.status, JSON.stringify(ok.body)).toBe(202)
    expect(
      (await call('GET', `/api/v1/cells/${cell}/ops/${ok.body.data.opId}`, undefined, writer))
        .status
    ).toBe(200)
    expect(
      (await call('POST', `${exportsPath()}/${ok.body.data.opId}/download-url`, {}, reader)).status
    ).toBe(403)
    await finishOp(ok.body.data.opId)
  })
})
