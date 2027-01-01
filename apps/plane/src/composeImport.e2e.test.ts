/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Compose import: preview issues/revision, review gate and multi-service
 * deployment through the normal standalone-container create path.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { OfControlError, type BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  COMPOSE_DEPLOY_RECOVERY_GRACE_MS,
  composeDeployIntentId,
  reconcileInterruptedComposeDeploys,
} from './admin/standaloneContainers.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'compose-e2e-token'
const DIGEST = 'sha256:' + 'c'.repeat(64)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const COMPOSE = `
name: shop
services:
  api:
    image: ghcr.io/acme/api:1.2.3
    command: ["node", "server.js"]
    environment:
      APP_ENV: production
      API_TOKEN: super-secret-token
    expose: ["3000"]
    depends_on:
      db:
        condition: service_healthy
    healthcheck:
      test: ["CMD-SHELL", "wget -q -O- http://localhost:3000/health"]
      interval: 30s
      timeout: 3s
      retries: 3
  db:
    image: postgres:18
    environment:
      POSTGRES_PASSWORD: db-secret
      POSTGRES_DB: app
    expose: ["5432"]
    volumes:
      - dbdata:/var/lib/postgresql
`

maybe('compose import e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `cmp-${suffix}`
  const team = `cmp-team-${suffix}`
  const cipher = createSecretsCipher('compose-secrets-key-0001')
  const signing = resolvePlaneSigningKey('compose-signing-secret-0123456789abcdef')
  const base = `/api/v1/cells/${cell}/teams/${team}/compose`

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: cipher,
      signing,
      resolveImageDigest: async (image) => {
        if (image.includes('missing-image'))
          throw new OfControlError(422, `Could not resolve image '${image}'`, 'OF_IMAGE_UNRESOLVED')
        return image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${DIGEST}`
      },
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
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
  })

  afterAll(async () => {
    await pool.end()
  })

  it('previews services and issues without writing state, and redacts secrets', async () => {
    const res = await call('POST', `${base}/import`, { compose: COMPOSE })
    expect(res.status).toBe(200)
    expect(res.body.data.canDeploy).toBe(true)
    expect(res.body.data.revision).toMatch(/^[0-9a-f]{64}$/)
    expect(res.body.data.compose).toEqual({
      name: 'shop',
      project: 'shop',
      environment: 'production',
    })
    expect(res.body.data.services.map((s: any) => s.name)).toEqual(['api', 'db'])
    expect(res.body.data.services.every((s: any) => s.action === 'create')).toBe(true)
    const api = res.body.data.services.find((s: any) => s.name === 'api')
    expect(api.service.env).toEqual([{ name: 'APP_ENV', value: 'production' }])
    expect(api.service.secrets).toEqual([{ name: 'API_TOKEN' }])
    expect(api.service.ports).toEqual([
      expect.objectContaining({ name: 'tcp-3000', containerPort: 3000, protocol: 'tcp' }),
    ])
    expect(api.service.healthcheck).toMatchObject({ intervalSecs: 30, timeoutSecs: 3 })
    expect(api.service.volumes).toEqual([])
    const serialized = JSON.stringify(res.body)
    expect(serialized).not.toContain('super-secret-token')
    expect(serialized).not.toContain('db-secret')

    const [containers, deployments] = await Promise.all([
      pool.query('select 1 from plane_containers where cluster_id=$1', [cell]),
      pool.query(
        `select 1 from plane_container_deployments d
           join plane_containers c on c.container_id=d.container_id
          where c.cluster_id=$1`,
        [cell]
      ),
    ])
    expect(containers.rowCount).toBe(0)
    expect(deployments.rowCount).toBe(0)

    // Same bytes produce the same revision; a changed file does not.
    const again = await call('POST', `${base}/import`, { compose: COMPOSE })
    expect(again.body.data.revision).toBe(res.body.data.revision)
    const changed = await call('POST', `${base}/import`, {
      compose: COMPOSE.replace('app', 'shop'),
    })
    expect(changed.body.data.revision).not.toBe(res.body.data.revision)
  })

  it('returns blocking issues with redacted build values', async () => {
    const res = await call('POST', `${base}/import`, {
      compose: `
services:
  api:
    build:
      context: ./private-build
      args:
        NPM_TOKEN: build-secret
    image: ghcr.io/acme/api:1
    ports: ["8080"]
`,
    })
    expect(res.status).toBe(200)
    expect(res.body.data.canDeploy).toBe(false)
    expect(res.body.data.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'compose_build_unsupported' })])
    )
    const serialized = JSON.stringify(res.body)
    expect(serialized).not.toContain('private-build')
    expect(serialized).not.toContain('build-secret')
  })

  it('refuses deploy before review and when the file changed', async () => {
    const preview = await call('POST', `${base}/import`, { compose: COMPOSE })
    const revision = preview.body.data.revision as string

    const blocked = await call('POST', `${base}/deploy`, {
      compose: `
services:
  api:
    build: ./source
    image: ghcr.io/acme/api:1
    ports: ["8080"]
`,
      revision,
      confirm: true,
    })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error?.code ?? blocked.body.code).toBe('OF_COMPOSE_REVISION_MISMATCH')

    const refused = await call('POST', `${base}/deploy`, {
      compose: COMPOSE,
      revision: 'f'.repeat(64),
      confirm: true,
    })
    expect(refused.status).toBe(409)
    expect(refused.body.error?.code ?? refused.body.code).toBe('OF_COMPOSE_REVISION_MISMATCH')
    expect(
      (await pool.query('select 1 from plane_containers where cluster_id=$1', [cell])).rowCount
    ).toBe(0)
  })

  it('deploys dependency-ordered services with secrets and managed volumes', async () => {
    const preview = await call('POST', `${base}/import`, { compose: COMPOSE })
    const res = await call('POST', `${base}/deploy`, {
      compose: COMPOSE,
      revision: preview.body.data.revision,
      confirm: true,
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    expect(res.body.data.services.map((s: any) => s.name)).toEqual(['db', 'api'])
    const db = res.body.data.services[0]
    expect(db.container).toMatchObject({
      name: 'db',
      projectName: 'shop',
      environmentName: 'production',
      secrets: ['POSTGRES_PASSWORD'],
    })
    expect(db.container.spec.ports).toEqual([
      { name: 'tcp-5432', containerPort: 5432, protocol: 'tcp' },
    ])
    expect(db.container.spec.volumes).toEqual([
      { name: 'dbdata', mountPath: '/var/lib/postgresql', readOnly: false, sizeGb: 1 },
    ])
    const api = res.body.data.services[1]
    expect(api.container.spec.imageDigest).toBe(`ghcr.io/acme/api@${DIGEST}`)
    expect(api.container.spec.env).toEqual([{ name: 'APP_ENV', value: 'production' }])
    expect(api.container.secrets).toEqual(['API_TOKEN'])
    expect(db.container.stack).toMatchObject({
      sourceKind: 'compose',
      source: 'shop',
      serviceKey: 'db',
      primary: false,
      dependsOn: [],
      sharedValues: [],
    })
    expect(api.container.stack).toMatchObject({
      id: db.container.stack.id,
      sourceKind: 'compose',
      source: 'shop',
      serviceKey: 'api',
      primary: false,
      dependsOn: ['db'],
      sharedValues: [],
    })

    const list = await call(
      'GET',
      `/api/v1/cells/${cell}/containers?kind=standalone&teamId=${team}`
    )
    expect(list.status).toBe(200)
    for (const name of ['api', 'db']) {
      expect(list.body.data.containers.find((row: any) => row.name === name)?.stack).toEqual({
        id: db.container.stack.id,
        source: 'shop',
        serviceKey: name,
        primary: false,
      })
    }

    const graph = await call(
      'GET',
      `/api/v1/teams/${team}/projects/shop/environments/production/graph`
    )
    expect(graph.status, JSON.stringify(graph.body)).toBe(200)
    const graphContainers = graph.body.data.nodes.filter((node: any) => node.kind === 'container')
    expect(graphContainers.find((node: any) => node.name === 'api')?.stack).toMatchObject({
      id: db.container.stack.id,
      serviceKey: 'api',
      dependsOn: ['db'],
    })
    expect(graphContainers.find((node: any) => node.name === 'db')?.stack).toMatchObject({
      id: db.container.stack.id,
      serviceKey: 'db',
      dependsOn: [],
    })

    const secrets = await pool.query(
      `select key, value from plane_container_secrets
        where container_id=$1 order by key`,
      [api.container.containerId]
    )
    expect(secrets.rows.map((r) => r.key)).toEqual(['API_TOKEN'])
    const decrypted = secrets.rows.map((r) =>
      cipher.decrypt(r.value, secretContexts.containerSecret(api.container.containerId, r.key))
    )
    expect(decrypted).toEqual(['super-secret-token'])

    const desired = await app.request(`/api/internal/clusters/${cell}/of/desired`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(desired.status).toBe(200)
    const desiredBody = (await desired.json()) as any
    expect(desiredBody.containers?.length ?? 2).toBeGreaterThanOrEqual(2)
  })

  it('marks an already deployed revision as resumable instead of conflicting', async () => {
    const resumeCell = `cmp-resume-all-${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [resumeCell])
    await pool.query(
      `update plane_cells
          set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb
        where cell_id=$1`,
      [resumeCell]
    )
    const resumeCompose = `
name: resume-all
services:
  api:
    image: ghcr.io/acme/api:1.2.3
    expose: ["8080"]
`
    const resumeBase = `/api/v1/cells/${resumeCell}/teams/${team}/compose`
    const preview = await call('POST', `${resumeBase}/import`, { compose: resumeCompose })
    const deployed = await call('POST', `${resumeBase}/deploy`, {
      compose: resumeCompose,
      revision: preview.body.data.revision,
      confirm: true,
    })
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)

    const res = await call('POST', `${resumeBase}/import`, { compose: resumeCompose })
    expect(res.status).toBe(200)
    expect(res.body.data.canDeploy).toBe(true)
    const api = res.body.data.services.find((s: any) => s.name === 'api')
    expect(api.action).toBe('resume')
    expect(api.changes).toEqual([])
    expect(res.body.data.issues).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'compose_service_exists' })])
    )
  })

  it('still rejects a same-name container that belongs to another deployment', async () => {
    const conflictCell = `cmp-conflict-${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [conflictCell])
    await pool.query(
      `update plane_cells
          set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb
        where cell_id=$1`,
      [conflictCell]
    )
    const created = await call('POST', `/api/v1/cells/${conflictCell}/teams/${team}/containers`, {
      name: 'api',
      image: 'ghcr.io/acme/unrelated:1',
      ports: [{ name: 'http', containerPort: 9000 }],
      instance: 'basic',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)

    const conflictCompose = `
name: conflict
services:
  api:
    image: ghcr.io/acme/api:1.2.3
    expose: ["8080"]
`
    const conflictBase = `/api/v1/cells/${conflictCell}/teams/${team}/compose`
    const preview = await call('POST', `${conflictBase}/import`, { compose: conflictCompose })
    expect(preview.status).toBe(200)
    expect(preview.body.data.canDeploy).toBe(false)
    expect(preview.body.data.services[0].action).toBe('conflict')
    const deploy = await call('POST', `${conflictBase}/deploy`, {
      compose: conflictCompose,
      revision: preview.body.data.revision,
      confirm: true,
    })
    expect(deploy.status).toBe(409)
    expect(deploy.body.error?.code ?? deploy.body.code).toBe('OF_COMPOSE_NAME_CONFLICT')
    const live = await pool.query(
      `select name from plane_containers
        where cluster_id=$1 and deleted_at is null order by name`,
      [conflictCell]
    )
    expect(live.rows.map((row) => row.name)).toEqual(['api'])
  })

  it('adopts its own partial stack after a crash mid compose loop', async () => {
    const resumeCell = `cmp-resume-${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [resumeCell])
    await pool.query(
      `update plane_cells
          set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb
        where cell_id=$1`,
      [resumeCell]
    )
    const resumeCompose = `
name: resume
services:
  alpha:
    image: ghcr.io/acme/api:1.2.3
    expose: ["8080"]
  beta:
    image: ghcr.io/acme/api:1.2.4
    expose: ["8081"]
`
    const resumeBase = `/api/v1/cells/${resumeCell}/teams/${team}/compose`
    const preview = await call('POST', `${resumeBase}/import`, { compose: resumeCompose })
    expect(preview.status).toBe(200)
    const revision = preview.body.data.revision as string
    const deployed = await call('POST', `${resumeBase}/deploy`, {
      compose: resumeCompose,
      revision,
      confirm: true,
    })
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const intentId = composeDeployIntentId(resumeCell, team, revision)
    const alphaId = deployed.body.data.services.find((service: any) => service.name === 'alpha')
      .container.containerId as string

    // Model a plane death after alpha committed but before beta existed. The
    // progress JSON is deliberately empty: the container's intent tag is the
    // authoritative evidence and must be enough to adopt it.
    expect(
      (
        await call(
          'DELETE',
          `/api/v1/cells/${resumeCell}/teams/${team}/containers/beta?purgeVolumes=1`
        )
      ).status
    ).toBe(200)
    await pool.query(
      `update plane_compose_deploy_intents
          set status='deploying', completed_names='[]'::jsonb,
              completed_at=null, interrupted_at=null, error=null
        where intent_id=$1`,
      [intentId]
    )

    const retryPreview = await call('POST', `${resumeBase}/import`, { compose: resumeCompose })
    expect(retryPreview.status).toBe(200)
    expect(retryPreview.body.data.canDeploy).toBe(true)
    expect(
      retryPreview.body.data.services.map((service: any) => [service.name, service.action])
    ).toEqual([
      ['alpha', 'resume'],
      ['beta', 'create'],
    ])
    const retry = await call('POST', `${resumeBase}/deploy`, {
      compose: resumeCompose,
      revision,
      confirm: true,
    })
    expect(retry.status, JSON.stringify(retry.body)).toBe(201)
    expect(retry.body.data.services.map((service: any) => service.name)).toEqual(['alpha', 'beta'])
    expect(
      retry.body.data.services.find((service: any) => service.name === 'alpha').container
        .containerId
    ).toBe(alphaId)
    const betaLive = await pool.query(
      `select name from plane_containers
        where cluster_id=$1 and deleted_at is null order by name`,
      [resumeCell]
    )
    expect(betaLive.rows.map((row) => row.name)).toEqual(['alpha', 'beta'])
    const intent = await pool.query(
      `select status, completed_names from plane_compose_deploy_intents where intent_id=$1`,
      [intentId]
    )
    expect(intent.rows[0]).toMatchObject({
      status: 'deployed',
      completed_names: ['alpha', 'beta'],
    })
  })

  it('marks an abandoned intent interrupted, then rolls back its tagged containers', async () => {
    const orphanCell = `cmp-orphan-${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [orphanCell])
    await pool.query(
      `update plane_cells
          set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb
        where cell_id=$1`,
      [orphanCell]
    )
    const orphanCompose = `
name: orphan
services:
  alpha:
    image: ghcr.io/acme/api:1.2.3
    expose: ["8080"]
`
    const orphanBase = `/api/v1/cells/${orphanCell}/teams/${team}/compose`
    const preview = await call('POST', `${orphanBase}/import`, { compose: orphanCompose })
    const revision = preview.body.data.revision as string
    const deployed = await call('POST', `${orphanBase}/deploy`, {
      compose: orphanCompose,
      revision,
      confirm: true,
    })
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const intentId = composeDeployIntentId(orphanCell, team, revision)
    await pool.query(
      `update plane_compose_deploy_intents
          set status='deploying', completed_names='[]'::jsonb,
              completed_at=null, interrupted_at=null, error=null
        where intent_id=$1`,
      [intentId]
    )

    const recoveryDeps = { pool, signing, metrics: testMetricsStore() }
    const blocker = await pool.connect()
    try {
      await blocker.query('select pg_advisory_lock(hashtextextended($1, 0))', [
        `compose-deploy:${orphanCell}:${team}:${revision}`,
      ])
      const active = await reconcileInterruptedComposeDeploys(recoveryDeps)
      expect(active.active).toBeGreaterThanOrEqual(1)
      const stillDeploying = await pool.query(
        `select status from plane_compose_deploy_intents where intent_id=$1`,
        [intentId]
      )
      expect(stillDeploying.rows[0].status).toBe('deploying')
      expect(
        (
          await pool.query(
            `select name from plane_containers
              where cluster_id=$1 and deleted_at is null`,
            [orphanCell]
          )
        ).rowCount
      ).toBe(1)
    } finally {
      await blocker.query('select pg_advisory_unlock(hashtextextended($1, 0))', [
        `compose-deploy:${orphanCell}:${team}:${revision}`,
      ])
      blocker.release()
    }
    const first = await reconcileInterruptedComposeDeploys(recoveryDeps)
    expect(first.interrupted).toBeGreaterThanOrEqual(1)
    const interrupted = await pool.query(
      `select status, interrupted_at from plane_compose_deploy_intents where intent_id=$1`,
      [intentId]
    )
    expect(interrupted.rows[0].status).toBe('interrupted')
    expect(interrupted.rows[0].interrupted_at).not.toBeNull()
    expect(
      (
        await pool.query(
          `select name from plane_containers
            where cluster_id=$1 and deleted_at is null`,
          [orphanCell]
        )
      ).rowCount
    ).toBe(1)

    const second = await reconcileInterruptedComposeDeploys(recoveryDeps, {
      now: Date.now() + COMPOSE_DEPLOY_RECOVERY_GRACE_MS,
    })
    expect(second.rolledBack).toBeGreaterThanOrEqual(1)
    const rolledBack = await pool.query(
      `select status from plane_compose_deploy_intents where intent_id=$1`,
      [intentId]
    )
    expect(rolledBack.rows[0].status).toBe('rolled_back')
    expect(
      (
        await pool.query(
          `select name from plane_containers
            where cluster_id=$1 and deleted_at is null`,
          [orphanCell]
        )
      ).rowCount
    ).toBe(0)
    const audit = await pool.query(
      `select action from plane_audit_events
        where resource_kind='compose_deploy' and resource_id=$1
        order by id`,
      [intentId]
    )
    expect(audit.rows.map((row) => row.action)).toEqual([
      'compose.deploy.interrupted',
      'compose.deploy.rolled_back',
    ])
  })

  it('keeps a deployed stack when a replay of its revision fails', async () => {
    const keepCell = `cmp-keep-${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [keepCell])
    await pool.query(
      `update plane_cells
          set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb
        where cell_id=$1`,
      [keepCell]
    )
    const keepCompose = `
name: keep
services:
  alpha:
    image: ghcr.io/acme/api:1.2.3
    expose: ["8080"]
`
    const keepBase = `/api/v1/cells/${keepCell}/teams/${team}/compose`
    const preview = await call('POST', `${keepBase}/import`, { compose: keepCompose })
    const revision = preview.body.data.revision as string
    const deployed = await call('POST', `${keepBase}/deploy`, {
      compose: keepCompose,
      revision,
      confirm: true,
    })
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(201)
    const intentId = composeDeployIntentId(keepCell, team, revision)

    // The user edits the deployed service, so a replay of the same file now
    // conflicts with it instead of adopting it.
    await pool.query(
      `update plane_container_deployments
          set spec = jsonb_set(spec, '{env}', coalesce(spec->'env', '[]'::jsonb) || '[{"name":"EDITED","value":"1"}]'::jsonb)
        where deployment_id = (
          select active_deployment_id from plane_containers
           where cluster_id=$1 and name='alpha' and deleted_at is null)`,
      [keepCell]
    )
    const replay = await call('POST', `${keepBase}/deploy`, {
      compose: keepCompose,
      revision,
      confirm: true,
    })
    expect(replay.status, JSON.stringify(replay.body)).toBe(409)
    expect(replay.body.error?.code ?? replay.body.code).toBe('OF_COMPOSE_NAME_CONFLICT')
    const intent = await pool.query(
      `select status from plane_compose_deploy_intents where intent_id=$1`,
      [intentId]
    )
    expect(intent.rows[0].status).toBe('deployed')

    const recoveryDeps = { pool, signing, metrics: testMetricsStore() }
    await reconcileInterruptedComposeDeploys(recoveryDeps, {
      now: Date.now() + 2 * COMPOSE_DEPLOY_RECOVERY_GRACE_MS,
    })
    const live = await pool.query(
      `select name from plane_containers
        where cluster_id=$1 and deleted_at is null`,
      [keepCell]
    )
    expect(live.rows.map((row) => row.name)).toEqual(['alpha'])
    expect(
      (
        await pool.query(`select status from plane_compose_deploy_intents where intent_id=$1`, [
          intentId,
        ])
      ).rows[0].status
    ).toBe('deployed')
  })

  it('compensates a partially deployed stack so the same file can be retried', async () => {
    // The first service deploys, the second one's image cannot be resolved.
    // The first must be rolled back instead of leaving a name that blocks
    // every retry.
    const partialCell = `cmp-partial-${suffix}`
    await pool.query('insert into plane_cells (cell_id, cluster_id) values ($1,$1)', [partialCell])
    await pool.query(
      `update plane_cells
          set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb
        where cell_id=$1`,
      [partialCell]
    )
    const partialCompose = `
name: partial
services:
  web:
    image: ghcr.io/acme/api:1.2.3
    expose: ["8080"]
  broken:
    image: ghcr.io/acme/missing-image:1
    expose: ["8080"]
`
    const partialBase = `/api/v1/cells/${partialCell}/teams/${team}/compose`
    const preview = await call('POST', `${partialBase}/import`, { compose: partialCompose })
    expect(preview.status).toBe(200)
    expect(preview.body.data.canDeploy).toBe(true)

    const deploy = await call('POST', `${partialBase}/deploy`, {
      compose: partialCompose,
      revision: preview.body.data.revision,
      confirm: true,
    })
    expect(deploy.status).toBe(422)
    expect(deploy.body.error?.code ?? deploy.body.code).toBe('OF_IMAGE_UNRESOLVED')
    const live = await pool.query(
      'select name from plane_containers where cluster_id=$1 and deleted_at is null',
      [partialCell]
    )
    expect(live.rowCount).toBe(0)
    const rows = await pool.query(
      'select name, deleted_at from plane_containers where cluster_id=$1',
      [partialCell]
    )
    expect(rows.rows.map((row) => row.name)).toEqual(['web'])
    expect(rows.rows[0].deleted_at).not.toBeNull()

    // The names are free again: a retry reports the real cause, not a
    // compose name conflict from the half-deployed stack.
    const retry = await call('POST', `${partialBase}/deploy`, {
      compose: partialCompose,
      revision: preview.body.data.revision,
      confirm: true,
    })
    expect(retry.status).toBe(422)
    expect(retry.body.error?.code ?? retry.body.code).toBe('OF_IMAGE_UNRESOLVED')
  })
})
