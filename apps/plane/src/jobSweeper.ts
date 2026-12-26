import type { Pool } from 'pg'
import { expireStaleBackupJobs, type BackupExpiryResult } from './backupLeases.js'
import { expireGitDeploymentLeases } from './gitDeployments.js'
import {
  cancelQueuedImageBuilds,
  expireImageBuildLeases,
  type ImageBuildMetricsSink,
} from './imageBuilds.js'
import { expireContainerExecs } from './containerExec.js'
import { sweepGitCommitStatusOutbox, type CommitStatusSweepResult } from './gitCommitStatuses.js'
import { sweepNotificationOutbox, type OutboxSweepResult } from './notifications/outbox.js'
import { runVolumeBackupTick, type VolumeBackupDeps } from './volumeBackups.js'
import { runWithJobContext } from './observability.js'
import { reconcileActiveWorkerMoves, type WorkerMoveReconcileReport } from './workerMoves.js'
import { reconcileActiveDoFailovers, type DoFailoverReconcileReport } from './doFailover.js'
import { reconcileActiveD1Takeovers, type D1TakeoverReconcileReport } from './d1Takeover.js'
import type { SnapshotSigningContext } from 'openflare-control'
import type { ComposeDeployRecoveryResult } from './admin/standaloneContainers.js'

/**
 * B5 job sweeper: every plane-tracked job reaches a visible terminal state
 * even when the actor that owns it (runner, cell) disappears and nothing
 * else ever touches the row again.
 *
 * Before this existed, lease expiry for git deployments ran only inside a
 * later claim/cancel/redeploy, backup jobs had no lease at all, and an
 * unacknowledged publication stayed PENDING forever. Notification deliveries
 * ride along: a `sending` row whose plane died mid-send is reclaimed, rows
 * past the 24h delivery deadline are failed and old terminal rows pruned,
 * even when the delivery loop itself is disabled. The sweeper runs once
 * immediately at plane startup (recovering jobs orphaned by a plane restart)
 * and then periodically. Every step is idempotent and fenced by row state,
 * so overlapping sweeps (several plane replicas, or a sweep racing a claim)
 * are harmless.
 */

export const PUBLICATION_EXPIRED_REASON =
  'cell did not acknowledge this revision before its signature expired (cell offline or unreachable); ' +
  'a newer revision carries the desired state once the cell reconnects'

export interface PublicationExpiryResult {
  expired: number
  superseded: number
}

/**
 * A publication is signed with an `expiresAt`; a cell refuses an expired
 * envelope, so a PENDING row past its expiry can never be applied as-is.
 * Resolve it visibly:
 *  - SUPERSEDED when the cell already acknowledged a newer revision (the
 *    cell only ever applies its latest desired state — this one was skipped,
 *    not lost);
 *  - EXPIRED with a reason otherwise (the cell never answered: offline).
 * A late genuine ack may still overwrite either (see recordPublicationAck).
 */
export async function expireUnacknowledgedPublications(
  pool: Pool
): Promise<PublicationExpiryResult> {
  const res = await pool.query(
    `update plane_publications p set
       ack_status = case when newer.revision is null then 'EXPIRED' else 'SUPERSEDED' end,
       ack_reason = case when newer.revision is null then $1
                    else 'superseded by revision ' || newer.revision || ', which the cell acknowledged' end
      from plane_publications stale
      left join lateral (
        select max(n.revision) as revision from plane_publications n
         where n.cell_id = stale.cell_id and n.revision > stale.revision
           and n.ack_status in ('APPLIED','REJECTED','PARTIAL')
      ) newer on true
     where p.id = stale.id
       and stale.ack_status = 'PENDING' and stale.expires_at <= now()
       and p.ack_status = 'PENDING'
     returning p.ack_status`,
    [PUBLICATION_EXPIRED_REASON]
  )
  let expired = 0
  let superseded = 0
  for (const row of res.rows as { ack_status: string }[]) {
    if (row.ack_status === 'EXPIRED') expired += 1
    else superseded += 1
  }
  return { expired, superseded }
}

export interface OpExpiryResult {
  cellOps: number
  d1Ops: number
}

/** Kinds whose expiry mirrors onto side tables in a dedicated path
 *  (container execs, volume backups/restores): those paths own the
 *  transition — including delivered ops — so the generic step skips them. */
const DEDICATED_OP_EXPIRY_KINDS = [
  'CONTAINER_EXEC',
  'CONTAINER_VOLUME_BACKUP',
  'CONTAINER_VOLUME_RESTORE',
]

/**
 * Expire PENDING cell/D1 ops that can never be acked: past `expires_at`
 * (the pulls filter them out) and never delivered (`delivered_at` null —
 * the cell was never offered them). Delivered ops keep the late-ack grace
 * path: their PENDING row still accepts an ack if the cell is merely slow.
 * The read path derives the same EXPIRED state (see opWireStatus) so the
 * transition is visible even between sweeps.
 */
/** Per-sweep cap per channel: a long offline backlog drains over successive
 *  sweeps instead of one unbounded update holding row locks. */
const OP_EXPIRY_BATCH = 1_000

export async function expireUndeliveredOps(pool: Pool): Promise<OpExpiryResult> {
  const cell = await pool.query(
    `update plane_cell_ops
        set status='EXPIRED', finished_at=clock_timestamp(),
            error=coalesce(error, 'operation expired before the cell received it (cell offline or unreachable)')
      where id in (
        select id from plane_cell_ops
         where status='PENDING' and expires_at is not null and expires_at <= now()
           and delivered_at is null and kind <> all($1::text[])
         order by expires_at limit $2
      )`,
    [DEDICATED_OP_EXPIRY_KINDS, OP_EXPIRY_BATCH]
  )
  const d1 = await pool.query(
    `update plane_d1_ops
        set status='EXPIRED', finished_at=clock_timestamp(),
            error=coalesce(error, 'operation expired before the cell received it (cell offline or unreachable)')
      where id in (
        select id from plane_d1_ops
         where status='PENDING' and expires_at is not null and expires_at <= now()
           and delivered_at is null
         order by expires_at limit $1
      )`,
    [OP_EXPIRY_BATCH]
  )
  // An op that expired before delivery never reaches the ack path that
  // normally collapses periodic R2 scan failures. Keep the same one-row
  // bound here so an offline cell cannot grow the ledger every interval.
  if ((cell.rowCount ?? 0) > 0) {
    await pool.query(
      `delete from plane_cell_ops o
       using (
         select id, row_number() over(partition by cell_id,resource_key order by seq desc) as rn
           from plane_cell_ops
          where kind='R2_STATS' and status in ('FAILED','EXPIRED')
       ) ranked
       where o.id=ranked.id and ranked.rn>1`
    )
  }
  // Active D1 takeovers follow their op: an EXPIRED/FAILED op (or one the
  // sweeper just expired above) fails the takeover and changes no database.
  await pool.query(
    `update plane_d1_takeovers t
        set state='FAILED',
            error_code=case
              when o.status='EXPIRED'
                or (o.status='PENDING' and o.delivered_at is null
                    and o.expires_at is not null and o.expires_at <= now())
                then 'D1_TAKEOVER_EXPIRED'
              when substring(btrim(coalesce(o.error, '')) from '^([A-Z][A-Z0-9_]{0,63}):') is not null
                then substring(btrim(coalesce(o.error, '')) from '^([A-Z][A-Z0-9_]{0,63}):')
              else 'D1_TAKEOVER_FAILED'
            end,
            error_message=coalesce(
              nullif(left(regexp_replace(btrim(coalesce(o.error, '')), '[[:cntrl:]]+', ' ', 'g'), 1024), ''),
              case when o.status='EXPIRED'
                     or (o.status='PENDING' and o.delivered_at is null
                         and o.expires_at is not null and o.expires_at <= now())
                   then 'takeover operation expired before the target cell acknowledged it'
                   else 'takeover operation failed' end
            ),
            updated_at=now()
       from plane_d1_ops o
      where o.id=t.op_id
        and t.state in ('PENDING','RUNNING')
        and (
          o.status in ('FAILED','EXPIRED')
          or (o.status='PENDING' and o.delivered_at is null
              and o.expires_at is not null and o.expires_at <= now())
        )`
  )
  return { cellOps: cell.rowCount ?? 0, d1Ops: d1.rowCount ?? 0 }
}

export interface SweepResult {
  git: Awaited<ReturnType<typeof expireGitDeploymentLeases>>
  imageBuilds: Awaited<ReturnType<typeof expireImageBuildLeases>>
  backups: BackupExpiryResult
  publications: PublicationExpiryResult
  notifications: OutboxSweepResult
  commitStatuses: CommitStatusSweepResult
  ops: OpExpiryResult
  d1Takeovers: D1TakeoverReconcileReport
  workerMoves: WorkerMoveReconcileReport
  doFailovers: DoFailoverReconcileReport
  composeDeploys?: ComposeDeployRecoveryResult
}

export async function sweepStuckJobs(
  pool: Pool,
  options: {
    metrics?: ImageBuildMetricsSink
    imageBuildsEnabled?: boolean
    composeDeployRecovery?: () => Promise<ComposeDeployRecoveryResult>
    /** When configured, active Worker moves are reconciled after publication
     * expiry so rejected/expired publications fail the move and APPLIED
     * target publications advance toward cutover. */
    workerMoveSigning?: SnapshotSigningContext | null
  } = {}
): Promise<SweepResult> {
  const git = await expireGitDeploymentLeases(pool)
  const disabledCancellation =
    options.imageBuildsEnabled === false
      ? await cancelQueuedImageBuilds(pool, { metrics: options.metrics })
      : { canceledBuildIds: [] }
  const leaseExpiry = await expireImageBuildLeases(pool, { metrics: options.metrics })
  const imageBuilds = {
    ...leaseExpiry,
    canceledBuildIds: [...disabledCancellation.canceledBuildIds, ...leaseExpiry.canceledBuildIds],
  }
  const backups = await expireStaleBackupJobs(pool)
  const publications = await expireUnacknowledgedPublications(pool)
  const notifications = await sweepNotificationOutbox(pool)
  const commitStatuses = await sweepGitCommitStatusOutbox(pool)
  // Container execs expire on cell polls and team reads; the sweep makes
  // the same transition happen even when neither occurs.
  await expireContainerExecs(pool)
  const ops = await expireUndeliveredOps(pool)
  const d1Takeovers = await reconcileActiveD1Takeovers(pool, options.workerMoveSigning)
  // Durable Object failovers first: a run whose fences all completed starts
  // its worker move here, which the move reconcile below then advances.
  const doFailovers = await reconcileActiveDoFailovers(pool, options.workerMoveSigning)
  const workerMoves = await reconcileActiveWorkerMoves(pool, options.workerMoveSigning)
  const composeDeploys = options.composeDeployRecovery
    ? await options.composeDeployRecovery()
    : undefined
  return {
    git,
    imageBuilds,
    backups,
    publications,
    notifications,
    commitStatuses,
    ops,
    d1Takeovers,
    workerMoves,
    doFailovers,
    composeDeploys,
  }
}

export const DEFAULT_JOB_SWEEP_MS = 60_000

export interface JobSweeper {
  /** Resolves after the startup sweep (errors are logged, never thrown). */
  readonly firstSweep: Promise<void>
  stop(): void
}

/**
 * Run one sweep now (startup recovery) and then every `intervalMs`
 * (0 = startup sweep only). Failures are logged and retried next tick.
 */
export function startJobSweeper(opts: {
  pool: Pool
  intervalMs: number
  metrics?: ImageBuildMetricsSink
  imageBuildsEnabled?: boolean
  /** Snapshot signing key for active Worker move publications. */
  workerMoveSigning?: SnapshotSigningContext | null
  /** Compose deploy crash recovery; supplied by main.ts because deleting a
   * partial stack needs signing and metrics beyond this module's plain pool. */
  composeDeployRecovery?: () => Promise<ComposeDeployRecoveryResult>
  /**
   * Optional single-flight/leadership wrapper (the plane job runner in
   * main.ts, issue #679). When supplied, each tick's work runs through it
   * under the `job-sweeper` name: an overlapping tick or a tick on a replica
   * that does not hold leadership is skipped instead of re-running every
   * fenced step. Without it the sweeper keeps only its own in-process guard.
   */
  runGuard?: <T>(
    jobName: string,
    work: () => Promise<T>,
    opts?: { intervalMs?: number }
  ) => Promise<T | undefined>
  log: (msg: string) => void
  /** Container volume backups: expiry, scheduling and retention ride the
   * same tick (independently guarded — a failure there never blocks the
   * job sweep). */
  volumeBackups?: VolumeBackupDeps
  reportError?: (error: unknown) => void
}): JobSweeper {
  let running = false
  let stopped = false
  const body = async (): Promise<void> => {
    try {
      const r = await sweepStuckJobs(opts.pool, {
        metrics: opts.metrics,
        imageBuildsEnabled: opts.imageBuildsEnabled,
        composeDeployRecovery: opts.composeDeployRecovery,
        workerMoveSigning: opts.workerMoveSigning,
      })
      const touched =
        r.git.requeuedDeploymentIds.length +
        r.git.failedDeploymentIds.length +
        r.git.canceledDeploymentIds.length +
        r.git.succeededDeploymentIds.length +
        r.imageBuilds.requeuedBuildIds.length +
        r.imageBuilds.failedBuildIds.length +
        r.imageBuilds.canceledBuildIds.length +
        r.imageBuilds.supersededBuildIds.length +
        r.backups.failedJobIds.length +
        r.backups.requeuedJobIds.length +
        r.publications.expired +
        r.publications.superseded +
        r.notifications.reclaimed +
        r.notifications.expired +
        r.commitStatuses.reclaimed +
        r.commitStatuses.expired +
        r.ops.cellOps +
        r.ops.d1Ops +
        r.d1Takeovers.completed +
        r.d1Takeovers.failed +
        r.d1Takeovers.errors.length +
        r.workerMoves.done +
        r.workerMoves.failed +
        r.workerMoves.errors.length +
        r.doFailovers.done +
        r.doFailovers.failed +
        r.doFailovers.errors.length +
        (r.composeDeploys?.interrupted ?? 0) +
        (r.composeDeploys?.rolledBack ?? 0) +
        (r.composeDeploys?.failed ?? 0)
      if (touched > 0) {
        opts.log(
          `job sweep: git requeued=${r.git.requeuedDeploymentIds.length} ` +
            `failed=${r.git.failedDeploymentIds.length} canceled=${r.git.canceledDeploymentIds.length} ` +
            `succeeded=${r.git.succeededDeploymentIds.length}; ` +
            `image builds requeued=${r.imageBuilds.requeuedBuildIds.length} failed=${r.imageBuilds.failedBuildIds.length} ` +
            `canceled=${r.imageBuilds.canceledBuildIds.length} superseded=${r.imageBuilds.supersededBuildIds.length}; ` +
            `backups failed=${r.backups.failedJobIds.length} requeued=${r.backups.requeuedJobIds.length}; ` +
            `publications expired=${r.publications.expired} superseded=${r.publications.superseded}; ` +
            `notifications reclaimed=${r.notifications.reclaimed} expired=${r.notifications.expired}; ` +
            `commit statuses reclaimed=${r.commitStatuses.reclaimed} expired=${r.commitStatuses.expired}; ` +
            `ops expired=${r.ops.cellOps + r.ops.d1Ops} (cell=${r.ops.cellOps} d1=${r.ops.d1Ops}); ` +
            `d1 takeovers completed=${r.d1Takeovers.completed} failed=${r.d1Takeovers.failed} ` +
            `errors=${r.d1Takeovers.errors.length}; ` +
            `worker moves scanned=${r.workerMoves.scanned} done=${r.workerMoves.done} failed=${r.workerMoves.failed} ` +
            `errors=${r.workerMoves.errors.length}; ` +
            `do failovers scanned=${r.doFailovers.scanned} done=${r.doFailovers.done} ` +
            `failed=${r.doFailovers.failed} errors=${r.doFailovers.errors.length}; ` +
            `compose deploys interrupted=${r.composeDeploys?.interrupted ?? 0} ` +
            `rolledBack=${r.composeDeploys?.rolledBack ?? 0} failed=${r.composeDeploys?.failed ?? 0}`
        )
      }
    } catch (err) {
      if (opts.reportError) opts.reportError(err)
      else opts.log(`job sweep failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      if (opts.volumeBackups) {
        const v = await runVolumeBackupTick(opts.volumeBackups)
        if (v.expired + v.released + v.scheduled + v.refused + v.pruned > 0) {
          opts.log(
            `volume backups: expired=${v.expired} released=${v.released} ` +
              `scheduled=${v.scheduled} refused=${v.refused} pruned=${v.pruned}`
          )
        }
      }
    } catch (err) {
      if (opts.reportError) opts.reportError(err)
      else
        opts.log(`volume backup tick failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const tick = (): Promise<void> => {
    if (running || stopped) return Promise.resolve()
    running = true
    const execute = async (): Promise<void> => {
      if (opts.runGuard) {
        await opts.runGuard('job-sweeper', body, { intervalMs: opts.intervalMs })
        return
      }
      await runWithJobContext('job-sweeper', body)
    }
    return execute().finally(() => {
      running = false
    })
  }
  const firstSweep = tick()
  const timer =
    opts.intervalMs > 0
      ? setInterval(() => {
          void tick()
        }, opts.intervalMs)
      : null
  timer?.unref()
  return {
    firstSweep,
    stop() {
      stopped = true
      if (timer) clearInterval(timer)
    },
  }
}
