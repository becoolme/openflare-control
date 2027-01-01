/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * D1 database takeover reconciliation (#2476, #2505): redelivery of expired
 * delivered ops, unknown outcomes resolved through fresh target consultations,
 * retained DONE evidence applied by the background sweep, lock ordering, and
 * completed promotions preserved through a late destination-name conflict
 * until they can be published. Cell ACKs are simulated over the real internal
 * endpoints.
 */
import { expect, it } from 'vitest'
import { expireUndeliveredOps, sweepStuckJobs } from './jobSweeper.js'
import { reconcileActiveD1Takeovers } from './d1Takeover.js'
import {
  ALL_CAPS,
  d1TakeoverDescribe,
  WRITER_ADDR,
  STORE_A,
  useD1TakeoverHarness,
} from './testing/d1TakeoverE2e.js'

d1TakeoverDescribe('d1 database takeover reconciliation e2e', () => {
  const h = useD1TakeoverHarness()
  const {
    suffix,
    team,
    lost,
    target,
    auth,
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
  } = h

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
    await h.pool.query(
      `update plane_d1_ops set expires_at = now() - interval '26 hours' where id=$1`,
      [op.id]
    )
    const swept = await sweepStuckJobs(h.pool, { workerMoveSigning: h.signing })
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
    const client = await h.pool.connect()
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
        const { rows } = await h.pool.query(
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
      await h.pool.query(`update plane_d1_takeovers set state='FAILED' where takeover_id=$1`, [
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
    await h.pool.query(
      `update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1`,
      [op.id]
    )

    const client = await h.pool.connect()
    let transactionOpen = false
    try {
      // Force the expiry update to choose the row and wait for its lock, then
      // commit the state a racing pull would write: first delivery plus a
      // rolled-forward takeover deadline. Once the lock is released the row
      // must be re-checked instead of being expired from the stale candidate.
      await client.query('begin')
      transactionOpen = true
      await client.query('select id from plane_d1_ops where id=$1 for update', [op.id])
      const expiryPromise = expireUndeliveredOps(h.pool)
      let blocked = false
      for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
        const { rows } = await h.pool.query(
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
      await h.pool.query(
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

    const firstSweep = await sweepStuckJobs(h.pool, { workerMoveSigning: h.signing })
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
    await h.pool.query(
      `update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1`,
      [row.op_id]
    )
    const secondSweep = await sweepStuckJobs(h.pool, { workerMoveSigning: h.signing })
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
    await h.pool.query(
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
    const adopted = await sweepStuckJobs(h.pool, { workerMoveSigning: h.signing })
    expect(adopted.d1Takeovers.errors).toEqual([])
    let row = await takeoverRow(takeoverId)
    expect(row).toMatchObject({ state: 'RUNNING', op_id: adoptedId })
    expect(Number(row.op_attempt)).toBe(2)
    expect(await takeoverOps(dbId)).toHaveLength(2)

    await h.pool.query(
      `update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1`,
      [adoptedId]
    )
    const retried = await sweepStuckJobs(h.pool, { workerMoveSigning: h.signing })
    expect(retried.d1Takeovers.errors).toEqual([])
    row = await takeoverRow(takeoverId)
    expect(row.state).toBe('RUNNING')
    expect(Number(row.op_attempt)).toBe(3)
    expect(row.op_id).not.toBe(adoptedId)
    const ops = await takeoverOps(dbId)
    expect(ops).toHaveLength(3)
    expect(ops.map((op: any) => op.status)).toEqual(['FAILED', 'EXPIRED', 'PENDING'])

    await h.pool.query(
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
    await h.pool.query('delete from plane_d1_ops where cell_id=$1', [deletedTarget])
    await h.pool.query('delete from plane_cells where cell_id=$1', [deletedTarget])
    const before = await h.pool.query(
      `select count(*)::int as n from plane_d1_ops
        where takeover_id=$1 and cell_id=$2 and kind='TAKEOVER'`,
      [takeoverId, deletedTarget]
    )
    const swept = await reconcileActiveD1Takeovers(h.pool, h.signing)
    expect(swept.errors).toEqual([])
    const after = await h.pool.query(
      `select count(*)::int as n from plane_d1_ops
        where takeover_id=$1 and cell_id=$2 and kind='TAKEOVER'`,
      [takeoverId, deletedTarget]
    )
    expect(after.rows[0].n).toBe(before.rows[0].n)
    const resurrected = await h.pool.query('select 1 from plane_cells where cell_id=$1', [
      deletedTarget,
    ])
    expect(resurrected.rowCount).toBe(0)
    expect((await takeoverRow(takeoverId)).state).toBe('PENDING')

    await h.pool.query(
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

    await sweepStuckJobs(h.pool, { workerMoveSigning: h.signing })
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
    await h.pool.query('delete from plane_d1_ops where id=$1', [op.id])
    const swept = await expireUndeliveredOps(h.pool)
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
    await h.pool.query('delete from plane_d1_ops where id=$1', [op.id])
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
    const swept = await expireUndeliveredOps(h.pool)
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
    await h.pool.query(
      `update plane_d1_ops
          set status='DONE', result=$2::jsonb, finished_at=clock_timestamp()
        where id=$1`,
      [op.id, JSON.stringify({ epoch: 2, lsn: 14 })]
    )
    const swept = await sweepStuckJobs(h.pool, { workerMoveSigning: h.signing })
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
    await h.pool.query(
      `update plane_d1_ops
          set status='DONE', result=$2::jsonb, finished_at=clock_timestamp()
        where id=$1`,
      [op.id, JSON.stringify({ epoch: 2, lsn: 17 })]
    )

    const client = await h.pool.connect()
    let transactionOpen = false
    try {
      // The acknowledgement path takes the target cell lock before touching
      // op/takeover/database rows. Hold that lock and verify reconciliation
      // waits there instead of taking the same rows in the opposite order
      // while it prepares the atomic database move plus publication.
      await client.query('begin')
      transactionOpen = true
      await client.query('select 1 from plane_cells where cluster_id=$1 for update', [target])
      const reconcilePromise = reconcileActiveD1Takeovers(h.pool, h.signing)
      let blocked = false
      for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
        const { rows } = await h.pool.query(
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
      await h.pool.query(
        `update plane_d1_takeovers set state='FAILED'
          where takeover_id=$1 and state in ('PENDING','RUNNING')`,
        [takeoverId]
      )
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
    await h.pool.query(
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
    const desired = await h.app.request(`/api/internal/clusters/${target}/of/desired`, {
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
    await h.pool.query(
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
    await h.pool.query(`update plane_cells set status='DRAINING' where cell_id=$1`, [target])
    await h.pool.query('update plane_d1_databases set name=$2 where database_id=$1', [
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
    await h.pool.query(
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
    await h.pool.query(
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

    const desired = await h.app.request(`/api/internal/clusters/${target}/of/desired`, {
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
})
