/** Trusted-runner delivery API for the git commit-status outbox. */
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  claimNextGitCommitStatusDelivery,
  finishGitCommitStatusDelivery,
  mapGitCommitStatus,
  summarizeGitCommitStatuses,
  type GitCommitStatusDto,
  type GitCommitStatusSummary,
} from '../gitCommitStatuses.js'
import { isGitProviderId } from '../gitProviders/index.js'
import { type AdminDeps, parse, readJson, rows } from './context.js'

const runnerId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
const claimBody = z.object({ runnerId }).strict()
const resultBody = z
  .object({
    runnerId,
    claimId: z.string().regex(/^cl[a-z0-9]{32}$/),
    delivered: z.boolean(),
    error: z.string().max(1000).optional(),
    statusCode: z.number().int().min(0).max(599).optional(),
    permanent: z.boolean().optional(),
  })
  .strict()
const statusId = z.string().regex(/^cs[a-z0-9]{24}$/)

/** Comma-separated provider ids from the runner; unknown ids are ignored. */
function parseAdvertisedProviders(header: string | undefined): string[] {
  if (!header || header.length > 256) return []
  return header
    .split(',')
    .map((value) => value.trim())
    .filter((value) => isGitProviderId(value))
}

export interface GitCommitStatusDetail {
  commitStatuses: GitCommitStatusDto[]
  commitStatusSummary: GitCommitStatusSummary
}

/** Deployment-detail view: every delivery row for one job plus its counts. */
export async function readDeploymentCommitStatuses(
  deps: AdminDeps,
  deploymentId: string
): Promise<GitCommitStatusDetail> {
  const result = await rows(
    deps,
    `select * from plane_git_commit_statuses
      where deployment_id=$1 order by created_at asc, status_id asc`,
    [deploymentId]
  )
  const items = result.map(mapGitCommitStatus)
  return { commitStatuses: items, commitStatusSummary: summarizeGitCommitStatuses(items) }
}

/** Register the internal claim/result endpoints (runner-token middleware is
 *  already installed by the caller before these routes). */
export function registerGitCommitStatuses(app: Hono, deps: AdminDeps): void {
  app.post('/api/internal/git-deploy/commit-statuses/claim', async (c) => {
    const body = parse(claimBody, await readJson(c, 16 * 1024))
    const delivery = await claimNextGitCommitStatusDelivery(
      deps.pool,
      body.runnerId,
      parseAdvertisedProviders(c.req.header('x-openflare-git-providers')),
      { connectionCipher: deps.secrets }
    )
    return c.json({ data: { delivery } })
  })

  app.post('/api/internal/git-deploy/commit-statuses/:statusId/result', async (c) => {
    const id = parse(statusId, c.req.param('statusId'))
    const body = parse(resultBody, await readJson(c, 16 * 1024))
    const finished = await finishGitCommitStatusDelivery(
      deps.pool,
      id,
      body.claimId,
      body.runnerId,
      {
        delivered: body.delivered,
        error: body.error,
        statusCode: body.statusCode,
        permanent: body.permanent,
      }
    )
    if (finished.outcome === 'not_found') {
      throw new OfControlError(404, 'Commit status delivery not found', 'OF_GIT_STATUS_NOT_FOUND')
    }
    if (finished.outcome === 'rejected') {
      throw new OfControlError(
        409,
        `Commit status claim is no longer active (${finished.reason})`,
        'OF_GIT_STATUS_CLAIM_REJECTED'
      )
    }
    // A lost success response makes the runner replay its recorded result with
    // the same claim identity; report it without applying the outcome twice.
    return c.json({
      data: { status: finished.status, recorded: finished.recorded },
    })
  })
}
