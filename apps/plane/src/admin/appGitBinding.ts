/**
 * Shared app-target GitHub binding schema and persistence helpers
 * (docs/app-git-sources.md §4).
 *
 * One binding shape serves both entry points that create it: connecting an
 * existing app (`PUT .../containers/{name}/git-deploy/binding` in
 * `appGitSources.ts`) and creating a new app from a GitHub repository
 * (`POST .../containers` with a `github` source in
 * `standaloneContainers.ts`). Keeping the schema and the installation
 * ownership checks here means the two routes cannot drift apart.
 */
import { randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { AppBuildOverrides } from 'openflare-app-build'
import { z } from 'zod'
import { isValidChangedFilesWatchPath, OfControlError } from 'openflare-control'
import {
  appBuildOverridesSchema,
  appBuildStrategyPreferenceSchema,
  containerBuildArgs,
  containerDockerfilePath,
} from '../appBuildSchemas.js'
import {
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
} from '../gitDeploymentModel.js'
import { type AdminDeps, type Row, isUniqueViolation, rows, s } from './context.js'

const installationId = z.string().regex(/^[0-9]{1,39}$/)
const branch = z.string().refine(isValidGitBranch)
const rootDirectory = z.string().refine(isValidRootDirectory).default('.')
const watchPaths = z
  .array(z.string().refine(isValidChangedFilesWatchPath))
  .max(20)
  .refine((paths) => new Set(paths).size === paths.length, 'watch paths must be unique')
  .default([])
const buildTarget = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)

const appGitBindingFields = {
  installationId,
  repository: z.string().min(3).max(140),
  branch,
  rootDirectory,
  watchPaths,
  strategy: appBuildStrategyPreferenceSchema.default('auto'),
  dockerfilePath: containerDockerfilePath.optional(),
  buildTarget: buildTarget.optional(),
  buildArgs: containerBuildArgs.default({}),
  overrides: appBuildOverridesSchema.optional(),
}

/**
 * Connect or update one app binding. `target` is the build target stage in the
 * public deployment-source schema; here it is called `buildTarget` because the
 * binding already exposes a normalized `target` object (`{type,id,name}`).
 */
export const appGitBindingInput = z.object(appGitBindingFields).strict()
export type AppGitBindingInput = z.infer<typeof appGitBindingInput>

/**
 * The GitHub source accepted when creating a container: the binding settings
 * plus an optional exact `commitSha` (the branch head selected from the
 * provider catalog). Without one, the plane resolves the branch head through
 * the GitHub API at create time and enqueues that exact commit.
 */
export const containerGitHubSourceInput = z
  .object({
    ...appGitBindingFields,
    commitSha: z
      .string()
      .regex(/^(?!0{40}$)[0-9a-f]{40}$/)
      .optional()
      .describe(
        'Exact branch-head commit to build first, as reported by the provider catalog. ' +
          'Omit to resolve the current branch head at create time.'
      ),
  })
  .strict()
export type ContainerGitHubSourceInput = z.infer<typeof containerGitHubSourceInput>

export function repositoryOf(repository: string): { owner: string; name: string } {
  const index = repository.lastIndexOf('/')
  const owner = index > 0 ? repository.slice(0, index) : ''
  const name = index > 0 ? repository.slice(index + 1) : ''
  if (!isValidGitHubOwner(owner) || !isValidGitHubRepositoryName(name)) {
    throw new OfControlError(400, 'Invalid request: repository')
  }
  return { owner, name }
}

/**
 * Installations are installation-wide credentials, so an arbitrary numeric id
 * is not team authorization. A team may keep using an installation it already
 * binds; the first team to bind an installation claims it, and another team is
 * then refused. The advisory lock makes that first claim atomic.
 */
export async function assertGitHubInstallationOwned(
  db: AdminDeps | PoolClient,
  team: string,
  installation: Row
): Promise<void> {
  const [otherTeam] = await rows(
    db,
    `select team_id from plane_git_repositories where installation_id=$1 and team_id<>$2 limit 1`,
    [s(installation.installation_id), team]
  )
  if (!otherTeam) return
  const [ownTeam] = await rows(
    db,
    `select 1 from plane_git_repositories where installation_id=$1 and team_id=$2 limit 1`,
    [s(installation.installation_id), team]
  )
  if (ownTeam) return
  throw new OfControlError(
    403,
    'GitHub installation is not owned by this team',
    'OF_GIT_INSTALLATION_NOT_OWNED'
  )
}

export async function loadActiveGitHubInstallation(
  db: AdminDeps | PoolClient,
  id: string,
  lock = false
): Promise<Row> {
  const [installation] = await rows(
    db,
    `select installation_id, account_login, status, app_id, private_key_secret_ref
       from plane_github_installations
      where installation_id=$1${lock ? '\n      for update' : ''}`,
    [id]
  )
  if (!installation) {
    throw new OfControlError(
      404,
      'GitHub installation not found',
      'OF_GITHUB_INSTALLATION_NOT_FOUND'
    )
  }
  if (s(installation.status) !== 'ACTIVE') {
    throw new OfControlError(
      409,
      'GitHub installation is not active',
      'OF_GITHUB_INSTALLATION_INACTIVE'
    )
  }
  return installation
}

export function assertRepositoryInInstallationAccount(owner: string, installation: Row): void {
  if (owner.toLowerCase() !== s(installation.account_login).toLowerCase()) {
    throw new OfControlError(
      403,
      'GitHub repository is outside the installation account',
      'OF_GIT_REPOSITORY_NOT_OWNED'
    )
  }
}

export function newAppGitBindingId(): string {
  return `gb${randomBytes(12).toString('hex')}`
}

export interface InsertAppGitBindingInput {
  bindingId: string
  installationId: string
  team: string
  cell: string
  containerId: string
  containerName: string
  repository: { owner: string; name: string }
  branch: string
  rootDirectory: string
  watchPaths: string[]
  strategy: string
  dockerfilePath: string
  buildTarget: string | null
  buildArgs: Record<string, string>
  overrides: AppBuildOverrides
}

/**
 * Insert the app binding row, or replace the settings of the container's
 * existing row (the reconnect path). Runs inside the caller's transaction; a
 * source-root uniqueness violation becomes `409 OF_GIT_BINDING_CONFLICT`.
 */
export async function insertAppGitBinding(
  client: PoolClient,
  input: InsertAppGitBindingInput
): Promise<Row> {
  try {
    const result = await client.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, team_id, cell_id, target_type,
          container_id, container_name, repo_owner, repo_name, branch,
          root_directory, watch_paths, strategy_preference, dockerfile_path,
          build_target, build_args, build_overrides, status, provider)
       values ($1,$2,$3,$4,'app',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'ACTIVE','github')
       on conflict (container_id) do update set
         installation_id=excluded.installation_id,
         connection_id=null,
         provider='github',
         repo_owner=excluded.repo_owner,
         repo_name=excluded.repo_name,
         branch=excluded.branch,
         root_directory=excluded.root_directory,
         watch_paths=excluded.watch_paths,
         strategy_preference=excluded.strategy_preference,
         dockerfile_path=excluded.dockerfile_path,
         build_target=excluded.build_target,
         build_args=excluded.build_args,
         build_overrides=excluded.build_overrides,
         status='ACTIVE',
         updated_at=now()
       returning *`,
      [
        input.bindingId,
        input.installationId,
        input.team,
        input.cell,
        input.containerId,
        input.containerName,
        input.repository.owner,
        input.repository.name,
        input.branch,
        input.rootDirectory,
        input.watchPaths,
        input.strategy,
        input.dockerfilePath,
        input.buildTarget,
        JSON.stringify(input.buildArgs),
        JSON.stringify(input.overrides),
      ]
    )
    return result.rows[0] as Row
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new OfControlError(
        409,
        'repository branch is already bound at this root directory',
        'OF_GIT_BINDING_CONFLICT'
      )
    }
    throw error
  }
}
