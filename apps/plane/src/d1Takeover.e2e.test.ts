/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * D1 database takeover off a LOST cell (#2468): guards, idempotent callerKey,
 * the TAKEOVER op payload, DONE moving the database and publishing the target
 * once, FAILED/EXPIRED leaving everything unchanged, stale-epoch CAS, worker
 * moves after takeover and API-key scopes. Cell ACKs are simulated over the
 * real internal endpoints.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  OF_CELL_CAPABILITY_KEYS,
  type BundleStore,
  type SnapshotSigningContext,
} from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { expireUndeliveredOps, sweepStuckJobs } from './jobSweeper.js'
import { reconcileActiveD1Takeovers } from './d1Takeover.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'd1-takeover-e2e-token-0123456789abcdef'
const WRITER_ADDR = 'http://target-d1-writer:8082'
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

const ALL_CAPS: Record<string, boolean> = Object.fromEntries(
  OF_CELL_CAPABILITY_KEYS.map((key) => [key, true])
)
const STORE_A = 'a'.repeat(64)
const STORE_B = 'b'.repeat(64)

maybe('d1 database takeover e2e', () => {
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
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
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

  it('refuses a takeover whose guards do not hold before issuing any op', async () => {
    const liveDb = await createDatabase(live, 'live-db')
    const notLost = await takeover(live, liveDb, { targetCellId: target, callerKey: 'k-live' })
    expect(notLost.status).toBe(409)
    expect(notLost.body.error.code).toBe('OF_D1_TAKEOVER_SOURCE_NOT_LOST')

    const dbId = await createDatabase(lost, 'guards-db')
    await markLost(lost)

    const sameCell = await takeover(lost, dbId, { targetCellId: lost, callerKey: 'k-same' })
    expect(sameCell.status).toBe(400)

    const missingTarget = await takeover(lost, dbId, {
      targetCellId: `d1t-missing-${suffix}`,
      callerKey: 'k-missing',
    })
    expect(missingTarget.status).toBe(404)
    expect(missingTarget.body.error.code).toBe('OF_CELL_NOT_FOUND')

    const inactiveTarget = await call('POST', '/api/v1/cells', { cellId: `d1t-drain-${suffix}` })
    expect(inactiveTarget.status).toBe(201)
    const drained = await call('PUT', `/api/v1/cells/d1t-drain-${suffix}/status`, {
      status: 'DRAINING',
    })
    expect(drained.status).toBe(200)
    const notActive = await takeover(lost, dbId, {
      targetCellId: `d1t-drain-${suffix}`,
      callerKey: 'k-drain',
    })
    expect(notActive.status).toBe(409)
    expect(notActive.body.error.code).toBe('OF_CELL_NOT_ACTIVE')

    const noCapability = await takeover(lost, dbId, {
      targetCellId: noCap,
      callerKey: 'k-nocap',
    })
    expect(noCapability.status).toBe(409)
    expect(noCapability.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(noCapability.body.error.cellId).toBe(noCap)
    expect(noCapability.body.error.missing).toContain('d1Takeover')

    const mismatch = await takeover(lost, dbId, {
      targetCellId: otherStore,
      callerKey: 'k-store',
    })
    expect(mismatch.status).toBe(409)
    expect(mismatch.body.error.code).toBe('OF_D1_STORE_MISMATCH')

    // Pending D1 work on the database blocks a takeover with the active code.
    await pool.query(
      `insert into plane_d1_ops (id, cell_id, database_id, kind, payload)
       values ($1,$2,$3,'EXECUTE',$4::jsonb)`,
      [`pending-${suffix}`, lost, dbId, JSON.stringify({ sql: 'select 1' })]
    )
    const pending = await takeover(lost, dbId, { targetCellId: target, callerKey: 'k-pending' })
    expect(pending.status).toBe(409)
    expect(pending.body.error.code).toBe('OF_D1_TAKEOVER_ACTIVE')
    expect(await takeoverOp(dbId)).toBeUndefined()
    expect(
      (
        await pool.query('select count(*)::int as n from plane_d1_takeovers where database_id=$1', [
          dbId,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('queues one TAKEOVER op and moves the database and publishes once on DONE', async () => {
    const dbId = await createDatabase(lost, 'happy-db')
    await markLost(lost)
    const publicationsBefore = await publicationCount(target)

    const started = await startPending(dbId, 'happy-key', 'operator')
    const takeoverId = started.takeoverId as string
    expect(takeoverId).toMatch(/^d1t_/)
    expect(await status(takeoverId)).toMatchObject({
      status: 200,
      body: { data: { takeoverId, state: 'PENDING' } },
    })

    const op = await takeoverOp(dbId)
    expect(op).toMatchObject({
      cell_id: target,
      kind: 'TAKEOVER',
      status: 'PENDING',
      payload: { expectedEpoch: 1, writerAddr: WRITER_ADDR, reason: 'operator' },
    })
    expect(op.expires_at).not.toBeNull()

    // Same callerKey is idempotent; a different key while active is refused.
    const retried = await takeover(lost, dbId, {
      targetCellId: target,
      callerKey: 'happy-key',
    })
    expect(retried.status, JSON.stringify(retried.body)).toBe(200)
    expect(retried.body.data.takeoverId).toBe(takeoverId)
    const second = await takeover(lost, dbId, { targetCellId: target, callerKey: 'other-key' })
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('OF_D1_TAKEOVER_ACTIVE')
    expect(
      (await pool.query('select count(*)::int as n from plane_d1_ops where database_id=$1', [dbId]))
        .rows[0].n
    ).toBe(1)

    const pulled = await pullOp(target, op.id)
    expect(pulled).toMatchObject({
      id: op.id,
      kind: 'TAKEOVER',
      databaseId: dbId,
      payload: { expectedEpoch: 1, writerAddr: WRITER_ADDR, reason: 'operator' },
    })
    expect((await status(takeoverId)).body.data.state).toBe('RUNNING')

    // A malformed DONE cannot prove either writer outcome. It is consumed as
    // terminal op evidence, changes no database, and the background reconciler
    // consults the target again instead of wedging behind a cell that already
    // considers the acknowledgement posted.
    const malformed = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 3, lsn: 7 },
    })
    expect(malformed).toMatchObject({ acked: 1, malformed: 0, published: 0 })
    expect((await takeoverOp(dbId)).status).toBe('DONE')
    expect(await databaseRow(dbId)).toMatchObject({ cluster_id: lost, writer_epoch: 1 })
    expect(await publicationCount(target)).toBe(publicationsBefore)

    const reconciled = await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(reconciled.d1Takeovers).toMatchObject({ retried: 1, done: 0, failed: 0 })
    const retry = await takeoverOp(dbId)
    expect(retry.id).not.toBe(op.id)
    expect(retry.status).toBe('PENDING')
    expect((await takeoverRow(takeoverId)).op_attempt).toBe(2)
    expect((await takeoverOps(dbId)).map((row: any) => row.status)).toEqual(['DONE', 'PENDING'])

    const retryPulled = await pullOp(target, retry.id)
    expect(retryPulled).toMatchObject({
      id: retry.id,
      kind: 'TAKEOVER',
      databaseId: dbId,
      payload: { expectedEpoch: 1, writerAddr: WRITER_ADDR, reason: 'operator' },
    })
    const done = await ackOp(target, Number(retryPulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 7 },
    })
    expect(done).toMatchObject({ acked: 1, published: 1 })
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '7',
    })
    const doneView = (await status(takeoverId)).body.data
    expect(doneView).toMatchObject({
      takeoverId,
      databaseId: dbId,
      sourceCellId: lost,
      targetCellId: target,
      state: 'DONE',
      epoch: 2,
      lsn: 7,
      errorCode: null,
      errorMessage: null,
    })
    expect(doneView.updatedAt >= doneView.createdAt).toBe(true)
    expect(await publicationCount(target)).toBe(publicationsBefore + 1)
    const { rows: pubs } = await pool.query(
      `select cause from plane_publications where cell_id=$1 order by revision desc limit 1`,
      [target]
    )
    expect(pubs[0].cause).toBe('D1_TAKEOVER')

    // Replaying the same ack or same POST key does not publish or move twice.
    const replayAck = await ackOp(target, Number(retryPulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 7 },
    })
    expect(replayAck).toMatchObject({ acked: 0, published: 0 })
    const replayStart = await takeover(lost, dbId, {
      targetCellId: target,
      callerKey: 'happy-key',
    })
    expect(replayStart.status).toBe(200)
    expect(replayStart.body.data.takeoverId).toBe(takeoverId)
    expect(replayStart.body.data.state).toBe('DONE')
    expect(await publicationCount(target)).toBe(publicationsBefore + 1)
  })

  it('redelivers an expired delivered op and completes without a status read', async () => {
    const dbId = await createDatabase(lost, 'expired-delivered-db')
    await markLost(lost)
    const publicationsBefore = await publicationCount(target)
    const started = await startPending(dbId, 'expired-delivered-key')
    const takeoverId = started.takeoverId as string
    const op = await takeoverOp(dbId)
    expect(op.takeover_id).toBe(takeoverId)

    const firstPull = await pullOp(target, op.id)
    expect(firstPull).toBeTruthy()
    // The target disappears before acknowledging. Once the original dispatch
    // deadline passes, expiry alone must not decide whether the writer job ran.
    await pool.query(
      `update plane_d1_ops set expires_at = now() - interval '26 hours' where id=$1`,
      [op.id]
    )
    const swept = await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(swept.d1Takeovers.errors).toEqual([])
    expect(swept.d1Takeovers.failed).toBe(0)
    expect((await takeoverRow(takeoverId)).state).toBe('RUNNING')

    const blocked = await takeover(lost, dbId, { targetCellId: target, callerKey: 'another-key' })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('OF_D1_TAKEOVER_ACTIVE')

    // No status read is needed: the next pull is the restart/replay path. The
    // same op id lets the controller ack a journaled outcome instead of
    // re-executing blindly, and its deadline is moved back into the future.
    const repulled = await pullOp(target, op.id)
    expect(repulled).toBeTruthy()
    expect(repulled.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000) + 3000)
    const done = await ackOp(target, Number(repulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 11 },
    })
    expect(done).toMatchObject({ acked: 1, published: 1 })
    expect((await takeoverRow(takeoverId)).state).toBe('DONE')
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '11',
    })
    expect(await publicationCount(target)).toBe(publicationsBefore + 1)
  })

  it('does not re-offer an op consumed while a pull waits on its row', async () => {
    const dbId = await createDatabase(lost, 'pull-ack-race-db')
    await markLost(lost)
    const started = await startPending(dbId, 'pull-ack-race-key')
    const takeoverId = started.takeoverId as string
    const op = await takeoverOp(dbId)
    const client = await pool.connect()
    let transactionOpen = false
    try {
      // Hold the row lock as a stand-in for an acknowledgement transaction,
      // start a pull that selects the still-PENDING row and blocks behind that
      // lock, then consume the row before releasing it. The outer update must
      // re-check eligibility rather than return the candidate it picked before
      // waiting.
      await client.query('begin')
      transactionOpen = true
      await client.query(
        `update plane_d1_ops
            set status='DONE', finished_at=now(), result=$2::jsonb
          where id=$1`,
        [op.id, JSON.stringify({ epoch: 2, lsn: 12 })]
      )
      const pullPromise = call('GET', `/api/internal/clusters/${target}/of/d1-ops`, undefined, auth)
      let blocked = false
      for (let attempt = 0; attempt < 50 && !blocked; attempt += 1) {
        const { rows } = await pool.query(
          `select count(*)::int as n from pg_stat_activity
            where wait_event_type='Lock' and query ilike '%update plane_d1_ops o%'`
        )
        blocked = Number(rows[0].n) > 0
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await client.query('commit')
      transactionOpen = false
      const pulled = await pullPromise
      expect(blocked).toBe(true)
      expect(pulled.status, JSON.stringify(pulled.body)).toBe(200)
      expect(pulled.body.data.ops.some((row: any) => row.id === op.id)).toBe(false)
    } finally {
      if (transactionOpen) await client.query('rollback')
      client.release()
      await pool.query(`update plane_d1_takeovers set state='FAILED' where takeover_id=$1`, [
        takeoverId,
      ])
    }
  })

  it('does not expire a takeover op delivered while the expiry update waits', async () => {
    const dbId = await createDatabase(lost, 'expiry-delivery-race-db')
    await markLost(lost)
    const started = await startPending(dbId, 'expiry-delivery-race-key')
    const takeoverId = started.takeoverId as string
    const op = await takeoverOp(dbId)
    await pool.query(
      `update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1`,
      [op.id]
    )

    const client = await pool.connect()
    let transactionOpen = false
    try {
      // Force the expiry update to choose the row and wait for its lock, then
      // commit the state a racing pull would write: first delivery plus a
      // rolled-forward takeover deadline. Once the lock is released the row
      // must be re-checked instead of being expired from the stale candidate.
      await client.query('begin')
      transactionOpen = true
      await client.query('select id from plane_d1_ops where id=$1 for update', [op.id])
      const expiryPromise = expireUndeliveredOps(pool)
      let blocked = false
      for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
        const { rows } = await pool.query(
          `select count(*)::int as n from pg_stat_activity
            where wait_event_type='Lock'
              and query ilike '%update plane_d1_ops%expired%'`
        )
        blocked = Number(rows[0].n) > 0
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(blocked).toBe(true)
      await client.query(
        `update plane_d1_ops
            set delivered_at=now(), expires_at=now() + interval '1 hour'
          where id=$1`,
        [op.id]
      )
      await client.query('commit')
      transactionOpen = false
      const swept = await expiryPromise
      expect(swept.d1Takeovers.errors).toEqual([])
      expect(swept.d1Takeovers.failed).toBe(0)
      expect(swept.d1Takeovers.retried).toBe(0)
      expect((await takeoverOp(dbId)).status).toBe('PENDING')
      expect((await takeoverRow(takeoverId)).op_id).toBe(op.id)
    } finally {
      if (transactionOpen) await client.query('rollback')
      client.release()
      await pool.query(
        `update plane_d1_takeovers set state='FAILED'
          where takeover_id=$1 and state in ('PENDING','RUNNING')`,
        [takeoverId]
      )
    }
  })

  it('reconciles an unknown terminal outcome through a fresh target consultation', async () => {
    const dbId = await createDatabase(lost, 'unknown-outcome-db')
    await markLost(lost)
    const publicationsBefore = await publicationCount(target)
    const started = await startPending(dbId, 'unknown-outcome-key', 'reconcile me')
    const takeoverId = started.takeoverId as string
    const first = await takeoverOp(dbId)
    const pulled = await pullOp(target, first.id)

    const acked = await ackOp(target, Number(pulled.seq), {
      status: 'FAILED',
      error:
        'takeover job lost writer-side (OF_TAKEOVER_UNKNOWN_JOB: unknown takeoverId); retry the op to resume',
    })
    expect(acked).toMatchObject({ acked: 1, published: 0 })
    expect((await takeoverRow(takeoverId)).state).toBe('RUNNING')
    const blocked = await takeover(lost, dbId, { targetCellId: target, callerKey: 'unknown-other' })
    expect(blocked.status).toBe(409)

    const firstSweep = await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(firstSweep.d1Takeovers.errors).toEqual([])
    expect(firstSweep.d1Takeovers.retried).toBeGreaterThanOrEqual(1)
    let row = await takeoverRow(takeoverId)
    expect(row.state).toBe('RUNNING')
    expect(Number(row.op_attempt)).toBe(2)
    expect(row.op_id).not.toBe(first.id)
    let ops = await takeoverOps(dbId)
    expect(ops).toHaveLength(2)
    expect(ops[0]).toMatchObject({ id: first.id, status: 'FAILED', takeover_id: takeoverId })
    expect(ops[0].error).toContain('takeover job lost writer-side')
    expect(ops[1]).toMatchObject({
      id: row.op_id,
      status: 'PENDING',
      takeover_id: takeoverId,
      payload: { expectedEpoch: 1, writerAddr: WRITER_ADDR, reason: 'reconcile me' },
    })

    // If that consultation expires before delivery, only the consultation is
    // unexecuted; it does not erase the unknown outcome of the first delivered
    // attempt. The sweep must consult again rather than fail the takeover.
    await pool.query(
      `update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1`,
      [row.op_id]
    )
    const secondSweep = await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(secondSweep.d1Takeovers.errors).toEqual([])
    expect(secondSweep.d1Takeovers.retried).toBeGreaterThanOrEqual(1)
    row = await takeoverRow(takeoverId)
    expect(row.state).toBe('RUNNING')
    expect(Number(row.op_attempt)).toBe(3)
    ops = await takeoverOps(dbId)
    expect(ops).toHaveLength(3)
    expect(ops[1].status).toBe('EXPIRED')
    expect(ops[2]).toMatchObject({ id: row.op_id, status: 'PENDING', takeover_id: takeoverId })

    const retryPull = await pullOp(target, row.op_id)
    expect(retryPull).toBeTruthy()
    const done = await ackOp(target, Number(retryPull.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 12 },
    })
    expect(done).toMatchObject({ acked: 1, published: 1 })
    expect((await takeoverRow(takeoverId)).state).toBe('DONE')
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '12',
    })
    expect(await publicationCount(target)).toBe(publicationsBefore + 1)
  })

  it('keeps an adopted pending consultation in the retry chain', async () => {
    const dbId = await createDatabase(lost, 'adopted-consultation-db')
    await markLost(lost)
    const started = await startPending(dbId, 'adopted-consultation-key')
    const takeoverId = started.takeoverId as string
    const first = await takeoverOp(dbId)
    const firstPull = await pullOp(target, first.id)
    const lostJob = await ackOp(target, Number(firstPull.seq), {
      status: 'FAILED',
      error:
        'takeover job lost writer-side (OF_TAKEOVER_UNKNOWN_JOB: unknown takeoverId); retry the op to resume',
    })
    expect(lostJob).toMatchObject({ acked: 1, published: 0 })

    // Simulate the crash/inconsistency the adoption branch exists for: a next
    // consultation op is already pending in the chain, but the durable
    // takeover row still points at the terminal first op. Adopting it must
    // advance the attempt count too; otherwise expiry of this undelivered
    // retry would be misread as proof that the original delivered attempt
    // never ran.
    const adoptedId = `d1t-op-adopted-${suffix}`
    await pool.query(
      `insert into plane_d1_ops
         (id, cell_id, database_id, kind, payload, expires_at, team_id, takeover_id)
       values ($1,$2,$3,'TAKEOVER',$4::jsonb,now()+interval '1 hour',$5,$6)`,
      [
        adoptedId,
        target,
        dbId,
        JSON.stringify({ expectedEpoch: 1, writerAddr: WRITER_ADDR }),
        team,
        takeoverId,
      ]
    )
    const adopted = await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(adopted.d1Takeovers.errors).toEqual([])
    let row = await takeoverRow(takeoverId)
    expect(row).toMatchObject({ state: 'RUNNING', op_id: adoptedId })
    expect(Number(row.op_attempt)).toBe(2)
    expect(await takeoverOps(dbId)).toHaveLength(2)

    await pool.query(
      `update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1`,
      [adoptedId]
    )
    const retried = await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(retried.d1Takeovers.errors).toEqual([])
    row = await takeoverRow(takeoverId)
    expect(row.state).toBe('RUNNING')
    expect(Number(row.op_attempt)).toBe(3)
    expect(row.op_id).not.toBe(adoptedId)
    const ops = await takeoverOps(dbId)
    expect(ops).toHaveLength(3)
    expect(ops.map((op: any) => op.status)).toEqual(['FAILED', 'EXPIRED', 'PENDING'])

    await pool.query(
      `update plane_d1_takeovers set state='FAILED'
        where takeover_id=$1 and state in ('PENDING','RUNNING')`,
      [takeoverId]
    )
  })

  it('does not invent takeover work for a deleted target cell', async () => {
    const dbId = await createDatabase(lost, 'deleted-target-db')
    await markLost(lost)
    const deletedTarget = `d1t-del-${suffix}`
    await provisionCell(deletedTarget, {
      ...ALL_CAPS,
      d1Store: { fingerprint: STORE_A, writerAddr: 'http://deleted-d1-writer:8082' },
    })
    const started = await takeover(lost, dbId, {
      targetCellId: deletedTarget,
      callerKey: 'deleted-target-key',
    })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const takeoverId = started.body.data.takeoverId as string

    // Cell deletion removes the target row and its per-cell operation ledger.
    // Reconciliation must wait for a real target incarnation instead of
    // manufacturing operations for a cell id that a later enrollment could
    // inherit.
    await pool.query('delete from plane_d1_ops where cell_id=$1', [deletedTarget])
    await pool.query('delete from plane_cells where cell_id=$1', [deletedTarget])
    const before = await pool.query(
      `select count(*)::int as n from plane_d1_ops
        where takeover_id=$1 and cell_id=$2 and kind='TAKEOVER'`,
      [takeoverId, deletedTarget]
    )
    const swept = await reconcileActiveD1Takeovers(pool, signing)
    expect(swept.errors).toEqual([])
    const after = await pool.query(
      `select count(*)::int as n from plane_d1_ops
        where takeover_id=$1 and cell_id=$2 and kind='TAKEOVER'`,
      [takeoverId, deletedTarget]
    )
    expect(after.rows[0].n).toBe(before.rows[0].n)
    const resurrected = await pool.query('select 1 from plane_cells where cell_id=$1', [
      deletedTarget,
    ])
    expect(resurrected.rowCount).toBe(0)
    expect((await takeoverRow(takeoverId)).state).toBe('PENDING')

    await pool.query(
      `update plane_d1_takeovers set state='FAILED'
        where takeover_id=$1 and state in ('PENDING','RUNNING')`,
      [takeoverId]
    )
  })

  it('fails after a fresh consultation proves the chain never promoted', async () => {
    const dbId = await createDatabase(lost, 'chain-unexecuted-db')
    await markLost(lost)
    const publicationsBefore = await publicationCount(target)
    const started = await startPending(dbId, 'chain-unexecuted-key')
    const first = await takeoverOp(dbId)
    const firstPull = await pullOp(target, first.id)
    const lostJob = await ackOp(target, Number(firstPull.seq), {
      status: 'FAILED',
      error:
        'takeover job lost writer-side (OF_TAKEOVER_UNKNOWN_JOB: unknown takeoverId); retry the op to resume',
    })
    expect(lostJob).toMatchObject({ acked: 1, published: 0 })
    expect((await takeoverRow(started.takeoverId)).state).toBe('RUNNING')

    await sweepStuckJobs(pool, { workerMoveSigning: signing })
    const reconciled = await takeoverRow(started.takeoverId)
    expect(Number(reconciled.op_attempt)).toBe(2)
    const consultationPull = await pullOp(target, reconciled.op_id)
    const refused = await ackOp(target, Number(consultationPull.seq), {
      status: 'FAILED',
      error: 'manifest does not exist',
    })
    expect(refused).toMatchObject({ acked: 1, published: 0 })
    expect((await takeoverRow(started.takeoverId)).state).toBe('FAILED')
    expect(await databaseRow(dbId)).toMatchObject({ cluster_id: lost, writer_epoch: 1 })

    // The consultation was the target/manifest check. Once it proves the
    // chain never promoted, a different caller key may start a fresh takeover.
    const fresh = await startPending(dbId, 'chain-unexecuted-fresh-key')
    expect(fresh.takeoverId).not.toBe(started.takeoverId)
    const retryOp = await takeoverOp(dbId)
    const retryPull = await pullOp(target, retryOp.id)
    const done = await ackOp(target, Number(retryPull.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 15 },
    })
    expect(done).toMatchObject({ acked: 1, published: 1 })
    expect(await databaseRow(dbId)).toMatchObject({ cluster_id: target, writer_epoch: 2 })
    expect(await publicationCount(target)).toBe(publicationsBefore + 1)
  })

  it('consults the target when even first-attempt operation evidence is missing', async () => {
    const dbId = await createDatabase(lost, 'missing-first-op-db')
    await markLost(lost)
    const publicationsBefore = await publicationCount(target)
    const started = await startPending(dbId, 'missing-first-op-key')
    const takeoverId = started.takeoverId as string
    const op = await takeoverOp(dbId)

    // The pre-fix retention predicate could delete the only durable delivery
    // marker. Even though this attempt happens not to have been pulled, the
    // plane must not use the missing row as proof either way: the consultation
    // is the safe unexecuted-versus-committed test.
    await pool.query('delete from plane_d1_ops where id=$1', [op.id])
    const swept = await expireUndeliveredOps(pool)
    expect(swept.d1Takeovers.errors).toEqual([])
    expect(swept.d1Takeovers.retried).toBeGreaterThanOrEqual(1)
    const row = await takeoverRow(takeoverId)
    expect(row.state).toBe('RUNNING')
    expect(Number(row.op_attempt)).toBe(2)
    expect(row.op_id).not.toBe(op.id)

    const blocked = await takeover(lost, dbId, { targetCellId: target, callerKey: 'fresh-key' })
    expect(blocked.status).toBe(409)
    const retryPull = await pullOp(target, row.op_id)
    expect(retryPull).toBeTruthy()
    const done = await ackOp(target, Number(retryPull.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 16 },
    })
    expect(done).toMatchObject({ acked: 1, published: 1 })
    expect((await takeoverRow(takeoverId)).state).toBe('DONE')
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '16',
    })
    expect(await publicationCount(target)).toBe(publicationsBefore + 1)
  })

  it('reconciles a missing delivered op row in the background instead of unblocking retry', async () => {
    const dbId = await createDatabase(lost, 'missing-op-db')
    await markLost(lost)
    const publicationsBefore = await publicationCount(target)
    const started = await startPending(dbId, 'missing-op-key')
    const takeoverId = started.takeoverId as string
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)
    expect(pulled).toBeTruthy()

    // Simulate the pre-fix retention predicate deleting the only op row after
    // delivery. This is legacy evidence loss the background reconciler must
    // survive; new retention rules separately prevent it from recurring.
    await pool.query('delete from plane_d1_ops where id=$1', [op.id])
    // Losing the row must not recreate the old read-time failure transition:
    // the delivery marker is gone, so even a status read cannot prove whether
    // the first attempt ran.
    expect((await status(takeoverId)).body.data.state).toBe('RUNNING')
    const blockedBeforeSweep = await takeover(lost, dbId, {
      targetCellId: target,
      callerKey: 'fresh-key-before-sweep',
    })
    expect(blockedBeforeSweep.status).toBe(409)
    // The isolated recovery entry point from the reproduction must perform
    // the same takeover reconciliation as the full periodic sweep.
    const swept = await expireUndeliveredOps(pool)
    expect(swept.d1Takeovers.errors).toEqual([])
    expect(swept.d1Takeovers.retried).toBeGreaterThanOrEqual(1)
    const row = await takeoverRow(takeoverId)
    expect(row.state).toBe('RUNNING')
    expect(Number(row.op_attempt)).toBe(2)
    expect(row.op_id).not.toBe(op.id)

    const blocked = await takeover(lost, dbId, { targetCellId: target, callerKey: 'fresh-key' })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('OF_D1_TAKEOVER_ACTIVE')

    const retryPull = await pullOp(target, row.op_id)
    expect(retryPull).toBeTruthy()
    const done = await ackOp(target, Number(retryPull.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 13 },
    })
    expect(done).toMatchObject({ acked: 1, published: 1 })
    expect((await takeoverRow(takeoverId)).state).toBe('DONE')
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '13',
    })
    expect(await publicationCount(target)).toBe(publicationsBefore + 1)
  })

  it('applies a retained terminal DONE result in the background without a status read', async () => {
    const dbId = await createDatabase(lost, 'terminal-evidence-db')
    await markLost(lost)
    const publicationsBefore = await publicationCount(target)
    const started = await startPending(dbId, 'terminal-evidence-key')
    const takeoverId = started.takeoverId as string
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)
    expect(pulled).toBeTruthy()

    // Simulate the inconsistent-but-possible evidence shape reconciliation is
    // meant to survive: the operation and its well-formed result are terminal,
    // while the takeover row has not caught up. Nothing may delete or ignore
    // that result merely because the ack path is no longer involved.
    await pool.query(
      `update plane_d1_ops
          set status='DONE', result=$2::jsonb, finished_at=clock_timestamp()
        where id=$1`,
      [op.id, JSON.stringify({ epoch: 2, lsn: 14 })]
    )
    const swept = await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(swept.d1Takeovers.errors).toEqual([])
    expect(swept.d1Takeovers.done).toBeGreaterThanOrEqual(1)
    expect((await takeoverRow(takeoverId)).state).toBe('DONE')
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '14',
    })
    expect(await publicationCount(target)).toBe(publicationsBefore + 1)
  })

  it('locks the target cell before applying retained DONE evidence', async () => {
    const dbId = await createDatabase(lost, 'done-lock-order-db')
    await markLost(lost)
    const started = await startPending(dbId, 'done-lock-order-key')
    const takeoverId = started.takeoverId as string
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)
    expect(pulled).toBeTruthy()
    await pool.query(
      `update plane_d1_ops
          set status='DONE', result=$2::jsonb, finished_at=clock_timestamp()
        where id=$1`,
      [op.id, JSON.stringify({ epoch: 2, lsn: 17 })]
    )

    const client = await pool.connect()
    let transactionOpen = false
    try {
      // The acknowledgement path takes the target cell lock before touching
      // op/takeover/database rows. Hold that lock and verify reconciliation
      // waits there instead of taking the same rows in the opposite order
      // while it prepares the atomic database move plus publication.
      await client.query('begin')
      transactionOpen = true
      await client.query('select 1 from plane_cells where cluster_id=$1 for update', [target])
      const reconcilePromise = reconcileActiveD1Takeovers(pool, signing)
      let blocked = false
      for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
        const { rows } = await pool.query(
          `select count(*)::int as n from pg_stat_activity
            where wait_event_type='Lock'
              and query ilike '%plane_cells%cluster_id%for update%'`
        )
        blocked = Number(rows[0].n) > 0
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(blocked).toBe(true)
      await client.query('commit')
      transactionOpen = false
      const reconciled = await reconcilePromise
      expect(reconciled.errors).toEqual([])
      expect(reconciled.done).toBeGreaterThanOrEqual(1)
      expect((await takeoverRow(takeoverId)).state).toBe('DONE')
      expect(await databaseRow(dbId)).toMatchObject({ cluster_id: target, writer_epoch: 2 })
    } finally {
      if (transactionOpen) await client.query('rollback')
      client.release()
      await pool.query(
        `update plane_d1_takeovers set state='FAILED'
          where takeover_id=$1 and state in ('PENDING','RUNNING')`,
        [takeoverId]
      )
    }
  })

  it('rejects an existing destination name conflict before issuing any op', async () => {
    const name = `existing-${suffix}`
    const dbId = await createDatabase(lost, name)
    const conflictId = await createDatabase(target, name)
    expect(conflictId).not.toBe(dbId)
    await markLost(lost)
    const before = await publicationCount(target)

    const refused = await takeover(lost, dbId, {
      targetCellId: target,
      callerKey: 'existing-name',
    })
    expect(refused.status, JSON.stringify(refused.body)).toBe(409)
    expect(refused.body.error.code).toBe('OF_D1_TAKEOVER_NAME_CONFLICT')
    expect(await takeoverOp(dbId)).toBeUndefined()
    expect(
      (
        await pool.query('select count(*)::int as n from plane_d1_takeovers where database_id=$1', [
          dbId,
        ])
      ).rows[0].n
    ).toBe(0)
    expect(await publicationCount(target)).toBe(before)
    expect(await databaseRow(dbId)).toMatchObject({ cluster_id: lost, writer_epoch: 1 })
  })

  it('reserves the destination name while a takeover is active against create, rename and takeover', async () => {
    const name = `reserved-${suffix}`
    const dbId = await createDatabase(lost, name)
    await markLost(lost)
    const started = await startPending(dbId, 'reserved-key')

    // Create on the target cannot claim the reserved destination name.
    const createRefused = await call('POST', dbBase(target), { teamId: team, name })
    expect(createRefused.status).toBe(409)
    expect(createRefused.body.error.code).toBe('OF_D1_TAKEOVER_NAME_CONFLICT')
    // Rename on the target cannot move another database into the reserved name.
    const otherId = await createDatabase(target, `other-${suffix}`)
    const renameRefused = await call('PATCH', `${dbBase(target)}/${otherId}`, { name })
    expect(renameRefused.status).toBe(409)
    expect(renameRefused.body.error.code).toBe('OF_D1_TAKEOVER_NAME_CONFLICT')

    // A competing takeover from another lost cell into the same destination
    // name is refused while the reservation is active.
    const secondLost = `d1t-lost2-${suffix}`
    await provisionCell(secondLost, {
      ...ALL_CAPS,
      d1Store: { fingerprint: STORE_A, writerAddr: 'http://lost2-d1-writer:8082' },
    })
    const secondDb = await createDatabase(secondLost, name)
    await markLost(secondLost)
    const competing = await takeover(secondLost, secondDb, {
      targetCellId: target,
      callerKey: 'competing-name',
    })
    expect(competing.status, JSON.stringify(competing.body)).toBe(409)
    expect(competing.body.error.code).toBe('OF_D1_TAKEOVER_NAME_CONFLICT')
    expect(await takeoverOp(secondDb)).toBeUndefined()

    // The source database cannot be renamed or deleted while its takeover
    // is active, so the reserved destination name has one stable owner.
    const sourceRename = await call('PATCH', `${dbBase(lost)}/${dbId}`, {
      name: `source-renamed-${suffix}`,
    })
    expect(sourceRename.status).toBe(409)
    expect(sourceRename.body.error.code).toBe('OF_D1_TAKEOVER_ACTIVE')
    const sourceDelete = await call('DELETE', `${dbBase(lost)}/${dbId}`)
    expect(sourceDelete.status).toBe(409)
    expect(sourceDelete.body.error.code).toBe('OF_D1_TAKEOVER_ACTIVE')
    const cellDelete = await call('DELETE', `/api/v1/cells/${lost}`)
    expect(cellDelete.status, JSON.stringify(cellDelete.body)).toBe(409)
    expect(cellDelete.body.error.code).toBe('OF_CELL_NOT_EMPTY')

    // The conflicting database on the target can be renamed away; the
    // reservation stays until the takeover reaches a terminal state.
    const renamed = await call('PATCH', `${dbBase(target)}/${otherId}`, {
      name: `moved-${suffix}`,
    })
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200)
    expect(renamed.body.data.database.name).toBe(`moved-${suffix}`)
    expect((await status(started.takeoverId)).body.data.state).toBe('PENDING')
  })

  it('serializes a concurrent create against a takeover for the same destination name', async () => {
    const name = `raced-${suffix}`
    const dbId = await createDatabase(lost, name)
    await markLost(lost)
    const [created, started] = await Promise.all([
      call('POST', dbBase(target), { teamId: team, name }),
      takeover(lost, dbId, { targetCellId: target, callerKey: 'raced-name' }),
    ])
    const createWon = created.status === 201
    const takeoverWon = started.status === 200
    expect(createWon !== takeoverWon).toBe(true)
    if (createWon) {
      expect(started.status, JSON.stringify(started.body)).toBe(409)
      expect(started.body.error.code).toBe('OF_D1_TAKEOVER_NAME_CONFLICT')
      expect(await takeoverOp(dbId)).toBeUndefined()
    } else {
      expect(created.status, JSON.stringify(created.body)).toBe(409)
      expect(created.body.error.code).toBe('OF_D1_TAKEOVER_NAME_CONFLICT')
      expect(started.body.data.state).toBe('PENDING')
      expect(await takeoverOp(dbId)).toBeDefined()
    }
  })

  it('preserves a completed promotion through a late conflict and reconciles once it clears', async () => {
    const name = `late-${suffix}`
    const dbId = await createDatabase(lost, name)
    const workerName = 'late-conflict-worker'
    await deployD1Worker(lost, workerName, dbId)
    await markLost(lost)

    const before = await publicationCount(target)
    const started = await startPending(dbId, 'late-conflict-key')
    const takeoverId = started.takeoverId as string
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)

    // A conflicting target database appears after admission and before the
    // target acknowledges the completed promotion.
    const conflictId = conflictDatabaseId(`${suffix}${name}`)
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)`,
      [conflictId, team, target, name]
    )

    const acked = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 5 },
    })
    expect(acked).toMatchObject({ acked: 1, published: 0 })
    const blocked = (await status(takeoverId)).body.data
    expect(blocked).toMatchObject({
      takeoverId,
      state: 'RUNNING',
      epoch: 2,
      lsn: 5,
      errorCode: 'D1_TAKEOVER_NAME_CONFLICT',
    })
    expect(blocked.errorMessage).toContain(name)
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: lost,
      writer_epoch: 1,
      writer_addr: null,
      writer_lsn: null,
    })
    expect(await publicationCount(target)).toBe(before)

    // Duplicate acks keep the preserved promotion and publish nothing.
    const duplicate = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 5 },
    })
    expect(duplicate).toMatchObject({ acked: 0, published: 0 })
    const stillBlocked = (await status(takeoverId)).body.data
    expect(stillBlocked).toMatchObject({
      state: 'RUNNING',
      epoch: 2,
      lsn: 5,
      errorCode: 'D1_TAKEOVER_NAME_CONFLICT',
    })
    expect(await publicationCount(target)).toBe(before)

    // Clearing the late conflict lets reconciliation complete the move and
    // publish the target desired state exactly once.
    const renamedConflict = await call('PATCH', `${dbBase(target)}/${conflictId}`, {
      name: `cleared-${suffix}`,
    })
    expect(renamedConflict.status, JSON.stringify(renamedConflict.body)).toBe(200)
    const done = (await status(takeoverId)).body.data
    expect(done).toMatchObject({
      takeoverId,
      state: 'DONE',
      epoch: 2,
      lsn: 5,
      errorCode: null,
      errorMessage: null,
    })
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '5',
    })
    expect(await publicationCount(target)).toBe(before + 1)
    expect((await latestPublication(target))?.cause).toBe('D1_TAKEOVER')

    // Replaying the ack or reading status again stays DONE without a second
    // publication.
    const replayAck = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 5 },
    })
    expect(replayAck).toMatchObject({ acked: 0, published: 0 })
    expect((await status(takeoverId)).body.data.state).toBe('DONE')
    expect(await publicationCount(target)).toBe(before + 1)
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '5',
    })

    // Moving the bound Worker to the target publishes the same writer epoch
    // and address into the signed desired state; a reconnect pull agrees.
    const workerPath = `/api/v1/cells/${lost}/teams/${team}/workers/${workerName}`
    const transferability = await call('GET', `${workerPath}/transferability?target=${target}`)
    expect(transferability.status, JSON.stringify(transferability.body)).toBe(200)
    expect(transferability.body.data.blockers).not.toContainEqual(
      expect.objectContaining({ code: 'D1_CELL_LOCAL' })
    )
    const moved = await call('POST', `${workerPath}/move`, { targetCellId: target })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    const moveId = moved.body.data.moveId as string
    const cutoverPublication = await latestPublication(target)
    expect(cutoverPublication).toBeDefined()
    await ackPublication(target, cutoverPublication)
    const move = await call('GET', `/api/v1/worker-moves/${moveId}`)
    expect(move.status).toBe(200)
    expect(move.body.data.state).toBe('DONE')

    const publication = await latestPublication(target)
    const worker = desiredWorker(publication?.envelope, `${team}:${workerName}`)
    expect(worker).not.toBeNull()
    const binding = worker.bindings.find((entry: any) => entry.type === 'd1')
    expect(binding).toMatchObject({
      name: 'DB',
      type: 'd1',
      databaseId: dbId,
      epoch: 2,
      writerAddr: WRITER_ADDR,
    })
    const desired = await app.request(`/api/internal/clusters/${target}/of/desired`, {
      headers: auth,
    })
    expect(desired.status).toBe(200)
    const desiredBody = await desired.json()
    expect(desiredBody?.payload?.tenants).toBeDefined()
    expect(
      desiredBody.payload.tenants.some((tenant: any) =>
        (tenant.workers ?? []).some(
          (entry: any) =>
            entry.workerId === `${team}:${workerName}` &&
            (entry.bindings ?? []).some(
              (candidate: any) =>
                candidate.type === 'd1' &&
                candidate.databaseId === dbId &&
                candidate.epoch === 2 &&
                candidate.writerAddr === WRITER_ADDR
            )
        )
      )
    ).toBe(true)
  })

  it('keeps a preserved promotion off a non-ACTIVE target until it is reactivated', async () => {
    const name = `late-drain-${suffix}`
    const dbId = await createDatabase(lost, name)
    await markLost(lost)

    const before = await publicationCount(target)
    const started = await startPending(dbId, 'late-drain-key')
    const takeoverId = started.takeoverId as string
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)

    const conflictId = conflictDatabaseId(`${suffix}${name}`)
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)`,
      [conflictId, team, target, name]
    )
    const acked = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 5 },
    })
    expect(acked).toMatchObject({ acked: 1, published: 0 })

    // A pre-upgrade drain leaves the target non-ACTIVE while the promotion is
    // preserved. Clearing the conflict must not publish on that target.
    await pool.query(`update plane_cells set status='DRAINING' where cell_id=$1`, [target])
    await pool.query('update plane_d1_databases set name=$2 where database_id=$1', [
      conflictId,
      `cleared-drain-${suffix}`,
    ])
    expect((await status(takeoverId)).body.data).toMatchObject({
      state: 'RUNNING',
      epoch: 2,
      lsn: 5,
    })
    expect(await databaseRow(dbId)).toMatchObject({ cluster_id: lost, writer_epoch: 1 })
    expect(await publicationCount(target)).toBe(before)

    // Reactivating the target lets reconciliation complete exactly once.
    expect((await call('PUT', `/api/v1/cells/${target}/status`, { status: 'ACTIVE' })).status).toBe(
      200
    )
    expect((await status(takeoverId)).body.data).toMatchObject({ state: 'DONE', epoch: 2, lsn: 5 })
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '5',
    })
    expect(await publicationCount(target)).toBe(before + 1)
    expect((await status(takeoverId)).body.data.state).toBe('DONE')
    expect(await publicationCount(target)).toBe(before + 1)
  })

  it('reconciles a preserved promotion when a duplicate DONE ack arrives after reconnect', async () => {
    const name = `late-ack-${suffix}`
    const dbId = await createDatabase(lost, name)
    await markLost(lost)
    const before = await publicationCount(target)
    const started = await startPending(dbId, 'late-ack-key')
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)
    const conflictId = conflictDatabaseId(`${suffix}${name}ack`)
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)`,
      [conflictId, team, target, name]
    )
    expect(
      await ackOp(target, Number(pulled.seq), { status: 'DONE', result: { epoch: 2, lsn: 9 } })
    ).toMatchObject({ acked: 1, published: 0 })
    expect((await status(started.takeoverId)).body.data).toMatchObject({
      state: 'RUNNING',
      epoch: 2,
      lsn: 9,
      errorCode: 'D1_TAKEOVER_NAME_CONFLICT',
    })
    const cleared = await call('PATCH', `${dbBase(target)}/${conflictId}`, {
      name: `cleared-ack-${suffix}`,
    })
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200)

    const duplicate = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 9 },
    })
    expect(duplicate).toMatchObject({ acked: 0, published: 1 })
    expect(await publicationCount(target)).toBe(before + 1)
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '9',
    })
    const final = (await status(started.takeoverId)).body.data
    expect(final).toMatchObject({ state: 'DONE', epoch: 2, lsn: 9, errorCode: null })
    const replay = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 9 },
    })
    expect(replay).toMatchObject({ acked: 0, published: 0 })
    expect(await publicationCount(target)).toBe(before + 1)
  })

  it('reconciles a preserved promotion before serving a reconnecting desired pull', async () => {
    const name = `late-desired-${suffix}`
    const dbId = await createDatabase(lost, name)
    await markLost(lost)
    const before = await publicationCount(target)
    const started = await startPending(dbId, 'late-desired-key')
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)
    const conflictId = conflictDatabaseId(`${suffix}${name}desired`)
    await pool.query(
      `insert into plane_d1_databases (database_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)`,
      [conflictId, team, target, name]
    )
    expect(
      await ackOp(target, Number(pulled.seq), { status: 'DONE', result: { epoch: 2, lsn: 11 } })
    ).toMatchObject({ acked: 1, published: 0 })
    const cleared = await call('PATCH', `${dbBase(target)}/${conflictId}`, {
      name: `cleared-desired-${suffix}`,
    })
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200)

    const desired = await app.request(`/api/internal/clusters/${target}/of/desired`, {
      headers: auth,
    })
    expect(desired.status, await desired.clone().text()).toBe(200)
    expect(await publicationCount(target)).toBe(before + 1)
    expect((await latestPublication(target))?.cause).toBe('D1_TAKEOVER')
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '11',
    })
    expect((await status(started.takeoverId)).body.data).toMatchObject({
      state: 'DONE',
      epoch: 2,
      lsn: 11,
      errorCode: null,
    })
    expect(await publicationCount(target)).toBe(before + 1)
  })

  it('marks a FAILED or expired op as failed without changing the database', async () => {
    const failedDb = await createDatabase(lost, 'failed-db')
    await markLost(lost)
    const beforePublications = await publicationCount(target)

    const started = await startPending(failedDb, 'failed-key')
    const op = await takeoverOp(failedDb)
    const pulled = await pullOp(target, op.id)
    const acked = await ackOp(target, Number(pulled.seq), {
      status: 'FAILED',
      error: 'manifest does not exist',
    })
    expect(acked).toMatchObject({ acked: 1, published: 0 })
    const failed = (await status(started.takeoverId)).body.data
    expect(failed).toMatchObject({
      state: 'FAILED',
      epoch: null,
      lsn: null,
      errorCode: 'D1_TAKEOVER_FAILED',
    })
    expect(failed.errorMessage).toContain('manifest does not exist')
    expect(await databaseRow(failedDb)).toMatchObject({
      cluster_id: lost,
      writer_epoch: 1,
      writer_addr: null,
      writer_lsn: null,
    })
    expect(await publicationCount(target)).toBe(beforePublications)

    // Once terminal, a new callerKey may start a new takeover.
    const retry = await startPending(failedDb, 'failed-key-2')
    const retryOp = await takeoverOp(failedDb)
    await pool.query(
      `update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1`,
      [retryOp.id]
    )
    await sweepStuckJobs(pool, { workerMoveSigning: signing })
    const expired = (await status(retry.takeoverId)).body.data
    expect(expired).toMatchObject({
      state: 'FAILED',
      epoch: null,
      lsn: null,
      errorCode: 'D1_TAKEOVER_EXPIRED',
    })
    expect(await databaseRow(failedDb)).toMatchObject({
      cluster_id: lost,
      writer_epoch: 1,
      writer_addr: null,
      writer_lsn: null,
    })
    expect(await publicationCount(target)).toBe(beforePublications)

    // A terminal takeover releases the target reservation for draining.
    const drained = await call('PUT', `/api/v1/cells/${target}/status`, {
      status: 'DRAINING',
    })
    expect(drained.status, JSON.stringify(drained.body)).toBe(200)
    const reactivated = await call('PUT', `/api/v1/cells/${target}/status`, {
      status: 'ACTIVE',
    })
    expect(reactivated.status, JSON.stringify(reactivated.body)).toBe(200)
  })

  it('fails the takeover when the writer epoch CAS is stale', async () => {
    const dbId = await createDatabase(lost, 'stale-db')
    await markLost(lost)
    const beforePublications = await publicationCount(target)
    const started = await startPending(dbId, 'stale-key')
    await pool.query(
      `update plane_d1_databases
          set writer_epoch=4, writer_addr='http://newer-writer:8082', writer_lsn=22
        where database_id=$1`,
      [dbId]
    )
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)
    const acked = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 7 },
    })
    expect(acked).toMatchObject({ acked: 1, published: 0 })
    expect((await status(started.takeoverId)).body.data).toMatchObject({
      state: 'FAILED',
      epoch: null,
      lsn: null,
      errorCode: 'D1_TAKEOVER_STALE_EPOCH',
    })
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: lost,
      writer_epoch: 4,
      writer_addr: 'http://newer-writer:8082',
      writer_lsn: '22',
    })
    expect(await publicationCount(target)).toBe(beforePublications)
  })

  it('fails a takeover whose source cell is no longer LOST at ack time', async () => {
    const dbId = await createDatabase(lost, 'reactivated-db')
    await markLost(lost)
    const beforePublications = await publicationCount(target)
    const started = await startPending(dbId, 'reactivated-key')
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)
    await pool.query(`update plane_cells set status='ACTIVE' where cell_id=$1`, [lost])
    const acked = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 5 },
    })
    expect(acked).toMatchObject({ acked: 1, published: 0 })
    expect((await status(started.takeoverId)).body.data).toMatchObject({
      state: 'FAILED',
      epoch: null,
      lsn: null,
      errorCode: 'D1_TAKEOVER_SOURCE_NOT_LOST',
    })
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: lost,
      writer_epoch: 1,
      writer_addr: null,
      writer_lsn: null,
    })
    expect(await publicationCount(target)).toBe(beforePublications)
  })

  it('allows a worker bound to a taken-over database to move to the target cell', async () => {
    const dbId = await createDatabase(lost, 'worker-db')
    const name = 'd1-bound'
    await deployD1Worker(lost, name, dbId)
    const workerPath = `/api/v1/cells/${lost}/teams/${team}/workers/${name}`
    const before = await call('GET', `${workerPath}/transferability?target=${target}`)
    expect(before.status).toBe(200)
    expect(before.body.data.blockers).toContainEqual(
      expect.objectContaining({ code: 'D1_CELL_LOCAL', binding: 'DB' })
    )

    await markLost(lost)
    const started = await startPending(dbId, 'worker-key')
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)
    expect(
      await ackOp(target, Number(pulled.seq), { status: 'DONE', result: { epoch: 2, lsn: 3 } })
    ).toMatchObject({ acked: 1, published: 1 })
    expect((await status(started.takeoverId)).body.data.state).toBe('DONE')

    const after = await call('GET', `${workerPath}/transferability?target=${target}`)
    expect(after.status).toBe(200)
    expect(after.body.data.blockers).not.toContainEqual(
      expect.objectContaining({ code: 'D1_CELL_LOCAL' })
    )
    const moved = await call('POST', `${workerPath}/move`, { targetCellId: target })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    const moveId = moved.body.data.moveId as string
    const { rows: targetPubs } = await pool.query(
      `select revision, payload_digest, envelope_digest from plane_publications
        where cell_id=$1 order by revision desc limit 1`,
      [target]
    )
    await ackPublication(target, targetPubs[0])
    const move = await call('GET', `/api/v1/worker-moves/${moveId}`)
    expect(move.status).toBe(200)
    expect(move.body.data.state).toBe('DONE')
    const { rows: workerRows } = await pool.query(
      'select cluster_id from plane_workers where id=$1',
      [`${team}:${name}`]
    )
    expect(workerRows[0].cluster_id).toBe(target)
  })

  it('reserves the target from draining until the takeover is published and keeps the move recoverable', async () => {
    const dbId = await createDatabase(lost, 'drain-db')
    const name = 'd1-drain-bound'
    await deployD1Worker(lost, name, dbId)
    const workerPath = `/api/v1/cells/${lost}/teams/${team}/workers/${name}`
    await markLost(lost)
    const beforePublications = await publicationCount(target)
    const started = await startPending(dbId, 'drain-key')
    const takeoverId = started.takeoverId as string
    const statusEventCount = async () =>
      Number(
        (
          await pool.query(
            `select count(*)::int as n from plane_events
              where kind='cell.status.changed' and resource_id=$1`,
            [target]
          )
        ).rows[0].n
      )
    const eventsBefore = await statusEventCount()

    // Before delivery: PENDING reserves the target.
    const beforeDelivery = await call('PUT', `/api/v1/cells/${target}/status`, {
      status: 'DRAINING',
    })
    expect(beforeDelivery.status).toBe(409)
    expect(beforeDelivery.body.error).toMatchObject({
      code: 'OF_CELL_DRAIN_BLOCKED',
      blockingOperations: [
        {
          kind: 'D1_TAKEOVER',
          takeoverId,
          databaseId: dbId,
          sourceCellId: lost,
          state: 'PENDING',
        },
      ],
    })
    expect((await call('GET', `/api/v1/cells/${target}`)).body.data.status).toBe('ACTIVE')
    expect(await publicationCount(target)).toBe(beforePublications)
    expect(await statusEventCount()).toBe(eventsBefore)

    // After delivery: RUNNING still reserves the target.
    const op = await takeoverOp(dbId)
    const pulled = await pullOp(target, op.id)
    expect((await status(takeoverId)).body.data.state).toBe('RUNNING')
    const afterDelivery = await call('PUT', `/api/v1/cells/${target}/status`, {
      status: 'DRAINING',
    })
    expect(afterDelivery.status).toBe(409)
    expect(afterDelivery.body.error).toMatchObject({
      code: 'OF_CELL_DRAIN_BLOCKED',
      blockingOperations: [
        expect.objectContaining({ takeoverId, kind: 'D1_TAKEOVER', state: 'RUNNING' }),
      ],
    })
    expect((await call('GET', `/api/v1/cells/${target}`)).body.data.status).toBe('ACTIVE')
    expect(await publicationCount(target)).toBe(beforePublications)
    expect(await statusEventCount()).toBe(eventsBefore)

    // The reservation is scoped to the takeover target: an unrelated cell
    // can still drain and reactivate while the takeover is active.
    const otherDrain = await call('PUT', `/api/v1/cells/${live}/status`, { status: 'DRAINING' })
    expect(otherDrain.status, JSON.stringify(otherDrain.body)).toBe(200)
    const otherActivate = await call('PUT', `/api/v1/cells/${live}/status`, { status: 'ACTIVE' })
    expect(otherActivate.status, JSON.stringify(otherActivate.body)).toBe(200)

    // A target left draining by a pre-upgrade overlap refuses DONE without
    // consuming the op, so the acknowledged promotion stays retryable.
    await pool.query(`update plane_cells set status='DRAINING' where cell_id=$1`, [target])
    const refused = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 5 },
    })
    expect(refused).toMatchObject({ acked: 0, malformed: 1, published: 0 })
    expect((await takeoverOp(dbId)).status).toBe('PENDING')
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: lost,
      writer_epoch: 1,
      writer_addr: null,
      writer_lsn: null,
    })
    expect(await publicationCount(target)).toBe(beforePublications)
    expect((await status(takeoverId)).body.data.state).toBe('RUNNING')
    expect((await call('PUT', `/api/v1/cells/${target}/status`, { status: 'ACTIVE' })).status).toBe(
      200
    )

    const done = await ackOp(target, Number(pulled.seq), {
      status: 'DONE',
      result: { epoch: 2, lsn: 5 },
    })
    expect(done).toMatchObject({ acked: 1, published: 1 })
    expect((await status(takeoverId)).body.data.state).toBe('DONE')
    expect(await databaseRow(dbId)).toMatchObject({
      cluster_id: target,
      writer_epoch: 2,
      writer_addr: WRITER_ADDR,
      writer_lsn: '5',
    })
    const publishedCount = await publicationCount(target)
    expect(publishedCount).toBe(beforePublications + 1)

    // After publication the committed promotion survives draining. The
    // dependent Worker is blocked only by the draining target and recovers
    // as soon as the target is activated again.
    const afterPublication = await call('PUT', `/api/v1/cells/${target}/status`, {
      status: 'DRAINING',
    })
    expect(afterPublication.status, JSON.stringify(afterPublication.body)).toBe(200)
    expect(afterPublication.body.data).toMatchObject({
      cellId: target,
      status: 'DRAINING',
      publicationRevision: null,
    })
    expect(await publicationCount(target)).toBe(publishedCount)
    expect((await status(takeoverId)).body.data).toMatchObject({
      state: 'DONE',
      epoch: 2,
      lsn: 5,
    })
    expect(await databaseRow(dbId)).toMatchObject({ cluster_id: target, writer_epoch: 2 })

    const drainingReport = await call('GET', `${workerPath}/transferability?target=${target}`)
    expect(drainingReport.status).toBe(200)
    expect(drainingReport.body.data.transferable).toBe(false)
    expect(drainingReport.body.data.blockers).toContainEqual(
      expect.objectContaining({ code: 'TARGET_NOT_ACTIVE' })
    )
    expect(drainingReport.body.data.blockers).not.toContainEqual(
      expect.objectContaining({ code: 'D1_CELL_LOCAL' })
    )
    const blockedMove = await call('POST', `${workerPath}/move`, { targetCellId: target })
    expect(blockedMove.status).toBe(409)
    expect(blockedMove.body.error).toMatchObject({
      code: 'OF_WORKER_MOVE_BLOCKED',
      blockers: [expect.objectContaining({ code: 'TARGET_NOT_ACTIVE' })],
    })

    const reactivated = await call('PUT', `/api/v1/cells/${target}/status`, {
      status: 'ACTIVE',
    })
    expect(reactivated.status, JSON.stringify(reactivated.body)).toBe(200)
    const moved = await call('POST', `${workerPath}/move`, { targetCellId: target })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    const moveId = moved.body.data.moveId as string
    const { rows: targetPubs } = await pool.query(
      `select revision, payload_digest, envelope_digest from plane_publications
        where cell_id=$1 order by revision desc limit 1`,
      [target]
    )
    await ackPublication(target, targetPubs[0])
    const move = await call('GET', `/api/v1/worker-moves/${moveId}`)
    expect(move.status).toBe(200)
    expect(move.body.data.state).toBe('DONE')
    const { rows: workerRows } = await pool.query(
      'select cluster_id from plane_workers where id=$1',
      [`${team}:${name}`]
    )
    expect(workerRows[0].cluster_id).toBe(target)
  })

  it('enforces d1 API-key scopes and exposes no takeover for old cells', async () => {
    const dbId = await createDatabase(lost, 'scoped-db')
    await markLost(lost)
    const readKey = await call('POST', '/api/v1/api-keys', {
      label: 'd1t-read',
      scopes: ['d1:read'],
    })
    const writeKey = await call('POST', '/api/v1/api-keys', {
      label: 'd1t-write',
      scopes: ['d1:write'],
    })
    expect(readKey.status).toBe(201)
    expect(writeKey.status).toBe(201)
    const readToken = readKey.body.data.key.token as string
    const writeToken = writeKey.body.data.key.token as string

    const denied = await takeover(
      lost,
      dbId,
      { targetCellId: target, callerKey: 'scope-key' },
      { ...json, authorization: `Bearer ${readToken}` }
    )
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('OF_API_KEY_SCOPE')

    const started = await takeover(
      lost,
      dbId,
      { targetCellId: target, callerKey: 'scope-key' },
      { ...json, authorization: `Bearer ${writeToken}` }
    )
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    const takeoverId = started.body.data.takeoverId as string

    const readStatus = await status(takeoverId, { authorization: `Bearer ${readToken}` })
    expect(readStatus.status).toBe(200)
    const writeStatus = await status(takeoverId, { authorization: `Bearer ${writeToken}` })
    expect(writeStatus.status).toBe(403)
    expect(writeStatus.body.error.code).toBe('OF_API_KEY_SCOPE')

    const missing = await status('d1t_does-not-exist')
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_D1_TAKEOVER_NOT_FOUND')
  })
})
