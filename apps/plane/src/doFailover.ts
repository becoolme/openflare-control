/**
 * Durable Object worker failover off a LOST cell (#2444).
 *
 * A Worker that declares Durable Object classes cannot use the stateless
 * worker move: its objects are cell-local unless the source and target cells
 * share one Durable Object placement store (`doPlacementStore.fingerprint`).
 * When they do, the target cell takes each class over through that store: it
 * acquires the class placement lease once the lost cell's lease has expired,
 * and restores the last committed state.
 *
 * A failover run is one row in `plane_do_failovers`:
 *
 * - MOVING: the run started an ordinary worker move tagged with its id, which
 *   lets the Worker's own classes pass the transferability check. When the
 *   lost cell is really gone its leases expire, the target acquires every
 *   class, acknowledges the publication APPLIED and the move finishes.
 * - FENCING: the target installed the Worker but could not take every class
 *   over. Only a PARTIAL acknowledgement of the failover's own move-target
 *   publication with a placement-unavailable failure attributable to this
 *   Worker is evidence; the run then sends one `DO_FAILOVER_FENCE` cell op
 *   per class in that signed publication to the target, which stops the lost
 *   holder from renewing and reserves the next epoch for the target. The
 *   fence needs the Worker in the target cell's installed desired document,
 *   so it is never sent earlier.
 *   A fence the target refuses or never runs fails the move and the run; a
 *   class the target already holds ("record is held by another cell") defers
 *   to the move.
 * - DONE / FAILED: mirror the worker move's outcome.
 *
 * The run advances on reads of its status, on the POST that created it, and
 * in the job sweeper, like worker moves.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { OfControlError, validDoClassName, type SnapshotSigningContext } from 'openflare-control'
import { logPlaneEvent } from './observability.js'
import type { Row } from './storeRows.js'
import {
  WORKER_MOVE_ID_RE,
  WorkerMoveBlockedError,
  WorkerMoveDoFailoverInactiveError,
  failWorkerMove,
  failWorkerMoveInTransaction,
  getWorkerMoveRow,
  reconcileWorkerMove,
  startWorkerMove,
  workerMoveIdForIdempotencyKey,
} from './workerMoves.js'

type Queryable = Pool | PoolClient

export const DO_FAILOVER_FENCE_CAPABILITY = 'doFailoverFence'
export const DO_FAILOVER_FENCE_OP_KIND = 'DO_FAILOVER_FENCE'

/** A fence is a single store round trip on the target; if the target has not
 * picked it up within this window the run fails instead of waiting forever. */
export const DO_FAILOVER_FENCE_TTL_MS = 15 * 60 * 1000
/** A fence the target received but never acknowledged stays PENDING past its
 * deadline (delivered ops are not swept). After this extra grace the run
 * treats it as expired; the runtime fence is idempotent, so a new failover
 * can retry. */
export const DO_FAILOVER_FENCE_ACK_GRACE_MS = 5 * 60 * 1000

export const DO_FAILOVER_STATES = ['MOVING', 'FENCING', 'DONE', 'FAILED'] as const
export type DoFailoverState = (typeof DO_FAILOVER_STATES)[number]
export const DO_FAILOVER_ACTIVE_STATES: readonly DoFailoverState[] = ['MOVING', 'FENCING']
export const DO_FAILOVER_ID_RE = WORKER_MOVE_ID_RE
export const DO_FAILOVER_IDEMPOTENCY_KEY_MAX = 256

const DO_FAILOVER_DRIVER_ACTOR = { kind: 'system', id: 'do-failover-driver' }
const REASON_MAX = 1024
const FENCE_ERROR_MAX = 512
export const DO_FAILOVER_READMISSION_REASON =
  'Source cell was readmitted before the failover completed'
export const DO_FAILOVER_FENCE_INVALIDATED =
  'invalidated: durable object failover ended before the fence completed'

/** Payload of one `DO_FAILOVER_FENCE` op, mirroring `DO_EXPORT`. */
export interface DoFailoverFencePayload {
  workerId: string
  classKey: string
  lostCellId: string
}

/** DONE result of one fence: the epoch fenced on the lost cell's holder and
 * the epoch reserved for the target, or `noRecord` when the class never held
 * a placement lease (nothing to fence). */
export interface DoFailoverFenceDone {
  fencedEpoch: number | null
  targetEpoch: number | null
  alreadyFenced: boolean
  noRecord: boolean
}

const EPOCH_MAX = Number.MAX_SAFE_INTEGER
const DONE_KEYS = ['alreadyFenced', 'fencedEpoch', 'noRecord', 'targetEpoch']

function epochOrNull(value: unknown): number | null | undefined {
  if (value === null) return null
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= EPOCH_MAX)
    return value
  return undefined
}

/** Strict parse of a fence DONE result; null when malformed (the ACK is then
 * counted as malformed and the op stays PENDING). */
export function parseDoFailoverFenceDone(raw: unknown): DoFailoverFenceDone | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const keys = Object.keys(record).sort()
  if (keys.length !== DONE_KEYS.length || keys.some((key, i) => key !== DONE_KEYS[i])) return null
  const fencedEpoch = epochOrNull(record.fencedEpoch)
  const targetEpoch = epochOrNull(record.targetEpoch)
  if (fencedEpoch === undefined || targetEpoch === undefined) return null
  if (typeof record.alreadyFenced !== 'boolean' || typeof record.noRecord !== 'boolean') return null
  if (record.noRecord) {
    // Nothing was written: no epochs, and it cannot also be a prior fence.
    if (fencedEpoch !== null || targetEpoch !== null || record.alreadyFenced) return null
  } else {
    // A fence (new or repeated) always names the reserved target epoch, one
    // past the fenced holder's epoch.
    if (fencedEpoch === null || targetEpoch === null || targetEpoch !== fencedEpoch + 1) return null
  }
  return {
    fencedEpoch,
    targetEpoch,
    alreadyFenced: record.alreadyFenced,
    noRecord: record.noRecord,
  }
}

const FAILURE_PREFIX_RE = /^(precondition|store|internal): /

/** A class the target cell itself already holds also reports this: the
 * target acquired the lease on its own after the lost cell's expired. The run
 * then follows the move, which only finishes once the target holds every
 * class. */
export const DO_FAILOVER_FENCE_HELD_ELSEWHERE = 'precondition: record is held by another cell'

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

/** The reason a fence did not complete, from a FAILED or EXPIRED op. The
 * cell sends typed host answers as `precondition: …`, `store: …` or
 * `internal: …`; anything else is the cell refusing the op before it reached
 * a host (for example `worker.undeployed`), reported as `rejected: …`. */
export function doFailoverFenceFailure(op: { status: string; error: unknown }): string {
  if (op.status === 'EXPIRED') return 'expired: the target cell did not run the fence in time'
  const raw = typeof op.error === 'string' ? cleanText(op.error, FENCE_ERROR_MAX) : ''
  if (!raw) return 'internal: fence failed'
  return FAILURE_PREFIX_RE.test(raw) ? raw : `rejected: ${raw}`
}

/** A Durable Object class proven to be in the failover's signed target
 * publication. Fences are derived from this document, not re-read from mutable
 * class rows after deployments or class transfers may have changed them. */
export interface DoFailoverFenceClassEvidence {
  className: string
  uniqueKey: string
}

const DO_PLACEMENT_UNAVAILABLE_DETAIL = 'do-placement-unavailable'
const DO_PLACEMENT_FAILURE_CODE = 'launch-failed'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function publicationDoOwners(
  envelope: unknown,
  teamId: string
): Map<string, DoFailoverFenceClassEvidence[]> | null {
  const payload = asRecord(asRecord(envelope)?.payload)
  if (!payload || !Array.isArray(payload.tenants)) return null
  for (const rawTenant of payload.tenants) {
    const tenant = asRecord(rawTenant)
    if (!tenant || tenant.tenantId !== teamId) continue
    if (!Array.isArray(tenant.workers)) return null
    const owners = new Map<string, DoFailoverFenceClassEvidence[]>()
    for (const rawWorker of tenant.workers) {
      const worker = asRecord(rawWorker)
      const workerId = typeof worker?.workerId === 'string' ? worker.workerId : null
      if (!worker || workerId === null) return null
      if (worker.durableObjectClasses === undefined) continue
      if (!Array.isArray(worker.durableObjectClasses) || worker.durableObjectClasses.length > 64) {
        return null
      }
      const classes: DoFailoverFenceClassEvidence[] = []
      const seen = new Set<string>()
      const seenKeys = new Set<string>()
      for (const rawClass of worker.durableObjectClasses) {
        const cls = asRecord(rawClass)
        const className = typeof cls?.className === 'string' ? cls.className : ''
        const uniqueKey = typeof cls?.uniqueKey === 'string' ? cls.uniqueKey : ''
        if (
          !validDoClassName(className) ||
          !/^[0-9a-f]{64}$/.test(uniqueKey) ||
          seen.has(className) ||
          seenKeys.has(uniqueKey)
        ) {
          return null
        }
        seen.add(className)
        seenKeys.add(uniqueKey)
        classes.push({ className, uniqueKey })
      }
      if (classes.length > 0) owners.set(workerId, classes)
    }
    return owners
  }
  return null
}

/** Classes that may be fenced because the target's ACK is evidence for this
 * failover's own move publication. A PARTIAL ACK of any newer or unrelated
 * publication is not evidence; neither is a generic tenant failure. The
 * runtime reports a held placement lease as the exact detail
 * `do-placement-unavailable` with the generic `launch-failed` code. When the
 * report is tenant-wide, it is usable only if this publication contains just
 * one Durable Object owning Worker in the tenant; otherwise the failure could
 * belong to a sibling and the failover fails closed. */
export function doFailoverFenceClassesFromPublication(input: {
  cause: unknown
  expectedCause: string
  ackStatus: unknown
  ackReason: unknown
  ackTenantFailures: unknown
  envelope: unknown
  teamId: string
  workerId: string
}): DoFailoverFenceClassEvidence[] {
  if (
    input.cause !== input.expectedCause ||
    input.ackStatus !== 'PARTIAL' ||
    input.ackReason !== 'tenant-failed' ||
    !Array.isArray(input.ackTenantFailures)
  ) {
    return []
  }
  const owners = publicationDoOwners(input.envelope, input.teamId)
  const classes = owners?.get(input.workerId)
  if (!owners || !classes || classes.length === 0) return []
  const hasPlacementFailure = input.ackTenantFailures.some((rawFailure) => {
    const failure = asRecord(rawFailure)
    if (!failure || failure.tenant !== input.teamId) return false
    if (failure.code !== DO_PLACEMENT_FAILURE_CODE) return false
    if (typeof failure.detail !== 'string') return false
    if (failure.detail !== DO_PLACEMENT_UNAVAILABLE_DETAIL) return false
    if (failure.workerIds === undefined) {
      return owners.size === 1 && owners.has(input.workerId)
    }
    return Array.isArray(failure.workerIds) && failure.workerIds.includes(input.workerId)
  })
  return hasPlacementFailure ? classes : []
}

export interface DoFailoverClassView {
  className: string
  opId: string
  status: 'PENDING' | 'DONE' | 'FAILED' | 'EXPIRED'
  fencedEpoch: number | null
  targetEpoch: number | null
  alreadyFenced: boolean
  noRecord: boolean
  error: string | null
}

export interface DoFailoverView {
  failoverId: string
  state: DoFailoverState
  workerId: string
  teamId: string
  name: string
  sourceCellId: string
  targetCellId: string
  moveId: string | null
  reason: string | null
  failedClass: string | null
  classes: DoFailoverClassView[]
  createdAt: string
  finishedAt: string | null
}

interface DoFailoverRow {
  failoverId: string
  state: DoFailoverState
  workerId: string
  teamId: string
  name: string
  sourceCellId: string
  targetCellId: string
  moveId: string | null
  reason: string | null
  failedClass: string | null
  idempotencyKey: string | null
  actorKind: string | null
  actorId: string | null
  submitter: readonly [string, string | null, string | null]
  sourceLostGeneration: number | null
  createdAt: Date
  finishedAt: Date | null
}

export function doFailoverNotFound(): OfControlError {
  return new OfControlError(404, 'Durable Object failover not found', 'OF_DO_FAILOVER_NOT_FOUND')
}

export function doFailoverIdempotencyConflict(): OfControlError {
  return new OfControlError(
    409,
    'Failover id or idempotency key was already used for a different failover',
    'OF_DO_FAILOVER_IDEMPOTENCY_CONFLICT'
  )
}

export function generateDoFailoverId(): string {
  return `dof_${randomUUID()}`
}

export function doFailoverIdForIdempotencyKey(workerId: string, key: string): string {
  return `dof_${createHash('sha256').update(workerId).update('\0').update(key).digest('hex').slice(0, 32)}`
}

/** The worker move a run starts. Deterministic, so concurrent reconcilers
 * converge on one move. */
export function doFailoverMoveId(workerId: string, failoverId: string): string {
  return workerMoveIdForIdempotencyKey(workerId, doFailoverMoveKey(failoverId))
}

function doFailoverMoveKey(failoverId: string): string {
  return `do-failover:${failoverId}`
}

function dateValue(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value))
}

function parseRow(row: Row): DoFailoverRow {
  return {
    failoverId: String(row.failover_id),
    state: String(row.state) as DoFailoverState,
    workerId: String(row.worker_id),
    teamId: String(row.team_id),
    name: String(row.worker_name),
    sourceCellId: String(row.source_cell_id),
    targetCellId: String(row.target_cell_id),
    moveId: row.move_id == null ? null : String(row.move_id),
    reason: row.reason == null ? null : String(row.reason),
    failedClass: row.failed_class == null ? null : String(row.failed_class),
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    actorKind: row.actor_kind == null ? null : String(row.actor_kind),
    actorId: row.actor_id == null ? null : String(row.actor_id),
    submitter: [
      row.submitter_kind == null ? 'system' : String(row.submitter_kind),
      row.submitter_id == null ? null : String(row.submitter_id),
      row.submitter_label == null ? null : String(row.submitter_label),
    ],
    sourceLostGeneration:
      row.source_lost_generation == null ? null : Number(row.source_lost_generation),
    createdAt: dateValue(row.created_at),
    finishedAt: row.finished_at == null ? null : dateValue(row.finished_at),
  }
}

interface FenceStatusRow {
  className: string
  opId: string
  status: string
  result: unknown
  error: unknown
}

async function fenceStatuses(db: Queryable, failoverId: string): Promise<FenceStatusRow[]> {
  const { rows } = await db.query(
    `select f.class_name, f.op_id, o.status, o.result, o.error,
            (o.status='PENDING' and o.expires_at is not null
              and o.expires_at <= now() - ($2::bigint * interval '1 millisecond')) as stalled
       from plane_do_failover_fences f
       left join plane_cell_ops o on o.id = f.op_id
      where f.failover_id=$1
      order by f.class_name`,
    [failoverId, DO_FAILOVER_FENCE_ACK_GRACE_MS]
  )
  return (rows as Row[]).map((row) => ({
    className: String(row.class_name),
    opId: String(row.op_id),
    // A fence op row that disappeared (cell deleted) can never complete.
    status: row.status == null || row.stalled === true ? 'EXPIRED' : String(row.status),
    result: row.result ?? null,
    error: row.error ?? null,
  }))
}

function classView(fence: FenceStatusRow): DoFailoverClassView {
  const status = (
    ['PENDING', 'DONE', 'FAILED', 'EXPIRED'].includes(fence.status) ? fence.status : 'FAILED'
  ) as DoFailoverClassView['status']
  const done = status === 'DONE' ? parseDoFailoverFenceDone(fence.result) : null
  return {
    className: fence.className,
    opId: fence.opId,
    status,
    fencedEpoch: done?.fencedEpoch ?? null,
    targetEpoch: done?.targetEpoch ?? null,
    alreadyFenced: done?.alreadyFenced ?? false,
    noRecord: done?.noRecord ?? false,
    error: status === 'FAILED' || status === 'EXPIRED' ? doFailoverFenceFailure(fence) : null,
  }
}

async function getRow(
  db: Queryable,
  failoverId: string,
  lock = false
): Promise<DoFailoverRow | null> {
  const { rows } = await db.query(
    lock
      ? 'select * from plane_do_failovers where failover_id=$1 for update'
      : 'select * from plane_do_failovers where failover_id=$1',
    [failoverId]
  )
  const row = rows[0] as Row | undefined
  return row ? parseRow(row) : null
}

export async function readDoFailover(
  db: Queryable,
  failoverId: string
): Promise<DoFailoverView | null> {
  const row = await getRow(db, failoverId)
  if (!row) return null
  const fences = await fenceStatuses(db, failoverId)
  return {
    failoverId: row.failoverId,
    state: row.state,
    workerId: row.workerId,
    teamId: row.teamId,
    name: row.name,
    sourceCellId: row.sourceCellId,
    targetCellId: row.targetCellId,
    moveId: row.moveId,
    reason: row.reason,
    failedClass: row.failedClass,
    classes: fences.map(classView),
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
  }
}

/** Existing run for the same id or idempotency key; 409 when it names a
 * different worker or cell pair. */
export async function findExistingDoFailover(
  db: Queryable,
  input: {
    failoverId: string
    idempotencyKey: string | null
    workerId: string
    sourceCellId: string
    targetCellId: string
  }
): Promise<string | null> {
  const matches = (row: DoFailoverRow): boolean =>
    row.workerId === input.workerId &&
    row.sourceCellId === input.sourceCellId &&
    row.targetCellId === input.targetCellId
  const byId = await getRow(db, input.failoverId)
  if (byId) {
    if (!matches(byId)) throw doFailoverIdempotencyConflict()
    return byId.failoverId
  }
  if (input.idempotencyKey) {
    const { rows } = await db.query(
      'select * from plane_do_failovers where worker_id=$1 and idempotency_key=$2',
      [input.workerId, input.idempotencyKey]
    )
    const row = rows[0] as Row | undefined
    if (row) {
      const existing = parseRow(row)
      if (!matches(existing)) throw doFailoverIdempotencyConflict()
      return existing.failoverId
    }
  }
  return null
}

async function finish(
  pool: Pool,
  failoverId: string,
  from: DoFailoverState,
  state: 'DONE' | 'FAILED',
  reason: string | null,
  failedClass: string | null = null
): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const updated = await client.query(
      `update plane_do_failovers
          set state=$3, reason=$4, failed_class=$5, finished_at=now(), updated_at=now()
        where failover_id=$1 and state=$2`,
      [failoverId, from, state, reason === null ? null : cleanText(reason, REASON_MAX), failedClass]
    )
    if ((updated.rowCount ?? 0) > 0) {
      // Terminal means the run no longer needs any fence that has not
      // completed. Expire undelivered copies in the same commit; copies the
      // cell already pulled are accounted for when the source is readmitted.
      await client.query(
        `update plane_cell_ops o
            set status='EXPIRED', error=$2, finished_at=coalesce(o.finished_at, clock_timestamp())
           from plane_do_failover_fences f
          where f.failover_id=$1 and f.op_id=o.id and o.status='PENDING'`,
        [failoverId, DO_FAILOVER_FENCE_INVALIDATED]
      )
    }
    await client.query('commit')
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  logPlaneEvent(
    state === 'DONE' ? 'info' : 'warn',
    `durable object failover ${state.toLowerCase()}`,
    {
      details: { failoverId, ...(failedClass ? { className: failedClass } : {}), reason },
    }
  )
}

export interface DoFailoverReadmissionSettlement {
  failoverId: string
  state: 'DONE' | 'FAILED'
  reason: string | null
}

/** Refuse readmission while any fence copy already delivered for this source
 * cell can still begin executing. Database invalidation cannot recall that
 * copy; the hard boundary is its signed payload deadline plus the same grace
 * the reconciler allows for a late ACK. */
async function assertNoInFlightDoFailoverFence(
  db: PoolClient,
  sourceCellId: string
): Promise<void> {
  const { rows } = await db.query(
    `select o.id, f.failover_id,
            (o.expires_at + ($2::bigint * interval '1 millisecond')) as unsafe_until
       from plane_do_failover_fences f
       join plane_do_failovers d on d.failover_id=f.failover_id
       join plane_cell_ops o on o.id=f.op_id
      where d.source_cell_id=$1
        and o.delivered_at is not null
        and (
          o.status='PENDING' or
          (o.status='EXPIRED' and o.error=$3)
        )
        and (
          o.expires_at is null or
          o.expires_at > clock_timestamp() - ($2::bigint * interval '1 millisecond')
        )
      order by o.expires_at nulls first, o.id
      limit 1
      for update of o`,
    [sourceCellId, DO_FAILOVER_FENCE_ACK_GRACE_MS, DO_FAILOVER_FENCE_INVALIDATED]
  )
  const unsafe = rows[0] as Row | undefined
  if (!unsafe) return
  const until = unsafe.unsafe_until instanceof Date ? unsafe.unsafe_until : null
  throw new OfControlError(
    409,
    `Cell ${sourceCellId} cannot be readmitted yet: Durable Object failover ` +
      `${String(unsafe.failover_id)} delivered fence operation ${String(unsafe.id)} to the target` +
      (until ? `; retry after ${until.toISOString()}` : '; retry after the fence expires'),
    'OF_CELL_DO_FAILOVER_FENCE_ACTIVE'
  )
}

/** Settle every active failover whose source cell is being readmitted. The
 * caller must already hold the source row and every failover target cell row
 * in stable cell-id order inside this transaction. Undelivered fence ops are
 * invalidated before the cell can come back. A delivered op cannot be
 * recalled, so readmission is refused until its payload deadline plus the
 * execution grace has passed; only then is it impossible for the target's
 * in-memory copy to begin fencing the old loss declaration. */
export async function settleActiveDoFailoversForCellReadmission(
  db: PoolClient,
  signing: SnapshotSigningContext | null | undefined,
  sourceCellId: string
): Promise<DoFailoverReadmissionSettlement[]> {
  // Lock failover rows before their op rows. Terminal reconciliation takes
  // the same order, so settling cannot deadlock against a concurrent finish.
  const { rows: failoverRows } = await db.query(
    `select * from plane_do_failovers
      where source_cell_id=$1 and state in ('MOVING','FENCING')
      order by failover_id for update`,
    [sourceCellId]
  )
  await assertNoInFlightDoFailoverFence(db, sourceCellId)
  // Rows left PENDING by a failover that already ended (for example one
  // written before terminal invalidation existed) must not become deliverable
  // after readmission. Expire only copies never delivered; a concurrent pull
  // either loses the status race or makes the row delivered, which the second
  // in-flight check then treats as a recalled-copy hazard.
  await db.query(
    `update plane_cell_ops o
        set status='EXPIRED', error=$2, finished_at=coalesce(o.finished_at, clock_timestamp())
       from plane_do_failover_fences f
       join plane_do_failovers d on d.failover_id=f.failover_id
      where d.source_cell_id=$1 and f.op_id=o.id
        and o.status='PENDING' and o.delivered_at is null`,
    [sourceCellId, DO_FAILOVER_FENCE_INVALIDATED]
  )
  await assertNoInFlightDoFailoverFence(db, sourceCellId)
  const settlements: DoFailoverReadmissionSettlement[] = []
  for (const raw of failoverRows as Row[]) {
    const failover = parseRow(raw)
    const { rows: ops } = await db.query(
      `select o.id, o.status, o.delivered_at, o.expires_at,
              (o.status='PENDING' and o.delivered_at is not null and
               (o.expires_at is null or
                o.expires_at > clock_timestamp() - ($2::bigint * interval '1 millisecond'))
              ) as in_flight,
              (o.expires_at + ($2::bigint * interval '1 millisecond')) as unsafe_until
         from plane_do_failover_fences f
         join plane_cell_ops o on o.id=f.op_id
        where f.failover_id=$1
        for update of o`,
      [failover.failoverId, DO_FAILOVER_FENCE_ACK_GRACE_MS]
    )
    const unsafe = (ops as Row[]).find((op) => op.in_flight === true)
    if (unsafe) {
      const until = unsafe.unsafe_until instanceof Date ? unsafe.unsafe_until : null
      throw new OfControlError(
        409,
        `Cell ${sourceCellId} cannot be readmitted yet: Durable Object failover ` +
          `${failover.failoverId} delivered fence operation ${String(unsafe.id)} to the target` +
          (until ? `; retry after ${until.toISOString()}` : '; retry after the fence expires'),
        'OF_CELL_DO_FAILOVER_FENCE_ACTIVE'
      )
    }

    await db.query(
      `update plane_cell_ops o
          set status='EXPIRED', error=$2, finished_at=coalesce(o.finished_at, clock_timestamp())
         from plane_do_failover_fences f
        where f.failover_id=$1 and f.op_id=o.id and o.status='PENDING'`,
      [failover.failoverId, DO_FAILOVER_FENCE_INVALIDATED]
    )

    let state: 'DONE' | 'FAILED'
    let reason: string | null
    if (!failover.moveId) {
      state = 'FAILED'
      reason = 'Worker move is missing'
    } else {
      const move = await failWorkerMoveInTransaction(
        db,
        signing,
        failover.moveId,
        DO_FAILOVER_READMISSION_REASON
      )
      if (!move) {
        state = 'FAILED'
        reason = 'Worker move is missing'
      } else if (move.state === 'DONE') {
        state = 'DONE'
        reason = null
      } else if (move.state === 'FAILED') {
        state = 'FAILED'
        reason =
          move.reason === DO_FAILOVER_READMISSION_REASON
            ? DO_FAILOVER_READMISSION_REASON
            : `Worker move failed: ${move.reason ?? 'unknown reason'}`
      } else {
        throw new OfControlError(
          503,
          'Cell readmission requires a configured snapshot signing key to withdraw the failover move',
          'OF_WORKER_MOVE_SIGNING_UNAVAILABLE'
        )
      }
    }
    await db.query(
      `update plane_do_failovers
          set state=$2, reason=$3, failed_class=null, finished_at=now(), updated_at=now()
        where failover_id=$1 and state in ('MOVING','FENCING')`,
      [failover.failoverId, state, reason]
    )
    logPlaneEvent(state === 'DONE' ? 'info' : 'warn', 'durable object failover settled', {
      details: { failoverId: failover.failoverId, reason, sourceCellId },
    })
    settlements.push({ failoverId: failover.failoverId, state, reason })
  }
  return settlements
}

function moveActor(row: DoFailoverRow): { kind: string; id: string } {
  return row.actorKind && row.actorId
    ? { kind: row.actorKind, id: row.actorId }
    : DO_FAILOVER_DRIVER_ACTOR
}

/** Start the run's worker move (idempotent by its deterministic id). A 4xx
 * fails the run; 5xx (signing unavailable, transient) propagates and a later
 * reconcile retries. */
async function startDoFailoverMove(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  row: DoFailoverRow
): Promise<void> {
  if (!signing) return
  try {
    await startWorkerMove(
      { pool, signing },
      {
        sourceCellId: row.sourceCellId,
        targetCellId: row.targetCellId,
        teamId: row.teamId,
        name: row.name,
        moveId: doFailoverMoveId(row.workerId, row.failoverId),
        idempotencyKey: doFailoverMoveKey(row.failoverId),
        actor: moveActor(row),
        doFailoverId: row.failoverId,
      }
    )
  } catch (error) {
    if (error instanceof WorkerMoveDoFailoverInactiveError) return
    if (error instanceof WorkerMoveBlockedError || error instanceof OfControlError) {
      const status = (error as OfControlError).status
      if (status === undefined || status < 500) {
        await finish(
          pool,
          row.failoverId,
          'MOVING',
          'FAILED',
          `Worker move could not start: ${error.message}`
        )
        return
      }
    }
    throw error
  }
}

/** Classes proven by the tracked move-target publication's PARTIAL ACK. The
 * move reconciler may track a newer unrelated publication while it converges;
 * its cause then no longer matches this move and the failover must wait rather
 * than turn an unrelated target-wide partial into destructive fence ops. */
async function targetPublicationFenceClasses(
  db: Queryable,
  row: DoFailoverRow,
  publicationRevision: number
): Promise<DoFailoverFenceClassEvidence[]> {
  const moveId = doFailoverMoveId(row.workerId, row.failoverId)
  const expectedCause = `WORKER_MOVE_TARGET:${moveId}`
  const { rows } = await db.query(
    `select revision,cause,ack_status,ack_reason,ack_tenant_failures,envelope
       from plane_publications
      where cell_id=$1 and revision=$2`,
    [row.targetCellId, publicationRevision]
  )
  const publication = rows[0] as Row | undefined
  if (!publication) return []
  return doFailoverFenceClassesFromPublication({
    cause: publication.cause,
    expectedCause,
    ackStatus: publication.ack_status,
    ackReason: publication.ack_reason,
    ackTenantFailures: publication.ack_tenant_failures,
    envelope: publication.envelope,
    teamId: row.teamId,
    workerId: row.workerId,
  })
}

async function issueFences(
  pool: Pool,
  failoverId: string,
  classes: readonly DoFailoverFenceClassEvidence[]
): Promise<void> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    // Cell rows are always locked before failover rows here, the same order
    // used by failover admission and cell readmission.
    const initial = await getRow(client, failoverId)
    if (!initial) {
      await client.query('rollback')
      return
    }
    const [source] = (
      await client.query(
        `select status,lost_generation from plane_cells where cell_id=$1 for update`,
        [initial.sourceCellId]
      )
    ).rows as Row[]
    const row = await getRow(client, failoverId, true)
    if (
      !row ||
      row.state !== 'MOVING' ||
      !source ||
      String(source.status) !== 'LOST' ||
      row.sourceLostGeneration === null ||
      Number(source.lost_generation) !== row.sourceLostGeneration
    ) {
      await client.query('rollback')
      return
    }
    for (const cls of classes) {
      const opId = randomUUID()
      const uniqueKey = cls.uniqueKey
      await client.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,$3,$4,$5,$6,now() + ($7::bigint * interval '1 millisecond'),$8,$9,$10,$11)`,
        [
          opId,
          row.targetCellId,
          row.workerId,
          uniqueKey,
          DO_FAILOVER_FENCE_OP_KIND,
          { workerId: row.workerId, classKey: uniqueKey, lostCellId: row.sourceCellId },
          DO_FAILOVER_FENCE_TTL_MS,
          row.teamId,
          ...row.submitter,
        ]
      )
      await client.query(
        `insert into plane_do_failover_fences (failover_id, class_name, unique_key, op_id)
         values ($1,$2,$3,$4)`,
        [failoverId, cls.className, uniqueKey, opId]
      )
    }
    await client.query(
      `update plane_do_failovers set state='FENCING', updated_at=now() where failover_id=$1`,
      [failoverId]
    )
    await client.query('commit')
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  logPlaneEvent('info', 'durable object failover fencing', { details: { failoverId } })
}

async function finishWithMove(
  pool: Pool,
  row: DoFailoverRow,
  move: { state: string; reason: string | null } | null
): Promise<boolean> {
  if (!move) {
    await finish(pool, row.failoverId, row.state, 'FAILED', 'Worker move is missing')
    return true
  }
  if (move.state === 'DONE') {
    await finish(pool, row.failoverId, row.state, 'DONE', null)
    return true
  }
  if (move.state === 'FAILED') {
    await finish(
      pool,
      row.failoverId,
      row.state,
      'FAILED',
      `Worker move failed: ${move.reason ?? 'unknown reason'}`
    )
    return true
  }
  return false
}

async function advanceMoving(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  row: DoFailoverRow
): Promise<void> {
  const moveId = doFailoverMoveId(row.workerId, row.failoverId)
  if (!(await getWorkerMoveRow(pool, moveId))) {
    await startDoFailoverMove(pool, signing, row)
    return
  }
  const move = await reconcileWorkerMove(pool, signing, moveId)
  if (await finishWithMove(pool, row, move)) return
  const trackedMove = await getWorkerMoveRow(pool, moveId)
  if (trackedMove?.state !== 'PENDING' || trackedMove.targetPublicationRevision === null) return
  const classes = await targetPublicationFenceClasses(
    pool,
    row,
    trackedMove.targetPublicationRevision
  )
  if (classes.length > 0) await issueFences(pool, row.failoverId, classes)
}

/** A fence outcome that ends the run while the move still waits on the
 * target; null while every fence is pending, done, or defers to the move. */
function terminalFence(fences: FenceStatusRow[]): FenceStatusRow | null {
  return (
    fences.find((fence) => {
      if (fence.status === 'EXPIRED') return true
      if (fence.status === 'DONE') return !parseDoFailoverFenceDone(fence.result)
      if (fence.status !== 'FAILED') return false
      return doFailoverFenceFailure(fence) !== DO_FAILOVER_FENCE_HELD_ELSEWHERE
    }) ?? null
  )
}

async function advanceFencing(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  row: DoFailoverRow
): Promise<void> {
  const moveId = doFailoverMoveId(row.workerId, row.failoverId)
  const move = await reconcileWorkerMove(pool, signing, moveId)
  if (await finishWithMove(pool, row, move)) return
  if (move?.state !== 'PENDING') return
  const failed = terminalFence(await fenceStatuses(pool, row.failoverId))
  if (!failed) return
  const reason = `Fence for Durable Object class ${failed.className} failed: ${doFailoverFenceFailure(failed)}`
  const aborted = await failWorkerMove(pool, signing, moveId, reason)
  // Without signing the move cannot publish its cleanup, and a move that
  // finished meanwhile is picked up next time: retry later.
  if (aborted && aborted.state !== 'FAILED') return
  await finish(pool, row.failoverId, 'FENCING', 'FAILED', reason, failed.className)
}

/** Advance one run as far as it can go now; returns its current view. */
export async function reconcileDoFailover(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  failoverId: string
): Promise<DoFailoverView | null> {
  for (let step = 0; step < 2; step += 1) {
    const row = await getRow(pool, failoverId)
    if (!row) return null
    if (row.state === 'MOVING') await advanceMoving(pool, signing, row)
    else if (row.state === 'FENCING') await advanceFencing(pool, signing, row)
    else break
    const next = await getRow(pool, failoverId)
    if (!next || next.state === row.state) break
  }
  return readDoFailover(pool, failoverId)
}

export interface DoFailoverReconcileReport {
  scanned: number
  done: number
  failed: number
  active: number
  errors: { failoverId: string; error: string }[]
}

/** Sweep active runs; called by the job sweeper before worker moves. */
export async function reconcileActiveDoFailovers(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  limit = 200
): Promise<DoFailoverReconcileReport> {
  const { rows } = await pool.query(
    `select failover_id from plane_do_failovers
      where state in ('MOVING','FENCING')
      order by created_at, failover_id limit $1`,
    [limit]
  )
  const report: DoFailoverReconcileReport = {
    scanned: rows.length,
    done: 0,
    failed: 0,
    active: 0,
    errors: [],
  }
  for (const row of rows as Row[]) {
    const failoverId = String(row.failover_id)
    try {
      const result = await reconcileDoFailover(pool, signing, failoverId)
      if (!result) report.errors.push({ failoverId, error: 'failover row disappeared' })
      else if (result.state === 'DONE') report.done += 1
      else if (result.state === 'FAILED') report.failed += 1
      else report.active += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logPlaneEvent('error', 'durable object failover reconcile failed', {
        details: { failoverId, error: message },
      })
      report.errors.push({ failoverId, error: message })
    }
  }
  return report
}
