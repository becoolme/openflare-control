import { z } from 'zod'
import { named } from './schemaSupport.js'

export const WorkerMoveBlocker = named(
  'WorkerMoveBlocker',
  z.looseObject({
    code: z.string().describe('Stable machine-readable blocker code.'),
    binding: z
      .string()
      .optional()
      .describe('Binding name when the blocker comes from a version binding.'),
    detail: z.string(),
  }),
  'One reason a Worker cannot move to the target cell.'
)

export const WorkerTransferabilityReport = named(
  'WorkerTransferabilityReport',
  z.looseObject({
    transferable: z.boolean(),
    blockers: z.array(WorkerMoveBlocker),
  }),
  'Transferability report computed from the active version (every traffic split member) and the target cell.'
)

export const WorkerMove = named(
  'WorkerMove',
  z.looseObject({
    moveId: z.string(),
    state: z.enum(['PENDING', 'TARGET_APPLIED', 'DONE', 'FAILED']),
    sourceCellId: z.string(),
    targetCellId: z.string(),
    reason: z.string().nullable(),
  }),
  'Persisted make-before-break move status.'
)

export const PlannedWorkerMovePublication = named(
  'PlannedWorkerMovePublication',
  z.looseObject({
    phase: z.enum(['TARGET_OVERLAP', 'SOURCE_REMOVAL', 'TARGET_CUTOVER']),
    cellId: z.string(),
    cause: z.string(),
    includesWorker: z.boolean(),
    cronsEnabled: z.boolean(),
  }),
  'One desired-state publication a move will issue.'
)

export const WorkerMoveDryRun = named(
  'WorkerMoveDryRun',
  z.looseObject({
    dryRun: z.literal(true),
    moveId: z.string(),
    sourceCellId: z.string(),
    targetCellId: z.string(),
    report: WorkerTransferabilityReport,
    plannedPublications: z.array(PlannedWorkerMovePublication),
  }),
  'Dry-run move plan; no move row or publication is written.'
)

export const DoFailoverClass = named(
  'DoFailoverClass',
  z.looseObject({
    className: z.string(),
    opId: z.string().describe('The `DO_FAILOVER_FENCE` cell op sent to the target cell.'),
    status: z.enum(['PENDING', 'DONE', 'FAILED', 'EXPIRED']),
    fencedEpoch: z
      .number()
      .int()
      .nullable()
      .describe('Placement epoch of the lost cell that was fenced; null with `noRecord`.'),
    targetEpoch: z
      .number()
      .int()
      .nullable()
      .describe('Placement epoch reserved for the target cell; null with `noRecord`.'),
    alreadyFenced: z.boolean(),
    noRecord: z
      .boolean()
      .describe('The class never held a placement lease, so there was nothing to fence.'),
    error: z.string().nullable(),
  }),
  'Fence status of one Durable Object class in a failover.'
)

export const DoFailover = named(
  'DoFailover',
  z.looseObject({
    failoverId: z.string(),
    state: z.enum(['MOVING', 'FENCING', 'DONE', 'FAILED']),
    workerId: z.string(),
    teamId: z.string(),
    name: z.string(),
    sourceCellId: z.string(),
    targetCellId: z.string(),
    moveId: z.string().nullable().describe('Worker move the run drives; set when the run starts.'),
    reason: z.string().nullable(),
    failedClass: z
      .string()
      .nullable()
      .describe('Durable Object class whose fence failed, when the run failed while fencing.'),
    classes: z
      .array(DoFailoverClass)
      .describe(
        'Fenced classes; empty unless the target could not take every class over on its own.'
      ),
    createdAt: z.string(),
    finishedAt: z.string().nullable(),
  }),
  'Durable Object failover of one Worker off a LOST cell.'
)
