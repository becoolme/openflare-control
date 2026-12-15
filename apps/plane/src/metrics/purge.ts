import type { MetricsStore } from './store.js'

/**
 * Lifecycle purges for the SQLite metrics store. Worker and tenant series
 * are keyed by deterministic ids (`<team>:<name>` worker ids, team ids as
 * tenant ids), so a series left behind by a deleted team or worker
 * reattaches when the id is recycled — the same hazard the Postgres
 * catalog purge exists to prevent. The store is not transactional with
 * Postgres, so callers purge after the catalog delete commits and decide
 * how loudly a failure surfaces; an unregistered bucket has no series to
 * drop and is skipped.
 */

/** Series of one worker on one cell: the worker bucket, plus resource
 * series keyed `<workerId>/<name>` (DO classes and workflows). The tenant
 * bucket is team-scoped and survives a single worker deletion. */
export function purgeWorkerMetrics(store: MetricsStore, cell: string, workerId: string): void {
  const registered = new Set(store.bucketNames())
  if (registered.has('worker')) store.deleteSeries('worker', { cell, worker_id: workerId })
  if (registered.has('resource'))
    store.deleteSeriesByLabelPrefix('resource', 'id', `${workerId}/`, { cell })
}

/** Series of a deleted team across every cell: the tenant bucket by exact
 * tenant id, worker-bucket series by the `<team>:` worker-id prefix (the
 * workers themselves are long deleted by the time the team can be), and
 * resource series owned by those workers. */
export function purgeTeamMetrics(store: MetricsStore, teamId: string): void {
  const registered = new Set(store.bucketNames())
  if (registered.has('tenant')) store.deleteSeries('tenant', { tenant_id: teamId })
  if (registered.has('worker')) store.deleteSeriesByLabelPrefix('worker', 'worker_id', `${teamId}:`)
  if (registered.has('resource')) store.deleteSeriesByLabelPrefix('resource', 'id', `${teamId}:`)
}
