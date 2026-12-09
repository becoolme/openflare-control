import type { Hono } from 'hono'
import { z } from 'zod'
import { type AdminDeps, parse, requireTeam, teamId } from './context.js'
import {
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
} from '../gitDeploymentModel.js'
import { previewGitAppBuild } from '../gitDetectionPreview.js'

export const gitDetectionPreviewQuery = z
  .object({
    installationId: z.string().regex(/^[0-9]{1,39}$/),
    repositoryOwner: z.string().max(39).refine(isValidGitHubOwner, 'invalid GitHub owner'),
    repositoryName: z
      .string()
      .max(100)
      .refine(isValidGitHubRepositoryName, 'invalid GitHub repository name'),
    branch: z.string().min(1).max(255).refine(isValidGitBranch, 'invalid git branch'),
    rootDirectory: z
      .string()
      .min(1)
      .max(1024)
      .refine(isValidRootDirectory, 'invalid root directory')
      .default('.'),
  })
  .strict()

/**
 * Detection preview for an existing GitHub App installation. The route is
 * team-scoped so the team must already use the installation through a
 * repository binding; a global installation id alone is not authorization.
 */
export function registerGitDetectionPreview(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/teams/:teamId/git-deploy/detection-preview', async (c) => {
    const team = parse(teamId, c.req.param('teamId'))
    const query = parse(gitDetectionPreviewQuery, c.req.query())
    await requireTeam(deps, team)
    const result = await previewGitAppBuild(
      deps.pool,
      team,
      {
        installationId: query.installationId,
        repositoryOwner: query.repositoryOwner,
        repositoryName: query.repositoryName,
        branch: query.branch,
        rootDirectory: query.rootDirectory,
      },
      deps.gitDetection
    )
    return c.json({ data: result })
  })
}
