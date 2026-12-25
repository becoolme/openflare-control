/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Quiesce executor for cross-cell container migration. The test drives the
 * real executor against PostgreSQL and simulates only cell-side evidence:
 * desired-state acknowledgements, runner status pushes and the final upload
 * metadata a cell reports for a volume backup.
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
import { seedExistingContainerMigrationForTest } from './containerMigrationTestUtils.js'
import {
  createContainerMigrationCutoverExecutors,
  MIGRATION_ROLLBACK_SUPERSEDED_ERROR,
} from './containerMigrationCutover.js'
import { createContainerMigrationQuiesceExecutors } from './containerMigrationQuiesce.js'
import { createContainerMigrationTargetExecutors } from './containerMigrationTarget.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-migration-quiesce-e2e-token'
const DIGEST_HEX = 'c'.repeat(64)
const DIGEST = `sha256:${DIGEST_HEX}`
const RECIPIENT = 'age1' + 'q'.repeat(58)
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('container migration quiesce e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let store: ReturnType<typeof createPlaneStore>
  let signing: SnapshotSigningContext
  let migrationStore: ReturnType<typeof createPostgresContainerMigrationStore>
  let executors: ReturnType<typeof createContainerMigrationQuiesceExecutors> &
    ReturnType<typeof createContainerMigrationCutoverExecutors> &
    ReturnType<typeof createContainerMigrationTargetExecutors>
  const cipher = createSecretsCipher('migration-quiesce-secrets-key-0001')
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const team = `migq-team-${suffix}`
  const source = `migq-src-${suffix}`
  const target = `migq-tgt-${suffix}`
  const destinationId = `migq-dest-${suffix}`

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

  async function advanceToQuiescing(migrationId: string) {
    await pool.query(
      `update plane_container_migrations set state='quiescing' where migration_id=$1`,
      [migrationId]
    )
  }

  async function publicationByCausePrefix(cellId: string, prefix: string) {
    const { rows } = await pool.query(
      `select revision, payload_digest, ack_status, cause, envelope
         from plane_publications where cell_id=$1 and cause like $2 order by revision desc`,
      [cellId, `${prefix}%`]
    )
    return rows as any[]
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

  const disabledDestinationId = `migq-ddest-${suffix}`

  async function createFixture(name: string, opts: { volumes?: boolean } = {}) {
    const created = await call('POST', `/api/v1/cells/${source}/teams/${team}/containers`, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
      env: [{ name: 'MODE', value: 'prod' }],
      secrets: [{ name: 'DB_PASSWORD', value: 'quiesce-secret-value-0001', asFile: true }],
      volumes:
        opts.volumes === false
          ? []
          : [
              { name: 'data', mountPath: '/data', sizeGb: 1 },
              { name: 'cache', mountPath: '/cache', sizeGb: 1 },
            ],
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
    const migration = await seedExistingContainerMigrationForTest(pool, cipher, {
      containerId: container.containerId as string,
      deploymentId: container.activeDeploymentId as string,
      sourceCellId: source,
      targetCellId: target,
      callerKey: `${name}-migration`,
    })
    return {
      name,
      containerId: container.containerId as string,
      deploymentId: container.activeDeploymentId as string,
      migrationId: migration.migrationId,
    }
  }

  async function quiesceUntilBackupsAreMinted(fixture: {
    containerId: string
    deploymentId: string
    migrationId: string
  }) {
    await advanceToQuiescing(fixture.migrationId)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })
    const [publication] = await publicationByCausePrefix(
      source,
      `CONTAINER_MIGRATION_QUIESCE:${fixture.migrationId}:`
    )
    expect(publication).toBeTruthy()
    await ackPublication(source, publication)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })
    await pushRuntime(source, fixture.containerId, fixture.deploymentId, { stopped: true })
    const minted = await drive(fixture.migrationId)
    expect(minted).toMatchObject({ kind: 'pending', stepKey: 'quiescing' })
    return publication
  }

  async function migrationBackups(migrationId: string) {
    const { rows } = await pool.query(
      `select id, volume_id, status, error, op_id, protected, protected_by
         from plane_volume_backups
        where kind='migration'
          and container_id=(select container_id from plane_container_migrations where migration_id=$1)
        order by volume_id`,
      [migrationId]
    )
    return rows as any[]
  }

  async function completeBackups(migrationId: string) {
    const backups = await migrationBackups(migrationId)
    for (const [index, backup] of backups.entries()) {
      await pool.query(
        `update plane_volume_backups
            set status='DONE', object_key=$2, bytes=$3, sha256=$4,
                upload_completed_at=now(), finished_at=now(), stopped_container=false
          where id=$1`,
        [
          backup.id,
          `migrations/${migrationId}/${backup.id}.tar.zst.age`,
          1024 * (index + 1),
          sha256(`${migrationId}:${backup.id}`),
        ]
      )
    }
    return backups
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey('migration-quiesce-signing-secret-01')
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
       values ($1,$1,'https://s3.example.test','migq','key',$2,'auto')
       on conflict (id) do nothing`,
      [
        destinationId,
        cipher.encrypt(
          'migration-quiesce-s3-secret',
          secretContexts.backupDestinationSecretKey(destinationId)
        ),
      ]
    )
    await pool.query(
      `insert into plane_backup_destinations
         (id, name, endpoint, bucket, access_key, secret_key, region, enabled)
       values ($1,$1,'https://s3.example.test','migq','key',$2,'auto',false)
       on conflict (id) do nothing`,
      [
        disabledDestinationId,
        cipher.encrypt(
          'migration-quiesce-s3-secret',
          secretContexts.backupDestinationSecretKey(disabledDestinationId)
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
      ...createContainerMigrationQuiesceExecutors(deps),
      ...createContainerMigrationTargetExecutors(deps),
      ...createContainerMigrationCutoverExecutors(deps),
    }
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

  it('refuses to stop the source when stopped-volume archive is not reported', async () => {
    const fixture = await createFixture(`qcap${suffix}`)
    await advanceToQuiescing(fixture.migrationId)
    await pool.query(
      `update plane_cells set capabilities=capabilities - 'containerStoppedVolumeArchive'
        where cell_id=$1`,
      [source]
    )
    try {
      const refused = await drive(fixture.migrationId)
      expect(refused).toMatchObject({
        kind: 'conflict',
        state: 'quiescing',
        stepKey: 'quiescing',
        code: 'MIGRATION_SOURCE_INCAPABLE',
      })
      expect(
        (
          await pool.query('select status from plane_containers where container_id=$1', [
            fixture.containerId,
          ])
        ).rows[0].status
      ).toBe('ACTIVE')
      expect(
        await publicationByCausePrefix(
          source,
          `CONTAINER_MIGRATION_QUIESCE:${fixture.migrationId}:`
        )
      ).toHaveLength(0)
      expect(await migrationBackups(fixture.migrationId)).toHaveLength(0)
    } finally {
      await pool.query(
        `update plane_cells set capabilities=capabilities || '{"containerStoppedVolumeArchive":true}'::jsonb
          where cell_id=$1`,
        [source]
      )
    }
  })

  async function expectSourceUntouched(fixture: { containerId: string; migrationId: string }) {
    expect(
      (
        await pool.query('select status from plane_containers where container_id=$1', [
          fixture.containerId,
        ])
      ).rows[0].status
    ).toBe('ACTIVE')
    expect(
      await publicationByCausePrefix(source, `CONTAINER_MIGRATION_QUIESCE:${fixture.migrationId}:`)
    ).toHaveLength(0)
    expect(await migrationBackups(fixture.migrationId)).toHaveLength(0)
    const volumeRows = await pool.query(
      'select 1 from plane_container_migration_volumes where migration_id=$1',
      [fixture.migrationId]
    )
    expect(volumeRows.rows).toHaveLength(0)
  }

  it('refuses to stop the source when the target lacks the restore capability', async () => {
    const fixture = await createFixture(`qnorestore${suffix}`)
    await advanceToQuiescing(fixture.migrationId)
    await pool.query(
      `update plane_cells set capabilities=capabilities - 'containerVolumeRestore'
        where cell_id=$1`,
      [target]
    )
    try {
      const refused = await drive(fixture.migrationId)
      expect(refused).toMatchObject({
        kind: 'conflict',
        state: 'quiescing',
        stepKey: 'quiescing',
        code: 'MIGRATION_TARGET_INCAPABLE',
      })
      await expectSourceUntouched(fixture)
    } finally {
      await pool.query(
        `update plane_cells set capabilities=capabilities || '{"containerVolumeRestore":true}'::jsonb
          where cell_id=$1`,
        [target]
      )
    }
  })

  it('refuses to stop the source without an enabled backup destination', async () => {
    const fixture = await createFixture(`qnodest${suffix}`)
    await advanceToQuiescing(fixture.migrationId)
    const volumes = await pool.query(
      'select volume_id from plane_container_volumes where container_id=$1',
      [fixture.containerId]
    )
    expect(volumes.rows).toHaveLength(2)
    for (const volume of volumes.rows) {
      await pool.query(
        `insert into plane_volume_backup_policies (volume_id, interval_hours, destination_id, updated_by)
         values ($1,24,$2,'migration-test')`,
        [volume.volume_id, disabledDestinationId]
      )
    }
    try {
      const refused = await drive(fixture.migrationId)
      expect(refused).toMatchObject({
        kind: 'conflict',
        state: 'quiescing',
        stepKey: 'quiescing',
        code: 'MIGRATION_BACKUP_DESTINATION_UNSUPPORTED',
      })
      await expectSourceUntouched(fixture)
    } finally {
      await pool.query(
        'delete from plane_volume_backup_policies where volume_id = any($1::text[])',
        [volumes.rows.map((volume: any) => volume.volume_id)]
      )
    }
  })

  it('refuses to stop the source without backup encryption configuration', async () => {
    const fixture = await createFixture(`qnoenc${suffix}`)
    await advanceToQuiescing(fixture.migrationId)
    const unencrypted = {
      ...executors,
      ...createContainerMigrationQuiesceExecutors({ pool, store, secrets: cipher, signing }),
    }
    const refused = await driveContainerMigrationOnce(
      migrationStore,
      fixture.migrationId,
      unencrypted,
      {
        retryBackoffMs: 0,
      }
    )
    expect(refused).toMatchObject({
      kind: 'conflict',
      state: 'quiescing',
      stepKey: 'quiescing',
      code: 'MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED',
    })
    await expectSourceUntouched(fixture)
  })

  it('refuses to stop the source when the restore recipient is not a valid age recipient', async () => {
    const fixture = await createFixture(`qbadrecipient${suffix}`)
    await advanceToQuiescing(fixture.migrationId)
    const badRecipient = {
      ...executors,
      ...createContainerMigrationQuiesceExecutors({
        pool,
        store,
        secrets: cipher,
        signing,
        backupAgeRecipients: [RECIPIENT],
        restoreRecipientPublicKey: 'not-an-age-recipient',
      }),
    }
    const refused = await driveContainerMigrationOnce(
      migrationStore,
      fixture.migrationId,
      badRecipient,
      { retryBackoffMs: 0 }
    )
    expect(refused).toMatchObject({
      kind: 'conflict',
      state: 'quiescing',
      stepKey: 'quiescing',
      code: 'MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED',
    })
    await expectSourceUntouched(fixture)
  })

  it('refuses to stop the source when the backup destination secret cannot be opened', async () => {
    const fixture = await createFixture(`qcorruptdest${suffix}`)
    await advanceToQuiescing(fixture.migrationId)
    const corruptDestinationId = `migq-baddest-${suffix}`
    await pool.query(
      `insert into plane_backup_destinations
         (id, name, endpoint, bucket, access_key, secret_key, region, enabled)
       values ($1,$1,'https://s3.example.test','migq','key','enc:v1:not-sealed','auto',true)`,
      [corruptDestinationId]
    )
    const volumes = await pool.query(
      'select volume_id from plane_container_volumes where container_id=$1',
      [fixture.containerId]
    )
    for (const volume of volumes.rows) {
      await pool.query(
        `insert into plane_volume_backup_policies (volume_id, interval_hours, destination_id, updated_by)
         values ($1,24,$2,'migration-test')`,
        [volume.volume_id, corruptDestinationId]
      )
    }
    try {
      const refused = await drive(fixture.migrationId)
      expect(refused).toMatchObject({
        kind: 'conflict',
        state: 'quiescing',
        stepKey: 'quiescing',
        code: 'MIGRATION_BACKUP_DESTINATION_UNSUPPORTED',
      })
      await expectSourceUntouched(fixture)
    } finally {
      await pool.query(
        'delete from plane_volume_backup_policies where volume_id = any($1::text[])',
        [volumes.rows.map((volume: any) => volume.volume_id)]
      )
      await pool.query('delete from plane_backup_destinations where id=$1', [corruptDestinationId])
    }
  })

  it('quiesces a container without volumes even when the restore capability and encryption configuration are absent', async () => {
    const fixture = await createFixture(`qnovol${suffix}`, { volumes: false })
    await advanceToQuiescing(fixture.migrationId)
    await pool.query(
      `update plane_cells set capabilities=capabilities - 'containerVolumeRestore'
        where cell_id=$1`,
      [target]
    )
    try {
      const unencrypted = {
        ...executors,
        ...createContainerMigrationQuiesceExecutors({ pool, store, secrets: cipher, signing }),
      }
      const driveBare = () =>
        driveContainerMigrationOnce(migrationStore, fixture.migrationId, unencrypted, {
          retryBackoffMs: 0,
        })
      expect(await driveBare()).toMatchObject({ kind: 'pending', stepKey: 'quiescing' })
      expect(
        (
          await pool.query('select status from plane_containers where container_id=$1', [
            fixture.containerId,
          ])
        ).rows[0].status
      ).toBe('STOPPED')
      const [publication] = await publicationByCausePrefix(
        source,
        `CONTAINER_MIGRATION_QUIESCE:${fixture.migrationId}:`
      )
      expect(publication).toBeTruthy()
      await ackPublication(source, publication)
      await pushRuntime(source, fixture.containerId, fixture.deploymentId, { stopped: true })
      expect(await driveBare()).toMatchObject({
        kind: 'advanced',
        from: 'quiescing',
        to: 'moving-data',
      })
    } finally {
      await pool.query(
        `update plane_cells set capabilities=capabilities || '{"containerVolumeRestore":true}'::jsonb
          where cell_id=$1`,
        [target]
      )
    }
  })

  it('stops the source, takes one protected final backup per volume and resumes without duplicates', async () => {
    const fixture = await createFixture(`qok${suffix}`)
    await advanceToQuiescing(fixture.migrationId)

    const first = await drive(fixture.migrationId)
    expect(first).toMatchObject({ kind: 'pending', stepKey: 'quiescing' })
    expect(
      (
        await pool.query('select status from plane_containers where container_id=$1', [
          fixture.containerId,
        ])
      ).rows[0].status
    ).toBe('STOPPED')
    const stoppedPublications = await publicationByCausePrefix(
      source,
      `CONTAINER_MIGRATION_QUIESCE:${fixture.migrationId}:`
    )
    expect(stoppedPublications).toHaveLength(1)
    const stoppedContainer = stoppedPublications[0].envelope.payload.tenants
      .find((tenant: any) => tenant.tenantId === team)
      .standaloneContainers.find((container: any) => container.containerId === fixture.containerId)
    expect(stoppedContainer).toMatchObject({ deploymentId: fixture.deploymentId, stopped: true })
    expect(stoppedContainer.publicTcp ?? []).toEqual([])

    // Resume before the ACK reuses the same attempt publication.
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })
    expect(
      await publicationByCausePrefix(source, `CONTAINER_MIGRATION_QUIESCE:${fixture.migrationId}:`)
    ).toHaveLength(1)

    await ackPublication(source, stoppedPublications[0])
    const waitingForRuntime = await drive(fixture.migrationId)
    expect(waitingForRuntime).toMatchObject({ kind: 'pending', stepKey: 'quiescing' })
    const runtimeStep = await pool.query(
      `select output from plane_container_migration_steps
        where migration_id=$1 and step_key='quiescing' order by attempt desc limit 1`,
      [fixture.migrationId]
    )
    expect(runtimeStep.rows[0].output).toMatchObject({ waiting: 'source-runtime' })

    await pushRuntime(source, fixture.containerId, fixture.deploymentId, { stopped: true })
    const minted = await drive(fixture.migrationId)
    expect(minted).toMatchObject({ kind: 'pending', stepKey: 'quiescing' })
    const backups = await migrationBackups(fixture.migrationId)
    expect(backups).toHaveLength(2)
    expect(backups.every((backup) => backup.status === 'PENDING')).toBe(true)
    const firstBackupIds = backups.map((backup) => backup.id).sort()

    // Resume while uploads are in flight reattaches to the same rows.
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })
    expect((await migrationBackups(fixture.migrationId)).map((backup) => backup.id).sort()).toEqual(
      firstBackupIds
    )

    await completeBackups(fixture.migrationId)
    const done = await drive(fixture.migrationId)
    expect(done).toMatchObject({
      kind: 'advanced',
      from: 'quiescing',
      to: 'moving-data',
    })
    const step = await pool.query(
      `select output, publication_cell_id, publication_revision
         from plane_container_migration_steps
        where migration_id=$1 and step_key='quiescing' order by attempt desc limit 1`,
      [fixture.migrationId]
    )
    const output = step.rows[0].output
    expect(step.rows[0].publication_cell_id).toBe(source)
    expect(step.rows[0].publication_revision).toBe(stoppedPublications[0].revision)
    expect(output).toMatchObject({
      stopped: true,
      quiesceMode: 'stop',
      consistency: 'stopped-writer',
    })
    expect(output.backups).toHaveLength(2)
    expect(output.backups.map((backup: any) => backup.backupId).sort()).toEqual(firstBackupIds)
    expect(output.backups.every((backup: any) => backup.status === 'DONE')).toBe(true)
    expect(output.backups.every((backup: any) => backup.protectionSetByMigration)).toBe(true)

    const completed = await migrationBackups(fixture.migrationId)
    expect(completed.every((backup) => backup.protected === true)).toBe(true)
    expect(
      completed.every(
        (backup) =>
          backup.protected_by === `system:container-migration-driver:${fixture.migrationId}`
      )
    ).toBe(true)
    const volumeRows = await pool.query(
      `select volume_id, backup_id, backup_status, backup_object_key, backup_bytes, backup_sha256,
              backup_protected_by_migration
         from plane_container_migration_volumes where migration_id=$1 order by volume_id`,
      [fixture.migrationId]
    )
    expect(volumeRows.rows).toHaveLength(2)
    expect(
      volumeRows.rows.every(
        (row) =>
          row.backup_status === 'DONE' &&
          row.backup_object_key !== null &&
          row.backup_bytes > 0 &&
          /^[0-9a-f]{64}$/.test(row.backup_sha256) &&
          row.backup_protected_by_migration === true
      )
    ).toBe(true)
    const protectedAudit = await pool.query(
      `select 1 from plane_audit_events
        where action='backup.volume.protect' and details->>'migrationId'=$1`,
      [fixture.migrationId]
    )
    expect(protectedAudit.rows).toHaveLength(2)

    // The target shadow must still render while the canonical row is stopped:
    // quiesce runs before target deploy, not after cutover.
    await pool.query(
      `update plane_container_migrations set state='deploying' where migration_id=$1`,
      [fixture.migrationId]
    )
    const deploying = await drive(fixture.migrationId)
    expect(deploying).toMatchObject({ kind: 'pending', stepKey: 'deploying' })
    const targetPublication = await latestPublication(target)
    const shadow = targetPublication.envelope.payload.tenants
      .find((tenant: any) => tenant.tenantId === team)
      .standaloneContainers.find((container: any) => container.containerId === fixture.containerId)
    expect(shadow).toMatchObject({ deploymentId: fixture.deploymentId })
    expect(shadow.stopped).toBeUndefined()
  })

  it('rollback supersedes in-flight migration backups before restarting the source', async () => {
    const fixture = await createFixture(`qrb${suffix}`)
    await quiesceUntilBackupsAreMinted(fixture)
    const backups = await migrationBackups(fixture.migrationId)
    expect(backups).toHaveLength(2)
    expect(backups.every((backup) => backup.status === 'PENDING')).toBe(true)
    for (const backup of backups) {
      await pool.query(
        `update plane_volume_backups
            set bytes=1024, sha256=$2, upload_completed_at=now()
          where id=$1`,
        [backup.id, sha256(`late-backup:${backup.id}`)]
      )
    }

    const rollback = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/rollback`,
      {}
    )
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
    expect(rollback.body.data.migration.rollbackOriginState).toBe('quiescing')

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    const expired = await migrationBackups(fixture.migrationId)
    expect(expired.every((backup) => backup.status === 'EXPIRED')).toBe(true)
    expect(expired.every((backup) => backup.error === MIGRATION_ROLLBACK_SUPERSEDED_ERROR)).toBe(
      true
    )
    const ops = await pool.query(
      `select id, seq, status, error from plane_cell_ops where id=any($1::text[]) order by id`,
      [expired.map((backup) => backup.op_id)]
    )
    expect(ops.rows).toHaveLength(2)
    expect(ops.rows.every((op) => op.status === 'EXPIRED')).toBe(true)
    expect(ops.rows.every((op) => op.error === MIGRATION_ROLLBACK_SUPERSEDED_ERROR)).toBe(true)

    const lateBackup = expired[0]
    const lateOp = ops.rows.find((op) => op.id === lateBackup.op_id)
    const lateAck = await call('POST', `/api/internal/clusters/${source}/of/cell-ops/ack`, {
      acks: [
        {
          seq: Number(lateOp.seq),
          status: 'DONE',
          result: {
            bytes: 1024,
            sha256: sha256(`late-backup:${lateBackup.id}`),
            stoppedContainer: false,
            durationMs: 10,
          },
        },
      ],
    })
    expect(lateAck.status, JSON.stringify(lateAck.body)).toBe(200)
    expect(lateAck.body.data).toEqual({ acked: 0, malformed: 0 })
    expect(
      (await migrationBackups(fixture.migrationId)).every((backup) => backup.status === 'EXPIRED')
    ).toBe(true)
    const volumeEvidence = await pool.query(
      `select backup_status from plane_container_migration_volumes
        where migration_id=$1 order by volume_id`,
      [fixture.migrationId]
    )
    expect(volumeEvidence.rows.map((row) => row.backup_status)).toEqual(['EXPIRED', 'EXPIRED'])

    const [startPublication] = await publicationByCausePrefix(
      source,
      `CONTAINER_MIGRATION_ROLLBACK_START_SOURCE:${fixture.migrationId}:`
    )
    expect(startPublication).toBeTruthy()
    await ackPublication(source, startPublication)
    await pushRuntime(source, fixture.containerId, fixture.deploymentId)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'rolling-back',
      to: 'rolled-back',
    })
    const step = await pool.query(
      `select output from plane_container_migration_steps
        where migration_id=$1 and step_key='rolling-back' order by attempt desc limit 1`,
      [fixture.migrationId]
    )
    expect(step.rows[0].output).toMatchObject({
      rollbackOriginState: 'quiescing',
      sourceRestartMode: 'in-place',
      targetVolumes: 'retained',
    })
    expect(step.rows[0].output.supersededOperations.backups).toHaveLength(2)
    expect(step.rows[0].output.supersededOperations.restores).toEqual([])
  })

  it('keeps the stopped source restartable when the final backup fails', async () => {
    const fixture = await createFixture(`qfail${suffix}`)
    await quiesceUntilBackupsAreMinted(fixture)
    const backups = await migrationBackups(fixture.migrationId)
    expect(backups).toHaveLength(2)
    for (const backup of backups) {
      await pool.query(
        `update plane_volume_backups
            set status='FAILED', error='E_VOLUME_BACKUP_ARCHIVE: archive failed', finished_at=now()
          where id=$1`,
        [backup.id]
      )
    }

    const failed = await drive(fixture.migrationId)
    expect(failed).toMatchObject({
      kind: 'failed',
      state: 'quiescing',
      stepKey: 'quiescing',
      retryable: true,
    })
    const rollback = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/rollback`,
      {}
    )
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
    expect(rollback.body.data.migration.rollbackOriginState).toBe('quiescing')

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    // Compensation flips the canonical status before publishing the source,
    // so the same frozen deployment is allowed to run again.
    expect(
      (
        await pool.query('select status from plane_containers where container_id=$1', [
          fixture.containerId,
        ])
      ).rows[0].status
    ).toBe('ACTIVE')
    const [startPublication] = await publicationByCausePrefix(
      source,
      `CONTAINER_MIGRATION_ROLLBACK_START_SOURCE:${fixture.migrationId}:`
    )
    const startedContainer = startPublication.envelope.payload.tenants
      .find((tenant: any) => tenant.tenantId === team)
      .standaloneContainers.find((container: any) => container.containerId === fixture.containerId)
    expect(startedContainer.stopped).toBeUndefined()
    await ackPublication(source, startPublication)
    await pushRuntime(source, fixture.containerId, fixture.deploymentId)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'rolling-back',
      to: 'rolled-back',
    })
  })
})
