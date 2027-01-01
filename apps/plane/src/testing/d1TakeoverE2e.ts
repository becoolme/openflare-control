/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in the d1 takeover e2e suites */
/**
 * Shared fixture for the D1 database takeover e2e suites: one plane app over a
 * real Postgres, a LOST source cell, a takeover target and the guard cells,
 * plus helpers that drive the public API and simulate cell ACKs over the real
 * internal endpoints. Call {@link useD1TakeoverHarness} inside a describe
 * block; it registers the suite's lifecycle hooks.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, describe, expect } from 'vitest'
import { Pool } from 'pg'
import {
  OF_CELL_CAPABILITY_KEYS,
  type BundleStore,
  type SnapshotSigningContext,
} from 'openflare-control'
import { createApp } from '../routes.js'
import { createPlaneStore } from '../store.js'
import { resolvePlaneSigningKey } from '../signing.js'
import { createSecretsCipher } from '../secretsCipher.js'
import { testMetricsStore } from '../metrics/testing.js'

const url = process.env.DATABASE_URL
export const d1TakeoverDescribe = url ? describe : describe.skip
const TOKEN = 'd1-takeover-e2e-token-0123456789abcdef'
export const WRITER_ADDR = 'http://target-d1-writer:8082'
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

class MemoryBundles implements BundleStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, body: Uint8Array) {
    const digest = sha256(body)
    this.objects.set(key.slice(key.lastIndexOf('/') + 1), body)
    return { key, sha256: digest }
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

export const ALL_CAPS: Record<string, boolean> = Object.fromEntries(
  OF_CELL_CAPABILITY_KEYS.map((key) => [key, true])
)
export const STORE_A = 'a'.repeat(64)
const STORE_B = 'b'.repeat(64)

export function useD1TakeoverHarness() {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let signing: SnapshotSigningContext
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const team = `d1t-team-${suffix}`
  const lost = `d1t-lost-${suffix}`
  const target = `d1t-tgt-${suffix}`
  const otherStore = `d1t-oth-${suffix}`
  const noCap = `d1t-nocap-${suffix}`
  const live = `d1t-live-${suffix}`
  const auth = { authorization: `Bearer ${TOKEN}` }
  const json = { ...auth, 'content-type': 'application/json' }

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function provisionCell(cellId: string, capabilities: unknown, status = 'ACTIVE') {
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities, status)
       values ($1,$1,$2::jsonb,$3)`,
      [cellId, JSON.stringify(capabilities), status]
    )
    await pool.query(`insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)`, [
      cellId,
      sha256(TOKEN),
    ])
  }

  const dbBase = (cellId: string) => `/api/v1/cells/${cellId}/d1/databases`

  async function createDatabase(cellId: string, name: string): Promise<string> {
    const created = await call('POST', dbBase(cellId), { teamId: team, name })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    return created.body.data.database.database_id as string
  }

  async function markLost(cellId: string) {
    await pool.query(`update plane_cells set status='LOST' where cell_id=$1`, [cellId])
  }

  async function takeover(
    sourceCell: string,
    databaseId: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = json
  ) {
    return call('POST', `${dbBase(sourceCell)}/${databaseId}/takeover`, body, headers)
  }

  async function status(takeoverId: string, headers: Record<string, string> = json) {
    return call('GET', `/api/v1/d1-takeovers/${takeoverId}`, undefined, headers)
  }

  async function takeoverOp(databaseId: string, cellId = target) {
    const { rows } = await pool.query(
      `select id, seq, cell_id, kind, payload, status, expires_at, takeover_id, delivered_at
         from plane_d1_ops
        where database_id=$1 and cell_id=$2 and kind='TAKEOVER'
        order by seq desc limit 1`,
      [databaseId, cellId]
    )
    return rows[0]
  }

  async function pullOp(cellId: string, opId: string) {
    const res = await call('GET', `/api/internal/clusters/${cellId}/of/d1-ops`, undefined, auth)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    return res.body.data.ops.find((op: any) => op.id === opId)
  }

  async function ackOp(
    cellId: string,
    seq: number,
    ack: { status: string; result?: unknown; error?: string }
  ) {
    const res = await call('POST', `/api/internal/clusters/${cellId}/of/d1-ops/ack`, {
      acks: [{ seq, ...ack }],
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    return res.body.data
  }

  async function takeoverRow(takeoverId: string) {
    const { rows } = await pool.query(
      `select state, op_id, op_attempt, error_code, error_message
         from plane_d1_takeovers where takeover_id=$1`,
      [takeoverId]
    )
    return rows[0]
  }

  async function takeoverOps(databaseId: string, cellId = target) {
    const { rows } = await pool.query(
      `select id, seq, cell_id, kind, payload, status, error, expires_at, takeover_id, delivered_at
         from plane_d1_ops
        where database_id=$1 and cell_id=$2 and kind='TAKEOVER'
        order by seq`,
      [databaseId, cellId]
    )
    return rows
  }

  async function databaseRow(databaseId: string) {
    const { rows } = await pool.query(
      `select cluster_id, writer_epoch, writer_addr, writer_lsn, writer_updated_at
         from plane_d1_databases where database_id=$1`,
      [databaseId]
    )
    return rows[0]
  }

  async function publicationCount(cellId: string) {
    const { rows } = await pool.query(
      'select count(*)::int as n from plane_publications where cell_id=$1',
      [cellId]
    )
    return Number(rows[0].n)
  }

  async function latestPublication(cellId: string) {
    const { rows } = await pool.query(
      `select revision, cause, envelope, payload_digest, envelope_digest
         from plane_publications where cell_id=$1 order by revision desc limit 1`,
      [cellId]
    )
    return rows[0] as
      | {
          revision: string | number
          cause: string
          envelope: any
          payload_digest: string
          envelope_digest: string
        }
      | undefined
  }

  function desiredWorker(envelope: any, workerId: string): any | null {
    for (const tenant of envelope?.payload?.tenants ?? []) {
      for (const worker of tenant.workers ?? []) {
        if (worker.workerId === workerId) return worker
      }
    }
    return null
  }

  function conflictDatabaseId(seed: string): string {
    return sha256(`conflict:${seed}`).slice(0, 26)
  }

  async function startPending(databaseId: string, key: string, reason?: string) {
    const started = await takeover(lost, databaseId, {
      targetCellId: target,
      callerKey: key,
      ...(reason ? { reason } : {}),
    })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    expect(started.body.data).toMatchObject({
      databaseId,
      sourceCellId: lost,
      targetCellId: target,
      state: 'PENDING',
      epoch: null,
      lsn: null,
      errorCode: null,
      errorMessage: null,
    })
    return started.body.data
  }

  async function deployD1Worker(cellId: string, name: string, databaseId: string) {
    const created = await call('POST', `/api/v1/cells/${cellId}/workers`, { teamId: team, name })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const bytes = new TextEncoder().encode(
      `export default { fetch: () => new Response('${name}') }`
    )
    const digest = sha256(bytes)
    const uploaded = await app.request(`/api/v1/cells/${cellId}/bundles/${digest}`, {
      method: 'PUT',
      headers: auth,
      body: bytes,
    })
    expect(uploaded.status).toBe(201)
    const deployed = await call(
      'POST',
      `/api/v1/cells/${cellId}/teams/${team}/workers/${name}/deploy`,
      {
        versionId: `v-${name}-${suffix}`,
        bundleSha256: digest,
        bundleBytes: bytes.byteLength,
        compatibilityDate: '2025-01-01',
        vars: {},
        bindings: [
          {
            name: 'DB',
            type: 'D1',
            resourceId: databaseId,
            permissionRead: true,
            permissionWrite: true,
          },
        ],
        crons: [],
        activate: true,
        publish: true,
      }
    )
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
  }

  async function ackPublication(cellId: string, publication: any) {
    const acked = await call('POST', `/api/internal/clusters/${cellId}/of/desired/ack`, {
      revision: Number(publication.revision),
      payloadDigest: publication.payload_digest,
      envelopeDigest: publication.envelope_digest,
      fenceRevision: Number(publication.revision),
      status: 'APPLIED',
    })
    expect(acked.status, JSON.stringify(acked.body)).toBe(200)
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'))
    signing = resolvePlaneSigningKey('d1-takeover-signing-secret-0123456789abcdef')
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing,
      secrets: createSecretsCipher('d1-takeover-secrets-key-00001'),
      activationAckTimeoutMs: 0,
    })
    await provisionCell(lost, {
      ...ALL_CAPS,
      d1Store: { fingerprint: STORE_A, writerAddr: 'http://lost-d1-writer:8082' },
    })
    await provisionCell(target, {
      ...ALL_CAPS,
      d1Store: { fingerprint: STORE_A, writerAddr: WRITER_ADDR },
    })
    await provisionCell(otherStore, {
      ...ALL_CAPS,
      d1Store: { fingerprint: STORE_B, writerAddr: 'http://other-d1-writer:8082' },
    })
    await provisionCell(noCap, {
      ...ALL_CAPS,
      d1Takeover: false,
      d1Store: { fingerprint: STORE_A },
    })
    await provisionCell(live, { ...ALL_CAPS, d1Store: { fingerprint: STORE_A } })
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
  })

  afterEach(async () => {
    await pool.query(`update plane_cells set status='ACTIVE' where cell_id = any($1::text[])`, [
      [lost, target],
    ])
    // Takeovers a test leaves active would reserve the shared target from
    // draining in later tests; finish them so each test starts unreserved.
    await pool.query(
      `update plane_d1_takeovers
          set state='FAILED', error_code='TEST_CLEANUP', updated_at=now()
        where target_cell_id=$1 and state in ('PENDING','RUNNING')`,
      [target]
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  return {
    get pool() {
      return pool
    },
    get app() {
      return app
    },
    get signing() {
      return signing
    },
    suffix,
    team,
    lost,
    target,
    otherStore,
    noCap,
    live,
    auth,
    json,
    call,
    provisionCell,
    dbBase,
    createDatabase,
    markLost,
    takeover,
    status,
    takeoverOp,
    pullOp,
    ackOp,
    takeoverRow,
    takeoverOps,
    databaseRow,
    publicationCount,
    latestPublication,
    desiredWorker,
    conflictDatabaseId,
    startPending,
    deployD1Worker,
    ackPublication,
  }
}
