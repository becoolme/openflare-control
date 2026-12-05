/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Standalone containers: create (auto project + production environment),
 * capability gate, desired-state emission, secrets via render-inputs,
 * deployments/rollback, domains, RBAC, cross-environment SERVICE refusal and
 * deletion tombstones.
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
import { collectRenderInputs } from './renderInputs.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'standalone-e2e-token'
const DIGEST = 'sha256:' + 'a'.repeat(64)
const DIGEST2 = 'sha256:' + 'b'.repeat(64)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('standalone containers e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `ctr-${suffix}`
  const bareCell = `ctr-bare-${suffix}`
  const team = `ctr-team-${suffix}`
  const cipher = createSecretsCipher('test-secrets-cipher-key-0001')
  const resolved: string[] = []
  const resolvedCredentials: unknown[] = []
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
    const res = await app.request(`/api/internal/clusters/${cell}/vrt/desired`, {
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
      secrets: cipher,
      signing: resolvePlaneSigningKey('standalone-signing-secret-0123456789abcdef'),
      defaultWorkerDomain: 'apps.example.test',
      resolveHostnameTxt: async () => [['txt-ok']],
      resolveImageDigest: async (image, opts) => {
        resolved.push(image)
        resolvedCredentials.push(opts?.credential)
        return image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${DIGEST}`
      },
    })
    for (const c of [cell, bareCell]) {
      await pool.query(
        'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
        [c]
      )
      await pool.query(
        `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
           on conflict (cell_id) do update set token_hash=excluded.token_hash`,
        [c, createHash('sha256').update(TOKEN).digest('hex')]
      )
    }
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  it('refuses cells without the standaloneContainers capability', async () => {
    const res = await call(
      'POST',
      `/api/v1/cells/${bareCell}/teams/${team}/containers`,
      createBody('nope')
    )
    expect(res.status).toBe(409)
    expect(res.body.error?.code ?? res.body.code).toBe('standalone_containers_unsupported')
    const left = await pool.query('select 1 from plane_containers where cluster_id=$1', [bareCell])
    expect(left.rowCount).toBe(0)
  })

  it('rejects privileged or unknown spec fields', async () => {
    expect((await call('POST', base, createBody('bad', { privileged: true }))).status).toBe(400)
    expect(
      (
        await call(
          'POST',
          base,
          createBody('bad', {
            volumes: [{ name: 'v', mountPath: '/data', sizeGb: 1 }],
            replicas: 2,
          })
        )
      ).status
    ).toBe(400)
  })

  it('creates a container with an auto project, production env, secrets and domains', async () => {
    const res = await call(
      'POST',
      base,
      createBody('shop', {
        env: [{ name: 'MODE', value: 'prod' }],
        secrets: [{ name: 'DB_PASSWORD', value: 'hunter2' }],
        volumes: [{ name: 'data', mountPath: '/data', sizeGb: 5 }],
        autoDomain: true,
        domains: [{ hostname: 'shop.customer.test', portName: 'http' }],
      })
    )
    expect(res.status).toBe(201)
    const { container, deployment, revision } = res.body.data
    expect(container).toMatchObject({
      name: 'shop',
      projectName: 'shop',
      environmentName: 'production',
      status: 'ACTIVE',
      secrets: ['DB_PASSWORD'],
    })
    expect(container.containerId).toMatch(/^ctr_/)
    expect(container.spec.imageDigest).toBe(`ghcr.io/acme/api@${DIGEST}`)
    expect(container.spec.image).toBe('ghcr.io/acme/api:1.2.3')
    expect(deployment).toMatchObject({ cause: 'CREATE', active: true })
    expect(typeof revision).toBe('number')
    const hosts = Object.fromEntries(container.hostnames.map((h: any) => [h.hostname, h]))
    expect(hosts['shop.apps.example.test']).toMatchObject({ status: 'VERIFIED', kind: 'MANAGED' })
    expect(hosts['shop.customer.test']).toMatchObject({ status: 'PENDING', kind: 'CUSTOM' })
    expect(hosts['shop.customer.test'].verification.name).toBe('_openflare.shop.customer.test')

    const project = await call('GET', `/api/v1/teams/${team}/projects/shop`)
    expect(project.status).toBe(200)
    const audit = await pool.query(
      `select action, detail from plane_audit_events where team_id=$1 and target_id=$2`,
      [team, container.containerId]
    )
    expect(audit.rows[0].action).toBe('container.create')
    expect(JSON.stringify(audit.rows[0].detail)).not.toContain('hunter2')

    // Duplicate name → 409.
    expect((await call('POST', base, createBody('shop'))).status).toBe(409)
  })

  it('publishes networks, standalone containers and secret refs', async () => {
    const envelope = await desired()
    const tenant = envelope.payload.tenants.find((t: any) => t.tenantId === team)
    expect(tenant.networks).toHaveLength(1)
    const ctr = tenant.standaloneContainers.find((x: any) => x.name === 'shop')
    expect(ctr.image).toBe(`ghcr.io/acme/api@${DIGEST}`)
    expect(ctr.networkId).toBe(tenant.networks[0].networkId)
    const secretEnv = ctr.env.find((e: any) => e.name === 'DB_PASSWORD')
    expect(secretEnv.secretRef).toBe(`ctrsec:${ctr.containerId}:DB_PASSWORD`)
    expect(ctr.env.find((e: any) => e.name === 'MODE').value).toBe('prod')
    expect(ctr.routes.map((r: any) => r.hostname)).toEqual(['shop.apps.example.test'])
    const inputs = await collectRenderInputs(pool, cell, cipher)
    expect(inputs.tenants[team]?.secrets[secretEnv.secretRef]).toBe('hunter2')
  })

  it('verifies a custom domain and routes it', async () => {
    await pool.query(
      `update plane_hostnames set verification_token='txt-ok' where hostname='shop.customer.test'`
    )
    const res = await call('POST', `${base}/shop/domains/shop.customer.test/verify`)
    expect(res.status).toBe(200)
    const envelope = await desired()
    const tenant = envelope.payload.tenants.find((t: any) => t.tenantId === team)
    const ctr = tenant.standaloneContainers.find((x: any) => x.name === 'shop')
    expect(ctr.routes.map((r: any) => r.hostname).sort()).toEqual([
      'shop.apps.example.test',
      'shop.customer.test',
    ])
    // A worker can never claim a container's hostname.
    const taken = await call('POST', `${base}/shop/domains`, {
      hostname: 'shop.customer.test',
      portName: 'nope',
    })
    expect(taken.status).toBe(400)
  })

  it('deploys, edits vars/secrets, restarts and rolls back', async () => {
    const first = (await call('GET', `${base}/shop`)).body.data.container.activeDeploymentId
    const patched = await call('PATCH', `${base}/shop`, { image: `ghcr.io/acme/api@${DIGEST2}` })
    expect(patched.status).toBe(200)
    expect(patched.body.data.deployment.cause).toBe('UPDATE')
    expect(patched.body.data.container.spec.imageDigest).toBe(`ghcr.io/acme/api@${DIGEST2}`)

    const v = await call('PUT', `${base}/shop/vars/LEVEL`, { value: 'debug' })
    expect(v.status).toBe(200)
    expect(v.body.data).toMatchObject({ key: 'LEVEL', value: 'debug' })
    const vars = await call('GET', `${base}/shop/vars`)
    expect(vars.body.data.vars).toEqual([
      { key: 'LEVEL', value: 'debug' },
      { key: 'MODE', value: 'prod' },
    ])
    // A var may not shadow a secret.
    expect((await call('PUT', `${base}/shop/vars/DB_PASSWORD`, { value: 'x' })).status).toBe(400)
    expect((await call('PUT', `${base}/shop/secrets/TOKEN`, { value: 's3cret' })).status).toBe(200)
    expect((await call('GET', `${base}/shop/secrets`)).body.data.keys).toEqual([
      'DB_PASSWORD',
      'TOKEN',
    ])
    expect((await call('DELETE', `${base}/shop/secrets/TOKEN`)).status).toBe(200)
    expect((await call('DELETE', `${base}/shop/vars/LEVEL`)).status).toBe(200)

    const restarted = await call('POST', `${base}/shop/restart`)
    expect(restarted.status).toBe(200)
    expect(restarted.body.data.deployment.cause).toBe('RESTART')

    const rolled = await call('POST', `${base}/shop/rollback`, { deploymentId: first })
    expect(rolled.status).toBe(200)
    expect(rolled.body.data.container.spec.imageDigest).toBe(`ghcr.io/acme/api@${DIGEST}`)
    const list = await call('GET', `${base}/shop/deployments`)
    expect(list.body.data.deployments.map((d: any) => d.cause)).toEqual([
      'ROLLBACK',
      'RESTART',
      'CONFIG',
      'SECRETS',
      'SECRETS',
      'CONFIG',
      'UPDATE',
      'CREATE',
    ])
    expect((await call('POST', `${base}/shop/rollback`, { deploymentId: 'dep_x' })).status).toBe(
      404
    )
    // A routed port cannot disappear.
    expect(
      (await call('PATCH', `${base}/shop`, { ports: [{ name: 'web', containerPort: 80 }] })).status
    ).toBe(409)
    // Container stdout/stderr arrives through the normal log ingest under
    // `ctr:<containerId>`; the route only shows this container's records.
    const shopId = (await call('GET', `${base}/shop`)).body.data.container.containerId
    const ingest = await call('POST', `/api/internal/clusters/${cell}/vrt/logs`, {
      podId: 'standalone',
      bootId: 'ofc-shop-a',
      records: [
        {
          workerId: `ctr:${shopId}`,
          seq: 1,
          tsMs: 1000,
          level: 'info',
          kind: 'stdout',
          message: 'listening',
        },
        {
          workerId: `ctr:${shopId}`,
          seq: 2,
          tsMs: 2000,
          level: 'error',
          kind: 'stderr',
          message: 'boom',
        },
        {
          workerId: 'ctr:other',
          seq: 3,
          tsMs: 3000,
          level: 'info',
          kind: 'stdout',
          message: 'not mine',
        },
      ],
    })
    expect(ingest.status).toBe(200)
    const logs = await call('GET', `${base}/shop/logs?workerId=ctr:other`)
    expect(logs.status).toBe(200)
    expect(logs.body.data.logs.map((l: any) => l.message)).toEqual(['boom', 'listening'])
    const errs = await call('GET', `${base}/shop/logs?level=error`)
    expect(errs.body.data.logs.map((l: any) => [l.kind, l.message])).toEqual([['stderr', 'boom']])
    expect((await call('GET', `${base}/nope/logs`)).status).toBe(404)
    expect((await call('GET', `${base}/shop/logs?since=5&until=1`)).status).toBe(400)
    const vols = await call('GET', `${base}/shop/volumes`)
    expect(vols.body.data.volumes).toMatchObject([{ name: 'data', sizeGb: 5, mountPath: '/data' }])
  })

  it('lists standalone and worker-backed containers on the cell', async () => {
    const all = await call('GET', `/api/v1/cells/${cell}/containers?teamId=${team}`)
    expect(all.status).toBe(200)
    expect(all.body.data.containers.find((x: any) => x.name === 'shop')).toMatchObject({
      kind: 'standalone',
      projectName: 'shop',
      environmentName: 'production',
    })
    const workersOnly = await call('GET', `/api/v1/cells/${cell}/containers?kind=worker`)
    expect(workersOnly.body.data.containers.every((x: any) => x.kind === 'worker')).toBe(true)
    const graph = await call(
      'GET',
      `/api/v1/teams/${team}/projects/shop/environments/production/graph`
    )
    expect(graph.body.data.nodes).toContainEqual(
      expect.objectContaining({ kind: 'container', name: 'shop' })
    )
  })

  it('ingests runner status as a full per-cell snapshot', async () => {
    const shop = (await call('GET', `${base}/shop`)).body.data.container
    expect(shop.runtime).toBeNull()
    const path = `/api/internal/clusters/${cell}/vrt/containers/status`
    const entry = (extra: Record<string, unknown> = {}) => ({
      tenantId: team,
      containerId: shop.containerId,
      deploymentId: shop.activeDeploymentId,
      desiredReplicas: 1,
      readyReplicas: 1,
      instances: [
        {
          id: 'ofc-shop-0',
          deploymentId: shop.activeDeploymentId,
          state: 'ready',
          restarts: 2,
          startedAt: 1_700_000_000,
        },
      ],
      ...extra,
    })
    const now = Date.now()
    const push = await call('POST', path, {
      observedAtMs: now,
      revision: 9,
      containers: [
        entry(),
        // Another tenant naming our container, and an unknown container: ignored.
        entry({ tenantId: 'someone-else' }),
        entry({ containerId: 'ctr_unknown' }),
      ],
    })
    expect(push.status).toBe(200)
    expect(push.body.data).toEqual({ stored: true, accepted: 1, ignored: 2 })

    const got = (await call('GET', `${base}/shop`)).body.data.container.runtime
    expect(got).toMatchObject({
      deploymentId: shop.activeDeploymentId,
      desiredReplicas: 1,
      readyReplicas: 1,
      error: null,
      instances: [
        {
          id: 'ofc-shop-0',
          state: 'ready',
          restarts: 2,
          startedAt: new Date(1_700_000_000_000).toISOString(),
          lastExit: null,
        },
      ],
    })
    const listed = await call('GET', `/api/v1/cells/${cell}/containers?kind=standalone`)
    expect(listed.body.data.containers.find((x: any) => x.name === 'shop').runtime).toMatchObject({
      readyReplicas: 1,
    })

    // An older push is acknowledged but changes nothing.
    const stale = await call('POST', path, {
      observedAtMs: now - 1000,
      revision: 8,
      containers: [],
    })
    expect(stale.body.data.stored).toBe(false)
    expect((await call('GET', `${base}/shop`)).body.data.container.runtime).not.toBeNull()

    // A newer push replaces the state: crash-looping, then gone.
    await call('POST', path, {
      observedAtMs: now + 1000,
      revision: 9,
      containers: [
        entry({
          readyReplicas: 0,
          error: 'container exited',
          instances: [
            {
              id: 'ofc-shop-0',
              deploymentId: shop.activeDeploymentId,
              state: 'backoff',
              restarts: 3,
              lastExit: 137,
            },
          ],
        }),
      ],
    })
    const crashed = (await call('GET', `${base}/shop`)).body.data.container.runtime
    expect(crashed).toMatchObject({ readyReplicas: 0, error: 'container exited' })
    expect(crashed.instances).toEqual([
      expect.objectContaining({ state: 'backoff', lastExit: 137, startedAt: null }),
    ])
    await call('POST', path, { observedAtMs: now + 2000, revision: 10, containers: [] })
    expect((await call('GET', `${base}/shop`)).body.data.container.runtime).toBeNull()

    // Bad token and malformed bodies are refused.
    expect((await call('POST', path, { observedAtMs: now }, 'Bearer nope')).status).toBe(401)
    expect(
      (await call('POST', path, { observedAtMs: now + 3000, revision: 1, containers: 'x' })).status
    ).toBe(400)
  })

  it('applies API-key scopes and member roles', async () => {
    const key = async (scopes: string[]) => {
      const res = await call('POST', '/api/v1/api-keys', { label: `k-${scopes.join('-')}`, scopes })
      expect(res.status).toBe(201)
      return res.body.data.key.token as string
    }
    const reader = await key(['containers:read'])
    expect((await call('GET', `${base}/shop`, undefined, `Bearer ${reader}`)).status).toBe(200)
    expect((await call('POST', `${base}/shop/restart`, undefined, `Bearer ${reader}`)).status).toBe(
      403
    )
    const writer = await key(['containers:write'])
    expect((await call('POST', `${base}/shop/restart`, undefined, `Bearer ${writer}`)).status).toBe(
      200
    )

    const member = async (login: string, role: string) => {
      const res = await call('POST', '/api/v1/members', { login, teamId: team, role })
      expect(res.status).toBe(201)
      return res.body.data.credential as string
    }
    const tag = suffix.replace(/-/g, '').slice(-12)
    const viewer = await member(`cv${tag}`, 'viewer')
    const deployer = await member(`cd${tag}`, 'deployer')
    expect((await call('GET', `${base}/shop`, undefined, `Bearer ${viewer}`)).status).toBe(200)
    expect((await call('POST', `${base}/shop/restart`, undefined, `Bearer ${viewer}`)).status).toBe(
      403
    )
    expect(
      (await call('POST', `${base}/shop/restart`, undefined, `Bearer ${deployer}`)).status
    ).toBe(403)
    expect(
      (await call('PATCH', `/api/v1/teams/${team}`, { allowMemberContainerDeploy: true })).status
    ).toBe(200)
    expect(
      (await call('POST', `${base}/shop/restart`, undefined, `Bearer ${deployer}`)).status
    ).toBe(200)
    expect((await call('POST', `${base}/shop/restart`, undefined, `Bearer ${viewer}`)).status).toBe(
      403
    )
  })

  it('manages team registry credentials and projects them into render-inputs', async () => {
    const creds = `/api/v1/teams/${team}/registry-credentials`
    const bad = await call('POST', creds, {
      name: 'ghcr',
      registry: 'ghcr.io',
      username: 'bot',
      password: 'pat-1',
      repositoryPrefix: 'acme',
    })
    expect(bad.status).toBe(400)
    const hub = await call('POST', creds, {
      name: 'hub',
      registry: 'index.docker.io',
      username: 'bot',
      password: 'hub-pass',
      repositoryPrefix: 'acme/',
    })
    expect(hub.status).toBe(201)
    expect(hub.body.data.registry).toBe('docker.io')
    const created = await call('POST', creds, {
      name: 'ghcr',
      registry: 'GHCR.io',
      username: 'bot',
      password: 'pat-1',
      repositoryPrefix: 'acme/',
    })
    expect(created.status).toBe(201)
    const ref = created.body.data.credentialRef as string
    expect(ref).toMatch(/^rc_[0-9a-f]{24}$/)
    expect(created.body.data).not.toHaveProperty('password')
    expect((await call('POST', creds, { ...created.body.data, password: 'x' })).status).toBe(400)
    const stored = await pool.query(
      'select password from plane_registry_credentials where credential_ref=$1',
      [ref]
    )
    expect(stored.rows[0].password).not.toContain('pat-1')

    // Another team can neither see nor borrow the credential.
    const otherTeam = `ctr-other-${suffix}`
    expect(
      (await call('POST', '/api/v1/teams', { teamId: otherTeam, name: otherTeam })).status
    ).toBe(201)
    expect(
      (await call('GET', `/api/v1/teams/${otherTeam}/registry-credentials/${ref}`)).status
    ).toBe(404)
    const borrow = await call(
      'POST',
      `/api/v1/cells/${cell}/teams/${otherTeam}/containers`,
      createBody('borrow', { imageCredentialRef: ref })
    )
    expect(borrow.status).toBe(422)
    expect(borrow.body.error?.code ?? borrow.body.code).toBe('VRT_REGISTRY_CREDENTIAL_NOT_FOUND')
    expect(
      (await call('POST', base, createBody('ghost', { imageCredentialRef: 'ghcr-pull' }))).status
    ).toBe(422)

    resolvedCredentials.length = 0
    const priv = await call('POST', base, createBody('private', { imageCredentialRef: ref }))
    expect(priv.status).toBe(201)
    expect(resolvedCredentials[0]).toEqual({
      registry: 'ghcr.io',
      username: 'bot',
      password: 'pat-1',
      repositoryPrefix: 'acme/',
    })

    const before = await collectRenderInputs(pool, cell, cipher)
    expect(before.containerRegistry?.[ref]).toEqual({
      schema: 'vrt-container-registry-credential/v1',
      registry: 'ghcr.io',
      username: 'bot',
      password: 'pat-1',
      repositoryPrefix: 'acme/',
      credentialRevision: 1,
    })
    // Unreferenced credentials never leave the plane.
    expect(Object.keys(before.containerRegistry ?? {})).toEqual([ref])

    const listed = await call('GET', creds)
    const entry = listed.body.data.credentials.find((x: any) => x.credentialRef === ref)
    expect(entry.usedBy).toEqual([{ kind: 'container', cellId: cell, name: 'private' }])
    expect(JSON.stringify(listed.body)).not.toContain('pat-1')

    const rotated = await call('PATCH', `${creds}/${ref}`, { password: 'pat-2' })
    expect(rotated.status).toBe(200)
    expect(rotated.body.data.revision).toBe(2)
    const after = await collectRenderInputs(pool, cell, cipher)
    expect(after.containerRegistry?.[ref]?.password).toBe('pat-2')
    expect(after.containerRegistry?.[ref]?.credentialRevision).toBe(2)
    expect(after.fingerprint).not.toBe(before.fingerprint)

    expect((await call('DELETE', `${creds}/${ref}`)).status).toBe(409)
    const unused = await call('DELETE', `${creds}/${hub.body.data.credentialRef}`)
    expect(unused.status).toBe(200)

    // Switching the credential re-checks ownership; clearing it releases it.
    expect(
      (await call('PATCH', `${base}/private`, { imageCredentialRef: 'rc_' + '0'.repeat(24) }))
        .status
    ).toBe(422)
    expect((await call('PATCH', `${base}/private`, { imageCredentialRef: null })).status).toBe(200)
    expect((await call('DELETE', `${creds}/${ref}`)).status).toBe(200)
    expect((await collectRenderInputs(pool, cell, cipher)).containerRegistry).toBeUndefined()

    const reader = await call('POST', '/api/v1/api-keys', {
      label: `rc-read-${suffix}`,
      scopes: ['containers:read'],
    })
    const readerAuth = `Bearer ${reader.body.data.key.token}`
    expect((await call('GET', creds, undefined, readerAuth)).status).toBe(200)
    expect(
      (
        await call(
          'POST',
          creds,
          { name: 'x', registry: 'ghcr.io', username: 'u', password: 'p', repositoryPrefix: 'a/' },
          readerAuth
        )
      ).status
    ).toBe(403)
  })

  it('refuses SERVICE bindings to a container in another environment (S11)', async () => {
    const other = await call(
      'POST',
      base,
      createBody('svc', { project: 'shop', environment: 'staging' })
    )
    expect(other.status).toBe(201)
    const [prod] = (
      await pool.query(
        `select e.environment_id from plane_project_environments e join plane_projects p using (project_id)
          where p.team_id=$1 and p.name='shop' and e.name='production'`,
        [team]
      )
    ).rows
    const id = `${team}:caller`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_id) values ($1,$2,$3,'caller',$4)`,
      [id, team, cell, prod.environment_id]
    )
    for (const [vid, target] of [
      ['v-cross', 'svc'],
      ['v-same', 'shop'],
    ])
      await pool.query(
        `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, row)
         values ($1,$2,$3,$4,$5)`,
        [
          vid + suffix,
          id,
          '0'.repeat(64),
          createHash('sha256').update(String(vid)).digest('hex'),
          {
            compatibilityDate: '2026-01-01',
            compatibilityFlags: [],
            bundleSha256: '0'.repeat(64),
            crons: [],
            quotas: { cpuMs: 50, memoryMb: 128, subrequests: 50, outboundConnections: 16 },
            bindings: [{ type: 'SERVICE', name: 'BACKEND', resourceId: `${team}:${target}` }],
          },
        ]
      )
    const activate = (vid: string) =>
      call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/workers/caller/versions/${vid + suffix}/activate`
      )
    const cross = await activate('v-cross')
    expect(cross.status).toBe(409)
    expect(JSON.stringify(cross.body)).toContain('SERVICE_TARGET_CROSS_ENVIRONMENT')
    const same = await activate('v-same')
    expect(same.status).toBe(200)
    const caller = (await desired()).payload.tenants
      .find((t: any) => t.tenantId === team)
      .workers.find((w: any) => w.name === 'caller')
    expect(caller.networkId).toBeDefined()
    expect(caller.bindings).toContainEqual(
      expect.objectContaining({ type: 'containerService', name: 'BACKEND' })
    )
    // A bound container cannot be deleted from under its caller.
    const refused = await call('DELETE', `${base}/shop`)
    expect(refused.status).toBe(409)
    await pool.query('update plane_workers set active_version_id=null where id=$1', [id])
  })

  it('deletes with tombstones and retained or purged volumes', async () => {
    const [row] = (
      await pool.query('select container_id from plane_containers where team_id=$1 and name=$2', [
        team,
        'shop',
      ])
    ).rows
    const res = await call('DELETE', `${base}/shop`)
    expect(res.status).toBe(200)
    expect((await call('GET', `${base}/shop`)).status).toBe(404)
    const vol = await pool.query(
      'select retain_until, purged_at from plane_container_volumes where container_id=$1',
      [row.container_id]
    )
    expect(vol.rows[0].retain_until).not.toBeNull()
    expect(vol.rows[0].purged_at).toBeNull()
    const hosts = await pool.query('select 1 from plane_hostnames where container_id=$1', [
      row.container_id,
    ])
    expect(hosts.rowCount).toBe(0)
    const envelope = await desired()
    expect(envelope.payload.containerDeletions).toContainEqual(
      expect.objectContaining({ containerId: row.container_id })
    )
    // Name is free again after delete.
    const again = await call('POST', base, createBody('shop'))
    expect(again.status).toBe(201)
    const purge = await call('DELETE', `${base}/svc?purgeVolumes=1`)
    expect(purge.status).toBe(200)
  })
})
