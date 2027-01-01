/**
 * Worker move support for D1 bindings after a database takeover (#2468).
 *
 * A D1 database is cell-local, but once a LOST cell's database has been taken
 * over by the move's target cell, a Worker bound to it can follow it there.
 */
import type { Pool, PoolClient } from 'pg'
import type { Row } from './storeRows.js'

export interface WorkerMoveD1Context {
  /** Whether the source cell is declared LOST and a target cell is named. */
  readonly movingOffLostCell: boolean
  /** True when the database already lives on the move's target cell. */
  databaseOnTarget(databaseId: string): Promise<boolean>
}

export async function workerMoveD1Context(
  db: Pool | PoolClient,
  sourceCellId: string,
  targetCellId: string | null | undefined
): Promise<WorkerMoveD1Context> {
  if (targetCellId === undefined || targetCellId === null) {
    return { movingOffLostCell: false, databaseOnTarget: async () => false }
  }
  const target = targetCellId
  const result = await db.query('select status from plane_cells where cell_id=$1', [sourceCellId])
  const sourceCellLost = String((result.rows[0] as Row | undefined)?.status ?? '') === 'LOST'
  return {
    movingOffLostCell: sourceCellLost,
    async databaseOnTarget(databaseId: string): Promise<boolean> {
      if (!sourceCellLost) return false
      const database = await db.query(
        'select cluster_id from plane_d1_databases where database_id=$1',
        [databaseId]
      )
      const row = database.rows[0] as Row | undefined
      return row != null && String(row.cluster_id) === target
    },
  }
}
