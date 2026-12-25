/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Cross-cell container migration management API: planned-row creation,
 * rollback-planner preflight (target image and source in-place restore),
 * target-cell capability preflight, idempotent caller-key resume, scoped
 * reads, pre-cutover rollback requests and endpoint-diff-bound cutover
 * confirmation. Step execution itself is covered by the executor tests; here
 * the state is advanced with guarded SQL updates where a test needs a later
 * state.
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
import { MemoryContainerUploadStore } from './containerUploadStore.js'
import {
  buildEnvSnapshot,
  encryptEnvSnapshot,
  specWithFrozenEnv,
} from './containerRollbackState.js'
import { containerMigrationInputHash } from './containerMigrationDriver.js'
import { seedExistingContainerMigrationForTest } from './containerMigrationTestUtils.js'
import type { ContainerSpec } from './containerSpec.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'migration-admin-token-0123456789abcdef01'
const DIGEST_HEX = 'a'.repeat(64)
const RECIPIENT = 'age1' + 'q'.repeat(58)

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

interface Fixture {
  name: string
  containerId: string
  deploymentId: string
  spec: ContainerSpec
  snapshotId: string
  volumeId: string | null
  path: string
}

maybe('container migration management API e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const cipher = createSecretsCipher('migration-secrets-key-test-000001')
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const team = `mig538-team-${suffix}`
  const project = `mig538-prj-${suffix}`
  const environment = `mig538-env-${suffix}`
  const environment2 = `mig538-env2-${suffix}`
  const source = `mig538-src-${suffix}`
  const target = `mig538-tgt-${suffix}`
  const sameTarget = `mig538-same-${suffix}`
  const otherTarget = `mig538-other-${suffix}`
  const tinyTarget = `mig538-tiny-${suffix}`
  const noArchive = `mig538-noarchive-${suffix}`
  const noRestore = `mig538-norestore-${suffix}`
  const noPrepare = `mig538-noprep-${suffix}`
  const destinationId = `mig538-dest-${suffix}`
  const disabledDestinationId = `mig538-ddest-${suffix}`
  const bare = `mig538-bare-${suffix}`
  const noTcp = `mig538-notcp-${suffix}`
  const noPublic = `mig538-nopub-${suffix}`
  const draining = `mig538-drain-${suffix}`
  const edgeTarget = `mig538-edge-${suffix}`
  const publicTcp = (address: string) => ({
    standaloneContainersPublicTcp: { address, portRange: [20000, 29999] },
  })

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  async function addCell(id: string, capabilities: unknown, status = 'ACTIVE') {
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id, capabilities, status) values ($1,$1,$2::jsonb,$3) on conflict (cell_id) do nothing',
      [id, JSON.stringify(capabilities), status]
    )
  }

  let counter = 0
  async function makeContainer(
    opts: {
      frozen?: boolean
      tcp?: boolean
      publicPort?: boolean
      volume?: boolean
      verifiedHostname?: boolean
      corruptSnapshot?: boolean
      sourceCell?: string
    } = {}
  ): Promise<Fixture> {
    counter += 1
    const sourceCell = opts.sourceCell ?? source
    const name = `migapp${counter}`
    const containerId = `ctr_mig538_${suffix}_${counter}`
    const deploymentId = `dep_mig538_${suffix}_${counter}`
    const snapshotId = `env_mig538_${suffix}_${counter}`
    const spec: ContainerSpec = {
      image: `example.test/app@sha256:${DIGEST_HEX}`,
      env: [{ name: 'MODE', value: 'prod' }],
      ports: [
        { name: 'http', containerPort: 8080, protocol: 'http' },
        ...(opts.tcp || opts.publicPort
          ? [{ name: 'db', containerPort: 5432, protocol: 'tcp' as const }]
          : []),
      ],
      instance: { vcpuMicros: 250_000, memoryMib: 1024, diskMb: 4000 },
      replicas: 1,
      volumes: opts.volume
        ? [{ name: 'data', mountPath: '/data', readOnly: false, sizeGb: 1 }]
        : [],
      restartPolicy: 'always',
    }
    const frozen = opts.frozen !== false
    const snapshot = buildEnvSnapshot(spec, [])
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, active_deployment_id)
       values ($1,$2,$3,$4,$5,$6)`,
      [containerId, team, sourceCell, environment, name, deploymentId]
    )
    if (frozen) {
      await pool.query(
        'insert into plane_container_env_snapshots (snapshot_id, container_id, ciphertext) values ($1,$2,$3)',
        [
          snapshotId,
          containerId,
          opts.corruptSnapshot ? 'not-sealed' : encryptEnvSnapshot(cipher, snapshot, snapshotId),
        ]
      )
    }
    await pool.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, created_by, image_digest, freeze_state,
          env_snapshot_id, env_keys, source_commit, status, source, activated_at)
       values ($1,$2,$3::jsonb,'CREATE','migration-test',$4,$5,$6,$7::jsonb,$8,'ACTIVE','image',now())`,
      [
        deploymentId,
        containerId,
        JSON.stringify(spec),
        frozen ? `sha256:${DIGEST_HEX}` : null,
        frozen ? 'frozen' : 'legacy',
        frozen ? snapshotId : null,
        JSON.stringify(['MODE']),
        'abc1234',
      ]
    )
    await pool.query(
      `insert into plane_container_runtime
         (container_id, cluster_id, deployment_id, desired_replicas, ready_replicas, observed_at)
       values ($1,$2,$3,1,1,now())`,
      [containerId, sourceCell, deploymentId]
    )
    const volumeId = opts.volume ? `vol_mig538_${suffix}_${counter}` : null
    if (volumeId) {
      await pool.query(
        `insert into plane_container_volumes
           (volume_id, container_id, team_id, cluster_id, name, size_gb)
         values ($1,$2,$3,$4,'data',1)`,
        [volumeId, containerId, team, sourceCell]
      )
    }
    if (opts.publicPort) {
      await pool.query(
        `insert into plane_container_public_ports
           (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs, created_by)
         values ($1,$2,$3,'db',$4,$5::jsonb,'migration-test')`,
        [sourceCell, team, containerId, 21000 + counter, JSON.stringify(['203.0.113.0/24'])]
      )
    }
    if (opts.verifiedHostname) {
      await pool.query(
        `insert into plane_hostnames (id, hostname, container_id, container_port, status, kind, team_id)
         values ($1,$2,$3,'http','VERIFIED','MANAGED',$4)`,
        [
          `hos_mig538_${suffix}_${counter}`,
          `mig${counter}-${suffix}.example.test`,
          containerId,
          team,
        ]
      )
    }
    return {
      name,
      containerId,
      deploymentId,
      spec,
      snapshotId,
      volumeId,
      path: `/api/v1/cells/${sourceCell}/teams/${team}/containers/${name}`,
    }
  }

  async function createMigration(fixture: Fixture, targetCellId: string, callerKey: string) {
    return call('POST', `${fixture.path}/migrations`, { targetCellId, callerKey })
  }

  /** Seed a migration row directly when a test only needs a later-state
   * fixture and is not exercising the creation route. */
  async function seedMigration(
    fixture: Fixture,
    targetCellId: string,
    callerKey: string,
    opts: { cutoverMode?: 'manual' | 'automatic'; sourceRetentionHours?: number } = {}
  ) {
    return seedExistingContainerMigrationForTest(pool, cipher, {
      containerId: fixture.containerId,
      deploymentId: fixture.deploymentId,
      sourceCellId: source,
      targetCellId,
      callerKey,
      ...(opts.cutoverMode === undefined ? {} : { cutoverMode: opts.cutoverMode }),
      ...(opts.sourceRetentionHours === undefined
        ? {}
        : { sourceRetentionHours: opts.sourceRetentionHours }),
    })
  }

  async function advanceTo(fixture: Fixture, migrationId: string, states: string[]) {
    for (const state of states)
      await pool.query('update plane_container_migrations set state=$2 where migration_id=$1', [
        migrationId,
        state,
      ])
    void fixture
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('migration-signing-secret-test-00001'),
      secrets: cipher,
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      containerUploadStore: new MemoryContainerUploadStore(),
      backupAgeRecipients: [RECIPIENT],
    })
    await pool.query(
      'insert into plane_teams (team_id, name) values ($1,$2) on conflict do nothing',
      [team, team]
    )
    await pool.query('insert into plane_projects (project_id, team_id, name) values ($1,$2,$3)', [
      project,
      team,
      project,
    ])
    await pool.query(
      'insert into plane_project_environments (environment_id, project_id, name) values ($1,$2,$3)',
      [environment, project, 'production']
    )
    await pool.query(
      'insert into plane_project_environments (environment_id, project_id, name) values ($1,$2,$3)',
      [environment2, project, 'staging']
    )
    await addCell(source, {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
      containerVolumeBackup: true,
      containerStoppedVolumeArchive: true,
      ...publicTcp('192.0.2.10'),
    })
    await addCell(target, {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
      containerExec: true,
      containerVolumeRestore: true,
      ...publicTcp('192.0.2.20'),
    })
    await addCell(noRestore, {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
      containerExec: true,
      ...publicTcp('192.0.2.25'),
    })
    await addCell(sameTarget, {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
      ...publicTcp('192.0.2.10'),
    })
    await addCell(otherTarget, {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
      ...publicTcp('192.0.2.30'),
    })
    await addCell(tinyTarget, {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
      standaloneContainersPublicTcp: { address: '192.0.2.40', portRange: [20000, 20000] },
    })
    await addCell(noArchive, {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
      containerVolumeBackup: true,
      ...publicTcp('192.0.2.35'),
    })
    await addCell(noPrepare, {
      standaloneContainers: true,
      containerTcpPorts: true,
      containerExec: true,
      containerVolumeRestore: true,
      ...publicTcp('192.0.2.45'),
    })
    await addCell(bare, { standaloneContainers: false })
    await addCell(noTcp, { standaloneContainers: true, containerMigrationPrepare: true })
    await addCell(noPublic, {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
    })
    await addCell(
      draining,
      { standaloneContainers: true, containerMigrationPrepare: true, ...publicTcp('192.0.2.40') },
      'DRAINING'
    )
    await addCell(edgeTarget, {
      standaloneContainers: true,
      containerMigrationPrepare: true,
      containerTcpPorts: true,
      ...publicTcp('192.0.2.50'),
    })
    for (const cell of [target, otherTarget])
      await pool.query(
        'insert into plane_cell_endpoints (cell_id, endpoints) values ($1,$2::jsonb) on conflict do nothing',
        [cell, JSON.stringify(['192.0.2.99:443'])]
      )
    // One enabled destination so volume fixtures pass the readiness gate's
    // destination check unless a test points a volume policy at the disabled
    // destination instead.
    await pool.query(
      `insert into plane_backup_destinations
         (id, name, endpoint, bucket, access_key, secret_key, region, enabled)
       values ($1,$1,'https://s3.example.test','mig538','key',$2,'auto',true)
       on conflict (id) do nothing`,
      [
        destinationId,
        cipher.encrypt(
          'migration-s3-secret',
          secretContexts.backupDestinationSecretKey(destinationId)
        ),
      ]
    )
    await pool.query(
      `insert into plane_backup_destinations
         (id, name, endpoint, bucket, access_key, secret_key, region, enabled)
       values ($1,$1,'https://s3.example.test','mig538','key',$2,'auto',false)
       on conflict (id) do nothing`,
      [
        disabledDestinationId,
        cipher.encrypt(
          'migration-s3-secret',
          secretContexts.backupDestinationSecretKey(disabledDestinationId)
        ),
      ]
    )
  }, 60_000)

  afterAll(async () => {
    // The destination list is global state that other e2e suites assert on.
    await pool
      .query('delete from plane_backup_destinations where id = any($1::text[])', [
        [destinationId, disabledDestinationId],
      ])
      .catch(() => undefined)
    await pool.end()
  })

  it('creates a planned migration, resumes it by caller key and freezes container mutations', async () => {
    for (const body of [
      { targetCellId: target, callerKey: 'create-manual' },
      {
        targetCellId: target,
        callerKey: 'create-automatic',
        cutoverMode: 'automatic',
        sourceRetentionHours: 2,
      },
    ]) {
      const fixture = await makeContainer()
      const created = await call('POST', `${fixture.path}/migrations`, body)
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      expect(created.body.data.migration).toMatchObject({
        containerId: fixture.containerId,
        targetCellId: target,
        state: 'planned',
        cutoverMode: body.cutoverMode ?? 'manual',
        sourceRetentionHours: body.sourceRetentionHours ?? 24,
      })
      if (body.cutoverMode === 'automatic') {
        expect(created.body.data.migration.confirmationDigest).toBe(
          created.body.data.migration.endpointDiffDigest
        )
      }
      const retried = await call('POST', `${fixture.path}/migrations`, body)
      expect(retried.status, JSON.stringify(retried.body)).toBe(200)
      expect(retried.body.data).toMatchObject({
        resumed: true,
        migration: { migrationId: created.body.data.migration.migrationId },
      })
      const count = await pool.query(
        'select count(*)::int as n from plane_container_migrations where container_id=$1',
        [fixture.containerId]
      )
      expect(count.rows[0].n).toBe(1)

      const patch = await call('PATCH', fixture.path, { stopTimeoutSecs: 30 })
      expect(patch.status, JSON.stringify(patch.body)).toBe(409)
      expect(patch.body.error.code).toBe('OF_CONTAINER_MIGRATION_ACTIVE_EXISTS')
    }
  })

  it('reads a legacy planned migration and resumes it by caller key without creating another', async () => {
    const fixture = await makeContainer({ tcp: true, publicPort: true })
    const snapshot = buildEnvSnapshot(fixture.spec, [])
    const expectedSpecSha = containerMigrationInputHash(
      specWithFrozenEnv(fixture.spec, snapshot) as never
    )
    const seeded = await seedMigration(fixture, target, 'create-1')

    const read = await call('GET', `${fixture.path}/migrations/${seeded.migrationId}`)
    expect(read.status).toBe(200)
    const migration = read.body.data.migration
    expect(migration).toMatchObject({
      migrationId: seeded.migrationId,
      containerId: fixture.containerId,
      containerName: fixture.name,
      teamId: team,
      environmentId: environment,
      sourceCellId: source,
      targetCellId: target,
      state: 'planned',
      deploymentId: fixture.deploymentId,
      imageDigest: DIGEST_HEX,
      specSha256: expectedSpecSha,
      envSnapshotId: fixture.snapshotId,
      sourceCommit: 'abc1234',
      callerKey: 'create-1',
      sourceCleanupState: 'pending',
      retryCount: 0,
      confirmationDigest: null,
      cutoverMode: 'manual',
      sourceRetentionHours: 24,
    })
    expect(migration.publicTcpPlan).toMatchObject({
      ports: [{ portName: 'db', allowCidrs: ['203.0.113.0/24'] }],
      sourceAddress: '192.0.2.10',
      targetAddress: '192.0.2.20',
    })
    expect(migration.publicTcpPlan.ports[0].targetHostPort).toBe(
      migration.publicTcpPlan.ports[0].sourceHostPort
    )
    expect(migration.endpointDiffDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(read.body.data.steps).toEqual([])

    const audit = await pool.query(
      "select count(*)::int as n from plane_audit_events where action='container.migration.state' and resource_id=$1",
      [migration.migrationId]
    )
    expect(audit.rows[0].n).toBeGreaterThanOrEqual(1)

    const resumed = await createMigration(fixture, target, 'create-1')
    expect(resumed.status).toBe(200)
    expect(resumed.body.data).toMatchObject({
      resumed: true,
      migration: { migrationId: migration.migrationId },
    })
    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [fixture.containerId]
    )
    expect(count.rows[0].n).toBe(1)

    const conflict = await createMigration(fixture, otherTarget, 'create-1')
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('OF_CONTAINER_MIGRATION_CALLER_KEY_CONFLICT')

    const active = await createMigration(fixture, target, 'create-2')
    expect(active.status).toBe(409)
    expect(active.body.error.code).toBe('OF_CONTAINER_MIGRATION_ACTIVE_EXISTS')
  })

  it('freezes container mutations while a migration is active', async () => {
    const fixture = await makeContainer({ tcp: true, publicPort: true })
    await seedMigration(fixture, target, 'mutation-freeze')

    for (const mutate of [
      () => call('PATCH', fixture.path, { stopTimeoutSecs: 30 }),
      () => call('PUT', `${fixture.path}/secrets/TOKEN`, { value: 'changed' }),
      () => call('DELETE', `${fixture.path}/public-ports/db`),
      () => call('DELETE', fixture.path),
    ]) {
      const res = await mutate()
      expect(res.status, JSON.stringify(res.body)).toBe(409)
      expect(res.body.error.code).toBe('OF_CONTAINER_MIGRATION_ACTIVE_EXISTS')
    }
  })

  it('validates the create body and container scope', async () => {
    const fixture = await makeContainer()
    for (const body of [
      {},
      { targetCellId: target },
      { targetCellId: 'Bad_Cell!', callerKey: 'x' },
      { targetCellId: target, callerKey: 'x', privileged: true },
      { targetCellId: target, callerKey: 'x', cutoverMode: 'sometimes' },
      { targetCellId: target, callerKey: 'x', sourceRetentionHours: 0 },
      { targetCellId: target, callerKey: 'x', sourceRetentionHours: 169 },
      { targetCellId: target, callerKey: 'x', sourceRetentionHours: 1.5 },
      { targetCellId: target, callerKey: 'x', acknowledgeEndpointChange: true },
      { targetCellId: source, callerKey: 'x' },
    ]) {
      const res = await call('POST', `${fixture.path}/migrations`, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    const missing = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/nope/migrations`,
      { targetCellId: target, callerKey: 'x' }
    )
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_CONTAINER_NOT_FOUND')
    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [fixture.containerId]
    )
    expect(count.rows[0].n).toBe(0)
  })

  it('refuses legacy and incompletely frozen deployments', async () => {
    const legacy = await makeContainer({ frozen: false })
    const refused = await createMigration(legacy, target, 'legacy-1')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CONTAINER_MIGRATION_DEPLOYMENT_NOT_FROZEN')

    const corrupt = await makeContainer({ corruptSnapshot: true })
    const corruptRes = await createMigration(corrupt, target, 'corrupt-1')
    expect(corruptRes.status).toBe(409)
    expect(corruptRes.body.error.code).toBe('OF_CONTAINER_MIGRATION_DEPLOYMENT_NOT_FROZEN')

    for (const fixture of [legacy, corrupt]) {
      const count = await pool.query(
        'select count(*)::int as n from plane_container_migrations where container_id=$1',
        [fixture.containerId]
      )
      expect(count.rows[0].n).toBe(0)
    }
  })

  it('refuses when the source container is no longer present for an in-place restore', async () => {
    const fixture = await makeContainer()
    await pool.query('delete from plane_container_runtime where container_id=$1', [
      fixture.containerId,
    ])
    const refused = await createMigration(fixture, target, 'not-in-place')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CONTAINER_MIGRATION_NOT_ROLLBACKABLE')
    expect(refused.body.error.message).toContain('source')
    expect(refused.body.error.message).toContain('source-not-in-place')
    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [fixture.containerId]
    )
    expect(count.rows[0].n).toBe(0)
  })

  it('preflights the target cell: existence, status and capabilities', async () => {
    const unknown = await makeContainer()
    const unknownRes = await createMigration(unknown, `mig538-nope-${suffix}`, 't-unknown')
    expect(unknownRes.status).toBe(404)
    expect(unknownRes.body.error.code).toBe('OF_CONTAINER_MIGRATION_TARGET_NOT_FOUND')

    const bareFixture = await makeContainer()
    const bareRes = await createMigration(bareFixture, bare, 't-bare')
    expect(bareRes.status).toBe(409)
    expect(bareRes.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(bareRes.body.error.missing).toEqual(['standaloneContainers'])
    expect(bareRes.body.error.cellId).toBe(bare)

    const drainingFixture = await makeContainer()
    const drainingRes = await createMigration(drainingFixture, draining, 't-draining')
    expect(drainingRes.status).toBe(409)
    expect(drainingRes.body.error.code).toBe('OF_CONTAINER_MIGRATION_TARGET_NOT_ACTIVE')

    const tcpFixture = await makeContainer({ tcp: true })
    const tcpRes = await createMigration(tcpFixture, noTcp, 't-notcp')
    expect(tcpRes.status).toBe(409)
    expect(tcpRes.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(tcpRes.body.error.missing).toEqual(['containerTcpPorts'])
    expect(tcpRes.body.error.cellId).toBe(noTcp)
    const httpFixture = await makeContainer()
    const httpRes = await createMigration(httpFixture, noTcp, 't-http-ok')
    expect(httpRes.status, JSON.stringify(httpRes.body)).toBe(201)
    expect(httpRes.body.data.migration.state).toBe('planned')

    const pubFixture = await makeContainer({ tcp: true, publicPort: true })
    const pubRes = await createMigration(pubFixture, noPublic, 't-nopub')
    expect(pubRes.status).toBe(409)
    expect(pubRes.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(pubRes.body.error.missing).toEqual(['standaloneContainersPublicTcp'])
    expect(pubRes.body.error.cellId).toBe(noPublic)

    const volumeFixture = await makeContainer({ volume: true })
    const volumeRes = await createMigration(volumeFixture, noPublic, 't-noexec')
    expect(volumeRes.status).toBe(409)
    expect(volumeRes.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(volumeRes.body.error.missing).toEqual(['containerExec'])
    expect(volumeRes.body.error.cellId).toBe(noPublic)
  })

  it('refuses a target cell that cannot run target preparation, before freezing', async () => {
    const fixture = await makeContainer()
    const refused = await createMigration(fixture, noPrepare, 't-no-prepare')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(refused.body.error.missing).toEqual(['containerMigrationPrepare'])
    expect(refused.body.error.cellId).toBe(noPrepare)
    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [fixture.containerId]
    )
    expect(count.rows[0].n).toBe(0)
    const patch = await call('PATCH', fixture.path, { stopTimeoutSecs: 30 })
    expect(patch.status, JSON.stringify(patch.body)).toBe(200)
  })

  it('refuses volume migration creation without the stopped-volume archive capability', async () => {
    const volumeFixture = await makeContainer({ volume: true, sourceCell: noArchive })
    const refused = await createMigration(volumeFixture, target, 't-no-stopped-archive')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(refused.body.error.missing).toEqual(['containerStoppedVolumeArchive'])
    expect(refused.body.error.cellId).toBe(noArchive)
    expect(refused.body.error.message).toContain('containerStoppedVolumeArchive')
    expect(refused.body.error.message).toContain('while the source container is stopped')
    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [volumeFixture.containerId]
    )
    expect(count.rows[0].n).toBe(0)

    const noVolume = await makeContainer({ sourceCell: noArchive })
    const noVolumeRes = await createMigration(noVolume, target, 't-noarchive-no-volume')
    expect(noVolumeRes.status, JSON.stringify(noVolumeRes.body)).toBe(201)
    expect(noVolumeRes.body.data.migration.state).toBe('planned')

    const capable = await makeContainer({ volume: true })
    const accepted = await createMigration(capable, target, 't-stopped-archive-capable')
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201)
    expect(accepted.body.data.migration.state).toBe('planned')
  })

  it('refuses volume migration creation when the target lacks the restore capability', async () => {
    const volumeFixture = await makeContainer({ volume: true })
    const refused = await createMigration(volumeFixture, noRestore, 't-no-restore')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(refused.body.error.missing).toEqual(['containerVolumeRestore'])
    expect(refused.body.error.cellId).toBe(noRestore)
    expect(refused.body.error.message).toContain('containerVolumeRestore')
    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [volumeFixture.containerId]
    )
    expect(count.rows[0].n).toBe(0)

    // Nothing was frozen: ordinary container writes still work.
    const patch = await call('PATCH', volumeFixture.path, { stopTimeoutSecs: 30 })
    expect(patch.status, JSON.stringify(patch.body)).toBe(200)

    // The no-volume path is unaffected by the missing restore capability.
    const noVolume = await makeContainer()
    const noVolumeRes = await createMigration(noVolume, noRestore, 't-norestore-no-volume')
    expect(noVolumeRes.status, JSON.stringify(noVolumeRes.body)).toBe(201)
    expect(noVolumeRes.body.data.migration.state).toBe('planned')
  })

  it('refuses volume migration creation without an enabled backup destination', async () => {
    const volumeFixture = await makeContainer({ volume: true })
    expect(volumeFixture.volumeId).toBeTruthy()
    await pool.query(
      `insert into plane_volume_backup_policies (volume_id, interval_hours, destination_id, updated_by)
       values ($1,24,$2,'migration-test')`,
      [volumeFixture.volumeId, disabledDestinationId]
    )
    try {
      const refused = await createMigration(volumeFixture, target, 't-bad-destination')
      expect(refused.status).toBe(409)
      expect(refused.body.error.code).toBe('OF_CONTAINER_MIGRATION_BACKUP_DESTINATION_UNSUPPORTED')
      expect(refused.body.error.message).toContain('data')
      const count = await pool.query(
        'select count(*)::int as n from plane_container_migrations where container_id=$1',
        [volumeFixture.containerId]
      )
      expect(count.rows[0].n).toBe(0)
    } finally {
      await pool.query('delete from plane_volume_backup_policies where volume_id=$1', [
        volumeFixture.volumeId,
      ])
    }

    // With the policy gone the enabled destination resolves again.
    const accepted = await createMigration(volumeFixture, target, 't-bad-destination')
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201)
    expect(accepted.body.data.migration.state).toBe('planned')
  })

  it('refuses volume migration creation without backup encryption configuration', async () => {
    const volumeFixture = await makeContainer({ volume: true })
    const signing = resolvePlaneSigningKey('migration-signing-secret-test-00001')
    const callAs = async (instance: ReturnType<typeof createApp>, body: unknown) => {
      const res = await instance.request(`${volumeFixture.path}/migrations`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const text = await res.text()
      return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
    }
    const base = {
      store: createPlaneStore(pool),
      pool,
      adminToken: ADMIN,
      signing,
      secrets: cipher,
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      containerUploadStore: new MemoryContainerUploadStore(),
    }

    const unencrypted = createApp(base)
    const missing = await callAs(unencrypted, { targetCellId: target, callerKey: 't-noencrypt' })
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('OF_CONTAINER_MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED')
    expect(missing.body.error.message).toContain('OPENFLARE_BACKUP_AGE_RECIPIENTS')

    const invalid = createApp({ ...base, backupAgeRecipients: ['not-an-age-recipient'] })
    const invalidRes = await callAs(invalid, { targetCellId: target, callerKey: 't-badencrypt' })
    expect(invalidRes.status).toBe(409)
    expect(invalidRes.body.error.code).toBe('OF_CONTAINER_MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED')
    expect(invalidRes.body.error.message).toContain('age1')

    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [volumeFixture.containerId]
    )
    expect(count.rows[0].n).toBe(0)

    // The no-volume path needs no encryption configuration.
    const noVolume = await makeContainer()
    const res = await unencrypted.request(`${noVolume.path}/migrations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ targetCellId: target, callerKey: 't-noencrypt-no-volume' }),
    })
    expect(res.status).toBe(201)
  })

  it('refuses volume migration creation when the source lacks the volume-backup capability', async () => {
    const volumeFixture = await makeContainer({ volume: true })
    await pool.query(
      `update plane_cells set capabilities=capabilities - 'containerVolumeBackup'
        where cluster_id=$1`,
      [source]
    )
    try {
      const refused = await createMigration(volumeFixture, target, 't-source-no-backup')
      expect(refused.status).toBe(409)
      expect(refused.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
      expect(refused.body.error.missing).toEqual(['containerVolumeBackup'])
      expect(refused.body.error.cellId).toBe(source)
      expect(refused.body.error.message).toContain('containerVolumeBackup')
      const count = await pool.query(
        'select count(*)::int as n from plane_container_migrations where container_id=$1',
        [volumeFixture.containerId]
      )
      expect(count.rows[0].n).toBe(0)
    } finally {
      await pool.query(
        `update plane_cells set capabilities=capabilities || '{"containerVolumeBackup":true}'::jsonb
          where cluster_id=$1`,
        [source]
      )
    }
  })

  it('refuses volume migration creation when a frozen volume has no live row', async () => {
    const volumeFixture = await makeContainer({ volume: true })
    expect(volumeFixture.volumeId).toBeTruthy()
    await pool.query('delete from plane_container_volumes where volume_id=$1', [
      volumeFixture.volumeId,
    ])
    const refused = await createMigration(volumeFixture, target, 't-volume-missing')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CONTAINER_MIGRATION_VOLUME_MISSING')
    expect(refused.body.error.message).toContain('data')
    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [volumeFixture.containerId]
    )
    expect(count.rows[0].n).toBe(0)
  })

  it('requires an edge endpoint when verified hostnames exist, and a free target name', async () => {
    const edgeFixture = await makeContainer({ verifiedHostname: true })
    const refused = await createMigration(edgeFixture, edgeTarget, 't-edge')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_CONTAINER_MIGRATION_TARGET_NO_EDGE')
    await pool.query(
      'insert into plane_cell_endpoints (cell_id, endpoints) values ($1,$2::jsonb) on conflict (cell_id) do update set endpoints=excluded.endpoints, updated_at=now()',
      [edgeTarget, JSON.stringify(['192.0.2.51:443'])]
    )
    const accepted = await createMigration(edgeFixture, edgeTarget, 't-edge')
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201)
    expect(accepted.body.data.migration.state).toBe('planned')

    const clashFixture = await makeContainer()
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [`ctr_mig538_clash_${suffix}`, team, target, environment2, clashFixture.name]
    )
    const clash = await createMigration(clashFixture, target, 't-clash')
    expect(clash.status).toBe(409)
    expect(clash.body.error.code).toBe('OF_CONTAINER_MIGRATION_TARGET_CONFLICT')
  })

  it('refuses service-binding consumers on the source cell', async () => {
    const fixture = await makeContainer()
    const workerName = `consumer${counter}`
    const worker = `${team}:${workerName}`
    const version = `ver_mig538_${suffix}`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_id, active_version_id)
       values ($1,$2,$3,$4,$5,$6)`,
      [worker, team, source, workerName, environment, version]
    )
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, status, row)
       values ($1,$2,$3,$4,'ACTIVE',$5::jsonb)`,
      [
        version,
        worker,
        'd'.repeat(64),
        'e'.repeat(64),
        JSON.stringify({
          bindings: [{ type: 'SERVICE', name: 'BACKEND', resourceId: `${team}:${fixture.name}` }],
        }),
      ]
    )
    const refused = await createMigration(fixture, target, 't-consumer')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('OF_MIGRATION_SERVICE_CONSUMERS')

    await pool.query('delete from plane_workers where id=$1', [worker])
    const accepted = await createMigration(fixture, target, 't-consumer')
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201)
    expect(accepted.body.data.migration.state).toBe('planned')
  })

  it('resumes a legacy automatic migration only when the caller-key inputs match', async () => {
    const fixture = await makeContainer()
    const body = {
      targetCellId: target,
      callerKey: 'auto-resume',
      cutoverMode: 'automatic' as const,
      sourceRetentionHours: 2,
    }
    const seeded = await seedMigration(fixture, target, 'auto-resume', {
      cutoverMode: 'automatic',
      sourceRetentionHours: 2,
    })

    const resumed = await call('POST', `${fixture.path}/migrations`, body)
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200)
    expect(resumed.body.data).toMatchObject({
      resumed: true,
      migration: {
        migrationId: seeded.migrationId,
        cutoverMode: 'automatic',
        sourceRetentionHours: 2,
      },
    })
    expect(resumed.body.data.migration.confirmationDigest).toBe(
      resumed.body.data.migration.endpointDiffDigest
    )

    for (const override of [
      { cutoverMode: 'manual' },
      { sourceRetentionHours: 3 },
      { targetCellId: otherTarget },
    ]) {
      const conflict = await call('POST', `${fixture.path}/migrations`, { ...body, ...override })
      expect(conflict.status, JSON.stringify(override)).toBe(409)
      expect(conflict.body.error.code).toBe('OF_CONTAINER_MIGRATION_CALLER_KEY_CONFLICT')
    }
  })

  it('requires endpoint acknowledgement for a same-address target port change', async () => {
    const fixture = await makeContainer({ tcp: true, publicPort: true })
    const portRow = await pool.query(
      `select host_port from plane_container_public_ports
        where container_id=$1 and released_at is null`,
      [fixture.containerId]
    )
    const sourceHostPort = Number(portRow.rows[0].host_port)
    const blockerContainer = `ctr_mig538_sameblock_${suffix}`
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [blockerContainer, team, sameTarget, environment, blockerContainer]
    )
    await pool.query(
      `insert into plane_container_public_ports
         (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs)
       values ($1,$2,$3,'blocker',$4,$5::jsonb)`,
      [sameTarget, team, blockerContainer, sourceHostPort, JSON.stringify(['203.0.113.0/24'])]
    )

    const body = {
      targetCellId: sameTarget,
      callerKey: 'auto-same-address-port',
      cutoverMode: 'automatic' as const,
    }
    const refused = await call('POST', `${fixture.path}/migrations`, body)
    expect(refused.status, JSON.stringify(refused.body)).toBe(400)
    expect(refused.body.error.code).toBe('OF_CONFIRMATION_REQUIRED')

    const acknowledged = await call('POST', `${fixture.path}/migrations`, {
      ...body,
      acknowledgeEndpointChange: true,
    })
    expect(acknowledged.status, JSON.stringify(acknowledged.body)).toBe(201)

    const seeded = acknowledged.body.data.migration
    await advanceTo(fixture, seeded.migrationId, [
      'quiescing',
      'moving-data',
      'deploying',
      'verifying',
      'awaiting-cutover',
    ])
    expect(seeded.publicTcpPlan).toMatchObject({
      sourceAddress: '192.0.2.10',
      targetAddress: '192.0.2.10',
    })
    expect((seeded.publicTcpPlan.ports as any[])[0].targetHostPort).not.toBe(sourceHostPort)
    const digest = containerMigrationInputHash({
      targetCellId: sameTarget,
      publicTcpPlan: seeded.publicTcpPlan,
    })
    const unacknowledged = await call(
      'POST',
      `${fixture.path}/migrations/${seeded.migrationId}/confirm-cutover`,
      { endpointDiffDigest: digest }
    )
    expect(unacknowledged.status, JSON.stringify(unacknowledged.body)).toBe(400)
    expect(unacknowledged.body.error.code).toBe('OF_CONFIRMATION_REQUIRED')
    const confirmed = await call(
      'POST',
      `${fixture.path}/migrations/${seeded.migrationId}/confirm-cutover`,
      { endpointDiffDigest: digest, acknowledgeEndpointChange: true }
    )
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200)
  })

  it('refuses a plan when the target public TCP pool cannot place the exposure', async () => {
    const fixture = await makeContainer({ tcp: true, publicPort: true })
    const blockerContainer = `ctr_mig538_fullblock_${suffix}`
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [blockerContainer, team, tinyTarget, environment, blockerContainer]
    )
    await pool.query(
      `insert into plane_container_public_ports
         (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs)
       values ($1,$2,$3,'blocker',20000,$4::jsonb)`,
      [tinyTarget, team, blockerContainer, JSON.stringify(['203.0.113.0/24'])]
    )

    const refused = await createMigration(fixture, tinyTarget, 'tiny-pool-full')
    expect(refused.status, JSON.stringify(refused.body)).toBe(409)
    expect(refused.body.error.code).toBe('OF_CONTAINER_MIGRATION_PUBLIC_PORT_POOL_EXHAUSTED')
    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [fixture.containerId]
    )
    expect(count.rows[0].n).toBe(0)
  })

  it('keeps cooling-down target ports out of the planned target mapping', async () => {
    const fixture = await makeContainer({ tcp: true, publicPort: true })
    const portRow = await pool.query(
      `select host_port from plane_container_public_ports
        where container_id=$1 and released_at is null`,
      [fixture.containerId]
    )
    const sourceHostPort = Number(portRow.rows[0].host_port)
    const blockerContainer = `ctr_mig538_coolblock_${suffix}`
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name)
       values ($1,$2,$3,$4,$5)`,
      [blockerContainer, team, target, environment, blockerContainer]
    )
    await pool.query(
      `insert into plane_container_public_ports
         (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs, released_at, reusable_after)
       values ($1,$2,$3,'blocker',$4,$5::jsonb,now(),now()+interval '1 hour')`,
      [target, team, blockerContainer, sourceHostPort, JSON.stringify(['203.0.113.0/24'])]
    )

    const seeded = await seedMigration(fixture, target, 'cooldown-plan')
    expect(seeded.publicTcpPlan.ports).toEqual([
      {
        portName: 'db',
        sourceHostPort,
        targetHostPort: 20000,
        allowCidrs: ['203.0.113.0/24'],
      },
    ])
  })

  it('requires endpoint acknowledgement before refusing automatic cutover creation across a changed public address', async () => {
    const fixture = await makeContainer({ tcp: true, publicPort: true })
    const body = {
      targetCellId: target,
      callerKey: 'auto-endpoint',
      cutoverMode: 'automatic' as const,
    }
    const refused = await call('POST', `${fixture.path}/migrations`, body)
    expect(refused.status).toBe(400)
    expect(refused.body.error.code).toBe('OF_CONFIRMATION_REQUIRED')
    const count = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [fixture.containerId]
    )
    expect(count.rows[0].n).toBe(0)

    const accepted = await call('POST', `${fixture.path}/migrations`, {
      ...body,
      acknowledgeEndpointChange: true,
    })
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201)
    expect(accepted.body.data.migration.state).toBe('planned')
    const afterAcknowledgement = await pool.query(
      'select count(*)::int as n from plane_container_migrations where container_id=$1',
      [fixture.containerId]
    )
    expect(afterAcknowledgement.rows[0].n).toBe(1)
  })

  it('requests rollback once, scopes reads to the container, and rejects repeats', async () => {
    const fixture = await makeContainer()
    const other = await makeContainer()
    const seeded = await seedMigration(fixture, target, 'rb-1')
    const migrationId = seeded.migrationId

    const missing = await call('POST', `${fixture.path}/migrations/mig_nope/rollback`, {})
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_CONTAINER_MIGRATION_NOT_FOUND')

    const crossContainer = await call('GET', `${other.path}/migrations/${migrationId}`)
    expect(crossContainer.status).toBe(404)
    expect(crossContainer.body.error.code).toBe('OF_CONTAINER_MIGRATION_NOT_FOUND')

    const rolled = await call('POST', `${fixture.path}/migrations/${migrationId}/rollback`, {
      reason: 'operator aborted',
    })
    expect(rolled.status).toBe(200)
    expect(rolled.body.data.migration).toMatchObject({
      state: 'rolling-back',
      rollbackOriginState: 'planned',
    })

    const again = await call('POST', `${fixture.path}/migrations/${migrationId}/rollback`, {})
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('OF_CONTAINER_MIGRATION_INVALID_TRANSITION')
  })

  it('confirms cutover only with the current endpoint-diff digest and acknowledgement', async () => {
    const fixture = await makeContainer({ tcp: true, publicPort: true })
    const seeded = await seedMigration(fixture, target, 'cut-1')
    const migrationId = seeded.migrationId
    const digest = containerMigrationInputHash({
      targetCellId: target,
      publicTcpPlan: seeded.publicTcpPlan,
    })

    await pool.query(
      `insert into plane_container_migration_steps
         (migration_id, step_key, attempt, input_hash, input, status, idempotency_key, output, created_at, started_at, finished_at)
       values ($1,'planned',1,$2,'{}'::jsonb,'DONE',$3,'{"ok":true}'::jsonb,now(),now(),now())`,
      [migrationId, 'a'.repeat(64), `${migrationId}:planned:1`]
    )

    const wrong = await call('POST', `${fixture.path}/migrations/${migrationId}/confirm-cutover`, {
      endpointDiffDigest: 'f'.repeat(64),
      acknowledgeEndpointChange: true,
    })
    expect(wrong.status).toBe(409)
    expect(wrong.body.error.code).toBe('OF_CONTAINER_MIGRATION_CONFIRMATION_MISMATCH')

    await advanceTo(fixture, migrationId, [
      'quiescing',
      'moving-data',
      'deploying',
      'verifying',
      'awaiting-cutover',
    ])

    const unacknowledged = await call(
      'POST',
      `${fixture.path}/migrations/${migrationId}/confirm-cutover`,
      { endpointDiffDigest: digest }
    )
    expect(unacknowledged.status).toBe(400)
    expect(unacknowledged.body.error.code).toBe('OF_CONFIRMATION_REQUIRED')

    const confirmed = await call(
      'POST',
      `${fixture.path}/migrations/${migrationId}/confirm-cutover`,
      { endpointDiffDigest: digest, acknowledgeEndpointChange: true }
    )
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.data.migration).toMatchObject({
      state: 'cutover',
      confirmationDigest: digest,
    })

    const read = await call('GET', `${fixture.path}/migrations/${migrationId}`)
    expect(read.body.data.migration.confirmationDigest).toBe(digest)
    expect(read.body.data.steps).toHaveLength(1)
    expect(read.body.data.steps[0]).toMatchObject({
      stepKey: 'planned',
      status: 'DONE',
      output: { ok: true },
    })

    const again = await call('POST', `${fixture.path}/migrations/${migrationId}/confirm-cutover`, {
      endpointDiffDigest: digest,
      acknowledgeEndpointChange: true,
    })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('OF_CONTAINER_MIGRATION_INVALID_TRANSITION')

    const rollback = await call('POST', `${fixture.path}/migrations/${migrationId}/rollback`, {})
    expect(rollback.status).toBe(409)
    expect(rollback.body.error.code).toBe('OF_CONTAINER_MIGRATION_INVALID_TRANSITION')
  })

  it('confirms cutover without an endpoint acknowledgement when nothing is exposed', async () => {
    const fixture = await makeContainer()
    const seeded = await seedMigration(fixture, target, 'cut-2')
    const migrationId = seeded.migrationId
    await advanceTo(fixture, migrationId, [
      'quiescing',
      'moving-data',
      'deploying',
      'verifying',
      'awaiting-cutover',
    ])
    const confirmed = await call(
      'POST',
      `${fixture.path}/migrations/${migrationId}/confirm-cutover`,
      {
        endpointDiffDigest: containerMigrationInputHash({
          targetCellId: target,
          publicTcpPlan: seeded.publicTcpPlan,
        }),
      }
    )
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.data.migration.state).toBe('cutover')
  })
})
