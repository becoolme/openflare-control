/**
 * Projects and project environments (containers-unified-design §5.2).
 *
 * Team → Project → Environment. The environment is the network and
 * service-binding boundary; workers and standalone containers share one name
 * namespace inside it. Rows are team-scoped (not cell-scoped): the network a
 * cell materializes for an environment is derived from the resources of that
 * environment placed on the cell.
 */
import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  type Row,
  iso,
  parse,
  readJson,
  requireTeam,
  rows,
  s,
  withAdvisoryLocks,
} from './context.js'

export const projectName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
export const environmentName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
export const egressMode = z.enum(['internet', 'none'])
export type EgressMode = z.infer<typeof egressMode>

export const DEFAULT_ENVIRONMENT = 'production'

export const newProjectId = () => 'prj_' + randomBytes(10).toString('hex')
export const newEnvironmentId = () => 'env_' + randomBytes(10).toString('hex')

/** Serializes membership changes of one team's projects. Name-uniqueness
 * across workers + containers is checked under this lock, so two concurrent
 * creates cannot both observe a free name. */
export const projectLockKey = (team: string) => `projects:${team}`

type Db = AdminDeps | PoolClient

export interface EnvironmentRow {
  environmentId: string
  projectId: string
  projectName: string
  name: string
  egressMode: EgressMode
}

const mapEnvironment = (r: Row) => ({
  environmentId: s(r.environment_id),
  name: s(r.name),
  egressMode: s(r.egress_mode) as EgressMode,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
})

const mapProject = (r: Row, environments: Row[]) => ({
  projectId: s(r.project_id),
  teamId: s(r.team_id),
  name: s(r.name),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
  environments: environments.filter((e) => e.project_id === r.project_id).map(mapEnvironment),
})

export async function findEnvironment(
  db: Db,
  team: string,
  project: string,
  environment: string
): Promise<EnvironmentRow | null> {
  const [row] = await rows(
    db,
    `select e.environment_id, e.project_id, p.name as project_name, e.name, e.egress_mode
       from plane_project_environments e join plane_projects p using (project_id)
      where p.team_id=$1 and p.name=$2 and e.name=$3`,
    [team, project, environment]
  )
  return row
    ? {
        environmentId: s(row.environment_id),
        projectId: s(row.project_id),
        projectName: s(row.project_name),
        name: s(row.name),
        egressMode: s(row.egress_mode) as EgressMode,
      }
    : null
}

/** Find-or-create the (project, environment) pair. Call with the team's
 * project lock held. */
export async function ensureEnvironment(
  db: Db,
  team: string,
  project: string,
  environment: string,
  mode: EgressMode = 'internet'
): Promise<EnvironmentRow & { created: boolean }> {
  const existing = await findEnvironment(db, team, project, environment)
  if (existing) return { ...existing, created: false }
  await rows(
    db,
    `insert into plane_projects (project_id, team_id, name) values ($1,$2,$3)
     on conflict (team_id, name) do nothing`,
    [newProjectId(), team, project]
  )
  const [p] = await rows(db, 'select project_id from plane_projects where team_id=$1 and name=$2', [
    team,
    project,
  ])
  await rows(
    db,
    `insert into plane_project_environments (environment_id, project_id, name, egress_mode)
     values ($1,$2,$3,$4) on conflict (project_id, name) do nothing`,
    [newEnvironmentId(), p!.project_id, environment, mode]
  )
  const created = await findEnvironment(db, team, project, environment)
  return { ...created!, created: true }
}

/** Resource kinds that share an environment's name namespace. PR 5 adds
 * standalone containers to this list. */
export interface EnvironmentNameOwner {
  kind: 'worker' | 'container'
  id: string
}

/** Throw 409 when `name` is already used by another resource of the
 * environment. `self` excludes the resource being (re)assigned. */
export async function assertEnvironmentNameFree(
  db: Db,
  environmentId: string,
  name: string,
  self?: EnvironmentNameOwner
): Promise<void> {
  const taken = await rows(
    db,
    `select 'worker' as kind, id from plane_workers where environment_id=$1 and name=$2
     union all
     select 'container' as kind, container_id as id from plane_containers
      where environment_id=$1 and name=$2 and deleted_at is null`,
    [environmentId, name]
  )
  const clash = taken.find((r) => !(self && r.kind === self.kind && r.id === self.id))
  if (clash)
    throw new OfControlError(
      409,
      `Name '${name}' is already used by a ${s(clash.kind)} in this environment`,
      'OF_ENVIRONMENT_NAME_TAKEN'
    )
}

async function projectOr404(db: Db, team: string, name: string): Promise<Row> {
  const [row] = await rows(db, 'select * from plane_projects where team_id=$1 and name=$2', [
    team,
    name,
  ])
  if (!row) throw new OfControlError(404, 'Project not found', 'OF_PROJECT_NOT_FOUND')
  return row
}

async function environmentsOf(db: Db, projectIds: string[]): Promise<Row[]> {
  if (projectIds.length === 0) return []
  return rows(
    db,
    'select * from plane_project_environments where project_id = any($1) order by name',
    [projectIds]
  )
}

/** Resources of one environment, grouped for the graph and the counts. */
async function environmentResources(db: Db, environmentId: string) {
  const workers = await rows(
    db,
    `select w.id, w.name, w.cluster_id, w.active_version_id,
            coalesce(v.row->'bindings','[]'::jsonb) as bindings
       from plane_workers w
       left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.environment_id=$1 order by w.name`,
    [environmentId]
  )
  return { workers }
}

/** Count of resources still attached to any environment of the project. */
async function projectResourceCount(db: Db, projectId: string): Promise<number> {
  const [row] = await rows(
    db,
    `select count(*)::int as n from plane_workers w
       join plane_project_environments e using (environment_id) where e.project_id=$1`,
    [projectId]
  )
  return Number(row?.n ?? 0) + (await extraResourceCount(db, 'project_id', projectId))
}

async function environmentResourceCount(db: Db, environmentId: string): Promise<number> {
  const [row] = await rows(
    db,
    'select count(*)::int as n from plane_workers where environment_id=$1',
    [environmentId]
  )
  return Number(row?.n ?? 0) + (await extraResourceCount(db, 'environment_id', environmentId))
}

/** Hook for resource kinds added later (standalone containers). */
export const extraResourceCounters: Array<
  (db: Db, column: 'project_id' | 'environment_id', id: string) => Promise<number>
> = []
async function extraResourceCount(
  db: Db,
  column: 'project_id' | 'environment_id',
  id: string
): Promise<number> {
  let total = 0
  for (const counter of extraResourceCounters) total += await counter(db, column, id)
  return total
}

/** Hook for resource kinds that contribute graph nodes/edges later. */
export interface GraphNode {
  kind: 'worker' | 'container'
  name: string
  cellId: string
  id: string
  [extra: string]: unknown
}
export interface GraphEdge {
  from: string
  to: string
  kind: 'service' | 'containerService'
  binding: string
}
export const graphContributors: Array<
  (db: Db, environmentId: string) => Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }>
> = []

export const createProjectInput = z
  .object({
    name: projectName,
    environments: z
      .array(z.object({ name: environmentName, egressMode: egressMode.optional() }).strict())
      .max(32)
      .optional(),
  })
  .strict()
export const patchProjectInput = z.object({ name: projectName }).strict()
export const createEnvironmentInput = z
  .object({ name: environmentName, egressMode: egressMode.optional() })
  .strict()
export const patchEnvironmentInput = z
  .object({ name: environmentName.optional(), egressMode: egressMode.optional() })
  .strict()

export interface ProjectAuditHook {
  (
    db: Db,
    event: {
      teamId: string
      action: string
      targetKind: 'project' | 'environment' | 'container' | 'team'
      targetId: string
      detail?: Record<string, unknown>
    },
    c: import('hono').Context
  ): Promise<void>
}
/** Set by the audit module (PR 5); a no-op until then. */
export const projectAudit: { write: ProjectAuditHook } = { write: async () => {} }

export function registerProjects(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/teams/:teamId/projects'

  app.get(base, async (c) => {
    const team = c.req.param('teamId')
    const projects = await rows(
      deps,
      'select * from plane_projects where team_id=$1 order by name',
      [team]
    )
    const envs = await environmentsOf(
      deps,
      projects.map((p) => s(p.project_id))
    )
    return c.json({ data: { projects: projects.map((p) => mapProject(p, envs)) } })
  })

  app.post(base, async (c) => {
    const team = c.req.param('teamId')
    const body = parse(createProjectInput, await readJson(c))
    await requireTeam(deps, team)
    const environments = body.environments ?? [{ name: DEFAULT_ENVIRONMENT }]
    if (new Set(environments.map((e) => e.name)).size !== environments.length)
      throw new OfControlError(400, 'Environment names must be unique')
    const project = await withAdvisoryLocks(deps, [projectLockKey(team)], async (client) => {
      await client.query('begin')
      try {
        const projectId = newProjectId()
        const inserted = await client.query(
          `insert into plane_projects (project_id, team_id, name) values ($1,$2,$3)
           on conflict (team_id, name) do nothing`,
          [projectId, team, body.name]
        )
        if (!inserted.rowCount)
          throw new OfControlError(409, 'Project already exists', 'OF_PROJECT_EXISTS')
        for (const env of environments)
          await client.query(
            `insert into plane_project_environments (environment_id, project_id, name, egress_mode)
             values ($1,$2,$3,$4)`,
            [newEnvironmentId(), projectId, env.name, env.egressMode ?? 'internet']
          )
        await projectAudit.write(
          client,
          {
            teamId: team,
            action: 'project.create',
            targetKind: 'project',
            targetId: projectId,
            detail: { name: body.name, environments: environments.map((e) => e.name) },
          },
          c
        )
        await client.query('commit')
        return projectId
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      }
    })
    const [row] = await rows(deps, 'select * from plane_projects where project_id=$1', [project])
    return c.json(
      { data: { project: mapProject(row!, await environmentsOf(deps, [project])) } },
      201
    )
  })

  app.get(`${base}/:project` as const, async (c) => {
    const { teamId: team, project: name } = c.req.param()
    const row = await projectOr404(deps, team, name)
    const envs = await environmentsOf(deps, [s(row.project_id)])
    const counts = await Promise.all(
      envs.map(async (e) => ({
        id: s(e.environment_id),
        resources: await environmentResourceCount(deps, s(e.environment_id)),
      }))
    )
    const project = mapProject(row, envs)
    return c.json({
      data: {
        project: {
          ...project,
          environments: project.environments.map((e) => ({
            ...e,
            resourceCount: counts.find((x) => x.id === e.environmentId)?.resources ?? 0,
          })),
        },
      },
    })
  })

  app.patch(`${base}/:project` as const, async (c) => {
    const { teamId: team, project: name } = c.req.param()
    const body = parse(patchProjectInput, await readJson(c))
    const projectId = await withAdvisoryLocks(deps, [projectLockKey(team)], async (client) => {
      const row = await projectOr404(client, team, name)
      if (body.name === name) return s(row.project_id)
      await client.query('begin')
      try {
        const renamed = await client.query(
          `update plane_projects set name=$3, updated_at=now() where team_id=$1 and name=$2
             and not exists (select 1 from plane_projects where team_id=$1 and name=$3)`,
          [team, name, body.name]
        )
        if (!renamed.rowCount)
          throw new OfControlError(409, 'Project already exists', 'OF_PROJECT_EXISTS')
        // Keep the legacy denormalized columns the compat view reads in sync.
        await client.query(
          `update plane_workers set project_name=$2 where environment_id in
             (select environment_id from plane_project_environments where project_id=$1)`,
          [row.project_id, body.name]
        )
        await projectAudit.write(
          client,
          {
            teamId: team,
            action: 'project.update',
            targetKind: 'project',
            targetId: s(row.project_id),
            detail: { from: name, name: body.name },
          },
          c
        )
        await client.query('commit')
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      }
      return s(row.project_id)
    })
    const [row] = await rows(deps, 'select * from plane_projects where project_id=$1', [projectId])
    return c.json({ data: { project: mapProject(row!, await environmentsOf(deps, [projectId])) } })
  })

  app.delete(`${base}/:project` as const, async (c) => {
    const { teamId: team, project: name } = c.req.param()
    await withAdvisoryLocks(deps, [projectLockKey(team)], async (client) => {
      const row = await projectOr404(client, team, name)
      if ((await projectResourceCount(client, s(row.project_id))) > 0)
        throw new OfControlError(
          409,
          'Project still contains resources; move or delete them first',
          'OF_PROJECT_NOT_EMPTY'
        )
      await client.query('begin')
      try {
        // Soft-deleted containers are retention/backup state, not live project
        // resources. Keep their rows (and volume/deployment history) but end
        // their membership in environments that are about to disappear; live
        // resources were rejected above and still rely on the FK as a guard.
        await client.query(
          `update plane_containers set environment_id=null
            where deleted_at is not null and environment_id in
              (select environment_id from plane_project_environments where project_id=$1)`,
          [row.project_id]
        )
        await client.query('delete from plane_projects where project_id=$1', [row.project_id])
        await projectAudit.write(
          client,
          {
            teamId: team,
            action: 'project.delete',
            targetKind: 'project',
            targetId: s(row.project_id),
            detail: { name },
          },
          c
        )
        await client.query('commit')
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      }
    })
    return c.json({ data: { deleted: true } })
  })

  const envBase = `${base}/:project/environments` as const

  app.get(envBase, async (c) => {
    const { teamId: team, project: name } = c.req.param()
    const row = await projectOr404(deps, team, name)
    const envs = await environmentsOf(deps, [s(row.project_id)])
    return c.json({ data: { environments: envs.map(mapEnvironment) } })
  })

  app.post(envBase, async (c) => {
    const { teamId: team, project: name } = c.req.param()
    const body = parse(createEnvironmentInput, await readJson(c))
    const env = await withAdvisoryLocks(deps, [projectLockKey(team)], async (client) => {
      const row = await projectOr404(client, team, name)
      await client.query('begin')
      try {
        const environmentId = newEnvironmentId()
        const inserted = await client.query(
          `insert into plane_project_environments (environment_id, project_id, name, egress_mode)
           values ($1,$2,$3,$4) on conflict (project_id, name) do nothing`,
          [environmentId, row.project_id, body.name, body.egressMode ?? 'internet']
        )
        if (!inserted.rowCount)
          throw new OfControlError(409, 'Environment already exists', 'OF_ENVIRONMENT_EXISTS')
        await projectAudit.write(
          client,
          {
            teamId: team,
            action: 'environment.create',
            targetKind: 'environment',
            targetId: environmentId,
            detail: { project: name, name: body.name, egressMode: body.egressMode ?? 'internet' },
          },
          c
        )
        await client.query('commit')
        return environmentId
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      }
    })
    const [row] = await rows(
      deps,
      'select * from plane_project_environments where environment_id=$1',
      [env]
    )
    return c.json({ data: { environment: mapEnvironment(row!) } }, 201)
  })

  app.get(`${envBase}/:env` as const, async (c) => {
    const { teamId: team, project, env } = c.req.param()
    const found = await findEnvironment(deps, team, project, env)
    if (!found) throw new OfControlError(404, 'Environment not found', 'OF_ENVIRONMENT_NOT_FOUND')
    const [row] = await rows(
      deps,
      'select * from plane_project_environments where environment_id=$1',
      [found.environmentId]
    )
    return c.json({
      data: {
        environment: {
          ...mapEnvironment(row!),
          resourceCount: await environmentResourceCount(deps, found.environmentId),
        },
      },
    })
  })

  app.patch(`${envBase}/:env` as const, async (c) => {
    const { teamId: team, project, env } = c.req.param()
    const body = parse(patchEnvironmentInput, await readJson(c))
    const id = await withAdvisoryLocks(deps, [projectLockKey(team)], async (client) => {
      const found = await findEnvironment(client, team, project, env)
      if (!found) throw new OfControlError(404, 'Environment not found', 'OF_ENVIRONMENT_NOT_FOUND')
      await client.query('begin')
      try {
        if (body.name && body.name !== env) {
          const renamed = await client.query(
            `update plane_project_environments set name=$2, updated_at=now() where environment_id=$1
               and not exists (select 1 from plane_project_environments where project_id=$3 and name=$2)`,
            [found.environmentId, body.name, found.projectId]
          )
          if (!renamed.rowCount)
            throw new OfControlError(409, 'Environment already exists', 'OF_ENVIRONMENT_EXISTS')
          await client.query(
            'update plane_workers set environment_name=$2 where environment_id=$1',
            [found.environmentId, body.name]
          )
        }
        if (body.egressMode && body.egressMode !== found.egressMode)
          await client.query(
            'update plane_project_environments set egress_mode=$2, updated_at=now() where environment_id=$1',
            [found.environmentId, body.egressMode]
          )
        await projectAudit.write(
          client,
          {
            teamId: team,
            action: 'environment.update',
            targetKind: 'environment',
            targetId: found.environmentId,
            detail: { project, from: env, ...body },
          },
          c
        )
        await client.query('commit')
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      }
      return found.environmentId
    })
    const [row] = await rows(
      deps,
      'select * from plane_project_environments where environment_id=$1',
      [id]
    )
    return c.json({ data: { environment: mapEnvironment(row!) } })
  })

  app.delete(`${envBase}/:env` as const, async (c) => {
    const { teamId: team, project, env } = c.req.param()
    await withAdvisoryLocks(deps, [projectLockKey(team)], async (client) => {
      const found = await findEnvironment(client, team, project, env)
      if (!found) throw new OfControlError(404, 'Environment not found', 'OF_ENVIRONMENT_NOT_FOUND')
      if ((await environmentResourceCount(client, found.environmentId)) > 0)
        throw new OfControlError(
          409,
          'Environment still contains resources; move or delete them first',
          'OF_ENVIRONMENT_NOT_EMPTY'
        )
      await client.query('begin')
      try {
        // Same lifecycle split as project deletion: tombstoned containers may
        // outlive their network environment for tombstone/volume-backup
        // retention, while live resources were rejected by the count above.
        await client.query(
          `update plane_containers set environment_id=null
            where environment_id=$1 and deleted_at is not null`,
          [found.environmentId]
        )
        await client.query('delete from plane_project_environments where environment_id=$1', [
          found.environmentId,
        ])
        await projectAudit.write(
          client,
          {
            teamId: team,
            action: 'environment.delete',
            targetKind: 'environment',
            targetId: found.environmentId,
            detail: { project, name: env },
          },
          c
        )
        await client.query('commit')
      } catch (error) {
        await client.query('rollback').catch(() => {})
        throw error
      }
    })
    return c.json({ data: { deleted: true } })
  })

  app.get(`${envBase}/:env/graph` as const, async (c) => {
    const { teamId: team, project, env } = c.req.param()
    const found = await findEnvironment(deps, team, project, env)
    if (!found) throw new OfControlError(404, 'Environment not found', 'OF_ENVIRONMENT_NOT_FOUND')
    const { workers } = await environmentResources(deps, found.environmentId)
    const nodes: GraphNode[] = workers.map((w) => ({
      kind: 'worker',
      id: s(w.id),
      name: s(w.name),
      cellId: s(w.cluster_id),
      activeVersionId: w.active_version_id == null ? null : s(w.active_version_id),
    }))
    const byWorkerId = new Map(workers.map((w) => [s(w.id), s(w.name)]))
    const edges: GraphEdge[] = []
    for (const w of workers) {
      for (const b of (w.bindings as Array<Record<string, unknown>> | null) ?? []) {
        // Stored SERVICE bindings carry the callee worker id (team:name).
        if (b.type !== 'SERVICE') continue
        const target = typeof b.resourceId === 'string' ? b.resourceId : null
        if (target && byWorkerId.has(target))
          edges.push({
            from: `worker:${s(w.name)}`,
            to: `worker:${byWorkerId.get(target)!}`,
            kind: 'service',
            binding: s(b.name),
          })
      }
    }
    for (const contribute of graphContributors) {
      const extra = await contribute(deps, found.environmentId)
      nodes.push(...extra.nodes)
      edges.push(...extra.edges)
    }
    return c.json({
      data: {
        project,
        environment: env,
        environmentId: found.environmentId,
        egressMode: found.egressMode,
        nodes,
        edges,
      },
    })
  })
}
