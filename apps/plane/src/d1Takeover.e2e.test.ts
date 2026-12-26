/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * D1 database takeover off a LOST cell (#2468): guards, idempotent callerKey,
 * the TAKEOVER op payload, DONE moving the database and publishing the target
 * once, destination-name reservation, FAILED/EXPIRED leaving everything
 * unchanged, stale-epoch CAS, drain reservation, worker moves after takeover
 * and API-key scopes. Cell ACKs are simulated over the real internal
 * endpoints. Background reconciliation lives in d1TakeoverReconcile.e2e.test.ts.
 */
import { expect, it } from 'vitest'
import { sweepStuckJobs } from './jobSweeper.js'
import {
  ALL_CAPS,
  d1TakeoverDescribe,
  WRITER_ADDR,
  STORE_A,
  useD1TakeoverHarness,
} from './testing/d1TakeoverE2e.js'

d1TakeoverDescribe('d1 database takeover e2e', () => {
  const h = useD1TakeoverHarness()
  const {
    suffix,
    team,
    lost,
    target,
    otherStore,
    noCap,
    live,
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
    startPending,
    deployD1Worker,
    ackPublication,
  } = h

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
    await h.pool.query(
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
        await h.pool.query(
          'select count(*)::int as n from plane_d1_takeovers where database_id=$1',
          [dbId]
        )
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
      (
        await h.pool.query('select count(*)::int as n from plane_d1_ops where database_id=$1', [
          dbId,
        ])
      ).rows[0].n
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

    const reconciled = await sweepStuckJobs(h.pool, { workerMoveSigning: h.signing })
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
    const { rows: pubs } = await h.pool.query(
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
        await h.pool.query(
          'select count(*)::int as n from plane_d1_takeovers where database_id=$1',
          [dbId]
        )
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
    await h.pool.query(
      `update plane_d1_ops set expires_at = now() - interval '1 minute' where id=$1`,
      [retryOp.id]
    )
    await sweepStuckJobs(h.pool, { workerMoveSigning: h.signing })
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
    await h.pool.query(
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
    await h.pool.query(`update plane_cells set status='ACTIVE' where cell_id=$1`, [lost])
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
    const { rows: targetPubs } = await h.pool.query(
      `select revision, payload_digest, envelope_digest from plane_publications
        where cell_id=$1 order by revision desc limit 1`,
      [target]
    )
    await ackPublication(target, targetPubs[0])
    const move = await call('GET', `/api/v1/worker-moves/${moveId}`)
    expect(move.status).toBe(200)
    expect(move.body.data.state).toBe('DONE')
    const { rows: workerRows } = await h.pool.query(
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
          await h.pool.query(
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
    await h.pool.query(`update plane_cells set status='DRAINING' where cell_id=$1`, [target])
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
    const { rows: targetPubs } = await h.pool.query(
      `select revision, payload_digest, envelope_digest from plane_publications
        where cell_id=$1 order by revision desc limit 1`,
      [target]
    )
    await ackPublication(target, targetPubs[0])
    const move = await call('GET', `/api/v1/worker-moves/${moveId}`)
    expect(move.status).toBe(200)
    expect(move.body.data.state).toBe('DONE')
    const { rows: workerRows } = await h.pool.query(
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
