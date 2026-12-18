/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Container project-membership moves (issue #2166): moving one live container
 * between projects and environments, target-exists and name-collision
 * refusals, service-binding and multi-service-stack guards, the audit detail,
 * and the desired-state network identity switch.
 */
import { createHash } from 'node:crypto'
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
const TOKEN = 'container-move-e2e-token'
const DIGEST = 'sha256:' + 'a'.repeat(64)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('container project move e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `mv-${suffix}`
  const team = `mv-team-${suffix}`
  const base = `/api/v1/cells/${cell}/teams/${team}/containers`

  async function call(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  async function desired(): Promise<any> {
    const res = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(res.status).toBe(200)
    return res.json()
  }

  const createBody = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    image: 'ghcr.io/acme/api:1.2.3',
    ports: [{ name: 'http', containerPort: 8080 }],
    instance: 'basic',
    ...extra,
  })

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('test-secrets-cipher-key-0001'),
      signing: resolvePlaneSigningKey('container-move-signing-secret-0123456789ab'),
      resolveImageDigest: async (image) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${DIGEST}`,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(TOKEN).digest('hex')]
    )
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('moves a container between projects and environments with collision, audit and graph updates', async () => {
    const targetProject = await call('POST', `/api/v1/teams/${team}/projects`, {
      name: 'move-target',
      environments: [{ name: 'staging' }],
    })
    expect(targetProject.status).toBe(201)
    const created = await call('POST', base, createBody('move-me', { project: 'move-source' }))
    expect(created.status).toBe(201)
    expect(created.body.data.container.projectName).toBe('move-source')
    expect(created.body.data.container.environmentName).toBe('production')

    const missing = await call('POST', `${base}/move-me/move`, {
      project: 'move-target',
      environment: 'missing',
    })
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_ENVIRONMENT_NOT_FOUND')

    const [targetEnv] = (
      await pool.query(
        `select e.environment_id from plane_project_environments e
           join plane_projects p using (project_id)
          where p.team_id=$1 and p.name='move-target' and e.name='staging'`,
        [team]
      )
    ).rows
    const collisionWorkerId = `${team}:move-me`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_id)
       values ($1,$2,$3,'move-me',$4)`,
      [collisionWorkerId, team, cell, targetEnv.environment_id]
    )
    const collision = await call('POST', `${base}/move-me/move`, {
      project: 'move-target',
      environment: 'staging',
    })
    expect(collision.status).toBe(409)
    expect(collision.body.error.code).toBe('OF_ENVIRONMENT_NAME_TAKEN')
    await pool.query('delete from plane_workers where id=$1', [collisionWorkerId])

    const [sourceEnv] = (
      await pool.query(
        `select e.environment_id from plane_project_environments e
           join plane_projects p using (project_id)
          where p.team_id=$1 and p.name='move-source' and e.name='production'`,
        [team]
      )
    ).rows
    const before = (await desired()).payload.tenants
      .find((t: any) => t.tenantId === team)
      .standaloneContainers.find((container: any) => container.name === 'move-me')
    expect(before.networkId).toBe(sourceEnv.environment_id)

    const moved = await call('POST', `${base}/move-me/move`, {
      project: 'move-target',
      environment: 'staging',
    })
    expect(moved.status).toBe(200)
    expect(moved.body.data.container).toMatchObject({
      projectName: 'move-target',
      environmentName: 'staging',
      environmentId: targetEnv.environment_id,
    })
    expect(moved.body.data.revision).toEqual(expect.any(Number))

    const sourceGraph = await call(
      'GET',
      `/api/v1/teams/${team}/projects/move-source/environments/production/graph`
    )
    expect(sourceGraph.status).toBe(200)
    expect(sourceGraph.body.data.nodes).not.toContainEqual(
      expect.objectContaining({ kind: 'container', name: 'move-me' })
    )
    const targetGraph = await call(
      'GET',
      `/api/v1/teams/${team}/projects/move-target/environments/staging/graph`
    )
    expect(targetGraph.status).toBe(200)
    expect(targetGraph.body.data.nodes).toContainEqual(
      expect.objectContaining({ kind: 'container', name: 'move-me' })
    )
    const after = (await desired()).payload.tenants
      .find((t: any) => t.tenantId === team)
      .standaloneContainers.find((container: any) => container.name === 'move-me')
    expect(after.networkId).toBe(targetEnv.environment_id)

    const audit = await pool.query(
      `select details from plane_audit_events
        where team_id=$1 and action='container.move' and resource_id=$2`,
      [team, created.body.data.container.containerId]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].details).toMatchObject({
      name: 'move-me',
      from: { project: 'move-source', environment: 'production' },
      to: { project: 'move-target', environment: 'staging' },
    })

    // Moving the only app out really empties the source project for deletion.
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/move-source`)).status).toBe(200)

    const sourceProject = await call('POST', `/api/v1/teams/${team}/projects`, {
      name: 'move-source',
      environments: [{ name: 'production' }],
    })
    expect(sourceProject.status).toBe(201)
    const roundTrip = await call('POST', `${base}/move-me/move`, {
      project: 'move-source',
      environment: 'production',
    })
    expect(roundTrip.status).toBe(200)
    const restoredGraph = await call(
      'GET',
      `/api/v1/teams/${team}/projects/move-source/environments/production/graph`
    )
    expect(restoredGraph.body.data.nodes).toContainEqual(
      expect.objectContaining({ kind: 'container', name: 'move-me' })
    )
    expect((await call('DELETE', `${base}/move-me?purgeVolumes=1`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/move-source`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/move-target`)).status).toBe(200)
  })

  it('moves a single-service stack row with its container and refuses a multi-service member', async () => {
    const targetProject = await call('POST', `/api/v1/teams/${team}/projects`, {
      name: 'stack-target',
      environments: [{ name: 'staging' }],
    })
    expect(targetProject.status).toBe(201)
    for (const name of ['solo-svc', 'stack-a', 'stack-b']) {
      const created = await call('POST', base, createBody(name, { project: 'stack-source' }))
      expect(created.status).toBe(201)
    }
    const [sourceEnv] = (
      await pool.query(
        `select e.environment_id from plane_project_environments e
           join plane_projects p using (project_id)
          where p.team_id=$1 and p.name='stack-source' and e.name='production'`,
        [team]
      )
    ).rows
    const [targetEnv] = (
      await pool.query(
        `select e.environment_id from plane_project_environments e
           join plane_projects p using (project_id)
          where p.team_id=$1 and p.name='stack-target' and e.name='staging'`,
        [team]
      )
    ).rows
    const idOf = async (name: string) => {
      const [row] = (
        await pool.query('select container_id from plane_containers where team_id=$1 and name=$2', [
          team,
          name,
        ])
      ).rows
      return row.container_id as string
    }
    const addStack = async (stackId: string, members: [string, string][]) => {
      await pool.query(
        `insert into plane_container_stacks (stack_id, team_id, environment_id, source_kind, source)
         values ($1,$2,$3,'compose','test-compose')`,
        [stackId, team, sourceEnv.environment_id]
      )
      for (const [containerId, serviceKey] of members)
        await pool.query(
          `insert into plane_container_stack_members (container_id, stack_id, service_key, primary_service)
           values ($1,$2,$3,true)`,
          [containerId, stackId, serviceKey]
        )
    }
    const soloStack = `solo-stack-${suffix}`
    await addStack(soloStack, [[await idOf('solo-svc'), 'web']])
    const multiStack = `multi-stack-${suffix}`
    await addStack(multiStack, [
      [await idOf('stack-a'), 'web'],
      [await idOf('stack-b'), 'worker'],
    ])

    // A member of a multi-service stack cannot move on its own.
    const refused = await call('POST', `${base}/stack-a/move`, {
      project: 'stack-target',
      environment: 'staging',
    })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CONTAINER_REFERENCED')
    expect(refused.body.error.message).toContain('multi-service stack')

    // The single-service stack row follows its container into the target environment.
    const moved = await call('POST', `${base}/solo-svc/move`, {
      project: 'stack-target',
      environment: 'staging',
    })
    expect(moved.status).toBe(200)
    const [stackRow] = (
      await pool.query('select environment_id from plane_container_stacks where stack_id=$1', [
        soloStack,
      ])
    ).rows
    expect(stackRow.environment_id).toBe(targetEnv.environment_id)
    const [untouched] = (
      await pool.query('select environment_id from plane_container_stacks where stack_id=$1', [
        multiStack,
      ])
    ).rows
    expect(untouched.environment_id).toBe(sourceEnv.environment_id)

    for (const name of ['solo-svc', 'stack-a', 'stack-b'])
      expect((await call('DELETE', `${base}/${name}?purgeVolumes=1`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/stack-source`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/stack-target`)).status).toBe(200)
  })

  it('refuses to move a container consumed by an active service binding', async () => {
    const targetProject = await call('POST', `/api/v1/teams/${team}/projects`, {
      name: 'bound-target',
      environments: [{ name: 'staging' }],
    })
    expect(targetProject.status).toBe(201)
    const created = await call('POST', base, createBody('bound-app', { project: 'bound-source' }))
    expect(created.status).toBe(201)
    const [sourceEnv] = (
      await pool.query(
        `select e.environment_id from plane_project_environments e
           join plane_projects p using (project_id)
          where p.team_id=$1 and p.name='bound-source' and e.name='production'`,
        [team]
      )
    ).rows
    const callerId = `${team}:bound-caller`
    const versionId = `v-bound-${suffix}`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_id) values ($1,$2,$3,'bound-caller',$4)`,
      [callerId, team, cell, sourceEnv.environment_id]
    )
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
       values ($1,$2,$3,$4,$5)`,
      [
        versionId,
        callerId,
        '0'.repeat(64),
        createHash('sha256').update(versionId).digest('hex'),
        {
          compatibilityDate: '2026-01-01',
          compatibilityFlags: [],
          bundleSha256: '0'.repeat(64),
          crons: [],
          quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
          bindings: [{ type: 'SERVICE', name: 'BACKEND', resourceId: `${team}:bound-app` }],
        },
      ]
    )
    await pool.query('update plane_workers set active_version_id=$2 where id=$1', [
      callerId,
      versionId,
    ])

    const refused = await call('POST', `${base}/bound-app/move`, {
      project: 'bound-target',
      environment: 'staging',
    })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CONTAINER_REFERENCED')
    expect(refused.body.error.message).toContain('bound-caller')

    await pool.query('delete from plane_workers where id=$1', [callerId])
    expect((await call('DELETE', `${base}/bound-app?purgeVolumes=1`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/bound-source`)).status).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/bound-target`)).status).toBe(200)
  })
})
