/**
 * Data-move executor for cross-cell standalone container migration.
 *
 * The step has one safety rule: a target volume is never written unless the
 * target cell has positively proved (during the non-destructive prepare
 * phase) that it can stage the archive and that an apply into that volume is
 * safe. The restore is minted with `applyMode = 'require-empty'`, and the
 * cell's final pre-apply inspection refuses a non-empty or unknown target.
 *
 * The executor therefore runs two passes:
 *
 * 1. probe/stage: mint or adopt one deterministic prepare restore per frozen
 *    volume, then wait until every restore is READY. A prepare conflict (for
 *    example an unknown target volume) stops the step as a CONFLICT before a
 *    single apply operation exists.
 * 2. apply: only after every volume passed the probe, mint the exact-stage
 *    apply operation and wait for the verified DONE result.
 *
 * Restore identities are deterministic functions of the step idempotency key
 * and volume id, and a migration-owned restore row is adopted after a crash.
 * A resumed step can therefore observe an already staged or already applied
 * restore instead of writing the target a second time. A terminal apply
 * failure is never retried: the target may be partially written, so it is a
 * conflict that requires operator intervention, matching the parent design's
 * unknown-target-volume rule.
 */
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import {
  type ContainerMigrationJsonObject,
  type ContainerMigrationRecord,
  type ContainerMigrationStepContext,
  type ContainerMigrationStepExecutors,
  type ContainerMigrationStepResult,
} from './containerMigrationDriver.js'
import {
  evidenceFailure,
  loadFrozenEvidence,
  type ContainerMigrationTargetExecutorDeps,
  type MigrationShadowEvidence,
} from './containerMigrationTarget.js'
import type { Row } from './storeRows.js'
import {
  AGE_RECIPIENT_SHAPE,
  VOLUME_RESTORE_ID_SHAPE,
  expireStuckVolumeRestores,
  loadRestorableVolumeBackup,
  mintVolumeRestoreApply,
  mintVolumeRestorePrepare,
  VolumeRestoreRefused,
} from './volumeRestores.js'

const DRIVER_ACTOR = 'system:container-migration-driver'
const ACTIVE_RESTORE_STATUSES = [
  'PREPARE_PENDING',
  'PREPARING',
  'READY',
  'APPLY_PENDING',
  'APPLYING',
] as const
const TARGET_VOLUME_CONFLICT_CODES = new Set([
  'E_VOLUME_RESTORE_CONFLICT',
  'OF_VOLUME_RESTORE_CONFLICT',
])
const NON_RETRYABLE_PREPARE_CODES = new Set([
  'E_VOLUME_RESTORE_INVALID',
  'E_VOLUME_RESTORE_INTEGRITY',
])

export interface ContainerMigrationDataMoveExecutorDeps extends ContainerMigrationTargetExecutorDeps {
  /** age X25519 recipient the target cell can use to open the final backup. */
  restoreRecipientPublicKey?: string
  backupAgeRecipients?: readonly string[]
}

interface MoveVolume {
  volumeId: string
  volumeName: string
  mountPath: string
  backupId: string
  backupBytes: number
  backupSha256: string
}

interface RestoreEvidence {
  restoreId: string
  prepareOpId: string | null
  applyOpId: string | null
  stageId: string | null
  status: string
  bytes: number | null
  fileCount: number | null
  preRestoreVolume: string | null
  error: string | null
}

interface MoveProgress {
  volumeId: string
  volumeName: string
  backupId: string
  restoreId: string | null
  status: string
  stageId: string | null
  probe: 'pending' | 'ready' | 'conflict'
}

function queryRows(pool: Pool, sql: string, params: unknown[] = []): Promise<Row[]> {
  return pool.query(sql, params).then((result) => result.rows as Row[])
}

function hashHex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Stable restore identity for one step attempt and volume. A rediscovered
 * attempt attaches to the same restore row instead of staging twice. */
export function migrationRestoreId(idempotencyKey: string, volumeId: string): string {
  return `vres_${hashHex(`${idempotencyKey}:restore:${volumeId}`).slice(0, 20)}`
}

/** UUID-shaped stable op id for the prepare phase. */
export function migrationRestorePrepareOpId(idempotencyKey: string, volumeId: string): string {
  return uuidFromHash(hashHex(`${idempotencyKey}:restore-prepare:${volumeId}`))
}

/** UUID-shaped stable op id for the apply phase. */
export function migrationRestoreApplyOpId(idempotencyKey: string, volumeId: string): string {
  return uuidFromHash(hashHex(`${idempotencyKey}:restore-apply:${volumeId}`))
}

function uuidFromHash(hex: string): string {
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(
    17,
    20
  )}-${hex.slice(20, 32)}`
}

function conflictResult(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return { status: 'CONFLICT', error: { code, message, details } }
}

function retryableFailure(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return { status: 'FAILED', error: { code, message, retryable: true, details } }
}

function permanentFailure(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return { status: 'FAILED', error: { code, message, retryable: false, details } }
}

/** Leading machine code of a cell restore error (`E_X: message`). */
export function restoreFailureCode(error: string | null | undefined): string | null {
  const match = /^((?:E|OF)_[A-Z0-9_]+)/.exec(error ?? '')
  return match?.[1] ?? null
}

function mapRestore(row: Row): RestoreEvidence {
  const prepare = (row.prepare_result ?? null) as Record<string, unknown> | null
  const apply = (row.apply_result ?? null) as Record<string, unknown> | null
  const result = apply ?? prepare
  return {
    restoreId: String(row.id),
    prepareOpId: row.prepare_op_id == null ? null : String(row.prepare_op_id),
    applyOpId: row.apply_op_id == null ? null : String(row.apply_op_id),
    stageId: row.stage_id == null ? null : String(row.stage_id),
    status: String(row.status),
    bytes: typeof result?.bytes === 'number' ? result.bytes : null,
    fileCount: typeof result?.fileCount === 'number' ? result.fileCount : null,
    preRestoreVolume:
      typeof apply?.preRestoreVolume === 'string' ? String(apply.preRestoreVolume) : null,
    error: row.error == null ? null : String(row.error),
  }
}

async function loadRestore(pool: Pool, restoreId: string): Promise<Row | null> {
  const [row] = await queryRows(pool, 'select * from plane_volume_restores where id=$1', [
    restoreId,
  ])
  return row ?? null
}

async function loadActiveRestoreForVolume(pool: Pool, volumeId: string): Promise<Row | null> {
  const [row] = await queryRows(
    pool,
    `select * from plane_volume_restores
      where volume_id=$1 and status = any($2::text[])
      order by created_at desc limit 1`,
    [volumeId, ACTIVE_RESTORE_STATUSES]
  )
  return row ?? null
}

function restoreMatchesAdoption(
  row: Row,
  migration: ContainerMigrationRecord,
  volume: MoveVolume
): boolean {
  // Older rows predate migration_id; their exact coordinates still prove they
  // belong to this move.
  return (
    (row.migration_id == null || row.migration_id === migration.migrationId) &&
    String(row.backup_id) === volume.backupId &&
    String(row.volume_id) === volume.volumeId &&
    String(row.container_id) === migration.containerId &&
    String(row.team_id) === migration.teamId &&
    String(row.target_cell_id) === migration.targetCellId &&
    Number(row.bytes) === volume.backupBytes &&
    String(row.sha256) === volume.backupSha256
  )
}

function restoreBelongsToMigration(
  row: Row,
  migration: ContainerMigrationRecord,
  volume: MoveVolume
): boolean {
  return (
    row.migration_id === migration.migrationId && restoreMatchesAdoption(row, migration, volume)
  )
}

/** Persist the target-probe and staged-restore evidence on the per-volume
 * migration row. This row is the durable, operator-readable evidence for the
 * data move and survives cell-op pruning. */
async function recordMoveEvidence(
  pool: Pool,
  migration: ContainerMigrationRecord,
  volume: MoveVolume,
  probe: 'pending' | 'ready' | 'conflict',
  restore: RestoreEvidence | null,
  probeEvidence: ContainerMigrationJsonObject
): Promise<void> {
  await pool.query(
    `insert into plane_container_migration_volumes
       (migration_id, volume_id, volume_name, mount_path, backup_id,
        target_probe_state, target_probe_evidence,
        restore_id, restore_prepare_op_id, restore_apply_op_id, restore_stage_id,
        restore_status, restore_bytes, restore_file_count, restore_pre_volume,
        restore_error, restored_at, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16,
             case when $12='DONE' then now() else null end, now())
     on conflict (migration_id, volume_id) do update set
       volume_name=excluded.volume_name,
       mount_path=excluded.mount_path,
       backup_id=excluded.backup_id,
       target_probe_state=excluded.target_probe_state,
       target_probe_evidence=excluded.target_probe_evidence,
       restore_id=excluded.restore_id,
       restore_prepare_op_id=excluded.restore_prepare_op_id,
       restore_apply_op_id=excluded.restore_apply_op_id,
       restore_stage_id=excluded.restore_stage_id,
       restore_status=excluded.restore_status,
       restore_bytes=excluded.restore_bytes,
       restore_file_count=excluded.restore_file_count,
       restore_pre_volume=excluded.restore_pre_volume,
       restore_error=excluded.restore_error,
       restored_at=case when excluded.restore_status='DONE' then now() else null end,
       updated_at=now()`,
    [
      migration.migrationId,
      volume.volumeId,
      volume.volumeName,
      volume.mountPath,
      volume.backupId,
      probe === 'conflict' ? 'CONFLICT' : probe === 'pending' ? 'PENDING' : 'READY',
      JSON.stringify(probeEvidence),
      restore?.restoreId ?? null,
      restore?.prepareOpId ?? null,
      restore?.applyOpId ?? null,
      restore?.stageId ?? null,
      restore?.status ?? null,
      restore?.bytes ?? null,
      restore?.fileCount ?? null,
      restore?.preRestoreVolume ?? null,
      restore?.error ?? null,
    ]
  )
}

function progressOf(
  volume: MoveVolume,
  restore: RestoreEvidence | null,
  probe: 'pending' | 'ready' | 'conflict'
): MoveProgress {
  return {
    volumeId: volume.volumeId,
    volumeName: volume.volumeName,
    backupId: volume.backupId,
    restoreId: restore?.restoreId ?? null,
    status: restore?.status ?? 'MISSING',
    stageId: restore?.stageId ?? null,
    probe,
  }
}

async function loadMoveVolumes(
  deps: ContainerMigrationDataMoveExecutorDeps,
  evidence: MigrationShadowEvidence
): Promise<MoveVolume[] | ContainerMigrationStepResult> {
  const migration = evidence.migration
  if (evidence.volumes.length === 0) return []
  const rows = await queryRows(
    deps.pool,
    `select volume_id, volume_name, mount_path, backup_id, backup_status,
            backup_object_key, backup_bytes, backup_sha256
       from plane_container_migration_volumes
      where migration_id=$1`,
    [migration.migrationId]
  )
  const byId = new Map(rows.map((row) => [String(row.volume_id), row]))
  const volumes: MoveVolume[] = []
  for (const frozen of evidence.volumes) {
    const row = byId.get(frozen.volumeId)
    if (!row)
      return conflictResult(
        'MIGRATION_DATA_BACKUP_MISSING',
        `the final backup of ${frozen.name} was not recorded by quiescing`,
        { volumeId: frozen.volumeId, volumeName: frozen.name }
      )
    const backupId = String(row.backup_id ?? '')
    const status = String(row.backup_status ?? '')
    const objectKey = typeof row.backup_object_key === 'string' ? row.backup_object_key : ''
    const bytes = row.backup_bytes == null ? null : Number(row.backup_bytes)
    const sha256 = typeof row.backup_sha256 === 'string' ? row.backup_sha256 : ''
    if (
      status !== 'DONE' ||
      !/^vbk_[0-9a-z]{1,64}$/.test(backupId) ||
      !objectKey ||
      bytes === null ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      !/^[0-9a-f]{64}$/.test(sha256)
    )
      return conflictResult(
        'MIGRATION_DATA_BACKUP_INVALID',
        `the recorded final backup of ${frozen.name} is not a complete restorable archive`,
        {
          volumeId: frozen.volumeId,
          volumeName: frozen.name,
          backupId,
          status,
          hasObjectKey: objectKey.length > 0,
          hasBytes: bytes !== null,
          hasSha256: /^[0-9a-f]{64}$/.test(sha256),
        }
      )
    volumes.push({
      volumeId: frozen.volumeId,
      volumeName: frozen.name,
      mountPath: frozen.mountPath,
      backupId,
      backupBytes: bytes,
      backupSha256: sha256,
    })
  }
  return volumes
}

/**
 * Prove the plane-side half of the target-volume rule before asking any cell
 * to stage data. A live volume row must still be on the source cell: a row
 * already on the target, a deleted row, or a missing row means the target
 * volume identity is unknown or foreign, which is treated as non-empty.
 */
async function probeTargetVolumePlacement(
  deps: ContainerMigrationDataMoveExecutorDeps,
  migration: ContainerMigrationRecord,
  volume: MoveVolume
): Promise<
  | { kind: 'ok'; evidence: ContainerMigrationJsonObject }
  | { kind: 'result'; result: ContainerMigrationStepResult }
> {
  const [row] = await queryRows(
    deps.pool,
    `select cluster_id, deleted_at, purged_at
       from plane_container_volumes where volume_id=$1`,
    [volume.volumeId]
  )
  if (!row)
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_TARGET_VOLUME_UNVERIFIED',
        `the live volume row for ${volume.volumeName} is missing`,
        { volumeId: volume.volumeId, volumeName: volume.volumeName, evidence: 'row-missing' }
      ),
    }
  if (row.deleted_at != null || row.purged_at != null)
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_TARGET_VOLUME_UNVERIFIED',
        `the live volume row for ${volume.volumeName} is deleted or purged`,
        { volumeId: volume.volumeId, volumeName: volume.volumeName, evidence: 'row-retired' }
      ),
    }
  if (String(row.cluster_id) !== migration.sourceCellId)
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_TARGET_VOLUME_UNVERIFIED',
        `the live volume row for ${volume.volumeName} no longer belongs to the source cell`,
        {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          evidence: 'placement-changed',
          clusterId: String(row.cluster_id),
        }
      ),
    }
  return {
    kind: 'ok',
    evidence: {
      evidence: 'source-placement',
      sourceCellId: migration.sourceCellId,
      liveVolumeRow: true,
    },
  }
}

async function ensureRestore(
  deps: ContainerMigrationDataMoveExecutorDeps,
  evidence: MigrationShadowEvidence,
  volume: MoveVolume,
  context: ContainerMigrationStepContext
): Promise<{ kind: 'ready'; row: Row } | { kind: 'result'; result: ContainerMigrationStepResult }> {
  const migration = evidence.migration
  const restoreId = migrationRestoreId(context.idempotencyKey, volume.volumeId)
  const prepareOpId = migrationRestorePrepareOpId(context.idempotencyKey, volume.volumeId)

  const existing = await loadRestore(deps.pool, restoreId)
  if (existing) {
    if (!restoreBelongsToMigration(existing, migration, volume))
      return {
        kind: 'result',
        result: conflictResult(
          'MIGRATION_RESTORE_IDENTITY_MISMATCH',
          `the deterministic restore of ${volume.volumeName} binds to another migration`,
          { volumeId: volume.volumeId, restoreId }
        ),
      }
    return { kind: 'ready', row: existing }
  }

  const recipient = deps.restoreRecipientPublicKey ?? deps.backupAgeRecipients?.[0]
  if (!recipient || !AGE_RECIPIENT_SHAPE.test(recipient))
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_RESTORE_RECIPIENT_MISSING',
        'the target cell has no configured age recipient for the final backup',
        { volumeId: volume.volumeId, volumeName: volume.volumeName }
      ),
    }

  const active = await loadActiveRestoreForVolume(deps.pool, volume.volumeId)
  if (active) {
    if (restoreMatchesAdoption(active, migration, volume)) return { kind: 'ready', row: active }
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_RESTORE_BUSY',
        `another active restore owns the target volume ${volume.volumeName}`,
        {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          activeRestoreId: String(active.id),
          activeStatus: String(active.status),
        }
      ),
    }
  }

  let backup: Row | null
  try {
    backup = await loadRestorableVolumeBackup(deps.pool, volume.volumeId, volume.backupId)
  } catch (error) {
    // ignore: loadRestorableVolumeBackup throws a typed refusal for a pruned or
    // incomplete backup; it becomes the conflict result below.
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_DATA_BACKUP_INVALID',
        error instanceof Error ? error.message : String(error),
        {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          backupId: volume.backupId,
        }
      ),
    }
  }
  if (!backup)
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_DATA_BACKUP_MISSING',
        `the final backup ${volume.backupId} of ${volume.volumeName} is no longer restorable`,
        { volumeId: volume.volumeId, volumeName: volume.volumeName, backupId: volume.backupId }
      ),
    }
  if (
    String(backup.container_id) !== migration.containerId ||
    String(backup.team_id) !== migration.teamId
  )
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_DATA_BACKUP_IDENTITY_MISMATCH',
        `the final backup ${volume.backupId} does not belong to the migrated container`,
        { volumeId: volume.volumeId, volumeName: volume.volumeName, backupId: volume.backupId }
      ),
    }

  try {
    const row = await mintVolumeRestorePrepare(deps.pool, backup, {
      targetCellId: migration.targetCellId,
      recipientPublicKey: recipient,
      applyMode: 'require-empty',
      restoreId,
      opId: prepareOpId,
      migrationId: migration.migrationId,
    })
    return { kind: 'ready', row }
  } catch (error) {
    if (!(error instanceof VolumeRestoreRefused)) throw error
    if (error.reason === 'OF_VOLUME_RESTORE_BUSY') {
      const raced = await loadActiveRestoreForVolume(deps.pool, volume.volumeId)
      if (raced && restoreMatchesAdoption(raced, migration, volume))
        return { kind: 'ready', row: raced }
      return {
        kind: 'result',
        result: conflictResult(
          'MIGRATION_RESTORE_BUSY',
          `another active restore owns the target volume ${volume.volumeName}`,
          {
            volumeId: volume.volumeId,
            volumeName: volume.volumeName,
            activeRestoreId: raced ? String(raced.id) : null,
          }
        ),
      }
    }
    return {
      kind: 'result',
      result: conflictResult('MIGRATION_RESTORE_UNAVAILABLE', error.message, {
        volumeId: volume.volumeId,
        volumeName: volume.volumeName,
        reason: error.reason,
      }),
    }
  }
}

type PhaseStatus =
  | { kind: 'pending'; restore: RestoreEvidence; probe: 'pending' }
  | { kind: 'ready'; restore: RestoreEvidence; probe: 'ready' }
  | { kind: 'done'; restore: RestoreEvidence; probe: 'ready' }
  | { kind: 'conflict'; restore: RestoreEvidence; code: string; message: string }
  | { kind: 'failed'; restore: RestoreEvidence; code: string; message: string; retryable: boolean }

function classifyProbe(restore: RestoreEvidence, volume: MoveVolume): PhaseStatus {
  switch (restore.status) {
    case 'PREPARE_PENDING':
    case 'PREPARING':
      return { kind: 'pending', restore, probe: 'pending' }
    case 'READY':
      return { kind: 'ready', restore, probe: 'ready' }
    case 'DONE':
      return { kind: 'done', restore, probe: 'ready' }
    case 'APPLY_PENDING':
    case 'APPLYING':
      return { kind: 'ready', restore, probe: 'ready' }
    case 'FAILED':
    case 'EXPIRED': {
      if (restore.applyOpId !== null)
        return {
          kind: 'conflict',
          restore,
          code: 'MIGRATION_RESTORE_APPLY_INCONCLUSIVE',
          message: `the probe of ${volume.volumeName} ended ${restore.status} after an apply was minted`,
        }
      const reason = restoreFailureCode(restore.error)
      if (reason && TARGET_VOLUME_CONFLICT_CODES.has(reason))
        return {
          kind: 'conflict',
          restore,
          code: 'MIGRATION_TARGET_VOLUME_CONFLICT',
          message: `the target volume ${volume.volumeName} is non-empty or its state is unknown`,
        }
      return {
        kind: 'failed',
        restore,
        code: reason ?? 'MIGRATION_RESTORE_PREPARE_FAILED',
        message:
          restore.error ?? `the staged restore of ${volume.volumeName} ended ${restore.status}`,
        retryable: restore.status === 'EXPIRED' || !NON_RETRYABLE_PREPARE_CODES.has(reason ?? ''),
      }
    }
    default:
      return {
        kind: 'conflict',
        restore,
        code: 'MIGRATION_RESTORE_STATE_UNKNOWN',
        message: `the restore of ${volume.volumeName} reported an unknown status`,
      }
  }
}

async function settleProbe(
  deps: ContainerMigrationDataMoveExecutorDeps,
  evidence: MigrationShadowEvidence,
  volume: MoveVolume,
  context: ContainerMigrationStepContext
): Promise<
  | { kind: 'ready'; restore: RestoreEvidence }
  | { kind: 'pending'; restore: RestoreEvidence }
  | { kind: 'result'; result: ContainerMigrationStepResult }
> {
  const placement = await probeTargetVolumePlacement(deps, evidence.migration, volume)
  if (placement.kind === 'result') return { kind: 'result', result: placement.result }

  const ensured = await ensureRestore(deps, evidence, volume, context)
  if (ensured.kind === 'result') return ensured
  const restore = mapRestore(ensured.row)
  const status = classifyProbe(restore, volume)
  const probeEvidence: ContainerMigrationJsonObject = {
    ...placement.evidence,
    phase: 'prepare',
    restoreId: restore.restoreId,
    restoreStatus: restore.status,
    ...(restore.stageId === null ? {} : { stageId: restore.stageId }),
  }
  if (status.kind === 'ready' || status.kind === 'done') {
    await recordMoveEvidence(deps.pool, evidence.migration, volume, 'ready', restore, probeEvidence)
    return { kind: 'ready', restore }
  }
  if (status.kind === 'pending') {
    await recordMoveEvidence(
      deps.pool,
      evidence.migration,
      volume,
      'pending',
      restore,
      probeEvidence
    )
    return { kind: 'pending', restore }
  }
  if (status.kind === 'conflict') {
    await recordMoveEvidence(deps.pool, evidence.migration, volume, 'conflict', restore, {
      ...probeEvidence,
      evidence: 'target-conflict',
      reason: restoreFailureCode(restore.error) ?? status.code,
    })
    return {
      kind: 'result',
      result: conflictResult(status.code, status.message, {
        volumeId: volume.volumeId,
        volumeName: volume.volumeName,
        backupId: volume.backupId,
        restoreId: restore.restoreId,
        phase: 'prepare',
        status: restore.status,
        reason: restoreFailureCode(restore.error),
      }),
    }
  }
  await recordMoveEvidence(deps.pool, evidence.migration, volume, 'pending', restore, probeEvidence)
  return {
    kind: 'result',
    result: status.retryable
      ? retryableFailure(status.code, status.message, {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          restoreId: restore.restoreId,
          phase: 'prepare',
        })
      : permanentFailure(status.code, status.message, {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          restoreId: restore.restoreId,
          phase: 'prepare',
        }),
  }
}

async function applyRestore(
  deps: ContainerMigrationDataMoveExecutorDeps,
  evidence: MigrationShadowEvidence,
  volume: MoveVolume,
  context: ContainerMigrationStepContext,
  restore: RestoreEvidence
): Promise<
  | { kind: 'done'; restore: RestoreEvidence }
  | { kind: 'pending'; restore: RestoreEvidence }
  | { kind: 'result'; result: ContainerMigrationStepResult }
> {
  if (restore.status === 'DONE') return { kind: 'done', restore }
  if (restore.status === 'APPLY_PENDING' || restore.status === 'APPLYING')
    return { kind: 'pending', restore }
  if (restore.status === 'FAILED' || restore.status === 'EXPIRED') {
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_RESTORE_APPLY_INCONCLUSIVE',
        `the apply into ${volume.volumeName} ended ${restore.status}; the target may be partially written`,
        {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          restoreId: restore.restoreId,
          status: restore.status,
          reason: restoreFailureCode(restore.error),
        }
      ),
    }
  }
  if (restore.status !== 'READY' || !restore.stageId)
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_RESTORE_NOT_READY',
        `the staged restore of ${volume.volumeName} has no confirmed stage to apply`,
        {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          restoreId: restore.restoreId,
          status: restore.status,
        }
      ),
    }

  const applyOpId =
    restore.applyOpId ?? migrationRestoreApplyOpId(context.idempotencyKey, volume.volumeId)
  try {
    const row = await mintVolumeRestoreApply(
      deps.pool,
      restore.restoreId,
      `${DRIVER_ACTOR}:${evidence.migration.migrationId}`,
      restore.stageId,
      { opId: applyOpId }
    )
    return { kind: 'pending', restore: mapRestore(row) }
  } catch (error) {
    if (!(error instanceof VolumeRestoreRefused)) throw error
    const current = await loadRestore(deps.pool, restore.restoreId)
    if (current) {
      const mapped = mapRestore(current)
      if (mapped.status === 'DONE') return { kind: 'done', restore: mapped }
      if (mapped.status === 'APPLY_PENDING' || mapped.status === 'APPLYING')
        return { kind: 'pending', restore: mapped }
    }
    return {
      kind: 'result',
      result: conflictResult(
        error.reason === 'OF_VOLUME_RESTORE_CONTAINER_RUNNING'
          ? 'MIGRATION_RESTORE_TARGET_RUNNING'
          : 'MIGRATION_RESTORE_APPLY_REFUSED',
        error.message,
        {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          restoreId: restore.restoreId,
          reason: error.reason,
        }
      ),
    }
  }
}

async function executeMoveData(
  deps: ContainerMigrationDataMoveExecutorDeps,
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
      'the canonical placement left the source cell before the data move'
    )
  if (evidence.targetCapabilities?.standaloneContainers !== true)
    return conflictResult(
      'MIGRATION_TARGET_INCAPABLE',
      'the target cell lacks capability: standaloneContainers'
    )
  if (evidence.volumes.length > 0 && evidence.targetCapabilities?.containerVolumeRestore !== true)
    return conflictResult(
      'MIGRATION_TARGET_INCAPABLE',
      'the target cell lacks capability: containerVolumeRestore'
    )

  const volumes = await loadMoveVolumes(deps, evidence)
  if (!Array.isArray(volumes)) return volumes
  const baseOutput: ContainerMigrationJsonObject = {
    targetCellId: migration.targetCellId,
    dataMove: 'staged-restore',
    applyMode: 'require-empty',
  }
  if (volumes.length === 0)
    return { status: 'DONE', output: { ...baseOutput, volumes: [], restoredBytes: 0 } }

  // Maintenance point: a delivered restore op that the cell never finished
  // must become terminal so the probe can classify it instead of polling a
  // stale active row forever.
  await expireStuckVolumeRestores(deps.pool)

  const progress: MoveProgress[] = []
  const ready: { volume: MoveVolume; restore: RestoreEvidence }[] = []
  // Probe every volume even after the first conflict so the operator sees all
  // target-volume problems at once. Prepare is non-destructive, so this cannot
  // write a target. The first conflict still stops the step before any apply.
  let firstFailure: ContainerMigrationStepResult | null = null
  for (const volume of volumes) {
    const settled = await settleProbe(deps, evidence, volume, context)
    if (settled.kind === 'result') {
      // A target conflict is the operator-actionable verdict; it must win over
      // an unrelated retryable probe failure seen for another volume.
      if (!firstFailure || settled.result.status === 'CONFLICT') firstFailure = settled.result
      progress.push(progressOf(volume, null, 'conflict'))
      continue
    }
    if (settled.kind === 'pending') {
      progress.push(progressOf(volume, settled.restore, 'pending'))
      continue
    }
    ready.push({ volume, restore: settled.restore })
    progress.push(progressOf(volume, settled.restore, 'ready'))
  }
  if (firstFailure) return firstFailure

  // No apply operation exists until every volume passed the target probe.
  if (ready.length !== volumes.length)
    return {
      status: 'PENDING',
      output: {
        ...baseOutput,
        waiting: 'target-volume-probe',
        volumes: progress,
      },
    }

  // Database uniqueness allows one destructive apply per container. Apply the
  // staged volumes one at a time and resume the next one on a later drive.
  for (const entry of ready) {
    if (entry.restore.status === 'DONE') continue
    const applied = await applyRestore(deps, evidence, entry.volume, context, entry.restore)
    if (applied.kind === 'result') return applied.result
    const current = progress.find((item) => item.volumeId === entry.volume.volumeId)!
    current.restoreId = applied.restore.restoreId
    current.status = applied.restore.status
    current.stageId = applied.restore.stageId
    current.probe = 'ready'
    await recordMoveEvidence(deps.pool, migration, entry.volume, 'ready', applied.restore, {
      evidence: 'staged-and-validated',
      phase: applied.restore.status === 'DONE' ? 'apply' : 'prepare',
      restoreId: applied.restore.restoreId,
      ...(applied.restore.stageId === null ? {} : { stageId: applied.restore.stageId }),
    })
    entry.restore = applied.restore
    if (applied.kind === 'pending')
      return {
        status: 'PENDING',
        output: {
          ...baseOutput,
          waiting: 'target-volume-apply',
          volumes: progress,
        },
      }
  }

  const incomplete = ready.filter((entry) => entry.restore.status !== 'DONE')
  if (incomplete.length > 0)
    return {
      status: 'PENDING',
      output: {
        ...baseOutput,
        waiting: 'target-volume-apply',
        volumes: progress,
      },
    }

  const restoredBytes = ready.reduce((sum, entry) => sum + (entry.restore.bytes ?? 0), 0)
  return {
    status: 'DONE',
    output: {
      ...baseOutput,
      volumes: ready.map((entry) => ({
        volumeId: entry.volume.volumeId,
        volumeName: entry.volume.volumeName,
        backupId: entry.volume.backupId,
        restoreId: entry.restore.restoreId,
        stageId: entry.restore.stageId,
        status: entry.restore.status,
        bytes: entry.restore.bytes,
        fileCount: entry.restore.fileCount,
        preRestoreVolume: entry.restore.preRestoreVolume,
        targetProbe: 'ready',
      })),
      restoredBytes,
    },
  }
}

/** Real executor for the `moving-data` saga state. */
export function createContainerMigrationDataMoveExecutors(
  deps: ContainerMigrationDataMoveExecutorDeps
): Pick<ContainerMigrationStepExecutors, 'moving-data'> {
  return {
    'moving-data': (context) => executeMoveData(deps, context),
  }
}

/** Exported for the schema/test checks that assert the deterministic shapes. */
export const MIGRATION_RESTORE_ID_SHAPE = VOLUME_RESTORE_ID_SHAPE
