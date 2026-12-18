/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Standalone containers: create (auto project + production environment),
 * capability gate, desired-state emission, secrets via render-inputs,
 * deployments/rollback, domains, RBAC, cross-environment SERVICE refusal and
 * deletion tombstones.
 */
process.env.OPENFLARE_APP_CATALOG_FILE =
  process.env.OPENFLARE_APP_CATALOG_FILE ??
  new URL('../test-fixtures/app-catalog.v1.json', import.meta.url).pathname

import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  OfControlError,
  signAndRecordCellPublication,
  OF_MAX_CONTAINER_DELETIONS,
  type BundleStore,
  type SnapshotSigningContext,
} from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { collectRenderInputs } from './renderInputs.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  CUSTOM_DOMAIN_BIND_MAX_PER_TEAM_PER_WINDOW,
  MAX_CUSTOM_DOMAINS_PER_CONTAINER,
  MAX_CUSTOM_DOMAINS_PER_TEAM,
} from './containerSpec.js'
import type { TlsProbeResult } from './tlsProbe.js'
import { auditContainerTls } from './containerTlsAudit.js'
import { runTlsVerificationSweep } from './tlsVerification.js'
import {
  certificateCoversNames,
  inspectPostgresServerCertificate,
  issuePostgresServerCertificate,
  postgresCertificateMatchesPrivateKey,
} from './postgresTls.js'
import { rotatePostgresTemplateCertificatesOnce } from './postgresTlsRotation.js'
import { base32Decode, hotp, totpStep } from './mfa/totp.js'
import { resetCatalogCacheForTests } from './appCatalog.js'
import { secretContexts } from './secretContexts.js'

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
  let store: ReturnType<typeof createPlaneStore>
  let signing: SnapshotSigningContext
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `ctr-${suffix}`
  const bareCell = `ctr-bare-${suffix}`
  const team = `ctr-team-${suffix}`
  // Hostnames are globally unique across teams and keep a release cooldown,
  // so this file must not reuse fixed names from an earlier run on the
  // same database.
  const workerDomain = `apps-${suffix}.example.test`
  const customDomainZone = `customer-${suffix}.test`
  const cipher = createSecretsCipher('test-secrets-cipher-key-0001')
  const resolved: string[] = []
  const resolvedCredentials: unknown[] = []
  // One-shot hook run inside image resolution: lets a test change grants
  // after admission but before the mutation transaction begins.
  let resolveHook: (() => Promise<void>) | null = null
  /** Images whose digest resolution fails, to inject a failure inside create. */
  const failingImages = new Set<string>()
  const tlsProbeResults = new Map<string, TlsProbeResult>()
  const dnsTxt = new Map<string, string[][]>()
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

  async function rollbackWithConfirmation(path: string, deploymentId: string) {
    const planned = await call('GET', `${path}/rollback/${deploymentId}/plan`)
    expect(planned.status).toBe(200)
    const plan = planned.body.data.plan
    expect(plan.rollbackable).toBe(true)
    return call('POST', `${path}/rollback`, {
      deploymentId,
      confirmation: {
        activeDeploymentId: plan.activeDeploymentId,
        mode: plan.mode,
        envDiff: planned.body.data.envDiff,
      },
    })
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
    store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey('standalone-signing-secret-0123456789abcdef')
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    app = createApp({
      metrics: testMetricsStore(),
      store,
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: cipher,
      signing,
      activationAckTimeoutMs: 0,
      defaultWorkerDomain: workerDomain,
      domainConnect: {
        config: {
          providerId: 'service.example',
          serviceId: 'custom-domain',
          syncPubKeyDomain: 'keys.service.example',
          keyName: '_dcpubkeyv1',
          privateKey,
        },
        http: async (request) =>
          request.includes('/settings')
            ? {
                status: 200,
                text: JSON.stringify({
                  providerId: 'dns.provider.test',
                  providerName: 'Provider DNS',
                  urlSyncUX: 'https://connect.provider.test',
                  urlAPI: 'https://api.provider.test',
                }),
              }
            : { status: 200, text: '' },
      },
      resolveHostnameTxt: async (host) =>
        dnsTxt.get(host) ?? (host.startsWith('_domainconnect.') ? [] : [['txt-ok']]),
      tlsVerification: {
        probe: async (hostname) =>
          tlsProbeResults.get(hostname) ?? {
            ok: true,
            certExpiresAt: new Date(Date.now() + 60 * 86_400_000),
          },
        probeConfig: { timeoutMs: 1000, port: 443 },
        pendingWindowMs: 30 * 60_000,
        intervalMs: 600_000,
      },
      resolveImageDigest: async (image, opts) => {
        resolved.push(image)
        resolvedCredentials.push(opts?.credential)
        if (resolveHook) {
          const hook = resolveHook
          resolveHook = null
          await hook()
        }
        if (failingImages.has(image))
          throw new OfControlError(422, `Image '${image}' could not be resolved`)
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
  afterEach(async () => {
    await pool.query('delete from plane_step_up_policy where id = 1')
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
        domains: [{ hostname: `shop.${customDomainZone}`, portName: 'http' }],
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
    expect(deployment).toMatchObject({
      cause: 'CREATE',
      active: true,
      status: 'ACTIVE',
      source: 'image',
      sourceRef: null,
      buildId: null,
      error: null,
    })
    expect(typeof revision).toBe('number')
    // A create that claimed a hostname has nothing to warn about.
    expect(res.body.data.warnings).toEqual([])
    const hosts = Object.fromEntries(container.hostnames.map((h: any) => [h.hostname, h]))
    expect(hosts[`shop.${workerDomain}`]).toMatchObject({ status: 'VERIFIED', kind: 'MANAGED' })
    expect(hosts[`shop.${customDomainZone}`]).toMatchObject({ status: 'PENDING', kind: 'CUSTOM' })
    expect(hosts[`shop.${customDomainZone}`].verification.name).toBe(
      `_openflare.shop.${customDomainZone}`
    )

    const project = await call('GET', `/api/v1/teams/${team}/projects/shop`)
    expect(project.status).toBe(200)
    const audit = await pool.query(
      `select action, details from plane_audit_events where team_id=$1 and resource_id=$2`,
      [team, container.containerId]
    )
    expect(audit.rows[0].action).toBe('container.create')
    expect(JSON.stringify(audit.rows[0].details)).not.toContain('hunter2')

    // Duplicate name → 409.
    expect((await call('POST', base, createBody('shop'))).status).toBe(409)
  })

  it('publishes a named HTTP port limit and rejects unowned ports', async () => {
    const path = '/api/v1/teams/' + team + '/edge-security'
    const created = await call(
      'POST',
      base,
      createBody('secure', { project: 'shop', autoDomain: true })
    )
    expect(created.status).toBe(201)
    const resource = created.body.data.container.containerId
    const rule = {
      id: 'port',
      name: 'Port limit',
      resource,
      host: '',
      port: 'http',
      action: 'limit',
      enabled: true,
      simulate: true,
      rate: 5,
      burst: 2,
      period: 60,
      groups: [],
    }
    const update = (port: string) =>
      call('PUT', path, { revision: 0, rules: [{ ...rule, port }], lists: [] })
    expect((await update('other')).status).toBe(400)
    await pool.query(
      `update plane_cells set capabilities=capabilities||'{"edgeSecurity":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect((await update('http')).body).toEqual({ data: { revision: 1 } })
    const signed = await pool.query(
      'select envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
      [cell]
    )
    expect(
      signed.rows[0].envelope.payload.tenants.find((t: any) => t.tenantId === team).edgeSecurity
        .rules[0]
    ).toMatchObject({ resource, port: 'http', action: 'limit' })
    expect((await call('PUT', path, { revision: 1, rules: [], lists: [] })).status).toBe(200)
  })

  it('flags an http create that claims no hostname and stays unreachable until a domain is attached', async () => {
    const name = 'unrouted'
    // Same project/environment as `shop`: this test must not add a network.
    const res = await call('POST', base, createBody(name, { project: 'shop' }))
    expect(res.status).toBe(201)
    expect(res.body.data.container).toMatchObject({ status: 'ACTIVE', hostnames: [] })
    expect(res.body.data.warnings).toEqual([
      { code: 'container_no_hostname', message: expect.stringContaining('no hostname') },
    ])
    // The response is truthful: an ACTIVE container without a hostname has no route.
    const entry = (await desired()).payload.tenants
      .find((t: any) => t.tenantId === team)
      .standaloneContainers.find((x: any) => x.name === name)
    expect(entry.deploymentId).toBe(res.body.data.container.activeDeploymentId)
    expect(entry.routes ?? []).toEqual([])

    // The flagged container is fixable in place with a custom domain.
    const host = `unrouted-${suffix}.test`
    expect(
      (
        await call('POST', `${base}/${name}/domains`, {
          hostname: host,
          portName: 'http',
        })
      ).status
    ).toBe(201)
    const after = await call('GET', `${base}/${name}`)
    expect(after.body.data.container.hostnames.map((h: any) => h.hostname)).toEqual([host])

    expect((await call('DELETE', `${base}/${name}?purgeVolumes=1`)).status).toBe(200)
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
    expect(ctr.routes.map((r: any) => r.hostname)).toEqual([`shop.${workerDomain}`])
    const inputs = await collectRenderInputs(pool, cell, cipher)
    expect(inputs.tenants[team]?.secrets[secretEnv.secretRef]).toBe('hunter2')
  })

  it('renders container secrets only for containers inside the serving projection', async () => {
    const res = await call(
      'POST',
      base,
      createBody('secproj', { secrets: [{ name: 'PROJ_KEY', value: 'proj-secret-value' }] })
    )
    expect(res.status).toBe(201)
    const containerId = res.body.data.container.containerId
    const ref = `ctrsec:${containerId}:PROJ_KEY`
    const secretsFor = async () =>
      (await collectRenderInputs(pool, cell, cipher)).tenants[team]?.secrets ?? {}

    // Positive control: ACTIVE container with an ACTIVE deployment renders.
    expect((await secretsFor())[ref]).toBe('proj-secret-value')

    // A container in ERROR is not served by the cell; its decrypted secret
    // must not be distributed either.
    await pool.query(`update plane_containers set status='ERROR' where container_id=$1`, [
      containerId,
    ])
    expect((await secretsFor())[ref]).toBeUndefined()

    // Restored to ACTIVE but with the active deployment broken off, the
    // container is still outside the projection.
    await pool.query(
      `update plane_containers set status='ACTIVE', active_deployment_id=null where container_id=$1`,
      [containerId]
    )
    expect((await secretsFor())[ref]).toBeUndefined()
  })

  it('stops and starts a container, keeping volumes and the same deployment', async () => {
    const desiredFor = async (cellId: string): Promise<any> => {
      const res = await app.request(`/api/internal/clusters/${cellId}/of/desired`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      expect(res.status).toBe(200)
      return res.json()
    }
    const entryOf = (envelope: any, name: string) =>
      envelope.payload.tenants
        .find((t: any) => t.tenantId === team)
        ?.standaloneContainers?.find((x: any) => x.name === name)

    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerTcpPorts":true,"containerStoppedState":true,"standaloneContainersPublicTcp":{"address":"203.0.113.10","portRange":[20300,20310]}}'::jsonb where cell_id=$1`,
      [cell]
    )
    const created = await call(
      'POST',
      base,
      createBody('sleeper', {
        autoDomain: true,
        ports: [
          { name: 'http', containerPort: 8080 },
          { name: 'pg', containerPort: 5432, protocol: 'tcp' },
        ],
        volumes: [{ name: 'data', mountPath: '/data', sizeGb: 5 }],
      })
    )
    expect(created.status).toBe(201)
    const containerId = created.body.data.container.containerId
    const deploymentId = created.body.data.container.activeDeploymentId
    expect(
      (
        await call('POST', `${base}/sleeper/public-ports`, {
          portName: 'pg',
          allowCidrs: ['10.0.0.0/8'],
        })
      ).status
    ).toBe(201)

    const running = entryOf(await desiredFor(cell), 'sleeper')
    expect(running.deploymentId).toBe(deploymentId)
    expect(running.stopped).toBeUndefined()
    expect(running.publicTcp).toEqual([
      { portName: 'pg', hostPort: 20300, allowCidrs: ['10.0.0.0/8'] },
    ])
    const volumeId = running.volumes[0].volumeId
    expect(volumeId).toMatch(/^vol_/)
    const deploymentsBefore = (
      await call('GET', `${base}/sleeper/deployments`)
    ).body.data.deployments.map((d: any) => d.deploymentId)
    expect(deploymentsBefore).toEqual([deploymentId])

    // Start requires the stopped state.
    const earlyStart = await call('POST', `${base}/sleeper/start`)
    expect(earlyStart.status).toBe(409)
    expect(earlyStart.body.error?.code ?? earlyStart.body.code).toBe('OF_CONTAINER_NOT_STOPPED')

    const stopped = await call('POST', `${base}/sleeper/stop`)
    expect(stopped.status).toBe(200)
    expect(stopped.body.data.container).toMatchObject({
      containerId,
      status: 'STOPPED',
      activeDeploymentId: deploymentId,
    })
    expect(typeof stopped.body.data.revision).toBe('number')

    // The same deployment stays in desired state, flagged stopped, with
    // routes kept, no active public TCP, and volumes/history untouched.
    const held = entryOf(await desiredFor(cell), 'sleeper')
    expect(held).toMatchObject({ containerId, deploymentId, stopped: true })
    expect(held.publicTcp).toBeUndefined()
    expect(held.volumes).toEqual([{ volumeId, mountPath: '/data', readOnly: false }])
    expect(held.routes.map((r: any) => r.hostname)).toContain(`sleeper.${workerDomain}`)
    expect(
      (await call('GET', `${base}/sleeper/deployments`)).body.data.deployments.map(
        (d: any) => d.deploymentId
      )
    ).toEqual(deploymentsBefore)
    const volumeRows = await pool.query(
      'select volume_id, deleted_at from plane_container_volumes where container_id=$1',
      [containerId]
    )
    expect(volumeRows.rows).toEqual([{ volume_id: volumeId, deleted_at: null }])

    const again = await call('POST', `${base}/sleeper/stop`)
    expect(again.status).toBe(409)
    expect(again.body.error?.code ?? again.body.code).toBe('OF_CONTAINER_ALREADY_STOPPED')
    const restarted = await call('POST', `${base}/sleeper/restart`)
    expect(restarted.status).toBe(409)
    expect(restarted.body.error?.code ?? restarted.body.code).toBe('OF_CONTAINER_STOPPED')

    const started = await call('POST', `${base}/sleeper/start`)
    expect(started.status).toBe(200)
    expect(started.body.data.container).toMatchObject({ status: 'ACTIVE' })
    const restored = entryOf(await desiredFor(cell), 'sleeper')
    expect(restored).toMatchObject({ containerId, deploymentId })
    expect(restored.stopped).toBeUndefined()
    expect(restored.publicTcp).toEqual([
      { portName: 'pg', hostPort: 20300, allowCidrs: ['10.0.0.0/8'] },
    ])
    expect(restored.volumes).toEqual([{ volumeId, mountPath: '/data', readOnly: false }])
    expect(
      (await call('GET', `${base}/sleeper/deployments`)).body.data.deployments.map(
        (d: any) => d.deploymentId
      )
    ).toEqual(deploymentsBefore)

    const audit = await pool.query(
      `select action from plane_audit_events
        where team_id=$1 and resource_id=$2 and action in ('container.stop','container.start')
        order by id`,
      [team, containerId]
    )
    expect(audit.rows.map((r: any) => r.action)).toEqual(['container.stop', 'container.start'])

    // A cell without the stopped-state capability refuses the stop, and
    // the container stays ACTIVE there.
    const bareBase = `/api/v1/cells/${bareCell}/teams/${team}/containers`
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [bareCell]
    )
    expect((await call('POST', bareBase, createBody('nostop'))).status).toBe(201)
    const refused = await call('POST', `${bareBase}/nostop/stop`)
    expect(refused.status).toBe(409)
    expect(refused.body.error?.code ?? refused.body.code).toBe(
      'container_stopped_state_unsupported'
    )
    expect((await call('GET', `${bareBase}/nostop`)).body.data.container.status).toBe('ACTIVE')
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerStoppedState":true}'::jsonb where cell_id=$1`,
      [bareCell]
    )
    expect((await call('POST', `${bareBase}/nostop/stop`)).status).toBe(200)
    expect((await call('DELETE', `${bareBase}/nostop`)).status).toBe(200)

    // Deleting from the stopped state works and removes the container.
    expect((await call('POST', `${base}/sleeper/stop`)).status).toBe(200)
    expect((await call('DELETE', `${base}/sleeper`)).status).toBe(200)
    expect((await call('GET', `${base}/sleeper`)).status).toBe(404)

    // Restore the cells' original capabilities: later tests in this
    // suite gate on the main cell having no tcp/stopped-state bits and
    // allocate from their own public TCP pools.
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    await pool.query(`update plane_cells set capabilities='{}'::jsonb where cell_id=$1`, [bareCell])
  })

  it('keeps non-active build deployments out of rollback and rendered desired state', async () => {
    const [shopRow] = (
      await pool.query(
        `select c.environment_id, d.spec
           from plane_containers c
           join plane_container_deployments d on d.deployment_id=c.active_deployment_id
          where c.team_id=$1 and c.cluster_id=$2 and c.name='shop'`,
        [team, cell]
      )
    ).rows
    const sourceRef = 'c'.repeat(64)
    const buildId = `bld_${createHash('sha256').update(suffix).digest('hex').slice(0, 24)}`
    const pendingContainerId = `ctr_pending_${suffix}`
    const pendingDeploymentId = `dep_pending_${suffix}`
    const failedContainerId = `ctr_failed_${suffix}`
    const failedDeploymentId = `dep_failed_${suffix}`
    try {
      // BUILDING and ERROR are valid container states for a first upload build.
      // The row is then forced ACTIVE with a non-ACTIVE active deployment to
      // prove the renderer's defense-in-depth filter rather than the container
      // status filter.
      await pool.query(
        `insert into plane_containers
           (container_id, team_id, cluster_id, environment_id, name, status)
         values ($1,$2,$3,$4,'build-pending','BUILDING')`,
        [pendingContainerId, team, cell, shopRow.environment_id]
      )
      await pool.query('update plane_containers set status=$2 where container_id=$1', [
        pendingContainerId,
        'ERROR',
      ])
      await pool.query('update plane_containers set status=$2 where container_id=$1', [
        pendingContainerId,
        'ACTIVE',
      ])
      await pool.query(
        `insert into plane_container_deployments
           (deployment_id, container_id, spec, cause, created_by, status, source, source_ref)
         values ($1,$2,null,'CREATE','test','BUILDING','upload',$3)`,
        [pendingDeploymentId, pendingContainerId, sourceRef]
      )
      await pool.query(
        `insert into plane_image_builds
           (build_id, team_id, cell_id, container_id, deployment_id, strategy, strategy_version,
            dockerfile_path, source_kind, source_ref, source_bytes)
         values ($1,$2,$3,$4,$5,'dockerfile','dockerfile-v1','Dockerfile','upload',$6,123)`,
        [buildId, team, cell, pendingContainerId, pendingDeploymentId, sourceRef]
      )
      await pool.query(
        'update plane_container_deployments set build_id=$2 where deployment_id=$1',
        [pendingDeploymentId, buildId]
      )
      await pool.query(
        `insert into plane_build_stage_logs (build_id, attempt, stage, stdout, stderr, truncated)
         values ($1,1,'prepare','prepared','',false)`,
        [buildId]
      )
      await pool.query(
        'update plane_containers set active_deployment_id=$2 where container_id=$1',
        [pendingContainerId, pendingDeploymentId]
      )

      await pool.query(
        `insert into plane_containers
           (container_id, team_id, cluster_id, environment_id, name, status)
         values ($1,$2,$3,$4,'build-failed','ACTIVE')`,
        [failedContainerId, team, cell, shopRow.environment_id]
      )
      await pool.query(
        `insert into plane_container_deployments
           (deployment_id, container_id, spec, cause, created_by, status, source, source_ref)
         values ($1,$2,$3,'CREATE','test','FAILED','upload',$4)`,
        [failedDeploymentId, failedContainerId, JSON.stringify(shopRow.spec), sourceRef]
      )
      await pool.query(
        'update plane_containers set active_deployment_id=$2 where container_id=$1',
        [failedContainerId, failedDeploymentId]
      )

      const standalone = await store.runCellTransaction(cell, async (tx) =>
        tx.standaloneState?.(new Date())
      )
      const rendered = new Set((standalone?.containers ?? []).map((entry: any) => entry.name))
      expect(rendered.has('shop')).toBe(true)
      expect(rendered.has('build-pending')).toBe(false)
      expect(rendered.has('build-failed')).toBe(false)

      const list = await call('GET', `${base}/build-pending/deployments`)
      expect(list.status).toBe(200)
      expect(list.body.data.deployments[0]).toMatchObject({
        deploymentId: pendingDeploymentId,
        status: 'BUILDING',
        source: 'upload',
        sourceRef,
        buildId,
        error: null,
        spec: null,
      })

      const planned = await call(
        'GET',
        `${base}/build-pending/rollback/${pendingDeploymentId}/plan`
      )
      expect(planned.status).toBe(200)
      expect(planned.body.data.plan).toMatchObject({
        rollbackable: false,
        mode: null,
        reason: 'deployment-not-active',
      })
      const refused = await call('POST', `${base}/build-pending/rollback`, {
        deploymentId: pendingDeploymentId,
        confirmation: {
          activeDeploymentId: planned.body.data.plan.activeDeploymentId,
          mode: 're-pull-digest',
          envDiff: planned.body.data.envDiff,
        },
      })
      expect(refused.status).toBe(409)
      expect(refused.body.error?.code ?? refused.body.code).toBe('OF_ROLLBACK_UNAVAILABLE')

      const failedPlan = await call(
        'GET',
        `${base}/build-failed/rollback/${failedDeploymentId}/plan`
      )
      expect(failedPlan.status).toBe(200)
      expect(failedPlan.body.data.plan).toMatchObject({
        rollbackable: false,
        reason: 'deployment-not-active',
      })

      await expect(
        pool.query(
          `insert into plane_container_deployments
             (deployment_id, container_id, spec, cause, created_by, status, source)
           values ($1,$2,null,'CREATE','test','FAILED','upload')`,
          [`dep_invalid_${suffix}`, pendingContainerId]
        )
      ).rejects.toThrow('plane_container_deployments_spec_presence')
    } finally {
      await pool.query('delete from plane_containers where container_id = any($1::text[])', [
        [pendingContainerId, failedContainerId],
      ])
    }
  })

  it('refuses rollback to a GC-collected image with OF_DEPLOYMENT_IMAGE_GONE', async () => {
    const created = await call('POST', base, createBody('gcrollback'))
    expect(created.status).toBe(201)
    const containerId = created.body.data.container.containerId as string
    const firstDeploymentId = created.body.data.deployment.deploymentId as string
    const patched = await call('PATCH', `${base}/gcrollback`, {
      image: `ghcr.io/acme/api@${DIGEST2}`,
    })
    expect(patched.status).toBe(200)
    const secondDeploymentId = patched.body.data.deployment.deploymentId as string
    // Simulate the build-image GC ledger row for the first deployment's
    // digest (§12.2): the tag was deleted, so a registry re-pull cannot work.
    await pool.query(
      `insert into plane_collected_build_images
         (registry, repository, digest, tag, team_id, container_id, build_id)
       values ('ghcr.io','acme/api',$1,'build-bld_gcrollback00000000',$2,$3,null)
       on conflict (registry, repository, digest) do update
         set container_id = excluded.container_id, collected_at = now()`,
      [DIGEST, team, containerId]
    )
    try {
      const planned = await call('GET', `${base}/gcrollback/rollback/${firstDeploymentId}/plan`)
      expect(planned.status).toBe(200)
      expect(planned.body.data.plan).toMatchObject({
        rollbackable: false,
        mode: null,
        reason: 'image-gone',
      })

      const refused = await call('POST', `${base}/gcrollback/rollback`, {
        deploymentId: firstDeploymentId,
        confirmation: {
          activeDeploymentId: planned.body.data.plan.activeDeploymentId,
          mode: 're-pull-digest',
          envDiff: planned.body.data.envDiff,
        },
      })
      expect(refused.status).toBe(409)
      expect(refused.body.error?.code ?? refused.body.code).toBe('OF_DEPLOYMENT_IMAGE_GONE')

      // The newer, uncollected deployment remains rollback-able.
      const kept = await call('GET', `${base}/gcrollback/rollback/${secondDeploymentId}/plan`)
      expect(kept.status).toBe(200)
      expect(kept.body.data.plan).toMatchObject({ rollbackable: true, mode: 're-pull-digest' })
    } finally {
      await pool.query(
        'delete from plane_collected_build_images where registry=$1 and repository=$2 and digest=$3',
        ['ghcr.io', 'acme/api', DIGEST]
      )
      await call('DELETE', `${base}/gcrollback`)
    }
  })

  it('rechecks credential scope on rollback and retained-image patches (#915)', async () => {
    // Its own team and cell: render-inputs projects credentials for the
    // whole cell, and the shared cell's inventory is counted exactly by the
    // render-inputs test, so this fixture must not add to it.
    const team2 = `credroll-team-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId: team2, name: team2 })).status).toBe(201)
    const cell2 = `credroll-cell-${suffix}`
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell2]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell2, createHash('sha256').update(TOKEN).digest('hex')]
    )
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true}'::jsonb where cell_id=$1`,
      [cell2]
    )
    const base2 = `/api/v1/cells/${cell2}/teams/${team2}/containers`
    // A credential scoped exactly to the image's repository.
    const cred = await call('POST', `/api/v1/teams/${team2}/registry-credentials`, {
      name: 'narrow-me',
      registry: 'ghcr.io',
      username: 'bot',
      password: 'pat-narrow',
      repositoryPrefix: 'acme/',
    })
    expect(cred.status).toBe(201)
    const ref = cred.body.data.credentialRef as string

    const created = await call('POST', base2, {
      ...createBody('credroll'),
      image: 'ghcr.io/acme/api:1.2.3',
      imageCredentialRef: ref,
    })
    expect(created.status).toBe(201)
    const firstDeploymentId = created.body.data.deployment.deploymentId as string

    // Move the active deployment forward so the first one is a rollback target.
    const patched = await call('PATCH', `${base2}/credroll`, {
      image: `ghcr.io/acme/api@${DIGEST2}`,
    })
    expect(patched.status).toBe(200)

    // The credential owner narrows the scope after admission: the image is
    // now outside what the credential grants.
    await pool.query(
      `update plane_registry_credentials set repository_prefix='acme/sub/' where credential_ref=$1`,
      [ref]
    )

    // A retained-image patch re-signs the same spec — it must now fail.
    const retained = await call('PATCH', `${base2}/credroll`, {
      env: [{ name: 'STILL', value: 'here' }],
    })
    expect(retained.status).toBe(422)
    expect(retained.body.error.code).toBe('OF_REGISTRY_CREDENTIAL_SCOPE')

    // Rollback to the credentialed deployment must fail the same way.
    const rolled = await rollbackWithConfirmation(`${base2}/credroll`, firstDeploymentId)
    expect(rolled.status).toBe(422)
    expect(rolled.body.error.code).toBe('OF_REGISTRY_CREDENTIAL_SCOPE')

    // Widening back restores both paths — the check is against the live
    // credential, not a snapshot.
    await pool.query(
      `update plane_registry_credentials set repository_prefix='acme/' where credential_ref=$1`,
      [ref]
    )
    const restored = await call('PATCH', `${base2}/credroll`, {
      env: [{ name: 'STILL', value: 'here' }],
    })
    expect(restored.status).toBe(200)

    // Stopping keeps the same deployment; starting it again re-runs the
    // retained spec and must re-prove the credential scope like rollback
    // and retained-image patches do.
    await pool.query(
      `update plane_cells
          set capabilities='{"standaloneContainers":true,"containerStoppedState":true}'::jsonb
        where cell_id=$1`,
      [cell2]
    )
    expect((await call('POST', `${base2}/credroll/stop`)).status).toBe(200)

    await pool.query(
      `update plane_registry_credentials set repository_prefix='acme/sub/' where credential_ref=$1`,
      [ref]
    )
    const blockedStart = await call('POST', `${base2}/credroll/start`)
    expect(blockedStart.status).toBe(422)
    expect(blockedStart.body.error?.code ?? blockedStart.body.code).toBe(
      'OF_REGISTRY_CREDENTIAL_SCOPE'
    )
    const stoppedRow = (
      await pool.query('select status from plane_containers where team_id=$1 and name=$2', [
        team2,
        'credroll',
      ])
    ).rows[0]
    expect(stoppedRow.status).toBe('STOPPED')

    // A credential deleted after admission fails the same check on start.
    await pool.query('delete from plane_registry_credentials where credential_ref=$1', [ref])
    const deletedStart = await call('POST', `${base2}/credroll/start`)
    expect(deletedStart.status).toBe(422)
    expect(deletedStart.body.error?.code ?? deletedStart.body.code).toBe(
      'OF_REGISTRY_CREDENTIAL_NOT_FOUND'
    )

    // Restoring a credential that covers the image lets the container
    // start again — the check is against the live row, not a snapshot.
    await pool.query(
      `insert into plane_registry_credentials
         (credential_ref, team_id, name, registry, username, password, repository_prefix)
       values ($1,$2,'narrow-me','ghcr.io','bot',$3,'acme/')`,
      [ref, team2, cipher.encrypt('pat-narrow', secretContexts.registryCredentialPassword(ref))]
    )
    const restarted = await call('POST', `${base2}/credroll/start`)
    expect(restarted.status).toBe(200)
    expect(restarted.body.data.container).toMatchObject({ status: 'ACTIVE' })
  })

  it('verifies a custom domain and routes it', async () => {
    await pool.query(
      `update plane_hostnames set verification_token='txt-ok' where hostname='shop.${customDomainZone}'`
    )
    const res = await call('POST', `${base}/shop/domains/shop.${customDomainZone}/verify`)
    expect(res.status).toBe(200)
    const envelope = await desired()
    const tenant = envelope.payload.tenants.find((t: any) => t.tenantId === team)
    const ctr = tenant.standaloneContainers.find((x: any) => x.name === 'shop')
    expect(ctr.routes.map((r: any) => r.hostname).sort()).toEqual([
      `shop.${workerDomain}`,
      `shop.${customDomainZone}`,
    ])
    // A worker can never claim a container's hostname.
    const taken = await call('POST', `${base}/shop/domains`, {
      hostname: `shop.${customDomainZone}`,
      portName: 'nope',
    })
    expect(taken.status).toBe(400)
  })

  it('lets a challenger container pre-empt an unverified squatting domain claim', async () => {
    const host = `ctr-preempt-${suffix}.test`
    const squatter = await call(
      'POST',
      base,
      createBody('squatter', { domains: [{ hostname: host, portName: 'http' }] })
    )
    expect(squatter.status).toBe(201)
    expect(
      squatter.body.data.container.hostnames.find((h: any) => h.hostname === host)?.status
    ).toBe('PENDING')

    // A second team creates a plain container and attaches the squatted
    // name: not refused — it receives its own proof challenge.
    const otherTeam = `ctr-pre-${suffix}`
    expect(
      (await call('POST', '/api/v1/teams', { teamId: otherTeam, name: otherTeam })).status
    ).toBe(201)
    const otherBase = `/api/v1/cells/${cell}/teams/${otherTeam}/containers`
    const challenger = await call('POST', otherBase, createBody('challenger'))
    expect(challenger.status).toBe(201)
    const attach = await call('POST', `${otherBase}/challenger/domains`, {
      hostname: host,
      portName: 'http',
    })
    expect(attach.status).toBe(201)
    expect(attach.body.data.status).toBe('PENDING')
    expect(attach.body.data.preemption).toBe(true)
    const token = attach.body.data.verification?.value as string
    expect(typeof token).toBe('string')
    const domains = await call('GET', `${otherBase}/challenger/domains`)
    expect(domains.status).toBe(200)
    const listed = domains.body.data.domains.find((h: any) => h.hostname === host)
    expect(listed).toMatchObject({
      status: 'PENDING',
      kind: 'CUSTOM',
      portName: 'http',
      preemption: true,
      verification: {
        name: `_openflare.${host}`,
        value: token,
        expiresAt: expect.any(String),
      },
    })
    expect(listed).not.toHaveProperty('containerId')
    const detail = await call('GET', `${otherBase}/challenger`)
    expect(
      detail.body.data.container.hostnames.find((h: any) => h.hostname === host)
    ).toMatchObject({ preemption: true, verification: { value: token } })

    // If the squatter abandons before either side proves DNS control, the
    // challenger keeps its actionable proof but the row is no longer a race.
    expect((await call('DELETE', `${base}/squatter/domains/${host}`)).status).toBe(200)
    const uncontested = (
      await call('GET', `${otherBase}/challenger/domains`)
    ).body.data.domains.find((h: any) => h.hostname === host)
    expect(uncontested).toMatchObject({
      status: 'PENDING',
      verification: { value: token },
    })
    expect(uncontested).not.toHaveProperty('preemption')
    expect(
      (
        await call('POST', `${base}/squatter/domains`, {
          hostname: host,
          portName: 'http',
        })
      ).status
    ).toBe(201)
    expect(
      (await call('GET', `${otherBase}/challenger/domains`)).body.data.domains.find(
        (h: any) => h.hostname === host
      )
    ).toMatchObject({ preemption: true })

    const lostHost = `ctr-preempt-loss-${suffix}.test`
    const winningClaim = await call('POST', `${base}/squatter/domains`, {
      hostname: lostHost,
      portName: 'http',
    })
    expect(winningClaim.status).toBe(201)
    const losingAttach = await call('POST', `${otherBase}/challenger/domains`, {
      hostname: lostHost,
      portName: 'http',
    })
    expect(losingAttach.status).toBe(201)
    expect(losingAttach.body.data.preemption).toBe(true)
    expect(
      (await call('GET', `${otherBase}/challenger/domains`)).body.data.domains.some(
        (h: any) => h.hostname === lostHost
      )
    ).toBe(true)
    dnsTxt.set(`_openflare.${lostHost}`, [[winningClaim.body.data.verification.value]])
    expect((await call('POST', `${base}/squatter/domains/${lostHost}/verify`)).status).toBe(200)
    expect(
      (await call('GET', `${otherBase}/challenger/domains`)).body.data.domains.some(
        (h: any) => h.hostname === lostHost
      )
    ).toBe(false)

    const abandonedHost = `ctr-preempt-abandon-${suffix}.test`
    expect(
      (
        await call('POST', `${base}/squatter/domains`, {
          hostname: abandonedHost,
          portName: 'http',
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call('POST', `${otherBase}/challenger/domains`, {
          hostname: abandonedHost,
          portName: 'http',
        })
      ).status
    ).toBe(201)
    expect((await call('DELETE', `${otherBase}/challenger/domains/${abandonedHost}`)).status).toBe(
      200
    )
    expect(
      (await call('GET', `${otherBase}/challenger/domains`)).body.data.domains.some(
        (h: any) => h.hostname === abandonedHost
      )
    ).toBe(false)

    // Proving the TXT record transfers the name to the challenger outright.
    dnsTxt.set(`_openflare.${host}`, [[token]])
    const verify = await call('POST', `${otherBase}/challenger/domains/${host}/verify`)
    expect(verify.status).toBe(200)
    const rows = await pool.query(
      'select container_id, status from plane_hostnames where hostname=$1',
      [host]
    )
    expect(rows.rows).toHaveLength(1)
    expect(rows.rows[0].container_id).toBe(challenger.body.data.container.containerId)
    expect(rows.rows[0].status).toBe('VERIFIED')
    const verifiedDomains = await call('GET', `${otherBase}/challenger/domains`)
    const verifiedListed = verifiedDomains.body.data.domains.find((h: any) => h.hostname === host)
    expect(verifiedListed).toMatchObject({ status: 'VERIFIED' })
    expect(verifiedListed).not.toHaveProperty('preemption')
    // The squatter's stale claim token verifies nothing any more.
    expect((await call('POST', `${base}/squatter/domains/${host}/verify`)).status).toBe(409)

    const cleanupHost = `ctr-preempt-cleanup-${suffix}.test`
    expect(
      (
        await call('POST', `${base}/squatter/domains`, {
          hostname: cleanupHost,
          portName: 'http',
        })
      ).status
    ).toBe(201)
    expect(
      (
        await call('POST', `${otherBase}/challenger/domains`, {
          hostname: cleanupHost,
          portName: 'http',
        })
      ).status
    ).toBe(201)
    expect((await call('DELETE', `${otherBase}/challenger`)).status).toBe(200)
    const orphaned = await pool.query(
      'select count(*)::int as n from plane_hostname_challenges where hostname=$1 and container_id=$2',
      [cleanupHost, challenger.body.data.container.containerId]
    )
    expect(orphaned.rows[0].n).toBe(0)
    await call('DELETE', `${base}/squatter`)
    await call('DELETE', `/api/v1/teams/${otherTeam}`)
  })

  it('creates Cloudflare records for a custom domain without bypassing TXT verification', async () => {
    const name = 'cf' + suffix.replace(/\D/g, '')
    expect((await call('POST', base, createBody(name, { autoDomain: true }))).status).toBe(201)
    const teamId = team
    const target = name + '.' + workerDomain
    const hostname = name + '.external.test'
    const path = '/api/v1/teams/' + teamId + '/cloudflare-tokens'
    const saved = globalThis.fetch
    const writes: Record<string, string>[] = []
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/client/v4/zones')
        return Response.json({
          success: true,
          result: [{ id: 'external', name: 'external.test', status: 'active' }],
        })
      if (init?.method === 'POST') writes.push(JSON.parse(String(init.body)))
      return Response.json({ success: true, result: [] })
    }
    try {
      const created = await call('POST', path, { name: 'DNS', token: 'example-key' })
      expect(created.status).toBe(201)
      const attached = await call('POST', base + '/' + name + '/domains', {
        hostname,
        portName: 'http',
      })
      expect(attached.body.data).toMatchObject({ cloudflareDns: 'configured', status: 'PENDING' })
      expect(writes).toEqual([
        expect.objectContaining({ type: 'TXT', name: '_openflare.' + hostname }),
        expect.objectContaining({ type: 'CNAME', name: hostname, content: target }),
      ])
    } finally {
      globalThis.fetch = saved
      await pool.query('delete from plane_cloudflare_tokens where team_id=$1', [teamId])
    }
  })

  it('returns a signed Domain Connect apply URL for a container custom domain', async () => {
    const name = `dc${suffix.replace(/\D/g, '')}`
    expect((await call('POST', base, createBody(name, { autoDomain: true }))).status).toBe(201)
    const host = `shop-${suffix}.customer.test`
    const attached = await call('POST', `${base}/${name}/domains`, {
      hostname: host,
      portName: 'http',
    })
    expect(attached.status).toBe(201)
    const token = attached.body.data.verification.value as string
    dnsTxt.set('_domainconnect.customer.test', [['connect.provider.test']])

    const offer = await call('GET', `${base}/${name}/domains/${host}/domain-connect`)
    expect(offer.status).toBe(200)
    expect(offer.body.data.supported).toBe(true)
    expect(offer.body.data.providerName).toBe('Provider DNS')
    const apply = new URL(offer.body.data.applyUrl)
    expect(apply.origin).toBe('https://connect.provider.test')
    expect(apply.searchParams.get('domain')).toBe('customer.test')
    expect(apply.searchParams.get('host')).toBe(`shop-${suffix}`)
    expect(apply.searchParams.get('verificationToken')).toBe(token)
    expect(apply.searchParams.get('cnameTarget')).toBe(`${name}.${workerDomain}`)
    expect(apply.searchParams.get('key')).toBe('_dcpubkeyv1')
    const rawQuery = offer.body.data.applyUrl.slice(offer.body.data.applyUrl.indexOf('?') + 1)
    expect(rawQuery.slice(rawQuery.indexOf('&key='))).toMatch(/^&key=_dcpubkeyv1&sig=[^&]+$/)

    // The hostnames alias mirrors the worker route naming and offers the same URL.
    const alias = await call('GET', `${base}/${name}/hostnames/${host}/domain-connect`)
    expect(alias.status).toBe(200)
    expect(alias.body.data).toEqual(offer.body.data)

    const otherTeam = `ctr-dc-${suffix}`
    expect(
      (await call('POST', '/api/v1/teams', { teamId: otherTeam, name: otherTeam })).status
    ).toBe(201)
    const otherBase = `/api/v1/cells/${cell}/teams/${otherTeam}/containers`
    const challengerName = `dcc${suffix.replace(/\D/g, '')}`
    expect((await call('POST', otherBase, createBody(challengerName))).status).toBe(201)
    const competing = await call('POST', `${otherBase}/${challengerName}/domains`, {
      hostname: host,
      portName: 'http',
    })
    expect(competing.status).toBe(201)
    expect(competing.body.data.preemption).toBe(true)
    const competingOffer = await call(
      'GET',
      `${otherBase}/${challengerName}/domains/${host}/domain-connect`
    )
    expect(competingOffer.status).toBe(200)
    expect(competingOffer.body.data.supported).toBe(true)
    expect(new URL(competingOffer.body.data.applyUrl).searchParams.get('verificationToken')).toBe(
      competing.body.data.verification.value
    )
    await call('DELETE', `${otherBase}/${challengerName}`)
    await call('DELETE', `/api/v1/teams/${otherTeam}`)

    dnsTxt.delete('_domainconnect.customer.test')
    expect((await call('GET', `${base}/${name}/domains/${host}/domain-connect`)).body.data).toEqual(
      {
        supported: false,
        reason: 'no_domain_connect',
      }
    )
    expect(
      (await call('GET', `${base}/${name}/domains/missing-${suffix}.customer.test/domain-connect`))
        .status
    ).toBe(404)
    // Scoped to the container's cell: the same container under another cell is not found.
    expect(
      (
        await call(
          'GET',
          `/api/v1/cells/${bareCell}/teams/${team}/containers/${name}/domains/${host}/domain-connect`
        )
      ).status
    ).toBe(404)
  })

  it('caps custom domains per container on the incremental bind route at the create-time cap', async () => {
    const name = `cap-${suffix}`
    const domains = Array.from({ length: MAX_CUSTOM_DOMAINS_PER_CONTAINER }, (_, i) => ({
      hostname: `cap-${i}-${suffix}.customer.test`,
      portName: 'http',
    }))
    expect((await call('POST', base, createBody(name, { domains }))).status).toBe(201)

    const extra = await call('POST', `${base}/${name}/domains`, {
      hostname: `cap-extra-${suffix}.customer.test`,
      portName: 'http',
    })
    expect(extra.status).toBe(409)
    expect(extra.body.error?.code ?? extra.body.code).toBe('OF_CUSTOM_DOMAIN_LIMIT')
    const listed = await call('GET', `${base}/${name}/domains`)
    expect(listed.body.data.domains).toHaveLength(MAX_CUSTOM_DOMAINS_PER_CONTAINER)

    // Re-claiming a hostname the container already owns allocates nothing,
    // so it stays allowed at the cap.
    const again = await call('POST', `${base}/${name}/domains`, {
      hostname: domains[0]!.hostname,
      portName: 'http',
    })
    expect(again.status).toBe(201)
    expect((await call('GET', `${base}/${name}/domains`)).body.data.domains).toHaveLength(
      MAX_CUSTOM_DOMAINS_PER_CONTAINER
    )
  })

  it('caps custom domains per team on both the bind route and container create', async () => {
    const teamId = `cap-team-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId, name: teamId })).status).toBe(201)
    const teamBase = `/api/v1/cells/${cell}/teams/${teamId}/containers`
    const name = `teamcap-${suffix}`
    expect((await call('POST', teamBase, createBody(name))).status).toBe(201)
    const [container] = (
      await pool.query('select container_id from plane_containers where team_id=$1 and name=$2', [
        teamId,
        name,
      ])
    ).rows
    await pool.query(
      `insert into plane_hostnames (id, hostname, container_id, container_port, status, kind, team_id)
       select 'cap-seed-' || g || '-' || $3,
              'cap-seed-' || g || '-' || $3 || '.customer.test',
              $1, 'http', 'PENDING', 'CUSTOM', $2
         from generate_series(1, $4) as g`,
      [container.container_id, teamId, suffix, MAX_CUSTOM_DOMAINS_PER_TEAM]
    )

    const blocked = await call('POST', `${teamBase}/${name}/domains`, {
      hostname: `teamcap-extra-${suffix}.customer.test`,
      portName: 'http',
    })
    expect(blocked.status).toBe(409)
    expect(blocked.body.error?.code ?? blocked.body.code).toBe('OF_CUSTOM_DOMAIN_LIMIT')

    // An empty container of the same team is still refused: the team budget
    // counts every container's custom domains, not just this one's.
    const sibling = `teamcapb-${suffix}`
    expect((await call('POST', teamBase, createBody(sibling))).status).toBe(201)
    const siblingBlocked = await call('POST', `${teamBase}/${sibling}/domains`, {
      hostname: `teamcapb-extra-${suffix}.customer.test`,
      portName: 'http',
    })
    expect(siblingBlocked.status).toBe(409)
    expect(siblingBlocked.body.error?.code ?? siblingBlocked.body.code).toBe(
      'OF_CUSTOM_DOMAIN_LIMIT'
    )
    expect(siblingBlocked.body.error?.message ?? siblingBlocked.body.message).toContain(
      String(MAX_CUSTOM_DOMAINS_PER_TEAM)
    )
    const [stored] = (
      await pool.query(
        `select count(*)::int as n from plane_hostnames h
           join plane_containers c on c.container_id=h.container_id
          where c.team_id=$1 and h.kind='CUSTOM'`,
        [teamId]
      )
    ).rows
    expect(stored.n).toBe(MAX_CUSTOM_DOMAINS_PER_TEAM)

    // The create path enforces the same budget and leaves no container behind.
    const second = `teamcap2-${suffix}`
    const created = await call(
      'POST',
      teamBase,
      createBody(second, {
        domains: [{ hostname: `teamcap2-${suffix}.customer.test`, portName: 'http' }],
      })
    )
    expect(created.status).toBe(409)
    expect(created.body.error?.code ?? created.body.code).toBe('OF_CUSTOM_DOMAIN_LIMIT')
    expect((await call('GET', `${teamBase}/${second}`)).status).toBe(404)
  })

  it('rate-limits incremental custom domain binds per team', async () => {
    const teamId = `rl-team-${suffix}`
    expect((await call('POST', '/api/v1/teams', { teamId, name: teamId })).status).toBe(201)
    const teamBase = `/api/v1/cells/${cell}/teams/${teamId}/containers`
    const name = `rl-${suffix}`
    expect((await call('POST', teamBase, createBody(name))).status).toBe(201)

    let last: Awaited<ReturnType<typeof call>> | undefined
    for (let i = 0; i <= CUSTOM_DOMAIN_BIND_MAX_PER_TEAM_PER_WINDOW; i++) {
      last = await call('POST', `${teamBase}/${name}/domains`, {
        hostname: `rl-${i}-${suffix}.customer.test`,
        portName: 'http',
      })
      if (i < CUSTOM_DOMAIN_BIND_MAX_PER_TEAM_PER_WINDOW) expect(last.status).toBe(201)
    }
    expect(last!.status).toBe(429)
    expect(last!.body.error?.code ?? last!.body.code).toBe('OF_CUSTOM_DOMAIN_RATE_LIMITED')
  })

  it('completes a deploy when the custom domain TLS check fails and records the audit', async () => {
    const host = `shop.${customDomainZone}`
    // Outside the issuance grace window, a DNS failure is a concrete FAILED
    // verdict rather than propagation-pending evidence.
    await pool.query(
      `update plane_hostnames set verified_at=now()-interval '31 minutes' where hostname=$1`,
      [host]
    )
    tlsProbeResults.set(host, {
      ok: false,
      kind: 'dns',
      error: 'DNS resolution failed (ENOTFOUND): the hostname does not resolve',
      certExpiresAt: null,
    })
    const res = await call('POST', `${base}/shop/deployments`, { image: 'ghcr.io/acme/api:1.2.3' })
    expect(res.status).toBe(201)
    expect(res.body.data.container.status).toBe('ACTIVE')
    const deploymentId = res.body.data.deployment.deploymentId
    expect(deploymentId).toMatch(/^dep_/)

    let audit: any = null
    let domain: any = null
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [dep] = (
        await pool.query(
          'select tls_audit from plane_container_deployments where deployment_id=$1',
          [deploymentId]
        )
      ).rows
      const [hostRow] = (
        await pool.query(
          `select tls_status, tls_error_kind, tls_action_required, tls_next_retry_at
             from plane_hostnames where hostname=$1`,
          [host]
        )
      ).rows
      audit = dep?.tls_audit ?? null
      domain = hostRow ?? null
      if (audit && domain?.tls_status) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(audit).toMatchObject({ version: 1, status: 'failed' })
    expect(audit.hostnames).toContainEqual(
      expect.objectContaining({ hostname: host, status: 'FAILED', errorKind: 'dns' })
    )
    expect(domain).toMatchObject({
      tls_status: 'FAILED',
      tls_error_kind: 'dns',
      tls_action_required: true,
    })
    expect(domain.tls_next_retry_at).toBeTruthy()
    const listed = await call('GET', `${base}/shop/deployments`)
    expect(
      listed.body.data.deployments.find((d: any) => d.deploymentId === deploymentId).tlsAudit
    ).toMatchObject({
      status: 'failed',
    })
    const detail = await call('GET', `${base}/shop`)
    const row = detail.body.data.container.hostnames.find((h: any) => h.hostname === host)
    expect(row).toMatchObject({ tlsStatus: 'FAILED', tlsActionRequired: true })
    expect(row.tlsNextRetryAt).toEqual(expect.any(String))
    // Right after the audit the per-host minimum interval answers from the
    // stored verdict; past it, retry-now performs a fresh handshake.
    const throttled = await call('POST', `${base}/shop/domains/${host}/tls-check`)
    expect(throttled.status).toBe(200)
    expect(throttled.body.data).toMatchObject({ hostname: host, cached: true, tlsStatus: 'FAILED' })
    await pool.query(
      `update plane_hostnames set tls_checked_at=now()-interval '31 seconds' where hostname=$1`,
      [host]
    )
    const manual = await call('POST', `${base}/shop/domains/${host}/tls-check`)
    expect(manual.status).toBe(200)
    expect(manual.body.data).toMatchObject({
      hostname: host,
      cached: false,
      tlsStatus: 'FAILED',
      tlsActionRequired: true,
    })
    tlsProbeResults.delete(host)
  })

  it('serializes a post-deploy audit and the retry sweep for the same hostname', async () => {
    const host = `shop.${customDomainZone}`
    // The preceding manual-check test left this verdict just outside the
    // per-host floor. The sweep itself is cadence-based, so make the stored
    // verdict honestly due before asking the sweep to contend for the lock.
    await pool.query(
      `update plane_hostnames set tls_checked_at=now()-interval '11 minutes' where hostname=$1`,
      [host]
    )
    const [target] = (
      await pool.query(`select container_id from plane_hostnames where hostname=$1`, [host])
    ).rows
    const activeDeploymentId = (await call('GET', `${base}/shop`)).body.data.container
      .activeDeploymentId
    const calls = new Map<string, number>()
    const running = new Map<string, number>()
    let maxRunningForHost = 0
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => (releaseGate = resolve))
    let auditStarted!: () => void
    const started = new Promise<void>((resolve) => (auditStarted = resolve))
    const deps = {
      pool,
      // Lift the per-host minimum interval so only the lock decides who probes.
      minProbeIntervalMs: 0,
      probe: async (hostname: string) => {
        calls.set(hostname, (calls.get(hostname) ?? 0) + 1)
        // Other hostnames in the shared database stay untouched: a throwing
        // probe is inconclusive and persists nothing.
        if (hostname !== host) throw new Error('not under test')
        running.set(hostname, (running.get(hostname) ?? 0) + 1)
        maxRunningForHost = Math.max(maxRunningForHost, running.get(hostname)!)
        auditStarted()
        await gate
        running.set(hostname, running.get(hostname)! - 1)
        return { ok: true, certExpiresAt: new Date(Date.now() + 60 * 86_400_000) } as TlsProbeResult
      },
      probeConfig: { timeoutMs: 1000, port: 443 },
      pendingWindowMs: 30 * 60_000,
      intervalMs: 600_000,
    }
    const audit = auditContainerTls(deps, target.container_id, activeDeploymentId)
    await started
    // The sweep reaches the hostname while the audit holds its lock: it skips
    // it instead of queueing a connection behind the handshake.
    const sweep = await runTlsVerificationSweep(deps, { batchSize: 10_000, concurrency: 1 })
    expect(calls.get(host)).toBe(1)
    expect(sweep.skipped).toBeGreaterThanOrEqual(1)
    releaseGate()
    const report = await audit
    expect(maxRunningForHost).toBe(1)
    expect(report?.hostnames.find((h) => h.hostname === host)?.status).toBe('ACTIVE')

    // A hostname locked elsewhere is recorded as skipped, not waited on.
    const holder = await pool.connect()
    const key = `openflare/tls-probe/${host}`
    try {
      await holder.query('select pg_advisory_lock(hashtextextended($1, 0))', [key])
      const before = calls.get(host)
      const skipped = await auditContainerTls(deps, target.container_id, activeDeploymentId)
      expect(calls.get(host)).toBe(before)
      expect(skipped?.hostnames.find((h) => h.hostname === host)).toMatchObject({
        status: 'UNKNOWN',
        error: expect.stringContaining('skipped'),
      })
    } finally {
      await holder.query('select pg_advisory_unlock(hashtextextended($1, 0))', [key])
      holder.release()
    }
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

    const restarted = await call('POST', `${base}/shop/restart`)
    expect(restarted.status).toBe(200)
    expect(restarted.body.data.deployment.cause).toBe('RESTART')

    // Dirty the live environment after the frozen target: one changed key,
    // one key added since, and one secret removed since. The plan exposes key
    // names only and the exact confirmation is required before rollback.
    expect((await call('PUT', `${base}/shop/vars/MODE`, { value: 'blue' })).status).toBe(200)
    expect((await call('DELETE', `${base}/shop/secrets/DB_PASSWORD`)).status).toBe(200)
    // Runtime evidence is cell-scoped after migration introduced target
    // shadows. A same-deployment row reported by another cell must not make
    // this source-cell rollback plan claim an in-place local restart.
    const shopContainerId = (await call('GET', `${base}/shop`)).body.data.container.containerId
    await pool.query(
      `insert into plane_container_runtime
         (container_id, cluster_id, deployment_id, desired_replicas, ready_replicas, observed_at)
       values ($1,'other-cell',$2,1,1,now())`,
      [shopContainerId, first]
    )
    const planned = await call('GET', `${base}/shop/rollback/${first}/plan`)
    expect(planned.status).toBe(200)
    expect(planned.body.data.plan).toMatchObject({ rollbackable: true, mode: 're-pull-digest' })
    expect(planned.body.data.envDiff).toEqual({
      frozenWins: ['MODE'],
      removedSince: ['DB_PASSWORD'],
      addedSince: ['LEVEL'],
    })
    expect(JSON.stringify(planned.body)).not.toContain('hunter2')
    expect(JSON.stringify(planned.body)).not.toContain('blue')
    expect((await call('POST', `${base}/shop/rollback`, { deploymentId: first })).status).toBe(400)
    const rolled = await rollbackWithConfirmation(`${base}/shop`, first)
    expect(rolled.status).toBe(200)
    expect(rolled.body.data.container.spec.imageDigest).toBe(`ghcr.io/acme/api@${DIGEST}`)
    expect((await call('GET', `${base}/shop/vars`)).body.data.vars).toEqual([
      { key: 'MODE', value: 'prod' },
    ])
    expect((await call('GET', `${base}/shop/secrets`)).body.data.keys).toEqual(['DB_PASSWORD'])
    const list = await call('GET', `${base}/shop/deployments`)
    expect(list.body.data.deployments[0]).toMatchObject({
      cause: 'ROLLBACK',
      status: 'ACTIVE',
      source: 'image',
      sourceRef: null,
      buildId: null,
      error: null,
      freezeState: 'frozen',
      imageDigest: DIGEST,
    })
    expect(list.body.data.deployments.every((d: any) => d.freezeState === 'frozen')).toBe(true)
    // The plain delete endpoint still works after the rollback restored state.
    expect((await call('DELETE', `${base}/shop/vars/MODE`)).status).toBe(200)
    expect((await call('PUT', `${base}/shop/vars/MODE`, { value: 'prod' })).status).toBe(200)

    // Rows created before freeze metadata existed use the schema defaults:
    // legacy state, unknown digest metadata and no environment snapshot. The
    // planner refuses them instead of guessing that a digest-looking string is
    // sufficient evidence.
    const shopRowId = (await call('GET', `${base}/shop`)).body.data.container.containerId
    const shopSpec = (await call('GET', `${base}/shop`)).body.data.container.spec
    const legacyId = `legacy-${suffix}`
    await pool.query(
      `insert into plane_container_deployments (deployment_id, container_id, spec, cause, created_by)
       values ($1,$2,$3,'UPDATE','test')`,
      [legacyId, shopRowId, JSON.stringify(shopSpec)]
    )
    const legacyPlan = await call('GET', `${base}/shop/rollback/${legacyId}/plan`)
    expect(legacyPlan.status).toBe(200)
    expect(legacyPlan.body.data.plan).toMatchObject({
      rollbackable: false,
      mode: null,
      reason: 'legacy-deployment',
    })

    // A frozen deployment whose sealed snapshot cannot be decrypted is not a
    // legacy row: the plan says so explicitly instead of reporting it as
    // unfrozen (for example after a secrets-key rotation).
    const {
      rows: [snapshot],
    } = await pool.query(
      `select snap.snapshot_id, snap.ciphertext from plane_container_deployments dep
         join plane_container_env_snapshots snap on snap.snapshot_id=dep.env_snapshot_id
        where dep.deployment_id=$1`,
      [first]
    )
    await pool.query(
      'update plane_container_env_snapshots set ciphertext=$2 where snapshot_id=$1',
      [snapshot.snapshot_id, 'not-a-sealed-envelope']
    )
    try {
      const corruptPlan = await call('GET', `${base}/shop/rollback/${first}/plan`)
      expect(corruptPlan.status).toBe(200)
      expect(corruptPlan.body.data.plan).toMatchObject({
        rollbackable: false,
        mode: null,
        reason: 'snapshot-corrupt',
      })
      expect(corruptPlan.body.data.plan.explanation).toContain('cannot be decrypted')
    } finally {
      await pool.query(
        'update plane_container_env_snapshots set ciphertext=$2 where snapshot_id=$1',
        [snapshot.snapshot_id, snapshot.ciphertext]
      )
    }

    for (const invalid of [
      { retention: 0 },
      { retention: null },
      { retention: '' },
      { retention: -1 },
      { retention: 101 },
      {},
    ]) {
      expect((await call('PUT', `${base}/shop/rollback-settings`, invalid)).status).toBe(400)
    }
    // Retention counts rollback targets; the active deployment is always kept
    // on top of them, even though the legacy row above is newer than it.
    const retained = await call('PUT', `${base}/shop/rollback-settings`, { retention: 2 })
    expect(retained.status).toBe(200)
    expect(retained.body.data.rollbackRetention).toBe(2)
    const bounded = await call('GET', `${base}/shop/deployments`)
    expect(bounded.body.data.deployments).toHaveLength(3)
    expect(bounded.body.data.deployments.some((d: any) => d.active)).toBe(true)
    const activeBefore = bounded.body.data.deployments.find((d: any) => d.active).deploymentId
    const minimal = await call('PUT', `${base}/shop/rollback-settings`, { retention: 1 })
    expect(minimal.status).toBe(200)
    const kept = (await call('GET', `${base}/shop/deployments`)).body.data.deployments
    expect(kept).toHaveLength(2)
    expect(kept.map((d: any) => d.deploymentId).sort()).toEqual([activeBefore, legacyId].sort())
    // A new deployment keeps the previous active one as the rollback target.
    await pool.query('delete from plane_container_deployments where deployment_id=$1', [legacyId])
    expect((await call('POST', `${base}/shop/restart`)).status).toBe(200)
    const afterRestart = (await call('GET', `${base}/shop/deployments`)).body.data.deployments
    expect(afterRestart).toHaveLength(2)
    expect(afterRestart.map((d: any) => d.deploymentId)).toContain(activeBefore)
    const back = await rollbackWithConfirmation(`${base}/shop`, activeBefore)
    expect(back.status).toBe(200)
    expect((await call('PUT', `${base}/shop/rollback-settings`, { retention: 10 })).status).toBe(
      200
    )
    expect((await call('POST', `${base}/shop/rollback`, { deploymentId: 'dep_x' })).status).toBe(
      400
    )
    // A routed port cannot disappear.
    expect(
      (await call('PATCH', `${base}/shop`, { ports: [{ name: 'web', containerPort: 80 }] })).status
    ).toBe(409)
    // Container stdout/stderr arrives through the normal log ingest under
    // `ctr:<containerId>`; the route only shows this container's records.
    const shopId = (await call('GET', `${base}/shop`)).body.data.container.containerId
    const ingest = await call('POST', `/api/internal/clusters/${cell}/of/logs`, {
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
    expect(vols.body.data.volumes).toMatchObject([
      { name: 'data', sizeGb: 5, mountPath: '/data', usedBytes: null, usedBytesAt: null },
    ])
    await pool.query(
      `update plane_container_volumes set used_bytes=12345, used_bytes_at=now() where volume_id=$1`,
      [vols.body.data.volumes[0].volumeId]
    )
    const sampled = await call('GET', `${base}/shop/volumes`)
    expect(sampled.body.data.volumes[0].usedBytes).toBe(12345)
    expect(typeof sampled.body.data.volumes[0].usedBytesAt).toBe('string')

    // Batch writes create one deployment per call (not one per key) and are
    // all-or-nothing: a var named after an existing secret rejects the batch
    // without a new deployment. (Kept at the end: the extra deployments
    // would push `first` out of the rollback retention window above.)
    const activeDeployment = async () =>
      (await call('GET', `${base}/shop`)).body.data.container.activeDeploymentId as string
    const deploymentBeforeBatch = await activeDeployment()
    const batchVars = await call('PUT', `${base}/shop/vars`, {
      entries: [
        { key: 'REGION', value: 'eu' },
        { key: 'LEVEL', value: 'verbose' },
      ],
    })
    expect(batchVars.status).toBe(200)
    expect(batchVars.body.data.keys).toEqual(['REGION', 'LEVEL'])
    expect((await call('GET', `${base}/shop/vars`)).body.data.vars).toEqual([
      { key: 'LEVEL', value: 'verbose' },
      { key: 'MODE', value: 'prod' },
      { key: 'REGION', value: 'eu' },
    ])
    const deploymentAfterVars = await activeDeployment()
    expect(deploymentAfterVars).not.toBe(deploymentBeforeBatch)
    const batchSecrets = await call('PUT', `${base}/shop/secrets`, {
      entries: [
        { key: 'TOKEN2', value: 's2' },
        { key: 'TOKEN3', value: 's3', asFile: true },
      ],
    })
    expect(batchSecrets.status).toBe(200)
    expect(batchSecrets.body.data.keys).toEqual(['TOKEN2', 'TOKEN3'])
    expect((await call('GET', `${base}/shop/secrets`)).body.data.keys).toEqual([
      'DB_PASSWORD',
      'TOKEN2',
      'TOKEN3',
    ])
    const deploymentAfterSecrets = await activeDeployment()
    expect(deploymentAfterSecrets).not.toBe(deploymentAfterVars)
    const conflictingBatch = await call('PUT', `${base}/shop/vars`, {
      entries: [
        { key: 'REGION2', value: 'us' },
        { key: 'DB_PASSWORD', value: 'x' },
      ],
    })
    expect(conflictingBatch.status).toBe(400)
    expect(await activeDeployment()).toBe(deploymentAfterSecrets)
    expect(
      (await call('GET', `${base}/shop/vars`)).body.data.vars.some(
        (v: { key: string }) => v.key === 'REGION2'
      )
    ).toBe(false)
    // Restore the pre-batch environment for the tests that reuse `shop`.
    expect((await call('DELETE', `${base}/shop/vars/REGION`)).status).toBe(200)
    expect((await call('DELETE', `${base}/shop/vars/LEVEL`)).status).toBe(200)
    expect((await call('DELETE', `${base}/shop/secrets/TOKEN2`)).status).toBe(200)
    expect((await call('DELETE', `${base}/shop/secrets/TOKEN3`)).status).toBe(200)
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
    const path = `/api/internal/clusters/${cell}/of/containers/status`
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
    // Stop/start follow the same container write rule: a read-only key
    // and a viewer are refused, a write key and an allowed deployer pass.
    await pool.query(
      `update plane_cells set capabilities = capabilities || '{"containerStoppedState":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    expect((await call('POST', `${base}/shop/stop`, undefined, `Bearer ${reader}`)).status).toBe(
      403
    )
    expect((await call('POST', `${base}/shop/stop`, undefined, `Bearer ${writer}`)).status).toBe(
      200
    )
    expect((await call('POST', `${base}/shop/start`, undefined, `Bearer ${viewer}`)).status).toBe(
      403
    )
    expect((await call('POST', `${base}/shop/start`, undefined, `Bearer ${deployer}`)).status).toBe(
      200
    )
  })

  it('rechecks the member deploy grant inside the create and patch transactions', async () => {
    const tag = suffix.replace(/-/g, '').slice(-12)
    async function deployerMember(login: string): Promise<string> {
      const res = await call('POST', '/api/v1/members', { login, teamId: team, role: 'deployer' })
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      return res.body.data.credential as string
    }
    async function containerExists(name: string): Promise<boolean> {
      const { rows } = await pool.query(
        'select 1 from plane_containers where team_id=$1 and cluster_id=$2 and name=$3 and deleted_at is null',
        [team, cell, name]
      )
      return rows.length > 0
    }
    await pool.query('update plane_teams set allow_member_container_deploy=true where team_id=$1', [
      team,
    ])

    // Downgraded to viewer while the image resolves: the create must fail
    // at commit time and leave nothing behind.
    const downLogin = `dd${tag}`
    const downCred = await deployerMember(downLogin)
    resolveHook = async () => {
      await pool.query(
        "update plane_team_members set role='viewer' where login=$1 and team_id=$2",
        [downLogin, team]
      )
    }
    const downgraded = await call(
      'POST',
      base,
      createBody('downgraded-create'),
      `Bearer ${downCred}`
    )
    expect(downgraded.status).toBe(403)
    expect(await containerExists('downgraded-create')).toBe(false)
    // Control: restored deployer creates the same container.
    expect(
      (await call('PUT', `/api/v1/teams/${team}/members/${downLogin}`, { role: 'deployer' })).status
    ).toBe(200)
    expect(
      (await call('POST', base, createBody('downgraded-create'), `Bearer ${downCred}`)).status
    ).toBe(201)
    expect((await call('DELETE', `${base}/downgraded-create?purgeVolumes=1`)).status).toBe(200)

    // The team allow-flag flipped off during resolution.
    const flagLogin = `df${tag}`
    const flagCred = await deployerMember(flagLogin)
    resolveHook = async () => {
      await pool.query(
        'update plane_teams set allow_member_container_deploy=false where team_id=$1',
        [team]
      )
    }
    try {
      const flagged = await call('POST', base, createBody('flag-off-create'), `Bearer ${flagCred}`)
      expect(flagged.status).toBe(403)
      expect(await containerExists('flag-off-create')).toBe(false)
    } finally {
      await pool.query(
        'update plane_teams set allow_member_container_deploy=true where team_id=$1',
        [team]
      )
    }

    // Removed from the team during resolution.
    resolveHook = async () => {
      await pool.query('delete from plane_team_members where login=$1 and team_id=$2', [
        flagLogin,
        team,
      ])
    }
    const removed = await call('POST', base, createBody('removed-create'), `Bearer ${flagCred}`)
    expect(removed.status).toBe(403)
    expect(await containerExists('removed-create')).toBe(false)
    expect(
      (await call('PUT', `/api/v1/teams/${team}/members/${flagLogin}`, { role: 'deployer' })).status
    ).toBe(200)

    // The same recheck guards a patch (deploy) of an existing container:
    // downgraded during its image resolution, no new deployment commits.
    expect((await call('POST', base, createBody('patch-target'))).status).toBe(201)
    const deploymentsOf = async (name: string): Promise<number> => {
      const { rows } = await pool.query(
        `select count(*)::int as n from plane_container_deployments d
           join plane_containers c on c.container_id = d.container_id
          where c.team_id=$1 and c.name=$2`,
        [team, name]
      )
      return Number(rows[0].n)
    }
    expect(await deploymentsOf('patch-target')).toBe(1)
    resolveHook = async () => {
      await pool.query(
        "update plane_team_members set role='viewer' where login=$1 and team_id=$2",
        [flagLogin, team]
      )
    }
    const blockedPatch = await call(
      'PATCH',
      `${base}/patch-target`,
      { image: 'ghcr.io/acme/api:2.0.0' },
      `Bearer ${flagCred}`
    )
    expect(blockedPatch.status).toBe(403)
    expect(await deploymentsOf('patch-target')).toBe(1)
    expect(
      (await call('PUT', `/api/v1/teams/${team}/members/${flagLogin}`, { role: 'deployer' })).status
    ).toBe(200)
    expect(
      (
        await call(
          'PATCH',
          `${base}/patch-target`,
          { image: 'ghcr.io/acme/api:2.0.0' },
          `Bearer ${flagCred}`
        )
      ).status
    ).toBe(200)
    expect(await deploymentsOf('patch-target')).toBe(2)
    expect((await call('DELETE', `${base}/patch-target?purgeVolumes=1`)).status).toBe(200)

    // A member API key narrowed during resolution (scopes dropped to read)
    // fails the same way, and works again once scope is restored.
    const keyLogin = `dk${tag}`
    const keyCred = await deployerMember(keyLogin)
    const raw = async (
      method: string,
      path: string,
      headers: Record<string, string>,
      body?: unknown
    ) => {
      const res = await app.request(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      return { status: res.status, body: text ? (JSON.parse(text) as any) : null, text }
    }
    const sessionHeaders = (token: string) => ({
      authorization: `Session ${token}`,
      'content-type': 'application/json',
      'x-openflare-console-request': '1',
    })
    const signedIn = await raw(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login: keyLogin, password: keyCred }
    )
    expect(signedIn.status).toBe(201)
    const minted = await raw(
      'POST',
      '/api/v1/auth/member-api-keys',
      sessionHeaders(signedIn.body.data.token),
      {
        label: 'container deploy check',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        password: keyCred,
        scopes: ['containers:write'],
        teamIds: [team],
      }
    )
    expect(minted.status, minted.text).toBe(201)
    const memberKey = minted.body.data.key.token as string
    resolveHook = async () => {
      await pool.query(
        'update plane_member_api_keys set scopes=\'["containers:read"]\'::jsonb where login=$1',
        [keyLogin]
      )
    }
    const narrowed = await call(
      'POST',
      base,
      createBody('key-narrowed-create'),
      `Bearer ${memberKey}`
    )
    expect(narrowed.status).toBe(403)
    expect(await containerExists('key-narrowed-create')).toBe(false)
    await pool.query(
      'update plane_member_api_keys set scopes=\'["containers:write"]\'::jsonb where login=$1',
      [keyLogin]
    )
    expect(
      (await call('POST', base, createBody('key-narrowed-create'), `Bearer ${memberKey}`)).status
    ).toBe(201)
    expect((await call('DELETE', `${base}/key-narrowed-create?purgeVolumes=1`)).status).toBe(200)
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
    expect(borrow.body.error?.code ?? borrow.body.code).toBe('OF_REGISTRY_CREDENTIAL_NOT_FOUND')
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
      schema: 'of-container-registry-credential/v1',
      tenantId: team,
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
    expect(after.containerRegistry?.[ref]).toMatchObject({
      tenantId: team,
      password: 'pat-2',
      credentialRevision: 2,
    })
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
    expect(same.status).toBe(202)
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

  it('gates tcp ports and public TCP exposure on cell capabilities', async () => {
    const pgBody = createBody('pg', {
      image: 'postgres:18',
      ports: [{ name: 'pg', containerPort: 5432, protocol: 'tcp' }],
      healthCheck: { kind: 'tcp', portName: 'pg' },
      volumes: [{ name: 'data', mountPath: '/var/lib/postgresql', sizeGb: 10 }],
    })
    // Cell without containerTcpPorts: tcp ports are refused before any write.
    const noTcp = await call('POST', base, pgBody)
    expect(noTcp.status).toBe(409)
    expect(noTcp.body.error?.code ?? noTcp.body.code).toBe('container_tcp_ports_unsupported')
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb
        where cell_id=$1`,
      [cell]
    )
    // tcp ports are never routed or HTTP-probed.
    expect((await call('POST', base, { ...pgBody, autoDomain: true })).status).toBe(400)
    expect(
      (await call('POST', base, { ...pgBody, healthCheck: { kind: 'http', portName: 'pg' } }))
        .status
    ).toBe(400)
    const created = await call('POST', base, pgBody)
    expect(created.status).toBe(201)
    expect(created.body.data.container.spec.ports).toEqual([
      { name: 'pg', containerPort: 5432, protocol: 'tcp' },
    ])
    expect(created.body.data.container.publicPorts).toEqual([])
    expect(
      (
        await call('POST', `${base}/pg/domains`, {
          hostname: `pg.${customDomainZone}`,
          portName: 'pg',
        })
      ).status
    ).toBe(400)

    let tenant = (await desired()).payload.tenants.find((t: any) => t.tenantId === team)
    let ctr = tenant.standaloneContainers.find((x: any) => x.name === 'pg')
    expect(ctr.ports).toEqual([{ name: 'pg', containerPort: 5432, protocol: 'tcp' }])
    expect(ctr.publicTcp).toBeUndefined()

    // Public TCP is off until the cell reports a pool.
    const expose = { portName: 'pg', allowCidrs: ['198.51.100.7/32'] }
    const noPool = await call('POST', `${base}/pg/public-ports`, expose)
    expect(noPool.status).toBe(409)
    expect(noPool.body.error?.code ?? noPool.body.code).toBe('public_tcp_unsupported')
    await pool.query(`update plane_cells set capabilities=$2::jsonb where cell_id=$1`, [
      cell,
      JSON.stringify({
        standaloneContainers: true,
        containerTcpPorts: true,
        standaloneContainersPublicTcp: { address: '203.0.113.10', portRange: [20000, 20001] },
      }),
    ])
    // Validation: tcp port only, CIDR host bits clear, explicit internet opt-in.
    expect(
      (await call('POST', `${base}/shop/public-ports`, { ...expose, portName: 'http' })).status
    ).toBe(400)
    const invalidCidr = await call('POST', `${base}/pg/public-ports`, {
      ...expose,
      allowCidrs: ['198.51.100.7/24'],
    })
    expect(invalidCidr.status).toBe(400)
    expect(invalidCidr.body.error?.message ?? invalidCidr.body.message).toBe(
      "Invalid request: invalid CIDR '198.51.100.7/24'; use CIDR notation (address/prefix). " +
        'The address must be the first address in the range, for example 203.0.113.0/24; ' +
        'for one IPv4 address use /32, for example 203.0.113.5/32'
    )
    const strayKey = await call('POST', `${base}/pg/public-ports`, { ...expose, stray: true })
    expect(strayKey.status).toBe(400)
    expect(strayKey.body.error?.message ?? strayKey.body.message).toBe(
      'Invalid request: unrecognized key(s) "stray"'
    )
    const open = await call('POST', `${base}/pg/public-ports`, {
      ...expose,
      allowCidrs: ['0.0.0.0/0'],
    })
    expect(open.status).toBe(400)
    expect(open.body.error?.code ?? open.body.code).toBe('OF_CONFIRMATION_REQUIRED')
    expect(open.body.error?.message ?? open.body.message).toBe(
      'allowCidrs opens the port to everyone on the internet; ' +
        'acknowledge this by sending confirmOpenToInternet: true in the request body'
    )

    expect(
      (await call('POST', `${base}/pg/public-ports`, { ...expose, showUnverifiedConnection: true }))
        .status
    ).toBe(400)
    const ok = await call('POST', `${base}/pg/public-ports`, expose)
    expect(
      (
        await call('PATCH', `${base}/pg/public-ports/pg`, {
          allowCidrs: expose.allowCidrs,
          showUnverifiedConnection: true,
        })
      ).status
    ).toBe(400)
    expect(ok.status).toBe(201)
    expect(ok.body.data.publicPort).toMatchObject({
      portName: 'pg',
      hostPort: 20000,
      address: '203.0.113.10',
      allowCidrs: ['198.51.100.7/32'],
      status: 'ACTIVE',
      openToInternet: false,
    })
    expect((await call('POST', `${base}/pg/public-ports`, expose)).status).toBe(409)

    tenant = (await desired()).payload.tenants.find((t: any) => t.tenantId === team)
    ctr = tenant.standaloneContainers.find((x: any) => x.name === 'pg')
    expect(ctr.publicTcp).toEqual([
      { portName: 'pg', hostPort: 20000, allowCidrs: ['198.51.100.7/32'] },
    ])

    // Widening to the internet needs confirmation and is audited as such.
    const widen = { allowCidrs: ['0.0.0.0/0', '::/0'] }
    expect((await call('PATCH', `${base}/pg/public-ports/pg`, widen)).status).toBe(400)
    const widened = await call('PATCH', `${base}/pg/public-ports/pg`, {
      ...widen,
      confirmOpenToInternet: true,
    })
    expect(widened.status).toBe(200)
    expect(widened.body.data.publicPort.openToInternet).toBe(true)
    const pgContainerId = (await call('GET', `${base}/pg`)).body.data.container.containerId
    const audit = await pool.query(
      `select action, details from plane_audit_events
        where team_id=$1 and resource_id=$2 and action like 'container.publicPort.%' order by id`,
      [team, pgContainerId]
    )
    expect(audit.rows.map((r) => r.action)).toEqual([
      'container.publicPort.expose',
      'container.publicPort.update',
    ])
    expect(audit.rows[1].details).toMatchObject({ openToInternet: true, hostPort: 20000 })

    // An exposed port may not disappear or turn into http.
    const dropped = await call('PATCH', `${base}/pg`, {
      ports: [{ name: 'pg', containerPort: 5432, protocol: 'http' }],
      healthCheck: null,
    })
    expect(dropped.status).toBe(409)
    expect(dropped.body.error?.code ?? dropped.body.code).toBe('OF_CONTAINER_PORT_IN_USE')

    // Runner-reported listener state shows on the exposure.
    const view = (await call('GET', `${base}/pg`)).body.data.container
    const push = await call('POST', `/api/internal/clusters/${cell}/of/containers/status`, {
      observedAtMs: Date.now() + 60_000,
      revision: 10,
      containers: [
        {
          tenantId: team,
          containerId: view.containerId,
          deploymentId: view.activeDeploymentId,
          desiredReplicas: 1,
          readyReplicas: 1,
          publicTcp: [
            { portName: 'pg', hostPort: 20000, state: 'bind_failed', error: 'EADDRINUSE' },
          ],
        },
      ],
    })
    expect(push.status).toBe(200)
    const listed = await call('GET', `${base}/pg/public-ports`)
    expect(listed.body.data.publicPorts[0].listener).toEqual({
      state: 'bind_failed',
      error: 'EADDRINUSE',
    })

    // A shrunk pool suspends (keeps, stops rendering) the exposure.
    await pool.query(
      `update plane_cells set capabilities=jsonb_set(capabilities,
         '{standaloneContainersPublicTcp,portRange}', '[20001,20001]') where cell_id=$1`,
      [cell]
    )
    expect((await call('GET', `${base}/pg/public-ports`)).body.data.publicPorts[0].status).toBe(
      'SUSPENDED'
    )
    // Capability changes apply on the next publication (as for every bit).
    expect((await call('PUT', `${base}/pg/vars/POSTGRES_DB`, { value: 'app' })).status).toBe(200)
    tenant = (await desired()).payload.tenants.find((t: any) => t.tenantId === team)
    expect(tenant.standaloneContainers.find((x: any) => x.name === 'pg').publicTcp).toBeUndefined()
    await pool.query(
      `update plane_cells set capabilities=jsonb_set(capabilities,
         '{standaloneContainersPublicTcp,portRange}', '[20000,20001]') where cell_id=$1`,
      [cell]
    )

    // Unexpose releases with a cooldown: the port is not reused immediately.
    expect((await call('DELETE', `${base}/pg/public-ports/pg`)).status).toBe(200)
    expect((await call('DELETE', `${base}/pg/public-ports/pg`)).status).toBe(404)
    const again = await call('POST', `${base}/pg/public-ports`, expose)
    expect(again.status).toBe(201)
    expect(again.body.data.publicPort.hostPort).toBe(20001)
    // Pool [20000,20001]: 20000 cooling down, 20001 taken → exhausted.
    const second = await call('POST', base, { ...pgBody, name: 'pg2' })
    expect(second.status).toBe(201)
    const full = await call('POST', `${base}/pg2/public-ports`, expose)
    expect(full.status).toBe(409)
    expect(full.body.error?.code ?? full.body.code).toBe('OF_PUBLIC_PORT_POOL_EXHAUSTED')

    // Deleting the container releases its exposure.
    expect((await call('DELETE', `${base}/pg`)).status).toBe(200)
    expect((await call('DELETE', `${base}/pg2`)).status).toBe(200)
    const active = await pool.query(
      `select 1 from plane_container_public_ports where cluster_id=$1 and released_at is null`,
      [cell]
    )
    expect(active.rowCount).toBe(0)
  })

  it('carries a per-container stop timeout and keeps port exposure deployment-free', async () => {
    await pool.query(`update plane_cells set capabilities=$2::jsonb where cell_id=$1`, [
      cell,
      JSON.stringify({
        standaloneContainers: true,
        containerTcpPorts: true,
        containerStopTimeout: true,
        standaloneContainersPublicTcp: { address: '203.0.113.10', portRange: [20400, 20410] },
      }),
    ])
    const slowBody = (name: string, extra: Record<string, unknown> = {}) => ({
      name,
      image: 'mysql:8.4',
      instance: 'basic',
      ports: [{ name: 'mysql', containerPort: 3306, protocol: 'tcp' }],
      healthCheck: { kind: 'tcp', portName: 'mysql' },
      volumes: [{ name: 'data', mountPath: '/var/lib/mysql', sizeGb: 10 }],
      ...extra,
    })
    const ctrOf = async (name: string) => {
      const tenant = (await desired()).payload.tenants.find((t: any) => t.tenantId === team)
      return tenant.standaloneContainers.find((x: any) => x.name === name)
    }

    // Intake bounds: the timeout is a whole number of seconds within 1..3600.
    for (const bad of [0, 3601, 1.5, '120'])
      expect(
        (await call('POST', base, slowBody('slowdb-bad', { stopTimeoutSecs: bad }))).status,
        String(bad)
      ).toBe(400)

    const created = await call('POST', base, slowBody('slowdb', { stopTimeoutSecs: 120 }))
    expect(created.status).toBe(201)
    expect(created.body.data.container.spec.stopTimeoutSecs).toBe(120)
    const deploymentId = created.body.data.container.activeDeploymentId
    expect(deploymentId).toBeTruthy()
    expect(await ctrOf('slowdb')).toMatchObject({ deploymentId, stopTimeoutSecs: 120 })

    // Exposing a public port is not a deployment: the deployment identity
    // (and with it the published spec fingerprint) is unchanged, so a cell
    // that applies exposures in place has no reason to recreate the
    // instance — least of all one still in its first boot.
    const exposed = await call('POST', `${base}/slowdb/public-ports`, {
      portName: 'mysql',
      allowCidrs: ['198.51.100.7/32'],
    })
    expect(exposed.status).toBe(201)
    const afterExpose = await call('GET', `${base}/slowdb`)
    expect(afterExpose.body.data.container.activeDeploymentId).toBe(deploymentId)
    const deployments = (await call('GET', `${base}/slowdb/deployments`)).body.data.deployments
    expect(deployments).toHaveLength(1)
    expect(deployments[0].cause).toBe('CREATE')
    expect(await ctrOf('slowdb')).toMatchObject({
      deploymentId,
      stopTimeoutSecs: 120,
      publicTcp: [{ portName: 'mysql', hostPort: 20400, allowCidrs: ['198.51.100.7/32'] }],
    })

    // Unexposing is deployment-free too.
    expect((await call('DELETE', `${base}/slowdb/public-ports/mysql`)).status).toBe(200)
    expect((await call('GET', `${base}/slowdb`)).body.data.container.activeDeploymentId).toBe(
      deploymentId
    )
    expect((await call('GET', `${base}/slowdb/deployments`)).body.data.deployments).toHaveLength(1)
    expect(await ctrOf('slowdb')).toMatchObject({ deploymentId, stopTimeoutSecs: 120 })
    expect((await ctrOf('slowdb')).publicTcp).toBeUndefined()

    // PATCH sets a new timeout as a real deployment; null clears it back to
    // the cell default (the field disappears from the spec entirely).
    const patched = await call('PATCH', `${base}/slowdb`, { stopTimeoutSecs: 45 })
    expect(patched.status).toBe(200)
    expect(patched.body.data.container.spec.stopTimeoutSecs).toBe(45)
    expect(patched.body.data.container.activeDeploymentId).not.toBe(deploymentId)
    const cleared = await call('PATCH', `${base}/slowdb`, { stopTimeoutSecs: null })
    expect(cleared.status).toBe(200)
    expect(cleared.body.data.container.spec).not.toHaveProperty('stopTimeoutSecs')
    expect((await call('GET', `${base}/slowdb/deployments`)).body.data.deployments).toHaveLength(3)

    // A cell without the containerStopTimeout capability keeps the stored
    // value in the API but never receives the wire field (its default grace
    // applies); the publication must not fail for a tuning field.
    await pool.query(`update plane_cells set capabilities=$2::jsonb where cell_id=$1`, [
      cell,
      JSON.stringify({
        standaloneContainers: true,
        containerTcpPorts: true,
        standaloneContainersPublicTcp: { address: '203.0.113.10', portRange: [20400, 20410] },
      }),
    ])
    const plain = await call('POST', base, slowBody('slowdb2', { stopTimeoutSecs: 90 }))
    expect(plain.status).toBe(201)
    expect(plain.body.data.container.spec.stopTimeoutSecs).toBe(90)
    // Capability changes apply on the next publication (as for every bit).
    expect(
      (await call('PUT', `${base}/slowdb2/vars/MYSQL_DATABASE`, { value: 'app' })).status
    ).toBe(200)
    expect(await ctrOf('slowdb2')).not.toHaveProperty('stopTimeoutSecs')

    expect((await call('DELETE', `${base}/slowdb`)).status).toBe(200)
    expect((await call('DELETE', `${base}/slowdb2`)).status).toBe(200)
    const active = await pool.query(
      `select 1 from plane_container_public_ports where cluster_id=$1 and released_at is null`,
      [cell]
    )
    expect(active.rowCount).toBe(0)
  })

  it('creates database containers from templates', async () => {
    await pool.query(`update plane_cells set capabilities=$2::jsonb where cell_id=$1`, [
      cell,
      JSON.stringify({
        standaloneContainers: true,
        containerTcpPorts: true,
        standaloneContainersPublicTcp: { address: '203.0.113.10', portRange: [20100, 20110] },
      }),
    ])
    const tplBase = `/api/v1/cells/${cell}/teams/${team}/container-templates`
    const catalog = await call('GET', tplBase)
    expect(catalog.status).toBe(200)
    const pgTpl = catalog.body.data.templates.find((t: any) => t.id === 'postgres')
    expect(pgTpl.available).toBe(true)
    expect(pgTpl.versions.map((v: any) => [v.major, v.default])).toEqual([
      ['18', true],
      ['19', false],
    ])
    expect(catalog.body.data.templates.find((t: any) => t.id === 'redis').versions[0].image).toBe(
      'redis:8'
    )
    expect(
      catalog.body.data.templates
        .find((t: any) => t.id === 'mysql')
        .versions.map((v: any) => v.major)
    ).toEqual(['8.4', '9'])
    expect(catalog.body.data.templates.find((t: any) => t.id === 'mariadb').versions[0].image).toBe(
      'mariadb:11.8'
    )
    expect(
      catalog.body.data.templates.find((t: any) => t.id === 'mongodb').port.containerPort
    ).toBe(27017)
    // A bare cell (no tcp ports) shows the catalog as unavailable and refuses creation.
    const bareCatalog = await call(
      'GET',
      `/api/v1/cells/${bareCell}/teams/${team}/container-templates`
    )
    expect(bareCatalog.body.data.templates[0].available).toBe(false)

    const created = await call('POST', base, {
      name: 'tpl-db',
      template: { id: 'postgres', major: '18' },
      templateInput: { database: 'shop', volumeGb: 20 },
    })
    expect(created.status).toBe(201)
    // A template with only a TCP port is internal by design: no warning.
    expect(created.body.data.warnings).toEqual([])
    const pw = created.body.data.generatedSecrets[0]
    expect(pw.name).toBe('POSTGRES_PASSWORD')
    expect(pw.value).toMatch(/^[A-Za-z0-9]{32}$/)
    expect(created.body.data.connection.internal).toBe(
      `postgres://app:${pw.value}@tpl-db.internal:5432/shop`
    )
    const ctr = created.body.data.container
    expect(ctr.template).toEqual({
      id: 'postgres',
      major: '18',
      unverifiedConnectionPort: null,
      passwordEnv: 'POSTGRES_PASSWORD',
      connection: {
        internal: 'postgres://app:***@tpl-db.internal:5432/shop',
        public: null,
        cli: 'psql "postgres://app:***@tpl-db.internal:5432/shop"',
      },
    })
    expect(ctr.secrets).toEqual([
      'OPENFLARE_POSTGRES_SERVER_CERT',
      'OPENFLARE_POSTGRES_SERVER_KEY',
      'POSTGRES_PASSWORD',
    ])
    expect(ctr.spec.image).toBe('postgres:18')
    expect(ctr.spec.volumes).toMatchObject([
      { name: 'data', mountPath: '/var/lib/postgresql', sizeGb: 20 },
    ])
    expect(JSON.stringify(ctr)).not.toContain(pw.value)
    const [audit] = (
      await pool.query(
        `select details from plane_audit_events where action='container.create' and resource_id=$1`,
        [ctr.containerId]
      )
    ).rows
    expect(audit.details.template).toEqual({ id: 'postgres', major: '18' })
    expect(JSON.stringify(audit.details)).not.toContain(pw.value)
    // Desired carries a digest, never the tag.
    const tenant = (await desired()).payload.tenants.find((t: any) => t.tenantId === team)
    const desiredDb = tenant.standaloneContainers.find((x: any) => x.name === 'tpl-db')
    expect(desiredDb.image).toMatch(/@sha256:/)
    for (const name of ['OPENFLARE_POSTGRES_SERVER_CERT', 'OPENFLARE_POSTGRES_SERVER_KEY']) {
      const entry = desiredDb.env.find((env: any) => env.name === name)
      expect(entry.secretRef).toBe(`ctrsec:${ctr.containerId}:${name}`)
      expect(entry.asFile).toBe(true)
    }

    // Later reads never return the password.
    const read = await call('GET', `${base}/tpl-db`)
    expect(read.body.data.generatedSecrets).toBeUndefined()

    // Minor updates within the major are allowed; a major swap is refused.
    expect((await call('PATCH', `${base}/tpl-db`, { image: 'postgres:18.8' })).status).toBe(200)
    const major = await call('PATCH', `${base}/tpl-db`, { image: 'postgres:19' })
    expect(major.status).toBe(409)
    expect(major.body.error?.code ?? major.body.code).toBe('OF_TEMPLATE_MAJOR_UPGRADE')
    expect((await call('POST', `${base}/tpl-db/deployments`, { image: 'mysql:18' })).status).toBe(
      409
    )

    const exposed = await call('POST', `${base}/tpl-db/public-ports`, {
      portName: 'pg',
      allowCidrs: ['198.51.100.0/24'],
    })
    expect(exposed.status).toBe(201)
    const connection = async () =>
      (await call('GET', `${base}/tpl-db`)).body.data.container.template.connection
    const publicUrl =
      'postgres://app:***@203.0.113.10:20100/shop?sslmode=verify-full&sslrootcert=openflare-postgres-ca.pem'
    expect(await connection()).toMatchObject({ public: publicUrl, cli: `psql "${publicUrl}"` })
    const rejectedHint = await call('PATCH', `${base}/tpl-db/public-ports/pg`, {
      allowCidrs: ['198.51.100.0/24'],
      showUnverifiedConnection: true,
    })
    expect(rejectedHint.status).toBe(400)
    expect(rejectedHint.body.error?.code ?? rejectedHint.body.code).toBe(
      'OF_UNSUPPORTED_CONNECTION_HINT'
    )
    expect(
      (
        await call('PATCH', `${base}/tpl-db/public-ports/pg`, {
          allowCidrs: ['198.51.100.0/24'],
        })
      ).status
    ).toBe(200)
    expect((await connection()).public).toBe(publicUrl)

    const caDownload = await call('GET', `${base}/tpl-db/postgres-tls-ca`)
    expect(caDownload.status).toBe(200)
    expect(caDownload.body.data.fileName).toBe('openflare-postgres-ca.pem')
    expect(caDownload.body.data.pem).toMatch(/^-----BEGIN CERTIFICATE-----/)
    const [caRow] = (
      await pool.query(
        `select certificate_pem, private_key from plane_postgres_tls_ca where id='default'`
      )
    ).rows
    expect(caDownload.body.data.pem).toBe(caRow.certificate_pem)
    const tlsRows = (
      await pool.query(
        `select key, value, as_file from plane_container_secrets where container_id=$1 and key like 'OPENFLARE_POSTGRES_SERVER_%'`,
        [ctr.containerId]
      )
    ).rows
    expect(tlsRows).toHaveLength(2)
    expect(tlsRows.every((row: any) => row.as_file)).toBe(true)
    const tlsSecret = new Map(
      tlsRows.map(
        (row: any) =>
          [
            row.key,
            cipher.decrypt(row.value, secretContexts.containerSecret(ctr.containerId, row.key)),
          ] as const
      )
    )
    const chain = tlsSecret.get('OPENFLARE_POSTGRES_SERVER_CERT')!
    const key = tlsSecret.get('OPENFLARE_POSTGRES_SERVER_KEY')!
    const certificate = await inspectPostgresServerCertificate(chain, caRow.certificate_pem)
    expect(certificate?.issuedByCa).toBe(true)
    expect(certificateCoversNames(certificate!, ['tpl-db.internal', '203.0.113.10'])).toBe(true)
    expect(postgresCertificateMatchesPrivateKey(chain, key)).toBe(true)

    // The periodic rotation pass leaves a fresh valid pair alone, and repairs
    // a mismatched/corrupted pair through an audited immutable deployment.
    const rotationDeps = { pool, signing, secrets: cipher }
    const cleanScan = await rotatePostgresTemplateCertificatesOnce(rotationDeps)
    expect(cleanScan.errors).toEqual([])
    expect(cleanScan.rotated).toBe(0)
    const caMaterial = {
      certificatePem: caRow.certificate_pem,
      privateKeyPem: cipher.decrypt(
        caRow.private_key,
        secretContexts.postgresTlsCaPrivateKey('default')
      ),
    }
    const mismatched = await issuePostgresServerCertificate(caMaterial, [
      'tpl-db.internal',
      '203.0.113.10',
    ])
    await pool.query(
      `update plane_container_secrets set value=$3, updated_at=now()
        where container_id=$1 and key=$2`,
      [
        ctr.containerId,
        'OPENFLARE_POSTGRES_SERVER_KEY',
        cipher.encrypt(
          mismatched.privateKeyPem,
          secretContexts.containerSecret(ctr.containerId, 'OPENFLARE_POSTGRES_SERVER_KEY')
        ),
      ]
    )
    const corruptedScan = await rotatePostgresTemplateCertificatesOnce(rotationDeps)
    expect(corruptedScan.errors).toEqual([])
    expect(corruptedScan.rotated).toBe(1)
    const rotatedRows = (
      await pool.query(
        `select key, value from plane_container_secrets where container_id=$1 and key like 'OPENFLARE_POSTGRES_SERVER_%'`,
        [ctr.containerId]
      )
    ).rows
    const rotatedSecrets = new Map(
      rotatedRows.map(
        (row: any) =>
          [
            row.key,
            cipher.decrypt(row.value, secretContexts.containerSecret(ctr.containerId, row.key)),
          ] as const
      )
    )
    const rotatedChain = rotatedSecrets.get('OPENFLARE_POSTGRES_SERVER_CERT')!
    const rotatedKey = rotatedSecrets.get('OPENFLARE_POSTGRES_SERVER_KEY')!
    expect(rotatedChain).not.toBe(chain)
    const rotatedCertificate = await inspectPostgresServerCertificate(
      rotatedChain,
      caRow.certificate_pem
    )
    expect(rotatedCertificate?.issuedByCa).toBe(true)
    expect(certificateCoversNames(rotatedCertificate!, ['tpl-db.internal', '203.0.113.10'])).toBe(
      true
    )
    expect(postgresCertificateMatchesPrivateKey(rotatedChain, rotatedKey)).toBe(true)
    const rotationAudit = await pool.query(
      `select details from plane_audit_events
        where action='container.postgresTls.rotate' and resource_id=$1`,
      [ctr.containerId]
    )
    expect(rotationAudit.rowCount).toBe(1)
    expect(rotationAudit.rows[0].details.reason).toBe('key-mismatch')
    const redeployed = await call('GET', `${base}/tpl-db`)
    expect(redeployed.body.data.container.activeDeploymentId).toBe(
      rotationAudit.rows[0].details.deploymentId
    )

    // The platform-managed TLS pair rejects user writes and deletes; rotation
    // would otherwise fight the operator or lose the files on the next start.
    for (const managedKey of ['OPENFLARE_POSTGRES_SERVER_CERT', 'OPENFLARE_POSTGRES_SERVER_KEY']) {
      const overwrite = await call('PUT', `${base}/tpl-db/secrets/${managedKey}`, {
        value: 'user-supplied',
      })
      expect(overwrite.status).toBe(400)
      expect(overwrite.body.error?.code ?? overwrite.body.code).toBe(
        'OF_CONTAINER_SECRET_PLATFORM_MANAGED'
      )
      const removed = await call('DELETE', `${base}/tpl-db/secrets/${managedKey}`)
      expect(removed.status).toBe(400)
      expect(removed.body.error?.code ?? removed.body.code).toBe(
        'OF_CONTAINER_SECRET_PLATFORM_MANAGED'
      )
    }

    const redis = await call('POST', base, {
      name: 'tpl-cache',
      template: { id: 'redis', major: '8' },
    })
    expect(redis.status).toBe(201)
    expect(redis.body.data.container.spec.volumes).toMatchObject([
      { name: 'data', mountPath: '/data', sizeGb: 5 },
    ])
    expect(redis.body.data.generatedSecrets[0].name).toBe('REDIS_PASSWORD')
    // The CA download is PostgreSQL-template-only.
    expect((await call('GET', `${base}/tpl-cache/postgres-tls-ca`)).status).toBe(404)

    const mysql = await call('POST', base, {
      name: 'tpl-mysql',
      template: { id: 'mysql', major: '8.4' },
      templateInput: { database: 'shop' },
    })
    expect(mysql.status).toBe(201)
    expect(mysql.body.data.generatedSecrets[0].name).toBe('MYSQL_PASSWORD')
    expect(mysql.body.data.container.spec.image).toBe('mysql:8.4')
    expect(mysql.body.data.container.spec.env).toEqual(
      expect.arrayContaining([
        { name: 'MYSQL_DATABASE', value: 'shop' },
        { name: 'MYSQL_USER', value: 'app' },
        { name: 'MYSQL_RANDOM_ROOT_PASSWORD', value: 'yes' },
        { name: 'MYSQL_ROOT_HOST', value: 'localhost' },
      ])
    )
    expect(mysql.body.data.container.secrets).toEqual(['MYSQL_PASSWORD'])
    expect(mysql.body.data.container.spec.volumes).toMatchObject([
      { name: 'data', mountPath: '/var/lib/mysql', sizeGb: 10 },
    ])
    const mysqlPw = mysql.body.data.generatedSecrets[0].value
    expect(mysql.body.data.connection.internal).toBe(
      `mysql://app:${mysqlPw}@tpl-mysql.internal:3306/shop`
    )
    expect(mysql.body.data.container.template.connection.cli).toBe(
      "mysql -h tpl-mysql.internal -P 3306 -u app -p'***' shop"
    )
    expect(JSON.stringify(mysql.body.data.container)).not.toContain(mysqlPw)
    // Public TCP carries no verified TLS identity, so an exposed MySQL port
    // must not produce a public URL or CLI that hands out the database password.
    const mysqlExposed = await call('POST', `${base}/tpl-mysql/public-ports`, {
      portName: 'mysql',
      showUnverifiedConnection: true,
      allowCidrs: ['198.51.100.0/24'],
    })
    expect(mysqlExposed.status).toBe(201)
    const enabled = (await call('GET', `${base}/tpl-mysql`)).body.data.container
    expect(enabled.template.unverifiedConnectionPort).toBe('mysql')
    expect(enabled.publicPorts[0].showUnverifiedConnection).toBe(true)
    expect(enabled.template.connection.public).toContain('mysql://app:***@203.0.113.10:')
    expect(
      (
        await call('PATCH', `${base}/tpl-mysql/public-ports/mysql`, {
          allowCidrs: ['198.51.100.0/24'],
          showUnverifiedConnection: false,
        })
      ).status
    ).toBe(200)
    const mysqlPublic = await call('GET', `${base}/tpl-mysql`)
    expect(mysqlPublic.body.data.container.template.connection).toEqual({
      internal: `mysql://app:***@tpl-mysql.internal:3306/shop`,
      public: null,
      cli: "mysql -h tpl-mysql.internal -P 3306 -u app -p'***' shop",
    })
    expect(JSON.stringify(mysqlPublic.body.data.container.template.connection)).not.toContain(
      '203.0.113.10'
    )
    expect(JSON.stringify(mysqlPublic.body.data.container)).not.toContain(mysqlPw)
    // Dotted majors pin the line; minor tags inside it pass the guard.
    expect((await call('PATCH', `${base}/tpl-mysql`, { image: 'mysql:8.4.5' })).status).toBe(200)
    expect((await call('PATCH', `${base}/tpl-mysql`, { image: 'mysql:9.0' })).status).toBe(409)

    const mariadb = await call('POST', base, {
      name: 'tpl-mariadb',
      template: { id: 'mariadb', major: '11.4' },
    })
    expect(mariadb.status).toBe(201)
    expect(mariadb.body.data.generatedSecrets[0].name).toBe('MARIADB_PASSWORD')
    expect(mariadb.body.data.container.spec.env).toEqual(
      expect.arrayContaining([
        { name: 'MARIADB_DATABASE', value: 'app' },
        { name: 'MARIADB_USER', value: 'app' },
        { name: 'MARIADB_RANDOM_ROOT_PASSWORD', value: 'yes' },
        { name: 'MARIADB_ROOT_HOST', value: 'localhost' },
      ])
    )
    expect(mariadb.body.data.container.secrets).toEqual(['MARIADB_PASSWORD'])
    const mariadbPw = mariadb.body.data.generatedSecrets[0].value
    expect(mariadb.body.data.connection.internal).toBe(
      `mysql://app:${mariadbPw}@tpl-mariadb.internal:3306/app`
    )
    expect(mariadb.body.data.container.template.connection.cli).toBe(
      "mariadb -h tpl-mariadb.internal -P 3306 -u app -p'***' app"
    )

    // Rows written by the previous root-based template keep their root secret
    // and user in connection metadata after an upgrade.
    const mariadbId = mariadb.body.data.container.containerId
    const mariadbDeploymentId = mariadb.body.data.container.activeDeploymentId
    const currentSpec = (
      await pool.query('select spec from plane_container_deployments where deployment_id=$1', [
        mariadbDeploymentId,
      ])
    ).rows[0].spec
    await pool.query('update plane_container_deployments set spec=$2 where deployment_id=$1', [
      mariadbDeploymentId,
      JSON.stringify({
        ...currentSpec,
        env: [
          { name: 'MARIADB_DATABASE', value: 'app' },
          { name: 'MARIADB_ROOT_HOST', value: '%' },
        ],
      }),
    ])
    const [legacyMariaDbSecret] = (
      await pool.query(
        `select value from plane_container_secrets
          where container_id=$1 and key='MARIADB_PASSWORD'`,
        [mariadbId]
      )
    ).rows
    const legacyMariaDbValue = cipher.decrypt(
      legacyMariaDbSecret.value,
      secretContexts.containerSecret(mariadbId, 'MARIADB_PASSWORD')
    )
    await pool.query(
      `update plane_container_secrets set key='MARIADB_ROOT_PASSWORD', value=$2
       where container_id=$1 and key='MARIADB_PASSWORD'`,
      [
        mariadbId,
        cipher.encrypt(
          legacyMariaDbValue,
          secretContexts.containerSecret(mariadbId, 'MARIADB_ROOT_PASSWORD')
        ),
      ]
    )
    const legacyMariaDb = (await call('GET', `${base}/tpl-mariadb`)).body.data.container
    expect(legacyMariaDb.template).toMatchObject({
      passwordEnv: 'MARIADB_ROOT_PASSWORD',
      connection: {
        internal: 'mysql://root:***@tpl-mariadb.internal:3306/app',
        public: null,
        cli: "mariadb -h tpl-mariadb.internal -P 3306 -u root -p'***' app",
      },
    })
    expect((await call('POST', `${base}/tpl-mariadb/secrets/MARIADB_PASSWORD/reveal`)).status).toBe(
      404
    )
    const legacyReveal = await call(
      'POST',
      `${base}/tpl-mariadb/secrets/MARIADB_ROOT_PASSWORD/reveal`
    )
    expect(legacyReveal.status).toBe(200)
    expect(legacyReveal.body.data).toMatchObject({
      name: 'MARIADB_ROOT_PASSWORD',
      value: mariadbPw,
      connection: {
        internal: `mysql://root:${mariadbPw}@tpl-mariadb.internal:3306/app`,
      },
    })

    // Redeploying the legacy container moves its credential to the
    // application-user secret name and installs the current template
    // env/start command, which remediates the existing volume in place.
    const migrated = await call('PATCH', `${base}/tpl-mariadb`, {})
    expect(migrated.status).toBe(200)
    const migratedContainer = migrated.body.data.container
    expect(migratedContainer.secrets).toEqual(['MARIADB_PASSWORD'])
    expect(migratedContainer.spec.env).toEqual(
      expect.arrayContaining([
        { name: 'MARIADB_DATABASE', value: 'app' },
        { name: 'MARIADB_USER', value: 'app' },
        { name: 'MARIADB_RANDOM_ROOT_PASSWORD', value: 'yes' },
        { name: 'MARIADB_ROOT_HOST', value: 'localhost' },
      ])
    )
    expect(migratedContainer.spec.command?.[2]).toContain('.openflare-app-user')
    expect(migratedContainer.template).toMatchObject({
      passwordEnv: 'MARIADB_PASSWORD',
      connection: {
        internal: 'mysql://app:***@tpl-mariadb.internal:3306/app',
        public: null,
        cli: "mariadb -h tpl-mariadb.internal -P 3306 -u app -p'***' app",
      },
    })
    expect(
      (await call('POST', `${base}/tpl-mariadb/secrets/MARIADB_ROOT_PASSWORD/reveal`)).status
    ).toBe(404)
    const migratedReveal = await call('POST', `${base}/tpl-mariadb/secrets/MARIADB_PASSWORD/reveal`)
    expect(migratedReveal.status).toBe(200)
    expect(migratedReveal.body.data).toMatchObject({
      name: 'MARIADB_PASSWORD',
      value: mariadbPw,
      connection: {
        internal: `mysql://app:${mariadbPw}@tpl-mariadb.internal:3306/app`,
      },
    })

    // PostgreSQL containers stored before the application-role template
    // command existed name the application role in their connection, and
    // the next restart (or start) rewrites the stored spec to the current
    // template command so the entrypoint migrates the existing data
    // volume on that start instead of leaving them on the legacy setup.
    const pgLegacyCreated = await call('POST', base, {
      name: 'tpl-pglegacy',
      template: { id: 'postgres', major: '18' },
      templateInput: { database: 'shop' },
    })
    expect(pgLegacyCreated.status).toBe(201)
    const pgLegacyDeploymentId = pgLegacyCreated.body.data.container.activeDeploymentId
    const pgLegacySpec = (
      await pool.query('select spec from plane_container_deployments where deployment_id=$1', [
        pgLegacyDeploymentId,
      ])
    ).rows[0].spec
    const { command: _legacyCommand, ...legacyPgSpec } = pgLegacySpec
    const rewriteLegacyPgSpec = async (deploymentId: string) => {
      await pool.query('update plane_container_deployments set spec=$2 where deployment_id=$1', [
        deploymentId,
        JSON.stringify(legacyPgSpec),
      ])
    }
    await rewriteLegacyPgSpec(pgLegacyDeploymentId)
    const legacyPg = (await call('GET', `${base}/tpl-pglegacy`)).body.data.container
    // Containers created before the platform CA have no server certificate
    // secrets; the migrated command reads them, so the migration issues them.
    const pgLegacyTlsSecrets = async () =>
      (
        await pool.query(
          `select key, as_file from plane_container_secrets where container_id=$1 and key like 'OPENFLARE_POSTGRES_SERVER_%' order by key`,
          [legacyPg.containerId]
        )
      ).rows
    await pool.query(
      `delete from plane_container_secrets where container_id=$1 and key like 'OPENFLARE_POSTGRES_SERVER_%'`,
      [legacyPg.containerId]
    )
    expect(await pgLegacyTlsSecrets()).toEqual([])
    expect(legacyPg.template.connection.internal).toBe(
      'postgres://app:***@tpl-pglegacy.internal:5432/shop'
    )
    const restarted = await call('POST', `${base}/tpl-pglegacy/restart`)
    expect(restarted.status).toBe(200)
    const restartedCommand = (restarted.body.data.container.spec.command ?? []).join('\n')
    expect(restartedCommand).toContain('unix_socket_directories')
    expect(restartedCommand).toContain('ALTER ROLE postgres PASSWORD NULL')
    expect(restartedCommand).toContain('/run/secrets/OPENFLARE_POSTGRES_SERVER_CERT')
    expect(await pgLegacyTlsSecrets()).toEqual([
      { key: 'OPENFLARE_POSTGRES_SERVER_CERT', as_file: true },
      { key: 'OPENFLARE_POSTGRES_SERVER_KEY', as_file: true },
    ])
    expect(restarted.body.data.container.template.connection.internal).toBe(
      'postgres://app:***@tpl-pglegacy.internal:5432/shop'
    )
    // Start is the other deployment boundary: a stopped container whose
    // stored spec is legacy again comes up on the migrated spec.
    const afterRestart = (await call('GET', `${base}/tpl-pglegacy`)).body.data.container
    await rewriteLegacyPgSpec(afterRestart.activeDeploymentId)
    await pool.query(
      `update plane_cells set capabilities = capabilities || '{"containerStoppedState":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    const stoppedLegacy = await call('POST', `${base}/tpl-pglegacy/stop`)
    expect(stoppedLegacy.status, JSON.stringify(stoppedLegacy.body)).toBe(200)
    const started = await call('POST', `${base}/tpl-pglegacy/start`)
    expect(started.status).toBe(200)
    const startedCommand = (started.body.data.container.spec.command ?? []).join('\n')
    expect(startedCommand).toContain('unix_socket_directories')
    await pool.query(
      `update plane_cells set capabilities = capabilities - 'containerStoppedState' where cell_id=$1`,
      [cell]
    )

    const mongo = await call('POST', base, {
      name: 'tpl-mongo',
      template: { id: 'mongodb', major: '8' },
    })
    expect(mongo.status).toBe(201)
    expect(mongo.body.data.generatedSecrets[0].name).toBe('MONGO_INITDB_ROOT_PASSWORD')
    const mongoPw = mongo.body.data.generatedSecrets[0].value
    expect(mongo.body.data.connection.internal).toBe(
      `mongodb://root:${mongoPw}@tpl-mongo.internal:27017/app?authSource=admin&directConnection=true`
    )
    expect(mongo.body.data.container.spec.volumes).toMatchObject([
      { name: 'data', mountPath: '/data/db', sizeGb: 10 },
    ])

    // Invalid template requests fail validation before any write.
    for (const bad of [
      { name: 'x1', template: { id: 'postgres', major: '17' } },
      { name: 'x2', template: { id: 'redis', major: '8', tag: '7.4' } },
      { name: 'x3', template: { id: 'mysql', major: '8' } },
      { name: 'x3b', template: { id: 'sqlite', major: '3' } },
      {
        name: 'x3c',
        template: { id: 'mongodb', major: '8' },
        templateInput: { persistence: false },
      },
      { name: 'x4', template: { id: 'postgres', major: '18' }, image: 'postgres:18' },
    ])
      expect((await call('POST', base, bad)).status, JSON.stringify(bad)).toBe(400)
    const refused = await call('POST', `/api/v1/cells/${bareCell}/teams/${team}/containers`, {
      name: 'tpl-bare',
      template: { id: 'redis', major: '8' },
    })
    expect(refused.status).toBeGreaterThanOrEqual(400)

    // Cleartext-TLS database templates never render a public connection:
    // exposing their TCP port must leave connection.public null and keep the
    // public address out of every rendered hint (#969, #995, #1009).
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerTcpPorts":true,"standaloneContainersPublicTcp":{"address":"203.0.113.10","portRange":[20300,20310]}}'::jsonb where cell_id=$1`,
      [cell]
    )
    for (const n of ['tpl-cache', 'tpl-mariadb', 'tpl-mongo']) {
      const exposed = await call('POST', `${base}/${n}/public-ports`, {
        portName: n === 'tpl-cache' ? 'redis' : n === 'tpl-mariadb' ? 'mysql' : 'mongo',
        allowCidrs: ['198.51.100.0/24'],
      })
      expect(exposed.status, n).toBe(201)
      const view = (await call('GET', `${base}/${n}`)).body.data.container
      expect(view.template.connection.public, n).toBeNull()
      expect(JSON.stringify(view.template.connection), n).not.toContain('203.0.113.10')
    }
    // Restore the capabilities this test inherits in suite order (the
    // stop-timeout test leaves tcp ports and the 20400-20410 pool enabled).
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerTcpPorts":true,"standaloneContainersPublicTcp":{"address":"203.0.113.10","portRange":[20400,20410]}}'::jsonb where cell_id=$1`,
      [cell]
    )

    for (const n of ['tpl-db', 'tpl-cache', 'tpl-mysql', 'tpl-mariadb', 'tpl-mongo'])
      expect((await call('DELETE', `${base}/${n}?purgeVolumes=1`)).status).toBe(200)
  })

  it('lists and creates compatible catalog templates without exposing unsupported ones', async () => {
    await pool.query(
      `update plane_cells set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb where cell_id=$1`,
      [cell]
    )
    const catalogPath = `/api/v1/cells/${cell}/teams/${team}/app-catalog`
    const scopedKey = async (label: string, scopes: string[]) => {
      const res = await call('POST', '/api/v1/api-keys', { label, scopes })
      expect(res.status).toBe(201)
      return `Bearer ${res.body.data.key.token}`
    }
    const catalogReader = await scopedKey(`ct-read-${suffix}`, ['containers:read'])
    const catalogWriter = await scopedKey(`ct-write-${suffix}`, ['containers:write'])
    const unrelatedKey = await scopedKey(`ct-unrelated-${suffix}`, ['kv:read'])
    expect((await call('GET', catalogPath, undefined, catalogReader)).status).toBe(200)
    expect((await call('GET', `${catalogPath}/acme-notes`, undefined, catalogReader)).status).toBe(
      200
    )
    expect((await call('GET', `${catalogPath}/acme-notes`, undefined, unrelatedKey)).status).toBe(
      403
    )
    const readOnlyCreate = await call(
      'POST',
      base,
      { name: 'ct-scope-denied', template: { source: 'catalog', id: 'acme-notes' } },
      catalogReader
    )
    expect(readOnlyCreate.status).toBe(403)
    const writerCreate = await call(
      'POST',
      base,
      { name: 'ct-scope-allowed', template: { source: 'catalog', id: 'acme-notes' } },
      catalogWriter
    )
    expect(writerCreate.status, JSON.stringify(writerCreate.body)).toBe(201)
    expect((await call('DELETE', `${base}/ct-scope-allowed?purgeVolumes=1`)).status).toBe(200)

    const catalog = await call('GET', catalogPath)
    expect(catalog.status).toBe(200)
    expect(catalog.body.data.source.revision).toBe('0123456789abcdef0123456789abcdef01234567')
    expect(catalog.body.data.templates).toHaveLength(6)
    const notesSummary = catalog.body.data.templates.find((t: any) => t.id === 'acme-notes')
    expect(notesSummary).toMatchObject({
      status: 'compatible-current',
      verification: 'not-run',
      available: true,
    })
    const stackSummary = catalog.body.data.templates.find((t: any) => t.id === 'acme-stack')
    expect(stackSummary).toMatchObject({
      status: 'blocked-platform',
      available: false,
      unavailableReason: 'blocked-platform',
    })
    expect(stackSummary.reasons.map((r: any) => r.code)).toContain('multi-service')

    const detail = await call('GET', `${catalogPath}/acme-notes`)
    expect(detail.status).toBe(200)
    expect(detail.body.data.template.status).toBe('compatible-current')
    const settings = detail.body.data.template.recipe.settings
    expect(settings.find((x: any) => x.key === 'TIMEZONE')).toMatchObject({
      kind: 'env',
      sensitive: false,
      editable: true,
      defaultValue: 'UTC',
    })
    expect(settings.find((x: any) => x.key === 'NOTES_HOST')).toMatchObject({
      editable: false,
      defaultValue: '<automatic hostname>',
    })
    expect(JSON.stringify(settings)).not.toContain('__OPENFLARE_GENERATED_')

    const notes = await call('POST', base, {
      name: 'ct-notes',
      template: { source: 'catalog', id: 'acme-notes' },
      templateInput: { volumes: { 'notes-data': 2 }, values: { TIMEZONE: 'Europe/Berlin' } },
    })
    expect(notes.status, JSON.stringify(notes.body)).toBe(201)
    expect(notes.body.data.container.template).toMatchObject({
      id: 'catalog:acme-notes',
      major: '0123456789abcdef0123456789abcdef01234567',
    })
    expect(notes.body.data.container.spec).toMatchObject({
      image: 'docker.io/acme/notes:1.0',
      ports: [{ name: 'p8080', containerPort: 8080, protocol: 'http' }],
      volumes: [{ name: 'notes-data', mountPath: '/data', sizeGb: 2 }],
    })
    expect(notes.body.data.container.hostnames.map((h: any) => h.hostname)).toContain(
      `ct-notes.${workerDomain}`
    )
    const notesEnv = notes.body.data.container.spec.env
    expect(notesEnv).toEqual(
      expect.arrayContaining([
        { name: 'TIMEZONE', value: 'Europe/Berlin' },
        { name: 'NOTES_HOST', value: `ct-notes.${workerDomain}` },
        { name: 'PUBLIC_URL', value: `https://ct-notes.${workerDomain}/` },
      ])
    )
    expect(JSON.stringify(notes.body.data.container.spec)).not.toContain('__OPENFLARE_GENERATED_')

    const storage = await call('POST', base, {
      name: 'ct-storage',
      template: { source: 'catalog', id: 'acme-storage' },
    })
    expect(storage.status, JSON.stringify(storage.body)).toBe(201)
    expect(storage.body.data.container.hostnames.map((h: any) => [h.hostname, h.kind])).toEqual(
      expect.arrayContaining([
        [`p9001-ct-storage.${workerDomain}`, 'MANAGED'],
        [`p9000-ct-storage.${workerDomain}`, 'MANAGED'],
      ])
    )
    expect(storage.body.data.container.spec.env).toEqual(
      expect.arrayContaining([
        {
          name: 'STORAGE_CONSOLE_URL',
          value: `http://p9001-ct-storage.${workerDomain}`,
        },
      ])
    )

    const first = await call('POST', base, {
      name: 'ct-sec-a',
      template: { source: 'catalog', id: 'acme-notes' },
    })
    const second = await call('POST', base, {
      name: 'ct-sec-b',
      template: { source: 'catalog', id: 'acme-notes' },
    })
    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    const firstSecret = first.body.data.generatedSecrets[0]
    const secondSecret = second.body.data.generatedSecrets[0]
    expect(firstSecret.name).toBe('NOTES_SECRET_KEY')
    expect(firstSecret.value).toMatch(/^[a-z0-9]{16}$/)
    expect(secondSecret.value).toMatch(/^[a-z0-9]{16}$/)
    expect(secondSecret.value).not.toBe(firstSecret.value)
    expect(first.body.data.container.secrets).toEqual(['NOTES_SECRET_KEY'])
    expect(JSON.stringify(first.body.data.container)).not.toContain(firstSecret.value)
    const [storedSecret] = (
      await pool.query(
        `select value from plane_container_secrets where container_id=$1 and key='NOTES_SECRET_KEY'`,
        [first.body.data.container.containerId]
      )
    ).rows
    expect(storedSecret.value).not.toBe(firstSecret.value)
    expect(
      cipher.decrypt(
        storedSecret.value,
        secretContexts.containerSecret(first.body.data.container.containerId, 'NOTES_SECRET_KEY')
      )
    ).toBe(firstSecret.value)
    const [audit] = (
      await pool.query(
        `select details from plane_audit_events where action='container.create' and resource_id=$1`,
        [first.body.data.container.containerId]
      )
    ).rows
    expect(JSON.stringify(audit.details)).not.toContain(firstSecret.value)

    const overridden = await call('POST', base, {
      name: 'ct-sec-c',
      template: { source: 'catalog', id: 'acme-notes' },
      templateInput: { values: { NOTES_SECRET_KEY: 'user-chosen-secret' } },
    })
    expect(overridden.status).toBe(201)
    expect(overridden.body.data.generatedSecrets).toEqual([])
    expect(JSON.stringify(overridden.body.data.container)).not.toContain('user-chosen-secret')

    const missingRequired = await call('POST', base, {
      name: 'ct-payments-missing',
      template: { source: 'catalog', id: 'acme-payments' },
    })
    expect(missingRequired.status).toBe(400)
    expect(JSON.stringify(missingRequired.body)).toContain('STRIPE_API_KEY')

    const payments = await call('POST', base, {
      name: 'ct-payments',
      template: { source: 'catalog', id: 'acme-payments' },
      templateInput: { values: { STRIPE_API_KEY: 'sk_test_123' } },
    })
    expect(payments.status, JSON.stringify(payments.body)).toBe(201)
    expect(payments.body.data.container.spec.env).toEqual(
      expect.arrayContaining([
        { name: 'SMTP_HOST', value: '' },
        { name: 'BILLING_MODE', value: '' },
      ])
    )
    expect(JSON.stringify(payments.body.data.container.spec)).not.toContain('openflare-required-')

    const badValue = await call('POST', base, {
      name: 'ct-bad-value',
      template: { source: 'catalog', id: 'acme-notes' },
      templateInput: { values: { DOES_NOT_EXIST: 'x' } },
    })
    expect(badValue.status).toBe(400)
    const automaticHostOverride = await call('POST', base, {
      name: 'ct-bad-host-override',
      template: { source: 'catalog', id: 'acme-notes' },
      templateInput: { values: { NOTES_HOST: 'manual.example.test' } },
    })
    expect(automaticHostOverride.status).toBe(400)
    const emptyGeneratedSecret = await call('POST', base, {
      name: 'ct-empty-secret',
      template: { source: 'catalog', id: 'acme-payments' },
      templateInput: { values: { APP_SECRET: '' } },
    })
    expect(emptyGeneratedSecret.status).toBe(400)
    const contradictoryDomains = await call('POST', base, {
      name: 'ct-contradictory-domains',
      template: { source: 'catalog', id: 'acme-storage' },
      templateInput: {
        autoDomain: true,
        domains: [{ hostname: 'console.example.test', portName: 'p9001' }],
      },
    })
    expect(contradictoryDomains.status).toBe(400)
    const unsupported = await call('POST', base, {
      name: 'ct-stack',
      template: { source: 'catalog', id: 'acme-stack' },
    })
    expect(unsupported.status).toBe(422)
    expect(unsupported.body.error?.code ?? unsupported.body.code).toBe('OF_TEMPLATE_UNSUPPORTED')
    const missing = await call('POST', base, {
      name: 'ct-missing',
      template: { source: 'catalog', id: 'does-not-exist' },
    })
    expect(missing.status).toBe(404)

    for (const n of ['ct-notes', 'ct-storage', 'ct-sec-a', 'ct-sec-b', 'ct-sec-c', 'ct-payments'])
      expect((await call('DELETE', `${base}/${n}?purgeVolumes=1`)).status).toBe(200)
  })

  describe('multi-service catalog stacks', () => {
    const stackFixtureFile = new URL('../test-fixtures/app-catalog-stack.v1.json', import.meta.url)
    const previousCatalogFile = process.env.OPENFLARE_APP_CATALOG_FILE
    let stackCatalogFile: string
    const tempDirs: string[] = []

    beforeAll(async () => {
      // Three services: web (primary) depends on db and cache.
      const bundle = JSON.parse(await readFile(stackFixtureFile, 'utf8'))
      const template = bundle.templates[0]
      template.features.serviceCount = 3
      template.features.activeServiceCount = 3
      const web = template.stack.services.find((s: any) => s.key === 'web')
      web.dependsOn = ['db', 'cache']
      template.stack.tokens.push({
        token: '__OPENFLARE_GENERATED_4__',
        helper: 'username',
        sensitive: false,
      })
      const db = template.stack.services.find((s: any) => s.key === 'db')
      db.recipe.env.find((entry: any) => entry.name === 'POSTGRES_USER').value =
        '__OPENFLARE_GENERATED_4__'
      web.recipe.env.push({
        name: 'DATABASE_USER',
        value: 'db-__OPENFLARE_GENERATED_4__',
      })
      template.stack.services.push({
        key: 'cache',
        dependsOn: [],
        recipe: {
          autoDomain: false,
          domainRequests: [],
          env: [],
          secrets: [{ name: 'CACHE_PASSWORD', value: 'cache-__OPENFLARE_GENERATED_1__' }],
          instance: 'basic',
          replicas: 1,
          restartPolicy: 'always',
          volumes: [],
          tokens: [],
          settings: [],
          inputPlaceholders: [],
          ports: [{ containerPort: 6379, name: 'p6379', protocol: 'tcp' }],
          image: 'docker.io/library/redis:7',
        },
      })
      const dir = await mkdtemp(path.join(tmpdir(), 'ctr-stack-'))
      tempDirs.push(dir)
      stackCatalogFile = path.join(dir, 'app-catalog-stack3.v1.json')
      await writeFile(stackCatalogFile, JSON.stringify(bundle))
    })
    afterAll(async () => {
      for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
    })
    beforeEach(async () => {
      process.env.OPENFLARE_APP_CATALOG_FILE = stackCatalogFile
      resetCatalogCacheForTests()
      await pool.query(
        `update plane_cells set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb where cell_id=$1`,
        [cell]
      )
    })
    afterEach(() => {
      failingImages.clear()
      if (previousCatalogFile === undefined) delete process.env.OPENFLARE_APP_CATALOG_FILE
      else process.env.OPENFLARE_APP_CATALOG_FILE = previousCatalogFile
      resetCatalogCacheForTests()
    })

    const liveContainers = async (prefix: string) =>
      (
        await pool.query(
          `select c.name, c.template_id, p.name as project, e.name as environment
             from plane_containers c
             join plane_project_environments e on e.environment_id=c.environment_id
             join plane_projects p on p.project_id=e.project_id
            where c.team_id=$1 and c.cluster_id=$2 and c.deleted_at is null
              and (c.name=$3 or c.name like $3 || '-%')
            order by c.name`,
          [team, cell, prefix]
        )
      ).rows
    const deleteAll = async (prefix: string) => {
      for (const row of await liveContainers(prefix))
        expect((await call('DELETE', `${base}/${row.name}?purgeVolumes=1`)).status).toBe(200)
    }

    it('creates every service of a stack template', async () => {
      const name = 'ct-stack-ok'
      const created = await call('POST', base, {
        name,
        template: { source: 'catalog', id: 'acme-demo-stack' },
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const data = created.body.data
      expect(data.container.name).toBe(name)
      expect(data.container.template).toMatchObject({ id: 'catalog:acme-demo-stack' })
      expect(data.deployment).toBeTruthy()
      expect(data.services).toHaveLength(3)
      // Dependencies first, ties by key; the primary carries the requested name.
      expect(data.services.map((s: any) => [s.key, s.name])).toEqual([
        ['cache', `${name}-cache`],
        ['db', `${name}-db`],
        ['web', name],
      ])
      for (const service of data.services) {
        expect(service.container.name).toBe(service.name)
        expect(service.deployment).toBeTruthy()
        expect(service).not.toHaveProperty('generatedSecrets')
        // web has a managed hostname; db and cache are TCP-only.
        expect(service.warnings).toEqual([])
      }
      expect(data.services[2].container.id).toBe(data.container.id)
      // Stack-level secrets, each tagged with its service; one shared password.
      expect(data.generatedSecrets.map((s: any) => [s.service, s.name])).toEqual([
        ['cache', 'CACHE_PASSWORD'],
        ['db', 'POSTGRES_PASSWORD'],
        ['web', 'DATABASE_URL'],
      ])
      const password = data.generatedSecrets.find(
        (secret: any) => secret.service === 'db' && secret.name === 'POSTGRES_PASSWORD'
      ).value
      expect(
        data.generatedSecrets.find(
          (secret: any) => secret.service === 'cache' && secret.name === 'CACHE_PASSWORD'
        ).value
      ).toBe(`cache-${password}`)
      expect(
        data.generatedSecrets.find(
          (secret: any) => secret.service === 'web' && secret.name === 'DATABASE_URL'
        ).value
      ).toBe(`postgres://demo:${password}@${name}-db.internal:5432/demo`)
      expect(data.container.hostnames.map((h: any) => h.hostname)).toContain(
        `${name}.${workerDomain}`
      )

      const rows = await liveContainers(name)
      expect(rows.map((r: any) => [r.name, r.template_id])).toEqual([
        [name, 'catalog:acme-demo-stack'],
        [`${name}-cache`, 'catalog:acme-demo-stack:cache'],
        [`${name}-db`, 'catalog:acme-demo-stack:db'],
      ])
      expect(new Set(rows.map((r: any) => `${r.project}/${r.environment}`))).toEqual(
        new Set([`${name}/production`])
      )

      const services = data.services as any[]
      const webService = services.find((service) => service.key === 'web')!
      const dbService = services.find((service) => service.key === 'db')!
      const cacheService = services.find((service) => service.key === 'cache')!
      expect(data.container.stack).toMatchObject({
        sourceKind: 'catalog',
        source: 'acme-demo-stack',
        serviceKey: 'web',
        primary: true,
        dependsOn: ['db', 'cache'],
      })
      const stackId = data.container.stack.id as string
      expect(dbService.container.stack).toMatchObject({
        id: stackId,
        serviceKey: 'db',
        primary: false,
        dependsOn: [],
      })
      expect(cacheService.container.stack).toMatchObject({
        id: stackId,
        serviceKey: 'cache',
        primary: false,
        dependsOn: [],
      })
      const dbShared = dbService.container.stack.sharedValues.find((value: any) =>
        value.references.some((ref: any) => ref.key === 'POSTGRES_PASSWORD')
      )
      const webShared = webService.container.stack.sharedValues.find((value: any) =>
        value.references.some((ref: any) => ref.key === 'DATABASE_URL')
      )
      expect(dbShared).toMatchObject({
        valueId: webShared.valueId,
        helper: 'password',
        sensitive: true,
        references: [{ kind: 'secret', key: 'POSTGRES_PASSWORD' }],
      })
      expect(webShared.references).toEqual([{ kind: 'secret', key: 'DATABASE_URL' }])
      expect(dbService.container.stack.sharedValues).toHaveLength(2)
      expect(webService.container.stack.sharedValues).toHaveLength(2)
      const cacheShared = cacheService.container.stack.sharedValues.find(
        (value: any) => value.valueId === webShared.valueId
      )
      expect(cacheShared?.references).toEqual([{ kind: 'secret', key: 'CACHE_PASSWORD' }])
      expect(JSON.stringify(dbService.container.stack)).not.toContain(password)
      expect(JSON.stringify(dbService.container.stack)).not.toContain('__OPENFLARE_GENERATED_')

      const membership = await pool.query(
        `select member.service_key, member.primary_service, member.depends_on,
                stack.source_kind, stack.source
           from plane_container_stack_members member
           join plane_container_stacks stack on stack.stack_id=member.stack_id
          where member.stack_id=$1 order by member.service_key`,
        [stackId]
      )
      expect(membership.rows).toEqual([
        {
          service_key: 'cache',
          primary_service: false,
          depends_on: [],
          source_kind: 'catalog',
          source: 'acme-demo-stack',
        },
        {
          service_key: 'db',
          primary_service: false,
          depends_on: [],
          source_kind: 'catalog',
          source: 'acme-demo-stack',
        },
        {
          service_key: 'web',
          primary_service: true,
          depends_on: ['db', 'cache'],
          source_kind: 'catalog',
          source: 'acme-demo-stack',
        },
      ])

      const rotated = await call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/container-stacks/${stackId}/shared-values/${webShared.valueId}/rotate`,
        { confirm: true }
      )
      expect(rotated.status, JSON.stringify(rotated.body)).toBe(200)
      expect(rotated.body.data).toMatchObject({
        stackId,
        valueId: webShared.valueId,
        generated: true,
      })
      const rotatedPassword = rotated.body.data.value as string
      expect(rotatedPassword).toMatch(/^[a-z0-9]{24}$/)
      expect(rotatedPassword).not.toBe(password)
      expect(rotated.body.data.rotated.map((item: any) => item.service)).toEqual([
        'cache',
        'db',
        'web',
      ])
      expect(rotated.body.data.rotated.map((item: any) => item.references)).toEqual([
        [{ kind: 'secret', key: 'CACHE_PASSWORD' }],
        [{ kind: 'secret', key: 'POSTGRES_PASSWORD' }],
        [{ kind: 'secret', key: 'DATABASE_URL' }],
      ])
      for (const item of rotated.body.data.rotated) {
        expect(item.containerId).toMatch(/^ctr_[0-9a-f]{20}$/)
        expect(item.deploymentId).toEqual(expect.any(String))
        expect(item.revision).toEqual(expect.any(Number))
      }

      const stored = await pool.query(
        `select container_id, key, value from plane_container_secrets
          where container_id = any($1::text[])`,
        [
          [
            cacheService.container.containerId,
            dbService.container.containerId,
            webService.container.containerId,
          ],
        ]
      )
      const plaintext = new Map(
        stored.rows.map((row) => [
          `${row.container_id}:${row.key}`,
          cipher.decrypt(row.value, secretContexts.containerSecret(row.container_id, row.key)),
        ])
      )
      expect(plaintext.get(`${cacheService.container.containerId}:CACHE_PASSWORD`)).toBe(
        `cache-${rotatedPassword}`
      )
      expect(plaintext.get(`${dbService.container.containerId}:POSTGRES_PASSWORD`)).toBe(
        rotatedPassword
      )
      expect(plaintext.get(`${webService.container.containerId}:DATABASE_URL`)).toBe(
        `postgres://demo:${rotatedPassword}@${name}-db.internal:5432/demo`
      )

      const audits = await pool.query(
        `select action, resource_id, details from plane_audit_events
          where action in ('container.stack.sharedValue.rotate','container.stack.value.rotate')
            and details->>'valueId'=$1
          order by id`,
        [webShared.valueId]
      )
      expect(
        audits.rows.filter((row) => row.action === 'container.stack.value.rotate')
      ).toHaveLength(3)
      expect(
        audits.rows.filter((row) => row.action === 'container.stack.sharedValue.rotate')
      ).toHaveLength(1)
      expect(JSON.stringify(audits.rows)).not.toContain(rotatedPassword)
      expect(JSON.stringify(audits.rows)).not.toContain(password)

      // A corrupted downstream secret makes the second rotation fail after
      // `cache` and `db` have already committed. The operation must restore
      // those earlier members in reverse order instead of leaving the stack
      // split across two passwords.
      await pool.query(
        `update plane_container_secrets set value='corrupt-ciphertext'
          where container_id=$1 and key='DATABASE_URL'`,
        [webService.container.containerId]
      )
      const failed = await call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/container-stacks/${stackId}/shared-values/${webShared.valueId}/rotate`,
        { confirm: true }
      )
      expect(failed.status).toBe(500)
      expect(JSON.stringify(failed.body)).not.toContain(rotatedPassword)
      const restored = await pool.query(
        `select container_id, key, value from plane_container_secrets
          where (container_id=$1 and key='POSTGRES_PASSWORD')
             or (container_id=$2 and key='CACHE_PASSWORD')`,
        [dbService.container.containerId, cacheService.container.containerId]
      )
      const restoredPlaintext = new Map(
        restored.rows.map((row) => [
          `${row.container_id}:${row.key}`,
          cipher.decrypt(row.value, secretContexts.containerSecret(row.container_id, row.key)),
        ])
      )
      expect(restoredPlaintext.get(`${dbService.container.containerId}:POSTGRES_PASSWORD`)).toBe(
        rotatedPassword
      )
      expect(restoredPlaintext.get(`${cacheService.container.containerId}:CACHE_PASSWORD`)).toBe(
        `cache-${rotatedPassword}`
      )
      const auditsAfterRollback = await pool.query(
        `select action, outcome, details from plane_audit_events
          where action in ('container.stack.sharedValue.rotate','container.stack.value.rotate','container.stack.value.rollback')
            and details->>'valueId'=$1
          order by id`,
        [webShared.valueId]
      )
      expect(
        auditsAfterRollback.rows.filter((row) => row.action === 'container.stack.value.rotate')
      ).toHaveLength(5)
      const rollbackAudits = auditsAfterRollback.rows.filter(
        (row) => row.action === 'container.stack.value.rollback'
      )
      expect(rollbackAudits.map((row) => row.details.service)).toEqual(['db', 'cache'])
      const stackAudits = auditsAfterRollback.rows.filter(
        (row) => row.action === 'container.stack.sharedValue.rotate'
      )
      expect(stackAudits.map((row) => row.outcome)).toEqual(['success', 'failed'])
      expect(stackAudits[1].details.rollback).toBe('completed')
      expect(JSON.stringify(auditsAfterRollback.rows)).not.toContain(rotatedPassword)

      const manual = await call(
        'PUT',
        `/api/v1/cells/${cell}/teams/${team}/containers/${webService.container.name}/secrets/DATABASE_URL`,
        { value: 'manual-override' }
      )
      expect(manual.status, JSON.stringify(manual.body)).toBe(200)
      const afterManual = await call(
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/containers/${webService.container.name}`
      )
      expect(
        afterManual.body.data.container.stack.sharedValues.some((value: any) =>
          value.references.some((ref: any) => ref.key === 'DATABASE_URL')
        )
      ).toBe(false)
      expect(
        afterManual.body.data.container.stack.sharedValues.some((value: any) =>
          value.references.some((ref: any) => ref.key === 'DATABASE_USER')
        )
      ).toBe(true)
      await deleteAll(name)
    })

    it('rotates a shared nonsensitive value through embedded env entries', async () => {
      const name = 'ct-stack-env-rotate'
      const created = await call('POST', base, {
        name,
        template: { source: 'catalog', id: 'acme-demo-stack' },
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const services = created.body.data.services as any[]
      const webService = services.find((service) => service.key === 'web')!
      const dbService = services.find((service) => service.key === 'db')!
      const stackId = created.body.data.container.stack.id as string
      const shared = dbService.container.stack.sharedValues.find((value: any) =>
        value.references.some((ref: any) => ref.key === 'POSTGRES_USER')
      )
      expect(shared).toMatchObject({
        helper: 'username',
        sensitive: false,
        references: [{ kind: 'env', key: 'POSTGRES_USER' }],
      })
      expect(
        webService.container.stack.sharedValues.find(
          (value: any) => value.valueId === shared.valueId
        )?.references
      ).toEqual([{ kind: 'env', key: 'DATABASE_USER' }])
      const initialDbUser = dbService.container.spec.env.find(
        (entry: any) => entry.name === 'POSTGRES_USER'
      ).value as string
      expect(initialDbUser).toMatch(/^user[0-9a-f]{8}$/)
      expect(
        webService.container.spec.env.find((entry: any) => entry.name === 'DATABASE_USER').value
      ).toBe(`db-${initialDbUser}`)

      const rotated = await call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/container-stacks/${stackId}/shared-values/${shared.valueId}/rotate`,
        { confirm: true }
      )
      expect(rotated.status, JSON.stringify(rotated.body)).toBe(200)
      const rotatedUser = rotated.body.data.value as string
      expect(rotatedUser).toMatch(/^user[0-9a-f]{8}$/)
      expect(rotatedUser).not.toBe(initialDbUser)
      expect(rotated.body.data.rotated.map((item: any) => [item.service, item.references])).toEqual(
        [
          ['db', [{ kind: 'env', key: 'POSTGRES_USER' }]],
          ['web', [{ kind: 'env', key: 'DATABASE_USER' }]],
        ]
      )
      const dbAfter = await call('GET', `${base}/${dbService.container.name}`)
      const webAfter = await call('GET', `${base}/${webService.container.name}`)
      expect(
        dbAfter.body.data.container.spec.env.find((entry: any) => entry.name === 'POSTGRES_USER')
          .value
      ).toBe(rotatedUser)
      expect(
        webAfter.body.data.container.spec.env.find((entry: any) => entry.name === 'DATABASE_USER')
          .value
      ).toBe(`db-${rotatedUser}`)

      const manual = await call('PUT', `${base}/${webService.container.name}/vars/DATABASE_USER`, {
        value: 'manual-user',
      })
      expect(manual.status, JSON.stringify(manual.body)).toBe(200)
      const afterManual = await call('GET', `${base}/${webService.container.name}`)
      expect(
        afterManual.body.data.container.stack.sharedValues.some((value: any) =>
          value.references.some((ref: any) => ref.key === 'DATABASE_USER')
        )
      ).toBe(false)
      expect(
        afterManual.body.data.container.stack.sharedValues.some((value: any) =>
          value.references.some((ref: any) => ref.key === 'DATABASE_URL')
        )
      ).toBe(true)
      await deleteAll(name)
    })

    it('rotates a member that migrated to another cell in place', async () => {
      const name = 'ct-stack-xcell'
      const created = await call('POST', base, {
        name,
        template: { source: 'catalog', id: 'acme-demo-stack' },
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const services = created.body.data.services as any[]
      const cacheService = services.find((service) => service.key === 'cache')!
      const dbService = services.find((service) => service.key === 'db')!
      const stackId = created.body.data.container.stack.id as string
      const shared = dbService.container.stack.sharedValues.find((value: any) =>
        value.references.some((ref: any) => ref.key === 'POSTGRES_PASSWORD')
      )

      // A completed cross-cell migration keeps the container identity and its
      // stack membership on the target cell. Rotation must still reach the
      // member there instead of silently splitting the shared value.
      await pool.query(
        `update plane_cells set capabilities='{"standaloneContainers":true,"containerTcpPorts":true}'::jsonb where cell_id=$1`,
        [bareCell]
      )
      // A cell that hosts no member of the stack cannot address it.
      const wrongCell = await call(
        'POST',
        `/api/v1/cells/${bareCell}/teams/${team}/container-stacks/${stackId}/shared-values/${shared.valueId}/rotate`,
        { confirm: true }
      )
      expect(wrongCell.status, JSON.stringify(wrongCell.body)).toBe(404)

      await pool.query('update plane_containers set cluster_id=$1 where container_id=$2', [
        bareCell,
        cacheService.container.containerId,
      ])

      const rotated = await call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/container-stacks/${stackId}/shared-values/${shared.valueId}/rotate`,
        { confirm: true }
      )
      expect(rotated.status, JSON.stringify(rotated.body)).toBe(200)
      expect(rotated.body.data.rotated.map((item: any) => [item.service, item.cellId])).toEqual([
        ['cache', bareCell],
        ['db', cell],
        ['web', cell],
      ])
      const rotatedPassword = rotated.body.data.value as string
      const stored = await pool.query(
        `select value from plane_container_secrets where container_id=$1 and key='CACHE_PASSWORD'`,
        [cacheService.container.containerId]
      )
      expect(
        cipher.decrypt(
          stored.rows[0].value,
          secretContexts.containerSecret(cacheService.container.containerId, 'CACHE_PASSWORD')
        )
      ).toBe(`cache-${rotatedPassword}`)

      // An explicit value is written verbatim: `$` replacement patterns must
      // not be expanded.
      const explicitValue = "pa$$w$&rd$`x$'"
      const explicit = await call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/container-stacks/${stackId}/shared-values/${shared.valueId}/rotate`,
        { value: explicitValue, confirm: true }
      )
      expect(explicit.status, JSON.stringify(explicit.body)).toBe(200)
      const storedExplicit = await pool.query(
        `select value from plane_container_secrets where container_id=$1 and key='CACHE_PASSWORD'`,
        [cacheService.container.containerId]
      )
      expect(
        cipher.decrypt(
          storedExplicit.rows[0].value,
          secretContexts.containerSecret(cacheService.container.containerId, 'CACHE_PASSWORD')
        )
      ).toBe(`cache-${explicitValue}`)

      await pool.query('update plane_containers set cluster_id=$1 where container_id=$2', [
        cell,
        cacheService.container.containerId,
      ])
      await deleteAll(name)
    })

    it('rejects rotation when one entry embeds multiple shared values', async () => {
      const bundle = JSON.parse(await readFile(stackFixtureFile, 'utf8'))
      const template = bundle.templates[0]
      template.stack.tokens.push({
        token: '__OPENFLARE_GENERATED_4__',
        helper: 'password',
        length: 18,
        sensitive: true,
      })
      const web = template.stack.services.find((service: any) => service.key === 'web')
      web.recipe.secrets[0].value = `${web.recipe.secrets[0].value}:__OPENFLARE_GENERATED_4__`
      const dir = await mkdtemp(path.join(tmpdir(), 'ctr-stack-compound-'))
      tempDirs.push(dir)
      const compoundFile = path.join(dir, 'app-catalog-compound.v1.json')
      await writeFile(compoundFile, JSON.stringify(bundle))
      process.env.OPENFLARE_APP_CATALOG_FILE = compoundFile
      resetCatalogCacheForTests()

      const name = 'ct-stack-compound'
      const created = await call('POST', base, {
        name,
        template: { source: 'catalog', id: 'acme-demo-stack' },
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const webService = created.body.data.services.find((service: any) => service.key === 'web')
      const stackId = webService.container.stack.id as string
      const tokenOne = (
        await pool.query(
          `select value_id from plane_container_stack_values
            where stack_id=$1 and token='__OPENFLARE_GENERATED_1__'`,
          [stackId]
        )
      ).rows[0]
      expect(tokenOne).toBeTruthy()
      const rejected = await call(
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/container-stacks/${stackId}/shared-values/${tokenOne.value_id}/rotate`,
        { confirm: true }
      )
      expect(rejected.status, JSON.stringify(rejected.body)).toBe(409)
      expect(rejected.body.error?.code ?? rejected.body.code).toBe('OF_STACK_VALUE_NOT_ROTATABLE')
      expect(JSON.stringify(rejected.body)).not.toContain('__OPENFLARE_GENERATED_')

      const initial = created.body.data.generatedSecrets.find(
        (secret: any) => secret.service === 'web' && secret.name === 'DATABASE_URL'
      ).value as string
      const stored = await pool.query(
        `select value from plane_container_secrets
          where container_id=$1 and key='DATABASE_URL'`,
        [webService.container.containerId]
      )
      expect(
        cipher.decrypt(
          stored.rows[0].value,
          secretContexts.containerSecret(webService.container.containerId, 'DATABASE_URL')
        )
      ).toBe(initial)
      await deleteAll(name)
    })

    it('flags a stack service that has an http port but claims no hostname', async () => {
      const name = 'ct-stack-internal'
      const created = await call('POST', base, {
        name,
        template: { source: 'catalog', id: 'acme-demo-stack' },
        templateInput: { autoDomain: false },
      })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      const byKey = Object.fromEntries(
        created.body.data.services.map((service: any) => [service.key, service])
      )
      expect(byKey.web.container.hostnames).toEqual([])
      expect(byKey.web.warnings).toEqual([
        { code: 'container_no_hostname', message: expect.stringContaining('no hostname') },
      ])
      // db and cache are TCP-only, so only the web service is flagged.
      expect(byKey.db.warnings).toEqual([])
      expect(byKey.cache.warnings).toEqual([])
      // The top-level response is the primary (web) service.
      expect(created.body.data.warnings).toEqual(byKey.web.warnings)
      await deleteAll(name)
    })

    it('compensates earlier services when a later one fails', async () => {
      const name = 'ct-stack-comp'
      // web is created last; its image resolution fails inside create.
      failingImages.add('docker.io/acme/demo-web:1.0')
      const failed = await call('POST', base, {
        name,
        template: { source: 'catalog', id: 'acme-demo-stack' },
      })
      expect(failed.status, JSON.stringify(failed.body)).toBe(422)
      expect(await liveContainers(name)).toEqual([])
      // The earlier services really were created, then compensated: their
      // rows exist as deleted tombstones (not just never inserted).
      const tombstones = (
        await pool.query(
          `select name from plane_containers
            where team_id=$1 and cluster_id=$2 and deleted_at is not null
              and (name=$3 or name like $3 || '-%')
            order by name`,
          [team, cell, name]
        )
      ).rows.map((row: any) => row.name)
      expect(tombstones).toEqual([`${name}-db`, `${name}-cache`].sort())

      failingImages.clear()
      const retried = await call('POST', base, {
        name,
        template: { source: 'catalog', id: 'acme-demo-stack' },
      })
      expect(retried.status, JSON.stringify(retried.body)).toBe(201)
      expect(await liveContainers(name)).toHaveLength(3)
      await deleteAll(name)
    })

    it('names the failing service when a stack body is invalid', async () => {
      const bundle = JSON.parse(await readFile(stackCatalogFile, 'utf8'))
      bundle.templates[0].stack.services.find((s: any) => s.key === 'cache').recipe.ports = []
      const brokenFile = path.join(path.dirname(stackCatalogFile), 'app-catalog-broken.v1.json')
      await writeFile(brokenFile, JSON.stringify(bundle))
      process.env.OPENFLARE_APP_CATALOG_FILE = brokenFile
      resetCatalogCacheForTests()
      const res = await call('POST', base, {
        name: 'ct-stack-bad',
        template: { source: 'catalog', id: 'acme-demo-stack' },
      })
      expect(res.status, JSON.stringify(res.body)).toBe(400)
      expect(JSON.stringify(res.body)).toContain("service 'cache'")
      expect(await liveContainers('ct-stack-bad')).toEqual([])
    })

    it('lists a stack and returns its services in the detail', async () => {
      const catalogPath = `/api/v1/cells/${cell}/teams/${team}/app-catalog`
      const list = await call('GET', catalogPath)
      expect(list.status).toBe(200)
      expect(list.body.data.templates.find((t: any) => t.id === 'acme-demo-stack')).toMatchObject({
        multiService: true,
        available: true,
      })
      const detail = await call('GET', `${catalogPath}/acme-demo-stack`)
      expect(detail.status, JSON.stringify(detail.body)).toBe(200)
      const template = detail.body.data.template
      expect(template).not.toHaveProperty('recipe')
      expect(template.stack.services).toHaveLength(3)
      const web = template.stack.services.find((s: any) => s.key === 'web')
      expect(web.primary).toBe(true)
      expect(web.recipe.settings.find((s: any) => s.key === 'DATABASE_URL')).toMatchObject({
        editable: false,
        defaultValue: null,
      })
    })

    it('rejects a stack whose service name already exists', async () => {
      expect((await call('POST', base, createBody('myapp-db'))).status).toBe(201)
      const conflict = await call('POST', base, {
        name: 'myapp',
        template: { source: 'catalog', id: 'acme-demo-stack' },
      })
      expect(conflict.status, JSON.stringify(conflict.body)).toBe(409)
      expect(conflict.body.error?.code ?? conflict.body.code).toBe('OF_TEMPLATE_NAME_CONFLICT')
      expect((await liveContainers('myapp')).map((r: any) => r.name)).toEqual(['myapp-db'])
      await deleteAll('myapp')
    })
  })

  it('reveals a template password on demand with step-up, authorization and audit', async () => {
    await pool.query('delete from plane_step_up_policy where id = 1')
    expect(
      (await call('PATCH', `/api/v1/teams/${team}`, { allowMemberContainerDeploy: true })).status
    ).toBe(200)
    const created = await call('POST', base, {
      name: 'reveal-db',
      template: { id: 'postgres', major: '18' },
      templateInput: { database: 'shop' },
    })
    expect(created.status).toBe(201)
    const pw = created.body.data.generatedSecrets[0]
    const containerId = created.body.data.container.containerId as string
    expect(created.body.data.container.template.passwordEnv).toBe('POSTGRES_PASSWORD')
    const revealPath = `${base}/reveal-db/secrets/POSTGRES_PASSWORD/reveal`

    const tag = suffix.replace(/-/g, '').slice(-10)
    const login = `rv${tag}`
    const member = await call('POST', '/api/v1/members', { login, teamId: team, role: 'deployer' })
    expect(member.status).toBe(201)
    const credential = member.body.data.credential as string

    const raw = async (
      method: string,
      path: string,
      headers: Record<string, string>,
      body?: unknown
    ) => {
      const res = await app.request(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      return {
        status: res.status,
        body: text ? (JSON.parse(text) as any) : null,
        text,
        headers: res.headers,
      }
    }
    const sessionHeaders = (token: string) => ({
      authorization: `Session ${token}`,
      'content-type': 'application/json',
      'x-openflare-console-request': '1',
    })
    const signIn = await raw(
      'POST',
      '/api/v1/auth/sign-in',
      { 'content-type': 'application/json' },
      { login, password: credential }
    )
    expect(signIn.status).toBe(201)
    const enroll = await raw(
      'POST',
      '/api/v1/auth/mfa/totp',
      sessionHeaders(signIn.body.data.token),
      {
        password: credential,
      }
    )
    expect(enroll.status).toBe(201)
    const secret = enroll.body.data.secret as string
    const code = () => hotp(base32Decode(secret), totpStep(Date.now()))
    const confirmed = await raw(
      'POST',
      '/api/v1/auth/mfa/totp/confirm',
      sessionHeaders(signIn.body.data.token),
      { code: code() }
    )
    expect(confirmed.status).toBe(200)
    const token = confirmed.body.data.token as string

    const refused = await raw('POST', revealPath, sessionHeaders(token))
    expect(refused.status).toBe(403)
    expect(refused.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'containers.secret.reveal',
      mode: 'grace',
    })
    expect(refused.text).not.toContain(pw.value)

    expect(
      (
        await call('PUT', '/api/v1/auth/step-up/policy', {
          actions: { 'containers.secret.reveal': 'always' },
        })
      ).status
    ).toBe(200)
    await pool.query(
      'update plane_mfa_totp set last_step=null where principal_kind=$1 and login=$2',
      ['member', login]
    )
    const proven = await raw('POST', '/api/v1/auth/verify', sessionHeaders(token), {
      purpose: 'step_up',
      method: 'totp',
      code: code(),
      action: 'containers.secret.reveal',
      resource: revealPath,
    })
    expect(proven.status).toBe(200)
    const stillRefused = await raw('POST', revealPath, sessionHeaders(token))
    expect(stillRefused.status).toBe(403)
    expect(stillRefused.body.error).toMatchObject({
      code: 'OF_STEP_UP_REQUIRED',
      action: 'containers.secret.reveal',
      mode: 'always',
    })
    expect(stillRefused.text).not.toContain(pw.value)
    const revealed = await raw('POST', revealPath, {
      ...sessionHeaders(token),
      'x-openflare-step-up': proven.body.data.stepUpToken,
    })
    expect(revealed.status).toBe(200)
    expect(revealed.headers.get('cache-control')).toBe('no-store')
    expect(revealed.body.data).toMatchObject({ name: 'POSTGRES_PASSWORD', value: pw.value })
    expect(revealed.body.data.connection.internal).toBe(
      `postgres://app:${pw.value}@reveal-db.internal:5432/shop`
    )
    expect(revealed.body.data.connection.cli).toContain(pw.value)

    const viewerLogin = `rw${tag}`
    const viewer = await call('POST', '/api/v1/members', {
      login: viewerLogin,
      teamId: team,
      role: 'viewer',
    })
    expect(viewer.status).toBe(201)
    expect(
      (await call('POST', revealPath, undefined, `Bearer ${viewer.body.data.credential}`)).status
    ).toBe(403)
    const keyCreated = await call('POST', '/api/v1/api-keys', {
      label: `reveal-read-${tag}`,
      scopes: ['containers:read'],
    })
    expect(keyCreated.status).toBe(201)
    expect(
      (await call('POST', revealPath, undefined, `Bearer ${keyCreated.body.data.key.token}`)).status
    ).toBe(403)

    expect(
      (await call('PUT', `${base}/reveal-db/secrets/CUSTOM_SECRET`, { value: 'user-managed' }))
        .status
    ).toBe(200)
    expect((await call('POST', `${base}/reveal-db/secrets/CUSTOM_SECRET/reveal`)).status).toBe(404)
    expect((await call('POST', `${base}/reveal-db/secrets/NOT_THE_PASSWORD/reveal`)).status).toBe(
      404
    )
    expect((await call('POST', `${base}/shop/secrets/POSTGRES_PASSWORD/reveal`)).status).toBe(404)
    const crossTeam = `ctr-cross-${suffix}`
    expect(
      (await call('POST', '/api/v1/teams', { teamId: crossTeam, name: crossTeam })).status
    ).toBe(201)
    expect(
      (
        await call(
          'POST',
          `/api/v1/cells/${cell}/teams/${crossTeam}/containers/reveal-db/secrets/POSTGRES_PASSWORD/reveal`
        )
      ).status
    ).toBe(404)

    const events = (
      await pool.query(
        `select actor_kind, actor_id, team_id, resource_kind, resource_id, details
           from plane_audit_events
          where action='container.secret.reveal' and resource_id=$1 and outcome='success' order by id`,
        [containerId]
      )
    ).rows
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actor_kind: 'member',
      actor_id: login,
      team_id: team,
      resource_kind: 'container',
      resource_id: containerId,
    })
    expect(events[0].details).toMatchObject({
      containerName: 'reveal-db',
      secretName: 'POSTGRES_PASSWORD',
    })
    expect(JSON.stringify(events)).not.toContain(pw.value)
    expect(JSON.stringify((await call('GET', `${base}/reveal-db`)).body)).not.toContain(pw.value)

    expect((await call('DELETE', `${base}/reveal-db?purgeVolumes=1`)).status).toBe(200)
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

  it('keeps the not-empty guards while a container is live', async () => {
    const created = await call(
      'POST',
      base,
      createBody('busy-env', { project: 'busy-env-project' })
    )
    expect(created.status).toBe(201)

    const envDelete = await call(
      'DELETE',
      `/api/v1/teams/${team}/projects/busy-env-project/environments/production`
    )
    expect(envDelete.status).toBe(409)
    expect(envDelete.body.error.code).toBe('OF_ENVIRONMENT_NOT_EMPTY')
    const projectDelete = await call('DELETE', `/api/v1/teams/${team}/projects/busy-env-project`)
    expect(projectDelete.status).toBe(409)
    expect(projectDelete.body.error.code).toBe('OF_PROJECT_NOT_EMPTY')

    expect((await call('DELETE', `${base}/busy-env?purgeVolumes=1`)).status).toBe(200)
    expect(
      (
        await call(
          'DELETE',
          `/api/v1/teams/${team}/projects/busy-env-project/environments/production`
        )
      ).status
    ).toBe(200)
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/busy-env-project`)).status).toBe(
      200
    )
  })

  it('serializes container deletion with environment deletion', async () => {
    const created = await call(
      'POST',
      base,
      createBody('race-env', { project: 'race-env-project' })
    )
    expect(created.status).toBe(201)

    const envPath = `/api/v1/teams/${team}/projects/race-env-project/environments/production`
    const [containerDelete, envDelete] = await Promise.all([
      call('DELETE', `${base}/race-env?purgeVolumes=1`),
      call('DELETE', envPath),
    ])
    expect(containerDelete.status).toBe(200)
    if (envDelete.status === 409) {
      expect(envDelete.body.error.code).toBe('OF_ENVIRONMENT_NOT_EMPTY')
      expect((await call('DELETE', envPath)).status).toBe(200)
    } else {
      expect(envDelete.status).toBe(200)
    }
    expect((await call('DELETE', `/api/v1/teams/${team}/projects/race-env-project`)).status).toBe(
      200
    )
  })

  it('deletes empty projects and environments after their containers are soft-deleted', async () => {
    for (const [name, project] of [
      ['gone-env', 'gone-env-project'],
      ['gone-project', 'gone-project'],
    ] as const) {
      const created = await call(
        'POST',
        base,
        createBody(name, {
          project,
          volumes: [{ name: 'data', mountPath: '/data', sizeGb: 1 }],
        })
      )
      expect(created.status).toBe(201)
      const purge = project === 'gone-project' ? '?purgeVolumes=1' : ''
      expect((await call('DELETE', `${base}/${name}${purge}`)).status).toBe(200)
    }

    // Soft-deleted rows are retention/backup state, not live environment
    // resources. Detaching them must not resurrect the container or erase the
    // volume/deployment history keyed by container_id.
    const envDelete = await call(
      'DELETE',
      `/api/v1/teams/${team}/projects/gone-env-project/environments/production`
    )
    expect(envDelete.status).toBe(200)
    const detached = await pool.query(
      `select c.environment_id, count(distinct d.deployment_id)::int as deployments,
              count(distinct v.volume_id)::int as volumes,
              bool_and(v.retain_until is not null and v.purged_at is null) as retained
         from plane_containers c
         left join plane_container_deployments d on d.container_id=c.container_id
         left join plane_container_volumes v on v.container_id=c.container_id
        where c.team_id=$1 and c.name='gone-env'
        group by c.environment_id`,
      [team]
    )
    expect(detached.rows).toEqual([
      { environment_id: null, deployments: 1, volumes: 1, retained: true },
    ])

    const projectDelete = await call('DELETE', `/api/v1/teams/${team}/projects/gone-project`)
    expect(projectDelete.status).toBe(200)
    const projectEnvLeft = await pool.query(
      `select 1 from plane_project_environments e
         join plane_projects p using (project_id)
        where p.team_id=$1 and p.name='gone-project'`,
      [team]
    )
    expect(projectEnvLeft.rowCount).toBe(0)
  })

  it('batches container deletions at the runtime bound and carries the remainder after the ACK', async () => {
    await pool.query('delete from plane_container_deletions where cluster_id=$1', [cell])
    const total = OF_MAX_CONTAINER_DELETIONS + 3
    try {
      await pool.query(
        `insert into plane_container_deletions (team_id, cluster_id, container_id, revision)
         select $1,$2,'batch_'||g,g from generate_series(1,$3) g`,
        [team, cell, total]
      )
      const publish = async () => {
        await store.runCellTransaction(cell, async (tx) => {
          await tx.lockCell()
          const revision = await tx.allocateRevision()
          await signAndRecordCellPublication(tx, {
            revision,
            cause: 'TEST_CONTAINER_DELETION_BATCH',
            publishedById: null,
            publishedBySource: 'SYSTEM_RENEWAL',
            now: new Date(),
            signing,
          })
        })
        const publication = await store.latestPublication(cell)
        if (!publication) throw new Error('no publication')
        return publication
      }
      const first = await publish()
      const firstDeletions = (first.envelope as any).payload.containerDeletions as {
        containerId: string
      }[]
      expect(firstDeletions).toHaveLength(OF_MAX_CONTAINER_DELETIONS)

      // A complete snapshot replaces the previous one, so a publication made
      // before the ACK must re-carry the SAME batch instead of starting the
      // next slice (the cell may apply only the newest revision).
      const retry = await publish()
      expect((retry.envelope as any).payload.containerDeletions).toEqual(firstDeletions)
      await store.recordPublicationAck(cell, retry.revision, {
        status: 'APPLIED',
        ackedAt: new Date(),
        envelopeDigest: retry.envelopeDigest,
      })

      const second = await publish()
      const secondDeletions = (second.envelope as any).payload.containerDeletions as {
        containerId: string
      }[]
      expect(secondDeletions).toHaveLength(3)
      expect(secondDeletions.map((d) => d.containerId)).not.toContain(
        firstDeletions[0]!.containerId
      )
    } finally {
      await pool.query('delete from plane_container_deletions where cluster_id=$1', [cell])
    }
  })
})
