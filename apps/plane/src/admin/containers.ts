import type { Hono } from 'hono'
import type { VrtContainerView } from 'openflare-control'
import { type AdminDeps, rows } from './context.js'

/** One row per container-enabled DO class on a worker's ACTIVE version.
 * Declarations are version-scoped, so a worker that rolls back to a
 * container-free version drops out of the list. Live instance counts are not
 * reported to the plane yet, so `instances` is always null for now. */
export function registerContainers(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/containers', async (c) => {
    const cell = c.req.param('cellId')
    const team = c.req.query('teamId') ?? null
    const list = await rows(
      deps,
      `select w.id, w.team_id, w.name, w.active_version_id, v.row->'containers' as containers
         from plane_workers w
         join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
        where w.cluster_id=$1 and ($2::text is null or w.team_id=$2)
          and jsonb_typeof(v.row->'containers')='array'
          and jsonb_array_length(v.row->'containers')>0
        order by w.team_id, w.name`,
      [cell, team]
    )
    const containers = list.flatMap((worker) =>
      ((worker.containers as VrtContainerView[] | null) ?? []).map((container) => ({
        className: container.className,
        workerId: String(worker.id),
        workerName: String(worker.name),
        teamId: String(worker.team_id),
        versionId: String(worker.active_version_id),
        schedulingPolicy: container.schedulingPolicy,
        image: container.imageName ?? null,
        namedImages: (container.namedImages ?? []).map((image) => ({
          name: image.name,
          image: image.image,
        })),
        instance: container.instance ?? null,
        maxInstances: container.maxInstances ?? null,
        instances: null,
      }))
    )
    return c.json({ data: { containers } })
  })
}
