import type { MetricsStore } from './store.js'
import type { BucketName } from './types.js'

/**
 * Lifecycle purges for the SQLite metrics store. Worker and tenant series
 * are keyed by deterministic ids (`<team>:<name>` worker ids, team ids as
 * tenant ids), so a series left behind by a deleted team or worker
 * reattaches when the id is recycled — the same hazard the Postgres
 * catalog purge exists to prevent. The store is not transactional with
 * Postgres, so callers purge after the catalog delete commits and decide
 * how loudly a failure surfaces; an unregistered bucket has no series to
 * drop and is skipped. Buckets live in separate files, so one bucket's
 * failure must not skip the others: every purge is attempted and the
 * first failure is rethrown afterwards.
 */
function purgeEach(store: MetricsStore, purges: Array<() => void>): void {
  let failure: unknown
  for (const purge of purges) {
    try {
      purge()
    } catch (error) {
      // ignore: the first failure is rethrown after every purge below has been attempted
      failure ??= error
    }
  }
  if (failure !== undefined) throw failure
}

function registered(store: MetricsStore, bucket: BucketName): boolean {
  return store.bucketNames().includes(bucket)
}

/** Series of one worker on one cell: the worker bucket, plus resource
 * series keyed `<workerId>/<name>` (DO classes and workflows). The tenant
 * bucket is team-scoped and survives a single worker deletion. */
export function purgeWorkerMetrics(store: MetricsStore, cell: string, workerId: string): void {
  purgeEach(store, [
    () => {
      if (registered(store, 'worker')) store.deleteSeries('worker', { cell, worker_id: workerId })
    },
    () => {
      if (registered(store, 'resource'))
        store.deleteSeriesByLabelPrefix('resource', 'id', `${workerId}/`, { cell })
    },
  ])
}

/** Series of a deleted team across every cell: the tenant bucket by exact
 * tenant id, worker-bucket series by the `<team>:` worker-id prefix (the
 * workers themselves are long deleted by the time the team can be), and
 * resource series owned by those workers. */
export function purgeTeamMetrics(store: MetricsStore, teamId: string): void {
  purgeEach(store, [
    () => {
      if (registered(store, 'tenant')) store.deleteSeries('tenant', { tenant_id: teamId })
    },
    () => {
      if (registered(store, 'worker'))
        store.deleteSeriesByLabelPrefix('worker', 'worker_id', `${teamId}:`)
    },
    () => {
      if (registered(store, 'resource'))
        store.deleteSeriesByLabelPrefix('resource', 'id', `${teamId}:`)
    },
  ])
}
