/** Read API for retained image-build stage logs (image build pipeline §9.4).
 *
 * These routes sit on the container read boundary: the deployment is resolved
 * only through the container named in the URL, so another team, cell or
 * container cannot read a build capture. The stored text is already redacted by
 * the trusted runner write path; this route never re-redacts or reveals the
 * context bytes. Stage rows are deleted with their build row, which follows the
 * build retention policy in §12.3.
 */
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { IMAGE_BUILD_STAGES } from '../imageBuilds.js'
import { type AdminDeps, iso, parse, rows, s } from './context.js'

const deploymentIdSchema = z.string().min(1).max(64)
const attemptSchema = z.number().int().positive().max(2_147_483_647)
const stageSchema = z.enum(IMAGE_BUILD_STAGES)
const columns =
  'attempt,stage,truncated,created_at as "createdAt",octet_length(stdout)+octet_length(stderr) as bytes'

const deploymentNotFound = () =>
  new OfControlError(404, 'Deployment not found', 'OF_DEPLOYMENT_NOT_FOUND')
const buildNotFound = () =>
  new OfControlError(404, 'Image build not found for this deployment', 'OF_BUILD_NOT_FOUND')

/** Resolve the deployment inside the (team, cell, container) boundary and
 * return its linked build id. A build id never crosses containers. */
async function deploymentBuild(
  deps: AdminDeps,
  params: Record<string, string | undefined>
): Promise<string> {
  const deploymentId = parse(deploymentIdSchema, params.deploymentId)
  const [deployment] = await rows(
    deps,
    `select d.build_id
       from plane_containers c
       join plane_container_deployments d on d.container_id=c.container_id
      where c.team_id=$1 and c.cluster_id=$2 and c.name=$3 and c.deleted_at is null
        and d.deployment_id=$4`,
    [params.teamId, params.cellId, params.name, deploymentId]
  )
  if (!deployment) throw deploymentNotFound()
  if (deployment.build_id == null) throw buildNotFound()
  return s(deployment.build_id)
}

export function registerContainerBuildLogs(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/logs'

  app.get(base, async (c) => {
    const buildId = await deploymentBuild(deps, c.req.param())
    const logs = await rows(
      deps,
      `select ${columns} from plane_build_stage_logs
        where build_id=$1 order by attempt,created_at,stage`,
      [buildId]
    )
    return c.json({
      data: {
        logs: logs.map((log) => ({
          attempt: Number(log.attempt),
          stage: s(log.stage),
          truncated: log.truncated === true,
          bytes: Number(log.bytes),
          createdAt: iso(log.createdAt),
        })),
      },
    })
  })

  app.get(base + '/:attempt/:stage', async (c) => {
    const buildId = await deploymentBuild(deps, c.req.param())
    const attempt = parse(attemptSchema, Number(c.req.param('attempt')))
    const stage = parse(stageSchema, c.req.param('stage'))
    const [log] = await rows(
      deps,
      `select ${columns},stdout,stderr from plane_build_stage_logs
        where build_id=$1 and attempt=$2 and stage=$3`,
      [buildId, attempt, stage]
    )
    if (!log) {
      throw new OfControlError(404, 'Stage log not available', 'OF_BUILD_STAGE_LOG_NOT_FOUND')
    }
    return c.json({
      data: {
        log: {
          attempt: Number(log.attempt),
          stage: s(log.stage),
          truncated: log.truncated === true,
          bytes: Number(log.bytes),
          createdAt: iso(log.createdAt),
          stdout: s(log.stdout),
          stderr: s(log.stderr),
        },
      },
    })
  })
}
