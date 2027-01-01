import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, rows, workerId } from './context.js'
import { resolveBindingSizes } from './bindingSizes.js'

/**
 * Storage sizes for the bindings shown by the Worker Bindings tab. Kept off
 * the Worker detail response so other tabs never pay for the lookups, and
 * separate from the version snapshot because sizes change independently of a
 * deployed binding.
 */
export function registerBindingSizes(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/bindings/sizes', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const [worker] = await rows(
      deps,
      'select active_version_id from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')

    // Match the Bindings tab: the active version, or the newest version
    // when the Worker has not been activated yet.
    let versionId = (worker.active_version_id as string | null) ?? null
    if (!versionId) {
      const [latest] = await deps.store.listVersions(id, { limit: 1 })
      versionId = latest?.versionId ?? null
    }
    const version = versionId ? await deps.store.getVersionByVersionId(id, versionId) : null
    if (!version) return c.json({ data: { versionId: null, sizes: {} } })

    const sizes = await resolveBindingSizes(deps.pool, {
      cell,
      team,
      workerId: id,
      bindings: version.bindings ?? [],
    })
    return c.json({
      data: {
        versionId,
        sizes: Object.fromEntries(
          Object.entries(sizes).map(([binding, size]) => [
            binding,
            {
              bytes: size.bytes,
              sampledAt:
                size.sampledAtMs === null ? null : new Date(size.sampledAtMs).toISOString(),
            },
          ])
        ),
      },
    })
  })
}
