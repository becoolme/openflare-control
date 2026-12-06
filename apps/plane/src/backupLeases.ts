import type { Pool, PoolClient } from 'pg'
import { enqueueNotification } from './notifications/outbox.js'

/**
 * Backup job leases (B5). A claimed backup is owned by exactly one runner
 * for as long as its lease lasts. A heartbeat-capable runner claims with a
 * short lease and extends it while pg_dump/uploads run; a pre-heartbeat
 * runner gets a long compatibility lease so a slow but healthy legacy
 * runner is never failed mid-dump. When the lease lapses the job is FAILED
 * with a reason — never silently left `running`, which would also block
 * every later enqueue with OF_BACKUP_BUSY.
 *
 * Fencing needs no lease token: job ids are never requeued (a failed job
 * stays failed and the next backup is a new row), so the existing
 * `status='running'` predicate on complete/heartbeat already rejects a
 * late report from a runner whose job was reaped.
 */
export const BACKUP_HEARTBEAT_LEASE_MS = 5 * 60_000
export const BACKUP_LEGACY_LEASE_MS = 6 * 60 * 60_000
/** A pending job no runner claims within this window is failed. */
export const BACKUP_PENDING_TIMEOUT_MS = 24 * 60 * 60_000

export const BACKUP_LEASE_EXPIRED_ERROR =
  'backup runner stopped heartbeating (runner crashed or restarted mid-job); lease expired'
export const BACKUP_UNCLAIMED_ERROR =
  'no backup runner claimed this job before it timed out (is the backup-runner deployed and running?)'

export interface BackupExpiryResult {
  failedJobIds: string[]
}

/**
 * Fail running jobs whose lease lapsed and pending jobs nobody claimed.
 * Rows from before the lease columns existed fall back to
 * `started_at + legacy lease`. Idempotent and safe to run concurrently:
 * each row flips at most once because the update re-checks its status.
 */
export async function expireStaleBackupJobs(db: Pool | PoolClient): Promise<BackupExpiryResult> {
  const res = await db.query(
    `update plane_backup_jobs set status='failed', finished_at=now(),
       error = case when status='running' then $1 else $2 end
      where (status='running'
             and coalesce(lease_expires_at, started_at + make_interval(secs => $3::double precision / 1000)) <= now())
         or (status='pending'
             and requested_at + make_interval(secs => $4::double precision / 1000) <= now())
      returning id, error`,
    [
      BACKUP_LEASE_EXPIRED_ERROR,
      BACKUP_UNCLAIMED_ERROR,
      BACKUP_LEGACY_LEASE_MS,
      BACKUP_PENDING_TIMEOUT_MS,
    ]
  )
  const failed = res.rows as { id: unknown; error: unknown }[]
  // A reaped job is a failed backup like any other: tell backup.failed
  // subscribers. Same dedupe key as the runner-reported failure, so a job
  // is announced once whichever path fails it.
  for (const row of failed) {
    const jobId = String(row.id)
    const error = String(row.error ?? '')
    await enqueueNotification(
      db,
      {
        type: 'backup.failed',
        teamId: null,
        title: `Backup ${jobId} failed`,
        summary: error,
        data: { jobId, outcome: 'expired', error },
        dedupeKey: `backup:${jobId}`,
      },
      { inTransaction: 'release' in db }
    )
  }
  return { failedJobIds: failed.map((r) => String(r.id)) }
}
