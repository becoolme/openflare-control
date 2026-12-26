/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Durable Object worker failover off a LOST cell (#2444): preconditions
 * (LOST source, shared placement store, target capability, DO classes,
 * move blockers, signing), the worker move starting at once, a target that
 * applies everything finishing without fences, a PARTIAL target getting one
 * fence op per class, a refused or expired fence failing the move,
 * idempotency, the job sweeper and API-key scopes. Cell ACKs are simulated
 * over the real internal endpoints.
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
import { sweepStuckJobs } from './jobSweeper.js'
import { WorkerMoveDoFailoverInactiveError, startWorkerMove } from './workerMoves.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'do-failover-e2e-token-0123456789abcdef'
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
const STORE_A = { fingerprint: 'a'.repeat(32), snapshotsEnabled: true, walEnabled: true }
const STORE_B = { fingerprint: 'b'.repeat(32), snapshotsEnabled: true, walEnabled: true }

maybe('durable object failover e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let signing: SnapshotSigningContext
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const team = `dof-team-${suffix}`
  const lost = `dof-lost-${suffix}`
  const target = `dof-tgt-${suffix}`
  const otherStore = `dof-oth-${suffix}`
  const noFence = `dof-nof-${suffix}`
  const live = `dof-live-${suffix}`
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

  async function provisionCell(cellId: string, capabilities: unknown) {
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities, status)
       values ($1,$1,$2::jsonb,'ACTIVE')`,
      [cellId, JSON.stringify(capabilities)]
    )
    await pool.query(`insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)`, [
      cellId,
      sha256(TOKEN),
    ])
  }

  const workerPath = (cellId: string, name: string) =>
    `/api/v1/cells/${cellId}/teams/${team}/workers/${name}`

  /** A worker on `cellId` with DO classes bound by its active version. */
  async function deployDoWorker(
    cellId: string,
    name: string,
    classNames: string[],
    extraBindings: unknown[] = []
  ): Promise<string> {
    const created = await call('POST', `/api/v1/cells/${cellId}/workers`, { teamId: team, name })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const workerId = `${team}:${name}`
    for (const className of classNames) {
      const cls = await call('POST', `${workerPath(cellId, name)}/durable-object-classes`, {
        className,
        enableSql: true,
      })
      expect(cls.status, JSON.stringify(cls.body)).toBe(201)
    }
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
    const deployed = await call('POST', `${workerPath(cellId, name)}/deploy`, {
      versionId: `v-${name}-${suffix}`,
      bundleSha256: digest,
      bundleBytes: bytes.byteLength,
      compatibilityDate: '2025-01-01',
      vars: {},
      bindings: [
        ...classNames.map((className) => ({
          name: className.toUpperCase(),
          type: 'DO',
          resourceId: `${workerId}:${className}`,
          permissionRead: true,
          permissionWrite: true,
        })),
        ...extraBindings,
      ],
      crons: [],
      activate: true,
      publish: true,
    })
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    return workerId
  }

  async function fenceOps(cellId: string, workerId: string): Promise<any[]> {
    const { rows } = await pool.query(
      `select id, kind, resource_key, payload, status from plane_cell_ops
        where cell_id=$1 and worker_id=$2 and kind='DO_FAILOVER_FENCE' order by resource_key`,
      [cellId, workerId]
    )
    return rows
  }

  async function pulledSeq(cellId: string, opId: string): Promise<number> {
    const res = await call('GET', `/api/internal/clusters/${cellId}/of/cell-ops`, undefined, auth)
    expect(res.status).toBe(200)
    const op = res.body.data.ops.find((entry: any) => entry.id === opId)
    expect(op, opId).toBeDefined()
    expect(op.kind).toBe('DO_FAILOVER_FENCE')
    return Number(op.seq)
  }

  async function ackOp(cellId: string, opId: string, ack: Record<string, unknown>) {
    const seq = await pulledSeq(cellId, opId)
    const res = await call('POST', `/api/internal/clusters/${cellId}/of/cell-ops/ack`, {
      acks: [{ seq, ...ack }],
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    return res.body
  }

  async function latestPublication(cellId: string): Promise<any | null> {
    const { rows } = await pool.query(
      `select revision, payload_digest, envelope_digest, ack_status, cause, envelope
         from plane_publications where cell_id=$1 order by revision desc limit 1`,
      [cellId]
    )
    return rows[0] ?? null
  }

  async function ackPublication(
    cellId: string,
    publication: any,
    partial = false,
    workerId?: string
  ) {
    const acked = await call('POST', `/api/internal/clusters/${cellId}/of/desired/ack`, {
      revision: Number(publication.revision),
      payloadDigest: publication.payload_digest,
      envelopeDigest: publication.envelope_digest,
      fenceRevision: Number(publication.revision),
      ...(partial
        ? {
            status: 'PARTIAL',
            reason: 'tenant-failed',
            tenantFailures: [
              {
                tenant: team,
                ...(workerId ? { workerIds: [workerId] } : {}),
                code: 'launch-failed',
                detail: 'do-placement-unavailable',
              },
            ],
          }
        : { status: 'APPLIED' }),
    })
    expect(acked.status, JSON.stringify(acked.body)).toBe(200)
  }

  async function startFailover(name: string, headers: Record<string, string> = json) {
    const started = await call(
      'POST',
      `${workerPath(lost, name)}/do-failover`,
      { targetCellId: target },
      headers
    )
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    return started.body.data
  }

  async function status(failoverId: string): Promise<any> {
    const res = await call('GET', `/api/v1/do-failovers/${failoverId}`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    return res.body.data
  }

  /** Start a failover and have the target refuse a class lease (PARTIAL):
   * the run fences every class. */
  async function startFencing(name: string, classNames: string[]) {
    const workerId = await deployDoWorker(lost, name, classNames)
    await markLost(lost)
    const started = await startFailover(name)
    expect(started.state).toBe('MOVING')
    const targetPub = await latestPublication(target)
    expect(targetPub.cause).toBe(`WORKER_MOVE_TARGET:${started.moveId}`)
    await ackPublication(target, targetPub, true, workerId)
    const fencing = await status(started.failoverId)
    expect(fencing.state).toBe('FENCING')
    expect(fencing.classes.map((entry: any) => entry.className)).toEqual(classNames)
    return {
      workerId,
      failoverId: started.failoverId as string,
      moveId: started.moveId as string,
      targetPub,
      fencing,
    }
  }

  async function workerCell(workerId: string): Promise<string> {
    const { rows } = await pool.query('select cluster_id from plane_workers where id=$1', [
      workerId,
    ])
    return String(rows[0].cluster_id)
  }

  async function moveCount(workerId: string): Promise<number> {
    const { rows } = await pool.query(
      'select count(*)::int as n from plane_worker_moves where worker_id=$1',
      [workerId]
    )
    return Number(rows[0].n)
  }

  async function markLost(cellId: string) {
    await pool.query(
      `update plane_cells
          set status='LOST', lost_generation=lost_generation+1,
              lost_reason='test loss', lost_declared_by='test', lost_declared_at=now()
        where cell_id=$1`,
      [cellId]
    )
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    signing = resolvePlaneSigningKey('do-failover-signing-secret-0123456789abcdef')
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      signing,
      secrets: createSecretsCipher('do-failover-secrets-key-0001'),
      activationAckTimeoutMs: 0,
    })
    await provisionCell(lost, { ...ALL_CAPS, doPlacementStore: STORE_A })
    await provisionCell(target, { ...ALL_CAPS, doPlacementStore: STORE_A })
    await provisionCell(otherStore, { ...ALL_CAPS, doPlacementStore: STORE_B })
    await provisionCell(noFence, { ...ALL_CAPS, doFailoverFence: false, doPlacementStore: STORE_A })
    await provisionCell(live, { ...ALL_CAPS, doPlacementStore: STORE_A })
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
  })

  afterEach(async () => {
    await pool.query(
      `update plane_cells
          set status='ACTIVE', lost_reason=null, lost_declared_by=null, lost_declared_at=null
        where cell_id=$1`,
      [lost]
    )
  })

  afterAll(async () => {
    await pool.end()
  })

  it('refuses a failover whose preconditions do not hold before issuing any op', async () => {
    const liveWorker = await deployDoWorker(live, 'on-live', ['Room'])
    const notLost = await call('POST', `${workerPath(live, 'on-live')}/do-failover`, {
      targetCellId: target,
    })
    expect(notLost.status, JSON.stringify(notLost.body)).toBe(409)
    expect(notLost.body.error.code).toBe('OF_DO_FAILOVER_SOURCE_NOT_LOST')
    expect(await fenceOps(target, liveWorker)).toEqual([])

    const roomWorker = await deployDoWorker(lost, 'refused', ['Room'])
    const plainWorker = await deployDoWorker(lost, 'plain', [])
    const crossWorker = await deployDoWorker(
      lost,
      'cross',
      [],
      [
        {
          name: 'OTHER',
          type: 'DO',
          resourceId: `${roomWorker}:Room`,
          permissionRead: true,
          permissionWrite: true,
        },
      ]
    )
    await markLost(lost)

    const mismatch = await call('POST', `${workerPath(lost, 'refused')}/do-failover`, {
      targetCellId: otherStore,
    })
    expect(mismatch.status, JSON.stringify(mismatch.body)).toBe(409)
    expect(mismatch.body.error.code).toBe('OF_DO_PLACEMENT_STORE_MISMATCH')
    expect(await fenceOps(otherStore, roomWorker)).toEqual([])

    const noCapability = await call('POST', `${workerPath(lost, 'refused')}/do-failover`, {
      targetCellId: noFence,
    })
    expect(noCapability.status, JSON.stringify(noCapability.body)).toBe(409)
    expect(JSON.stringify(noCapability.body.error)).toContain('doFailoverFence')
    expect(await fenceOps(noFence, roomWorker)).toEqual([])

    const sameCell = await call('POST', `${workerPath(lost, 'refused')}/do-failover`, {
      targetCellId: lost,
    })
    expect(sameCell.status).toBe(400)

    const notNeeded = await call('POST', `${workerPath(lost, 'plain')}/do-failover`, {
      targetCellId: target,
    })
    expect(notNeeded.status, JSON.stringify(notNeeded.body)).toBe(409)
    expect(notNeeded.body.error.code).toBe('OF_DO_FAILOVER_NOT_NEEDED')
    expect(await fenceOps(target, plainWorker)).toEqual([])

    // The binder of another Worker's class declares no class itself; give it
    // one so the cross-worker binding is what blocks.
    await pool.query(
      `insert into plane_do_classes (worker_id, class_name, unique_key, enable_sql)
       values ($1,'Own',$2,true)`,
      [crossWorker, sha256(`${crossWorker}:Own`)]
    )
    const blocked = await call('POST', `${workerPath(lost, 'cross')}/do-failover`, {
      targetCellId: target,
    })
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(409)
    expect(blocked.body.error.code).toBe('OF_WORKER_MOVE_BLOCKED')
    expect(blocked.body.error.blockers).toContainEqual(
      expect.objectContaining({ code: 'DO_CELL_LOCAL', binding: 'OTHER' })
    )
    expect(await fenceOps(target, crossWorker)).toEqual([])
    expect(
      (
        await pool.query(
          'select count(*)::int as n from plane_do_failovers where worker_id = any($1)',
          [[liveWorker, roomWorker, plainWorker, crossWorker]]
        )
      ).rows[0].n
    ).toBe(0)
  })

  it('does not start a move after its failover has been settled', async () => {
    const workerId = await deployDoWorker(lost, 'settled-start', ['Room'])
    await markLost(lost)
    const failoverId = `dof_settled_${suffix}`
    const moveId = `wmv_settled_${suffix}`
    await pool.query(
      `insert into plane_do_failovers
         (failover_id, worker_id, team_id, worker_name, source_cell_id, target_cell_id,
          state, source_lost_generation, finished_at)
       values ($1,$2,$3,$4,$5,$6,'FAILED',1,now())`,
      [failoverId, workerId, team, 'settled-start', lost, target]
    )

    await expect(
      startWorkerMove(
        { pool, signing },
        {
          sourceCellId: lost,
          targetCellId: target,
          teamId: team,
          name: 'settled-start',
          moveId,
          idempotencyKey: `settled-${suffix}`,
          actor: { kind: 'system', id: 'test' },
          doFailoverId: failoverId,
        }
      )
    ).rejects.toBeInstanceOf(WorkerMoveDoFailoverInactiveError)

    const generation = await pool.query(
      'select lost_generation from plane_cells where cell_id=$1',
      [lost]
    )
    const staleFailoverId = `dof_stale_${suffix}`
    await pool.query(
      `insert into plane_do_failovers
         (failover_id, worker_id, team_id, worker_name, source_cell_id, target_cell_id,
          state, source_lost_generation)
       values ($1,$2,$3,$4,$5,$6,'MOVING',$7)`,
      [
        staleFailoverId,
        workerId,
        team,
        'settled-start',
        lost,
        target,
        Number(generation.rows[0].lost_generation) - 1,
      ]
    )
    await expect(
      startWorkerMove(
        { pool, signing },
        {
          sourceCellId: lost,
          targetCellId: target,
          teamId: team,
          name: 'settled-start',
          moveId: `wmv_stale_${suffix}`,
          idempotencyKey: `stale-${suffix}`,
          actor: { kind: 'system', id: 'test' },
          doFailoverId: staleFailoverId,
        }
      )
    ).rejects.toBeInstanceOf(WorkerMoveDoFailoverInactiveError)
    expect(await moveCount(workerId)).toBe(0)
    await pool.query(
      `update plane_do_failovers
          set state='FAILED', finished_at=now(), updated_at=now()
        where failover_id=$1`,
      [staleFailoverId]
    )
  })

  it('moves the Worker at once and finishes without fences when the target takes over', async () => {
    const workerId = await deployDoWorker(lost, 'chat', ['Lobby', 'Room'])
    await markLost(lost)
    const path = `${workerPath(lost, 'chat')}/do-failover`
    const key = `dof-key-${suffix}`
    const keyed = { ...json, 'idempotency-key': key }
    const started = await startFailover('chat', keyed)
    expect(started).toMatchObject({
      state: 'MOVING',
      workerId,
      sourceCellId: lost,
      targetCellId: target,
      reason: null,
      classes: [],
    })
    const failoverId = started.failoverId as string
    expect(failoverId).toMatch(/^dof_/)
    const moveId = started.moveId as string
    expect(moveId).toMatch(/^wmv_/)
    expect(
      (await pool.query('select do_failover_id from plane_worker_moves where move_id=$1', [moveId]))
        .rows[0].do_failover_id
    ).toBe(failoverId)
    expect(await moveCount(workerId)).toBe(1)

    const retried = await call('POST', path, { targetCellId: target }, keyed)
    expect(retried.status).toBe(200)
    expect(retried.body.data.failoverId).toBe(failoverId)
    expect(await moveCount(workerId)).toBe(1)
    const conflict = await call('POST', path, { targetCellId: live }, keyed)
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('OF_DO_FAILOVER_IDEMPOTENCY_CONFLICT')
    const second = await call('POST', path, { targetCellId: target })
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('OF_DO_FAILOVER_ACTIVE')

    // The lost cell's leases expired: the target holds every class.
    const targetPub = await latestPublication(target)
    expect(targetPub.cause).toBe(`WORKER_MOVE_TARGET:${moveId}`)
    await ackPublication(target, targetPub)
    const done = await status(failoverId)
    expect(done).toMatchObject({ state: 'DONE', moveId, reason: null, classes: [] })
    expect(done.finishedAt).not.toBeNull()
    expect(await fenceOps(target, workerId)).toEqual([])
    expect(await workerCell(workerId)).toBe(target)
    expect((await call('GET', `/api/v1/worker-moves/${moveId}`)).body.data.state).toBe('DONE')
  })

  it('withdraws a pending move atomically when the source cell is readmitted', async () => {
    const workerId = await deployDoWorker(lost, 'readmit-moving', ['Room'])
    await markLost(lost)
    const started = await startFailover('readmit-moving')
    expect(started.state).toBe('MOVING')
    expect((await call('GET', `/api/v1/worker-moves/${started.moveId}`)).body.data.state).toBe(
      'PENDING'
    )

    const readmitted = await call('PUT', `/api/v1/cells/${lost}/status`, { status: 'ACTIVE' })
    expect(readmitted.status, JSON.stringify(readmitted.body)).toBe(200)
    expect(readmitted.body.data.publicationRevision).toEqual(expect.any(Number))

    const failed = await status(started.failoverId)
    expect(failed).toMatchObject({ state: 'FAILED', failedClass: null })
    expect(failed.reason).toContain('Source cell was readmitted')
    const move = await call('GET', `/api/v1/worker-moves/${started.moveId}`)
    expect(move.body.data).toMatchObject({ state: 'FAILED' })
    expect(move.body.data.reason).toContain('Source cell was readmitted')
    expect(await workerCell(workerId)).toBe(lost)
    expect(await fenceOps(target, workerId)).toEqual([])

    const cleanup = await latestPublication(target)
    expect(cleanup.cause).toBe(`WORKER_MOVE_ABORT:${started.moveId}`)
    const targetWorkerIds = (cleanup.envelope.payload.tenants ?? []).flatMap((tenant: any) =>
      (tenant.workers ?? []).map((worker: any) => worker.workerId)
    )
    expect(targetWorkerIds).not.toContain(workerId)
  })

  it('invalidates an undelivered fence atomically when the source cell is readmitted', async () => {
    const { workerId, failoverId, moveId, fencing } = await startFencing('readmit-fencing', [
      'Room',
    ])
    const opId = fencing.classes[0].opId as string

    const readmitted = await call('PUT', `/api/v1/cells/${lost}/status`, { status: 'ACTIVE' })
    expect(readmitted.status, JSON.stringify(readmitted.body)).toBe(200)
    expect((await status(failoverId)).state).toBe('FAILED')
    expect((await call('GET', `/api/v1/worker-moves/${moveId}`)).body.data.state).toBe('FAILED')
    const invalidated = await pool.query('select status,error from plane_cell_ops where id=$1', [
      opId,
    ])
    expect(invalidated.rows[0]).toMatchObject({ status: 'EXPIRED' })
    expect(invalidated.rows[0].error).toContain('invalidated: durable object failover ended')
    expect(await workerCell(workerId)).toBe(lost)
  })

  it('does not fence on an unrelated partial target publication', async () => {
    const workerId = await deployDoWorker(lost, 'unrelated-partial', ['Room'])
    await markLost(lost)
    const started = await startFailover('unrelated-partial')
    const movePub = await latestPublication(target)
    expect(movePub.cause).toBe(`WORKER_MOVE_TARGET:${started.moveId}`)

    // A later target-wide publication can be PARTIAL for reasons that have
    // nothing to do with this failover. The move reconciler tracks it, but
    // the failover must still require evidence from its own move publication.
    await deployDoWorker(target, 'plain-target', [])
    const unrelatedPub = await latestPublication(target)
    expect(unrelatedPub.cause).not.toBe(`WORKER_MOVE_TARGET:${started.moveId}`)
    await ackPublication(target, unrelatedPub, true)

    const waiting = await status(started.failoverId)
    expect(waiting.state).toBe('MOVING')
    expect(await fenceOps(target, workerId)).toEqual([])
    const tracked = await pool.query(
      'select target_publication_revision from plane_worker_moves where move_id=$1',
      [started.moveId]
    )
    expect(Number(tracked.rows[0].target_publication_revision)).toBe(Number(unrelatedPub.revision))

    // The active run is invalidated before the source may serve again.
    const readmitted = await call('PUT', `/api/v1/cells/${lost}/status`, { status: 'ACTIVE' })
    expect(readmitted.status, JSON.stringify(readmitted.body)).toBe(200)
    expect((await status(started.failoverId)).state).toBe('FAILED')
  })

  it('does not fence a run admitted for an earlier loss generation', async () => {
    const workerId = await deployDoWorker(lost, 'old-generation', ['Room'])
    await markLost(lost)
    const started = await startFailover('old-generation')
    const movePub = await latestPublication(target)
    expect(movePub.cause).toBe(`WORKER_MOVE_TARGET:${started.moveId}`)
    await ackPublication(target, movePub, true, workerId)

    // Simulate the narrow race/legacy shape the generation guard exists for:
    // the run is still active although its original loss declaration ended,
    // and the cell has since been declared lost again. The evidence is real,
    // but it belongs to the earlier declaration and must not fence it.
    await pool.query(`update plane_cells set status='ACTIVE' where cell_id=$1`, [lost])
    await markLost(lost)

    expect((await status(started.failoverId)).state).toBe('MOVING')
    expect(await fenceOps(target, workerId)).toEqual([])

    await pool.query(`update plane_cells set status='ACTIVE' where cell_id=$1`, [lost])
    await pool.query(
      `update plane_do_failovers
          set state='FAILED', finished_at=now(), updated_at=now()
        where failover_id=$1`,
      [started.failoverId]
    )
    await pool.query(
      `update plane_worker_moves
          set state='FAILED', finished_at=now(), updated_at=now()
        where move_id=$1`,
      [started.moveId]
    )
  })

  it('blocks readmission while a delivered fence can execute, then permits a fresh loss', async () => {
    const { workerId, failoverId, fencing } = await startFencing('reloss', ['Room'])
    const opId = fencing.classes[0].opId as string
    await pulledSeq(target, opId)

    const blocked = await call('PUT', `/api/v1/cells/${lost}/status`, { status: 'ACTIVE' })
    expect(blocked.status, JSON.stringify(blocked.body)).toBe(409)
    expect(blocked.body.error.code).toBe('OF_CELL_DO_FAILOVER_FENCE_ACTIVE')
    expect((await status(failoverId)).state).toBe('FENCING')

    // Once the signed payload deadline plus execution grace has passed, an
    // in-memory copy can no longer start. Readmission invalidates the ledger
    // copy and withdraws the first loss declaration's move.
    await pool.query(
      `update plane_cell_ops set expires_at=now() - interval '21 minutes' where id=$1`,
      [opId]
    )
    const readmitted = await call('PUT', `/api/v1/cells/${lost}/status`, { status: 'ACTIVE' })
    expect(readmitted.status, JSON.stringify(readmitted.body)).toBe(200)
    expect((await status(failoverId)).state).toBe('FAILED')
    const invalidated = await pool.query('select status,error from plane_cell_ops where id=$1', [
      opId,
    ])
    expect(invalidated.rows[0].status).toBe('EXPIRED')
    expect(invalidated.rows[0].error).toContain('invalidated: durable object failover ended')

    // A second loss is a new declaration generation. It admits a fresh run;
    // the expired first fence plays no part in it.
    const firstGeneration = await pool.query(
      'select source_lost_generation from plane_do_failovers where failover_id=$1',
      [failoverId]
    )
    await markLost(lost)
    const restarted = await startFailover('reloss')
    expect(restarted.failoverId).not.toBe(failoverId)
    const secondGeneration = await pool.query(
      'select source_lost_generation from plane_do_failovers where failover_id=$1',
      [restarted.failoverId]
    )
    expect(Number(secondGeneration.rows[0].source_lost_generation)).toBeGreaterThan(
      Number(firstGeneration.rows[0].source_lost_generation)
    )
    const secondPub = await latestPublication(target)
    expect(secondPub.cause).toBe(`WORKER_MOVE_TARGET:${restarted.moveId}`)
    await ackPublication(target, secondPub, true, workerId)
    expect((await status(restarted.failoverId)).state).toBe('FENCING')
    expect((await fenceOps(target, workerId)).some((op) => op.id !== opId)).toBe(true)

    // Leave no active run behind for the shared sweeper tests.
    const cleared = await call('PUT', `/api/v1/cells/${lost}/status`, { status: 'ACTIVE' })
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200)
    expect((await status(restarted.failoverId)).state).toBe('FAILED')
  })

  it('fences every class once the target applies partially, then finishes the move', async () => {
    const { workerId, failoverId, moveId, targetPub, fencing } = await startFencing('fenced', [
      'Lobby',
      'Room',
    ])
    expect(fencing.classes.map((entry: any) => entry.status)).toEqual(['PENDING', 'PENDING'])
    const ops = await fenceOps(target, workerId)
    expect(ops).toHaveLength(2)
    const { rows: classRows } = await pool.query(
      'select unique_key from plane_do_classes where worker_id=$1',
      [workerId]
    )
    for (const op of ops) {
      expect(op.payload).toEqual({ workerId, classKey: op.resource_key, lostCellId: lost })
    }
    expect(ops.map((op) => op.resource_key).sort()).toEqual(
      classRows.map((row) => row.unique_key).sort()
    )
    // Reads do not fence twice.
    await status(failoverId)
    expect(await fenceOps(target, workerId)).toHaveLength(2)

    const [lobbyOp, roomOp] = fencing.classes.map((entry: any) => entry.opId)
    // A malformed DONE is not accepted: the fence stays pending.
    const malformed = await ackOp(target, lobbyOp, {
      status: 'DONE',
      result: { fencedEpoch: 3, targetEpoch: 9, alreadyFenced: false, noRecord: false },
    })
    expect(JSON.stringify(malformed)).toContain('malformed')
    expect(
      (await pool.query('select status from plane_cell_ops where id=$1', [lobbyOp])).rows[0].status
    ).toBe('PENDING')
    await ackOp(target, lobbyOp, {
      status: 'DONE',
      result: { fencedEpoch: 3, targetEpoch: 4, alreadyFenced: false, noRecord: false },
    })
    // The target acquired Room on its own after the lost lease expired.
    await ackOp(target, roomOp, {
      status: 'FAILED',
      error: 'precondition: record is held by another cell',
    })
    const waiting = await status(failoverId)
    expect(waiting.state).toBe('FENCING')
    expect(waiting.classes).toEqual([
      expect.objectContaining({
        className: 'Lobby',
        status: 'DONE',
        fencedEpoch: 3,
        targetEpoch: 4,
        noRecord: false,
      }),
      expect.objectContaining({
        className: 'Room',
        status: 'FAILED',
        error: 'precondition: record is held by another cell',
      }),
    ])

    // The target retries the lease past the fence and reports everything applied.
    await ackPublication(target, targetPub)
    const done = await status(failoverId)
    expect(done).toMatchObject({ state: 'DONE', moveId, reason: null, failedClass: null })
    expect(await workerCell(workerId)).toBe(target)
  })

  it('fails the move and the run when the target refuses a fence', async () => {
    const { workerId, failoverId, moveId, fencing } = await startFencing('stale', ['Room'])
    await ackOp(target, fencing.classes[0].opId, { status: 'FAILED', error: 'worker.undeployed' })
    const failed = await status(failoverId)
    expect(failed).toMatchObject({ state: 'FAILED', failedClass: 'Room', moveId })
    expect(failed.reason).toContain('rejected: worker.undeployed')
    expect(failed.classes[0]).toMatchObject({
      status: 'FAILED',
      error: 'rejected: worker.undeployed',
    })
    expect((await call('GET', `/api/v1/worker-moves/${moveId}`)).body.data.state).toBe('FAILED')
    expect(await workerCell(workerId)).toBe(lost)

    // A new run may start once the failed one is terminal.
    const retry = await startFailover('stale')
    expect(retry.failoverId).not.toBe(failoverId)
    expect(retry.state).toBe('MOVING')
    expect(retry.moveId).not.toBe(moveId)
    await ackPublication(target, await latestPublication(target), true, workerId)
    const fencingAgain = await status(retry.failoverId)
    await ackOp(target, fencingAgain.classes[0].opId, {
      status: 'FAILED',
      error: 'store: object store unavailable',
    })
    expect((await status(retry.failoverId)).reason).toContain('store: object store unavailable')
  })

  it('advances runs through the job sweeper', async () => {
    const workerId = await deployDoWorker(lost, 'swept', ['Room'])
    await markLost(lost)
    const started = await startFailover('swept')
    const failoverId = started.failoverId as string
    const state = async () =>
      (await pool.query('select state from plane_do_failovers where failover_id=$1', [failoverId]))
        .rows[0].state
    const targetPub = await latestPublication(target)
    await ackPublication(target, targetPub, true, workerId)
    await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(await state()).toBe('FENCING')
    const [op] = await fenceOps(target, workerId)
    await ackOp(target, op.id, {
      status: 'DONE',
      result: { fencedEpoch: 7, targetEpoch: 8, alreadyFenced: true, noRecord: false },
    })
    await ackPublication(target, targetPub)
    await sweepStuckJobs(pool, { workerMoveSigning: signing })
    expect(await state()).toBe('DONE')
    expect(await workerCell(workerId)).toBe(target)
  })

  it('fails a run whose fence the target never ran', async () => {
    const { workerId, failoverId, fencing } = await startFencing('expired', ['Room'])
    await pool.query(
      `update plane_cell_ops set expires_at=now() - interval '1 minute' where id=$1`,
      [fencing.classes[0].opId]
    )
    await sweepStuckJobs(pool, { workerMoveSigning: signing })
    const failed = await status(failoverId)
    expect(failed).toMatchObject({ state: 'FAILED', failedClass: 'Room' })
    expect(failed.reason).toContain('expired')
    expect(await workerCell(workerId)).toBe(lost)
  })

  it('refuses a failover when the plane cannot sign publications', async () => {
    const workerId = await deployDoWorker(lost, 'unsigned', ['Room'])
    await markLost(lost)
    const unsigned = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new MemoryBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('do-failover-secrets-key-0001'),
      activationAckTimeoutMs: 0,
    })
    const res = await unsigned.request(`${workerPath(lost, 'unsigned')}/do-failover`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ targetCellId: target }),
    })
    expect(res.status).toBe(503)
    expect(
      (
        await pool.query('select count(*)::int as n from plane_do_failovers where worker_id=$1', [
          workerId,
        ])
      ).rows[0].n
    ).toBe(0)
  })

  it('enforces workers API-key scopes', async () => {
    await deployDoWorker(lost, 'scoped', ['Room'])
    await markLost(lost)
    const readKey = await call('POST', '/api/v1/api-keys', {
      label: 'dof-read',
      scopes: ['workers:read'],
    })
    const writeKey = await call('POST', '/api/v1/api-keys', {
      label: 'dof-write',
      scopes: ['workers:write'],
    })
    expect(readKey.status).toBe(201)
    expect(writeKey.status).toBe(201)
    const readToken = readKey.body.data.key.token as string
    const writeToken = writeKey.body.data.key.token as string
    const path = `${workerPath(lost, 'scoped')}/do-failover`

    const withRead = await call(
      'POST',
      path,
      { targetCellId: target },
      { ...json, authorization: `Bearer ${readToken}` }
    )
    expect(withRead.status).toBe(403)
    expect(withRead.body.error.code).toBe('OF_API_KEY_SCOPE')

    const withWrite = await call(
      'POST',
      path,
      { targetCellId: target },
      { ...json, authorization: `Bearer ${writeToken}` }
    )
    expect(withWrite.status, JSON.stringify(withWrite.body)).toBe(200)
    const failoverId = withWrite.body.data.failoverId as string

    const readStatus = await call('GET', `/api/v1/do-failovers/${failoverId}`, undefined, {
      authorization: `Bearer ${readToken}`,
    })
    expect(readStatus.status).toBe(200)
    const writeStatus = await call('GET', `/api/v1/do-failovers/${failoverId}`, undefined, {
      authorization: `Bearer ${writeToken}`,
    })
    expect(writeStatus.status).toBe(403)
  })
})
