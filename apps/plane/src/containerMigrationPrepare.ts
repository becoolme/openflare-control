/**
 * Target-cell preparation executor for cross-cell standalone container
 * migration.
 *
 * The `planned` step mints one server-built `CONTAINER_MIGRATION_PREPARE`
 * cell operation on the target cell. The cell generates the migration's
 * ephemeral age keypair locally (only the public recipient returns to the
 * plane), pulls the exact frozen image digest with the target's
 * migration-scoped registry credential, and proves each target volume is
 * absent or provably empty before any source workload is touched.
 *
 * The operation identity is deterministic per step attempt, so a plane crash
 * rediscovers the same op and its ACK instead of minting a second keypair or
 * pull. Nothing about the source container changes in this step.
 */
import type { Pool } from 'pg'
import { z } from 'zod'
import {
  DEFAULT_CONTAINER_MIGRATION_MAX_STEP_ATTEMPTS,
  type ContainerMigrationJsonObject,
  type ContainerMigrationStepContext,
  type ContainerMigrationStepExecutors,
  type ContainerMigrationStepResult,
} from './containerMigrationDriver.js'
import { migrationPrepareOpId } from './containerMigrationOperationIds.js'
import {
  evidenceFailure,
  loadFrozenEvidence,
  type ContainerMigrationTargetExecutorDeps,
  type MigrationShadowEvidence,
} from './containerMigrationTarget.js'
import { AGE_RECIPIENT_SHAPE } from './volumeRestores.js'
import type { Row } from './storeRows.js'

export const CONTAINER_MIGRATION_PREPARE_OP_KIND = 'CONTAINER_MIGRATION_PREPARE'
export const CONTAINER_MIGRATION_PREPARE_OP_TTL_MS = 60 * 60_000

const IMAGE_DIGEST_SHAPE = /^(?:sha256:)?[0-9a-f]{64}$/
const VOLUME_STATES = ['absent', 'empty', 'non-empty', 'occupied', 'unknown'] as const

const prepareVolumeDoneSchema = z
  .object({
    volumeId: z.string().min(1).max(128),
    name: z.string().min(1).max(128).optional(),
    volumeName: z.string().min(1).max(128).optional(),
    state: z.enum(VOLUME_STATES).optional(),
    safe: z.boolean().optional(),
    evidence: z.string().min(1).max(256).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.state === undefined && value.safe === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['state'],
        message: 'volume preparation evidence requires state or safe',
      })
    }
  })

export const containerMigrationPrepareDoneResult = z
  .object({
    migrationId: z.string().min(1).max(128),
    containerId: z.string().min(1).max(128).optional(),
    imageDigest: z.string().regex(IMAGE_DIGEST_SHAPE),
    imagePulled: z.boolean().optional(),
    ready: z.boolean(),
    recipientPublicKey: z.string().regex(AGE_RECIPIENT_SHAPE),
    volumes: z.array(prepareVolumeDoneSchema).max(64).optional(),
    durationMs: z
      .number()
      .int()
      .nonnegative()
      .max(24 * 60 * 60_000)
      .optional(),
  })
  .strict()

export type ContainerMigrationPrepareDoneResult = z.infer<
  typeof containerMigrationPrepareDoneResult
>

/** Shape check of a DONE prepare result; null = malformed. */
export function parseContainerMigrationPrepareDoneResult(
  value: unknown
): ContainerMigrationPrepareDoneResult | null {
  const parsed = containerMigrationPrepareDoneResult.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function normalizeMigrationImageDigest(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^(?:sha256:)?([0-9a-f]{64})$/.exec(value)
  return match?.[1] ?? null
}

function volumeStateSafe(entry: { state?: string; safe?: boolean }): boolean {
  const stateSafe =
    entry.state === undefined ? null : entry.state === 'absent' || entry.state === 'empty'
  if (stateSafe === null) return entry.safe === true
  if (entry.safe !== undefined && entry.safe !== stateSafe) return false
  return stateSafe
}

function preparePayload(evidence: MigrationShadowEvidence): ContainerMigrationJsonObject {
  return {
    migrationId: evidence.migration.migrationId,
    tenant: evidence.migration.teamId,
    containerId: evidence.migration.containerId,
    image: evidence.spec.image,
    imageDigest: evidence.migration.imageDigest,
    ...(evidence.spec.imageCredentialRef
      ? { imageCredentialRef: evidence.spec.imageCredentialRef }
      : {}),
    volumes: evidence.volumes.map((volume) => ({
      volumeId: volume.volumeId,
      name: volume.name,
    })),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A DONE ACK must bind to the exact operation inputs. The internal ACK route
 * rejects malformed/mismatched results before updating the op row; this is
 * also rechecked by the executor because the row could be written by an older
 * plane version or a direct database fixture. */
export function verifyContainerMigrationPrepareDone(
  payload: unknown,
  result: ContainerMigrationPrepareDoneResult
): boolean {
  if (!isRecord(payload)) return false
  if (payload.migrationId !== result.migrationId) return false
  if (typeof payload.containerId === 'string' && result.containerId !== undefined) {
    if (result.containerId !== payload.containerId) return false
  }
  const expectedDigest = normalizeMigrationImageDigest(payload.imageDigest)
  if (!expectedDigest || normalizeMigrationImageDigest(result.imageDigest) !== expectedDigest) {
    return false
  }
  const payloadVolumes = Array.isArray(payload.volumes) ? payload.volumes : []
  const expectedIds = new Set<string>()
  for (const entry of payloadVolumes) {
    if (!isRecord(entry) || typeof entry.volumeId !== 'string') return false
    expectedIds.add(entry.volumeId)
  }
  const resultVolumes = result.volumes ?? []
  const seen = new Set<string>()
  for (const entry of resultVolumes) {
    if (!expectedIds.has(entry.volumeId) || seen.has(entry.volumeId)) return false
    seen.add(entry.volumeId)
  }
  return true
}

function queryRows(pool: Pool, sql: string, params: unknown[] = []): Promise<Row[]> {
  return pool.query(sql, params).then((result) => result.rows as Row[])
}

function conflictResult(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {},
  cellOpId?: string
): ContainerMigrationStepResult {
  return {
    status: 'CONFLICT',
    error: { code, message, details },
    ...(cellOpId === undefined ? {} : { cellOpId }),
  }
}

function infrastructureFailure(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {},
  cellOpId?: string
): ContainerMigrationStepResult {
  return {
    status: 'FAILED',
    error: { code, message, retryable: true, details },
    ...(cellOpId === undefined ? {} : { cellOpId }),
  }
}

function permanentFailure(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {},
  cellOpId?: string
): ContainerMigrationStepResult {
  return {
    status: 'FAILED',
    error: { code, message, retryable: false, details },
    ...(cellOpId === undefined ? {} : { cellOpId }),
  }
}

function prepareOutput(
  evidence: MigrationShadowEvidence,
  opId: string,
  extra: ContainerMigrationJsonObject = {}
): ContainerMigrationJsonObject {
  return {
    migrationId: evidence.migration.migrationId,
    targetCellId: evidence.migration.targetCellId,
    image: evidence.spec.image,
    imageDigest: evidence.migration.imageDigest,
    prepareOpId: opId,
    volumes: evidence.volumes.map((volume) => ({
      volumeId: volume.volumeId,
      name: volume.name,
    })),
    ...extra,
  }
}

async function ensurePrepareOp(
  deps: ContainerMigrationTargetExecutorDeps,
  evidence: MigrationShadowEvidence,
  opId: string
): Promise<void> {
  const payload = preparePayload(evidence)
  await deps.pool.query(
    `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
     values ($1,$2,'',$3,$4,$5::jsonb,
             now() + make_interval(secs => $6::double precision / 1000))
     on conflict (id) do nothing`,
    [
      opId,
      evidence.migration.targetCellId,
      evidence.migration.containerId,
      CONTAINER_MIGRATION_PREPARE_OP_KIND,
      JSON.stringify(payload),
      CONTAINER_MIGRATION_PREPARE_OP_TTL_MS,
    ]
  )
}

function errorCodeOf(error: unknown): string {
  const match = /^((?:E|OF)_[A-Z0-9_]+)/.exec(typeof error === 'string' ? error : '')
  return match?.[1] ?? ''
}

function classifyPrepareFailure(
  status: string,
  error: unknown,
  opId: string
): ContainerMigrationStepResult {
  const message = typeof error === 'string' ? error.slice(0, 512) : ''
  const code = errorCodeOf(error)
  if (status === 'EXPIRED' || code.includes('EXPIRED')) {
    return infrastructureFailure(
      'MIGRATION_PREPARE_EXPIRED',
      'the target cell did not answer the preparation operation before it expired',
      { prepareOpId: opId, opStatus: status },
      opId
    )
  }
  if (
    code.includes('CONFLICT') ||
    code.includes('NON_EMPTY') ||
    code.includes('OCCUPIED') ||
    code.includes('TARGET_VOLUME')
  ) {
    return conflictResult(
      'MIGRATION_TARGET_VOLUME_CONFLICT',
      'the target cell refused preparation because a target volume is not safe to write',
      { prepareOpId: opId, opStatus: status, reason: code || null, detail: message },
      opId
    )
  }
  if (code.includes('INVALID')) {
    return permanentFailure(
      'MIGRATION_PREPARE_INVALID',
      'the target cell rejected the preparation operation as invalid',
      { prepareOpId: opId, opStatus: status, reason: code || null, detail: message },
      opId
    )
  }
  if (
    code.includes('CREDENTIAL') ||
    code.includes('REGISTRY') ||
    code.includes('PULL') ||
    code.includes('IMAGE')
  ) {
    return infrastructureFailure(
      'MIGRATION_PREPARE_IMAGE_PULL_FAILED',
      'the target cell could not pull the frozen image during preparation',
      { prepareOpId: opId, opStatus: status, reason: code || null, detail: message },
      opId
    )
  }
  return infrastructureFailure(
    'MIGRATION_PREPARE_FAILED',
    'the target cell reported a failed preparation operation',
    { prepareOpId: opId, opStatus: status, reason: code || null, detail: message },
    opId
  )
}

/** Nothing on the source has changed while the migration is `planned`, so a
 * preparation that failed for good, or ran out of attempts, rolls back at
 * once: the container is unfrozen instead of waiting for an operator. */
function rollBackGivenUpFailure(
  context: ContainerMigrationStepContext,
  result: ContainerMigrationStepResult
): ContainerMigrationStepResult {
  if (result.status !== 'FAILED') return result
  const givenUp =
    result.error.retryable === false ||
    context.attempt >= DEFAULT_CONTAINER_MIGRATION_MAX_STEP_ATTEMPTS
  return givenUp ? { ...result, rollbackOnFailure: true } : result
}

async function executePrepare(
  deps: ContainerMigrationTargetExecutorDeps,
  context: ContainerMigrationStepContext
): Promise<ContainerMigrationStepResult> {
  return rollBackGivenUpFailure(context, await prepareTarget(deps, context))
}

async function prepareTarget(
  deps: ContainerMigrationTargetExecutorDeps,
  context: ContainerMigrationStepContext
): Promise<ContainerMigrationStepResult> {
  const migration = context.migration
  let evidence: MigrationShadowEvidence
  try {
    evidence = await loadFrozenEvidence(deps, migration)
  } catch (error) {
    const classified = evidenceFailure(error)
    if (classified) return classified
    throw error
  }
  if (evidence.containerCellId !== migration.sourceCellId)
    return conflictResult(
      'MIGRATION_PLACEMENT_CHANGED',
      'the container is no longer placed on the migration source cell'
    )
  if (evidence.targetCapabilities?.standaloneContainers !== true)
    return conflictResult(
      'MIGRATION_TARGET_INCAPABLE',
      'the target cell lacks capability: standaloneContainers'
    )
  if (evidence.targetCapabilities?.containerMigrationPrepare !== true)
    return permanentFailure(
      'MIGRATION_TARGET_INCAPABLE',
      'the target cell lacks capability: containerMigrationPrepare'
    )
  if (evidence.volumes.length > 0 && evidence.targetCapabilities?.containerVolumeRestore !== true)
    return conflictResult(
      'MIGRATION_TARGET_INCAPABLE',
      'the target cell lacks capability: containerVolumeRestore'
    )

  const opId = migrationPrepareOpId(context.idempotencyKey)
  await ensurePrepareOp(deps, evidence, opId)
  const [op] = await queryRows(
    deps.pool,
    `select id, status, result, error, expires_at
       from plane_cell_ops
      where id=$1 and cell_id=$2 and kind=$3`,
    [opId, migration.targetCellId, CONTAINER_MIGRATION_PREPARE_OP_KIND]
  )
  if (!op)
    return infrastructureFailure(
      'MIGRATION_PREPARE_OP_MISSING',
      'the target preparation operation disappeared before producing evidence',
      { prepareOpId: opId },
      opId
    )

  const status = String(op.status)
  if (status === 'PENDING') {
    const expiresAt = op.expires_at == null ? null : new Date(String(op.expires_at)).getTime()
    if (expiresAt !== null && expiresAt <= Date.now()) {
      await deps.pool.query(
        `update plane_cell_ops
            set status='EXPIRED', error='container migration prepare expired',
                finished_at=coalesce(finished_at, clock_timestamp())
          where id=$1 and status='PENDING'`,
        [opId]
      )
      return infrastructureFailure(
        'MIGRATION_PREPARE_EXPIRED',
        'the target cell did not answer the preparation operation before it expired',
        { prepareOpId: opId, opStatus: 'EXPIRED' },
        opId
      )
    }
    return {
      status: 'PENDING',
      output: prepareOutput(evidence, opId, {
        waiting: 'target-prepare',
        prepareOp: status,
      }),
      cellOpId: opId,
    }
  }

  if (status !== 'DONE') {
    return classifyPrepareFailure(status, op.error, opId)
  }

  const parsed = parseContainerMigrationPrepareDoneResult(op.result)
  if (!parsed)
    return conflictResult(
      'MIGRATION_PREPARE_EVIDENCE_INVALID',
      'the target cell reported a malformed preparation result',
      { prepareOpId: opId },
      opId
    )
  const payload = preparePayload(evidence)
  if (!verifyContainerMigrationPrepareDone(payload, parsed))
    return conflictResult(
      'MIGRATION_PREPARE_EVIDENCE_MISMATCH',
      'the target preparation evidence does not match this migration attempt',
      { prepareOpId: opId },
      opId
    )
  if (parsed.ready !== true || parsed.imagePulled === false)
    return conflictResult(
      'MIGRATION_PREPARE_NOT_READY',
      'the target cell reported preparation as not ready',
      {
        prepareOpId: opId,
        ready: parsed.ready,
        imagePulled: parsed.imagePulled ?? null,
      },
      opId
    )

  const returnedById = new Map(
    (parsed.volumes ?? []).map((entry) => [entry.volumeId, entry] as const)
  )
  const unsafeVolumes: ContainerMigrationJsonObject[] = []
  for (const volume of evidence.volumes) {
    const returned = returnedById.get(volume.volumeId)
    if (!returned) {
      unsafeVolumes.push({
        volumeId: volume.volumeId,
        name: volume.name,
        state: 'unknown',
        evidence: 'missing-preflight-evidence',
      })
      continue
    }
    if (!volumeStateSafe(returned)) {
      unsafeVolumes.push({
        volumeId: volume.volumeId,
        name: volume.name,
        state: returned.state ?? 'unknown',
        ...(returned.evidence === undefined ? {} : { evidence: returned.evidence }),
      })
    }
  }
  if (unsafeVolumes.length > 0)
    return conflictResult(
      'MIGRATION_TARGET_VOLUME_CONFLICT',
      'the target cell cannot prove every target volume is absent or empty',
      { prepareOpId: opId, volumes: unsafeVolumes },
      opId
    )

  const recipientPublicKey = parsed.recipientPublicKey
  return {
    status: 'DONE',
    recipientPublicKey,
    output: prepareOutput(evidence, opId, {
      ready: true,
      imagePulled: true,
      recipientPublicKey,
      prepareOpId: opId,
      volumes: evidence.volumes.map((volume) => {
        const returned = returnedById.get(volume.volumeId)!
        return {
          volumeId: volume.volumeId,
          name: volume.name,
          state: returned.state ?? (returned.safe === true ? 'empty' : 'unknown'),
          ...(returned.evidence === undefined ? {} : { evidence: returned.evidence }),
        }
      }),
      ...(parsed.durationMs === undefined ? {} : { durationMs: parsed.durationMs }),
    }),
    cellOpId: opId,
  }
}

/** Real executor for the `planned` saga state (target preparation). */
export function createContainerMigrationPrepareExecutors(
  deps: ContainerMigrationTargetExecutorDeps
): Pick<ContainerMigrationStepExecutors, 'planned'> {
  return {
    planned: (context) => executePrepare(deps, context),
  }
}
