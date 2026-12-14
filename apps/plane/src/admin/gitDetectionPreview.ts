import type { Hono } from 'hono'
import { z } from 'zod'
import { type AdminDeps, cellId, parse, requireTeam, teamId } from './context.js'
import { gitSourceDiscoveryScope } from './gitCatalog.js'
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

/** Query of the app source preview; the installation is a path parameter. */
export const appGitDetectionPreviewQuery = gitDetectionPreviewQuery.omit({ installationId: true })
const installationIdParam = z.string().regex(/^[0-9]{1,39}$/)

/**
 * Detection preview for an existing GitHub App installation. The route is
 * team-scoped so the team must already use the installation through a
 * repository binding; a global installation id alone is not authorization.
 *
 * The app GitHub import uses the member-scoped preview under the app source
 * discovery scope instead: it has the discovery routes' authorization
 * (`containers:write`, or a `deployer` member on a team that allows member
 * container deploys) and their first-team claim rule, so an installation the
 * picker offered can be previewed before the create claims it.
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
      {
        ...(deps.gitDetection ?? {}),
        secrets: deps.secrets,
      }
    )
    return c.json({ data: result })
  })

  app.get(
    `${gitSourceDiscoveryScope}/installations/:installationId/detection-preview`,
    async (c) => {
      parse(cellId, c.req.param('cellId'))
      const team = parse(teamId, c.req.param('teamId'))
      const installationId = parse(installationIdParam, c.req.param('installationId'))
      const query = parse(appGitDetectionPreviewQuery, c.req.query())
      await requireTeam(deps, team)
      const result = await previewGitAppBuild(
        deps.pool,
        team,
        {
          installationId,
          repositoryOwner: query.repositoryOwner,
          repositoryName: query.repositoryName,
          branch: query.branch,
          rootDirectory: query.rootDirectory,
        },
        {
          ...(deps.gitDetection ?? {}),
          secrets: deps.secrets,
        },
        'usable'
      )
      c.header('Cache-Control', 'no-store')
      return c.json({ data: result })
    }
  )
}
