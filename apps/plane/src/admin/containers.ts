import type { Hono } from 'hono'
import type { OfContainerView } from 'openflare-control'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, rows } from './context.js'
import { containerRuntimeOf } from '../containerStatus.js'

/** Public projection of a container declaration. Registry credential refs are
 * names of plane-held secrets: only their presence is exposed. */
function view(container: OfContainerView) {
  return {
    className: container.className,
    schedulingPolicy: container.schedulingPolicy,
    image: container.imageName ?? null,
    registryCredential: !!container.imageCredentialRef,
    namedImages: (container.namedImages ?? []).map((image) => ({
      name: image.name,
      image: image.image,
      registryCredential: !!image.credentialRef,
    })),
    instance: container.instance ?? null,
    maxInstances: container.maxInstances ?? null,
  }
}

const iso = (value: unknown) =>
  value instanceof Date ? value.toISOString() : value == null ? null : String(value)

/** One row per container-enabled DO class on a worker's ACTIVE version.
 * Declarations are version-scoped, so a worker that rolls back to a
 * container-free version drops out of the list. Live instance counts are not
 * reported to the plane yet, so `instances` is always null for now. */
export function registerContainers(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/containers', async (c) => {
    const cell = c.req.param('cellId')
    const team = c.req.query('teamId') ?? null
    const kind = c.req.query('kind') ?? null
    if (kind !== null && kind !== 'worker' && kind !== 'standalone')
      throw new OfControlError(400, 'Invalid request: kind')
    const list =
      kind === 'standalone'
        ? []
        : await rows(
            deps,
            `select w.id, w.team_id, w.name, w.active_version_id, v.row->'containers' as containers,
                    p.name as project_name, e.name as environment_name
               from plane_workers w
               join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
               left join plane_project_environments e on e.environment_id=w.environment_id
               left join plane_projects p on p.project_id=e.project_id
              where w.cluster_id=$1 and ($2::text is null or w.team_id=$2)
                and jsonb_typeof(v.row->'containers')='array'
                and jsonb_array_length(v.row->'containers')>0
              order by w.team_id, w.name`,
            [cell, team]
          )
    const workerBacked = list.flatMap((worker) =>
      ((worker.containers as OfContainerView[] | null) ?? []).map((container) => ({
        kind: 'worker' as const,
        name: container.className,
        status: 'ACTIVE',
        hostnames: [] as Array<{ hostname: string; portName: string; status: string }>,
        projectName: worker.project_name == null ? null : String(worker.project_name),
        environmentName: worker.environment_name == null ? null : String(worker.environment_name),
        ...view(container),
        workerId: String(worker.id),
        workerName: String(worker.name),
        teamId: String(worker.team_id),
        versionId: String(worker.active_version_id),
        instances: null,
      }))
    )
    const standalone =
      kind === 'worker'
        ? []
        : await rows(
            deps,
            `select c.container_id, c.team_id, c.name, c.status, c.updated_at, d.spec,
                    m.stack_id, m.service_key, m.primary_service, st.source as stack_source,
                    p.name as project_name, e.name as environment_name,
                    coalesce((select jsonb_agg(jsonb_build_object('hostname', h.hostname,
                                'portName', h.container_port, 'status', h.status) order by h.hostname)
                                from plane_hostnames h where h.container_id=c.container_id),
                             '[]'::jsonb) as hostnames
               from plane_containers c
               left join plane_container_stack_members m on m.container_id=c.container_id
               left join plane_container_stacks st on st.stack_id=m.stack_id
               left join plane_container_deployments d on d.deployment_id=c.active_deployment_id
               join plane_project_environments e on e.environment_id=c.environment_id
               join plane_projects p on p.project_id=e.project_id
              where c.cluster_id=$1 and ($2::text is null or c.team_id=$2) and c.deleted_at is null
              order by c.team_id, c.name`,
            [cell, team]
          )
    const runtime = await containerRuntimeOf(
      deps,
      standalone.map((r) => String(r.container_id))
    )
    const sourceRows = standalone.length
      ? await rows(
          deps,
          `select container_id, repo_owner, repo_name, branch, status
             from plane_git_repositories
            where target_type='app' and container_id = any($1::text[])`,
          [standalone.map((r) => String(r.container_id))]
        )
      : []
    const gitSources = new Map(sourceRows.map((source) => [String(source.container_id), source]))
    const containers = [
      ...workerBacked,
      ...standalone.map((r) => {
        const spec = r.spec as { image?: string; imageRef?: string } | null
        const source = gitSources.get(String(r.container_id))
        return {
          kind: 'standalone' as const,
          containerId: String(r.container_id),
          name: String(r.name),
          teamId: String(r.team_id),
          image: spec?.imageRef ?? spec?.image ?? null,
          status: String(r.status),
          hostnames: r.hostnames as Array<{ hostname: string; portName: string; status: string }>,
          projectName: String(r.project_name),
          environmentName: String(r.environment_name),
          stack:
            r.stack_id == null
              ? null
              : {
                  id: String(r.stack_id),
                  source: String(r.stack_source),
                  serviceKey: String(r.service_key),
                  primary: r.primary_service === true,
                },
          runtime: runtime.get(String(r.container_id)) ?? null,
          updatedAt: iso(r.updated_at),
          /** Continuous source intent; null when the app runs a manual image. */
          git: source
            ? {
                repository: `${String(source.repo_owner)}/${String(source.repo_name)}`,
                branch: String(source.branch),
                status: String(source.status),
              }
            : null,
        }
      }),
    ]
    return c.json({ data: { containers } })
  })

  /** Detail for one container class. `workerId` (team:name) disambiguates when
   * several workers on the cell declare the same class name. Includes the
   * declaring DO class and the recent version history of the declaration. */
  app.get('/api/v1/cells/:cellId/containers/:className', async (c) => {
    const cell = c.req.param('cellId')
    const className = c.req.param('className')
    const workerId = c.req.query('workerId') ?? null
    const matches = await rows(
      deps,
      `select w.id, w.team_id, w.name, w.active_version_id, v.created_at, d.enable_sql,
              (select x from jsonb_array_elements(v.row->'containers') x
                where x->>'className'=$2 limit 1) as container
         from plane_workers w
         join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
         left join plane_do_classes d on d.worker_id=w.id and d.class_name=$2
        where w.cluster_id=$1 and ($3::text is null or w.id=$3)
          and jsonb_typeof(v.row->'containers')='array'
          and exists (select 1 from jsonb_array_elements(v.row->'containers') x
                       where x->>'className'=$2)
        order by w.id`,
      [cell, className, workerId]
    )
    if (matches.length === 0) throw new OfControlError(404, 'Container not found')
    if (matches.length > 1)
      throw new OfControlError(
        409,
        `Container class ${className} is declared by several workers; pass ?workerId=`
      )
    const [worker] = matches as [Record<string, unknown>]
    const history = await rows(
      deps,
      `select v.version_id, v.status, v.created_at,
              (select x from jsonb_array_elements(
                 case when jsonb_typeof(v.row->'containers')='array' then v.row->'containers'
                      else '[]'::jsonb end) x
                where x->>'className'=$2 limit 1) as container
         from plane_versions v
        where v.worker_id=$1
        order by v.created_at desc, v.version_id desc
        limit 20`,
      [worker.id, className]
    )
    return c.json({
      data: {
        container: {
          ...view(worker.container as OfContainerView),
          workerId: String(worker.id),
          workerName: String(worker.name),
          teamId: String(worker.team_id),
          versionId: String(worker.active_version_id),
          activatedVersionCreatedAt: iso(worker.created_at),
          instances: null,
        },
        durableObjectClass: {
          className,
          enableSql: worker.enable_sql == null ? null : Boolean(worker.enable_sql),
        },
        history: history.map((version) => ({
          versionId: String(version.version_id),
          status: String(version.status),
          active: version.version_id === worker.active_version_id,
          createdAt: iso(version.created_at),
          container: version.container ? view(version.container as OfContainerView) : null,
        })),
      },
    })
  })
}
