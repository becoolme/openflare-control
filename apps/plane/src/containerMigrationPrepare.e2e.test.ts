/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Target-preparation executor for cross-cell container migration, plus its
 * wiring into source quiesce and staged restore. The test drives the real
 * executors against PostgreSQL and simulates only cell-side evidence:
 * prepare operation acknowledgements, desired-state acknowledgements, runner
 * status pushes and backup upload metadata.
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
import { driveContainerMigrationOnce } from './containerMigrationDriver.js'
import { createPostgresContainerMigrationStore } from './containerMigrationStore.js'
import { createContainerMigrationPrepareExecutors } from './containerMigrationPrepare.js'
import { createContainerMigrationQuiesceExecutors } from './containerMigrationQuiesce.js'
import { createContainerMigrationDataMoveExecutors } from './containerMigrationDataMove.js'
import { createContainerMigrationTargetExecutors } from './containerMigrationTarget.js'
import { createContainerMigrationCutoverExecutors } from './containerMigrationCutover.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-migration-prepare-e2e-token'
const DIGEST_HEX = 'e'.repeat(64)
const DIGEST = `sha256:${DIGEST_HEX}`
const RECIPIENT = 'age1' + 'q'.repeat(58)
const EPHEMERAL_RECIPIENT = 'age1' + 'z'.repeat(58)
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('container migration target preparation e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let store: ReturnType<typeof createPlaneStore>
  let signing: SnapshotSigningContext
  let migrationStore: ReturnType<typeof createPostgresContainerMigrationStore>
  let executors: ReturnType<typeof createContainerMigrationPrepareExecutors> &
    ReturnType<typeof createContainerMigrationQuiesceExecutors> &
    ReturnType<typeof createContainerMigrationDataMoveExecutors> &
    ReturnType<typeof createContainerMigrationTargetExecutors> &
    ReturnType<typeof createContainerMigrationCutoverExecutors>
  const cipher = createSecretsCipher('migration-prepare-secrets-key-00001')
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const team = `migprep-team-${suffix}`
  const source = `migprep-src-${suffix}`
  const target = `migprep-tgt-${suffix}`
  const destinationId = `migprep-dest-${suffix}`

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  async function drive(migrationId: string) {
    return driveContainerMigrationOnce(migrationStore, migrationId, executors, {
      retryBackoffMs: 0,
    })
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

  async function pushRuntime(
    cellId: string,
    containerId: string,
    deploymentId: string,
    opts: { stopped?: boolean } = {}
  ) {
    const observedAtMs = Date.now()
    const pushed = await call('POST', `/api/internal/clusters/${cellId}/of/containers/status`, {
      observedAtMs,
      revision: Number((await latestPublication(cellId)).revision),
      containers: [
        {
          tenantId: team,
          containerId,
          deploymentId,
          desiredReplicas: opts.stopped ? 0 : 1,
          readyReplicas: opts.stopped ? 0 : 1,
          ...(opts.stopped ? { stopped: true } : {}),
          instances: opts.stopped
            ? []
            : [{ id: `${containerId}-0`, deploymentId, state: 'ready', restarts: 0 }],
        },
      ],
    })
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200)
    expect(pushed.body.data.accepted).toBe(1)
  }

  async function ackOp(
    op: { seq: number | string },
    status: 'DONE' | 'FAILED',
    body: Record<string, unknown>,
    cell = target
  ) {
    const ack = await call('POST', `/api/internal/clusters/${cell}/of/cell-ops/ack`, {
      acks: [{ seq: Number(op.seq), status, ...body }],
    })
    expect(ack.status, JSON.stringify(ack.body)).toBe(200)
    return ack.body.data as { acked: number; malformed: number }
  }

  async function prepareOps(migrationId: string) {
    const { rows } = await pool.query(
      `select o.id, o.seq, o.status, o.cell_id, o.resource_key, o.kind, o.payload, o.error
         from plane_cell_ops o
        where o.kind='CONTAINER_MIGRATION_PREPARE' and o.payload->>'migrationId'=$1
        order by o.seq`,
      [migrationId]
    )
    return rows as any[]
  }

  async function createFixture(
    name: string,
    opts: { volumes?: boolean; cutoverMode?: 'manual' | 'automatic' } = {}
  ) {
    const created = await call('POST', `/api/v1/cells/${source}/teams/${team}/containers`, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
      env: [{ name: 'MODE', value: 'prod' }],
      secrets: [{ name: 'DB_PASSWORD', value: 'prepare-secret-value-0001', asFile: true }],
      volumes: opts.volumes === false ? [] : [{ name: 'data', mountPath: '/data', sizeGb: 1 }],
      healthCheck: { kind: 'http', portName: 'http', path: '/healthz' },
      autoDomain: true,
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const container = created.body.data.container
    await pushRuntime(
      source,
      container.containerId as string,
      container.activeDeploymentId as string
    )
    const containerPath = `/api/v1/cells/${source}/teams/${team}/containers/${name}`
    const migration = await call('POST', `${containerPath}/migrations`, {
      targetCellId: target,
      callerKey: `${name}-migration`,
      ...(opts.cutoverMode === undefined ? {} : { cutoverMode: opts.cutoverMode }),
    })
    expect(migration.status, JSON.stringify(migration.body)).toBe(201)
    return {
      name,
      containerPath,
      containerId: container.containerId as string,
      deploymentId: container.activeDeploymentId as string,
      migrationId: migration.body.data.migration.migrationId as string,
    }
  }

  async function startPrepare(fixture: { migrationId: string }) {
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      state: 'planned',
      stepKey: 'planned',
    })
    const ops = await prepareOps(fixture.migrationId)
    expect(ops).toHaveLength(1)
    return ops[0]
  }

  async function volumesFor(containerId: string) {
    const { rows } = await pool.query(
      'select volume_id, name from plane_container_volumes where container_id=$1 order by name',
      [containerId]
    )
    return rows as { volume_id: string; name: string }[]
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey('migration-prepare-signing-secret-0001')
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
      backupAgeRecipients: [RECIPIENT],
      resolveImageDigest: async (image) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${DIGEST}`,
    })
    for (const cellId of [source, target]) {
      await pool.query(
        `insert into plane_cells (cell_id, cluster_id, capabilities)
         values ($1,$1,$2::jsonb) on conflict (cell_id) do nothing`,
        [
          cellId,
          JSON.stringify({
            standaloneContainers: true,
            containerMigrationPrepare: true,
            containerTcpPorts: true,
            containerExec: true,
            containerStoppedState: true,
            containerVolumeBackup: true,
            containerStoppedVolumeArchive: true,
            containerVolumeRestore: true,
          }),
        ]
      )
      await pool.query(
        `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
           on conflict (cell_id) do update set token_hash=excluded.token_hash`,
        [cellId, sha256(TOKEN)]
      )
    }
    await pool.query(
      'insert into plane_cell_endpoints (cell_id, endpoints) values ($1,$2::jsonb) on conflict do nothing',
      [target, JSON.stringify(['192.0.2.30:443'])]
    )
    await pool.query(
      `insert into plane_backup_destinations
         (id, name, endpoint, bucket, access_key, secret_key, region)
       values ($1,$1,'https://s3.example.test','migprep','key',$2,'auto')
       on conflict (id) do nothing`,
      [
        destinationId,
        cipher.encrypt(
          'migration-prepare-s3-secret',
          secretContexts.backupDestinationSecretKey(destinationId)
        ),
      ]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    migrationStore = createPostgresContainerMigrationStore(pool)
    const deps = {
      pool,
      store,
      secrets: cipher,
      signing,
      backupAgeRecipients: [RECIPIENT],
    }
    executors = {
      ...createContainerMigrationPrepareExecutors(deps),
      ...createContainerMigrationQuiesceExecutors(deps),
      ...createContainerMigrationDataMoveExecutors(deps),
      ...createContainerMigrationTargetExecutors(deps),
      ...createContainerMigrationCutoverExecutors(deps),
    }
  }, 60_000)

  afterAll(async () => {
    // The destination list is global state that other e2e suites assert on.
    await pool
      .query('delete from plane_backup_destinations where id=$1', [destinationId])
      .catch(() => undefined)
    await pool.end()
  })

  it('prepares the target image and recipient without touching the source', async () => {
    const fixture = await createFixture(`prep${suffix}`, { volumes: false })
    const op = await startPrepare(fixture)
    expect(op).toMatchObject({
      status: 'PENDING',
      cell_id: target,
      resource_key: fixture.containerId,
      kind: 'CONTAINER_MIGRATION_PREPARE',
    })
    expect(op.payload).toMatchObject({
      migrationId: fixture.migrationId,
      tenant: team,
      containerId: fixture.containerId,
      image: `ghcr.io/acme/api@${DIGEST}`,
      imageDigest: DIGEST_HEX,
      volumes: [],
    })
    // The private key material never exists in the plane payload.
    expect(JSON.stringify(op.payload)).not.toContain('AGE-SECRET')
    expect(op.payload).not.toHaveProperty('privateKey')

    const ack = await ackOp(op, 'DONE', {
      result: {
        migrationId: fixture.migrationId,
        containerId: fixture.containerId,
        imageDigest: DIGEST_HEX,
        imagePulled: true,
        ready: true,
        recipientPublicKey: EPHEMERAL_RECIPIENT,
        volumes: [],
      },
    })
    expect(ack).toEqual({ acked: 1, malformed: 0 })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'planned',
      to: 'quiescing',
    })
    const { rows } = await pool.query(
      'select recipient_public_key, state from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(rows[0]).toEqual({
      recipient_public_key: EPHEMERAL_RECIPIENT,
      state: 'quiescing',
    })
    const container = await pool.query(
      'select status from plane_containers where container_id=$1',
      [fixture.containerId]
    )
    expect(container.rows[0].status).toBe('ACTIVE')
    const steps = await pool.query(
      `select status, output from plane_container_migration_steps
        where migration_id=$1 and step_key='planned'`,
      [fixture.migrationId]
    )
    expect(steps.rows[0]).toMatchObject({
      status: 'DONE',
      output: {
        migrationId: fixture.migrationId,
        targetCellId: target,
        imageDigest: DIGEST_HEX,
        ready: true,
        imagePulled: true,
        recipientPublicKey: EPHEMERAL_RECIPIENT,
      },
    })
  })

  it('migrates a container without volumes after preparing the target image first', async () => {
    const fixture = await createFixture(`flow${suffix}`, {
      volumes: false,
      cutoverMode: 'automatic',
    })
    const op = await startPrepare(fixture)
    expect(
      await ackOp(op, 'DONE', {
        result: {
          migrationId: fixture.migrationId,
          containerId: fixture.containerId,
          imageDigest: DIGEST_HEX,
          imagePulled: true,
          ready: true,
          recipientPublicKey: EPHEMERAL_RECIPIENT,
          volumes: [],
        },
      })
    ).toEqual({ acked: 1, malformed: 0 })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'planned',
      to: 'quiescing',
    })
    const prepareId = op.id as string
    const prepareTime = (
      await pool.query('select created_at from plane_cell_ops where id=$1', [prepareId])
    ).rows[0].created_at as Date

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })
    const quiescePublication = await latestPublication(source)
    expect(quiescePublication.cause).toContain(
      `CONTAINER_MIGRATION_QUIESCE:${fixture.migrationId}:`
    )
    const quiesceTime = (
      await pool.query(
        'select issued_at from plane_publications where cell_id=$1 and revision=$2',
        [source, quiescePublication.revision]
      )
    ).rows[0].issued_at as Date
    expect(prepareTime.getTime()).toBeLessThanOrEqual(quiesceTime.getTime())
    await ackPublication(source, quiescePublication)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })
    await pushRuntime(source, fixture.containerId, fixture.deploymentId, { stopped: true })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'quiescing',
      to: 'moving-data',
    })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'moving-data',
      to: 'deploying',
    })

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      state: 'deploying',
    })
    const deployPublication = await latestPublication(target)
    expect(deployPublication.cause).toContain(`CONTAINER_MIGRATION_DEPLOY:${fixture.migrationId}:`)
    await ackPublication(target, deployPublication)
    await pushRuntime(target, fixture.containerId, fixture.deploymentId)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'deploying',
      to: 'verifying',
    })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'verifying',
      to: 'awaiting-cutover',
    })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'awaiting-cutover',
      to: 'cutover',
    })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      state: 'cutover',
    })
    const cutoverPublication = await latestPublication(target)
    expect(cutoverPublication.cause).toContain(
      `CONTAINER_MIGRATION_CUTOVER:${fixture.migrationId}:`
    )
    await ackPublication(target, cutoverPublication)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'cutover',
      to: 'done',
    })
    const container = await pool.query(
      'select cluster_id, status from plane_containers where container_id=$1',
      [fixture.containerId]
    )
    expect(container.rows[0]).toEqual({ cluster_id: target, status: 'ACTIVE' })
  })

  it('reuses the same prepare op after a crash and rejects mismatched acknowledgements', async () => {
    const fixture = await createFixture(`crash${suffix}`, { volumes: false })
    const op = await startPrepare(fixture)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      state: 'planned',
      stepKey: 'planned',
    })
    expect(await prepareOps(fixture.migrationId)).toHaveLength(1)

    const mismatched = await ackOp(op, 'DONE', {
      result: {
        migrationId: fixture.migrationId,
        containerId: fixture.containerId,
        imageDigest: 'f'.repeat(64),
        imagePulled: true,
        ready: true,
        recipientPublicKey: EPHEMERAL_RECIPIENT,
        volumes: [],
      },
    })
    expect(mismatched).toEqual({ acked: 0, malformed: 1 })
    const stillPending = await pool.query('select status from plane_cell_ops where id=$1', [op.id])
    expect(stillPending.rows[0].status).toBe('PENDING')

    const ack = await ackOp(op, 'DONE', {
      result: {
        migrationId: fixture.migrationId,
        containerId: fixture.containerId,
        imageDigest: DIGEST,
        imagePulled: true,
        ready: true,
        recipientPublicKey: EPHEMERAL_RECIPIENT,
      },
    })
    expect(ack).toEqual({ acked: 1, malformed: 0 })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'planned',
      to: 'quiescing',
    })
  })

  it('uses the ephemeral recipient for the stopped-volume backup and staged restore', async () => {
    const fixture = await createFixture(`volume${suffix}`)
    const volumes = await volumesFor(fixture.containerId)
    expect(volumes).toHaveLength(1)
    const volume = volumes[0]!
    const op = await startPrepare(fixture)
    expect(op.payload.volumes).toEqual([{ volumeId: volume.volume_id, name: volume.name }])
    expect(
      await ackOp(op, 'DONE', {
        result: {
          migrationId: fixture.migrationId,
          containerId: fixture.containerId,
          imageDigest: DIGEST_HEX,
          imagePulled: true,
          ready: true,
          recipientPublicKey: EPHEMERAL_RECIPIENT,
          volumes: [{ volumeId: volume.volume_id, state: 'absent' }],
        },
      })
    ).toEqual({ acked: 1, malformed: 0 })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'planned',
      to: 'quiescing',
    })

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })
    const stoppedPublication = await latestPublication(source)
    await ackPublication(source, stoppedPublication)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })
    await pushRuntime(source, fixture.containerId, fixture.deploymentId, { stopped: true })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })

    const backupOps = await pool.query(
      `select id, payload from plane_cell_ops
        where cell_id=$1 and kind='CONTAINER_VOLUME_BACKUP' and resource_key=$2`,
      [source, volume.volume_id]
    )
    expect(backupOps.rows).toHaveLength(1)
    expect(backupOps.rows[0].payload.recipients).toEqual([RECIPIENT, EPHEMERAL_RECIPIENT])

    const backups = await pool.query(
      `select id from plane_volume_backups
        where kind='migration' and container_id=$1 order by id`,
      [fixture.containerId]
    )
    expect(backups.rows).toHaveLength(1)
    await pool.query(
      `update plane_volume_backups
          set status='DONE', object_key=$2, bytes=$3, sha256=$4,
              upload_completed_at=now(), finished_at=now(), stopped_container=false
        where id=$1`,
      [
        backups.rows[0].id,
        `migrations/${fixture.migrationId}/${backups.rows[0].id}.tar.zst.age`,
        1024,
        sha256(`${fixture.migrationId}:${backups.rows[0].id}`),
      ]
    )
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'quiescing',
      to: 'moving-data',
    })

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'moving-data',
    })
    const restores = await pool.query(
      'select recipient_public_key, status from plane_volume_restores where migration_id=$1',
      [fixture.migrationId]
    )
    expect(restores.rows).toEqual([
      { recipient_public_key: EPHEMERAL_RECIPIENT, status: 'PREPARE_PENDING' },
    ])
  })

  it('records a target-volume conflict without stopping the source and permits rollback', async () => {
    const fixture = await createFixture(`conflict${suffix}`)
    const volumes = await volumesFor(fixture.containerId)
    const volume = volumes[0]!
    const op = await startPrepare(fixture)
    expect(
      await ackOp(op, 'DONE', {
        result: {
          migrationId: fixture.migrationId,
          containerId: fixture.containerId,
          imageDigest: DIGEST_HEX,
          imagePulled: true,
          ready: true,
          recipientPublicKey: EPHEMERAL_RECIPIENT,
          volumes: [
            {
              volumeId: volume.volume_id,
              state: 'non-empty',
              safe: true,
              evidence: 'files-present',
            },
          ],
        },
      })
    ).toEqual({ acked: 1, malformed: 0 })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'conflict',
      state: 'planned',
      stepKey: 'planned',
      code: 'MIGRATION_TARGET_VOLUME_CONFLICT',
    })
    const container = await pool.query(
      'select status from plane_containers where container_id=$1',
      [fixture.containerId]
    )
    expect(container.rows[0].status).toBe('ACTIVE')
    const migration = await pool.query(
      'select state, recipient_public_key from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(migration.rows[0]).toEqual({ state: 'planned', recipient_public_key: null })
    const publication = await pool.query(
      `select count(*)::int as n from plane_publications where cell_id=$1 and cause like $2`,
      [source, `CONTAINER_MIGRATION_QUIESCE:${fixture.migrationId}:%`]
    )
    expect(publication.rows[0].n).toBe(0)

    const rollback = await call(
      'POST',
      `${fixture.containerPath}/migrations/${fixture.migrationId}/rollback`,
      {}
    )
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
    expect(rollback.body.data.migration.state).toBe('rolling-back')
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    await ackPublication(source, await latestPublication(source))
    await pushRuntime(source, fixture.containerId, fixture.deploymentId)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'rolling-back',
      to: 'rolled-back',
    })
    const afterRollback = await pool.query(
      `select c.status, c.cluster_id, r.desired_replicas, r.ready_replicas, r.stopped
         from plane_containers c
         join plane_container_runtime r
           on r.container_id=c.container_id and r.cluster_id=c.cluster_id
        where c.container_id=$1`,
      [fixture.containerId]
    )
    expect(afterRollback.rows[0]).toEqual({
      status: 'ACTIVE',
      cluster_id: source,
      desired_replicas: 1,
      ready_replicas: 1,
      stopped: false,
    })
  })

  it('rolls back on its own when the target rejects preparation for good', async () => {
    const fixture = await createFixture(`invalid${suffix}`, { volumes: false })
    const op = await startPrepare(fixture)
    expect(await ackOp(op, 'FAILED', { error: 'E_PREPARE_INVALID: unknown field' })).toEqual({
      acked: 1,
      malformed: 0,
    })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'failed',
      state: 'rolling-back',
      stepKey: 'planned',
      retryable: false,
      rollback: true,
    })
    const migration = await pool.query(
      'select state, error_code from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(migration.rows[0]).toEqual({
      state: 'rolling-back',
      error_code: 'MIGRATION_PREPARE_INVALID',
    })
  })

  it('retries a failed preparation, then rolls back after the last attempt', async () => {
    const fixture = await createFixture(`pullfail${suffix}`, { volumes: false })
    for (let attempt = 1; attempt <= 3; attempt++) {
      const op =
        attempt === 1
          ? await startPrepare(fixture)
          : await (async () => {
              expect(await drive(fixture.migrationId)).toMatchObject({
                kind: 'pending',
                state: 'planned',
                attempt,
              })
              const ops = await prepareOps(fixture.migrationId)
              expect(ops).toHaveLength(attempt)
              return ops[attempt - 1]
            })()
      expect(await ackOp(op, 'FAILED', { error: 'E_IMAGE_PULL: registry unavailable' })).toEqual({
        acked: 1,
        malformed: 0,
      })
      const outcome = await drive(fixture.migrationId)
      if (attempt < 3) {
        expect(outcome).toMatchObject({ kind: 'failed', state: 'planned', retryable: true })
        expect(outcome).not.toHaveProperty('rollback')
      } else {
        expect(outcome).toMatchObject({ kind: 'failed', state: 'rolling-back', rollback: true })
      }
    }
  })

  it('expires a pending preparation op when the migration rolls back', async () => {
    const fixture = await createFixture(`cancel${suffix}`, { volumes: false })
    const op = await startPrepare(fixture)
    const rollback = await call(
      'POST',
      `${fixture.containerPath}/migrations/${fixture.migrationId}/rollback`,
      {}
    )
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      state: 'rolling-back',
      stepKey: 'rolling-back',
    })
    const status = await pool.query('select status from plane_cell_ops where id=$1', [op.id])
    expect(status.rows[0].status).toBe('EXPIRED')
    await ackPublication(source, await latestPublication(source))
    await pushRuntime(source, fixture.containerId, fixture.deploymentId)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'rolling-back',
      to: 'rolled-back',
    })
  })

  it('retries a transient prepare failure and expires a pending prepare op', async () => {
    const fixture = await createFixture(`retry${suffix}`, { volumes: false })
    const op = await startPrepare(fixture)
    expect(
      await ackOp(op, 'FAILED', {
        error: 'E_MIGRATION_PREPARE_IMAGE_PULL: registry credential missing',
      })
    ).toEqual({ acked: 1, malformed: 0 })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'failed',
      state: 'planned',
      stepKey: 'planned',
      retryable: true,
    })
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      state: 'planned',
      stepKey: 'planned',
    })
    const ops = await prepareOps(fixture.migrationId)
    expect(ops).toHaveLength(2)
    expect(ops[1]!.id).not.toBe(ops[0]!.id)

    await pool.query("update plane_cell_ops set expires_at=now()-interval '1 second' where id=$1", [
      ops[1]!.id,
    ])
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'failed',
      state: 'planned',
      stepKey: 'planned',
      retryable: true,
    })
    const expired = await pool.query('select status from plane_cell_ops where id=$1', [ops[1]!.id])
    expect(expired.rows[0].status).toBe('EXPIRED')
  })
})
