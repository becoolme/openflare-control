/**
 * D1 database takeover off a LOST cell (#2468).
 *
 * A D1 database is cell-local (`plane_d1_databases.cluster_id`), so a worker
 * bound to one cannot move off a lost cell by the ordinary move path. When
 * two cells share the same object-store persistence (`d1Store.fingerprint`),
 * the target cell can rebuild the writer from the object store and advance
 * the writer epoch by one without a follower.
 *
 * One takeover is one durable row in `plane_d1_takeovers` plus a chain of
 * TAKEOVER ops on the target cell:
 *
 * - PENDING: the row exists and the first op waits for the target cell.
 * - RUNNING: the target cell pulled an op, or the plane is reconciling a
 *   delivered attempt whose writer outcome is unknown.
 * - DONE: the target acknowledged a well-formed writer result, the database
 *   catalog row moved to the target cell, and the target cell was published
 *   in the same transaction.
 * - FAILED: the work is known not to have promoted a writer (for example an
 *   undelivered op expired or the target refused it before starting a writer
 *   job), or the writer epoch CAS lost to a newer database catalog row.
 *   Nothing about the database changed.
 *
 * Expiry is not proof of non-execution once an op has been delivered: the
 * writer-side takeover job is asynchronous and can outlive the cell controller
 * or its acknowledgement. The job sweeper therefore keeps delivered takeover
 * ops redeliverable, retains their evidence rows, and mints another target
 * consultation after an unknown outcome. The target/manifest promotion marker
 * decides whether that consultation starts, resumes, or observes the same
 * promotion before any new caller key may start another takeover.
 *
 * A well-formed DONE whose destination name conflicts late keeps the promoted
 * epoch/lsn on the active row (error D1_TAKEOVER_NAME_CONFLICT). Reconcile
 * then retries only the catalog move and publication once the conflict clears
 * and the target cell is ACTIVE; it never consults the target again for that
 * promotion.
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
  opAttempt: number
  callerKey: string
  state: D1TakeoverState
  expectedEpoch: number
  writerAddr: string | null
  epoch: number | null
  lsn: number | null
  reason: string | null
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

const UNEXECUTED_TAKEOVER_FAILURE_PREFIXES = [
  'takeover payload must be an object',
  "takeover payload key '",
  'expectedEpoch must',
  'writerAddr must',
  'reason must',
] as const

const UNEXECUTED_TAKEOVER_FAILURES = new Set([
  'invalid resourceId',
  'invalid database id',
  'expected epoch cannot be advanced',
  'manifest does not exist',
  'database tombstoned (deleted)',
])

// These writer endpoint rejections are returned before a job can be inserted
// and depend only on immutable bytes in the same request. Capacity, drain,
// authentication/persistence configuration, body-read timeout and job-id
// randomness rejections are deliberately absent: those states can differ after
// a restart while an earlier writer-side job already committed.
const UNEXECUTED_TAKEOVER_START_CODES = [
  'OF_TAKEOVER_OVERSIZED',
  'OF_TAKEOVER_BAD_ID',
  'OF_TAKEOVER_MALFORMED',
] as const

/**
 * How much a terminal outcome proves about writer-side execution:
 *
 * - `chain`: no attempt in this takeover chain can have started promotion
 *   work. Immutable request/input failures are in this class, as are manifest
 *   states that are incompatible with a prior promotion CAS.
 * - `attempt`: this attempt did not run, but says nothing about an earlier
 *   attempt. Undelivered expiry is the example; it is chain-safe only for the
 *   first op.
 * - `unknown`: a writer job may still be running, already committed, or be
 *   waiting for promotion-marker adoption.
 *
 * Rebuild, live-writer/gate, transport, lost-job, poll-timeout, transient
 * start rejection and CAS/adoption errors are all unknown. In particular an
 * object-store/local I/O rebuild error is not proof for the chain: a retried
 * execution can observe the prior attempt's promotion marker and then fail in
 * the rebuild before completing adoption.
 */
export type D1TakeoverUnexecutedProof = 'chain' | 'attempt' | 'unknown'

export function d1TakeoverUnexecutedProof(
  status: 'FAILED' | 'EXPIRED',
  error: unknown,
  delivered: boolean
): D1TakeoverUnexecutedProof {
  // EXPIRED is safe only for an op that was never delivered. A delivered
  // TAKEOVER may have started writer-side work before a controller crash that
  // preceded the durable outcome journal; answering EXPIRED after restart does
  // not disprove that earlier execution.
  if (status === 'EXPIRED') return delivered ? 'unknown' : 'attempt'
  if (typeof error !== 'string') return 'unknown'
  const text = cleanText(error, ERROR_MESSAGE_MAX)
  if (!text) return 'unknown'
  if (
    UNEXECUTED_TAKEOVER_START_CODES.some((code) => text === code || text.startsWith(`${code}:`))
  ) {
    return 'chain'
  }
  if (UNEXECUTED_TAKEOVER_FAILURES.has(text)) return 'chain'
  if (UNEXECUTED_TAKEOVER_FAILURE_PREFIXES.some((prefix) => text.startsWith(prefix))) {
    return 'chain'
  }
  return 'unknown'
}

function unexecutedProofIsTerminal(proof: D1TakeoverUnexecutedProof, opAttempt: number): boolean {
  return proof === 'chain' || (proof === 'attempt' && opAttempt === 1)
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
    opAttempt: Number(row.op_attempt ?? 1),
    callerKey: String(row.caller_key),
    state: String(row.state) as D1TakeoverState,
    expectedEpoch: Number(row.expected_epoch),
    writerAddr: row.writer_addr == null ? null : String(row.writer_addr),
    epoch: nullableNumber(row.epoch),
    lsn: nullableNumber(row.lsn),
    reason: row.reason == null ? null : String(row.reason),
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

async function markRunning(db: Queryable, takeoverId: string): Promise<void> {
  await db.query(
    `update plane_d1_takeovers
        set state='RUNNING', updated_at=now()
      where takeover_id=$1 and state='PENDING'`,
    [takeoverId]
  )
}

/**
 * Bring a takeover's state in line with its op without consuming anything.
 * Read-time reconciliation may expose a safe terminal transition, but it must
 * not turn a missing/expired delivered op into failure: that outcome is
 * unknown until the background reconciler consults the target again. A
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

interface D1TakeoverReadReconcileOutcome {
  view: D1TakeoverView | null
  published: boolean
}

function isActive(row: D1TakeoverRow): boolean {
  return row.state === 'PENDING' || row.state === 'RUNNING'
}

function hasStoredPromotion(row: D1TakeoverRow): boolean {
  return row.epoch !== null && row.lsn !== null
}

/** Conservative read-time view of the current op's evidence. */
async function reconcileD1TakeoverOpEvidence(db: Queryable, row: D1TakeoverRow): Promise<void> {
  const { rows } = await db.query(
    `select status, error, delivered_at,
            (expires_at is not null and expires_at <= now()) as expired
       from plane_d1_ops where id=$1`,
    [row.opId]
  )
  const op = rows[0] as Row | undefined
  if (!op) {
    // Missing evidence is never proof that the first attempt stayed
    // undelivered: the delivery marker lived in the deleted row, and legacy
    // retention could remove it before reconciliation ran. Only the sweep
    // may mint the target consultation that distinguishes the outcomes.
  } else if (op.status === 'FAILED' || op.status === 'EXPIRED') {
    const status = op.status === 'EXPIRED' ? 'EXPIRED' : 'FAILED'
    if (
      unexecutedProofIsTerminal(
        d1TakeoverUnexecutedProof(status, op.error, op.delivered_at != null),
        row.opAttempt
      )
    ) {
      await markFailed(db, row.takeoverId, d1TakeoverFailure(status, op.error))
    } else {
      // A terminal ack itself proves delivery. Keep the takeover active;
      // the sweeper decides whether another consultation is required.
      await markRunning(db, row.takeoverId)
    }
  } else if (op.status === 'PENDING' && op.delivered_at == null && op.expired === true) {
    if (row.opAttempt === 1) {
      await markFailed(db, row.takeoverId, {
        errorCode: 'D1_TAKEOVER_EXPIRED',
        errorMessage: 'takeover operation expired before the target cell received it',
      })
    }
  } else if (op.status === 'PENDING' && op.delivered_at != null) {
    await markRunning(db, row.takeoverId)
  }
}

/**
 * Fail a stored promotion that can never complete: epoch/lsn must be stored
 * together and must still parse as the successor of the expected epoch.
 * Returns the parsed promotion when it is usable.
 */
async function validateStoredPromotion(
  db: Queryable,
  row: D1TakeoverRow,
  log = false
): Promise<D1TakeoverDone | null> {
  if ((row.epoch === null) !== (row.lsn === null)) {
    await markFailed(
      db,
      row.takeoverId,
      {
        errorCode: 'D1_TAKEOVER_STALE_EPOCH',
        errorMessage: 'stored takeover promotion result is incomplete',
      },
      log
    )
    return null
  }
  if (row.epoch === null || row.lsn === null) return null
  const done = parseD1TakeoverDone(row.expectedEpoch, { epoch: row.epoch, lsn: row.lsn })
  if (!done) {
    await markFailed(
      db,
      row.takeoverId,
      {
        errorCode: 'D1_TAKEOVER_STALE_EPOCH',
        errorMessage: 'stored takeover promotion result is invalid',
      },
      log
    )
  }
  return done
}

async function reconcileD1TakeoverOutcome(
  db: Queryable,
  takeoverId: string,
  signing?: SnapshotSigningContext | null
): Promise<D1TakeoverReadReconcileOutcome> {
  let row = await getRow(db, takeoverId)
  if (!row) return { view: null, published: false }
  if (isActive(row) && (row.epoch === null) !== (row.lsn === null)) {
    await validateStoredPromotion(db, row)
    row = (await getRow(db, takeoverId)) ?? row
  }
  if (isActive(row) && !hasStoredPromotion(row)) {
    await reconcileD1TakeoverOpEvidence(db, row)
    row = (await getRow(db, takeoverId)) ?? row
  }

  // A valid DONE ack whose destination name conflicted keeps the promoted
  // epoch/lsn on the active row. Retry the catalog move and publication once
  // the conflict is removed, without requiring the target cell to resend the
  // ack.
  if (isActive(row) && hasStoredPromotion(row)) {
    const done = await validateStoredPromotion(db, row)
    if (done && signing) {
      const published = await completeStoredD1TakeoverPromotion(db, row, signing)
      return { view: await readViewRow(db, takeoverId), published }
    }
  }
  return { view: await readViewRow(db, takeoverId), published: false }
}

async function readViewRow(db: Queryable, takeoverId: string): Promise<D1TakeoverView | null> {
  const next = await getRow(db, takeoverId)
  return next ? mapView(next) : null
}

interface D1TakeoverPromotionOutcome {
  published: boolean
  state: D1TakeoverState
}

/**
 * Retry a preserved promotion with the takeover row locked. The caller
 * already holds the target cell row lock (the ack path's lock order). The
 * promotion stays preserved until the target is ACTIVE again, the same rule
 * the ack path applies.
 */
async function completeLockedStoredD1TakeoverPromotion(
  client: PoolClient,
  takeoverId: string,
  signing: SnapshotSigningContext
): Promise<D1TakeoverPromotionOutcome> {
  const locked = await getRow(client, takeoverId, true)
  if (!locked) return { published: false, state: 'FAILED' }
  if (!isActive(locked) || locked.epoch === null || locked.lsn === null) {
    return { published: false, state: locked.state }
  }
  const stored = parseD1TakeoverDone(locked.expectedEpoch, {
    epoch: locked.epoch,
    lsn: locked.lsn,
  })
  if (!stored) return { published: false, state: locked.state }
  if ((await d1TakeoverTargetStatus(client, locked.targetCellId)) !== 'ACTIVE') {
    return { published: false, state: locked.state }
  }
  return applyD1TakeoverPromotion(client, locked, stored, signing)
}

async function failTakeoverForMissingTarget(client: PoolClient, row: D1TakeoverRow): Promise<void> {
  const locked = await getRow(client, row.takeoverId, true)
  if (locked && isActive(locked)) {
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
}

async function completeStoredD1TakeoverPromotion(
  db: Queryable,
  row: D1TakeoverRow,
  signing: SnapshotSigningContext
): Promise<boolean> {
  const connect = (db as { connect?: unknown }).connect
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
        await failTakeoverForMissingTarget(client, row)
      } else {
        published = (await completeLockedStoredD1TakeoverPromotion(client, row.takeoverId, signing))
          .published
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
  return (await completeLockedStoredD1TakeoverPromotion(db as PoolClient, row.takeoverId, signing))
    .published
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

/**
 * Apply a terminal TAKEOVER op ack to its takeover row. Runs inside the ack
 * transaction, after the op row was consumed by `tx.ackD1Op`.
 *
 * DONE moves the database to the target cell, applies the writer epoch/lsn
 * and the target writer address with a monotonic epoch CAS, and publishes
 * the target cell in the same transaction. A late destination-name conflict
 * keeps the promoted epoch/lsn on the active takeover row so a later
 * reconcile can complete the move and publication once the conflict is gone.
 * A DONE for a target that is not ACTIVE is rejected without consuming the
 * op. A terminal failure is applied as FAILED only when it proves no chain
 * attempt started writer-side promotion work (or when the first op expired
 * undelivered); otherwise the takeover stays active for target/manifest
 * reconciliation. A lost epoch CAS changes nothing about the database.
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
    if (
      unexecutedProofIsTerminal(
        d1TakeoverUnexecutedProof(input.status, input.error, true),
        row.opAttempt
      )
    ) {
      const failure = d1TakeoverFailure(input.status, input.error)
      await markFailed(client, row.takeoverId, failure, true)
      return { published: false }
    }
    // The op row is terminal once this transaction commits, so the cell cannot
    // use it to prove what happened. Keep the takeover active; the sweeper
    // retains this result as evidence and sends a fresh consultation op whose
    // target/manifest check can distinguish never-run from resumed/committed.
    await markRunning(client, row.takeoverId)
    logPlaneEvent('warn', 'd1 database takeover outcome unknown; reconciliation required', {
      details: {
        takeoverId: row.takeoverId,
        opId: row.opId,
        attempt: row.opAttempt,
        status: input.status,
        error: input.error == null ? null : cleanText(input.error, ERROR_MESSAGE_MAX),
      },
    })
    return { published: false }
  }

  const done = parseD1TakeoverDone(row.expectedEpoch, input.result)
  if (!done) {
    // The cell considers a malformed DONE ack posted once the batch returns
    // 200. Consuming it preserves the outcome as terminal evidence; the
    // sweeper must consult the target/manifest again because the malformed
    // body proves neither success nor non-execution.
    await markRunning(client, row.takeoverId)
    logPlaneEvent('warn', 'd1 database takeover outcome malformed; reconciliation required', {
      details: { takeoverId: row.takeoverId, opId: row.opId, attempt: row.opAttempt },
    })
    return { published: false }
  }
  if (!input.signing) throw new D1TakeoverRejected('takeover signing is not configured')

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
  scanned: number
  done: number
  failed: number
  active: number
  retried: number
  errors: { takeoverId: string; error: string }[]
}

type D1TakeoverSweepOutcome = 'active' | 'done' | 'failed' | 'retried'

interface D1TakeoverOpReconcileRow {
  id: string
  status: string
  result: unknown
  error: string | null
  deliveredAt: unknown
  expired: boolean
}

function parseOpReconcileRow(row: Row): D1TakeoverOpReconcileRow {
  return {
    id: String(row.id),
    status: String(row.status),
    result: row.result,
    error: row.error == null ? null : String(row.error),
    deliveredAt: row.delivered_at,
    expired: row.expired === true,
  }
}

async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const value = await fn(client)
    await client.query('commit')
    return value
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

/**
 * Mint the next target consultation for an unknown takeover outcome. The op
 * deliberately carries the original expected epoch, not a newer one: the
 * runtime's object-store manifest/promotion marker is the authority that
 * decides whether this attempt starts fresh, resumes a post-CAS adoption, or
 * refuses because a different writer owns the head.
 */
async function issueReconciliationOp(client: PoolClient, row: D1TakeoverRow): Promise<boolean> {
  const { rows: pendingRows } = await client.query(
    `select id from plane_d1_ops
      where takeover_id=$1 and status='PENDING'
      order by seq desc limit 1`,
    [row.takeoverId]
  )
  const pending = pendingRows[0] as Row | undefined
  if (pending) {
    // A previous reconciliation tick may already have created the next op.
    // Repoint only the durable row if a crash/inconsistency left it behind;
    // never create a second concurrent consultation.
    if (String(pending.id) !== row.opId) {
      await client.query(
        `update plane_d1_takeovers
            set op_id=$2, op_attempt=op_attempt+1, state='RUNNING', updated_at=now()
          where takeover_id=$1 and state in ('PENDING','RUNNING')`,
        [row.takeoverId, String(pending.id)]
      )
    }
    return false
  }

  const nextAttempt = row.opAttempt + 1
  const opId = randomUUID()
  const payload: D1TakeoverOpPayload = { expectedEpoch: row.expectedEpoch }
  if (row.writerAddr) payload.writerAddr = row.writerAddr
  if (row.reason) payload.reason = row.reason
  await client.query(
    `insert into plane_d1_ops
       (id, cell_id, database_id, kind, payload, expires_at, team_id,
        submitter_kind, submitter_id, submitter_label, takeover_id)
     values ($1,$2,$3,$4,$5, now() + interval '1 hour', $6,'system','d1-takeover-reconcile',null,$7)`,
    [
      opId,
      row.targetCellId,
      row.databaseId,
      D1_TAKEOVER_OP_KIND,
      payload,
      row.teamId,
      row.takeoverId,
    ]
  )
  const updated = await client.query(
    `update plane_d1_takeovers
        set op_id=$2, op_attempt=$3, state='RUNNING', updated_at=now()
      where takeover_id=$1 and state in ('PENDING','RUNNING')
      returning takeover_id`,
    [row.takeoverId, opId, nextAttempt]
  )
  if ((updated.rowCount ?? 0) === 0) return false
  logPlaneEvent('info', 'd1 database takeover reconciliation op issued', {
    details: {
      takeoverId: row.takeoverId,
      databaseId: row.databaseId,
      targetCellId: row.targetCellId,
      opId,
      attempt: nextAttempt,
    },
  })
  return true
}

function sweepOutcome(outcome: D1TakeoverPromotionOutcome): D1TakeoverSweepOutcome {
  if (outcome.published) return 'done'
  return outcome.state === 'FAILED' ? 'failed' : 'active'
}

/**
 * A stored epoch/lsn means the target already reported a well-formed
 * promotion whose catalog move was blocked (late destination-name conflict
 * or non-ACTIVE target). Op evidence is irrelevant then: the op was consumed
 * as DONE and must not be read as failure or trigger another consultation.
 * Only the catalog move and publication are retried.
 */
async function reconcileLockedStoredPromotion(
  client: PoolClient,
  row: D1TakeoverRow,
  signing: SnapshotSigningContext | null | undefined
): Promise<D1TakeoverSweepOutcome> {
  const done = await validateStoredPromotion(client, row, true)
  if (!done) return 'failed'
  if (!signing) return 'active'
  return sweepOutcome(
    await completeLockedStoredD1TakeoverPromotion(client, row.takeoverId, signing)
  )
}

async function reconcileLockedTakeover(
  client: PoolClient,
  row: D1TakeoverRow,
  op: D1TakeoverOpReconcileRow | null,
  signing: SnapshotSigningContext | null | undefined
): Promise<D1TakeoverSweepOutcome> {
  if (!op) {
    // Even a first attempt is unknown once its op row is gone: the row was
    // the only durable delivery marker. Ask the target instead of guessing in
    // either direction; a truly undelivered chain simply executes this retry.
    return (await issueReconciliationOp(client, row)) ? 'retried' : 'active'
  }

  if (op.status === 'DONE') {
    const valid = parseD1TakeoverDone(row.expectedEpoch, op.result)
    if (valid && signing) {
      // Same target-ACTIVE rule as the ack path: keep the retained evidence
      // and the takeover active until an operator reactivates the target.
      if ((await d1TakeoverTargetStatus(client, row.targetCellId)) !== 'ACTIVE') return 'active'
      // The shared promotion keeps a late destination-name conflict on the
      // active row (epoch/lsn stored) for the stored-promotion retry.
      return sweepOutcome(await applyD1TakeoverPromotion(client, row, valid, signing))
    }
    if (valid && !signing) return 'active'
    // A malformed DONE cannot be trusted as either committed or unexecuted.
    // Keep its row as evidence and ask the target/manifest again.
    return (await issueReconciliationOp(client, row)) ? 'retried' : 'active'
  }

  if (op.status === 'FAILED' || op.status === 'EXPIRED') {
    const status = op.status === 'EXPIRED' ? 'EXPIRED' : 'FAILED'
    if (
      unexecutedProofIsTerminal(
        d1TakeoverUnexecutedProof(status, op.error, op.deliveredAt != null),
        row.opAttempt
      )
    ) {
      await markFailed(client, row.takeoverId, d1TakeoverFailure(status, op.error), true)
      return 'failed'
    }
    return (await issueReconciliationOp(client, row)) ? 'retried' : 'active'
  }

  if (op.status === 'PENDING' && op.deliveredAt == null && op.expired) {
    if (row.opAttempt === 1) {
      await markFailed(
        client,
        row.takeoverId,
        {
          errorCode: 'D1_TAKEOVER_EXPIRED',
          errorMessage: 'takeover operation expired before the target cell received it',
        },
        true
      )
      return 'failed'
    }
    // The expired retry itself ran nothing, but it was minted because an
    // earlier delivered attempt is still unknown. expireUndeliveredOps turns
    // this row EXPIRED first; the next tick then advances the chain.
    return 'active'
  }

  if (op.status === 'PENDING' && op.deliveredAt != null) await markRunning(client, row.takeoverId)
  return 'active'
}

async function reconcileTakeoverForSweep(
  pool: Pool,
  takeoverId: string,
  signing: SnapshotSigningContext | null | undefined
): Promise<D1TakeoverSweepOutcome> {
  return withTransaction(pool, async (client) => {
    const first = await getRow(client, takeoverId)
    if (!first || (first.state !== 'PENDING' && first.state !== 'RUNNING')) return 'active'

    // Lock rows in the same order as the ack path (cell, op, takeover,
    // database) so a sweep applying a retained DONE cannot deadlock against
    // an acknowledgement transaction while publishing the target cell.
    const targetLock = await client.query(
      'select 1 from plane_cells where cluster_id=$1 for update',
      [first.targetCellId]
    )
    if ((targetLock.rowCount ?? 0) === 0) {
      // A preserved promotion can never publish onto a deleted target, and a
      // sweep must not resurrect the cell row: fail it. Anything else waits
      // for a real target incarnation instead of minting unreachable work.
      if (first.epoch === null && first.lsn === null) return 'active'
      await failTakeoverForMissingTarget(client, first)
      return 'failed'
    }
    const { rows: opRows } = await client.query(
      `select id, status, result, error, delivered_at,
              (expires_at is not null and expires_at <= now()) as expired
         from plane_d1_ops where id=$1 for update`,
      [first.opId]
    )
    const opRow = opRows[0] as Row | undefined
    const op = opRow ? parseOpReconcileRow(opRow) : null

    const row = await getRow(client, takeoverId, true)
    if (!row || (row.state !== 'PENDING' && row.state !== 'RUNNING')) return 'active'
    // Another reconciler advanced the chain while this transaction was taking
    // its locks. Leave that newer attempt to the next tick rather than acting
    // on a stale op id.
    if (row.opId !== first.opId) return 'active'
    if (row.epoch !== null || row.lsn !== null) {
      return reconcileLockedStoredPromotion(client, row, signing)
    }
    return reconcileLockedTakeover(client, row, op, signing)
  })
}

/**
 * Sweep active takeovers even when nobody reads their status. Safe unexecuted
 * first attempts finish FAILED; unknown delivered work stays active and gets
 * a fresh target consultation until it reaches DONE or an operator-visible
 * safe terminal state. A completed promotion preserved behind a late
 * destination-name conflict (or a non-ACTIVE target) is retried until the
 * catalog move and publication succeed.
 */
export async function reconcileActiveD1Takeovers(
  pool: Pool,
  signing?: SnapshotSigningContext | null,
  limit = 500
): Promise<D1TakeoverReconcileReport> {
  const { rows } = await pool.query(
    `select takeover_id from plane_d1_takeovers t
      where state in ('PENDING','RUNNING')
        and (
          exists(select 1 from plane_cells c where c.cluster_id=t.target_cell_id)
          or epoch is not null or lsn is not null
        )
      order by updated_at, takeover_id limit $1`,
    [limit]
  )
  const report: D1TakeoverReconcileReport = {
    scanned: rows.length,
    done: 0,
    failed: 0,
    active: 0,
    retried: 0,
    errors: [],
  }
  for (const row of rows as Row[]) {
    const takeoverId = String(row.takeover_id)
    try {
      const outcome = await reconcileTakeoverForSweep(pool, takeoverId, signing)
      if (outcome === 'done') report.done += 1
      else if (outcome === 'failed') report.failed += 1
      else if (outcome === 'retried') report.retried += 1
      else report.active += 1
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
