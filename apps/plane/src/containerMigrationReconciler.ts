/**
 * Periodic scanner for the migration states implemented by the target-cell
 * deploy/verify slice. Earlier saga states intentionally are not scanned here:
 * their real executors are separate slices and a no-op executor must never be
 * allowed to fake quiesce or data movement.
 */
import type { Pool } from 'pg'
import {
  driveContainerMigrationOnce,
  type ContainerMigrationDriveOutcome,
  type ContainerMigrationStepExecutors,
  type ContainerMigrationStore,
} from './containerMigrationDriver.js'

export interface ContainerMigrationReconcileReport {
  scanned: number
  outcomes: ContainerMigrationDriveOutcome[]
  errors: { migrationId: string; message: string }[]
}

export interface ContainerMigrationReconcilerDeps {
  pool: Pool
  migrationStore: ContainerMigrationStore
  executors: Pick<ContainerMigrationStepExecutors, 'deploying' | 'verifying'>
  batchSize?: number
  drive?: typeof driveContainerMigrationOnce
}

/** Drive a bounded batch of migrations whose current state has a real
 * executor in this slice. Per-migration advisory/row locks serialize workers;
 * this scan is deliberately sequential so a backlog cannot stampede the DB.
 * Random selection keeps a permanently pending leading slice from starving
 * later migrations when the active set exceeds one batch. */
export async function reconcileContainerMigrationTargetStepsOnce(
  deps: ContainerMigrationReconcilerDeps
): Promise<ContainerMigrationReconcileReport> {
  const batchSize = Math.min(Math.max(Math.trunc(deps.batchSize ?? 20), 1), 100)
  const { rows } = await deps.pool.query<{ migration_id: string }>(
    `select migration_id from plane_container_migrations
      where state in ('deploying','verifying')
      order by random()
      limit $1`,
    [batchSize]
  )
  const drive = deps.drive ?? driveContainerMigrationOnce
  const report: ContainerMigrationReconcileReport = { scanned: 0, outcomes: [], errors: [] }
  for (const row of rows) {
    report.scanned += 1
    try {
      report.outcomes.push(
        await drive(deps.migrationStore, row.migration_id, deps.executors, {
          // The periodic scan is the retry clock; keep the driver's default
          // backoff rather than turning every scan into a hot restart loop.
        })
      )
    } catch (error) {
      // ignore: one migration driver failure is collected in the bounded reconcile report and must not stop the remaining batch
      report.errors.push({
        migrationId: row.migration_id,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return report
}
