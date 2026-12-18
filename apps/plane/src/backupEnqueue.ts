import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { OfControlError } from 'openflare-control'
import { expireStaleBackupJobs } from './backupLeases.js'

/** Partial unique index that admits at most one pending/running backup job. */
export const BACKUP_ONE_ACTIVE_INDEX = 'plane_backup_jobs_one_active'

/**
 * The insert that enqueues a backup is also the single-flight check.
 *
 * Backups are serialized infrastructure work. A `select ... where status in
 * ('pending','running')` followed by a separate insert cannot be atomic: two
 * concurrent requests both see an empty queue and both insert. The partial
 * unique index `plane_backup_jobs_one_active` closes that window, so the only
 * correct enqueue path is "reap dead jobs, then insert and let the index
 * arbitrate". Both triggers (operator `POST /api/v1/backups` and the runner's
 * `POST /api/internal/backup/jobs`) must use this helper instead of carrying
 * their own check-then-insert pair.
 */
export async function enqueueBackupJob(
  db: Pool,
  opts: { kind: string; busyMessage: string }
): Promise<{ id: string; kind: string; status: 'pending' }> {
  // A dead runner's job must not hold the serialization slot forever.
  await expireStaleBackupJobs(db)
  const id = randomBytes(13).toString('hex')
  try {
    await db.query('insert into plane_backup_jobs (id, kind, status) values ($1,$2,$3)', [
      id,
      opts.kind,
      'pending',
    ])
  } catch (error) {
    // Only the single-flight index means "busy". A primary-key collision on a
    // 26-hex-character random id is a real error, not a serialization signal.
    const violation = error as { code?: unknown; constraint?: unknown }
    if (violation?.code === '23505' && violation.constraint === BACKUP_ONE_ACTIVE_INDEX) {
      throw new OfControlError(409, opts.busyMessage, 'OF_BACKUP_BUSY')
    }
    throw error
  }
  return { id, kind: opts.kind, status: 'pending' }
}
