/**
 * Pre-deploy volume backups (issue #363).
 *
 * A volume policy may opt into "back up before deploy". The deploy request
 * then mints one pre-deploy backup per matching volume and waits for the
 * cell to finish it before the new deployment row is created. The wait is
 * bounded: a backup that never completes fails the deploy instead of
 * leaving an unexplained stall. The resulting backup ids are stored on the
 * deployment row so the deploy history shows why it waited.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { OfControlError } from 'openflare-control'
import { insertAuditEvent, type AuditActor } from './audit.js'
import { loadLiveVolume, mintVolumeBackup, type VolumeBackupDeps } from './volumeBackups.js'

export const DEFAULT_PRE_DEPLOY_BACKUP_TIMEOUT_MS = 15 * 60_000
const MIN_PRE_DEPLOY_BACKUP_TIMEOUT_MS = 1_000
const MAX_PRE_DEPLOY_BACKUP_TIMEOUT_MS = 60 * 60_000
const POLL_INTERVAL_MS = 1_000

export type BeforeDeployMode = 'always' | 'image-major'

export interface PreDeployBackupEntry {
  backupId: string
  volumeId: string
  status: string
  bytes: number | null
  sha256: string | null
}

export interface PreDeployBackupResult {
  mode: BeforeDeployMode
  backups: PreDeployBackupEntry[]
  durationMs: number
}

const TERMINAL = new Set(['DONE', 'FAILED', 'EXPIRED'])

/**
 * The numeric major version of an image tag, or null when the tag does not
 * start with a number (`latest`, a digest-only reference, a commit sha).
 * Examples: `postgres:16-alpine` → `16`, `nginx:1.27` → `1`,
 * `registry:5000/app:v2` → `2`.
 */
export function imageMajor(image: string | null | undefined): string | null {
  if (!image) return null
  const withoutDigest = image.split('@')[0] ?? ''
  const last = withoutDigest.slice(withoutDigest.lastIndexOf('/') + 1)
  const colon = last.indexOf(':')
  if (colon < 0) return null
  const tag = last.slice(colon + 1)
  const match = /^v?(\d+)(?:[._+-].*)?$/.exec(tag)
  return match?.[1] ?? null
}

/** Whether a policy's image-major condition selects this deploy. */
export function preDeployModeMatches(
  mode: BeforeDeployMode,
  currentImage: string | null | undefined,
  nextImage: string | null | undefined
): boolean {
  if (mode === 'always') return true
  const before = imageMajor(currentImage)
  const after = imageMajor(nextImage)
  // An unparseable tag cannot prove a major change, so the safe default is
  // not to take an extra backup (the operator selected the narrower rule).
  return before !== null && after !== null && before !== after
}

/** Effective timeout, clamped so a typo cannot make a deploy wait forever. */
export function preDeployBackupTimeoutMs(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_PRE_DEPLOY_BACKUP_TIMEOUT_MS
  return Math.min(
    MAX_PRE_DEPLOY_BACKUP_TIMEOUT_MS,
    Math.max(MIN_PRE_DEPLOY_BACKUP_TIMEOUT_MS, Math.floor(value!))
  )
}

interface PolicyVolumeRow {
  volume_id: string
  before_deploy_mode: string
  stop_container: boolean
  destination_id: string | null
}

export interface VolumeBackupWaitResult {
  rowsById: Map<string, Record<string, unknown>>
  pending: string[]
}

/**
 * Poll until every backup id is terminal or the timeout expires. Shared by
 * the pre-deploy gate and host-change backups so both obey the same bounded
 * wait and terminal set. Returns the rows seen and the ids still pending; the
 * caller decides which error code and message the timeout should carry.
 */
export async function waitForVolumeBackupRows(
  pool: { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }> },
  ids: string[],
  timeoutMs: number
): Promise<VolumeBackupWaitResult> {
  const deadline = Date.now() + timeoutMs
  let rowsById = new Map<string, Record<string, unknown>>()
  for (;;) {
    const { rows: statuses } = await pool.query(
      `select id, volume_id, kind, status, bytes, sha256, object_key, error,
              protected, protected_by
         from plane_volume_backups where id = any($1::text[])`,
      [ids]
    )
    rowsById = new Map((statuses as Record<string, unknown>[]).map((row) => [String(row.id), row]))
    const pending = ids.filter((id) => {
      const row = rowsById.get(id)
      return !row || !TERMINAL.has(String(row.status))
    })
    if (pending.length === 0) return { rowsById, pending }
    if (Date.now() >= deadline) return { rowsById, pending }
    await sleep(Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())))
  }
}

/**
 * Mint and wait for the pre-deploy backups a container deploy needs.
 * Returns null when no volume policy applies (so the deployment row keeps
 * its empty default); throws when a matching backup cannot be taken or does
 * not finish before the timeout.
 */
export async function takePreDeployBackups(options: {
  deps: VolumeBackupDeps
  containerId: string
  teamId: string
  currentImage: string | null | undefined
  nextImage: string | null | undefined
  timeoutMs?: number
  actor: AuditActor
  log?: (message: string) => void
}): Promise<PreDeployBackupResult | null> {
  const { deps, containerId, teamId } = options
  const log = options.log ?? ((message: string) => console.warn(message))
  const { rows } = await deps.pool.query<PolicyVolumeRow>(
    `select v.volume_id, p.before_deploy_mode, p.stop_container, p.destination_id
       from plane_container_volumes v
       join plane_volume_backup_policies p on p.volume_id=v.volume_id
      where v.container_id=$1 and v.deleted_at is null and v.purged_at is null
        and p.before_deploy
      order by v.volume_id`,
    [containerId]
  )
  const selected = rows.filter((row) => {
    const mode: BeforeDeployMode =
      row.before_deploy_mode === 'image-major' ? 'image-major' : 'always'
    return preDeployModeMatches(mode, options.currentImage, options.nextImage)
  })
  if (selected.length === 0) return null

  const started = Date.now()
  const created: Array<{ volumeId: string; backupId: string }> = []
  for (const policy of selected) {
    const volume = await loadLiveVolume(deps.pool, policy.volume_id)
    if (!volume) continue
    try {
      const backup = await mintVolumeBackup(deps, volume, {
        kind: 'pre-deploy',
        stopContainer: policy.stop_container,
        destinationId: policy.destination_id ? String(policy.destination_id) : null,
      })
      created.push({ volumeId: policy.volume_id, backupId: String(backup.id) })
      await insertAuditEvent(deps.pool, {
        actorKind: options.actor.kind,
        actorId: options.actor.id,
        teamId,
        action: 'backup.volume.pre_deploy',
        resourceKind: 'volume',
        resourceId: policy.volume_id,
        details: { backupId: backup.id, containerId, opId: backup.op_id },
      })
    } catch (error) {
      if (error instanceof OfControlError) {
        throw new OfControlError(
          409,
          `Pre-deploy backup of ${policy.volume_id} was refused: ${error.message}`,
          'OF_PRE_DEPLOY_BACKUP_REFUSED'
        )
      }
      throw error
    }
  }
  if (created.length === 0) return null

  const ids = created.map((entry) => entry.backupId)
  const timeout = preDeployBackupTimeoutMs(options.timeoutMs)
  const { rowsById, pending } = await waitForVolumeBackupRows(deps.pool, ids, timeout)
  if (pending.length > 0) {
    log(`[openflare-plane] pre-deploy backup timed out after ${timeout}ms: ${pending.join(', ')}`)
    throw new OfControlError(
      504,
      `Pre-deploy backup did not finish within ${Math.round(timeout / 1000)}s; the deploy was not started`,
      'OF_PRE_DEPLOY_BACKUP_TIMEOUT'
    )
  }

  const backups: PreDeployBackupEntry[] = created.map(({ volumeId, backupId }) => {
    const row = rowsById.get(backupId)!
    return {
      backupId,
      volumeId,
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
      `Pre-deploy backup failed for ${detail}; the deploy was not started`,
      'OF_PRE_DEPLOY_BACKUP_FAILED'
    )
  }
  return {
    mode: selected[0]?.before_deploy_mode === 'image-major' ? 'image-major' : 'always',
    backups,
    durationMs: Date.now() - started,
  }
}
