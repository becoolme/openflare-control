/**
 * D1 database takeover off a LOST cell (#2468).
 *
 * A D1 database is cell-local (`plane_d1_databases.cluster_id`), so a worker
 * bound to one cannot move off a lost cell by the ordinary move path. When
 * two cells share the same object-store persistence (`d1Store.fingerprint`),
 * the target cell can rebuild the writer from the object store and advance
 * the writer epoch by one without a follower.
 *
 * One takeover is one durable row in `plane_d1_takeovers` plus one TAKEOVER op
 * on the target cell:
 *
 * - PENDING: the row exists and the op waits for the target cell.
 * - RUNNING: the target cell pulled the op.
 * - DONE: the target acknowledged a well-formed writer result, the database
 *   catalog row moved to the target cell, and the target cell was published
 *   in the same transaction.
 * - FAILED: the target refused or expired the op, or the writer epoch CAS
 *   lost (a newer writer exists). Nothing about the database changed.
 */
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { OfControlError, type SnapshotSigningContext } from 'openflare-control'
import { logPlaneEvent } from './observability.js'
import { publishCellInTransaction } from './publish.js'
import { createPlaneCellTx } from './planeCellTx.js'
import { findD1DestinationConflict } from './d1Names.js'
import type { Row } from './storeRows.js'

type Queryable = Pool | PoolClient

export const D1_TAKEOVER_CAPABILITY = 'd1Takeover'
export const D1_TAKEOVER_OP_KIND = 'TAKEOVER'
export const D1_TAKEOVER_STATES = ['PENDING', 'RUNNING', 'DONE', 'FAILED'] as const
export type D1TakeoverState = (typeof D1_TAKEOVER_STATES)[number]
export const D1_TAKEOVER_ACTIVE_STATES: readonly D1TakeoverState[] = ['PENDING', 'RUNNING']
export const D1_TAKEOVER_ID_RE = /^d1t_[A-Za-z0-9][A-Za-z0-9._-]{0,123}$/
export const D1_TAKEOVER_IDEMPOTENCY_KEY_MAX = 255

const ERROR_MESSAGE_MAX = 1024
const LSN_MAX = Number.MAX_SAFE_INTEGER

export interface D1TakeoverOpPayload {
  expectedEpoch: number
  writerAddr?: string
  reason?: string
}

export interface D1TakeoverDone {
  epoch: number
  lsn: number
}

export interface D1TakeoverView {
  takeoverId: string
  databaseId: string
  sourceCellId: string
  targetCellId: string
  state: D1TakeoverState
  epoch: number | null
  lsn: number | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: string
  updatedAt: string
}

interface D1TakeoverRow {
  takeoverId: string
  databaseId: string
  databaseName: string
  teamId: string
  sourceCellId: string
  targetCellId: string
  opId: string
  callerKey: string
  state: D1TakeoverState
  expectedEpoch: number
  writerAddr: string | null
  epoch: number | null
  lsn: number | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: Date
  updatedAt: Date
}

export function d1TakeoverNotFound(): OfControlError {
  return new OfControlError(404, 'D1 database takeover not found', 'OF_D1_TAKEOVER_NOT_FOUND')
}

export interface CellBlockingOperation {
  kind: 'D1_TAKEOVER'
  takeoverId: string
  databaseId: string
  sourceCellId: string
  state: D1TakeoverState
}

/** 409 with the active operations that reserve a cell from draining. */
export class CellDrainBlockedError extends OfControlError {
  readonly blockingOperations: CellBlockingOperation[]

  constructor(cellId: string, blockingOperations: CellBlockingOperation[]) {
    const operations = blockingOperations
      .map((operation) => `${operation.kind} ${operation.takeoverId}`)
      .join(', ')
    super(
      409,
      `Cell ${cellId} cannot drain while target operations are active: ${operations}`,
      'OF_CELL_DRAIN_BLOCKED'
    )
    this.name = 'CellDrainBlockedError'
    this.blockingOperations = blockingOperations
  }

  get responseFields(): { blockingOperations: CellBlockingOperation[] } {
    return { blockingOperations: this.blockingOperations }
  }
}

/** Active D1 takeovers that reserve a cell as their target. */
export async function activeCellBlockingOperations(
  db: Queryable,
  cellId: string
): Promise<CellBlockingOperation[]> {
  const { rows } = await db.query(
    `select takeover_id, database_id, source_cell_id, state
       from plane_d1_takeovers
      where target_cell_id=$1 and state in ('PENDING','RUNNING')
      order by created_at, takeover_id`,
    [cellId]
  )
  return (rows as Row[]).map((row) => ({
    kind: 'D1_TAKEOVER',
    takeoverId: String(row.takeover_id),
    databaseId: String(row.database_id),
    sourceCellId: String(row.source_cell_id),
    state: String(row.state) as D1TakeoverState,
  }))
}

export function generateD1TakeoverId(): string {
  return `d1t_${randomUUID()}`
}

export function parseD1TakeoverDone(
  expectedEpoch: unknown,
  result: unknown
): D1TakeoverDone | null {
  if (
    typeof expectedEpoch !== 'number' ||
    !Number.isSafeInteger(expectedEpoch) ||
    expectedEpoch < 1
  )
    return null
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  const record = result as Record<string, unknown>
  if (record.success === false) return null
  const epoch = record.epoch
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) return null
  if (epoch !== expectedEpoch + 1) return null
  const lsn = record.lsn
  if (typeof lsn !== 'number' || !Number.isSafeInteger(lsn) || lsn < 0 || lsn > LSN_MAX) return null
  return { epoch, lsn }
}

function cleanText(value: string, max: number): string {
  return (
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
  )
}

export function d1TakeoverFailure(
  status: 'FAILED' | 'EXPIRED',
  error: unknown
): { errorCode: string; errorMessage: string } {
  if (status === 'EXPIRED') {
    const raw = typeof error === 'string' ? cleanText(error, ERROR_MESSAGE_MAX) : ''
    return {
      errorCode: 'D1_TAKEOVER_EXPIRED',
      errorMessage: raw || 'takeover operation expired before the target cell acknowledged it',
    }
  }
  const raw = typeof error === 'string' ? cleanText(error, ERROR_MESSAGE_MAX) : ''
  if (!raw) return { errorCode: 'D1_TAKEOVER_FAILED', errorMessage: 'takeover operation failed' }
  const code = /^([A-Z][A-Z0-9_]{0,63}):/.exec(raw)?.[1]
  return { errorCode: code ?? 'D1_TAKEOVER_FAILED', errorMessage: raw }
}

function dateValue(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value))
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : null
}

function parseRow(row: Row): D1TakeoverRow {
  return {
    takeoverId: String(row.takeover_id),
    databaseId: String(row.database_id),
    databaseName: String(row.database_name),
    teamId: String(row.team_id),
    sourceCellId: String(row.source_cell_id),
    targetCellId: String(row.target_cell_id),
    opId: String(row.op_id),
    callerKey: String(row.caller_key),
    state: String(row.state) as D1TakeoverState,
    expectedEpoch: Number(row.expected_epoch),
    writerAddr: row.writer_addr == null ? null : String(row.writer_addr),
    epoch: nullableNumber(row.epoch),
    lsn: nullableNumber(row.lsn),
    errorCode: row.error_code == null ? null : String(row.error_code),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    createdAt: dateValue(row.created_at),
    updatedAt: dateValue(row.updated_at),
  }
}

function mapView(row: D1TakeoverRow): D1TakeoverView {
  return {
    takeoverId: row.takeoverId,
    databaseId: row.databaseId,
    sourceCellId: row.sourceCellId,
    targetCellId: row.targetCellId,
    state: row.state,
    epoch: row.epoch,
    lsn: row.lsn,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

async function getRow(
  db: Queryable,
  takeoverId: string,
  lock = false
): Promise<D1TakeoverRow | null> {
  const { rows } = await db.query(
    lock
      ? 'select * from plane_d1_takeovers where takeover_id=$1 for update'
      : 'select * from plane_d1_takeovers where takeover_id=$1',
    [takeoverId]
  )
  const row = rows[0] as Row | undefined
  return row ? parseRow(row) : null
}

async function getRowByOp(
  db: Queryable,
  opId: string,
  lock = false
): Promise<D1TakeoverRow | null> {
  const { rows } = await db.query(
    lock
      ? 'select * from plane_d1_takeovers where op_id=$1 for update'
      : 'select * from plane_d1_takeovers where op_id=$1',
    [opId]
  )
  const row = rows[0] as Row | undefined
  return row ? parseRow(row) : null
}

export async function findExistingD1Takeover(
  db: Queryable,
  input: { databaseId: string; callerKey: string }
): Promise<string | null> {
  const { rows } = await db.query(
    'select takeover_id from plane_d1_takeovers where database_id=$1 and caller_key=$2',
    [input.databaseId, input.callerKey]
  )
  const row = rows[0] as Row | undefined
  return row ? String(row.takeover_id) : null
}

export async function readD1Takeover(
  db: Queryable,
  takeoverId: string
): Promise<D1TakeoverView | null> {
  const row = await getRow(db, takeoverId)
  return row ? mapView(row) : null
}

async function markFailed(
  db: Queryable,
  takeoverId: string,
  failure: { errorCode: string; errorMessage: string },
  log = false
): Promise<void> {
  const updated = await db.query(
    `update plane_d1_takeovers
        set state='FAILED', error_code=$2, error_message=$3, updated_at=now()
      where takeover_id=$1 and state in ('PENDING','RUNNING')
      returning takeover_id`,
    [takeoverId, failure.errorCode, failure.errorMessage]
  )
  if (log && (updated.rowCount ?? 0) > 0) {
    logPlaneEvent('warn', 'd1 database takeover failed', {
      details: { takeoverId, ...failure },
    })
  }
}

/**
 * Bring a takeover's state in line with its op without consuming anything:
 * a delivered op reads RUNNING, an expired/failed op becomes FAILED, and a
 * promotion whose publication was blocked by a late destination-name conflict
 * is retried once the conflict is gone.
 */
export async function reconcileD1Takeover(
  db: Queryable,
  takeoverId: string,
  signing?: SnapshotSigningContext | null
): Promise<D1TakeoverView | null> {
  const outcome = await reconcileD1TakeoverOutcome(db, takeoverId, signing)
  return outcome.view
}

interface D1TakeoverReconcileOutcome {
  view: D1TakeoverView | null
  published: boolean
}

async function reconcileD1TakeoverOutcome(
  db: Queryable,
  takeoverId: string,
  signing?: SnapshotSigningContext | null
): Promise<D1TakeoverReconcileOutcome> {
  let row = await getRow(db, takeoverId)
  if (!row) return { view: null, published: false }
  if (
    (row.state === 'PENDING' || row.state === 'RUNNING') &&
    (row.epoch === null) !== (row.lsn === null)
  ) {
    await markFailed(db, takeoverId, {
      errorCode: 'D1_TAKEOVER_STALE_EPOCH',
      errorMessage: 'stored takeover promotion result is incomplete',
    })
    row = (await getRow(db, takeoverId)) ?? row
  }
  if (row.state === 'PENDING' || row.state === 'RUNNING') {
    if (row.epoch === null || row.lsn === null) {
      const { rows } = await db.query(
        `select status, error, delivered_at,
                (expires_at is not null and expires_at <= now()) as expired
           from plane_d1_ops where id=$1`,
        [row.opId]
      )
      const op = rows[0] as Row | undefined
      if (!op) {
        await markFailed(db, takeoverId, {
          errorCode: 'D1_TAKEOVER_EXPIRED',
          errorMessage: 'takeover operation no longer exists',
        })
      } else if (op.status === 'FAILED' || op.status === 'EXPIRED') {
        await markFailed(
          db,
          takeoverId,
          d1TakeoverFailure(op.status === 'EXPIRED' ? 'EXPIRED' : 'FAILED', op.error)
        )
      } else if (op.status === 'PENDING' && op.delivered_at == null && op.expired === true) {
        await markFailed(db, takeoverId, {
          errorCode: 'D1_TAKEOVER_EXPIRED',
          errorMessage: 'takeover operation expired before the target cell received it',
        })
      } else if (op.status === 'PENDING' && op.delivered_at != null && row.state === 'PENDING') {
        await db.query(
          `update plane_d1_takeovers
              set state='RUNNING', updated_at=now()
            where takeover_id=$1 and state='PENDING'`,
          [takeoverId]
        )
      }
      row = (await getRow(db, takeoverId)) ?? row
    }

    // A valid DONE ack whose destination name conflicted keeps the promoted
    // epoch/lsn on the active row. Retry the catalog move and publication once
    // the conflict is removed, without requiring the target cell to resend the
    // ack.
    if (row.state !== 'DONE' && row.state !== 'FAILED' && row.epoch !== null && row.lsn !== null) {
      const done = parseD1TakeoverDone(row.expectedEpoch, { epoch: row.epoch, lsn: row.lsn })
      if (!done) {
        await markFailed(db, takeoverId, {
          errorCode: 'D1_TAKEOVER_STALE_EPOCH',
          errorMessage: 'stored takeover promotion result is invalid',
        })
      } else if (signing) {
        const published = await completeStoredD1TakeoverPromotion(db, row, signing)
        return { view: await readViewRow(db, takeoverId), published }
      }
    }
  }
  const next = await getRow(db, takeoverId)
  return { view: next ? mapView(next) : null, published: false }
}

async function readViewRow(db: Queryable, takeoverId: string): Promise<D1TakeoverView | null> {
  const next = await getRow(db, takeoverId)
  return next ? mapView(next) : null
}

async function completeStoredD1TakeoverPromotion(
  db: Queryable,
  row: D1TakeoverRow,
  signing: SnapshotSigningContext
): Promise<boolean> {
  const connect = (db as { connect?: unknown }).connect
  const complete = async (client: PoolClient): Promise<boolean> => {
    const locked = await getRow(client, row.takeoverId, true)
    if (
      !locked ||
      locked.state === 'DONE' ||
      locked.state === 'FAILED' ||
      locked.epoch === null ||
      locked.lsn === null
    ) {
      return false
    }
    const stored = parseD1TakeoverDone(locked.expectedEpoch, {
      epoch: locked.epoch,
      lsn: locked.lsn,
    })
    if (!stored) return false
    // Keep the preserved promotion until the target is ACTIVE again, the
    // same rule the ack path applies.
    if ((await d1TakeoverTargetStatus(client, locked.targetCellId)) !== 'ACTIVE') return false
    const outcome = await applyD1TakeoverPromotion(client, locked, stored, signing)
    return outcome.published
  }
  if (typeof connect === 'function') {
    // Same lock order as the ack path: target cell row first, then the
    // takeover row, database row and publication. Unlike a cell request, a
    // status read or sweep must not resurrect a deleted target cell row, so
    // fail the preserved promotion instead of using the cell-transaction
    // bootstrap insert.
    const client = await (db as Pool).connect()
    try {
      await client.query('begin')
      const cell = await client.query('select 1 from plane_cells where cluster_id=$1 for update', [
        row.targetCellId,
      ])
      let published = false
      if ((cell.rowCount ?? 0) === 0) {
        const locked = await getRow(client, row.takeoverId, true)
        if (locked && locked.state !== 'DONE' && locked.state !== 'FAILED') {
          await markFailed(
            client,
            row.takeoverId,
            {
              errorCode: 'D1_TAKEOVER_FAILED',
              errorMessage: `target cell ${row.targetCellId} no longer exists`,
            },
            true
          )
        }
      } else {
        published = await complete(client)
      }
      await client.query('commit')
      return published
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }
  // A caller-supplied PoolClient owns its transaction and lock order.
  return complete(db as PoolClient)
}

async function recordD1TakeoverConflict(
  client: PoolClient,
  row: D1TakeoverRow,
  done: D1TakeoverDone,
  message: string
): Promise<void> {
  const text = cleanText(message, ERROR_MESSAGE_MAX)
  if (
    row.state === 'RUNNING' &&
    row.epoch === done.epoch &&
    row.lsn === done.lsn &&
    row.errorCode === 'D1_TAKEOVER_NAME_CONFLICT' &&
    row.errorMessage === text
  )
    return
  await client.query(
    `update plane_d1_takeovers
        set state='RUNNING', epoch=$2, lsn=$3,
            error_code='D1_TAKEOVER_NAME_CONFLICT', error_message=$4,
            updated_at=now()
      where takeover_id=$1 and state in ('PENDING','RUNNING')`,
    [row.takeoverId, done.epoch, done.lsn, text]
  )
  logPlaneEvent('warn', 'd1 database takeover promotion blocked by name conflict', {
    details: { takeoverId: row.takeoverId, databaseId: row.databaseId, ...done },
  })
}

async function applyD1TakeoverPromotion(
  client: PoolClient,
  row: D1TakeoverRow,
  done: D1TakeoverDone,
  signing: SnapshotSigningContext
): Promise<{ published: boolean; state: 'RUNNING' | 'DONE' | 'FAILED' }> {
  const { rows: dbRows } = await client.query(
    `select database_id, team_id, name, cluster_id, writer_epoch
       from plane_d1_databases where database_id=$1 for update`,
    [row.databaseId]
  )
  const database = dbRows[0] as Row | undefined
  if (!database) {
    await markFailed(client, row.takeoverId, {
      errorCode: 'D1_TAKEOVER_STALE_EPOCH',
      errorMessage: 'D1 database no longer exists',
    })
    return { published: false, state: 'FAILED' }
  }
  if (String(database.cluster_id) !== row.sourceCellId) {
    await markFailed(client, row.takeoverId, {
      errorCode: 'D1_TAKEOVER_STALE_EPOCH',
      errorMessage: `D1 database no longer lives on source cell ${row.sourceCellId}`,
    })
    return { published: false, state: 'FAILED' }
  }
  if (String(database.name) !== row.databaseName) {
    await markFailed(client, row.takeoverId, {
      errorCode: 'D1_TAKEOVER_STALE_EPOCH',
      errorMessage: `D1 database was renamed to ${String(database.name)} after takeover admission`,
    })
    return { published: false, state: 'FAILED' }
  }
  const { rows: sourceCells } = await client.query(
    'select status from plane_cells where cell_id=$1',
    [row.sourceCellId]
  )
  if (String((sourceCells[0] as Row | undefined)?.status ?? '') !== 'LOST') {
    await markFailed(
      client,
      row.takeoverId,
      {
        errorCode: 'D1_TAKEOVER_SOURCE_NOT_LOST',
        errorMessage: `source cell ${row.sourceCellId} is no longer LOST`,
      },
      true
    )
    return { published: false, state: 'FAILED' }
  }
  const conflict = await findD1DestinationConflict(client, {
    teamId: String(database.team_id),
    cellId: row.targetCellId,
    name: row.databaseName,
    exceptDatabaseId: row.databaseId,
    exceptTakeoverId: row.takeoverId,
  })
  if (conflict) {
    const message =
      conflict.kind === 'database'
        ? `target cell ${row.targetCellId} already has a D1 database named ${row.databaseName}`
        : `target cell ${row.targetCellId} already reserves D1 database name ${row.databaseName} for takeover ${conflict.id}`
    await recordD1TakeoverConflict(client, row, done, message)
    return { published: false, state: 'RUNNING' }
  }
  const changed = await client.query(
    `update plane_d1_databases
        set cluster_id=$2,
            writer_epoch=$3,
            writer_addr=$4,
            writer_lsn=$5,
            writer_updated_at=now()
      where database_id=$1 and cluster_id=$6 and writer_epoch < $3
      returning database_id`,
    [row.databaseId, row.targetCellId, done.epoch, row.writerAddr, done.lsn, row.sourceCellId]
  )
  if ((changed.rowCount ?? 0) === 0) {
    await markFailed(
      client,
      row.takeoverId,
      {
        errorCode: 'D1_TAKEOVER_STALE_EPOCH',
        errorMessage: `writer epoch advanced past ${row.expectedEpoch} before the takeover completed`,
      },
      true
    )
    return { published: false, state: 'FAILED' }
  }
  // Publishing in the same transaction is the split-brain fence: a moved
  // database is never committed without the signed desired revision that
  // points the target cell at the new writer.
  await publishCellInTransaction(createPlaneCellTx(client, row.targetCellId), {
    cellId: row.targetCellId,
    signing,
    cause: 'D1_TAKEOVER',
  })
  await client.query(
    `update plane_d1_takeovers
        set state='DONE', epoch=$2, lsn=$3, error_code=null, error_message=null,
            updated_at=now()
      where takeover_id=$1 and state in ('PENDING','RUNNING')`,
    [row.takeoverId, done.epoch, done.lsn]
  )
  logPlaneEvent('info', 'd1 database takeover completed', {
    details: {
      takeoverId: row.takeoverId,
      databaseId: row.databaseId,
      sourceCellId: row.sourceCellId,
      targetCellId: row.targetCellId,
      epoch: done.epoch,
      lsn: done.lsn,
    },
  })
  return { published: true, state: 'DONE' }
}

export class D1TakeoverRejected extends Error {}

/** A takeover only publishes on an ACTIVE target: a legacy or manual drain
 *  must not receive the promoted database. Leaves the op and takeover active
 *  so the promotion can be retried once an operator reactivates the cell. */
async function d1TakeoverTargetStatus(client: Queryable, targetCellId: string): Promise<string> {
  const { rows } = await client.query('select status from plane_cells where cell_id=$1', [
    targetCellId,
  ])
  return String((rows[0] as Row | undefined)?.status ?? 'ACTIVE')
}

async function assertD1TakeoverTargetActive(client: Queryable, row: D1TakeoverRow): Promise<void> {
  const targetStatus = await d1TakeoverTargetStatus(client, row.targetCellId)
  if (targetStatus !== 'ACTIVE') {
    throw new D1TakeoverRejected(
      `target cell ${row.targetCellId} status is ${targetStatus}, not ACTIVE`
    )
  }
}

/**
 * Apply a terminal TAKEOVER op ack to its takeover row. Runs inside the ack
 * transaction, after the op row was consumed by `tx.ackD1Op`.
 *
 * DONE moves the database to the target cell, applies the writer epoch/lsn
 * and the target writer address with a monotonic epoch CAS, and publishes
 * the target cell in the same transaction. A late destination-name conflict
 * keeps the promoted epoch/lsn on the active takeover row so a later
 * reconcile can complete the move and publication once the conflict is gone.
 * FAILED/EXPIRED and a lost epoch CAS change nothing about the database.
 */
export async function applyD1TakeoverAck(
  client: PoolClient,
  input: {
    opId: string
    status: 'DONE' | 'FAILED' | 'EXPIRED'
    result: unknown
    error: string | null
    signing?: SnapshotSigningContext | null
  }
): Promise<{ published: boolean }> {
  const row = await getRowByOp(client, input.opId, true)
  if (!row) return { published: false }
  if (row.state === 'DONE' || row.state === 'FAILED') return { published: false }

  if (input.status !== 'DONE') {
    const failure = d1TakeoverFailure(input.status, input.error)
    await markFailed(client, row.takeoverId, failure, true)
    return { published: false }
  }

  const done = parseD1TakeoverDone(row.expectedEpoch, input.result)
  if (!done || !input.signing) throw new D1TakeoverRejected('invalid takeover result or no signing')

  await assertD1TakeoverTargetActive(client, row)

  const outcome = await applyD1TakeoverPromotion(client, row, done, input.signing)
  return { published: outcome.published }
}

/** Reconcile preserved promotions whose destination is this cell, used before
 *  a reconnecting cell pulls its desired state. */
export async function reconcilePromotedD1TakeoversForCell(
  db: Queryable,
  targetCellId: string,
  signing?: SnapshotSigningContext | null
): Promise<{ completed: number; errors: string[] }> {
  const report = { completed: 0, errors: [] as string[] }
  if (!signing) return report
  const { rows } = await db.query(
    `select takeover_id from plane_d1_takeovers
      where target_cell_id=$1 and state in ('PENDING','RUNNING')
        and epoch is not null and lsn is not null
      order by created_at, takeover_id limit 100`,
    [targetCellId]
  )
  for (const row of rows as Row[]) {
    const takeoverId = String(row.takeover_id)
    try {
      const outcome = await reconcileD1TakeoverOutcome(db, takeoverId, signing)
      if (outcome.published) report.completed += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logPlaneEvent('error', 'd1 database takeover reconcile on desired pull failed', {
        details: { takeoverId, targetCellId, error: message },
      })
      report.errors.push(message)
    }
  }
  return report
}

export interface D1TakeoverReconcileReport {
  completed: number
  failed: number
  errors: { takeoverId: string; error: string }[]
}

/** Sweep active takeovers whose op expired without an ack or whose completed
 * promotion is waiting for a destination-name conflict to clear. */
export async function reconcileActiveD1Takeovers(
  db: Queryable,
  signing?: SnapshotSigningContext | null
): Promise<D1TakeoverReconcileReport> {
  const { rows } = await db.query(
    `select takeover_id from plane_d1_takeovers
      where state in ('PENDING','RUNNING')
      order by created_at, takeover_id limit 500`
  )
  const report: D1TakeoverReconcileReport = { completed: 0, failed: 0, errors: [] }
  for (const row of rows as Row[]) {
    const takeoverId = String(row.takeover_id)
    try {
      const outcome = await reconcileD1TakeoverOutcome(db, takeoverId, signing)
      if (outcome.published) report.completed += 1
      if (outcome.view?.state === 'FAILED') report.failed += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logPlaneEvent('error', 'd1 database takeover reconcile failed', {
        details: { takeoverId, error: message },
      })
      report.errors.push({ takeoverId, error: message })
    }
  }
  return report
}
