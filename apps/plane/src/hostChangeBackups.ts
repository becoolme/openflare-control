/**
 * Host-change volume backups (issue #552).
 *
 * Some installer changes recreate every standalone container on the cell:
 * the runtime, the single-owner runc switch, or the disk-quota enforcement
 * flag. Before that happens the installer asks the plane, through a local
 * one-shot CLI inside the plane container, to take one protected backup of
 * every live standalone volume. Protection keeps retention from pruning the
 * restore point; the audit log records the change summary and why it exists.
 *
 * The mint path and the bounded wait are deliberately shared with scheduled,
 * manual and pre-deploy backups. This file owns only the selection of every
 * live volume, the forced stop-at-rest default, protection, and the summary.
 */
import { OfControlError } from 'openflare-control'
import { insertAuditEvent } from './audit.js'
import {
  loadLiveVolume,
  mintVolumeBackup,
  setVolumeBackupProtected,
  type VolumeBackupDeps,
} from './volumeBackups.js'
import { preDeployBackupTimeoutMs, waitForVolumeBackupRows } from './preDeployBackups.js'

export const HOST_CHANGE_BACKUP_ACTOR = 'host-change-backup'
export const HOST_CHANGE_BACKUP_REASON = 'host-change'

export interface HostChangeBackupEntry {
  volumeId: string
  backupId: string
  status: string
  bytes: number | null
  sha256: string | null
}

export interface HostChangeBackupResult {
  reason: typeof HOST_CHANGE_BACKUP_REASON
  change: string
  mode: 'stop' | 'live'
  backups: HostChangeBackupEntry[]
  durationMs: number
}

/** Every live volume whose container is still live. A deleted or purged
 * volume is retention state, not an app that the runner will recreate. */
export async function listLiveStandaloneVolumes(
  db: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> },
  cellId?: string | null
): Promise<string[]> {
  const { rows } = await db.query(
    `select v.volume_id
       from plane_container_volumes v
       join plane_containers c on c.container_id=v.container_id and c.deleted_at is null
      where v.deleted_at is null and v.purged_at is null
        and ($1::text is null or v.cluster_id=$1)
      order by v.volume_id`,
    [cellId ?? null]
  )
  return (rows as Array<{ volume_id: string }>).map((row) => String(row.volume_id))
}

export interface TakeHostChangeBackupsOptions {
  deps: VolumeBackupDeps
  /** Operator-visible summary of the runner flag change. */
  change: string
  /** Back up at rest by default; `live` skips the extra stop. */
  stopContainer?: boolean
  cellId?: string | null
  timeoutMs?: number
  log?: (message: string) => void
}

/**
 * Mint one protected backup per live standalone volume and wait for all of
 * them. Throws before taking anything when encryption is unconfigured, and
 * throws after the attempt when the wait times out or any backup fails, so
 * the installer aborts the host change without writing `.env`.
 */
export async function takeHostChangeBackups(
  options: TakeHostChangeBackupsOptions
): Promise<HostChangeBackupResult> {
  const { deps, change } = options
  const log = options.log ?? ((message: string) => console.warn(message))
  const stopContainer = options.stopContainer ?? true
  const mode = stopContainer ? 'stop' : 'live'
  const recipients = deps.backupAgeRecipients ?? []
  if (recipients.length === 0) {
    throw new OfControlError(
      409,
      'Host-change backups need OPENFLARE_BACKUP_AGE_RECIPIENTS with at least one age1… recipient: volume data is never written unencrypted',
      'OF_HOST_CHANGE_BACKUP_NO_ENCRYPTION'
    )
  }

  const started = Date.now()
  const volumeIds = await listLiveStandaloneVolumes(deps.pool, options.cellId)
  const created: Array<{ volumeId: string; backupId: string; teamId: string }> = []
  for (const volumeId of volumeIds) {
    const volume = await loadLiveVolume(deps.pool, volumeId)
    if (!volume) continue
    let backup
    try {
      backup = await mintVolumeBackup(deps, volume, {
        kind: 'host-change',
        stopContainer,
      })
    } catch (error) {
      if (error instanceof OfControlError) {
        throw new OfControlError(
          409,
          `Host-change backup of ${volumeId} was refused: ${error.message}`,
          'OF_HOST_CHANGE_BACKUP_REFUSED'
        )
      }
      throw error
    }
    created.push({ volumeId, backupId: String(backup.id), teamId: volume.team_id })
    await insertAuditEvent(deps.pool, {
      actorKind: 'system',
      actorId: HOST_CHANGE_BACKUP_ACTOR,
      teamId: volume.team_id,
      action: 'backup.volume.host_change',
      resourceKind: 'volume',
      resourceId: volume.volume_id,
      details: {
        reason: HOST_CHANGE_BACKUP_REASON,
        change,
        mode,
        backupId: backup.id,
        containerId: volume.container_id,
        opId: backup.op_id,
      },
    })
  }

  if (created.length === 0) {
    return {
      reason: HOST_CHANGE_BACKUP_REASON,
      change,
      mode,
      backups: [],
      durationMs: Date.now() - started,
    }
  }

  const ids = created.map((entry) => entry.backupId)
  const timeout = preDeployBackupTimeoutMs(options.timeoutMs)
  const { rowsById, pending } = await waitForVolumeBackupRows(deps.pool, ids, timeout)
  if (pending.length > 0) {
    log(`[openflare-plane] host-change backup timed out after ${timeout}ms: ${pending.join(', ')}`)
    throw new OfControlError(
      504,
      `Host-change backup did not finish within ${Math.round(timeout / 1000)}s; the host change was not applied (${pending.join(', ')})`,
      'OF_HOST_CHANGE_BACKUP_TIMEOUT'
    )
  }

  const backups: HostChangeBackupEntry[] = created.map(({ volumeId, backupId }) => {
    const row = rowsById.get(backupId)!
    return {
      volumeId,
      backupId,
      status: String(row.status),
      bytes: row.bytes == null ? null : Number(row.bytes),
      sha256: row.sha256 == null ? null : String(row.sha256),
    }
  })
  const failed = backups.filter((backup) => backup.status !== 'DONE')
  if (failed.length > 0) {
    const detail = failed
      .map((backup) => {
        const error = rowsById.get(backup.backupId)?.error
        const suffix = error ? ` — ${String(error)}` : ''
        return `${backup.volumeId} (${backup.backupId}: ${backup.status.toLowerCase()}${suffix})`
      })
      .join(', ')
    throw new OfControlError(
      409,
      `Host-change backup failed for ${detail}; the host change was not applied`,
      'OF_HOST_CHANGE_BACKUP_FAILED'
    )
  }

  const teamByVolume = new Map(created.map((entry) => [entry.volumeId, entry.teamId]))
  for (const backup of backups) {
    const teamId = teamByVolume.get(backup.volumeId) ?? ''
    const protectedRow = await setVolumeBackupProtected(deps, {
      backupId: backup.backupId,
      volumeId: backup.volumeId,
      teamId,
      protected: true,
      actor: `system:${HOST_CHANGE_BACKUP_ACTOR}`,
    })
    if (!protectedRow) {
      throw new OfControlError(
        409,
        `Host-change backup ${backup.backupId} disappeared before it could be protected; the host change was not applied`,
        'OF_HOST_CHANGE_BACKUP_CONFLICT'
      )
    }
    await insertAuditEvent(deps.pool, {
      actorKind: 'system',
      actorId: HOST_CHANGE_BACKUP_ACTOR,
      teamId,
      action: 'backup.volume.protect',
      resourceKind: 'volume_backup',
      resourceId: backup.backupId,
      details: {
        reason: HOST_CHANGE_BACKUP_REASON,
        change,
        volumeId: backup.volumeId,
        protected: true,
      },
    })
  }

  return {
    reason: HOST_CHANGE_BACKUP_REASON,
    change,
    mode,
    backups,
    durationMs: Date.now() - started,
  }
}
