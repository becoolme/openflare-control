/**
 * App-target git source settings (docs/app-git-sources.md §4).
 *
 * An existing standalone app connects to a GitHub repository through an
 * App installation. The binding stores only the public source configuration;
 * sealed build variables stay on the container row and are reused by the
 * image build enqueue path. Disconnecting sets `status='DISABLED'` and leaves
 * the binding row, the container name, domains, variables, volumes and the
 * sealed build environment untouched.
 */
import type { Hono } from 'hono'
import { randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { AppBuildOverrides } from 'openflare-app-build'
import { z } from 'zod'
import { isValidChangedFilesWatchPath, OfControlError } from 'openflare-control'
import { appBuildOverridesSchema, appBuildStrategyPreferenceSchema } from '../appBuildSchemas.js'
import {
  containerBuildArgs,
  containerDockerfilePath,
  normalizeBuildOverrides,
} from './standaloneContainers.js'
import { containerName } from '../containerSpec.js'
import {
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  mapGitRepositoryBinding,
  normalizeRootDirectory,
} from '../gitDeploymentModel.js'
import { redeployAppGitDeployment } from '../gitDeployments.js'
import { readBuildEnvironment, secretBuildVariableNames } from '../gitBuildEnvironment.js'
import { appGitScope } from './gitPreviews.js'
import {
  type AdminDeps,
  type Row,
  cellId,
  isUniqueViolation,
  parse,
  readJson,
  readJsonOrEmpty,
  rows,
  s,
  teamId,
} from './context.js'
import { writeAudit } from './standaloneContainers.js'
import { verifyGitHubBindingRepository } from './githubBindingCheck.js'

const installationId = z.string().regex(/^[0-9]{1,39}$/)
const branch = z.string().refine(isValidGitBranch)
const rootDirectory = z.string().refine(isValidRootDirectory).default('.')
const watchPaths = z
  .array(z.string().refine(isValidChangedFilesWatchPath))
  .max(20)
  .refine((paths) => new Set(paths).size === paths.length, 'watch paths must be unique')
  .default([])
const buildTarget = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
const emptyBody = z.object({}).strict()

/**
 * Connect or update one app binding. `target` is the build target stage in the
 * public deployment-source schema; here it is called `buildTarget` because the
 * binding already exposes a normalized `target` object (`{type,id,name}`).
 */
export const appGitBindingInput = z
  .object({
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
  })
  .strict()
export type AppGitBindingInput = z.infer<typeof appGitBindingInput>

function repositoryOf(body: AppGitBindingInput): { owner: string; name: string } {
  const index = body.repository.lastIndexOf('/')
  const owner = index > 0 ? body.repository.slice(0, index) : ''
  const name = index > 0 ? body.repository.slice(index + 1) : ''
  if (!isValidGitHubOwner(owner) || !isValidGitHubRepositoryName(name)) {
    throw new OfControlError(400, 'Invalid request: repository')
  }
  return { owner, name }
}

function appScope(c: { req: { param: (name: string) => string | undefined } }): {
  cell: string
  team: string
  container: string
} {
  return {
    cell: parse(cellId, c.req.param('cellId')),
    team: parse(teamId, c.req.param('teamId')),
    container: parse(containerName, c.req.param('name')),
  }
}

async function loadAppContainer(
  deps: AdminDeps | PoolClient,
  params: { cell: string; team: string; container: string },
  lock = false
): Promise<Row> {
  const [row] = await rows(
    deps,
    `select container_id, build_environment
       from plane_containers
      where cluster_id=$1 and team_id=$2 and name=$3 and deleted_at is null
      ${lock ? 'for update' : ''}`,
    [params.cell, params.team, params.container]
  )
  if (!row) throw new OfControlError(404, 'Container not found', 'OF_CONTAINER_NOT_FOUND')
  return row
}

async function loadAppBinding(
  db: AdminDeps | PoolClient,
  containerId: string,
  lock = false
): Promise<Row | undefined> {
  const [row] = await rows(
    db,
    `select b.*
       from plane_git_repositories b
      where b.target_type='app' and b.container_id=$1
      ${lock ? 'for update' : ''}`,
    [containerId]
  )
  return row
}

/**
 * Installations are installation-wide credentials, so an arbitrary numeric id
 * is not team authorization. A team may keep using an installation it already
 * binds; the first team to bind an installation claims it, and another team is
 * then refused. The advisory lock makes that first claim atomic.
 */
async function assertInstallationOwned(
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

async function loadActiveInstallation(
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

function assertRepositoryInInstallationAccount(
  repository: { owner: string },
  installation: Row
): void {
  if (repository.owner.toLowerCase() !== s(installation.account_login).toLowerCase()) {
    throw new OfControlError(
      403,
      'GitHub repository is outside the installation account',
      'OF_GIT_REPOSITORY_NOT_OWNED'
    )
  }
}

export function registerAppGitSources(app: Hono, deps: AdminDeps): void {
  const base = `${appGitScope}/binding`

  app.get(base, async (c) => {
    const params = appScope(c)
    const container = await loadAppContainer(deps, params)
    const binding = await loadAppBinding(deps, s(container.container_id))
    if (!binding) {
      throw new OfControlError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
    }
    c.header('Cache-Control', 'no-store')
    return c.json({ data: { binding: mapGitRepositoryBinding(binding) } })
  })

  app.put(base, async (c) => {
    const params = appScope(c)
    const body = parse(appGitBindingInput, await readJson(c, 16 * 1024))
    const repository = repositoryOf(body)
    if (deps.imageBuilds?.enabled !== true) {
      throw new OfControlError(
        409,
        'Image builds are disabled on this control plane',
        'OF_IMAGE_BUILDS_DISABLED'
      )
    }
    const overrides = normalizeBuildOverrides((body.overrides ?? null) as AppBuildOverrides | null)
    const root = normalizeRootDirectory(body.rootDirectory)
    const dockerfilePath = body.dockerfilePath ?? `${root === '.' ? '' : `${root}/`}Dockerfile`

    // Ask GitHub about the repository and branch before taking a pooled client
    // or the installation advisory lock. The local checks run first so GitHub is
    // never asked about an installation this team cannot use; the transaction
    // below repeats them under lock.
    await loadAppContainer(deps, params)
    const installation = await loadActiveInstallation(deps, body.installationId)
    await assertInstallationOwned(deps, params.team, installation)
    assertRepositoryInInstallationAccount(repository, installation)
    await verifyGitHubBindingRepository(deps, {
      installationId: body.installationId,
      appId: s(installation.app_id),
      privateKeySecretRef: s(installation.private_key_secret_ref),
      owner: repository.owner,
      name: repository.name,
      branch: body.branch,
    })

    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Serialize the first-use claim of an installation across teams.
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [
        `plane-git-installation:${body.installationId}`,
      ])
      const container = await loadAppContainer(client, params, true)
      const containerId = s(container.container_id)

      const locked = await loadActiveInstallation(client, body.installationId, true)
      await assertInstallationOwned(client, params.team, locked)
      assertRepositoryInInstallationAccount(repository, locked)

      const buildEnvironment = readBuildEnvironment(deps.secrets, s(container.build_environment))
      const secretNames = secretBuildVariableNames(buildEnvironment)
      const collision = Object.keys(body.buildArgs ?? {}).find((name) => secretNames.has(name))
      if (collision) {
        throw new OfControlError(
          400,
          `Build argument ${collision} collides with a sealed build secret name`,
          'OF_BUILD_ARG_SECRET_COLLISION'
        )
      }

      const existing = await loadAppBinding(client, containerId, true)
      let saved: Row
      try {
        saved = (
          await client.query(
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
              newBindingId(),
              body.installationId,
              params.team,
              params.cell,
              containerId,
              params.container,
              repository.owner,
              repository.name,
              body.branch,
              root,
              body.watchPaths,
              body.strategy,
              dockerfilePath,
              body.buildTarget ?? null,
              JSON.stringify(body.buildArgs),
              JSON.stringify(overrides),
            ]
          )
        ).rows[0] as Row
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

      await writeAudit(client, c, {
        teamId: params.team,
        action: 'container.git.bind',
        targetKind: 'container',
        targetId: containerId,
        detail: {
          containerName: params.container,
          provider: 'github',
          installationId: body.installationId,
          repository: `${repository.owner}/${repository.name}`,
          branch: body.branch,
          rootDirectory: root,
          strategy: body.strategy,
          watchPathCount: body.watchPaths.length,
          reactivated: existing !== undefined && s(existing.status) === 'DISABLED',
        },
      })
      await client.query('commit')
      return c.json(
        { data: { binding: mapGitRepositoryBinding(saved) } },
        existing === undefined ? 201 : 200
      )
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  })

  /**
   * Rebuild the newest commit already recorded for the binding. The digest
   * rollback path stays separate and never rebuilds. Image builds must be
   * enabled because this queues a source job whose only outcome is a build.
   */
  app.post(`${appGitScope}/redeploy`, async (c) => {
    const params = appScope(c)
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    if (deps.imageBuilds?.enabled !== true) {
      throw new OfControlError(
        409,
        'Image builds are disabled on this control plane',
        'OF_IMAGE_BUILDS_DISABLED'
      )
    }
    const container = await loadAppContainer(deps, params)
    const result = await redeployAppGitDeployment(deps.pool, s(container.container_id))
    return c.json({ data: result }, 201)
  })

  app.delete(base, async (c) => {
    const params = appScope(c)
    parse(emptyBody, await readJsonOrEmpty(c, 1024))
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      const container = await loadAppContainer(client, params, true)
      const containerId = s(container.container_id)
      const existing = await loadAppBinding(client, containerId, true)
      if (!existing) {
        throw new OfControlError(
          404,
          'Git repository binding not found',
          'OF_GIT_BINDING_NOT_FOUND'
        )
      }
      const alreadyDisabled = s(existing.status) === 'DISABLED'
      let saved = existing
      if (!alreadyDisabled) {
        saved = (
          await client.query(
            `update plane_git_repositories
                set status='DISABLED', updated_at=now()
              where binding_id=$1
              returning *`,
            [s(existing.binding_id)]
          )
        ).rows[0] as Row
      }
      await writeAudit(client, c, {
        teamId: params.team,
        action: 'container.git.disable',
        targetKind: 'container',
        targetId: containerId,
        detail: {
          containerName: params.container,
          provider: 'github',
          repository: `${s(existing.repo_owner)}/${s(existing.repo_name)}`,
          branch: s(existing.branch),
          rootDirectory: s(existing.root_directory),
          alreadyDisabled,
        },
      })
      await client.query('commit')
      c.header('Cache-Control', 'no-store')
      return c.json({ data: { binding: mapGitRepositoryBinding(saved) } })
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  })
}

function newBindingId(): string {
  return `gb${randomBytes(12).toString('hex')}`
}
