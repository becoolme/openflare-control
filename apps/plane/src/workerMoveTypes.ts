export const WORKER_MOVE_STATES = ['PENDING', 'TARGET_APPLIED', 'DONE', 'FAILED'] as const
export type WorkerMoveState = (typeof WORKER_MOVE_STATES)[number]

export const WORKER_MOVE_ACTIVE_STATES: readonly WorkerMoveState[] = ['PENDING', 'TARGET_APPLIED']
export const WORKER_MOVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const DO_FAILOVER_READMISSION_REASON =
  'Source cell was readmitted before the failover completed'
export const WORKER_MOVE_IDEMPOTENCY_KEY_MAX = 256

export interface WorkerMoveBlocker {
  code: string
  binding?: string
  detail: string
}

export interface WorkerTransferabilityReport {
  transferable: boolean
  blockers: WorkerMoveBlocker[]
}

export interface WorkerMoveView {
  moveId: string
  state: WorkerMoveState
  sourceCellId: string
  targetCellId: string
  reason: string | null
}

export interface PlannedWorkerMovePublication {
  phase: 'TARGET_OVERLAP' | 'SOURCE_REMOVAL' | 'TARGET_CUTOVER'
  cellId: string
  cause: string
  includesWorker: boolean
  cronsEnabled: boolean
}

export interface WorkerMoveRow extends WorkerMoveView {
  workerId: string
  teamId: string
  workerName: string
  idempotencyKey: string | null
  targetPublicationRevision: number | null
  sourcePublicationRevision: number | null
  actorKind: string | null
  actorId: string | null
  report: WorkerTransferabilityReport | null
  /** Set when a Durable Object failover run started this move. */
  doFailoverId: string | null
  createdAt: Date
  updatedAt: Date
  finishedAt: Date | null
}
