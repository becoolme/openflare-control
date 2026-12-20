import type { Pool } from 'pg'
import type { LogStore } from './store.js'

export interface WorkerLogPurgeTargets {
  pool: Pick<Pool, 'query'>
  logstore?: Pick<LogStore, 'deleteWorkerRows'>
}

/**
 * Drop one deleted worker's log rows from both stores. Worker ids are
 * deterministic (`team:name`), so rows left behind reattach to a same-named
 * worker recreated in the same cell. Neither store is transactional with the
 * worker delete, so this runs after commit; both purges are attempted even
 * when one fails, and the first failure is rethrown for the caller to log
 * without failing the delete.
 */
export async function purgeWorkerLogs(
  targets: WorkerLogPurgeTargets,
  cellId: string,
  workerId: string
): Promise<void> {
  let failure: unknown
  try {
    await targets.pool.query('delete from plane_logs where cell_id=$1 and worker_id=$2', [
      cellId,
      workerId,
    ])
  } catch (error) {
    // ignore: the first failure is rethrown after the logstore purge is attempted
    failure ??= error
  }
  if (targets.logstore) {
    try {
      await targets.logstore.deleteWorkerRows(cellId, workerId)
    } catch (error) {
      // ignore: the first failure is rethrown after both stores are attempted
      failure ??= error
    }
  }
  if (failure !== undefined) throw failure
}
