import type { Hono } from 'hono'
import { secretContexts } from '../secretContexts.js'
import type { Pool } from 'pg'
import { z } from 'zod'
import { createHash, timingSafeEqual } from 'node:crypto'
import { OfControlError } from 'openflare-control'
import {
  BACKUP_HEARTBEAT_LEASE_MS,
  BACKUP_LATE_COMPLETE_GRACE_MS,
  BACKUP_LEASE_EXPIRED_ERROR,
  BACKUP_LEGACY_LEASE_MS,
  expireStaleBackupJobs,
} from '../backupLeases.js'
import { enqueueBackupJob } from '../backupEnqueue.js'
import { mapBackupSettings } from '../admin/volumeBackups.js'
import { enqueueNotification } from '../notifications/outbox.js'
import type { SecretsCipher } from '../secretsCipher.js'
import { MAX_BODY, readJson } from '../requestJson.js'

export interface BackupRouteDeps {
  pool: Pool
  backupToken?: string
  secrets: SecretsCipher
  // Adjacent runner credentials, when configured, so registration can refuse
  // a collapsed scope even when composition bypassed the startup validation.
  gitRunnerToken?: string
  buildRunnerToken?: string
}

const backupJobCreateSchema = z
  .object({ kind: z.enum(['manual', 'scheduled', 'pre-upgrade']).optional() })
  .strict()
const backupArtifactFile = z.string().regex(/^openflare-backup-[0-9A-Za-z.-]+\.tar\.gz(?:\.age)?$/)
const backupUploadReport = z
  .object({
    destinationId: z.string().min(1).max(40),
    name: z.string().min(1).max(80),
    status: z.enum(['done', 'failed']),
    key: z.string().max(500).optional(),
    // The endpoint/bucket/region this copy was actually written to, as the
    // runner used them. Retention compares them with the destination's
    // current target so a re-pointed destination cannot silently redirect
    // deletion of older copies.
    endpoint: z.string().min(1).max(300).optional(),
    bucket: z.string().min(1).max(120).optional(),
    region: z.string().min(1).max(60).optional(),
    error: z.string().max(1000).optional(),
    // Reports accepted after the lease lapsed are stored with late=true by
    // the plane; accept (and overwrite) the flag if a runner sends it.
    late: z.boolean().optional(),
  })
  .strict()
// Older runners only identify a job. They can settle the first claim, but
// have no way to prove ownership once the same job has been reclaimed.
const backupAttempt = z.number().int().positive().max(2147483647).default(1)
const backupHeartbeatSchema = z.object({ attemptCount: backupAttempt }).strict()
const backupJobCompleteSchema = z
  .object({
    attemptCount: backupAttempt,
    outcome: z.enum(['done', 'failed']),
    artifact: z
      .object({ file: backupArtifactFile, bytes: z.number().int().min(1), sha256: z.string() })
      .strict()
      .optional(),
    error: z.string().max(4000).optional(),
    // Per-destination offsite copy results. The artifact itself decides
    // done/failed; uploads are best-effort copies honestly reported per
    // destination so one flaky target neither blocks nor hides the others.
    uploads: z.array(backupUploadReport).max(50).optional(),
  })
  .strict()

const backupJobClaimSchema = z
  .object({
    // B5: a runner that heartbeats asks for the short lease; a legacy runner
    // (empty body) keeps the long compatibility lease.
    heartbeat: z.boolean().optional(),
  })
  .strict()

const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*(?:@[^\s/?#@]*)*@/gi

/** Mask URL userinfo and every exact occurrence of the given secrets. */
function scrubBackupError(text: string, secrets: readonly string[]): string {
  let out = text.replace(URL_USERINFO, '$1***@')
  // Longest first, so a secret containing another one is masked whole.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) out = out.split(secret).join('***')
  }
  return out
}

export function registerInternalBackupRoutes(app: Hono, deps: BackupRouteDeps): void {
  // A backup bearer equal to either runner token collapses the scoped queues:
  // the runner host (executing untrusted tenant builds) would inherit plaintext
  // offsite-destination credentials and full-plane backup artifacts. Startup
  // validation is the primary control; assert again at composition because
  // nothing else stops a miswired assembly.
  if (deps.backupToken) {
    if (deps.backupToken === deps.gitRunnerToken) {
      throw new Error('PLANE_BACKUP_TOKEN must be distinct from PLANE_GIT_RUNNER_TOKEN')
    }
    if (deps.backupToken === deps.buildRunnerToken) {
      throw new Error('PLANE_BACKUP_TOKEN must be distinct from PLANE_BUILD_RUNNER_TOKEN')
    }
  }
  // Backup-runner channel. One scoped bearer credential (shared-secret
  // provisioning like the git-runner token) because exactly one consumer
  // exists; the runner pulls work instead of the plane dialing out, same
  // as every other internal integration. Execution is serialized by
  // construction: claim takes the oldest pending row atomically and every
  // enqueue path refuses while any job is active.
  app.use('/api/internal/backup/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const header = c.req.header('authorization') ?? ''
    const got = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const expectedToken = deps.backupToken ?? ''
    const a = Buffer.from(createHash('sha256').update(got).digest('hex'))
    const b = Buffer.from(createHash('sha256').update(expectedToken).digest('hex'))
    if (got.length === 0 || expectedToken.length === 0 || !timingSafeEqual(a, b)) {
      throw new OfControlError(401, 'Invalid backup token', 'OF_BACKUP_UNAUTHORIZED')
    }
    await next()
  })

  app.post('/api/internal/backup/jobs', async (c) => {
    const body = backupJobCreateSchema.safeParse(await readJson(c, MAX_BODY).catch(() => ({})))
    if (!body.success) throw new OfControlError(400, 'Invalid backup job request')
    // The insert is the single-flight check: race with the operator surface is
    // decided by the one-active unique index, not by a separate read.
    const job = await enqueueBackupJob(deps.pool, {
      kind: body.data.kind ?? 'scheduled',
      busyMessage: 'A backup job is already active',
    })
    return c.json({ data: { id: job.id } }, 201)
  })

  app.post('/api/internal/backup/jobs/claim', async (c) => {
    // Single-statement atomic claim: the subselect locks one pending row
    // (skip locked so concurrent runners never block), the update flips it
    // to running in the same statement, with a runner lease (B5).
    const body = backupJobClaimSchema.safeParse(await readJson(c, MAX_BODY).catch(() => ({})))
    if (!body.success) throw new OfControlError(400, 'Invalid backup claim request')
    await expireStaleBackupJobs(deps.pool)
    const leaseMs = body.data.heartbeat ? BACKUP_HEARTBEAT_LEASE_MS : BACKUP_LEGACY_LEASE_MS
    const claimed = await deps.pool.query(
      `update plane_backup_jobs set status='running', started_at=now(), heartbeat_at=now(),
              requeued_at=null, attempt_count=attempt_count+1,
              lease_expires_at=now() + make_interval(secs => $1::double precision / 1000)
        where id = (
          select id from plane_backup_jobs where status='pending'
          order by requested_at limit 1 for update skip locked
        )
        returning id, kind, lease_expires_at, attempt_count`,
      [leaseMs]
    )
    const job = claimed.rows[0] as
      { id: string; kind: string; lease_expires_at: Date; attempt_count: number } | undefined
    return c.json({
      data: {
        job: job
          ? {
              id: job.id,
              kind: job.kind,
              leaseExpiresAt: new Date(job.lease_expires_at).toISOString(),
              heartbeatIntervalMs: Math.floor(BACKUP_HEARTBEAT_LEASE_MS / 5),
              attemptCount: Number(job.attempt_count),
            }
          : null,
      },
    })
  })

  // B5: extend the lease of a running job. 404 once the job is no longer
  // running (reaped after a missed lease, or already completed) — the runner
  // treats that as "this job is no longer yours".
  app.post('/api/internal/backup/jobs/:id/heartbeat', async (c) => {
    const body = backupHeartbeatSchema.safeParse(
      c.req.raw.body === null ? {} : await readJson(c, MAX_BODY)
    )
    if (!body.success) throw new OfControlError(400, 'Invalid backup heartbeat')
    const beat = await deps.pool.query(
      `update plane_backup_jobs set heartbeat_at=now(),
              lease_expires_at=now() + make_interval(secs => $2::double precision / 1000)
        where id=$1 and status='running' and attempt_count=$3 and lease_expires_at > now()
        returning lease_expires_at`,
      [c.req.param('id'), BACKUP_HEARTBEAT_LEASE_MS, body.data.attemptCount]
    )
    const row = beat.rows[0] as { lease_expires_at: Date } | undefined
    if (!row) {
      await expireStaleBackupJobs(deps.pool)
      throw new OfControlError(
        404,
        'Backup job not found or not running',
        'OF_BACKUP_JOB_NOT_RUNNING'
      )
    }
    return c.json({ data: { leaseExpiresAt: new Date(row.lease_expires_at).toISOString() } })
  })

  // Operator-set schedule/retention. The plane value is authoritative; a
  // null field means "use the runner's env default", so an untouched
  // install keeps its env-configured behaviour.
  app.get('/api/internal/backup/settings', async (c) => {
    const { rows: found } = await deps.pool.query('select * from plane_backup_settings where id=1')
    const { updatedAt: _updatedAt, ...settings } = mapBackupSettings(found[0])
    return c.json({ data: { settings } })
  })

  // The runner pulls its upload targets fresh at execution time — that is
  // what makes destination changes dynamic: no runner restart, no env vars,
  // and a destination deleted mid-flight simply stops receiving new copies.
  // Plaintext secrets are deliberate here: this channel is the same trust
  // domain as database access itself, and the scoped backup token already
  // reads the entire control plane over pg_dump.
  app.get('/api/internal/backup/destinations', async (c) => {
    const list = await deps.pool.query(
      'select * from plane_backup_destinations where enabled = true order by created_at asc limit 50'
    )
    return c.json({
      data: {
        destinations: list.rows.map((r) => ({
          id: r.id,
          name: r.name,
          type: r.type,
          endpoint: r.endpoint,
          bucket: r.bucket,
          accessKey: r.access_key,
          secretKey: deps.secrets.decrypt(
            String(r.secret_key),
            secretContexts.backupDestinationSecretKey(String(r.id))
          ),
          region: r.region,
          prefix: r.prefix,
        })),
      },
    })
  })

  app.post('/api/internal/backup/jobs/:id/complete', async (c) => {
    const parsed = backupJobCompleteSchema.safeParse(await readJson(c, MAX_BODY))
    if (!parsed.success) throw new OfControlError(400, 'Invalid backup completion report')
    const report = parsed.data
    if (report.outcome === 'done' && !report.artifact) {
      throw new OfControlError(400, 'A done report requires artifact metadata')
    }
    if (report.artifact && !/^[0-9a-f]{64}$/.test(report.artifact.sha256)) {
      throw new OfControlError(400, 'artifact sha256 must be 64 lowercase hex chars')
    }
    // Runner error text can quote a request URL or a credential back (an
    // undici URL error echoes userinfo verbatim). Backup history is an
    // operator read surface, so the destination keys never land in it.
    const keyRows = await deps.pool.query(
      'select id, access_key, secret_key from plane_backup_destinations'
    )
    const secrets = keyRows.rows.flatMap((r) => {
      const values = [String(r.access_key ?? '')]
      try {
        values.push(
          deps.secrets.decrypt(
            String(r.secret_key),
            secretContexts.backupDestinationSecretKey(String(r.id))
          )
        )
      } catch {
        // An undecryptable row cannot have reached the runner either.
      }
      return values
    })
    const scrub = (text: string) => scrubBackupError(text, secrets)
    // The plane attests `late`, never the runner: strip any runner-sent flag
    // here and set it below only on the late-accepted path.
    const uploads = (report.uploads ?? []).map((u) => {
      const copy = { ...u }
      delete copy.late
      return copy.error === undefined ? copy : { ...copy, error: scrub(copy.error) }
    })
    // Reap first: a report from a runner whose lease already lapsed must
    // reconcile against the requeued/reaped row, not a stale `running`.
    await expireStaleBackupJobs(deps.pool)
    const updated = await deps.pool.query(
      `update plane_backup_jobs set status=$2, finished_at=now(),
         artifact_file=$3, artifact_bytes=$4, artifact_sha256=$5, error=$6, uploads=$7
        where id=$1 and status='running' and attempt_count=$8`,
      [
        c.req.param('id'),
        report.outcome === 'done' ? 'done' : 'failed',
        report.artifact?.file ?? null,
        report.artifact?.bytes ?? null,
        report.artifact?.sha256 ?? null,
        report.error === undefined ? null : scrub(report.error),
        JSON.stringify(uploads),
        report.attemptCount,
      ]
    )
    // Late done-report (#1773): a runner partitioned from the plane longer
    // than its lease kept working (heartbeat network failures are log-only),
    // finished the artifact and uploaded every copy, and only then reached
    // a plane that had already requeued or reaped the row. Inside the grace
    // window, record that genuine artifact flagged late instead of fencing
    // it out and orphaning the copies. The window is fenced by the states
    // only lease expiry produces — requeued `pending`, or `failed` with the
    // lease-expired error and no artifact recorded — so a runner-reported
    // failure, a never-claimed job, or a re-claimed attempt in flight can
    // never be overwritten by a stale report. Only `done` qualifies: a late
    // failure report has nothing to reconcile and stays a 404.
    let late = false
    let recordedUploads = uploads
    if (
      (updated.rowCount ?? 0) === 0 &&
      report.outcome === 'done' &&
      report.artifact !== undefined
    ) {
      const lateUploads = uploads.map((u) => ({ ...u, late: true }))
      const lateUpdated = await deps.pool.query(
        `update plane_backup_jobs set status='done', finished_at=now(),
           artifact_file=$2, artifact_bytes=$3, artifact_sha256=$4, error=null,
           uploads=$5, late=true
          where id=$1 and attempt_count=$8 and artifact_file is null and (
            (status='failed' and error=$6
             and finished_at > now() - make_interval(secs => $7::double precision / 1000))
            or (status='pending' and requeued_at is not null
             and requeued_at > now() - make_interval(secs => $7::double precision / 1000))
          )`,
        [
          c.req.param('id'),
          report.artifact.file,
          report.artifact.bytes,
          report.artifact.sha256,
          JSON.stringify(lateUploads),
          BACKUP_LEASE_EXPIRED_ERROR,
          BACKUP_LATE_COMPLETE_GRACE_MS,
          report.attemptCount,
        ]
      )
      if ((lateUpdated.rowCount ?? 0) > 0) {
        late = true
        recordedUploads = lateUploads
      }
    }
    if ((updated.rowCount ?? 0) === 0 && !late) {
      throw new OfControlError(
        404,
        'Backup job not found or not running',
        'OF_BACKUP_JOB_NOT_RUNNING'
      )
    }
    const failedUploads = recordedUploads.filter((u) => u.error !== undefined)
    if (report.outcome !== 'done' || failedUploads.length > 0) {
      const jobId = c.req.param('id')
      const error = report.error === undefined ? null : scrub(report.error)
      await enqueueNotification(deps.pool, {
        type: 'backup.failed',
        teamId: null,
        title:
          report.outcome === 'done'
            ? `Backup ${jobId} completed ${late ? 'late ' : ''}but ${failedUploads.length} upload(s) failed`
            : `Backup ${jobId} failed`,
        summary:
          error ||
          failedUploads.map((u) => `${u.name}: ${u.error}`).join('; ') ||
          'The backup runner reported a failure without an error message.',
        data: {
          jobId,
          outcome: report.outcome,
          error,
          failedUploads: failedUploads.slice(0, 10),
          ...(late ? { late: true } : {}),
        },
        // Destination credentials are scrubbed again by the outbox redactor.
        secrets,
        // A late acceptance after a terminal reap also needs its own
        // announcement: the reap already spent the plain dedupe key.
        dedupeKey: late ? `backup:${jobId}:late` : `backup:${jobId}`,
      })
    }
    return c.json({ data: { completed: true, ...(late ? { late: true } : {}) } })
  })

  // Operator-deleted backups waiting for artifact propagation. The runner
  // consumes this feed on every sweep: unlink the artifact and its offsite
  // copies, then drop the row through the DELETE below. Each entry carries
  // the per-destination upload keys the job recorded, so the offsite delete
  // targets the objects actually uploaded (not what a destination's current
  // prefix would imply) while the row still exists to retry from. Bounded
  // like the history list — 200 rows is several sweeps' worth even at one
  // artifact per pass, and the feed is re-read every time.
  app.get('/api/internal/backup/jobs/deleted', async (c) => {
    const list = await deps.pool.query(
      `select id, artifact_file, uploads from plane_backup_jobs
        where status='deleted' and artifact_file is not null
        order by requested_at asc limit 200`
    )
    return c.json({
      data: {
        deleted: (list.rows as { id: string; artifact_file: string; uploads: unknown }[]).map(
          (row) => ({
            id: row.id,
            artifactFile: row.artifact_file,
            uploads: Array.isArray(row.uploads) ? row.uploads : [],
          })
        ),
      },
    })
  })

  // Retention needs the row's recorded upload keys BEFORE anything is
  // deleted locally or in the plane. The runner journals this response, so a
  // crash anywhere in the offsite/local/row delete sequence can be retried
  // without losing the authoritative object keys.
  app.get('/api/internal/backup/jobs/:id', async (c) => {
    const found = await deps.pool.query(
      'select id, artifact_file, uploads from plane_backup_jobs where id=$1',
      [c.req.param('id')]
    )
    const row = found.rows[0] as
      { id: string; artifact_file: string | null; uploads: unknown } | undefined
    if (!row) {
      throw new OfControlError(404, 'Backup job not found', 'OF_BACKUP_JOB_NOT_FOUND')
    }
    return c.json({
      data: {
        job: {
          id: row.id,
          artifactFile: row.artifact_file,
          uploads: Array.isArray(row.uploads) ? row.uploads : [],
        },
      },
    })
  })

  // Retention pruning: the runner unlinks artifact files itself (it owns
  // the directory write access) and drops the matching rows here — backup
  // history is exactly the extant restore-point set plus unpruned failures.
  // Rows in 'deleted' are the operator-tombstone half of the same flow.
  app.delete('/api/internal/backup/jobs/:id', async (c) => {
    // Return the recorded per-destination upload keys with the deletion:
    // retention must delete the objects the job actually uploaded, not the
    // keys the destination's current prefix would imply.
    const deleted = await deps.pool.query(
      "delete from plane_backup_jobs where id=$1 and status in ('done','failed','deleted') returning uploads",
      [c.req.param('id')]
    )
    const row = deleted.rows[0] as { uploads?: unknown } | undefined
    return c.json({
      data: {
        deleted: (deleted.rowCount ?? 0) > 0,
        uploads: Array.isArray(row?.uploads) ? row.uploads : [],
      },
    })
  })
}
