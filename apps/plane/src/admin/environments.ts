import type { Hono } from 'hono'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, rows, workerId } from './context.js'

const label = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
export function registerEnvironments(app: Hono, deps: AdminDeps) {
  const base = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/environment'
  app.get(base, async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const [current] = await rows(
      deps,
      'select project_name, environment_name from plane_workers where id=$1 and cluster_id=$2',
      [workerId(teamId, name), cellId]
    )
    if (!current) throw new VrtControlError(404, 'Worker not found')
    if (!current.project_name)
      return c.json({ data: { project: null, environment: null, members: [] } })
    const members = await rows(
      deps,
      `select w.name, w.cluster_id as "cellId", w.environment_name as environment,
        w.active_version_id as "activeVersionId", coalesce(v.row->'bindings','[]'::jsonb) as bindings,
        coalesce(v.row->'jsonVars','{}'::jsonb) as "jsonVars",
        (select coalesce(jsonb_object_agg(key,value),'{}'::jsonb) from plane_vars where worker_id=w.id) as vars,
        array(select key from plane_secrets where worker_id=w.id order by key) as "secretKeys",
        array(select hostname from plane_hostnames where worker_id=w.id and status='VERIFIED' and route_enabled order by hostname) as hostnames
      from plane_workers w left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.team_id=$1 and w.project_name=$2 order by w.environment_name`,
      [teamId, current.project_name]
    )
    return c.json({
      data: { project: current.project_name, environment: current.environment_name, members },
    })
  })
  app.put(base, async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const { project, environment } = parse(
      z.object({ project: label, environment: label }).strict(),
      await readJson(c)
    )
    try {
      const result = await deps.pool.query(
        'update plane_workers set project_name=$3,environment_name=$4 where id=$1 and cluster_id=$2',
        [workerId(teamId, name), cellId, project, environment]
      )
      if (!result.rowCount) throw new VrtControlError(404, 'Worker not found')
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new VrtControlError(409, 'Project already contains this environment')
      throw e
    }
    return c.json({ data: { project, environment } })
  })
  app.delete(base, async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const result = await deps.pool.query(
      'update plane_workers set project_name=null, environment_name=null where id=$1 and cluster_id=$2',
      [workerId(teamId, name), cellId]
    )
    if (!result.rowCount) throw new VrtControlError(404, 'Worker not found')
    return c.json({ data: { removed: true } })
  })
}
