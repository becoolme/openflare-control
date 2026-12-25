import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import {
  CONTAINER_MIGRATION_RECONCILED_STATES,
  reconcileContainerMigrationsOnce,
} from './containerMigrationReconciler.js'
import type {
  ContainerMigrationDriveOutcome,
  ContainerMigrationStepExecutors,
  ContainerMigrationStore,
} from './containerMigrationDriver.js'

const migrationStore = {} as ContainerMigrationStore
const executors: Pick<
  ContainerMigrationStepExecutors,
  | 'planned'
  | 'quiescing'
  | 'moving-data'
  | 'deploying'
  | 'verifying'
  | 'awaiting-cutover'
  | 'cutover'
  | 'rolling-back'
> = {}

function poolReturning(migrationIds: string[]): Pool {
  return {
    query: async (sql: string, params: unknown[]) => {
      expect(sql).toContain('state = any($1::text[])')
      expect(sql).toContain("cutover_mode = 'automatic'")
      expect(params).toEqual([[...CONTAINER_MIGRATION_RECONCILED_STATES], 2])
      return { rows: migrationIds.map((id) => ({ migration_id: id })) }
    },
  } as unknown as Pool
}

const pendingOutcome = (state: 'deploying' | 'verifying'): ContainerMigrationDriveOutcome => ({
  kind: 'pending',
  state,
  stepKey: state,
  attempt: 1,
})

describe('container migration reconciler', () => {
  it('drives the bounded executor-state scan sequentially', async () => {
    const calls: string[] = []
    const drive: typeof import('./containerMigrationDriver.js').driveContainerMigrationOnce =
      async (store, migrationId) => {
        expect(store).toBe(migrationStore)
        calls.push(migrationId)
        return pendingOutcome('deploying')
      }
    const report = await reconcileContainerMigrationsOnce({
      pool: poolReturning(['mig_a', 'mig_b']),
      migrationStore,
      executors,
      batchSize: 2,
      drive,
    })
    expect(calls).toEqual(['mig_a', 'mig_b'])
    expect(report.scanned).toBe(2)
    expect(report.errors).toEqual([])
    expect(report.outcomes).toEqual([pendingOutcome('deploying'), pendingOutcome('deploying')])
  })

  it('isolates one driver error and continues the batch', async () => {
    const drive: typeof import('./containerMigrationDriver.js').driveContainerMigrationOnce =
      async (_store, migrationId) => {
        if (migrationId === 'mig_bad') throw new Error('database restarted')
        return pendingOutcome('verifying')
      }
    const report = await reconcileContainerMigrationsOnce({
      pool: poolReturning(['mig_bad', 'mig_busy']),
      migrationStore,
      executors,
      batchSize: 2,
      drive,
    })
    expect(report.scanned).toBe(2)
    expect(report.errors).toEqual([{ migrationId: 'mig_bad', message: 'database restarted' }])
    expect(report.outcomes).toEqual([pendingOutcome('verifying')])
  })

  it('scans prepare, quiesce, data move, deploy/verify, automatic awaiting-cutover, cutover and rolling-back by default', () => {
    expect(CONTAINER_MIGRATION_RECONCILED_STATES).toEqual([
      'planned',
      'quiescing',
      'moving-data',
      'deploying',
      'verifying',
      'awaiting-cutover',
      'cutover',
      'rolling-back',
    ])
  })
})
