import type { Context } from 'hono'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { auditHint } from '../audit.js'
import {
  DEFAULT_VERSION_PREVIEW_TTL_SECONDS,
  MAX_VERSION_PREVIEW_TTL_SECONDS,
  MIN_VERSION_PREVIEW_TTL_SECONDS,
  VERSION_PREVIEW_LIVE_SQL,
  createVersionPreview,
  mapVersionPreview,
  previewAccessUrl,
  teardownVersionPreviews,
} from '../versionPreviews.js'
import { assertNotSystemWorker } from './workerGuards.js'
import { actorOf } from './standaloneContainers.js'
import {
  type AdminDeps,
  cellId,
  parse,
  readJsonOrEmpty,
  resourceId,
  rows,
  teamId,
  workerName,
} from './context.js'
import { sqlFragment } from '../sqlFragment.js'

export const versionPreviewCreateInput = z
  .object({
    ttlSeconds: z
      .number()
      .int()
      .min(MIN_VERSION_PREVIEW_TTL_SECONDS)
      .max(MAX_VERSION_PREVIEW_TTL_SECONDS)
      .optional(),
    accessMode: z
      .enum(['TOKEN', 'PUBLIC'])
      .optional()
      .describe(
        'TOKEN is the default and keeps the preview behind the preview token gate. PUBLIC makes the preview URL unauthenticated; because the preview runs with copied production secrets and shared bindings, PUBLIC requires confirmProductionExposure: true.'
      ),
    confirmProductionExposure: z
      .boolean()
      .optional()
      .describe(
        'Acknowledges that a PUBLIC saved-version preview is unauthenticated and runs with copied production secrets and shared bindings.'
      ),
  })
  .strict()

export const versionPreviewListQuery = z
  .object({
    state: z.enum(['live', 'all']).optional(),
    limit: z
      .string()
      .regex(/^[0-9]{1,3}$/)
      .optional(),
  })
  .strict()

const emptyBody = z.object({}).strict()

function scope(c: Context) {
  return {
    cell: parse(cellId, c.req.param('cellId')),
    team: parse(teamId, c.req.param('teamId')),
    worker: parse(workerName, c.req.param('name')),
  }
}

async function targetFor(deps: AdminDeps, params: { cell: string; team: string; worker: string }) {
  assertNotSystemWorker(params.worker)
  const id = `${params.team}:${params.worker}`
  const [worker] = await rows(
    deps,
    'select id from plane_workers where id=$1 and team_id=$2 and cluster_id=$3',
    [id, params.team, params.cell]
  )
  if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
  return { ...params, workerId: id }
}

const previewPath = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews'

/**
 * Saved-version preview management for one Worker. Authorization follows the
 * surrounding worker surface: reads need `workers:read` (or write), mutations
 * need `workers:write`; members and worker tokens are not on this allow-list.
 */
export function registerVersionPreviews(app: Hono, deps: AdminDeps): void {
  app.get(previewPath, async (c) => {
    const target = await targetFor(deps, scope(c))
    const query = parse(versionPreviewListQuery, c.req.query())
    const limit = Math.min(Math.max(Number(query.limit ?? '50'), 1), 200)
    const list = await rows(
      deps,
      `select * from plane_version_previews
        where base_worker_id=$1 ${query.state === 'live' ? `and status in ${VERSION_PREVIEW_LIVE_SQL}` : ''}
        order by (status in ${VERSION_PREVIEW_LIVE_SQL}) desc, updated_at desc, preview_id desc
        limit $2`,
      [target.workerId, limit]
    )
    return c.json({ data: { previews: list.map(mapVersionPreview) } })
  })

  app.post(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/preview',
    async (c) => {
      const target = await targetFor(deps, scope(c))
      const versionIdentifier = parse(z.string().min(1).max(128), c.req.param('versionId'))
      const body = parse(versionPreviewCreateInput, await readJsonOrEmpty(c, 1024))
      const ttlSeconds = body.ttlSeconds ?? DEFAULT_VERSION_PREVIEW_TTL_SECONDS
      const accessMode = body.accessMode ?? 'TOKEN'
      const previewDomain = deps.previewDomain ?? deps.defaultWorkerDomain
      const result = await createVersionPreview(deps, {
        cellId: target.cell,
        teamId: target.team,
        workerName: target.worker,
        versionIdentifier,
        ttlSeconds,
        accessMode,
        confirmProductionExposure: body.confirmProductionExposure,
        previewDomain,
        ...(deps.reservedWorkerLabels ? { reservedWorkerLabels: deps.reservedWorkerLabels } : {}),
        actorId: actorOf(c),
      })
      auditHint(c, {
        teamId: target.team,
        resourceKind: 'worker_version_preview',
        resourceId: result.preview.previewId,
        details: {
          workerId: target.workerId,
          versionId: result.preview.versionId,
          previewWorkerId: result.preview.previewWorkerId,
          hostname: result.preview.hostname,
          accessMode,
          ttlSeconds,
          created: result.created,
        },
      })
      return c.json({ data: { preview: result.preview } }, result.created ? 201 : 200)
    }
  )

  app.get(`${previewPath}/:previewId`, async (c) => {
    const target = await targetFor(deps, scope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    const [row] = await rows(
      deps,
      'select * from plane_version_previews where preview_id=$1 and base_worker_id=$2',
      [previewId, target.workerId]
    )
    if (!row) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    return c.json({ data: { preview: mapVersionPreview(row) } })
  })

  app.post(`${previewPath}/:previewId/link`, async (c) => {
    const target = await targetFor(deps, scope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const [row] = await rows(
      deps,
      'select * from plane_version_previews where preview_id=$1 and base_worker_id=$2',
      [previewId, target.workerId]
    )
    if (!row) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    const preview = mapVersionPreview(row)
    const accessUrl = previewAccessUrl(preview, row, deps.secrets)
    c.header('Cache-Control', 'no-store')
    return c.json({ data: { preview, accessUrl } })
  })

  app.delete(`${previewPath}/:previewId`, async (c) => {
    const target = await targetFor(deps, scope(c))
    const previewId = parse(resourceId, c.req.param('previewId'))
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const [existing] = await rows(
      deps,
      'select status from plane_version_previews where preview_id=$1 and base_worker_id=$2',
      [previewId, target.workerId]
    )
    if (!existing) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
    await deps.pool.query(
      `update plane_version_previews
          set status='TEARDOWN_PENDING', teardown_status='DELETED', updated_at=now()
        where preview_id=$1 and status in ${sqlFragment(VERSION_PREVIEW_LIVE_SQL)}
          and status<>'TEARDOWN_PENDING'`,
      [previewId]
    )
    await teardownVersionPreviews(deps, [previewId])
    const [row] = await rows(deps, 'select * from plane_version_previews where preview_id=$1', [
      previewId,
    ])
    auditHint(c, {
      teamId: target.team,
      resourceKind: 'worker_version_preview',
      resourceId: previewId,
      details: { workerId: target.workerId },
    })
    return c.json({ data: { preview: row ? mapVersionPreview(row) : null } })
  })
}
