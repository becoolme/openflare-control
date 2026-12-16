import type { Pool, PoolClient } from 'pg'
import { enqueueNotification } from './notifications/outbox.js'

/**
 * Backup job leases (B5). A claimed backup is owned by exactly one runner
 * for as long as its lease lasts. A heartbeat-capable runner claims with a
 * short lease and extends it while pg_dump/uploads run; a pre-heartbeat
 * runner gets a long compatibility lease so a slow but healthy legacy
 * runner is never failed mid-dump.
 *
 * Lease expiry reconciles instead of failing terminally on first expiry
 * (issue #1773, mirroring expireImageBuildLeasesWithClient):
 *
 *  - A claim response lost at the instant the row flips to `running` leaves
 *    a healthy job no runner is executing; a first expiry requeues it so
 *    the next claim poll can pick it up, bounded by BACKUP_MAX_ATTEMPTS.
 *    Only an expiry with the attempt budget exhausted fails the job.
 *  - A runner partitioned from the plane for longer than the lease keeps
 *    working by design (heartbeat network failures are log-only) and may
 *    finish and upload offsite while the plane has already requeued or
 *    reaped the row. The completion route accepts such a done report inside
 *    BACKUP_LATE_COMPLETE_GRACE_MS and records it flagged `late`, so the
 *    copies exist both on disk and in history instead of as unrestorable
 *    orphans. Fencing stays status-based — there is no per-claim token —
 *    because exactly one backup runner executes at a time (single-flight
 *    claim plus the one-active index), and the late window additionally
 *    requires the row to sit in the reaped/requeued state that only lease
 *    expiry produces, with no artifact recorded yet.
 */
export const BACKUP_HEARTBEAT_LEASE_MS = 5 * 60_000
export const BACKUP_LEGACY_LEASE_MS = 6 * 60 * 60_000
/** A pending job no runner claims within this window is failed. */
export const BACKUP_PENDING_TIMEOUT_MS = 24 * 60 * 60_000
/**
 * Total claims a backup job may make across lease expiries. The first
 * expiry requeues; the expiry of the last attempt fails terminally.
 */
export const BACKUP_MAX_ATTEMPTS = 2
/**
 * How long after a lease-expiry reap/requeue a done report is still
 * recorded (flagged late) instead of fenced out. Matches the pending
 * timeout: an accepted late artifact ages out alongside every other
 * restore point.
 */
export const BACKUP_LATE_COMPLETE_GRACE_MS = 24 * 60 * 60_000

export const BACKUP_LEASE_EXPIRED_ERROR =
  'backup runner stopped heartbeating (runner crashed or restarted mid-job); lease expired'
export const BACKUP_UNCLAIMED_ERROR =
  'no backup runner claimed this job before it timed out (is the backup-runner deployed and running?)'

export interface BackupExpiryResult {
  failedJobIds: string[]
  requeuedJobIds: string[]
}

/**
 * Requeue running jobs whose lease lapsed while attempts remain, fail
 * running jobs whose attempt budget is exhausted, and fail pending jobs
 * nobody claimed (or re-claimed after a requeue) within the pending
 * window. Rows from before the lease columns existed fall back to
 * `started_at + legacy lease`. Idempotent and safe to run concurrently:
 * each row flips at most once per state because every update re-checks
 * its status (and, for requeue, its attempt budget).
 *
 * The fail pass runs before the requeue pass so a just-requeued row can
 * never be failed by the pending-timeout clause of the same sweep; its
 * pending window restarts at `requeued_at`.
 */
export async function expireStaleBackupJobs(db: Pool | PoolClient): Promise<BackupExpiryResult> {
  const failedRes = await db.query(
    `update plane_backup_jobs set status='failed', finished_at=now(),
       error = case when status='running' then $1 else $2 end
      where (status='running'
             and coalesce(lease_expires_at, started_at + make_interval(secs => $3::double precision / 1000)) <= now()
             and attempt_count >= $5)
         or (status='pending'
             and coalesce(requeued_at, requested_at) + make_interval(secs => $4::double precision / 1000) <= now())
      returning id, error`,
    [
      BACKUP_LEASE_EXPIRED_ERROR,
      BACKUP_UNCLAIMED_ERROR,
      BACKUP_LEGACY_LEASE_MS,
      BACKUP_PENDING_TIMEOUT_MS,
      BACKUP_MAX_ATTEMPTS,
    ]
  )
  const failed = failedRes.rows as { id: unknown; error: unknown }[]
  // A reaped job is a failed backup like any other: tell backup.failed
  // subscribers. Same dedupe key as the runner-reported failure, so a job
  // is announced once whichever path fails it. A requeue announces
  // nothing — the job is still owed a backup, and only its terminal
  // failure (or failed uploads) is news.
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

  const requeuedRes = await db.query(
    `update plane_backup_jobs set status='pending', started_at=null, heartbeat_at=null,
        finished_at=null, error=null, requeued_at=now()
      where status='running'
        and coalesce(lease_expires_at, started_at + make_interval(secs => $1::double precision / 1000)) <= now()
        and attempt_count < $2
      returning id`,
    [BACKUP_LEGACY_LEASE_MS, BACKUP_MAX_ATTEMPTS]
  )
  const requeuedJobIds = (requeuedRes.rows as { id: unknown }[]).map((r) => String(r.id))

  return { failedJobIds: failed.map((r) => String(r.id)), requeuedJobIds }
}
