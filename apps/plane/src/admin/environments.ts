import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, rows, withAdvisoryLocks, workerId } from './context.js'
import {
  assertEnvironmentNameFree,
  ensureEnvironment,
  environmentName,
  projectLockKey,
  projectName,
} from './projects.js'

export const workerEnvironmentInput = z
  .object({ project: projectName, environment: environmentName })
  .strict()

/**
 * Compatibility view over projects/environments for a single worker. It
 * predates `plane_projects`: the worker's (project, environment) pair is now a
 * real environment row (`plane_workers.environment_id`), and the legacy
 * `project_name`/`environment_name` columns are kept in sync for readers that
 * still use them. GET lists every worker of the worker's project across its
 * environments, exactly as before.
 */
export function registerEnvironments(app: Hono, deps: AdminDeps) {
  const base = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/environment'
  app.get(base, async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const [current] = await rows(
      deps,
      `select p.project_id, p.name as project_name, e.name as environment_name
         from plane_workers w
         left join plane_project_environments e using (environment_id)
         left join plane_projects p on p.project_id=e.project_id
        where w.id=$1 and w.cluster_id=$2`,
      [workerId(teamId, name), cellId]
    )
    if (!current) throw new OfControlError(404, 'Worker not found')
    if (!current.project_id)
      return c.json({ data: { project: null, environment: null, members: [] } })
    const members = await rows(
      deps,
      `select w.name, w.cluster_id as "cellId", e.name as environment,
        w.active_version_id as "activeVersionId", coalesce(v.row->'bindings','[]'::jsonb) as bindings,
        coalesce(v.row->'jsonVars','{}'::jsonb) as "jsonVars",
        (select coalesce(jsonb_object_agg(key,value),'{}'::jsonb) from plane_vars where worker_id=w.id) as vars,
        array(select key from plane_secrets where worker_id=w.id order by key) as "secretKeys",
        array(select hostname from plane_hostnames where worker_id=w.id and status='VERIFIED' and route_enabled order by hostname) as hostnames
      from plane_workers w
      join plane_project_environments e using (environment_id)
      left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where e.project_id=$1 order by e.name, w.name`,
      [current.project_id]
    )
    return c.json({
      data: { project: current.project_name, environment: current.environment_name, members },
    })
  })
  app.put(base, async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const { project, environment } = parse(workerEnvironmentInput, await readJson(c))
    const id = workerId(teamId, name)
    await withAdvisoryLocks(deps, [projectLockKey(teamId)], async (client) => {
      const [worker] = await rows(
        client,
        'select id from plane_workers where id=$1 and cluster_id=$2',
        [id, cellId]
      )
      if (!worker) throw new OfControlError(404, 'Worker not found')
      await client.query('begin')
      try {
        const env = await ensureEnvironment(client, teamId, project, environment)
        await assertEnvironmentNameFree(client, env.environmentId, name, { kind: 'worker', id })
        await client.query(
          `update plane_workers set environment_id=$3, project_name=$4, environment_name=$5
            where id=$1 and cluster_id=$2`,
          [id, cellId, env.environmentId, env.projectName, env.name]
        )
        await client.query('commit')
      } catch (e) {
        await client.query('rollback').catch(() => {})
        if ((e as { code?: string }).code === '23505')
          throw new OfControlError(409, 'Environment already contains a resource with this name')
        throw e
      }
    })
    return c.json({ data: { project, environment } })
  })
  app.delete(base, async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const result = await deps.pool.query(
      `update plane_workers set project_name=null, environment_name=null, environment_id=null
        where id=$1 and cluster_id=$2`,
      [workerId(teamId, name), cellId]
    )
    if (!result.rowCount) throw new OfControlError(404, 'Worker not found')
    return c.json({ data: { removed: true } })
  })
}
