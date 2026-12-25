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
