/**
 * D1 database rename.
 *
 * Rename is a catalog-only update: Workers bind by database_id and the cell
 * addresses storage by id, so no cell op or republication is needed. The
 * per-database advisory lock is the same one delete and version creation
 * take, so a rename cannot slip between a purge enqueue and its catalog
 * retire. The old and new destination-name locks serialize the rename with
 * D1 create and takeover admission for either name.
 */
import { OfControlError } from 'openflare-control'
import { type AdminDeps, type Row, rows, withAdvisoryLocks } from '../context.js'
import { assertNoActiveD1Takeover, d1NameConflictError, d1NameLockKey } from '../../d1Names.js'

const RENAME_ATTEMPTS = 8

export async function renameD1Database(
  deps: AdminDeps,
  cell: string,
  id: string,
  name: string
): Promise<Row | undefined> {
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
    const [pre] = await rows(
      deps,
      `select team_id, name from plane_d1_databases
        where database_id=$1 and cluster_id=$2`,
      [id, cell]
    )
    if (!pre) throw new OfControlError(404, 'D1 database not found')
    const oldKey = d1NameLockKey(String(pre.team_id), cell, String(pre.name))
    const newKey = d1NameLockKey(String(pre.team_id), cell, name)
    const outcome = await withAdvisoryLocks(
      deps,
      [`d1:${id}`, oldKey, newKey],
      async (lockClient) => {
        await lockClient.query('begin')
        try {
          const [database] = await rows(
            lockClient,
            'select * from plane_d1_databases where database_id=$1 and cluster_id=$2 for update',
            [id, cell]
          )
          if (!database) throw new OfControlError(404, 'D1 database not found')
          if (
            String(database.team_id) !== String(pre.team_id) ||
            String(database.name) !== String(pre.name)
          ) {
            // The name changed before the locks were taken: retry with the
            // current name so the right destination-name lock is held.
            await lockClient.query('rollback')
            return { retry: true as const }
          }
          const [deleting] = await rows(
            lockClient,
            `select 1 from plane_cell_ops
              where cell_id=$1 and kind='DROP' and status='PENDING' and resource_key=$2
                and payload->>'kind'='d1'
              limit 1`,
            [cell, id]
          )
          if (deleting) throw new OfControlError(409, 'D1 database deletion is pending')
          if (database.name === name) {
            await lockClient.query('commit')
            return { retry: false as const, database }
          }
          await assertNoActiveD1Takeover(lockClient, id)
          const [collision] = await rows(
            lockClient,
            `select 1 from plane_d1_databases
              where team_id=$1 and cluster_id=$2 and name=$3 and database_id<>$4 limit 1`,
            [database.team_id, cell, name, id]
          )
          if (collision)
            throw new OfControlError(409, 'D1 database name already exists in this team')
          const [reserved] = await rows(
            lockClient,
            `select takeover_id from plane_d1_takeovers
              where team_id=$1 and target_cell_id=$2 and database_name=$3
                and state in ('PENDING','RUNNING') and database_id<>$4
              limit 1`,
            [database.team_id, cell, name, id]
          )
          if (reserved) {
            throw d1NameConflictError(
              `D1 database name ${name} is reserved by active takeover ${String(
                reserved.takeover_id
              )} on this cell`
            )
          }
          try {
            const [updated] = await rows(
              lockClient,
              `update plane_d1_databases set name=$3
                where database_id=$1 and cluster_id=$2 returning *`,
              [id, cell, name]
            )
            await lockClient.query('commit')
            return { retry: false as const, database: updated }
          } catch (error) {
            // A concurrent create/rename can win the (team, cell, name)
            // unique index between the check above and the update.
            if ((error as { code?: string }).code === '23505')
              throw new OfControlError(409, 'D1 database name already exists in this team')
            throw error
          }
        } catch (error) {
          await lockClient.query('rollback').catch(() => undefined)
          throw error
        }
      }
    )
    if (!outcome.retry) return outcome.database
  }
  throw new OfControlError(
    503,
    'D1 database changed repeatedly while renaming; retry shortly',
    'OF_RESOURCE_BUSY'
  )
}
