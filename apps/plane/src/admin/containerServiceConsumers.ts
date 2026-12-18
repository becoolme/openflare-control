/** Workers whose active version consumes a container through a service
 * binding. Service bindings are environment-scoped network references, so
 * delete and move both refuse while a consumer keeps resolving the binding.
 * Container service bindings reference the container as `<team>:<name>`, the
 * same identifier shape workers use. */
import type { PoolClient } from 'pg'
import { type AdminDeps, rows, s, workerId } from './context.js'

type Db = AdminDeps | PoolClient

export async function serviceConsumersOf(
  db: Db,
  team: string,
  cell: string,
  name: string
): Promise<string[]> {
  const refs = await rows(
    db,
    `select distinct w.name
       from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.team_id=$1 and w.cluster_id=$2 and w.status<>'DELETED'
        and jsonb_typeof(v.row->'bindings')='array'
        and exists (select 1 from jsonb_array_elements(v.row->'bindings') b
                     where b->>'type'='SERVICE' and b->>'resourceId'=$3)
      order by w.name`,
    [team, cell, workerId(team, name)]
  )
  return refs.map((row) => s(row.name))
}
