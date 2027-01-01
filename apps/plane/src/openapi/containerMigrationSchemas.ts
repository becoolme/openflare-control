import {
  CONTAINER_MIGRATION_CUTOVER_MODES,
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MAX,
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MIN,
  CONTAINER_MIGRATION_STATES,
  CONTAINER_MIGRATION_STEP_STATUSES,
} from '../containerMigrationState.js'
import { named, timestamp } from './schemaSupport.js'
import { z } from 'zod'

export const ContainerMigrationPublicTcpPlan = named(
  'ContainerMigrationPublicTcpPlan',
  z.looseObject({
    ports: z
      .array(
        z.looseObject({
          portName: z.string(),
          sourceHostPort: z.number().int().min(1024).max(65535),
          targetHostPort: z
            .number()
            .int()
            .min(1024)
            .max(65535)
            .optional()
            .describe(
              'Target host port in the reviewed plan. Missing only on legacy plans written before target ports were bound into confirmation.'
            ),
          allowCidrs: z.array(z.string()),
        })
      )
      .optional(),
    sourceAddress: z.string().nullable().optional(),
    targetAddress: z.string().nullable().optional(),
  }),
  'Planned public TCP endpoint mapping for a container migration. Current plans include the exact target host port for every exposure; the cutover transaction recomputes this mapping under the target allocation lock and requires reconfirmation if it changed.'
)

export const ContainerMigration = named(
  'ContainerMigration',
  z.looseObject({
    migrationId: z.string(),
    containerId: z.string(),
    containerName: z.string(),
    teamId: z.string(),
    environmentId: z.string(),
    sourceCellId: z.string(),
    targetCellId: z.string(),
    state: z.enum(CONTAINER_MIGRATION_STATES),
    deploymentId: z.string(),
    imageDigest: z.string(),
    specSha256: z.string(),
    envSnapshotId: z.string().nullable(),
    sourceCommit: z.string().nullable(),
    callerKey: z.string(),
    publicTcpPlan: ContainerMigrationPublicTcpPlan,
    endpointDiffDigest: z
      .string()
      .describe(
        'Digest of the planned public TCP endpoint diff, including the target host-port mapping; a cutover confirmation must send this exact value.'
      ),
    confirmationDigest: z.string().nullable(),
    cutoverMode: z
      .enum(CONTAINER_MIGRATION_CUTOVER_MODES)
      .describe(
        '`manual` waits in awaiting-cutover for the confirm operation; `automatic` was confirmed by the migration creation request and is advanced by the migration reconciler.'
      ),
    sourceRetentionHours: z
      .number()
      .int()
      .min(CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MIN)
      .max(CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MAX)
      .describe(
        'Hours for which an ordinary migration keeps the stopped source projection and source volume data intact after cutover (1-168); a lost-cell restore instead retains that evidence indefinitely.'
      ),
    sourceRetainUntil: timestamp,
    sourceCleanupState: z.enum(['pending', 'retained', 'cleaned', 'skipped']),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    conflict: z.looseObject({}).nullable(),
    retryCount: z.number().int(),
    rollbackOriginState: z.enum(CONTAINER_MIGRATION_STATES).nullable(),
    originKind: z
      .enum(['migration', 'lost-cell-restore'])
      .describe(
        '`migration` is an operator-planned move; `lost-cell-restore` was seeded from confirmed backups after the source cell was declared LOST and keeps its stopped source shadow indefinitely.'
      ),
    actorKind: z.string(),
    actorId: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    terminalAt: timestamp,
  }),
  'One planned or in-flight cross-cell migration of a standalone container, frozen to one deployment. ' +
    'The state machine advances through planned, quiescing, moving-data, deploying, verifying, ' +
    'awaiting-cutover, cutover and done, with rolling-back reachable before cutover.'
)

export const ContainerMigrationStep = named(
  'ContainerMigrationStep',
  z.looseObject({
    stepKey: z.string(),
    attempt: z.number().int(),
    status: z.enum(CONTAINER_MIGRATION_STEP_STATUSES),
    idempotencyKey: z.string(),
    cellOpId: z.string().nullable(),
    publicationCellId: z.string().nullable(),
    publicationRevision: z.number().int().nullable(),
    output: z.looseObject({}).nullable(),
    error: z.looseObject({}).nullable(),
    createdAt: timestamp,
    startedAt: timestamp,
    finishedAt: timestamp,
  }),
  'One persisted migration step attempt with its bounded, audit-safe output and error evidence.'
)
