/** Bounded standalone-container deployment history and frozen-snapshot cleanup. */
import type { PoolClient } from 'pg'
import {
  DEFAULT_ROLLBACK_RETENTION,
  MAX_ROLLBACK_RETENTION,
  MIN_ROLLBACK_RETENTION,
} from './containerRollbackPlanner.js'

/** Keep the active deployment plus the newest N other deployments (the
 * rollback window) and remove snapshots orphaned by that bounded history.
 * Pending build deployments are not rollback history yet and are never pruned.
 * The active row is excluded explicitly instead of relying on it being the
 * newest: `created_at` is the transaction start time, so a deployment that
 * waited on the container lock can carry an older timestamp than a row it
 * superseded, and rows written by other paths may be newer than the active one. */
export async function pruneDeploymentHistory(
  client: PoolClient,
  containerId: string
): Promise<number> {
  const selected = await client.query(
    'select rollback_retention, active_deployment_id from plane_containers where container_id=$1',
    [containerId]
  )
  const container = selected.rows[0] as
    { rollback_retention?: unknown; active_deployment_id?: unknown } | undefined
  const retention = Number(container?.rollback_retention ?? DEFAULT_ROLLBACK_RETENTION)
  const keep = Number.isInteger(retention)
    ? Math.max(MIN_ROLLBACK_RETENTION, Math.min(MAX_ROLLBACK_RETENTION, retention))
    : DEFAULT_ROLLBACK_RETENTION
  const active =
    container?.active_deployment_id == null ? null : String(container.active_deployment_id)
  const deleted = await client.query(
    `delete from plane_container_deployments dep
      where dep.container_id=$1 and dep.status <> 'BUILDING' and dep.deployment_id in (
        select deployment_id from (
          select deployment_id,
                 row_number() over (order by created_at desc, deployment_id desc) as rn
            from plane_container_deployments
           where container_id=$1 and deployment_id is distinct from $3
             and status <> 'BUILDING'
        ) ranked
        where rn > $2
      )
      -- A non-terminal migration must always be able to deploy/verify the
      -- exact frozen deployment it copied at plan time, even when newer
      -- deployments would otherwise push it beyond the rollback window. A
      -- completed migration pins the same row while its stopped source shadow
      -- is retained: the shadow renders that frozen spec back to the source
      -- cell until the retention projection is cleaned up.
      and not exists (
        select 1 from plane_container_migrations mig
         where mig.container_id=dep.container_id
           and mig.deployment_id=dep.deployment_id
           and (
             mig.state not in ('done','rolled-back')
             or (mig.state='done' and mig.source_cleanup_state='retained')
           )
      )`,
    [containerId, keep, active]
  )
  await client.query(
    `delete from plane_container_env_snapshots snap
      where snap.container_id=$1
        and not exists (select 1 from plane_container_deployments dep
                         where dep.env_snapshot_id=snap.snapshot_id)`,
    [containerId]
  )
  return deleted.rowCount ?? 0
}
