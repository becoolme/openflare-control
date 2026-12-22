/**
 * App-target git source settings (docs/app-git-sources.md §4).
 *
 * An existing standalone app connects to a GitHub repository through an
 * App installation. The binding stores only the public source configuration;
 * sealed build variables stay on the container row and are reused by the
 * image build enqueue path. Disconnecting sets `status='DISABLED'` and leaves
 * the binding row, the container name, domains, variables, volumes and the
 * sealed build environment untouched.
 *
 * The binding schema and installation helpers live in `appGitBinding.ts` so
 * creating an app from GitHub in `standaloneContainers.ts` shares them.
 */
import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import type { AppBuildOverrides } from 'openflare-app-build'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { imageBuildsFeatureEnabled } from '../featureGates.js'
import { normalizeBuildOverrides } from './standaloneContainers.js'
import {
  appGitBindingInput,
  assertGitHubInstallationOwned,
  assertRepositoryInInstallationAccount,
  insertAppGitBinding,
  loadActiveGitHubInstallation,
  newAppGitBindingId,
  repositoryOf,
  type AppGitBindingInput,
} from './appGitBinding.js'
import { containerName } from '../containerSpec.js'
import {
  GIT_STALE_DEPLOYMENT_SQL,
  mapGitRepositoryBinding,
  normalizeRootDirectory,
  providerValue,
} from '../gitDeploymentModel.js'
import { redeployAppGitDeployment } from '../gitDeployments.js'
import { readBuildEnvironment, secretBuildVariableNames } from '../gitBuildEnvironment.js'
import { appGitScope } from './gitPreviews.js'
import {
  type AdminDeps,
  type Row,
  cellId,
  parse,
  readJson,
  readJsonOrEmpty,
  rows,
  s,
  teamId,
} from './context.js'
import { secretContexts } from '../secretContexts.js'
import { writeAudit } from './standaloneContainers.js'
import { verifyGitHubBindingRepository } from './githubBindingCheck.js'

export { appGitBindingInput }
export type { AppGitBindingInput }

const emptyBody = z.object({}).strict()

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

export function registerAppGitSources(app: Hono, deps: AdminDeps): void {
  const base = `${appGitScope}/binding`

  app.get(base, async (c) => {
    const params = appScope(c)
    const container = await loadAppContainer(deps, params)
    const binding = await loadAppBinding(deps, s(container.container_id))
    if (!binding) {
      throw new OfControlError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
    }
    // Match the redeploy predicate: only a commit recorded for the binding's
    // current repository, branch and installation/connection can be
    // redeployed, so an edited source must not surface the old repo's commit.
    const [latest] = await rows(
      deps,
      `select deployment_id, commit_sha from plane_git_deployments
        where target_type='app' and container_id=$1
          and lower(repo_owner)=lower($2)
          and lower(repo_name)=lower($3)
          and branch=$4
          and installation_id is not distinct from $5
          and provider=$6
          and connection_id is not distinct from $7
          and not ${GIT_STALE_DEPLOYMENT_SQL}
        order by created_at desc, deployment_id desc limit 1`,
      [
        s(container.container_id),
        binding.repo_owner,
        binding.repo_name,
        binding.branch,
        binding.installation_id ?? null,
        providerValue(binding.provider),
        binding.connection_id ?? null,
      ]
    )
    c.header('Cache-Control', 'no-store')
    return c.json({
      data: {
        binding: mapGitRepositoryBinding({
          ...binding,
          latest_deployment_id: latest?.deployment_id ?? null,
          latest_commit_sha: latest?.commit_sha ?? null,
        }),
      },
    })
  })

  app.put(base, async (c) => {
    const params = appScope(c)
    const body: AppGitBindingInput = parse(appGitBindingInput, await readJson(c, 16 * 1024))
    const repository = repositoryOf(body.repository)
    if (!imageBuildsFeatureEnabled(deps)) {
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
    const installation = await loadActiveGitHubInstallation(deps, body.installationId)
    await assertGitHubInstallationOwned(deps, params.team, installation)
    assertRepositoryInInstallationAccount(repository.owner, installation)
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

      const locked = await loadActiveGitHubInstallation(client, body.installationId, true)
      await assertGitHubInstallationOwned(client, params.team, locked)
      assertRepositoryInInstallationAccount(repository.owner, locked)

      const buildEnvironment = readBuildEnvironment(
        deps.secrets,
        s(container.build_environment),
        secretContexts.containerBuildEnvironment(containerId)
      )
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
      const saved = await insertAppGitBinding(client, {
        bindingId: newAppGitBindingId(),
        installationId: body.installationId,
        team: params.team,
        cell: params.cell,
        containerId,
        containerName: params.container,
        repository,
        branch: body.branch,
        rootDirectory: root,
        watchPaths: body.watchPaths,
        strategy: body.strategy,
        dockerfilePath,
        buildTarget: body.buildTarget ?? null,
        buildArgs: body.buildArgs,
        overrides,
      })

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
    if (!imageBuildsFeatureEnabled(deps)) {
      throw new OfControlError(
        409,
        'Image builds are disabled on this control plane',
        'OF_IMAGE_BUILDS_DISABLED'
      )
    }
    const container = await loadAppContainer(deps, params)
    const result = await redeployAppGitDeployment(
      deps.pool,
      s(container.container_id),
      {},
      deps.secrets
    )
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
