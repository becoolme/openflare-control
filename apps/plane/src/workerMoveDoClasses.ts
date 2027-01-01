/**
 * Durable Object checks of the worker move transferability report.
 *
 * Durable Object classes are cell-local, so a Worker that declares any is not
 * movable. A Durable Object failover run (`doFailover.ts`) lifts that for the
 * Worker's own classes: the source and target cells share one placement store,
 * so the target takes the classes over through it. Classes that transfer from
 * another Worker, and another Worker's class adopting this Worker's objects,
 * stay blocked because that link lives in the source cell's projection.
 */
import type { Pool, PoolClient } from 'pg'
import type { Row } from './storeRows.js'

type Queryable = Pool | PoolClient

export interface DoClassTransferability {
  /** `DO_CELL_LOCAL` blocker details. */
  blockers: string[]
  /** `${workerId}:${className}` of the classes allowed to move, for the DO
   * binding check. */
  movableClassIds: Set<string>
}

export async function doClassTransferability(
  db: Queryable,
  workerId: string,
  allowDoClasses: boolean
): Promise<DoClassTransferability> {
  const { rows } = await db.query(
    `select class_name,transfer_from_worker_id from plane_do_classes
      where worker_id=$1 order by class_name`,
    [workerId]
  )
  const classes = rows as Row[]
  const blockers: string[] = []
  const blocked = allowDoClasses
    ? classes.filter((row) => row.transfer_from_worker_id != null)
    : classes
  if (blocked.length > 0) {
    blockers.push(
      `Worker declares cell-local Durable Object classes: ${blocked
        .map((row) => String(row.class_name))
        .join(', ')}`
    )
  }
  if (!allowDoClasses) return { blockers, movableClassIds: new Set() }
  const { rows: adopters } = await db.query(
    `select worker_id,class_name from plane_do_classes
      where transfer_from_worker_id=$1 and worker_id<>$1
      order by worker_id,class_name limit 1`,
    [workerId]
  )
  const adopter = adopters[0] as Row | undefined
  if (adopter) {
    blockers.push(
      `Durable Object class ${String(adopter.class_name)} of Worker ${String(adopter.worker_id)} transfers objects from this Worker`
    )
  }
  return {
    blockers,
    movableClassIds: new Set(
      classes
        .filter((row) => row.transfer_from_worker_id == null)
        .map((row) => `${workerId}:${String(row.class_name)}`)
    ),
  }
}
