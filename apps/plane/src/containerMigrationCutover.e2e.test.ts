/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Cutover and rollback executors for cross-cell container migration. The
 * tests drive the real executors against PostgreSQL but simulate only the
 * cell-side evidence: publication acknowledgements and runner status
 * pushes. Tests move rows along the guarded state chain directly when the
 * forward quiesce/data-move side effects are not the behavior under test.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  canonicalControlPlaneSnapshotV2,
  type BundleStore,
  type SnapshotSigningContext,
} from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'
import {
  driveContainerMigrationOnce,
  type ContainerMigrationDriveOutcome,
} from './containerMigrationDriver.js'
import { createPostgresContainerMigrationStore } from './containerMigrationStore.js'
import { seedExistingContainerMigrationForTest } from './containerMigrationTestUtils.js'
import { createContainerMigrationTargetExecutors } from './containerMigrationTarget.js'
import { createContainerMigrationCutoverExecutors } from './containerMigrationCutover.js'
import { reconcileContainerMigrationsOnce } from './containerMigrationReconciler.js'
import { publishCell } from './publish.js'
import { scopeCellReport } from './cellReportScope.js'
import { pruneDeploymentHistory } from './containerDeploymentHistory.js'
import {
  createRouteIndexCache,
  loadRouteIndexSnapshot,
  readRouteIndexVersion,
} from './edgeRouteIndex.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-migration-cutover-e2e-token'
const DIGEST_HEX = 'b'.repeat(64)
const DIGEST = `sha256:${DIGEST_HEX}`
const PUBLIC_TCP_ADDRESS = '192.0.2.10'
const TARGET_PUBLIC_TCP_ADDRESS = '192.0.2.30'
const PUBLIC_TCP_POOL: [number, number] = [40000, 40010]
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('container migration cutover/rollback e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let store: ReturnType<typeof createPlaneStore>
  let signing: SnapshotSigningContext
  let migrationStore: ReturnType<typeof createPostgresContainerMigrationStore>
  let executors: ReturnType<typeof createContainerMigrationTargetExecutors> &
    ReturnType<typeof createContainerMigrationCutoverExecutors>
  const cipher = createSecretsCipher('migration-cutover-secrets-key-00001')
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const team = `migcut-team-${suffix}`
  const source = `migcut-src-${suffix}`
  const target = `migcut-tgt-${suffix}`
  const sameAddressTarget = `migcut-same-${suffix}`

  async function call(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  async function drive(migrationId: string): Promise<ContainerMigrationDriveOutcome> {
    return driveContainerMigrationOnce(migrationStore, migrationId, executors, {
      retryBackoffMs: 0,
    })
  }

  async function advanceTo(migrationId: string, state: string) {
    const order = [
      'planned',
      'quiescing',
      'moving-data',
      'deploying',
      'verifying',
      'awaiting-cutover',
    ]
    const targetIndex = order.indexOf(state)
    for (let index = 1; index <= targetIndex; index += 1) {
      await pool.query('update plane_container_migrations set state=$2 where migration_id=$1', [
        migrationId,
        order[index],
      ])
    }
  }

  async function latestPublication(cellId: string) {
    const { rows } = await pool.query(
      `select revision, payload_digest, ack_status, cause, envelope
         from plane_publications where cell_id=$1 order by revision desc limit 1`,
      [cellId]
    )
    expect(rows).toHaveLength(1)
    return rows[0] as any
  }

  async function publicationsByCausePrefix(cellId: string, prefix: string) {
    const { rows } = await pool.query(
      `select revision, payload_digest, ack_status, cause, envelope
         from plane_publications where cell_id=$1 and cause like $2 order by revision desc`,
      [cellId, `${prefix}%`]
    )
    return rows as any[]
  }

  async function ackPublication(cellId: string, publication: any) {
    const envelopeDigest = sha256(canonicalControlPlaneSnapshotV2(publication.envelope))
    const ack = await call('POST', `/api/internal/clusters/${cellId}/of/desired/ack`, {
      revision: Number(publication.revision),
      payloadDigest: publication.payload_digest,
      envelopeDigest,
      fenceRevision: Number(publication.revision),
      status: 'APPLIED',
    })
    expect(ack.status, JSON.stringify(ack.body)).toBe(200)
  }

  async function pushStatus(cellId: string, containers: unknown[], revision?: number) {
    const pushed = await call('POST', `/api/internal/clusters/${cellId}/of/containers/status`, {
      observedAtMs: Date.now(),
      revision: revision ?? Number((await latestPublication(cellId)).revision),
      containers,
    })
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200)
    return pushed.body
  }

  async function pushRuntime(cellId: string, containerId: string, deploymentId: string) {
    const pushed = await pushStatus(cellId, [
      {
        tenantId: team,
        containerId,
        deploymentId,
        desiredReplicas: 1,
        readyReplicas: 1,
        instances: [{ id: `${containerId}-0`, deploymentId, state: 'ready', restarts: 0 }],
      },
    ])
    expect(pushed.data.accepted).toBe(1)
  }

  async function createFixture(
    name: string,
    opts: {
      hostPort?: number
      sourceRetentionHours?: number
      cutoverMode?: 'manual' | 'automatic'
      targetCellId?: string
    } = {}
  ) {
    const ports: unknown[] = [{ name: 'http', containerPort: 8080 }]
    if (opts.hostPort !== undefined) {
      ports.push({ name: 'raw', containerPort: 9000, protocol: 'tcp' })
    }
    const created = await call('POST', `/api/v1/cells/${source}/teams/${team}/containers`, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports,
      instance: 'basic',
      env: [{ name: 'MODE', value: 'prod' }],
      secrets: [{ name: 'DB_PASSWORD', value: 'cutover-secret-value-0001', asFile: true }],
      volumes: [{ name: 'data', mountPath: '/data', sizeGb: 1 }],
      healthCheck: { kind: 'http', portName: 'http', path: '/healthz' },
      autoDomain: true,
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const container = created.body.data.container
    if (opts.hostPort !== undefined) {
      await pool.query(
        `insert into plane_container_public_ports
           (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs, show_unverified_connection)
         values ($1,$2,$3,'raw',$4,$5::jsonb,true)`,
        [source, team, container.containerId, opts.hostPort, JSON.stringify(['127.0.0.1/32'])]
      )
    }
    // The migration preflight requires the source to be running in place.
    await pushRuntime(
      source,
      container.containerId as string,
      container.activeDeploymentId as string
    )
    const migration = await seedExistingContainerMigrationForTest(pool, cipher, {
      containerId: container.containerId as string,
      deploymentId: container.activeDeploymentId as string,
      sourceCellId: source,
      targetCellId: opts.targetCellId ?? target,
      callerKey: `${name}-migration`,
      ...(opts.sourceRetentionHours === undefined
        ? {}
        : { sourceRetentionHours: opts.sourceRetentionHours }),
      ...(opts.cutoverMode === undefined ? {} : { cutoverMode: opts.cutoverMode }),
    })
    return {
      name,
      containerId: container.containerId as string,
      deploymentId: container.activeDeploymentId as string,
      migrationId: migration.migrationId,
    }
  }

  async function containerCell(containerId: string) {
    const { rows } = await pool.query(
      'select cluster_id from plane_containers where container_id=$1',
      [containerId]
    )
    return rows[0].cluster_id as string
  }

  async function latestStep(migrationId: string, stepKey: string) {
    const { rows } = await pool.query(
      `select output, error, status from plane_container_migration_steps
        where migration_id=$1 and step_key=$2 order by attempt desc limit 1`,
      [migrationId, stepKey]
    )
    return rows[0] as any
  }

  async function publicationByRevision(cellId: string, revision: number) {
    const { rows } = await pool.query(
      `select revision, payload_digest, ack_status, cause, envelope
         from plane_publications where cell_id=$1 and revision=$2`,
      [cellId, revision]
    )
    expect(rows).toHaveLength(1)
    return rows[0] as any
  }

  async function scopedSourceContainer(containerId: string) {
    return scopeCellReport(pool, source, {
      schemaVersion: 1,
      cellId: source,
      sampledAtMs: Date.now(),
      windowMs: 30_000,
      pods: [],
      containers: [
        {
          containerId,
          teamId: team,
          instance: `${containerId}-0`,
          sampledAtMs: Date.now(),
        },
      ],
    })
  }

  function containerEntry(publication: any, containerId: string) {
    const tenant = publication.envelope.payload.tenants.find((row: any) => row.tenantId === team)
    return tenant?.standaloneContainers?.find((row: any) => row.containerId === containerId)
  }

  function cellPayloadDigestIgnoringRevision(publication: any) {
    const { revision: _revision, ...payload } = publication.envelope.payload
    return sha256(canonicalControlPlaneSnapshotV2(payload))
  }

  async function publishStoppedSource(fixture: { containerId: string }) {
    await pool.query("update plane_containers set status='STOPPED' where container_id=$1", [
      fixture.containerId,
    ])
    const revision = await publishCell(store, {
      cellId: source,
      signing,
      cause: 'TEST_PRE_CUTOVER_STOPPED_SOURCE',
      requestTeamId: team,
      publishedById: 'migration-cutover-test',
    })
    const publication = await publicationByRevision(source, revision)
    const entry = containerEntry(publication, fixture.containerId)
    expect(entry).toMatchObject({ stopped: true })
    return { publication, entry }
  }

  async function confirmCutover(fixture: { name: string; migrationId: string }) {
    await advanceTo(fixture.migrationId, 'awaiting-cutover')
    const read = await call(
      'GET',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}`
    )
    expect(read.status, JSON.stringify(read.body)).toBe(200)
    const confirmed = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/confirm-cutover`,
      {
        endpointDiffDigest: read.body.data.migration.endpointDiffDigest,
        acknowledgeEndpointChange: true,
      }
    )
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
    expect(confirmed.body.data.migration.state).toBe('cutover')
    return confirmed.body.data.migration
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey('migration-cutover-signing-secret-00001')
    app = createApp({
      store,
      pool,
      adminToken: TOKEN,
      signing,
      secrets: cipher,
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      containerUploadStore: new MemoryContainerUploadStore(),
      defaultWorkerDomain: 'apps.example.test',
      resolveImageDigest: async (image) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${DIGEST}`,
    })
    const capabilities = {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
      containerExec: true,
      containerStoppedState: true,
      containerVolumeBackup: true,
      containerStoppedVolumeArchive: true,
      standaloneContainersPublicTcp: { address: PUBLIC_TCP_ADDRESS, portRange: PUBLIC_TCP_POOL },
    }
    for (const cellId of [source, target, sameAddressTarget]) {
      await pool.query(
        `insert into plane_cells (cell_id, cluster_id, capabilities)
         values ($1,$1,$2::jsonb) on conflict (cell_id) do nothing`,
        [
          cellId,
          JSON.stringify(
            cellId === target
              ? {
                  ...capabilities,
                  standaloneContainersPublicTcp: {
                    address: TARGET_PUBLIC_TCP_ADDRESS,
                    portRange: PUBLIC_TCP_POOL,
                  },
                }
              : capabilities
          ),
        ]
      )
      await pool.query(
        `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
           on conflict (cell_id) do update set token_hash=excluded.token_hash`,
        [cellId, sha256(TOKEN)]
      )
    }
    for (const cellId of [target, sameAddressTarget]) {
      await pool.query(
        'insert into plane_cell_endpoints (cell_id, endpoints) values ($1,$2::jsonb) on conflict do nothing',
        [cellId, JSON.stringify(['192.0.2.20:443'])]
      )
    }
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    migrationStore = createPostgresContainerMigrationStore(pool)
    const deps = { pool, store, secrets: cipher, signing }
    executors = {
      ...createContainerMigrationTargetExecutors(deps),
      ...createContainerMigrationCutoverExecutors(deps),
    }
  }, 60_000)

  afterAll(async () => {
    await pool.end()
  })

  it('cuts over placement, routes, volumes and public TCP idempotently while retaining the stopped source', async () => {
    const fixture = await createFixture(`cut${suffix}`, {
      hostPort: 40003,
      sourceRetentionHours: 1,
    })
    await pool.query(
      `update plane_cells set capabilities=capabilities||'{"edgeSecurity":true}'::jsonb where cell_id=any($1::text[])`,
      [[source, target]]
    )
    const security = '/api/v1/teams/' + team + '/edge-security'
    const rule = {
      id: 'port',
      name: 'Protect app',
      resource: fixture.containerId,
      host: '',
      port: 'http',
      action: 'block',
      enabled: true,
      simulate: true,
      rate: 1,
      burst: 1,
      period: 60,
      groups: [],
    }
    expect((await call('PUT', security, { revision: 0, rules: [rule], lists: [] })).status).toBe(
      200
    )
    const preCutoverSource = await publishStoppedSource(fixture)
    await confirmCutover(fixture)

    const cutoverStartedMs = Date.now()
    const first = await drive(fixture.migrationId)
    expect(first).toMatchObject({ kind: 'pending', stepKey: 'cutover' })
    // The placement transaction committed before any cell evidence arrived.
    expect(await containerCell(fixture.containerId)).toBe(target)
    const volumes = await pool.query(
      'select cluster_id from plane_container_volumes where container_id=$1 and deleted_at is null',
      [fixture.containerId]
    )
    expect(volumes.rows.map((row) => row.cluster_id)).toEqual([target])
    const ports = await pool.query(
      `select cluster_id, host_port, released_at, reusable_after, show_unverified_connection
         from plane_container_public_ports where container_id=$1 order by id`,
      [fixture.containerId]
    )
    expect(ports.rows).toHaveLength(2)
    expect(ports.rows[0]).toMatchObject({ cluster_id: source, host_port: 40003 })
    expect(ports.rows[0].released_at).not.toBeNull()
    expect(new Date(ports.rows[0].reusable_after).getTime()).toBeGreaterThan(Date.now())
    expect(ports.rows[1]).toMatchObject({
      cluster_id: target,
      host_port: 40003,
      show_unverified_connection: true,
      released_at: null,
    })

    // Crash/resume: re-driving the same attempt reuses the minted revision.
    expect(await drive(fixture.migrationId)).toMatchObject({ kind: 'pending', stepKey: 'cutover' })
    const cutoverPublications = await publicationsByCausePrefix(
      target,
      `CONTAINER_MIGRATION_CUTOVER:${fixture.migrationId}:`
    )
    expect(cutoverPublications).toHaveLength(1)

    await ackPublication(target, cutoverPublications[0])
    const done = await drive(fixture.migrationId)
    expect(done).toMatchObject({ kind: 'advanced', from: 'cutover', to: 'done' })

    const migration = await pool.query(
      `select state, source_cleanup_state, source_retain_until
         from plane_container_migrations where migration_id=$1`,
      [fixture.migrationId]
    )
    expect(migration.rows[0].state).toBe('done')
    expect(migration.rows[0].source_cleanup_state).toBe('retained')
    const retainUntilMs = new Date(String(migration.rows[0].source_retain_until)).getTime()
    expect(retainUntilMs).toBeGreaterThanOrEqual(cutoverStartedMs + 60 * 60 * 1000 - 1000)
    expect(retainUntilMs).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000 + 1000)

    const step = await latestStep(fixture.migrationId, 'cutover')
    expect(step.status).toBe('DONE')
    expect(step.output.endpointChanges).toEqual([
      {
        portName: 'raw',
        sourceHostPort: 40003,
        targetHostPort: 40003,
        sourceAddress: PUBLIC_TCP_ADDRESS,
        targetAddress: TARGET_PUBLIC_TCP_ADDRESS,
      },
    ])
    expect(step.output.publicPorts).toEqual([
      { portName: 'raw', sourceHostPort: 40003, hostPort: 40003, endpointChanged: true },
    ])
    expect(step.output.sourcePublication).toBe('minted')

    // The applied cutover publication carries the container live on target:
    // routes and public TCP render from the new placement.
    const applied = cutoverPublications[0]
    const tenant = applied.envelope.payload.tenants.find((row: any) => row.tenantId === team)
    const entry = tenant.standaloneContainers.find(
      (row: any) => row.containerId === fixture.containerId
    )
    expect(entry.publicTcp).toEqual([
      { portName: 'raw', hostPort: 40003, allowCidrs: ['127.0.0.1/32'] },
    ])
    expect(entry.stopped).toBeUndefined()
    const hostnameRows = await pool.query(
      `select hostname, container_port from plane_hostnames
        where container_id=$1 and status='VERIFIED' and route_enabled order by hostname`,
      [fixture.containerId]
    )
    expect(hostnameRows.rows.length).toBeGreaterThan(0)
    expect(entry.routes).toEqual(
      hostnameRows.rows.map((row) => ({ hostname: row.hostname, portName: row.container_port }))
    )

    const routeIndex = JSON.parse(
      (
        await loadRouteIndexSnapshot(
          pool,
          createRouteIndexCache(),
          await readRouteIndexVersion(pool)
        )
      ).body
    )
    const indexed = routeIndex.data.routes.filter(
      (row: any) => row.containerId === fixture.containerId
    )
    expect(indexed).toHaveLength(hostnameRows.rows.length)
    expect(indexed.every((row: any) => row.cellId === target)).toBe(true)

    // The source projection remains the byte-for-byte stopped workload it
    // had before cutover: same frozen deployment/spec/env references, routes
    // and volume identities, with no active public TCP listener. The signed
    // payload digest embeds the increasing publication revision, so compare
    // the desired content after removing that revision rather than expecting
    // two different publications to share a digest.
    const sourcePublications = await publicationsByCausePrefix(
      source,
      `CONTAINER_MIGRATION_CUTOVER_SOURCE:${fixture.migrationId}:`
    )
    expect(sourcePublications).toHaveLength(1)
    const retainedSource = containerEntry(sourcePublications[0], fixture.containerId)
    expect(retainedSource).toEqual(preCutoverSource.entry)
    expect(cellPayloadDigestIgnoringRevision(sourcePublications[0])).toBe(
      cellPayloadDigestIgnoringRevision(preCutoverSource.publication)
    )
    expect(retainedSource.stopped).toBe(true)
    expect(retainedSource.publicTcp).toBeUndefined()
    for (const publication of [sourcePublications[0], applied]) {
      expect(
        publication.envelope.payload.tenants.find((t: any) => t.tenantId === team).edgeSecurity
          .rules[0]
      ).toMatchObject({ id: 'port', resource: fixture.containerId })
    }
    expect((await call('PUT', security, { revision: 1, rules: [], lists: [] })).status).toBe(200)
    for (const cellId of [source, target]) {
      expect(
        (await latestPublication(cellId)).envelope.payload.tenants.find(
          (t: any) => t.tenantId === team
        ).edgeSecurity
      ).toBeUndefined()
    }

    // The source runner remains in reporting scope while the stopped shadow
    // is retained, so control-plane evidence can distinguish a retained
    // stopped instance from an orphaned report.
    const retainedReport = await pushStatus(source, [
      {
        tenantId: team,
        containerId: fixture.containerId,
        deploymentId: fixture.deploymentId,
        desiredReplicas: 0,
        readyReplicas: 0,
        stopped: true,
        instances: [],
      },
    ])
    expect(retainedReport.data).toMatchObject({ accepted: 1, ignored: 0 })
    const retainedScope = await scopedSourceContainer(fixture.containerId)
    expect(retainedScope.report.containers).toHaveLength(1)
    expect(retainedScope.dropped.containers).toBe(0)

    // Render inputs for the retained source shadow come from the sealed
    // frozen snapshot, not mutable post-migration secret rows.
    await pool.query(
      'update plane_container_secrets set value=$2 where container_id=$1 and key=$3',
      [
        fixture.containerId,
        cipher.encrypt(
          'post-cutover-mutated-secret',
          secretContexts.containerSecret(fixture.containerId, 'DB_PASSWORD')
        ),
        'DB_PASSWORD',
      ]
    )
    const sourceInputs = await call('GET', `/api/internal/clusters/${source}/of/render-inputs`)
    expect(sourceInputs.status).toBe(200)
    expect(
      sourceInputs.body.tenants[team].secrets[`ctrsec:${fixture.containerId}:DB_PASSWORD`]
    ).toBe('cutover-secret-value-0001')

    // The frozen deployment is retention-pinned while the source shadow is
    // retained, even after a newer deployment would otherwise push it outside
    // the rollback window. Without that pin the next source projection would
    // fail closed instead of preserving the byte-for-byte shadow.
    await pool.query('update plane_containers set rollback_retention=1 where container_id=$1', [
      fixture.containerId,
    ])
    await pool.query(
      `update plane_container_deployments set status='SUPERSEDED'
        where container_id=$1 and deployment_id=$2`,
      [fixture.containerId, fixture.deploymentId]
    )
    for (const [deploymentId, status, seconds] of [
      [`${fixture.deploymentId}-active`, 'ACTIVE', 1],
      [`${fixture.deploymentId}-extra`, 'SUPERSEDED', 2],
    ] as const) {
      await pool.query(
        `insert into plane_container_deployments
           (deployment_id, container_id, spec, cause, created_by, image_digest, freeze_state,
            env_snapshot_id, env_keys, source_commit, created_at, status)
         select $2, container_id, spec, 'REDEPLOY', created_by, image_digest, freeze_state,
                env_snapshot_id, env_keys, source_commit, now() + ($3::integer * interval '1 second'), $4
           from plane_container_deployments
          where container_id=$1 and deployment_id=$5`,
        [fixture.containerId, deploymentId, seconds, status, fixture.deploymentId]
      )
    }
    await pool.query('update plane_containers set active_deployment_id=$2 where container_id=$1', [
      fixture.containerId,
      `${fixture.deploymentId}-active`,
    ])
    const pruneClient = await pool.connect()
    try {
      await pruneDeploymentHistory(pruneClient, fixture.containerId)
      const pinned = await pruneClient.query(
        'select 1 from plane_container_deployments where deployment_id=$1',
        [fixture.deploymentId]
      )
      expect(pinned.rows).toHaveLength(1)
    } finally {
      pruneClient.release()
    }

    // Once the operator-configured grace window expires, the next complete
    // source projection omits the shadow and records desired-state cleanup.
    await pool.query(
      `update plane_container_migrations
          set source_retain_until=now() - interval '1 second'
        where migration_id=$1`,
      [fixture.migrationId]
    )
    const preCleanupInputs = await call('GET', `/api/internal/clusters/${source}/of/render-inputs`)
    expect(preCleanupInputs.status).toBe(200)
    expect(
      preCleanupInputs.body.tenants[team].secrets[`ctrsec:${fixture.containerId}:DB_PASSWORD`]
    ).toBe('cutover-secret-value-0001')
    const preCleanupReport = await pushStatus(source, [
      {
        tenantId: team,
        containerId: fixture.containerId,
        deploymentId: fixture.deploymentId,
        desiredReplicas: 0,
        readyReplicas: 0,
        stopped: true,
        instances: [],
      },
    ])
    expect(preCleanupReport.data).toMatchObject({ accepted: 1, ignored: 0 })
    const preCleanupScope = await scopedSourceContainer(fixture.containerId)
    expect(preCleanupScope.report.containers).toHaveLength(1)
    expect(preCleanupScope.dropped.containers).toBe(0)
    const cleanupRevision = await publishCell(store, {
      cellId: source,
      signing,
      cause: 'TEST_SOURCE_RETENTION_EXPIRED',
      requestTeamId: team,
      publishedById: 'migration-cutover-test',
    })
    const cleanupPublication = await publicationByRevision(source, cleanupRevision)
    expect(containerEntry(cleanupPublication, fixture.containerId)).toBeUndefined()
    const cleanupInputs = await call('GET', `/api/internal/clusters/${source}/of/render-inputs`)
    expect(cleanupInputs.status).toBe(200)
    expect(
      cleanupInputs.body.tenants[team]?.secrets?.[`ctrsec:${fixture.containerId}:DB_PASSWORD`]
    ).toBeUndefined()
    const expiredReport = await pushStatus(source, [
      {
        tenantId: team,
        containerId: fixture.containerId,
        deploymentId: fixture.deploymentId,
        desiredReplicas: 0,
        readyReplicas: 0,
        stopped: true,
        instances: [],
      },
    ])
    expect(expiredReport.data).toMatchObject({ accepted: 0, ignored: 1 })
    const expiredScope = await scopedSourceContainer(fixture.containerId)
    expect(expiredScope.report.containers).toHaveLength(0)
    expect(expiredScope.dropped.containers).toBe(1)
    const cleanup = await pool.query(
      'select source_cleanup_state from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(cleanup.rows[0].source_cleanup_state).toBe('cleaned')
    const postCleanupPruneClient = await pool.connect()
    try {
      await pruneDeploymentHistory(postCleanupPruneClient, fixture.containerId)
      const unpinned = await postCleanupPruneClient.query(
        'select 1 from plane_container_deployments where deployment_id=$1',
        [fixture.deploymentId]
      )
      expect(unpinned.rows).toHaveLength(0)
    } finally {
      postCleanupPruneClient.release()
    }

    // Terminal drives are no-ops and never duplicate the target exposure.
    expect(await drive(fixture.migrationId)).toMatchObject({ kind: 'terminal', state: 'done' })
    const active = await pool.query(
      `select count(*)::int as n from plane_container_public_ports
        where container_id=$1 and cluster_id=$2 and released_at is null`,
      [fixture.containerId, target]
    )
    expect(active.rows[0].n).toBe(1)
  })

  it('advances a configured automatic migration out of awaiting-cutover without another operator confirmation', async () => {
    const fixture = await createFixture(`auto${suffix}`, { cutoverMode: 'automatic' })
    const manual = await createFixture(`manualscan${suffix}`)
    await advanceTo(fixture.migrationId, 'awaiting-cutover')
    await advanceTo(manual.migrationId, 'awaiting-cutover')

    const unreached = async () => {
      throw new Error('reconciler scanned a state outside awaiting-cutover')
    }
    const scannedIds: string[] = []
    const recordingDrive: typeof driveContainerMigrationOnce = async (
      storeArg,
      migrationId,
      executorsArg,
      options
    ) => {
      scannedIds.push(migrationId)
      return driveContainerMigrationOnce(storeArg, migrationId, executorsArg, options)
    }
    const report = await reconcileContainerMigrationsOnce({
      pool,
      migrationStore,
      executors: { quiescing: unreached, 'moving-data': unreached, ...executors },
      states: ['awaiting-cutover'],
      batchSize: 100,
      drive: recordingDrive,
    })
    expect(report.errors).toEqual([])
    expect(scannedIds).toContain(fixture.migrationId)
    expect(scannedIds).not.toContain(manual.migrationId)
    const manualState = await pool.query(
      'select state from plane_container_migrations where migration_id=$1',
      [manual.migrationId]
    )
    expect(manualState.rows[0].state).toBe('awaiting-cutover')

    const migration = await pool.query(
      'select state, cutover_mode, confirmation_digest from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(migration.rows[0].state).toBe('cutover')
    expect(migration.rows[0].cutover_mode).toBe('automatic')
    expect(migration.rows[0].confirmation_digest).toMatch(/^[0-9a-f]{64}$/)
    const step = await latestStep(fixture.migrationId, 'awaiting-cutover')
    expect(step).toMatchObject({
      status: 'DONE',
      output: {
        confirmation: 'automatic',
        confirmationDigest: migration.rows[0].confirmation_digest,
      },
    })

    // The next drive is the real cutover executor, not a duplicate
    // confirmation step.
    expect(await drive(fixture.migrationId)).toMatchObject({ kind: 'pending', stepKey: 'cutover' })
  })

  it('fails closed when an automatic migration has no creation-time confirmation digest', async () => {
    const fixture = await createFixture(`autodigest${suffix}`, { cutoverMode: 'automatic' })
    await pool.query(
      'update plane_container_migrations set confirmation_digest=null where migration_id=$1',
      [fixture.migrationId]
    )
    await advanceTo(fixture.migrationId, 'awaiting-cutover')

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'conflict',
      stepKey: 'awaiting-cutover',
      code: 'MIGRATION_CUTOVER_UNCONFIRMED',
    })
    const migration = await pool.query(
      'select state from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(migration.rows[0].state).toBe('awaiting-cutover')
  })

  it('waits for operator reconfirmation when an automatic migration endpoint plan is invalidated', async () => {
    const fixture = await createFixture(`autorace${suffix}`, {
      hostPort: 40008,
      cutoverMode: 'automatic',
    })
    await advanceTo(fixture.migrationId, 'awaiting-cutover')
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'awaiting-cutover',
      to: 'cutover',
    })

    const before = await call(
      'GET',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}`
    )
    const confirmedTargetPort = before.body.data.migration.publicTcpPlan.ports[0]
      .targetHostPort as number
    const blockerContainer = `ctr_autorace_${suffix}`
    const containerRow = await pool.query(
      'select environment_id from plane_containers where container_id=$1',
      [fixture.containerId]
    )
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [blockerContainer, team, target, containerRow.rows[0].environment_id, blockerContainer]
    )
    await pool.query(
      `insert into plane_container_public_ports
         (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs)
       values ($1,$2,$3,'race-blocker',$4,$5::jsonb)`,
      [target, team, blockerContainer, confirmedTargetPort, JSON.stringify(['127.0.0.1/32'])]
    )

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      state: 'awaiting-cutover',
      stepKey: 'cutover',
    })
    expect(await containerCell(fixture.containerId)).toBe(source)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      state: 'awaiting-cutover',
      stepKey: 'awaiting-cutover',
    })
    const awaitingStep = await latestStep(fixture.migrationId, 'awaiting-cutover')
    expect(awaitingStep.output).toMatchObject({ waiting: 'operator-cutover-reconfirmation' })
    const migration = await pool.query(
      'select state, error_code, confirmation_digest from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(migration.rows[0]).toMatchObject({
      state: 'awaiting-cutover',
      error_code: 'MIGRATION_ENDPOINT_PLAN_CHANGED',
      confirmation_digest: null,
    })
  })

  it('refuses cutover placement while the target public TCP pool is exhausted', async () => {
    const fixture = await createFixture(`full${suffix}`, { hostPort: 40004 })
    for (let hostPort = PUBLIC_TCP_POOL[0]; hostPort <= PUBLIC_TCP_POOL[1]; hostPort += 1) {
      // on conflict: an earlier test may already hold this pool port active.
      await pool.query(
        `insert into plane_container_public_ports
           (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs)
         values ($1,$2,$3,$4,$5,$6::jsonb) on conflict do nothing`,
        [
          target,
          team,
          fixture.containerId,
          `blk${hostPort}`,
          hostPort,
          JSON.stringify(['127.0.0.1/32']),
        ]
      )
    }
    await confirmCutover(fixture)

    const failed = await drive(fixture.migrationId)
    expect(failed).toMatchObject({ kind: 'failed', stepKey: 'cutover', retryable: true })
    // Nothing moved: placement and the source exposure are untouched.
    expect(await containerCell(fixture.containerId)).toBe(source)
    const sourcePort = await pool.query(
      `select released_at from plane_container_public_ports
        where container_id=$1 and cluster_id=$2 and port_name='raw'`,
      [fixture.containerId, source]
    )
    expect(sourcePort.rows[0].released_at).toBeNull()
    const migration = await pool.query(
      'select state from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(migration.rows[0].state).toBe('cutover')

    await pool.query(
      "delete from plane_container_public_ports where container_id=$1 and port_name like 'blk%'",
      [fixture.containerId]
    )
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'cutover',
    })
    const publications = await publicationsByCausePrefix(
      target,
      `CONTAINER_MIGRATION_CUTOVER:${fixture.migrationId}:`
    )
    await ackPublication(target, publications[0])
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'cutover',
      to: 'done',
    })
  })

  it.each([
    { kind: 'active', hostPort: 40005, targetCellId: target, label: 'different-address' },
    { kind: 'cooldown', hostPort: 40006, targetCellId: target, label: 'different-address' },
    { kind: 'active', hostPort: 40007, targetCellId: sameAddressTarget, label: 'same-address' },
  ] as const)(
    'requires reconfirmation when a $kind target port claim changes the confirmed $label mapping',
    async ({ kind, hostPort, targetCellId }) => {
      const fixture = await createFixture(`race${kind}${targetCellId}${suffix}`, {
        hostPort,
        targetCellId,
      })
      const before = await call(
        'GET',
        `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}`
      )
      expect(before.status, JSON.stringify(before.body)).toBe(200)
      expect(before.body.data.migration.publicTcpPlan.ports).toEqual([
        {
          portName: 'raw',
          sourceHostPort: hostPort,
          targetHostPort: hostPort,
          allowCidrs: ['127.0.0.1/32'],
        },
      ])
      const staleDigest = before.body.data.migration.endpointDiffDigest as string
      await confirmCutover(fixture)

      const blockerContainer = `ctr_race_${kind}_${targetCellId}_${suffix}`
      const containerRow = await pool.query(
        'select environment_id from plane_containers where container_id=$1',
        [fixture.containerId]
      )
      await pool.query(
        `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
         values ($1,$2,$3,$4,$5)`,
        [
          blockerContainer,
          team,
          targetCellId,
          containerRow.rows[0].environment_id,
          blockerContainer,
        ]
      )
      await pool.query(
        `insert into plane_container_public_ports
           (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs, released_at, reusable_after)
         values ($1,$2,$3,'race-blocker',$4,$5::jsonb,$6,$7)`,
        [
          targetCellId,
          team,
          blockerContainer,
          hostPort,
          JSON.stringify(['127.0.0.1/32']),
          kind === 'cooldown' ? new Date() : null,
          kind === 'cooldown' ? new Date(Date.now() + 60 * 60 * 1000) : null,
        ]
      )

      const busyRows = await pool.query(
        `select host_port from plane_container_public_ports
          where cluster_id=$1 and (released_at is null or reusable_after > now())`,
        [targetCellId]
      )
      const busy = new Set(busyRows.rows.map((row) => Number(row.host_port)))
      let fallbackPort: number | null = null
      for (let candidate = PUBLIC_TCP_POOL[0]; candidate <= PUBLIC_TCP_POOL[1]; candidate += 1) {
        if (!busy.has(candidate)) {
          fallbackPort = candidate
          break
        }
      }
      if (fallbackPort === null) throw new Error('test target public TCP pool is exhausted')
      expect(fallbackPort).not.toBe(hostPort)

      const first = await drive(fixture.migrationId)
      expect(first).toMatchObject({
        kind: 'pending',
        state: 'awaiting-cutover',
        stepKey: 'cutover',
      })
      expect(await containerCell(fixture.containerId)).toBe(source)
      const sourcePort = await pool.query(
        `select released_at from plane_container_public_ports
          where container_id=$1 and cluster_id=$2 and port_name='raw'`,
        [fixture.containerId, source]
      )
      expect(sourcePort.rows[0].released_at).toBeNull()
      const volumePlacement = await pool.query(
        `select cluster_id from plane_container_volumes
          where container_id=$1 and deleted_at is null`,
        [fixture.containerId]
      )
      expect(volumePlacement.rows).toEqual([{ cluster_id: source }])
      const prematureTargetPorts = await pool.query(
        `select count(*)::int as n from plane_container_public_ports
          where container_id=$1 and cluster_id=$2 and released_at is null`,
        [fixture.containerId, targetCellId]
      )
      expect(prematureTargetPorts.rows[0].n).toBe(0)

      const invalidated = await call(
        'GET',
        `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}`
      )
      expect(invalidated.status, JSON.stringify(invalidated.body)).toBe(200)
      const migration = invalidated.body.data.migration
      expect(migration).toMatchObject({
        state: 'awaiting-cutover',
        confirmationDigest: null,
        errorCode: 'MIGRATION_ENDPOINT_PLAN_CHANGED',
      })
      expect(migration.conflict).toMatchObject({
        reconfirmationRequired: true,
        previousEndpointDiffDigest: staleDigest,
      })
      expect(migration.publicTcpPlan.ports).toEqual([
        {
          portName: 'raw',
          sourceHostPort: hostPort,
          targetHostPort: fallbackPort,
          allowCidrs: ['127.0.0.1/32'],
        },
      ])
      expect(migration.endpointDiffDigest).not.toBe(staleDigest)
      expect(migration.endpointDiffDigest).toBe(migration.conflict.endpointDiffDigest)

      const staleConfirm = await call(
        'POST',
        `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/confirm-cutover`,
        { endpointDiffDigest: staleDigest, acknowledgeEndpointChange: true }
      )
      expect(staleConfirm.status, JSON.stringify(staleConfirm.body)).toBe(409)
      expect(staleConfirm.body.error.code).toBe('OF_CONTAINER_MIGRATION_CONFIRMATION_MISMATCH')

      const reconfirmed = await call(
        'POST',
        `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/confirm-cutover`,
        { endpointDiffDigest: migration.endpointDiffDigest, acknowledgeEndpointChange: true }
      )
      expect(reconfirmed.status, JSON.stringify(reconfirmed.body)).toBe(200)
      expect(reconfirmed.body.data.migration).toMatchObject({
        state: 'cutover',
        confirmationDigest: migration.endpointDiffDigest,
        errorCode: null,
        conflict: null,
      })

      expect(await drive(fixture.migrationId)).toMatchObject({
        kind: 'pending',
        state: 'cutover',
        stepKey: 'cutover',
      })
      const attempts = await pool.query(
        `select attempt, status from plane_container_migration_steps
          where migration_id=$1 and step_key='cutover' order by attempt`,
        [fixture.migrationId]
      )
      expect(attempts.rows).toEqual([
        { attempt: 1, status: 'SKIPPED' },
        { attempt: 2, status: 'PENDING' },
      ])
      const publications = await publicationsByCausePrefix(
        targetCellId,
        `CONTAINER_MIGRATION_CUTOVER:${fixture.migrationId}:`
      )
      expect(publications).toHaveLength(1)
      await ackPublication(targetCellId, publications[0])
      expect(await drive(fixture.migrationId)).toMatchObject({
        kind: 'advanced',
        from: 'cutover',
        to: 'done',
      })
      const allocated = await pool.query(
        `select host_port from plane_container_public_ports
          where container_id=$1 and cluster_id=$2 and port_name='raw' and released_at is null`,
        [fixture.containerId, targetCellId]
      )
      expect(allocated.rows).toEqual([{ host_port: fallbackPort }])
    }
  )

  it('requires reconfirmation for a legacy plan that never named the target port', async () => {
    const fixture = await createFixture(`legacyplan${suffix}`, { hostPort: 40009 })
    await advanceTo(fixture.migrationId, 'awaiting-cutover')

    const initial = await call(
      'GET',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}`
    )
    expect(initial.status, JSON.stringify(initial.body)).toBe(200)
    const currentPlan = initial.body.data.migration.publicTcpPlan
    const legacyPlan = {
      ...currentPlan,
      ports: (currentPlan.ports as any[]).map((port) => {
        const { targetHostPort: _targetHostPort, ...legacyPort } = port
        return legacyPort
      }),
    }
    await pool.query(
      'update plane_container_migrations set public_tcp_plan=$2::jsonb where migration_id=$1',
      [fixture.migrationId, JSON.stringify(legacyPlan)]
    )

    const before = await call(
      'GET',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}`
    )
    expect(before.status, JSON.stringify(before.body)).toBe(200)
    expect(before.body.data.migration.publicTcpPlan.ports[0].targetHostPort).toBeUndefined()
    const staleDigest = before.body.data.migration.endpointDiffDigest as string
    const confirmed = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/confirm-cutover`,
      { endpointDiffDigest: staleDigest, acknowledgeEndpointChange: true }
    )
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      state: 'awaiting-cutover',
      stepKey: 'cutover',
    })
    expect(await containerCell(fixture.containerId)).toBe(source)
    const sourcePort = await pool.query(
      `select released_at from plane_container_public_ports
        where container_id=$1 and cluster_id=$2 and port_name='raw'`,
      [fixture.containerId, source]
    )
    expect(sourcePort.rows[0].released_at).toBeNull()
    const targetPorts = await pool.query(
      `select count(*)::int as n from plane_container_public_ports
        where container_id=$1 and cluster_id=$2 and released_at is null`,
      [fixture.containerId, target]
    )
    expect(targetPorts.rows[0].n).toBe(0)

    const invalidated = await call(
      'GET',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}`
    )
    expect(invalidated.status, JSON.stringify(invalidated.body)).toBe(200)
    expect(invalidated.body.data.migration).toMatchObject({
      state: 'awaiting-cutover',
      confirmationDigest: null,
      errorCode: 'MIGRATION_ENDPOINT_PLAN_CHANGED',
    })
    expect(invalidated.body.data.migration.publicTcpPlan.ports).toEqual([
      {
        portName: 'raw',
        sourceHostPort: 40009,
        targetHostPort: 40009,
        allowCidrs: ['127.0.0.1/32'],
      },
    ])
    expect(invalidated.body.data.migration.endpointDiffDigest).not.toBe(staleDigest)
  })

  it('rolls back from verifying: target shadow stops before the source serves again', async () => {
    const fixture = await createFixture(`rbv${suffix}`)
    await advanceTo(fixture.migrationId, 'deploying')
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'deploying',
    })
    await ackPublication(target, await latestPublication(target))
    await pushRuntime(target, fixture.containerId, fixture.deploymentId)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'deploying',
      to: 'verifying',
    })

    const rollback = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/rollback`,
      { reason: 'verification concerns' }
    )
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
    expect(rollback.body.data.migration.state).toBe('rolling-back')
    expect(rollback.body.data.migration.rollbackOriginState).toBe('verifying')

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    const stopPublications = await publicationsByCausePrefix(
      target,
      `CONTAINER_MIGRATION_ROLLBACK_STOP_TARGET:${fixture.migrationId}:`
    )
    expect(stopPublications).toHaveLength(1)
    await ackPublication(target, stopPublications[0])

    // Re-report the still-running shadow at the removal revision. Rolling
    // back must not cause this target evidence to be ignored as foreign.
    await pushRuntime(target, fixture.containerId, fixture.deploymentId)

    // The target still reports the shadow ready: rollback must wait.
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    expect((await latestStep(fixture.migrationId, 'rolling-back')).output.waiting).toBe(
      'target-no-running-evidence'
    )

    // The cell applies the removal and stops reporting the container.
    await pushStatus(target, [])
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    const startPublications = await publicationsByCausePrefix(
      source,
      `CONTAINER_MIGRATION_ROLLBACK_START_SOURCE:${fixture.migrationId}:`
    )
    expect(startPublications).toHaveLength(1)
    await ackPublication(source, startPublications[0])
    await pushRuntime(source, fixture.containerId, fixture.deploymentId)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'rolling-back',
      to: 'rolled-back',
    })
    expect(await containerCell(fixture.containerId)).toBe(source)
    const step = await latestStep(fixture.migrationId, 'rolling-back')
    expect(step.output).toMatchObject({
      rollbackOriginState: 'verifying',
      targetShadow: 'removed',
      targetVolumes: 'retained',
      sourceRuntime: { deploymentId: fixture.deploymentId, readyReplicas: 1 },
    })
    const targetRuntime = await pool.query(
      'select count(*)::int as n from plane_container_runtime where container_id=$1 and cluster_id=$2',
      [fixture.containerId, target]
    )
    expect(targetRuntime.rows[0].n).toBe(0)
  })

  it.each([
    { origin: 'quiescing', targetShadow: false },
    { origin: 'moving-data', targetShadow: false },
    { origin: 'deploying', targetShadow: true },
    { origin: 'verifying', targetShadow: true },
    { origin: 'awaiting-cutover', targetShadow: true },
  ] as const)('rolls back from $origin and returns the source in place', async (scenario) => {
    const fixture = await createFixture(`rb${scenario.origin.replaceAll('-', '')}${suffix}`)
    await advanceTo(fixture.migrationId, scenario.origin)
    await pool.query("update plane_containers set status='STOPPED' where container_id=$1", [
      fixture.containerId,
    ])

    if (scenario.targetShadow) {
      const revision = await publishCell(store, {
        cellId: target,
        signing,
        cause: `TEST_TARGET_SHADOW:${fixture.migrationId}`,
        requestTeamId: team,
        publishedById: 'migration-cutover-test',
      })
      const shadowPublication = await publicationByRevision(target, revision)
      expect(containerEntry(shadowPublication, fixture.containerId)).toMatchObject({
        deploymentId: fixture.deploymentId,
      })
      await ackPublication(target, shadowPublication)
      await pushRuntime(target, fixture.containerId, fixture.deploymentId)
    }

    const rollback = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/rollback`,
      {}
    )
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
    expect(rollback.body.data.migration.rollbackOriginState).toBe(scenario.origin)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    const stopPublications = await publicationsByCausePrefix(
      target,
      `CONTAINER_MIGRATION_ROLLBACK_STOP_TARGET:${fixture.migrationId}:`
    )
    if (!scenario.targetShadow) {
      expect(stopPublications).toHaveLength(0)
    } else {
      expect(stopPublications).toHaveLength(1)
      expect(containerEntry(stopPublications[0], fixture.containerId)).toBeUndefined()
      const targetInputs = await call('GET', `/api/internal/clusters/${target}/of/render-inputs`)
      expect(
        targetInputs.body.tenants[team]?.secrets?.[`ctrsec:${fixture.containerId}:DB_PASSWORD`]
      ).toBeUndefined()
      await ackPublication(target, stopPublications[0])

      // An empty report from before the removal revision is stale and cannot
      // prove that the target writer is gone.
      await pushStatus(target, [], Number(stopPublications[0].revision) - 1)
      expect(await drive(fixture.migrationId)).toMatchObject({
        kind: 'pending',
        stepKey: 'rolling-back',
      })
      expect((await latestStep(fixture.migrationId, 'rolling-back')).output.waiting).toBe(
        'target-no-running-evidence'
      )

      // Rolling back must not make target evidence foreign: a shadow that is
      // still running at the removal revision keeps rollback waiting.
      await pushRuntime(target, fixture.containerId, fixture.deploymentId)
      expect(await drive(fixture.migrationId)).toMatchObject({
        kind: 'pending',
        stepKey: 'rolling-back',
      })
      expect((await latestStep(fixture.migrationId, 'rolling-back')).output.waiting).toBe(
        'target-no-running-evidence'
      )
      await pushStatus(target, [])
      expect(await drive(fixture.migrationId)).toMatchObject({
        kind: 'pending',
        stepKey: 'rolling-back',
      })
    }

    const startPublications = await publicationsByCausePrefix(
      source,
      `CONTAINER_MIGRATION_ROLLBACK_START_SOURCE:${fixture.migrationId}:`
    )
    expect(startPublications).toHaveLength(1)
    expect(containerEntry(startPublications[0], fixture.containerId)).toMatchObject({
      deploymentId: fixture.deploymentId,
    })
    expect(containerEntry(startPublications[0], fixture.containerId).stopped).toBeUndefined()
    expect(
      (
        await pool.query('select status from plane_containers where container_id=$1', [
          fixture.containerId,
        ])
      ).rows[0].status
    ).toBe('ACTIVE')
    await ackPublication(source, startPublications[0])

    // The pre-rollback ready row/report is stale evidence for this newer
    // desired-state revision; only a fresh full-cell report can complete it.
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    expect((await latestStep(fixture.migrationId, 'rolling-back')).output.waiting).toBe(
      'source-runtime'
    )
    await pushStatus(source, [
      {
        tenantId: team,
        containerId: fixture.containerId,
        deploymentId: fixture.deploymentId,
        desiredReplicas: 2,
        readyReplicas: 2,
        instances: [0, 1].map((index) => ({
          id: `${fixture.containerId}-${index}`,
          deploymentId: fixture.deploymentId,
          state: 'ready',
          restarts: 0,
        })),
      },
    ])
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    expect((await latestStep(fixture.migrationId, 'rolling-back')).output.waiting).toBe(
      'source-runtime'
    )
    await pushRuntime(source, fixture.containerId, fixture.deploymentId)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'rolling-back',
      to: 'rolled-back',
    })
    expect(await containerCell(fixture.containerId)).toBe(source)
    const step = await latestStep(fixture.migrationId, 'rolling-back')
    expect(step.output).toMatchObject({
      rollbackOriginState: scenario.origin,
      sourceRestartMode: 'in-place',
      targetShadow: scenario.targetShadow ? 'removed' : 'never-deployed',
      targetVolumes: 'retained',
      sourceDeploymentId: fixture.deploymentId,
      ...(scenario.targetShadow
        ? {
            targetPublicationRevision: Number(stopPublications[0].revision),
            targetStatusRevision: Number(stopPublications[0].revision),
          }
        : {}),
      sourceRuntime: {
        statusRevision: Number(startPublications[0].revision),
      },
    })
    expect(step.output.supersededOperations).toEqual({ backups: [], restores: [] })
  })

  it('rolls back from planned without ever touching the target', async () => {
    const fixture = await createFixture(`rbp${suffix}`)
    const rollback = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/rollback`,
      {}
    )
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    expect(
      await publicationsByCausePrefix(
        target,
        `CONTAINER_MIGRATION_ROLLBACK_STOP_TARGET:${fixture.migrationId}:`
      )
    ).toHaveLength(0)
    const startPublications = await publicationsByCausePrefix(
      source,
      `CONTAINER_MIGRATION_ROLLBACK_START_SOURCE:${fixture.migrationId}:`
    )
    expect(startPublications).toHaveLength(1)
    await ackPublication(source, startPublications[0])
    await pushStatus(source, [
      {
        tenantId: team,
        containerId: fixture.containerId,
        deploymentId: fixture.deploymentId,
        desiredReplicas: 1,
        readyReplicas: 1,
        stopped: true,
        instances: [
          {
            id: `${fixture.containerId}-0`,
            deploymentId: fixture.deploymentId,
            state: 'ready',
            restarts: 0,
          },
        ],
      },
    ])
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    expect((await latestStep(fixture.migrationId, 'rolling-back')).output.waiting).toBe(
      'source-runtime'
    )
    await pushRuntime(source, fixture.containerId, fixture.deploymentId)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'rolling-back',
      to: 'rolled-back',
    })
    expect(await containerCell(fixture.containerId)).toBe(source)
    const step = await latestStep(fixture.migrationId, 'rolling-back')
    expect(step.output).toMatchObject({
      targetShadow: 'never-deployed',
      sourceRestartMode: 'in-place',
      sourceRuntime: { stopped: false },
    })
  })

  it('production sweep rolls legacy planned migrations back in manual and automatic modes, then allows redeploy', async () => {
    for (const cutoverMode of ['manual', 'automatic'] as const) {
      const fixture = await createFixture(`rb${cutoverMode}${suffix}`, { cutoverMode })
      const rollback = await call(
        'POST',
        `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/rollback`,
        {}
      )
      expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
      expect(rollback.body.data.migration).toMatchObject({
        state: 'rolling-back',
        rollbackOriginState: 'planned',
        cutoverMode,
      })

      const scan = () =>
        reconcileContainerMigrationsOnce({
          pool,
          migrationStore,
          executors,
          // Other tests share this database; scope the sweep so a random
          // batch cannot skip the migration under test.
          states: ['rolling-back'],
          batchSize: 100,
        })
      const first = await scan()
      expect(first.errors).toEqual([])
      expect(
        await publicationsByCausePrefix(
          target,
          `CONTAINER_MIGRATION_ROLLBACK_STOP_TARGET:${fixture.migrationId}:`
        )
      ).toHaveLength(0)
      const startPublications = await publicationsByCausePrefix(
        source,
        `CONTAINER_MIGRATION_ROLLBACK_START_SOURCE:${fixture.migrationId}:`
      )
      expect(startPublications).toHaveLength(1)
      await ackPublication(source, startPublications[0])
      await pushRuntime(source, fixture.containerId, fixture.deploymentId)

      const second = await scan()
      expect(second.errors).toEqual([])
      const state = await pool.query(
        'select state from plane_container_migrations where migration_id=$1',
        [fixture.migrationId]
      )
      expect(state.rows[0].state).toBe('rolled-back')
      expect(await containerCell(fixture.containerId)).toBe(source)
      const step = await latestStep(fixture.migrationId, 'rolling-back')
      expect(step.output.targetShadow).toBe('never-deployed')

      const redeployed = await call(
        'POST',
        `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/deployments`,
        { image: 'ghcr.io/acme/api:1.2.3' }
      )
      expect(redeployed.status, JSON.stringify(redeployed.body)).toBe(201)
      expect(redeployed.body.data.deployment.deploymentId).not.toBe(fixture.deploymentId)
    }
  })
})
