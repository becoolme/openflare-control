/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in route tests */
/**
 * App-target GitHub source settings (issue #516): connect, read, replace and
 * disconnect one standalone app. The app configuration and sealed build
 * environment are not part of the binding and must survive the round-trip.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createGitHubBindingTestDeps } from './gitProviders/githubBindingTesting.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'app-git-source-admin-token-0123456789'
const CIPHER = createSecretsCipher('app-git-source-cipher-key-00000001')
const SECRET_VALUE = 'build-secret-value-never-returned'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

interface Fixture {
  cell: string
  team: string
  otherTeam: string
  container: string
  containerId: string
  otherContainer: string
  otherContainerId: string
  projectId: string
  environmentId: string
  installationId: string
  otherInstallationId: string
  scope: string
  otherScope: string
}

maybe('app GitHub source settings', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let disabledApp: ReturnType<typeof createApp>
  let fixture: Fixture
  const githubBinding = createGitHubBindingTestDeps()
  const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

  function makeApp(enabled: boolean) {
    return createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('app-git-source-signing-secret-00001'),
      secrets: CIPHER,
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      imageBuilds: { enabled },
      gitBinding: githubBinding.deps,
    })
  }

  async function api(
    target: ReturnType<typeof createApp>,
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body: any }> {
    const res = await target.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const connect = (body: unknown, target = app) =>
    api(target, 'PUT', fixture.scope + '/binding', body)
  const disconnect = (target = app) => api(target, 'DELETE', fixture.scope + '/binding')
  const read = (target = app) => api(target, 'GET', fixture.scope + '/binding')
  const redeploy = (target = app) => api(target, 'POST', fixture.scope + '/redeploy')

  const body = (overrides: Record<string, unknown> = {}) => ({
    installationId: fixture.installationId,
    repository: 'OpenFlare-Test/app-source',
    branch: 'main',
    rootDirectory: 'apps/web',
    watchPaths: ['packages/shared/**'],
    strategy: 'dockerfile',
    dockerfilePath: 'apps/web/Dockerfile',
    buildTarget: 'production',
    buildArgs: { NODE_ENV: 'production' },
    overrides: { framework: 'node', install: 'pnpm install', port: 8080 },
    ...overrides,
  })

  async function clearBinding(): Promise<void> {
    await pool.query('delete from plane_git_repositories where container_id=$1', [
      fixture.containerId,
    ])
  }

  /** Seed one recorded app source job for the active binding. */
  async function seedSourceJob(
    sha: string,
    options: {
      status?: string
      commitMessage?: string | null
      ageSeconds?: number
    } = {}
  ): Promise<string> {
    const [binding] = (
      await pool.query('select * from plane_git_repositories where container_id=$1', [
        fixture.containerId,
      ])
    ).rows
    expect(binding).toBeTruthy()
    const deploymentId = `gd${randomBytes(12).toString('hex')}`
    await pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id,
          team_id, cell_id, target_type, container_id, container_name,
          repo_owner, repo_name, branch, ref, commit_sha, commit_message,
          root_directory, dockerfile_path, status, metadata, created_at, lease_expires_at)
       values ($1,$2,$3,$4,$5,$6,'app',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'{}'::jsonb,
               now() - make_interval(secs => $18), now() + interval '10 minutes')`,
      [
        deploymentId,
        binding.binding_id,
        `delivery-${deploymentId}`,
        binding.installation_id,
        binding.team_id,
        binding.cell_id,
        binding.container_id,
        binding.container_name,
        binding.repo_owner,
        binding.repo_name,
        binding.branch,
        `refs/heads/${binding.branch}`,
        sha,
        options.commitMessage ?? null,
        binding.root_directory,
        binding.dockerfile_path,
        options.status ?? 'QUEUED',
        options.ageSeconds ?? 0,
      ]
    )
    return deploymentId
  }

  async function containerState(containerId = fixture.containerId) {
    const container = await pool.query(
      `select name, status, build_environment, build_env_revision
         from plane_containers where container_id=$1`,
      [containerId]
    )
    const secrets = await pool.query(
      'select key, value from plane_container_secrets where container_id=$1 order by key',
      [containerId]
    )
    const volumes = await pool.query(
      'select name, size_gb from plane_container_volumes where container_id=$1 order by name',
      [containerId]
    )
    return {
      container: container.rows[0],
      secrets: secrets.rows,
      volumes: volumes.rows,
    }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = makeApp(true)
    disabledApp = makeApp(false)

    const suffix = randomBytes(8).toString('hex')
    const cell = `ags${suffix}`
    const team = `ags-a-${suffix}`
    const otherTeam = `ags-b-${suffix}`
    const container = `web-${suffix}`
    const containerId = `ctr_${randomBytes(12).toString('hex')}`
    const otherContainer = `other-${suffix}`
    const otherContainerId = `ctr_${randomBytes(12).toString('hex')}`
    const projectId = `prj_${suffix}`
    const environmentId = `env_${suffix}`
    const installationId = String(8_000_000_000 + randomBytes(2).readUInt16BE(0))
    const otherInstallationId = String(8_100_000_000 + randomBytes(2).readUInt16BE(0))

    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [cell])
    for (const [id, name] of [
      [team, 'app git source a'],
      [otherTeam, 'app git source b'],
    ]) {
      await pool.query('insert into plane_teams (team_id, name) values ($1,$2)', [id, name])
    }
    await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$1)', [
      projectId,
      team,
    ])
    await pool.query(
      'insert into plane_project_environments (environment_id, project_id, name) values ($1,$2,$1)',
      [environmentId, projectId]
    )
    for (const [id, teamId, name] of [
      [containerId, team, container],
      [otherContainerId, otherTeam, otherContainer],
    ] as const) {
      await pool.query(
        `insert into plane_containers
           (container_id, team_id, cluster_id, environment_id, name, build_environment,
            build_env_revision)
         values ($1,$2,$3,$4,$5,$6,'revision-1')`,
        [
          id,
          teamId,
          cell,
          environmentId,
          name,
          CIPHER.encrypt(
            JSON.stringify([{ name: 'BUILD_TOKEN', secret: true, value: SECRET_VALUE }]),
            secretContexts.containerBuildEnvironment(id)
          ),
        ]
      )
      await pool.query(
        `insert into plane_container_secrets (container_id, key, value)
         values ($1,'RUNTIME_SECRET',$2)`,
        [
          id,
          CIPHER.encrypt(
            'runtime-secret-value',
            secretContexts.containerSecret(id, 'RUNTIME_SECRET')
          ),
        ]
      )
      await pool.query(
        `insert into plane_container_volumes (volume_id, container_id, team_id, cluster_id, name, size_gb)
         values ($1,$2,$3,$4,'data',1)`,
        [`vol_${randomBytes(12).toString('hex')}`, id, teamId, cell]
      )
    }
    for (const id of [installationId, otherInstallationId]) {
      await pool.query(
        `insert into plane_github_installations
           (installation_id, app_id, account_login, account_type,
            private_key_secret_ref, webhook_secret_ref)
         values ($1,'123456','OpenFlare-Test','Organization',
                 'env-file:GITHUB_APP_PRIVATE_KEY_FILE',
                 'env-file:GITHUB_WEBHOOK_SECRET_FILE')`,
        [id]
      )
    }
    // The second installation is already claimed by the other team.
    await pool.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, team_id, cell_id, target_type,
          container_id, container_name, repo_owner, repo_name, branch)
       values ($1,$2,$3,$4,'app',$5,$6,'OpenFlare-Test','claimed-repo','main')`,
      [
        `gb${randomBytes(12).toString('hex')}`,
        otherInstallationId,
        otherTeam,
        cell,
        otherContainerId,
        otherContainer,
      ]
    )

    fixture = {
      cell,
      team,
      otherTeam,
      container,
      containerId,
      otherContainer,
      otherContainerId,
      projectId,
      environmentId,
      installationId,
      otherInstallationId,
      scope: `/api/v1/cells/${cell}/teams/${team}/containers/${container}/git-deploy`,
      otherScope: `/api/v1/cells/${cell}/teams/${otherTeam}/containers/${otherContainer}/git-deploy`,
    }
  })

  beforeEach(async () => {
    githubBinding.setHandler()
    await pool.query('delete from plane_git_deployments where container_id=$1', [
      fixture.containerId,
    ])
    await clearBinding()
    await pool.query(
      `update plane_containers
          set build_environment=$2, build_env_revision='revision-1'
        where container_id=$1`,
      [
        fixture.containerId,
        CIPHER.encrypt(
          JSON.stringify([{ name: 'BUILD_TOKEN', secret: true, value: SECRET_VALUE }]),
          secretContexts.containerBuildEnvironment(fixture.containerId)
        ),
      ]
    )
  })

  afterAll(async () => {
    if (!fixture) {
      await pool.end()
      return
    }
    await pool.query('delete from plane_git_repositories where container_id in ($1,$2)', [
      fixture.containerId,
      fixture.otherContainerId,
    ])
    await pool.query('delete from plane_containers where container_id in ($1,$2)', [
      fixture.containerId,
      fixture.otherContainerId,
    ])
    await pool.query('delete from plane_github_installations where installation_id in ($1,$2)', [
      fixture.installationId,
      fixture.otherInstallationId,
    ])
    await pool.query('delete from plane_project_environments where environment_id=$1', [
      fixture.environmentId,
    ])
    await pool.query('delete from plane_projects where project_id=$1', [fixture.projectId])
    await pool.query('delete from plane_teams where team_id in ($1,$2)', [
      fixture.team,
      fixture.otherTeam,
    ])
    await pool.query('delete from plane_cells where cell_id=$1', [fixture.cell])
    await pool.end()
  })

  it('connects, reads and replaces an app binding without touching the app configuration', async () => {
    const before = await containerState()
    const created = await connect(body())
    expect(created.status).toBe(201)
    expect(created.body.data.binding).toMatchObject({
      provider: 'github',
      installationId: fixture.installationId,
      targetType: 'app',
      target: { type: 'app', id: fixture.containerId, name: fixture.container },
      containerId: fixture.containerId,
      containerName: fixture.container,
      repository: 'OpenFlare-Test/app-source',
      repositoryOwner: 'OpenFlare-Test',
      repositoryName: 'app-source',
      branch: 'main',
      rootDirectory: 'apps/web',
      watchPaths: ['packages/shared/**'],
      strategy: 'dockerfile',
      dockerfilePath: 'apps/web/Dockerfile',
      buildTarget: 'production',
      buildArgs: { NODE_ENV: 'production' },
      overrides: { framework: 'node', install: 'pnpm install', port: 8080 },
      installCommand: null,
      buildCommand: null,
      status: 'ACTIVE',
      workerId: null,
      workerName: null,
    })
    const bindingId = created.body.data.binding.bindingId

    const fetched = await read()
    expect(fetched.status).toBe(200)
    // The read also reports the newest recorded commit; none exists yet.
    expect(fetched.body.data.binding).toEqual({
      ...created.body.data.binding,
      latestDeploymentId: null,
      latestCommitSha: null,
    })

    const replaced = await connect(
      body({
        branch: 'release',
        strategy: 'auto',
        dockerfilePath: undefined,
        buildTarget: 'runtime',
        buildArgs: { NODE_ENV: 'staging' },
        overrides: undefined,
      })
    )
    expect(replaced.status).toBe(200)
    expect(replaced.body.data.binding.bindingId).toBe(bindingId)
    expect(replaced.body.data.binding).toMatchObject({
      branch: 'release',
      strategy: 'auto',
      dockerfilePath: 'apps/web/Dockerfile',
      buildTarget: 'runtime',
      buildArgs: { NODE_ENV: 'staging' },
      overrides: {},
    })

    expect(await containerState()).toEqual(before)
  })

  it('defaults the Dockerfile path from the root directory and stores public build args', async () => {
    const created = await connect(
      body({ rootDirectory: '.', dockerfilePath: undefined, buildArgs: { PUBLIC_HINT: 'yes' } })
    )
    expect(created.status).toBe(201)
    expect(created.body.data.binding.dockerfilePath).toBe('Dockerfile')
    expect(created.body.data.binding.buildArgs).toEqual({ PUBLIC_HINT: 'yes' })
  })

  it('rejects invalid settings before writing a binding', async () => {
    for (const [label, patch, code] of [
      ['strategy', { strategy: 'serverless' }, undefined],
      ['dockerfile path', { dockerfilePath: '../Dockerfile' }, undefined],
      ['unknown key', { environment: [] }, undefined],
      ['repository shape', { repository: 'not-a-repository' }, undefined],
      ['override validator', { overrides: { framework: 'unknown' } }, 'OF_BUILD_OVERRIDES_INVALID'],
    ] as [string, Record<string, unknown>, string | undefined][]) {
      const result = await connect(body(patch))
      expect(result.status, label).toBe(400)
      if (code) expect(result.body.error.code, label).toBe(code)
    }
    const count = await pool.query(
      'select count(*)::int as count from plane_git_repositories where container_id=$1',
      [fixture.containerId]
    )
    expect(count.rows[0].count).toBe(0)
  })

  it('refuses a build argument whose name collides with a sealed build secret', async () => {
    const result = await connect(body({ buildArgs: { BUILD_TOKEN: 'leak' } }))
    expect(result.status).toBe(400)
    expect(result.body.error.code).toBe('OF_BUILD_ARG_SECRET_COLLISION')
    expect(JSON.stringify(result.body)).not.toContain(SECRET_VALUE)
  })

  it('refuses unknown, inactive, foreign and mismatched sources', async () => {
    const unknown = await connect(body({ installationId: '999999999' }))
    expect(unknown.status).toBe(404)
    expect(unknown.body.error.code).toBe('OF_GITHUB_INSTALLATION_NOT_FOUND')

    await pool.query(
      "update plane_github_installations set status='SUSPENDED' where installation_id=$1",
      [fixture.installationId]
    )
    const inactive = await connect(body())
    expect(inactive.status).toBe(409)
    expect(inactive.body.error.code).toBe('OF_GITHUB_INSTALLATION_INACTIVE')
    await pool.query(
      "update plane_github_installations set status='ACTIVE' where installation_id=$1",
      [fixture.installationId]
    )

    const foreign = await connect(body({ installationId: fixture.otherInstallationId }))
    expect(foreign.status).toBe(403)
    expect(foreign.body.error.code).toBe('OF_GIT_INSTALLATION_NOT_OWNED')

    const outside = await connect(body({ repository: 'another-owner/app-source' }))
    expect(outside.status).toBe(403)
    expect(outside.body.error.code).toBe('OF_GIT_REPOSITORY_NOT_OWNED')

    const conflictContainerId = `ctr_${randomBytes(12).toString('hex')}`
    const conflictContainer = `conflict-${randomBytes(4).toString('hex')}`
    await pool.query(
      `insert into plane_containers
         (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [conflictContainerId, fixture.team, fixture.cell, fixture.environmentId, conflictContainer]
    )
    await pool.query(
      `insert into plane_git_repositories
         (binding_id, installation_id, team_id, cell_id, target_type,
          container_id, container_name, repo_owner, repo_name, branch, root_directory)
       values ($1,$2,$3,$4,'app',$5,$6,'OpenFlare-Test','app-source','main','apps/web')`,
      [
        `gb${randomBytes(12).toString('hex')}`,
        fixture.installationId,
        fixture.team,
        fixture.cell,
        conflictContainerId,
        conflictContainer,
      ]
    )
    try {
      const conflict = await connect(body())
      expect(conflict.status).toBe(409)
      expect(conflict.body.error.code).toBe('OF_GIT_BINDING_CONFLICT')
    } finally {
      await pool.query('delete from plane_git_repositories where container_id=$1', [
        conflictContainerId,
      ])
      await pool.query('delete from plane_containers where container_id=$1', [conflictContainerId])
    }
  })

  it('refuses bindings GitHub does not expose or that name a missing branch', async () => {
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    const token = () => json({ token: 'installation-token' })
    const storedBindings = async () =>
      (
        await pool.query('select 1 from plane_git_repositories where container_id=$1', [
          fixture.containerId,
        ])
      ).rowCount

    githubBinding.setHandler((call) => {
      if (call.url.endsWith('/access_tokens')) return token()
      if (call.url.endsWith('/repos/OpenFlare-Test/missing-repo')) return json({}, 404)
      return json({})
    })
    const missingRepository = await connect(body({ repository: 'OpenFlare-Test/missing-repo' }))
    expect(missingRepository.status).toBe(404)
    expect(missingRepository.body.error.code).toBe('OF_GIT_REPOSITORY_NOT_FOUND')
    expect(await storedBindings()).toBe(0)

    githubBinding.setHandler((call) => {
      if (call.url.endsWith('/access_tokens')) return token()
      if (call.url.endsWith('/branches/missing')) return json({}, 404)
      return json({})
    })
    const missingBranch = await connect(body({ branch: 'missing' }))
    expect(missingBranch.status).toBe(404)
    expect(missingBranch.body.error.code).toBe('OF_GIT_BRANCH_NOT_FOUND')
    expect(await storedBindings()).toBe(0)

    // Local refusals never reach GitHub.
    const callsBeforeForeign = githubBinding.calls.length
    const foreign = await connect(body({ installationId: fixture.otherInstallationId }))
    expect(foreign.body.error.code).toBe('OF_GIT_INSTALLATION_NOT_OWNED')
    const outside = await connect(body({ repository: 'another-owner/app-source' }))
    expect(outside.body.error.code).toBe('OF_GIT_REPOSITORY_NOT_OWNED')
    expect(githubBinding.calls.length).toBe(callsBeforeForeign)

    githubBinding.setHandler()
    expect((await connect(body())).status).toBe(201)
    const callsBeforeDisconnect = githubBinding.calls.length
    githubBinding.setHandler((call) => {
      if (call.url.endsWith('/access_tokens')) return token()
      throw new TypeError('fetch failed')
    })
    const disconnected = await disconnect()
    expect(disconnected.status).toBe(200)
    expect(disconnected.body.data.binding.status).toBe('DISABLED')
    expect(githubBinding.calls.length).toBe(callsBeforeDisconnect)

    const unavailable = await connect(body())
    expect(unavailable.status).toBe(502)
    expect(unavailable.body.error.code).toBe('OF_GITHUB_API_UNAVAILABLE')
    expect((await read()).body.data.binding.status).toBe('DISABLED')
  })

  it('keeps the binding row and the app configuration when disconnecting', async () => {
    const auditStart = (
      await pool.query('select coalesce(max(id),0) as id from plane_audit_events')
    ).rows[0].id as string
    expect((await connect(body())).status).toBe(201)
    const before = await containerState()
    const binding = (await read()).body.data.binding

    const disconnected = await disconnect()
    expect(disconnected.status).toBe(200)
    expect(disconnected.body.data.binding).toMatchObject({
      bindingId: binding.bindingId,
      status: 'DISABLED',
      repository: binding.repository,
      branch: binding.branch,
      rootDirectory: binding.rootDirectory,
      strategy: binding.strategy,
      dockerfilePath: binding.dockerfilePath,
      buildTarget: binding.buildTarget,
      buildArgs: binding.buildArgs,
      overrides: binding.overrides,
    })
    expect(await containerState()).toEqual(before)
    const stillThere = await pool.query(
      'select binding_id, status from plane_git_repositories where container_id=$1',
      [fixture.containerId]
    )
    expect(stillThere.rows[0]).toMatchObject({ binding_id: binding.bindingId, status: 'DISABLED' })

    const repeat = await disconnect()
    expect(repeat.status).toBe(200)
    expect(repeat.body.data.binding.status).toBe('DISABLED')

    const reconnected = await connect(body({ branch: 'main' }))
    expect(reconnected.status).toBe(200)
    expect(reconnected.body.data.binding).toMatchObject({
      bindingId: binding.bindingId,
      status: 'ACTIVE',
    })

    const audits = await pool.query(
      `select action, details from plane_audit_events
        where action in ('container.git.bind','container.git.disable')
          and resource_id=$1
          and id > $2
        order by id asc`,
      [fixture.containerId, auditStart]
    )
    const actions = audits.rows.map((row) => row.action)
    expect(actions.filter((action) => action === 'container.git.bind').length).toBe(2)
    expect(actions.filter((action) => action === 'container.git.disable').length).toBe(2)
    const bind = audits.rows.find((row) => row.action === 'container.git.bind')
    expect(bind.details).toMatchObject({
      containerName: fixture.container,
      provider: 'github',
      repository: 'OpenFlare-Test/app-source',
      branch: 'main',
      rootDirectory: 'apps/web',
      strategy: 'dockerfile',
    })
    const disable = audits.rows.find((row) => row.action === 'container.git.disable')
    expect(disable.details).toMatchObject({
      containerName: fixture.container,
      repository: 'OpenFlare-Test/app-source',
      alreadyDisabled: false,
    })
    expect(JSON.stringify(audits.rows)).not.toContain(SECRET_VALUE)
    expect(JSON.stringify(audits.rows)).not.toContain('runtime-secret-value')
  })

  it('redeploys the newest recorded commit and supersedes queued work atomically', async () => {
    const created = await connect(body())
    expect(created.status).toBe(201)

    const unresolved = await redeploy()
    expect(unresolved.status).toBe(409)
    expect(unresolved.body.error.code).toBe('OF_GIT_REDEPLOY_COMMIT_UNKNOWN')

    const newestSha = 'b'.repeat(40)
    const queuedId = await seedSourceJob(newestSha, {
      status: 'QUEUED',
      commitMessage: 'feat: app head',
      ageSeconds: 30,
    })
    await seedSourceJob('a'.repeat(40), { status: 'SUCCEEDED', ageSeconds: 120 })

    const result = await redeploy()
    expect(result.status).toBe(201)
    expect(result.body.data.supersededDeploymentIds).toEqual([queuedId])
    expect(result.body.data.job).toMatchObject({
      bindingId: created.body.data.binding.bindingId,
      provider: 'github',
      targetType: 'app',
      target: { type: 'app', id: fixture.containerId, name: fixture.container },
      workerId: null,
      workerName: null,
      containerId: fixture.containerId,
      containerName: fixture.container,
      repository: 'OpenFlare-Test/app-source',
      branch: 'main',
      commitSha: newestSha,
      commitMessage: 'feat: app head',
      status: 'QUEUED',
      attemptCount: 0,
      rootDirectory: 'apps/web',
      strategy: 'dockerfile',
      dockerfilePath: 'apps/web/Dockerfile',
      buildTarget: 'production',
      buildArgs: { NODE_ENV: 'production' },
      overrides: { framework: 'node', install: 'pnpm install', port: 8080 },
      installCommand: null,
      buildCommand: null,
    })
    expect(result.body.data.job.deploymentId).not.toBe(queuedId)
    expect(result.body.data.job.deliveryId).toMatch(/^operator-redeploy:/)
    expect(result.body.data.job.metadata).toMatchObject({
      trigger: 'OPERATOR_REDEPLOY',
      sourceDeploymentId: queuedId,
    })

    const current = await read()
    expect(current.status).toBe(200)
    expect(current.body.data.binding).toMatchObject({
      latestDeploymentId: result.body.data.job.deploymentId,
      latestCommitSha: newestSha,
    })

    const jobs = await pool.query(
      `select deployment_id, status, superseded_by_deployment_id, supersede_requested_at
         from plane_git_deployments where container_id=$1`,
      [fixture.containerId]
    )
    expect(jobs.rows.find((job) => job.deployment_id === queuedId)).toMatchObject({
      status: 'SUPERSEDED',
      superseded_by_deployment_id: result.body.data.job.deploymentId,
      supersede_requested_at: null,
    })
    expect(jobs.rows.filter((job) => job.status === 'QUEUED')).toHaveLength(1)
  })

  it('serves the repository summary in the app list and commit details in deployments', async () => {
    await connect(body())
    const sha = 'd'.repeat(40)
    const jobId = await seedSourceJob(sha, {
      status: 'SUCCEEDED',
      commitMessage: 'feat: deployed app',
    })
    const deploymentId = `dep_${randomBytes(10).toString('hex')}`
    await pool.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, created_by, status, source, source_commit, created_at)
       values ($1,$2,'{}'::jsonb,'DEPLOY','octocat','ACTIVE','github',$3,now())`,
      [deploymentId, fixture.containerId, sha]
    )
    await pool.query(
      'update plane_git_deployments set container_deployment_id=$2 where deployment_id=$1',
      [jobId, deploymentId]
    )

    const list = await api(app, 'GET', `/api/v1/cells/${fixture.cell}/containers?kind=standalone`)
    expect(list.status).toBe(200)
    const listed = list.body.data.containers.find(
      (row: any) => row.containerId === fixture.containerId
    )
    expect(listed.git).toEqual({
      repository: 'OpenFlare-Test/app-source',
      branch: 'main',
      status: 'ACTIVE',
    })

    const deployments = await api(
      app,
      'GET',
      `${fixture.scope.replace(/\/git-deploy$/, '')}/deployments`
    )
    expect(deployments.status).toBe(200)
    const row = deployments.body.data.deployments.find(
      (entry: any) => entry.deploymentId === deploymentId
    )
    expect(row.git).toMatchObject({
      provider: 'github',
      repository: 'OpenFlare-Test/app-source',
      branch: 'main',
      commitSha: sha,
      commitMessage: 'feat: deployed app',
      sourceJobId: jobId,
      rootDirectory: 'apps/web',
      dockerfilePath: 'apps/web/Dockerfile',
    })
  })

  it('moves a never-activated app parked in ERROR back to BUILDING on redeploy', async () => {
    const created = await connect(body())
    expect(created.status).toBe(201)
    await seedSourceJob('c'.repeat(40), { status: 'FAILED', ageSeconds: 60 })
    const before = await pool.query('select status from plane_containers where container_id=$1', [
      fixture.containerId,
    ])
    await pool.query(
      `update plane_containers set status='ERROR', active_deployment_id=null
        where container_id=$1`,
      [fixture.containerId]
    )
    try {
      const result = await redeploy()
      expect(result.status).toBe(201)
      const after = await pool.query('select status from plane_containers where container_id=$1', [
        fixture.containerId,
      ])
      expect(after.rows[0].status).toBe('BUILDING')
    } finally {
      await pool.query('update plane_containers set status=$2 where container_id=$1', [
        fixture.containerId,
        before.rows[0].status,
      ])
    }
  })

  it('asks an executing app checkout to stop at its handoff fence', async () => {
    await connect(body())
    const executingId = await seedSourceJob('c'.repeat(40), { status: 'CLONING', ageSeconds: 10 })

    const result = await redeploy()
    expect(result.status).toBe(201)
    expect(result.body.data.supersededDeploymentIds).toEqual([])

    const [executing] = (
      await pool.query(
        `select status, superseded_by_deployment_id, supersede_requested_at
           from plane_git_deployments where deployment_id=$1`,
        [executingId]
      )
    ).rows
    expect(executing).toMatchObject({
      status: 'CLONING',
      superseded_by_deployment_id: result.body.data.job.deploymentId,
    })
    expect(executing.supersede_requested_at).not.toBeNull()
    const events = await pool.query(
      `select state, message, metadata from plane_git_deployment_events
        where deployment_id=$1 order by event_id`,
      [executingId]
    )
    expect(events.rows).toEqual([
      {
        state: 'CLONING',
        message: 'supersede requested by an operator redeploy',
        metadata: {
          supersededByDeploymentId: result.body.data.job.deploymentId,
          supersedeRequested: true,
        },
      },
    ])
  })

  it('uses current binding inputs and fails clearly after the binding moves', async () => {
    await connect(body())
    const sha = 'd'.repeat(40)
    await seedSourceJob(sha, { status: 'SKIPPED', ageSeconds: 10 })

    const updated = await connect(
      body({
        rootDirectory: 'apps/new',
        strategy: 'auto',
        dockerfilePath: undefined,
        buildTarget: undefined,
        buildArgs: {},
        overrides: undefined,
      })
    )
    expect(updated.status).toBe(200)
    const redeployed = await redeploy()
    expect(redeployed.status).toBe(201)
    expect(redeployed.body.data.job).toMatchObject({
      commitSha: sha,
      rootDirectory: 'apps/new',
      strategy: 'auto',
      dockerfilePath: 'apps/new/Dockerfile',
      buildTarget: null,
      buildArgs: {},
      overrides: {},
    })

    expect((await disconnect()).status).toBe(200)
    const disabled = await redeploy()
    expect(disabled.status).toBe(409)
    expect(disabled.body.error.code).toBe('OF_GIT_BINDING_DISABLED')

    const moved = await connect(body({ repository: 'OpenFlare-Test/moved-source' }))
    expect(moved.status).toBe(200)
    // The old repository's commit must not be offered for the moved binding.
    const movedRead = await read()
    expect(movedRead.status).toBe(200)
    expect(movedRead.body.data.binding).toMatchObject({
      latestDeploymentId: null,
      latestCommitSha: null,
    })
    const unknown = await redeploy()
    expect(unknown.status).toBe(409)
    expect(unknown.body.error.code).toBe('OF_GIT_REDEPLOY_COMMIT_UNKNOWN')
  })

  it('returns 404 for an unbound app, a foreign app and a missing binding', async () => {
    const unbound = await read()
    expect(unbound.status).toBe(404)
    expect(unbound.body.error.code).toBe('OF_GIT_BINDING_NOT_FOUND')

    const foreign = await api(app, 'GET', fixture.otherScope + '/binding')
    expect(foreign.status).toBe(200)
    expect(foreign.body.data.binding.containerName).toBe(fixture.otherContainer)

    const missingBindings = `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/containers/missing/git-deploy/binding`
    const missing = await api(app, 'GET', missingBindings)
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')

    const missingDisconnect = await api(app, 'DELETE', missingBindings)
    expect(missingDisconnect.status).toBe(404)
    expect(missingDisconnect.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')

    const unboundRedeploy = await redeploy()
    expect(unboundRedeploy.status).toBe(404)
    expect(unboundRedeploy.body.error.code).toBe('OF_GIT_BINDING_NOT_FOUND')

    const missingRedeploy = await api(
      app,
      'POST',
      `/api/v1/cells/${fixture.cell}/teams/${fixture.team}/containers/missing/git-deploy/redeploy`
    )
    expect(missingRedeploy.status).toBe(404)
    expect(missingRedeploy.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
  })

  it('fails closed while image builds are disabled but still disconnects', async () => {
    expect((await connect(body())).status).toBe(201)
    const disabledConnect = await connect(body(), disabledApp)
    expect(disabledConnect.status).toBe(409)
    expect(disabledConnect.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')

    const disabledRead = await read(disabledApp)
    expect(disabledRead.status).toBe(200)

    const disabledRedeploy = await redeploy(disabledApp)
    expect(disabledRedeploy.status).toBe(409)
    expect(disabledRedeploy.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')

    const disabledDisconnect = await disconnect(disabledApp)
    expect(disabledDisconnect.status).toBe(200)
    expect(disabledDisconnect.body.data.binding.status).toBe('DISABLED')
  })
})
