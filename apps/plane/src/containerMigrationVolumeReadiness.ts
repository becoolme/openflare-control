/**
 * Volume readiness gate for cross-cell container migration.
 *
 * A migration with volumes stops the source writer and takes the final backup
 * before the target restore runs. Everything that backup needs must therefore
 * be proved *before* the source is stopped — at migration creation and again
 * at the start of quiescing — so a missing capability, backup destination or
 * encryption configuration refuses the plan while the source keeps serving
 * instead of being discovered at `moving-data` with the source already down.
 *
 * The gate is skipped entirely when the frozen spec has no volumes: those
 * migrations never archive or restore anything.
 */
import type { Pool } from 'pg'
import type { OfCellCapabilities } from 'openflare-control'
import type { SecretsCipher } from './secretsCipher.js'
import {
  resolveTargetDestination,
  VOLUME_BACKUP_CAPABILITY,
  VOLUME_BACKUP_STOPPED_CAPABILITY,
} from './volumeBackups.js'
import { AGE_RECIPIENT_SHAPE, VOLUME_RESTORE_CAPABILITY } from './volumeRestores.js'

export interface MigrationVolumeReadinessVolume {
  /** Live volume row identity; null when the frozen volume has none. */
  volumeId: string | null
  volumeName: string
}

export interface MigrationVolumeReadinessInput {
  pool: Pool
  secrets: SecretsCipher
  volumes: readonly MigrationVolumeReadinessVolume[]
  sourceCapabilities: OfCellCapabilities | null
  targetCapabilities: OfCellCapabilities | null
  /** age X25519 recipients every final backup is sealed to. */
  backupAgeRecipients?: readonly string[]
  /** age recipient the target cell opens the final backup with; defaults to
   * the first backup recipient, mirroring the data-move executor. */
  restoreRecipientPublicKey?: string
}

export type MigrationVolumeReadinessRefusal =
  | { ok: false; reason: 'volume-missing'; volumeName: string }
  | { ok: false; reason: 'source-stopped-volume-archive-unsupported' }
  | { ok: false; reason: 'source-volume-backup-unsupported' }
  | { ok: false; reason: 'target-volume-restore-unsupported' }
  | {
      ok: false
      reason: 'backup-encryption-unsupported'
      detail:
        | 'missing-recipients'
        | 'invalid-recipient'
        | 'missing-restore-recipient'
        | 'invalid-restore-recipient'
    }
  | { ok: false; reason: 'backup-destination-unsupported'; volumeId: string; volumeName: string }

export type MigrationVolumeReadinessResult = { ok: true } | MigrationVolumeReadinessRefusal

async function volumePolicyDestinationId(pool: Pool, volumeId: string): Promise<string | null> {
  const { rows } = await pool.query(
    'select destination_id from plane_volume_backup_policies where volume_id=$1',
    [volumeId]
  )
  const row = rows[0] as { destination_id?: unknown } | undefined
  return row?.destination_id == null ? null : String(row.destination_id)
}

/**
 * Prove, for a migration whose frozen spec carries volumes, that the final
 * backup can be taken from the stopped source and restored on the target:
 * both cells report the capabilities the archive/restore executors need, the
 * volume archives are sealed to a configured age recipient the target can
 * open, and every volume resolves to an enabled backup destination (the same
 * resolution the backup mint uses).
 */
export async function checkMigrationVolumeReadiness(
  input: MigrationVolumeReadinessInput
): Promise<MigrationVolumeReadinessResult> {
  if (input.volumes.length === 0) return { ok: true }

  for (const volume of input.volumes) {
    if (!volume.volumeId)
      return { ok: false, reason: 'volume-missing', volumeName: volume.volumeName }
  }
  if (input.sourceCapabilities?.[VOLUME_BACKUP_STOPPED_CAPABILITY] !== true)
    return { ok: false, reason: 'source-stopped-volume-archive-unsupported' }
  if (input.sourceCapabilities?.[VOLUME_BACKUP_CAPABILITY] !== true)
    return { ok: false, reason: 'source-volume-backup-unsupported' }
  if (input.targetCapabilities?.[VOLUME_RESTORE_CAPABILITY] !== true)
    return { ok: false, reason: 'target-volume-restore-unsupported' }

  const recipients = input.backupAgeRecipients ?? []
  if (recipients.length === 0)
    return { ok: false, reason: 'backup-encryption-unsupported', detail: 'missing-recipients' }
  if (recipients.some((recipient) => !AGE_RECIPIENT_SHAPE.test(recipient)))
    return { ok: false, reason: 'backup-encryption-unsupported', detail: 'invalid-recipient' }
  const restoreRecipient = input.restoreRecipientPublicKey ?? recipients[0]
  if (!restoreRecipient)
    return {
      ok: false,
      reason: 'backup-encryption-unsupported',
      detail: 'missing-restore-recipient',
    }
  if (!AGE_RECIPIENT_SHAPE.test(restoreRecipient))
    return {
      ok: false,
      reason: 'backup-encryption-unsupported',
      detail: 'invalid-restore-recipient',
    }

  for (const volume of input.volumes) {
    const volumeId = volume.volumeId!
    let destination: Awaited<ReturnType<typeof resolveTargetDestination>>
    try {
      destination = await resolveTargetDestination(
        input.pool,
        input.secrets,
        await volumePolicyDestinationId(input.pool, volumeId)
      )
    } catch (error) {
      // A destination whose stored credentials are malformed sealed values
      // (`enc:v1:…` the cipher cannot open) can never serve the final backup;
      // refuse before the source stops. Anything else is an infrastructure
      // error and propagates so the caller retries instead of conflicting.
      if (!(error instanceof Error) || !error.message.startsWith('malformed enc:v1')) throw error
      return {
        ok: false,
        reason: 'backup-destination-unsupported',
        volumeId,
        volumeName: volume.volumeName,
      }
    }
    if (!destination)
      return {
        ok: false,
        reason: 'backup-destination-unsupported',
        volumeId,
        volumeName: volume.volumeName,
      }
  }
  return { ok: true }
}
