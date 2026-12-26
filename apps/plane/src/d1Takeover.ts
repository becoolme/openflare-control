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
 * a delivered op reads RUNNING and an expired/failed op becomes FAILED.
 */
export async function reconcileD1Takeover(
  db: Queryable,
  takeoverId: string
): Promise<D1TakeoverView | null> {
  const row = await getRow(db, takeoverId)
  if (!row) return null
  if (row.state === 'PENDING' || row.state === 'RUNNING') {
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
  }
  const next = await getRow(db, takeoverId)
  return next ? mapView(next) : null
}

export class D1TakeoverRejected extends Error {}

/**
 * Apply a terminal TAKEOVER op ack to its takeover row. Runs inside the ack
 * transaction, after the op row was consumed by `tx.ackD1Op`.
 *
 * DONE moves the database to the target cell, applies the writer epoch/lsn
 * and the target writer address with a monotonic epoch CAS, and publishes
 * the target cell in the same transaction. FAILED/EXPIRED and a lost epoch
 * CAS change nothing about the database.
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

  const { rows: targetCells } = await client.query(
    'select status from plane_cells where cell_id=$1',
    [row.targetCellId]
  )
  const targetStatus = String((targetCells[0] as Row | undefined)?.status ?? 'ACTIVE')
  if (targetStatus !== 'ACTIVE') {
    // Leave the op and takeover active so a legacy or manual drain cannot
    // publish on a non-placement target, and the promotion can be retried
    // once an operator reactivates the cell.
    throw new D1TakeoverRejected(
      `target cell ${row.targetCellId} status is ${targetStatus}, not ACTIVE`
    )
  }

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
    return { published: false }
  }
  if (String(database.cluster_id) !== row.sourceCellId) {
    await markFailed(client, row.takeoverId, {
      errorCode: 'D1_TAKEOVER_STALE_EPOCH',
      errorMessage: `D1 database no longer lives on source cell ${row.sourceCellId}`,
    })
    return { published: false }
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
    return { published: false }
  }
  const { rows: conflicts } = await client.query(
    `select 1 from plane_d1_databases
      where team_id=$1 and cluster_id=$2 and name=$3 and database_id<>$4 limit 1`,
    [database.team_id, row.targetCellId, database.name, row.databaseId]
  )
  if (conflicts.length > 0) {
    const failure = {
      errorCode: 'D1_TAKEOVER_NAME_CONFLICT',
      errorMessage: `target cell ${row.targetCellId} already has a D1 database named ${String(
        database.name
      )}`,
    }
    await markFailed(client, row.takeoverId, failure, true)
    return { published: false }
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
    return { published: false }
  }
  // Publishing in the same transaction is the split-brain fence: a moved
  // database is never committed without the signed desired revision that
  // points the target cell at the new writer.
  await publishCellInTransaction(createPlaneCellTx(client, row.targetCellId), {
    cellId: row.targetCellId,
    signing: input.signing,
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
  return { published: true }
}

export interface D1TakeoverReconcileReport {
  failed: number
}

/** Sweep active takeovers whose op expired without an ack. */
export async function reconcileActiveD1Takeovers(
  db: Queryable
): Promise<D1TakeoverReconcileReport> {
  const { rows } = await db.query(
    `select takeover_id from plane_d1_takeovers where state in ('PENDING','RUNNING') limit 500`
  )
  let failed = 0
  for (const row of rows as Row[]) {
    const before = String(row.takeover_id)
    const view = await reconcileD1Takeover(db, before)
    if (view?.state === 'FAILED') failed += 1
  }
  return { failed }
}
