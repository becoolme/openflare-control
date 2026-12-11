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
    ]) {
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
            JSON.stringify([{ name: 'BUILD_TOKEN', secret: true, value: SECRET_VALUE }])
          ),
        ]
      )
      await pool.query(
        `insert into plane_container_secrets (container_id, key, value)
         values ($1,'RUNTIME_SECRET',$2)`,
        [id, CIPHER.encrypt('runtime-secret-value')]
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
    await clearBinding()
    await pool.query(
      `update plane_containers
          set build_environment=$2, build_env_revision='revision-1'
        where container_id=$1`,
      [
        fixture.containerId,
        CIPHER.encrypt(
          JSON.stringify([{ name: 'BUILD_TOKEN', secret: true, value: SECRET_VALUE }])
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
    expect(fetched.body.data.binding).toEqual(created.body.data.binding)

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
  })

  it('fails closed while image builds are disabled but still disconnects', async () => {
    expect((await connect(body())).status).toBe(201)
    const disabledConnect = await connect(body(), disabledApp)
    expect(disabledConnect.status).toBe(409)
    expect(disabledConnect.body.error.code).toBe('OF_IMAGE_BUILDS_DISABLED')

    const disabledRead = await read(disabledApp)
    expect(disabledRead.status).toBe(200)

    const disabledDisconnect = await disconnect(disabledApp)
    expect(disabledDisconnect.status).toBe(200)
    expect(disabledDisconnect.body.data.binding.status).toBe('DISABLED')
  })
})
