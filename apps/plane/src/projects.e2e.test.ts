/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Projects and project environments: legacy (project_name, environment_name)
 * migration, CRUD, per-environment name uniqueness, compat view, graph, and
 * the API-key / member authorization of the new team-scoped surface.
 */
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'projects-e2e-token'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('projects and environments e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let schema: string
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `prj-${suffix}`
  const otherCell = `prj-o-${suffix}`
  const team = `prj-team-${suffix}`
  const otherTeam = `prj-team2-${suffix}`

  async function call(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
    const headers: Record<string, string> = {
      authorization: auth,
      'content-type': 'application/json',
    }
    if (auth.startsWith('Basic ')) headers['x-openflare-console-request'] = '1'
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
    await pool.query(schema)
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('projects-signing-secret-0123456789abcdef'),
    })
    for (const c of [cell, otherCell])
      await pool.query(
        'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
        [c]
      )
    for (const teamId of [team, otherTeam])
      expect((await call('POST', '/api/v1/teams', { teamId, name: teamId })).status).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('migrates legacy project/environment columns idempotently', async () => {
    for (const [name, env] of [
      ['legacy-prod', 'production'],
      ['legacy-stg', 'staging'],
    ])
      await pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name, project_name, environment_name)
         values ($1,$2,$3,$4,'legacy',$5)`,
        [`${team}:${name}`, team, cell, name, env]
      )
    await pool.query(schema)
    await pool.query(schema)
    const projects = await pool.query('select * from plane_projects where team_id=$1', [team])
    expect(projects.rows.map((r) => r.name)).toEqual(['legacy'])
    const envs = await pool.query(
      'select name from plane_project_environments where project_id=$1 order by name',
      [projects.rows[0].project_id]
    )
    expect(envs.rows.map((r) => r.name)).toEqual(['production', 'staging'])
    const workers = await pool.query(
      `select w.name, e.name as env from plane_workers w
         join plane_project_environments e using (environment_id) where w.team_id=$1 order by w.name`,
      [team]
    )
    expect(workers.rows).toEqual([
      { name: 'legacy-prod', env: 'production' },
      { name: 'legacy-stg', env: 'staging' },
    ])
    const listed = await call('GET', `/api/v1/teams/${team}/projects`)
    expect(listed.status).toBe(200)
    expect(listed.body.data.projects[0]).toMatchObject({
      name: 'legacy',
      environments: [
        { name: 'production', egressMode: 'internet' },
        { name: 'staging', egressMode: 'internet' },
      ],
    })
    // Compat view keeps listing the project's workers across environments.
    const compat = await call(
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/legacy-prod/environment`
    )
    expect(compat.body.data).toMatchObject({ project: 'legacy', environment: 'production' })
    expect(compat.body.data.members.map((m: any) => m.environment)).toEqual([
      'production',
      'staging',
    ])
    // Non-empty project cannot be deleted.
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/legacy`)).status).toBe(409)
  })

  it('creates, renames, and deletes projects and environments', async () => {
    const base = `/api/v1/teams/${team}/projects`
    const created = await call('POST', base, { name: 'shop' })
    expect(created.status).toBe(201)
    expect(created.body.data.project.projectId).toMatch(/^prj_[0-9a-f]{20}$/)
    expect(created.body.data.project.environments).toMatchObject([
      { name: 'production', egressMode: 'internet' },
    ])
    expect((await call('POST', base, { name: 'shop' })).status).toBe(409)
    expect((await call('POST', base, { name: 'Bad Name' })).status).toBe(400)
    expect(
      (await call('POST', `/api/v1/teams/no-such-team-${suffix}/projects`, { name: 'x' })).status
    ).toBe(404)

    const env = await call('POST', `${base}/shop/environments`, {
      name: 'staging',
      egressMode: 'none',
    })
    expect(env.status).toBe(201)
    expect(env.body.data.environment).toMatchObject({ name: 'staging', egressMode: 'none' })
    expect(env.body.data.environment.environmentId).toMatch(/^env_[0-9a-f]{20}$/)
    expect((await call('POST', `${base}/shop/environments`, { name: 'staging' })).status).toBe(409)
    expect(
      (await call('POST', `${base}/shop/environments`, { name: 'x', egressMode: 'open' })).status
    ).toBe(400)

    const patched = await call('PATCH', `${base}/shop/environments/staging`, {
      egressMode: 'internet',
    })
    expect(patched.body.data.environment.egressMode).toBe('internet')

    const renamed = await call('PATCH', `${base}/shop`, { name: 'store' })
    expect(renamed.status).toBe(200)
    expect(renamed.body.data.project.name).toBe('store')
    expect((await call('GET', `${base}/shop`)).status).toBe(404)
    expect((await call('PATCH', `${base}/store`, { name: 'legacy' })).status).toBe(409)

    const detail = await call('GET', `${base}/store`)
    expect(
      detail.body.data.project.environments.map((e: any) => [e.name, e.resourceCount])
    ).toEqual([
      ['production', 0],
      ['staging', 0],
    ])
    expect((await call('DELETE', `${base}/store/environments/staging`)).status).toBe(200)
    expect((await call('GET', `${base}/store/environments`)).body.data.environments).toHaveLength(1)
    expect((await call('DELETE', `${base}/store`)).status).toBe(200)
    expect((await call('GET', `${base}/store`)).status).toBe(404)
  })

  it('keeps resource names unique per environment and builds the graph', async () => {
    const base = `/api/v1/teams/${team}/projects`
    expect((await call('POST', base, { name: 'web' })).status).toBe(201)
    for (const [c, name] of [
      [cell, 'api'],
      [cell, 'front'],
      [otherCell, 'jobs'],
    ])
      expect(
        (await call('POST', `/api/v1/cells/${c}/workers`, { teamId: team, name })).status
      ).toBe(201)
    const assign = (c: string, name: string, environment = 'production') =>
      call('PUT', `/api/v1/cells/${c}/teams/${team}/workers/${name}/environment`, {
        project: 'web',
        environment,
      })
    // One environment holds many resources, across cells.
    expect((await assign(cell, 'api')).status).toBe(200)
    expect((await assign(cell, 'front')).status).toBe(200)
    expect((await assign(otherCell, 'jobs')).status).toBe(200)
    // Re-assigning a worker to its own environment is a no-op, not a clash.
    expect((await assign(cell, 'api')).status).toBe(200)
    // Worker reads expose the project membership for the console list and overview.
    const detail = await call('GET', `/api/v1/cells/${cell}/teams/${team}/workers/api`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.worker).toMatchObject({
      projectName: 'web',
      environmentName: 'production',
    })
    const list = await call('GET', `/api/v1/cells/${cell}/workers`)
    expect(list.status).toBe(200)
    expect(list.body.data.workers.find((w: any) => w.name === 'api')).toMatchObject({
      projectName: 'web',
      environmentName: 'production',
    })
    // Environments are created on demand by the compat view.
    expect((await assign(otherCell, 'jobs', 'preview')).status).toBe(200)
    expect((await assign(otherCell, 'jobs')).status).toBe(200)
    // A second row with the same name in one environment is refused by the index.
    const [{ environment_id: envId }] = (
      await pool.query('select environment_id from plane_workers where id=$1', [`${team}:api`])
    ).rows
    await expect(
      pool.query(
        `insert into plane_workers (id, team_id, cluster_id, name, environment_id)
         values ($1,$2,$3,'api',$4)`,
        [`${team}-x:api`, `${team}-x`, otherCell, envId]
      )
    ).rejects.toMatchObject({ code: '23505' })

    // A SERVICE binding front -> api shows up as a graph edge.
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
       values ($1,$2,$3,'fp',$4)`,
      [
        `pv-${suffix}`,
        `${team}:front`,
        'e'.repeat(64),
        { bindings: [{ type: 'SERVICE', name: 'API', resourceId: `${team}:api` }] },
      ]
    )
    await pool.query('update plane_workers set active_version_id=$2 where id=$1', [
      `${team}:front`,
      `pv-${suffix}`,
    ])
    const graph = await call('GET', `${base}/web/environments/production/graph`)
    expect(graph.status).toBe(200)
    expect(graph.body.data.nodes.map((n: any) => `${n.kind}:${n.name}`).sort()).toEqual([
      'worker:api',
      'worker:front',
      'worker:jobs',
    ])
    expect(graph.body.data.edges).toEqual([
      { from: 'worker:front', to: 'worker:api', kind: 'service', binding: 'API' },
    ])
    expect((await call('GET', `${base}/web/environments/nope/graph`)).status).toBe(404)
    expect((await call('DELETE', `${base}/web/environments/production`)).status).toBe(409)
  })

  it('authorizes API keys by projects scope', async () => {
    const mint = async (scopes: string[]) =>
      (await call('POST', '/api/v1/api-keys', { label: 'p', scopes })).body.data.key.token as string
    const reader = await mint(['projects:read'])
    const writer = await mint(['projects:write'])
    const workers = await mint(['workers:write'])
    const base = `/api/v1/teams/${team}/projects`
    expect((await call('GET', base, undefined, `Bearer ${reader}`)).status).toBe(200)
    expect((await call('POST', base, { name: 'k1' }, `Bearer ${reader}`)).status).toBe(403)
    expect((await call('POST', base, { name: 'k1' }, `Bearer ${writer}`)).status).toBe(201)
    expect(
      (await call('POST', `${base}/k1/environments`, { name: 'dev' }, `Bearer ${writer}`)).status
    ).toBe(201)
    expect((await call('GET', base, undefined, `Bearer ${workers}`)).status).toBe(403)
  })

  it('authorizes members per team: viewers read, deployers write, strangers are denied', async () => {
    const add = async (login: string, teamId: string, role: string) => {
      const res = await call('POST', '/api/v1/members', { login, teamId, role })
      expect(res.status).toBe(201)
      return res.body.data.credential as string
    }
    const viewer = await add(`v${suffix.replace(/-/g, '')}`.slice(0, 30), team, 'viewer')
    const deployer = await add(`d${suffix.replace(/-/g, '')}`.slice(0, 30), team, 'deployer')
    const stranger = await add(`s${suffix.replace(/-/g, '')}`.slice(0, 30), otherTeam, 'deployer')
    const base = `/api/v1/teams/${team}/projects`
    expect((await call('GET', base, undefined, `Bearer ${viewer}`)).status).toBe(200)
    expect((await call('POST', base, { name: 'm1' }, `Bearer ${viewer}`)).status).toBe(403)
    expect((await call('POST', base, { name: 'm1' }, `Bearer ${deployer}`)).status).toBe(201)
    expect((await call('GET', base, undefined, `Bearer ${stranger}`)).status).toBe(403)
    expect(
      (await call('GET', `/api/v1/teams/${otherTeam}/projects`, undefined, `Bearer ${stranger}`))
        .status
    ).toBe(200)
  })

  it('removes projects with their team', async () => {
    const t = `prj-del-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId: t, name: t })).status).toBe(201)
    expect((await call('POST', `/api/v1/teams/${t}/projects`, { name: 'gone' })).status).toBe(201)
    expect((await call('DELETE', `/api/v1/teams/${t}`)).status).toBe(200)
    const left = await pool.query('select 1 from plane_projects where team_id=$1', [t])
    expect(left.rowCount).toBe(0)
  })
})
