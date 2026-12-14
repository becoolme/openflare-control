/**
 * Periodic scanner for the migration states that have real plane
 * executors: source quiesce, target-volume probe and staged restore, target
 * deploy/verify, automatic cutover confirmation, placement cutover and
 * pre-cutover rollback compensation. `planned` waits for target preparation
 * that is not implemented yet; manual `awaiting-cutover` migrations advance
 * only through the operator confirm-cutover API. A no-op executor must never
 * fake any of them.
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

export type ContainerMigrationReconciledState =
  | 'quiescing'
  | 'moving-data'
  | 'deploying'
  | 'verifying'
  | 'awaiting-cutover'
  | 'cutover'
  | 'rolling-back'

export const CONTAINER_MIGRATION_RECONCILED_STATES: readonly ContainerMigrationReconciledState[] = [
  'quiescing',
  'moving-data',
  'deploying',
  'verifying',
  'awaiting-cutover',
  'cutover',
  'rolling-back',
]

export interface ContainerMigrationReconcilerDeps {
  pool: Pool
  migrationStore: ContainerMigrationStore
  executors: Pick<
    ContainerMigrationStepExecutors,
    | 'quiescing'
    | 'moving-data'
    | 'deploying'
    | 'verifying'
    | 'awaiting-cutover'
    | 'cutover'
    | 'rolling-back'
  >
  /** States to scan; defaults to every state with a real executor. */
  states?: readonly ContainerMigrationReconciledState[]
  batchSize?: number
  drive?: typeof driveContainerMigrationOnce
}

/** Drive a bounded batch of migrations whose current state has a real
 * executor. Per-migration advisory/row locks serialize workers; this scan
 * is deliberately sequential so a backlog cannot stampede the DB. Random
 * selection keeps a permanently pending leading slice from starving later
 * migrations when the active set exceeds one batch. */
export async function reconcileContainerMigrationsOnce(
  deps: ContainerMigrationReconcilerDeps
): Promise<ContainerMigrationReconcileReport> {
  const batchSize = Math.min(Math.max(Math.trunc(deps.batchSize ?? 20), 1), 100)
  const states = deps.states ?? CONTAINER_MIGRATION_RECONCILED_STATES
  const { rows } = await deps.pool.query<{ migration_id: string }>(
    `select migration_id from plane_container_migrations
      where state = any($1::text[])
        and (state <> 'awaiting-cutover' or cutover_mode = 'automatic')
      order by random()
      limit $2`,
    [[...states], batchSize]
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
