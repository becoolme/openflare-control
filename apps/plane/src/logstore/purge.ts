import type { Pool } from 'pg'
import { logPlaneEvent } from '../observability.js'
import { resolveBatchedDeleteOptions, type BatchedDeleteOptions } from '../retentionBatch.js'
import type { LogStore } from './store.js'
import { sqlFragment } from '../sqlFragment.js'

export interface WorkerLogPurgeTargets {
  pool: Pick<Pool, 'query'>
  logstore?: Pick<LogStore, 'deleteWorkerRows'>
}

/** Durable worker-log purge retries are scanned in small batches because each
 * row opens and deletes across the SQLite day files. */
const WORKER_LOG_PURGE_BATCH = 100

/**
 * Record the log purge inside the worker deletion transaction. The worker row
 * is already gone by the time this commits. A conflict means an earlier purge
 * is still queued; the record then moves to this later deletion, so the retry
 * also covers the rows of the worker deleted last.
 */
export async function enqueueWorkerLogPurge(
  client: Pick<Pool, 'query'>,
  cellId: string,
  workerId: string
): Promise<void> {
  await client.query(
    `insert into plane_worker_log_deletions (cell_id, worker_id, created_at)
     values ($1,$2,clock_timestamp())
     on conflict (cell_id, worker_id) do update set created_at=excluded.created_at`,
    [cellId, workerId]
  )
}

/**
 * Drop one deleted worker's log rows from both stores. Worker ids are
 * deterministic (`team:name`), so rows left behind reattach to a same-named
 * worker recreated in the same cell. Neither store is transactional with the
 * worker delete, so this runs after commit; both purges are attempted even
 * when one fails, and the first failure is rethrown for the caller to log
 * without failing the delete. `throughMs` keeps rows logged after that instant.
 */
export async function purgeWorkerLogs(
  targets: WorkerLogPurgeTargets,
  cellId: string,
  workerId: string,
  throughMs?: number
): Promise<void> {
  let failure: unknown
  try {
    const sql = 'delete from plane_logs where cell_id=$1 and worker_id=$2'
    if (throughMs === undefined) await targets.pool.query(sql, [cellId, workerId])
    else
      await targets.pool.query(`${sqlFragment(sql)} and ts_ms<=$3`, [cellId, workerId, throughMs])
  } catch (error) {
    // ignore: the first failure is rethrown after the logstore purge is attempted
    failure ??= error
  }
  if (targets.logstore) {
    try {
      await targets.logstore.deleteWorkerRows(cellId, workerId, throughMs)
    } catch (error) {
      // ignore: the first failure is rethrown after both stores are attempted
      failure ??= error
    }
  }
  if (failure !== undefined) throw failure
}

/**
 * Purge a queued deletion and remove its retry record only after both stores
 * succeeded. A crash between the purge and the queue delete replays the
 * idempotent purge on the next sweep instead of losing the only retry record.
 * `ensureQueued` first records the row for teardown paths that can reach this
 * after the worker deletion itself (and its enqueue) already happened.
 */
export async function purgeQueuedWorkerLogs(
  targets: WorkerLogPurgeTargets,
  cellId: string,
  workerId: string,
  opts: { ensureQueued?: boolean } = {}
): Promise<void> {
  if (opts.ensureQueued) await enqueueWorkerLogPurge(targets.pool, cellId, workerId)
  await purgeWorkerLogs(targets, cellId, workerId)
  await targets.pool.query(
    'delete from plane_worker_log_deletions where cell_id=$1 and worker_id=$2',
    [cellId, workerId]
  )
}

interface QueuedWorkerLogDeletionRow {
  cell_id: string
  worker_id: string
  /** Text keeps the microseconds a JS Date would drop. */
  queued_at: string
  through_ms: number
}

interface WorkerLogPurgeFailures {
  first: unknown
}

/** Purge one queue row read by the sweep. The record is removed only if it
 * still names the deletion that was read: a newer deletion of the same worker
 * id moves `created_at`, and its purge must not be dropped. */
async function purgeQueuedRow(
  targets: WorkerLogPurgeTargets,
  row: QueuedWorkerLogDeletionRow
): Promise<void> {
  await purgeWorkerLogs(targets, row.cell_id, row.worker_id, row.through_ms)
  await targets.pool.query(
    `delete from plane_worker_log_deletions
     where cell_id=$1 and worker_id=$2 and created_at=$3::timestamptz`,
    [row.cell_id, row.worker_id, row.queued_at]
  )
}

async function sweepQueuedWorkerLogPurges(
  targets: WorkerLogPurgeTargets,
  failures: WorkerLogPurgeFailures,
  opts: BatchedDeleteOptions
): Promise<{ purged: number; truncated: boolean }> {
  const { batchSize, deadline, now } = resolveBatchedDeleteOptions({
    ...opts,
    batchSize: opts.batchSize ?? WORKER_LOG_PURGE_BATCH,
  })
  let after: { cellId: string; workerId: string } | null = null
  let purged = 0
  for (;;) {
    const values: unknown[] = [batchSize]
    let cursor = ''
    if (after) {
      values.push(after.cellId, after.workerId)
      cursor = 'where (d.cell_id, d.worker_id) > ($2, $3)'
    }
    // A same-named worker may have been recreated since the failed purge. Its
    // logs share the id, so only rows up to the deletion go; without one, every
    // row up to now belongs to the deleted worker.
    const result = await targets.pool.query<QueuedWorkerLogDeletionRow>(
      `select d.cell_id, d.worker_id, d.created_at::text as queued_at,
              floor(extract(epoch from case
                when exists (select 1 from plane_workers w
                              where w.id=d.worker_id and w.cluster_id=d.cell_id)
                then d.created_at else clock_timestamp() end) * 1000)::float8 as through_ms
       from plane_worker_log_deletions d
       ${sqlFragment(cursor)}
       order by d.cell_id, d.worker_id
       limit $1`,
      values
    )
    const rows = result.rows
    if (rows.length === 0) break
    for (const row of rows) {
      after = { cellId: row.cell_id, workerId: row.worker_id }
      try {
        await purgeQueuedRow(targets, row)
        purged++
      } catch (error) {
        // The failing row keeps its queue record and never stops later
        // queued deletions from being retried or the caller from seeing the
        // first failure after the sweep.
        logPlaneEvent('error', 'worker log delete failed; kept queued for retry', {
          details: {
            cell: row.cell_id,
            worker: row.worker_id,
            error: error instanceof Error ? error.message : String(error),
          },
        })
        failures.first ??= error
      }
      if (now() >= deadline) return { purged, truncated: true }
    }
    if (rows.length < batchSize) break
  }
  return { purged, truncated: false }
}

/** Retry durable worker-log purges left behind by a failed deletion. A row
 * whose purge keeps failing stays queued without starving later rows; the
 * first failure is rethrown after the remaining work in the sweep is done. */
export async function retryQueuedWorkerLogPurges(
  targets: WorkerLogPurgeTargets,
  opts: BatchedDeleteOptions = {}
): Promise<{ purged: number; truncated: boolean }> {
  const failures: WorkerLogPurgeFailures = { first: undefined }
  const result = await sweepQueuedWorkerLogPurges(targets, failures, opts)
  if (failures.first !== undefined) throw failures.first
  return result
}
