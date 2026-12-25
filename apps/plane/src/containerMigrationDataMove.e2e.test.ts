/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Data-move executor for cross-cell container migration. The test drives the
 * real executor against PostgreSQL and simulates only cell-side restore
 * evidence: prepare/apply acknowledgements from a capable target cell.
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
import {
  createContainerMigrationDataMoveExecutors,
  migrationRestoreApplyOpId,
  migrationRestoreId,
  migrationRestorePrepareOpId,
} from './containerMigrationDataMove.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-migration-data-move-e2e-token'
const DIGEST_HEX = 'd'.repeat(64)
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

maybe('container migration data move e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let store: ReturnType<typeof createPlaneStore>
  let signing: SnapshotSigningContext
  let migrationStore: ReturnType<typeof createPostgresContainerMigrationStore>
  let executors: ReturnType<typeof createContainerMigrationQuiesceExecutors> &
    ReturnType<typeof createContainerMigrationDataMoveExecutors> &
    ReturnType<typeof createContainerMigrationCutoverExecutors> &
    ReturnType<typeof createContainerMigrationTargetExecutors>
  const cipher = createSecretsCipher('migration-data-move-secrets-key-01')
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const team = `migdm-team-${suffix}`
  const source = `migdm-src-${suffix}`
  const target = `migdm-tgt-${suffix}`
  const destinationId = `migdm-dest-${suffix}`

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

  async function createFixture(name: string) {
    const created = await call('POST', `/api/v1/cells/${source}/teams/${team}/containers`, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
      env: [{ name: 'MODE', value: 'prod' }],
      secrets: [{ name: 'DB_PASSWORD', value: 'data-move-secret-value-0001', asFile: true }],
      volumes: [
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

  async function migrationBackups(migrationId: string) {
    const { rows } = await pool.query(
      `select id, volume_id, status, protected, protected_by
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

  /** Drive quiescing through its real executor up to the moving-data state. */
  async function advanceToMovingData(
    fixture: {
      containerId: string
      deploymentId: string
      migrationId: string
    },
    opts: { protectFirstBackupByOperator?: boolean } = {}
  ) {
    await pool.query(
      `update plane_container_migrations set state='quiescing' where migration_id=$1`,
      [fixture.migrationId]
    )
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
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'quiescing',
    })
    const completedBackups = await completeBackups(fixture.migrationId)
    if (opts.protectFirstBackupByOperator === true) {
      await pool.query(
        `update plane_volume_backups
            set protected=true, protected_at=now(), protected_by='operator-member'
          where id=$1`,
        [completedBackups[0].id]
      )
    }
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'quiescing',
      to: 'moving-data',
    })
  }

  async function restores(migrationId: string) {
    const { rows } = await pool.query(
      `select * from plane_volume_restores where migration_id=$1 order by volume_id`,
      [migrationId]
    )
    return rows as any[]
  }

  async function restoreOps(migrationId: string, phase: 'prepare' | 'apply') {
    const { rows } = await pool.query(
      `select o.id, o.seq, o.status, o.payload
         from plane_cell_ops o
        where o.kind='CONTAINER_VOLUME_RESTORE' and o.payload->>'phase'=$1
          and o.payload->>'restoreId' in (
            select id from plane_volume_restores where migration_id=$2
          )
        order by o.payload->>'volumeId'`,
      [phase, migrationId]
    )
    return rows as any[]
  }

  async function ackOp(op: any, status: 'DONE' | 'FAILED', body: Record<string, unknown>) {
    const ack = await call('POST', `/api/internal/clusters/${target}/of/cell-ops/ack`, {
      acks: [{ seq: Number(op.seq), status, ...body }],
    })
    expect(ack.status, JSON.stringify(ack.body)).toBe(200)
    return ack.body.data as { acked: number; malformed: number }
  }

  async function ackPrepareDone(restore: any) {
    const ops = await restoreOps(restore.migration_id, 'prepare')
    const op = ops.find((entry) => entry.id === restore.prepare_op_id)
    expect(op).toBeTruthy()
    const ack = await ackOp(op, 'DONE', {
      result: {
        phase: 'prepare',
        restoreId: restore.id,
        stageId: `stage-${restore.volume_id}`,
        validation: restore.validation,
        bytes: 4096,
        fileCount: 12,
        durationMs: 10,
      },
    })
    expect(ack).toEqual({ acked: 1, malformed: 0 })
  }

  async function ackApplyDone(restore: any) {
    const ops = await restoreOps(restore.migration_id, 'apply')
    const op = ops.find((entry) => entry.id === restore.apply_op_id)
    expect(op).toBeTruthy()
    const ack = await ackOp(op, 'DONE', {
      result: {
        phase: 'apply',
        restoreId: restore.id,
        stageId: restore.stage_id,
        validation: restore.validation,
        bytes: 4096,
        fileCount: 12,
        durationMs: 8,
        preRestoreVolume: `prerestore-${restore.volume_id}`,
      },
    })
    expect(ack).toEqual({ acked: 1, malformed: 0 })
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey('migration-data-move-signing-secret-0001')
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
      [target, JSON.stringify(['192.0.2.40:443'])]
    )
    await pool.query(
      `insert into plane_backup_destinations
         (id, name, endpoint, bucket, access_key, secret_key, region)
       values ($1,$1,'https://s3.example.test','migdm','key',$2,'auto')
       on conflict (id) do nothing`,
      [
        destinationId,
        cipher.encrypt(
          'migration-data-move-s3-secret',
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
      ...createContainerMigrationQuiesceExecutors(deps),
      ...createContainerMigrationDataMoveExecutors(deps),
      ...createContainerMigrationTargetExecutors(deps),
      ...createContainerMigrationCutoverExecutors(deps),
    }
  }, 60_000)

  afterAll(async () => {
    await pool
      .query('delete from plane_backup_destinations where id=$1', [destinationId])
      .catch(() => undefined)
    await pool.end()
  })

  it('probes and stages every volume before applying, then resumes without a second write', async () => {
    const fixture = await createFixture(`dmok${suffix}`)
    await advanceToMovingData(fixture)

    const probing = await drive(fixture.migrationId)
    expect(probing).toMatchObject({ kind: 'pending', state: 'moving-data', stepKey: 'moving-data' })

    const prepared = await restores(fixture.migrationId)
    expect(prepared).toHaveLength(2)
    expect(prepared.every((restore) => restore.status === 'PREPARE_PENDING')).toBe(true)
    expect(prepared.every((restore) => restore.apply_op_id === null)).toBe(true)
    expect(prepared.every((restore) => restore.apply_mode === 'require-empty')).toBe(true)
    expect(prepared.every((restore) => restore.target_cell_id === target)).toBe(true)
    expect(prepared.every((restore) => restore.recipient_public_key === RECIPIENT)).toBe(true)
    const idempotencyKey = `${fixture.migrationId}:moving-data:1`
    expect(prepared.map((restore) => restore.id).sort()).toEqual(
      prepared.map((restore) => migrationRestoreId(idempotencyKey, restore.volume_id)).sort()
    )
    const prepareOps = await restoreOps(fixture.migrationId, 'prepare')
    expect(prepareOps).toHaveLength(2)
    expect(prepareOps.every((op) => op.payload.applyMode === 'require-empty')).toBe(true)
    expect(prepareOps.every((op) => op.payload.stageId === undefined)).toBe(true)
    expect(JSON.stringify(prepareOps.map((op) => op.payload))).not.toMatch(/http|X-Amz|objectKey/)
    for (const restore of prepared) {
      const expectedOpId = migrationRestorePrepareOpId(idempotencyKey, restore.volume_id)
      expect(restore.prepare_op_id).toBe(expectedOpId)
      expect(prepareOps.some((op) => op.id === expectedOpId)).toBe(true)
    }
    expect(await restoreOps(fixture.migrationId, 'apply')).toHaveLength(0)

    // Re-driving the probe reattaches to the same rows and operations.
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'moving-data',
    })
    expect((await restores(fixture.migrationId)).map((restore) => restore.id).sort()).toEqual(
      prepared.map((restore) => restore.id).sort()
    )
    expect(await restoreOps(fixture.migrationId, 'prepare')).toHaveLength(2)

    for (const restore of prepared) await ackPrepareDone(restore)

    // One destructive apply per container at a time: the first drive mints
    // only the first apply and waits for it to finish.
    const applying = await drive(fixture.migrationId)
    expect(applying).toMatchObject({ kind: 'pending', stepKey: 'moving-data' })
    const staged = await restores(fixture.migrationId)
    const firstApply = staged.find((restore) => restore.status === 'APPLY_PENDING')
    expect(firstApply).toBeTruthy()
    expect(staged.every((restore) => ['READY', 'APPLY_PENDING'].includes(restore.status))).toBe(
      true
    )
    const firstApplyOps = await restoreOps(fixture.migrationId, 'apply')
    expect(firstApplyOps).toHaveLength(1)
    expect(firstApply.apply_op_id).toBe(
      migrationRestoreApplyOpId(idempotencyKey, firstApply.volume_id)
    )
    expect(firstApplyOps[0].id).toBe(firstApply.apply_op_id)
    expect(firstApplyOps[0].payload.stageId).toBe(firstApply.stage_id)

    // A crash before the apply ack resumes by observing the same apply op.
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'moving-data',
    })
    expect(await restoreOps(fixture.migrationId, 'apply')).toHaveLength(1)

    await ackApplyDone(firstApply)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'moving-data',
    })
    const secondStaged = await restores(fixture.migrationId)
    const secondApply = secondStaged.find(
      (restore) => restore.status === 'APPLY_PENDING' && restore.id !== firstApply.id
    )
    expect(secondApply).toBeTruthy()
    const applyOps = await restoreOps(fixture.migrationId, 'apply')
    expect(applyOps).toHaveLength(2)
    expect(secondApply.apply_op_id).toBe(
      migrationRestoreApplyOpId(idempotencyKey, secondApply.volume_id)
    )
    expect(applyOps.some((op) => op.id === secondApply.apply_op_id)).toBe(true)
    expect(applyOps.find((op) => op.id === secondApply.apply_op_id).payload.stageId).toBe(
      secondApply.stage_id
    )
    expect(await restoreOps(fixture.migrationId, 'prepare')).toHaveLength(2)

    await ackApplyDone(secondApply)
    // Crash after the last apply committed but before the step settled: the
    // next drive observes DONE restores and only advances the migration.
    const done = await drive(fixture.migrationId)
    expect(done).toMatchObject({
      kind: 'advanced',
      from: 'moving-data',
      to: 'deploying',
    })
    expect(await restoreOps(fixture.migrationId, 'prepare')).toHaveLength(2)
    expect(await restoreOps(fixture.migrationId, 'apply')).toHaveLength(2)

    const completed = await restores(fixture.migrationId)
    expect(completed.every((restore) => restore.status === 'DONE')).toBe(true)
    const volumeRows = await pool.query(
      `select volume_id, target_probe_state, restore_id, restore_status, restore_stage_id,
              restore_bytes, restore_file_count, restore_pre_volume, restored_at
         from plane_container_migration_volumes where migration_id=$1 order by volume_id`,
      [fixture.migrationId]
    )
    expect(volumeRows.rows).toHaveLength(2)
    expect(
      volumeRows.rows.every(
        (row) =>
          row.target_probe_state === 'READY' &&
          row.restore_status === 'DONE' &&
          row.restore_stage_id !== null &&
          Number(row.restore_bytes) === 4096 &&
          Number(row.restore_file_count) === 12 &&
          row.restore_pre_volume !== null &&
          row.restored_at !== null &&
          completed.some((restore) => restore.id === row.restore_id)
      )
    ).toBe(true)

    const step = await pool.query(
      `select output from plane_container_migration_steps
        where migration_id=$1 and step_key='moving-data' order by attempt desc limit 1`,
      [fixture.migrationId]
    )
    expect(step.rows[0].output).toMatchObject({
      dataMove: 'staged-restore',
      applyMode: 'require-empty',
      restoredBytes: 8192,
    })
    expect(step.rows[0].output.volumes).toHaveLength(2)
  })

  it('rollback supersedes in-flight restore work and retains completed backups', async () => {
    const fixture = await createFixture(`dmrb${suffix}`)
    await advanceToMovingData(fixture, { protectFirstBackupByOperator: true })

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'moving-data',
    })
    const prepared = await restores(fixture.migrationId)
    expect(prepared).toHaveLength(2)
    for (const restore of prepared) await ackPrepareDone(restore)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'moving-data',
    })
    const applying = (await restores(fixture.migrationId)).find(
      (restore) => restore.status === 'APPLY_PENDING'
    )
    expect(applying).toBeTruthy()
    const applyOpsBefore = await restoreOps(fixture.migrationId, 'apply')
    expect(applyOpsBefore).toHaveLength(1)
    expect(applyOpsBefore[0].status).toBe('PENDING')

    const rollback = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${fixture.migrationId}/rollback`,
      {}
    )
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
    expect(rollback.body.data.migration.rollbackOriginState).toBe('moving-data')

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'rolling-back',
    })
    const expired = await restores(fixture.migrationId)
    expect(expired).toHaveLength(2)
    expect(expired.every((restore) => restore.status === 'EXPIRED')).toBe(true)
    expect(expired.every((restore) => restore.error === MIGRATION_ROLLBACK_SUPERSEDED_ERROR)).toBe(
      true
    )
    const volumeEvidence = await pool.query(
      `select restore_status, restore_error from plane_container_migration_volumes
        where migration_id=$1 order by volume_id`,
      [fixture.migrationId]
    )
    expect(volumeEvidence.rows).toHaveLength(2)
    expect(volumeEvidence.rows.every((row) => row.restore_status === 'EXPIRED')).toBe(true)
    expect(
      volumeEvidence.rows.every((row) => row.restore_error === MIGRATION_ROLLBACK_SUPERSEDED_ERROR)
    ).toBe(true)

    const applyOpsAfter = await restoreOps(fixture.migrationId, 'apply')
    expect(applyOpsAfter).toHaveLength(1)
    expect(applyOpsAfter[0].status).toBe('EXPIRED')
    const lateApply = await ackOp(applyOpsAfter[0], 'DONE', {
      result: {
        phase: 'apply',
        restoreId: applying.id,
        stageId: applying.stage_id,
        validation: applying.validation,
        bytes: 4096,
        fileCount: 12,
        durationMs: 8,
        preRestoreVolume: `prerestore-${applying.volume_id}`,
      },
    })
    expect(lateApply).toEqual({ acked: 0, malformed: 0 })
    expect(
      (await restores(fixture.migrationId)).every((restore) => restore.status === 'EXPIRED')
    ).toBe(true)
    const prepareOpsAfter = await restoreOps(fixture.migrationId, 'prepare')
    expect(prepareOpsAfter).toHaveLength(2)
    expect(prepareOpsAfter.every((op) => op.status === 'DONE')).toBe(true)
    const backups = await migrationBackups(fixture.migrationId)
    expect(backups).toHaveLength(2)
    expect(backups.every((backup) => backup.status === 'DONE')).toBe(true)
    expect(backups[0]).toMatchObject({ protected: true, protected_by: 'operator-member' })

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
      rollbackOriginState: 'moving-data',
      sourceRestartMode: 'in-place',
      targetVolumes: 'retained',
    })
    expect(step.rows[0].output.retainedTargetVolumes).toHaveLength(2)
    expect(step.rows[0].output.supersededOperations.backups).toEqual([])
    expect(step.rows[0].output.supersededOperations.restores).toHaveLength(2)
    expect(step.rows[0].output.releasedBackupProtections).toHaveLength(1)
    expect(step.rows[0].output.releasedBackupProtections[0].backupId).toBe(backups[1].id)
    const completedBackups = await migrationBackups(fixture.migrationId)
    expect(completedBackups[0]).toMatchObject({ protected: true, protected_by: 'operator-member' })
    expect(completedBackups[1]).toMatchObject({ protected: false, protected_by: null })
    const protectionEvidence = await pool.query(
      `select backup_protected_by_migration, backup_protection_released_at is not null as released
         from plane_container_migration_volumes where migration_id=$1 order by volume_id`,
      [fixture.migrationId]
    )
    expect(protectionEvidence.rows).toEqual([
      { backup_protected_by_migration: false, released: false },
      { backup_protected_by_migration: true, released: true },
    ])
    const unprotectAudit = await pool.query(
      `select count(*)::int as n from plane_audit_events
        where action='backup.volume.unprotect' and details->>'migrationId'=$1`,
      [fixture.migrationId]
    )
    expect(unprotectAudit.rows[0].n).toBe(1)
  })

  it('rollback releases backup protection left by a superseded quiesce generation', async () => {
    const fixture = await createFixture(`dmrbold${suffix}`)
    await advanceToMovingData(fixture)
    const backups = await migrationBackups(fixture.migrationId)
    expect(backups).toHaveLength(2)
    expect(backups.every((backup) => backup.protected === true)).toBe(true)
    const orphanBackupId = `vbk_orphan_${suffix}`
    await pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, volume_name, container_name,
          kind, status, destination_id, object_key, upload_completed_at, bytes, sha256,
          stopped_container, finished_at, protected, protected_at, protected_by)
       select $2, volume_id, team_id, cluster_id, container_id, volume_name, container_name,
          kind, status, destination_id, $3, upload_completed_at, bytes, sha256,
          stopped_container, finished_at, protected, protected_at, protected_by
         from plane_volume_backups where id=$1`,
      [backups[0].id, orphanBackupId, `migrations/${fixture.migrationId}/orphan.tar.zst.age`]
    )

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
    const [startPublication] = await publicationByCausePrefix(
      source,
      `CONTAINER_MIGRATION_ROLLBACK_START_SOURCE:${fixture.migrationId}:`
    )
    await ackPublication(source, startPublication)
    await pushRuntime(source, fixture.containerId, fixture.deploymentId)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'rolling-back',
      to: 'rolled-back',
    })

    const orphan = await pool.query(
      'select protected, protected_by from plane_volume_backups where id=$1',
      [orphanBackupId]
    )
    expect(orphan.rows[0]).toMatchObject({ protected: false, protected_by: null })
    const step = await pool.query(
      `select output from plane_container_migration_steps
        where migration_id=$1 and step_key='rolling-back' order by attempt desc limit 1`,
      [fixture.migrationId]
    )
    expect(step.rows[0].output.releasedBackupProtections).toHaveLength(3)
    expect(
      step.rows[0].output.releasedBackupProtections.some(
        (row: any) => row.backupId === orphanBackupId
      )
    ).toBe(true)
    const unprotectAudit = await pool.query(
      `select count(*)::int as n from plane_audit_events
        where action='backup.volume.unprotect' and details->>'migrationId'=$1`,
      [fixture.migrationId]
    )
    expect(unprotectAudit.rows[0].n).toBe(3)
  })

  it('treats an unknown target volume as a conflict and never mints an apply', async () => {
    const fixture = await createFixture(`dmunknown${suffix}`)
    await advanceToMovingData(fixture)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'moving-data',
    })
    const prepared = await restores(fixture.migrationId)
    expect(prepared).toHaveLength(2)
    for (const restore of prepared) {
      const prepareOps = await restoreOps(fixture.migrationId, 'prepare')
      const op = prepareOps.find((entry) => entry.id === restore.prepare_op_id)
      expect(op).toBeTruthy()
      const ack = await ackOp(op, 'FAILED', {
        error: 'E_VOLUME_RESTORE_CONFLICT: target volume state is unknown',
        result: {
          code: 'E_VOLUME_RESTORE_CONFLICT',
          message: 'target volume state is unknown',
        },
      })
      expect(ack).toEqual({ acked: 1, malformed: 0 })
    }

    const conflicted = await drive(fixture.migrationId)
    expect(conflicted).toMatchObject({
      kind: 'conflict',
      state: 'moving-data',
      stepKey: 'moving-data',
      code: 'MIGRATION_TARGET_VOLUME_CONFLICT',
    })
    // No destructive operation exists: every restore is terminal without an
    // apply op, so nothing was ever written to the target volumes.
    expect(await restoreOps(fixture.migrationId, 'apply')).toHaveLength(0)
    const unknownTarget = await restores(fixture.migrationId)
    expect(unknownTarget.every((restore) => restore.apply_op_id === null)).toBe(true)
    expect(unknownTarget.every((restore) => restore.status === 'FAILED')).toBe(true)
    const volumeRows = await pool.query(
      `select target_probe_state from plane_container_migration_volumes
        where migration_id=$1`,
      [fixture.migrationId]
    )
    expect(volumeRows.rows).toHaveLength(2)
    expect(volumeRows.rows.every((row) => row.target_probe_state === 'CONFLICT')).toBe(true)
    const step = await pool.query(
      `select status, error from plane_container_migration_steps
        where migration_id=$1 and step_key='moving-data' order by attempt desc limit 1`,
      [fixture.migrationId]
    )
    expect(step.rows[0].status).toBe('CONFLICT')
    expect(step.rows[0].error.code).toBe('MIGRATION_TARGET_VOLUME_CONFLICT')

    // A repeated reconcile cannot progress or mint an apply after the conflict.
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'blocked',
      state: 'moving-data',
      reason: 'MIGRATION_TARGET_VOLUME_CONFLICT',
    })
    expect(await restoreOps(fixture.migrationId, 'apply')).toHaveLength(0)
  })

  it('treats a terminal apply failure as an inconclusive conflict and never retries it', async () => {
    const fixture = await createFixture(`dmapplyfail${suffix}`)
    await advanceToMovingData(fixture)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'moving-data',
    })
    for (const restore of await restores(fixture.migrationId)) await ackPrepareDone(restore)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'moving-data',
    })
    const applied = await restores(fixture.migrationId)
    const firstApply = applied.find((restore) => restore.status === 'APPLY_PENDING')
    expect(firstApply).toBeTruthy()
    const applyOps = await restoreOps(fixture.migrationId, 'apply')
    expect(applyOps).toHaveLength(1)
    const failed = await ackOp(applyOps[0], 'FAILED', {
      error: 'E_VOLUME_RESTORE_CONFLICT: target volume changed after staging',
      result: {
        code: 'E_VOLUME_RESTORE_CONFLICT',
        message: 'target volume changed after staging',
      },
    })
    expect(failed).toEqual({ acked: 1, malformed: 0 })

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'conflict',
      state: 'moving-data',
      code: 'MIGRATION_RESTORE_APPLY_INCONCLUSIVE',
    })
    const after = await restores(fixture.migrationId)
    const failedRestore = after.find((restore) => restore.id === firstApply.id)
    expect(failedRestore).toMatchObject({ status: 'FAILED' })
    expect(failedRestore.apply_op_id).toBe(firstApply.apply_op_id)
    // An apply that may already have written part of the target is never
    // retried automatically.
    expect(await restoreOps(fixture.migrationId, 'apply')).toHaveLength(1)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'blocked',
      state: 'moving-data',
      reason: 'MIGRATION_RESTORE_APPLY_INCONCLUSIVE',
    })
    expect(await restoreOps(fixture.migrationId, 'apply')).toHaveLength(1)
  })

  it('refuses a target cell without the staged-restore capability', async () => {
    const fixture = await createFixture(`dmincap${suffix}`)
    await advanceToMovingData(fixture)
    await pool.query(
      `update plane_cells
          set capabilities=capabilities-'containerVolumeRestore'
        where cluster_id=$1`,
      [target]
    )
    try {
      const refused = await drive(fixture.migrationId)
      expect(refused).toMatchObject({
        kind: 'conflict',
        state: 'moving-data',
        code: 'MIGRATION_TARGET_INCAPABLE',
      })
      expect(await restores(fixture.migrationId)).toHaveLength(0)
    } finally {
      await pool.query(
        `update plane_cells
            set capabilities=jsonb_set(capabilities, '{containerVolumeRestore}', 'true'::jsonb)
          where cluster_id=$1`,
        [target]
      )
    }
  })
})
