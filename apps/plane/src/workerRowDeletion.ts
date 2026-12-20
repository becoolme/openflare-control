import type { Pool } from 'pg'
import { enqueueWorkerLogPurge } from './logstore/purge.js'

/**
 * Delete one worker catalog row and revoke its deploy hooks atomically.
 *
 * This is only for teardown paths that cannot publish a deletion tombstone
 * because the cell has no publication state yet. The delete intentionally
 * comes first: hook minting locks the live worker row, so the row lock orders
 * a concurrent mint either before this revocation (the new hook is included)
 * or after the row is gone (no hook can be minted for the dead incarnation).
 */
export async function deleteWorkerRowAndRevokeDeployHooks(
  pool: Pool,
  workerId: string,
  cellId: string
): Promise<void> {
  const client = await pool.connect()
  let inTransaction = false
  try {
    await client.query('begin')
    inTransaction = true
    await client.query('delete from plane_workers where id=$1 and cluster_id=$2', [
      workerId,
      cellId,
    ])
    await client.query(
      `update plane_deploy_hooks set revoked_at=now()
        where target_kind='worker' and target_id=$1 and revoked_at is null`,
      [workerId]
    )
    await enqueueWorkerLogPurge(client, cellId, workerId)
    await client.query('commit')
    inTransaction = false
  } catch (error) {
    if (inTransaction) await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
