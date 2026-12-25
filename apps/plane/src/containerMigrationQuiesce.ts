/**
 * Quiesce executor for cross-cell standalone container migration.
 *
 * The step has one ordering that must not be reordered: prove the whole
 * volume path (source archive capabilities, target restore capability,
 * backup destination and encryption) while the source still serves, then
 * stop the source, prove the cell applied the stopped desired state and no
 * writer remains, and only then mint one final backup per frozen volume. The backups reuse
 * the pre-deploy mint/wait path with `kind = 'migration'` and a deterministic
 * backup id per saga attempt, so a crash between the backup row commit and
 * the migration row update resumes instead of taking a second backup.
 *
 * Failure never deletes source data or volumes. The source stays stopped but
 * restartable; rollback compensates by flipping the canonical status back and
 * publishing the ordinary running desired state.
 */
import type { Pool } from 'pg'
import type { OfCellCapabilities } from 'openflare-control'
import { insertAuditEvent } from './audit.js'
import { ensureCellPublication } from './containerMigrationCutover.js'
import { migrationBackupId, migrationBackupOpId } from './containerMigrationOperationIds.js'
import {
  type ContainerMigrationJsonObject,
  type ContainerMigrationRecord,
  type ContainerMigrationStepContext,
  type ContainerMigrationStepExecutors,
  type ContainerMigrationStepResult,
} from './containerMigrationDriver.js'
import {
  evidenceFailure,
  loadFrozenEvidence,
  migrationShadowContainerInEnvelope,
  runtimeForCell,
  type ContainerMigrationTargetExecutorDeps,
  type MigrationShadowEvidence,
  type PublicationRow,
} from './containerMigrationTarget.js'
import {
  checkMigrationVolumeReadiness,
  type MigrationVolumeReadinessRefusal,
} from './containerMigrationVolumeReadiness.js'
import { waitForVolumeBackupRows } from './preDeployBackups.js'
import type { Row } from './storeRows.js'
import {
  loadLiveVolume,
  mintVolumeBackup,
  setVolumeBackupProtected,
  VolumeBackupRefused,
} from './volumeBackups.js'

const DRIVER_ACTOR = 'system:container-migration-driver'
const TERMINAL_BACKUP_STATUSES = new Set(['DONE', 'FAILED', 'EXPIRED'])

export interface ContainerMigrationQuiesceExecutorDeps extends ContainerMigrationTargetExecutorDeps {
  /** age X25519 recipients every volume archive is sealed to. */
  backupAgeRecipients?: readonly string[]
  /** age recipient the target cell opens the final backup with; defaults to
   * the first backup recipient, mirroring the data-move executor. */
  restoreRecipientPublicKey?: string
}

interface FrozenQuiesceVolume {
  volumeId: string
  volumeName: string
  mountPath: string
}

interface QuiesceBackupEvidence {
  volumeId: string
  volumeName: string
  mountPath: string
  backupId: string
  opId: string | null
  status: string
  bytes: number | null
  sha256: string | null
  objectKey: string | null
  protectionSetByMigration: boolean
}

function queryRows(pool: Pool, sql: string, params: unknown[] = []): Promise<Row[]> {
  return pool.query(sql, params).then((result) => result.rows as Row[])
}

export { migrationBackupId, migrationBackupOpId }

function protectionActor(migrationId: string): string {
  return `${DRIVER_ACTOR}:${migrationId}`
}

function conflictResult(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return { status: 'CONFLICT', error: { code, message, details } }
}

function infrastructureFailure(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return { status: 'FAILED', error: { code, message, retryable: true, details } }
}

function permanentFailure(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return { status: 'FAILED', error: { code, message, retryable: false, details } }
}

/** Map a volume-readiness refusal to the conflict the quiesce step reports.
 * Every refusal here happens before the source is stopped, so the workload
 * keeps serving and the operator (or a later retry once fixed) can proceed. */
function volumeReadinessResult(
  refusal: MigrationVolumeReadinessRefusal
): ContainerMigrationStepResult {
  switch (refusal.reason) {
    case 'volume-missing':
      return conflictResult(
        'MIGRATION_VOLUME_MISSING',
        `the frozen volume ${refusal.volumeName} has no live volume row`,
        { volumeName: refusal.volumeName }
      )
    case 'source-stopped-volume-archive-unsupported':
      return conflictResult(
        'MIGRATION_SOURCE_INCAPABLE',
        'the source cell lacks capability: containerStoppedVolumeArchive'
      )
    case 'source-volume-backup-unsupported':
      return conflictResult(
        'MIGRATION_SOURCE_INCAPABLE',
        'the source cell lacks capability: containerVolumeBackup'
      )
    case 'target-volume-restore-unsupported':
      return conflictResult(
        'MIGRATION_TARGET_INCAPABLE',
        'the target cell lacks capability: containerVolumeRestore'
      )
    case 'backup-encryption-unsupported':
      return conflictResult(
        'MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED',
        refusal.detail === 'missing-recipients' || refusal.detail === 'missing-restore-recipient'
          ? 'volume backups have no configured age encryption recipients; ' +
              'configure OPENFLARE_BACKUP_AGE_RECIPIENTS before quiescing'
          : 'the configured backup age recipients are not valid age X25519 recipients',
        { detail: refusal.detail }
      )
    case 'backup-destination-unsupported':
      return conflictResult(
        'MIGRATION_BACKUP_DESTINATION_UNSUPPORTED',
        `no enabled backup destination is configured for the final backup of ${refusal.volumeName}`,
        { volumeId: refusal.volumeId, volumeName: refusal.volumeName }
      )
  }
}

function quiesceOutput(
  evidence: MigrationShadowEvidence,
  stoppedPublication: PublicationRow,
  extra: ContainerMigrationJsonObject
): ContainerMigrationJsonObject {
  return {
    sourceCellId: evidence.migration.sourceCellId,
    sourcePublicationRevision: stoppedPublication.revision,
    sourcePayloadDigest: stoppedPublication.payloadDigest,
    stopped: true,
    quiesceMode: 'stop',
    consistency: 'stopped-writer',
    ...extra,
  }
}

async function sourceCapabilities(pool: Pool, cellId: string): Promise<OfCellCapabilities | null> {
  const [row] = await queryRows(pool, 'select capabilities from plane_cells where cluster_id=$1', [
    cellId,
  ])
  return (row?.capabilities as OfCellCapabilities | null) ?? null
}

type EnsureSourceStopped = { kind: 'ok' } | { kind: 'result'; result: ContainerMigrationStepResult }

async function ensureSourceStopped(
  pool: Pool,
  migration: ContainerMigrationRecord
): Promise<EnsureSourceStopped> {
  const [row] = await queryRows(
    pool,
    'select status, deleted_at from plane_containers where container_id=$1',
    [migration.containerId]
  )
  if (!row || row.deleted_at != null)
    return {
      kind: 'result',
      result: conflictResult('MIGRATION_CONTAINER_INACTIVE', 'the migrated container is missing'),
    }
  const status = String(row.status ?? 'ACTIVE')
  if (status === 'STOPPED') return { kind: 'ok' }
  if (status !== 'ACTIVE')
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_CONTAINER_INACTIVE',
        `the migrated container is ${status} and cannot be quiesced`
      ),
    }
  const updated = await pool.query(
    `update plane_containers set status='STOPPED', updated_at=now()
      where container_id=$1 and status='ACTIVE'`,
    [migration.containerId]
  )
  if ((updated.rowCount ?? 0) === 0) {
    const [race] = await queryRows(
      pool,
      'select status from plane_containers where container_id=$1',
      [migration.containerId]
    )
    if (String(race?.status) !== 'STOPPED')
      return {
        kind: 'result',
        result: conflictResult(
          'MIGRATION_CONTAINER_INACTIVE',
          'the migrated container changed state while quiescing'
        ),
      }
  }
  return { kind: 'ok' }
}

/** True when an applied publication carries the frozen container with
 * `stopped: true` and no active public TCP listeners. Routes may remain:
 * a stopped backend simply has nothing ready to serve them. */
function publicationCarriesStoppedSource(
  publication: PublicationRow,
  evidence: MigrationShadowEvidence
): boolean {
  const entry = migrationShadowContainerInEnvelope(
    publication.envelope,
    evidence.migration.containerId,
    evidence.migration.teamId
  )
  if (!entry) return false
  if (entry.deploymentId !== evidence.migration.deploymentId) return false
  if (entry.stopped !== true) return false
  const publicTcp = entry.publicTcp
  return publicTcp === undefined || (Array.isArray(publicTcp) && publicTcp.length === 0)
}

async function ensureStoppedSourcePublication(
  deps: ContainerMigrationQuiesceExecutorDeps,
  evidence: MigrationShadowEvidence,
  context: ContainerMigrationStepContext
): Promise<
  | { kind: 'ready'; publication: PublicationRow }
  | { kind: 'pending'; publication: PublicationRow }
  | { kind: 'result'; result: ContainerMigrationStepResult }
> {
  const migration = evidence.migration
  const ensured = await ensureCellPublication(
    deps,
    migration,
    migration.sourceCellId,
    `CONTAINER_MIGRATION_QUIESCE:${context.idempotencyKey}`
  )
  if ('status' in ensured) return { kind: 'result', result: ensured }
  if (!publicationCarriesStoppedSource(ensured, evidence)) {
    if (ensured.ackStatus === 'APPLIED')
      return {
        kind: 'result',
        result: permanentFailure(
          'MIGRATION_QUIESCE_PUBLICATION_MISMATCH',
          'the applied source publication does not carry the frozen container as stopped',
          { publicationRevision: ensured.revision }
        ),
      }
    return { kind: 'pending', publication: ensured }
  }
  if (ensured.ackStatus !== 'APPLIED') return { kind: 'pending', publication: ensured }
  return { kind: 'ready', publication: ensured }
}

async function ensureNoSourceWriter(
  deps: ContainerMigrationQuiesceExecutorDeps,
  evidence: MigrationShadowEvidence,
  publication: PublicationRow
): Promise<
  | { kind: 'ready' }
  | { kind: 'pending'; waiting: string; runtime?: ContainerMigrationJsonObject }
  | { kind: 'result'; result: ContainerMigrationStepResult }
> {
  const migration = evidence.migration
  const runtime = await runtimeForCell(deps.pool, migration.containerId, migration.sourceCellId)
  // A missing runtime row is not proof that the writer stopped; it may simply
  // mean the cell has not reported since the stopped publication.
  if (!runtime) return { kind: 'pending', waiting: 'source-runtime' }
  const observed = {
    deploymentId: runtime.deploymentId,
    desiredReplicas: runtime.desiredReplicas,
    readyReplicas: runtime.readyReplicas,
    stopped: runtime.stopped,
  }
  if (runtime.deploymentId !== migration.deploymentId)
    return {
      kind: 'result',
      result: permanentFailure(
        'MIGRATION_SOURCE_DEPLOYMENT_CHANGED',
        'the source runtime reports a deployment other than the frozen one',
        { ...observed, publicationRevision: publication.revision }
      ),
    }
  if (runtime.error)
    return {
      kind: 'result',
      result: infrastructureFailure(
        'MIGRATION_SOURCE_RUNTIME_ERROR',
        'the source reported an error while stopping',
        { ...observed, publicationRevision: publication.revision }
      ),
    }
  if (!runtime.stopped || runtime.readyReplicas > 0)
    return { kind: 'pending', waiting: 'source-runtime', runtime: observed }
  return { kind: 'ready' }
}

async function volumeDestination(pool: Pool, volumeId: string): Promise<string | null> {
  const [row] = await queryRows(
    pool,
    'select destination_id from plane_volume_backup_policies where volume_id=$1',
    [volumeId]
  )
  return row?.destination_id == null ? null : String(row.destination_id)
}

async function recordVolumeBackup(
  pool: Pool,
  migration: ContainerMigrationRecord,
  volume: FrozenQuiesceVolume,
  backup: {
    backupId: string
    opId: string | null
    status: string
    objectKey: string | null
    bytes: number | null
    sha256: string | null
    protectionSetByMigration: boolean
  }
): Promise<void> {
  await pool.query(
    `insert into plane_container_migration_volumes
       (migration_id, volume_id, volume_name, mount_path, backup_id, backup_op_id,
        backup_status, backup_object_key, backup_bytes, backup_sha256,
        backup_protected_by_migration, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now())
     on conflict (migration_id, volume_id) do update set
       volume_name=excluded.volume_name,
       mount_path=excluded.mount_path,
       backup_id=excluded.backup_id,
       backup_op_id=excluded.backup_op_id,
       backup_status=excluded.backup_status,
       backup_object_key=excluded.backup_object_key,
       backup_bytes=excluded.backup_bytes,
       backup_sha256=excluded.backup_sha256,
       backup_protected_by_migration=excluded.backup_protected_by_migration,
       updated_at=now()`,
    [
      migration.migrationId,
      volume.volumeId,
      volume.volumeName,
      volume.mountPath,
      backup.backupId,
      backup.opId,
      backup.status,
      backup.objectKey,
      backup.bytes,
      backup.sha256,
      backup.protectionSetByMigration,
    ]
  )
}

async function ensureVolumeBackup(
  deps: ContainerMigrationQuiesceExecutorDeps,
  migration: ContainerMigrationRecord,
  volume: FrozenQuiesceVolume,
  context: ContainerMigrationStepContext
): Promise<
  | { kind: 'ready'; backupId: string; opId: string }
  | { kind: 'busy'; activeBackupId: string | null }
  | { kind: 'result'; result: ContainerMigrationStepResult }
> {
  const backupId = migrationBackupId(context.idempotencyKey, volume.volumeId)
  const opId = migrationBackupOpId(context.idempotencyKey, volume.volumeId)
  const [existing] = await queryRows(
    deps.pool,
    `select id, op_id, status from plane_volume_backups where id=$1`,
    [backupId]
  )
  if (existing) {
    return { kind: 'ready', backupId, opId: String(existing.op_id ?? opId) }
  }

  const live = await loadLiveVolume(deps.pool, volume.volumeId)
  if (!live)
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_BACKUP_VOLUME_MISSING',
        `the frozen volume ${volume.volumeName} no longer has a live row`
      ),
    }
  if (live.cluster_id !== migration.sourceCellId)
    return {
      kind: 'result',
      result: conflictResult(
        'MIGRATION_BACKUP_VOLUME_PLACEMENT_CHANGED',
        `the frozen volume ${volume.volumeName} is no longer on the source cell`
      ),
    }

  try {
    const row = await mintVolumeBackup(
      {
        pool: deps.pool,
        secrets: deps.secrets,
        ...(deps.backupAgeRecipients === undefined
          ? {}
          : { backupAgeRecipients: deps.backupAgeRecipients }),
      },
      live,
      {
        kind: 'migration',
        // The workload is already stopped by this step; the archive must not
        // start it again or race an automatic restart.
        stopContainer: false,
        destinationId: await volumeDestination(deps.pool, volume.volumeId),
        backupId,
        opId,
        ...(migration.recipientPublicKey
          ? { extraRecipients: [migration.recipientPublicKey] }
          : {}),
      }
    )
    await recordVolumeBackup(deps.pool, migration, volume, {
      backupId,
      opId,
      status: String(row.status),
      objectKey: null,
      bytes: null,
      sha256: null,
      protectionSetByMigration: false,
    })
    return { kind: 'ready', backupId, opId }
  } catch (error) {
    if (!(error instanceof VolumeBackupRefused)) throw error
    if (error.reason === 'OF_VOLUME_BACKUP_BUSY') {
      const [active] = await queryRows(
        deps.pool,
        `select id from plane_volume_backups
          where volume_id=$1 and status in ('PENDING','RUNNING','UPLOADING')
          order by created_at desc limit 1`,
        [volume.volumeId]
      )
      return { kind: 'busy', activeBackupId: active ? String(active.id) : null }
    }
    return {
      kind: 'result',
      result: conflictResult('MIGRATION_BACKUP_UNAVAILABLE', error.message, {
        volumeId: volume.volumeId,
        volumeName: volume.volumeName,
        reason: error.reason,
      }),
    }
  }
}

async function finishVolumeBackups(
  deps: ContainerMigrationQuiesceExecutorDeps,
  evidence: MigrationShadowEvidence,
  volumes: readonly FrozenQuiesceVolume[],
  known: ReadonlyMap<string, { backupId: string; opId: string }>,
  publication: PublicationRow
): Promise<ContainerMigrationStepResult> {
  const ids = volumes.map((volume) => known.get(volume.volumeId)!.backupId)
  const { rowsById } = await waitForVolumeBackupRows(deps.pool, ids, 0)
  const progress: ContainerMigrationJsonObject[] = []
  const done: QuiesceBackupEvidence[] = []
  let pending = false

  for (const volume of volumes) {
    const { backupId, opId } = known.get(volume.volumeId)!
    const row = rowsById.get(backupId)
    if (!row) {
      return infrastructureFailure(
        'MIGRATION_BACKUP_ROW_MISSING',
        `the migration backup ${backupId} disappeared before reporting status`,
        { volumeId: volume.volumeId, backupId }
      )
    }
    const status = String(row.status)
    if (!TERMINAL_BACKUP_STATUSES.has(status)) {
      pending = true
      await recordVolumeBackup(deps.pool, evidence.migration, volume, {
        backupId,
        opId,
        status,
        objectKey: null,
        bytes: null,
        sha256: null,
        protectionSetByMigration: false,
      })
      progress.push({
        volumeId: volume.volumeId,
        volumeName: volume.volumeName,
        backupId,
        status,
      })
      continue
    }
    if (status !== 'DONE') {
      return infrastructureFailure(
        'MIGRATION_BACKUP_FAILED',
        `the final backup of ${volume.volumeName} ended ${status}`,
        {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          backupId,
          status,
          ...(row.error == null ? {} : { error: String(row.error) }),
        }
      )
    }
    const objectKey = typeof row.object_key === 'string' ? row.object_key : ''
    const bytes = row.bytes == null ? null : Number(row.bytes)
    const sha256 = typeof row.sha256 === 'string' ? row.sha256 : ''
    if (
      String(row.volume_id ?? '') !== volume.volumeId ||
      String(row.kind ?? '') !== 'migration' ||
      !objectKey ||
      bytes === null ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      !/^[0-9a-f]{64}$/.test(sha256)
    ) {
      return conflictResult(
        'MIGRATION_BACKUP_EVIDENCE_INVALID',
        `the final backup of ${volume.volumeName} is DONE but its object evidence is incomplete`,
        {
          volumeId: volume.volumeId,
          volumeName: volume.volumeName,
          backupId,
          hasObjectKey: objectKey.length > 0,
          hasBytes: bytes !== null,
          hasSha256: /^[0-9a-f]{64}$/.test(sha256),
        }
      )
    }

    const actor = protectionActor(evidence.migration.migrationId)
    let protectionSetByMigration = row.protected === true && row.protected_by === actor
    if (row.protected !== true) {
      const protectedRow = await setVolumeBackupProtected(
        { pool: deps.pool, secrets: deps.secrets },
        {
          backupId,
          volumeId: volume.volumeId,
          teamId: evidence.migration.teamId,
          protected: true,
          actor,
        }
      )
      if (!protectedRow) {
        return infrastructureFailure(
          'MIGRATION_BACKUP_PROTECTION_FAILED',
          `the final backup of ${volume.volumeName} disappeared before it could be protected`,
          { volumeId: volume.volumeId, backupId }
        )
      }
      protectionSetByMigration = true
      await insertAuditEvent(deps.pool, {
        actorKind: 'system',
        actorId: DRIVER_ACTOR,
        teamId: evidence.migration.teamId,
        action: 'backup.volume.protect',
        resourceKind: 'volume_backup',
        resourceId: backupId,
        details: {
          reason: 'container-migration-quiesce',
          migrationId: evidence.migration.migrationId,
          volumeId: volume.volumeId,
        },
      })
    }

    await recordVolumeBackup(deps.pool, evidence.migration, volume, {
      backupId,
      opId,
      status,
      objectKey,
      bytes,
      sha256,
      protectionSetByMigration,
    })
    done.push({
      volumeId: volume.volumeId,
      volumeName: volume.volumeName,
      mountPath: volume.mountPath,
      backupId,
      opId,
      status,
      bytes,
      sha256,
      objectKey,
      protectionSetByMigration,
    })
  }

  if (pending) {
    return {
      status: 'PENDING',
      output: quiesceOutput(evidence, publication, {
        waiting: 'volume-backup',
        backups: progress,
      }),
      publicationCellId: evidence.migration.sourceCellId,
      publicationRevision: publication.revision,
    }
  }
  return {
    status: 'DONE',
    output: quiesceOutput(evidence, publication, { backups: done }),
    publicationCellId: evidence.migration.sourceCellId,
    publicationRevision: publication.revision,
  }
}

async function executeQuiesce(
  deps: ContainerMigrationQuiesceExecutorDeps,
  context: ContainerMigrationStepContext
): Promise<ContainerMigrationStepResult> {
  const migration = context.migration
  let evidence: MigrationShadowEvidence
  try {
    evidence = await loadFrozenEvidence(deps, migration)
  } catch (error) {
    const classified = evidenceFailure(error)
    if (classified) return classified
    throw error
  }
  if (evidence.containerCellId !== migration.sourceCellId)
    return conflictResult(
      'MIGRATION_PLACEMENT_CHANGED',
      'the container is no longer placed on the migration source cell'
    )

  const caps = await sourceCapabilities(deps.pool, migration.sourceCellId)
  if (!caps || caps.standaloneContainers !== true)
    return conflictResult(
      'MIGRATION_SOURCE_INCAPABLE',
      'the source cell lacks capability: standaloneContainers'
    )
  if (caps.containerStoppedState !== true)
    return conflictResult(
      'MIGRATION_SOURCE_INCAPABLE',
      'the source cell lacks capability: containerStoppedState'
    )
  // Prove the whole volume path before stopping the source: source
  // stopped-volume archive and backup capabilities, the target restore
  // capability, backup encryption recipients and an enabled backup
  // destination per volume. Discovering any of these missing only at
  // `moving-data` would leave the source stopped for a restore that can
  // never run. Containers without volumes skip the gate.
  const readiness = await checkMigrationVolumeReadiness({
    pool: deps.pool,
    secrets: deps.secrets,
    volumes: evidence.volumes.map((volume) => ({
      volumeId: volume.volumeId,
      volumeName: volume.name,
    })),
    sourceCapabilities: caps,
    targetCapabilities: evidence.targetCapabilities,
    backupAgeRecipients: deps.backupAgeRecipients,
    restoreRecipientPublicKey: migration.recipientPublicKey ?? deps.restoreRecipientPublicKey,
  })
  if (!readiness.ok) return volumeReadinessResult(readiness)

  const stopped = await ensureSourceStopped(deps.pool, migration)
  if (stopped.kind === 'result') return stopped.result

  const publication = await ensureStoppedSourcePublication(deps, evidence, context)
  if (publication.kind === 'result') return publication.result
  if (publication.kind === 'pending')
    return {
      status: 'PENDING',
      output: quiesceOutput(evidence, publication.publication, {
        waiting: 'source-publication',
      }),
      publicationCellId: migration.sourceCellId,
      publicationRevision: publication.publication.revision,
    }

  const noWriter = await ensureNoSourceWriter(deps, evidence, publication.publication)
  if (noWriter.kind === 'result') return noWriter.result
  if (noWriter.kind === 'pending')
    return {
      status: 'PENDING',
      output: quiesceOutput(evidence, publication.publication, {
        waiting: noWriter.waiting,
        ...(noWriter.runtime === undefined ? {} : { runtime: noWriter.runtime }),
      }),
      publicationCellId: migration.sourceCellId,
      publicationRevision: publication.publication.revision,
    }

  const volumes: FrozenQuiesceVolume[] = evidence.volumes.map((volume) => ({
    volumeId: volume.volumeId,
    volumeName: volume.name,
    mountPath: volume.mountPath,
  }))
  if (volumes.length === 0) {
    return {
      status: 'DONE',
      output: quiesceOutput(evidence, publication.publication, { backups: [] }),
      publicationCellId: migration.sourceCellId,
      publicationRevision: publication.publication.revision,
    }
  }

  const known = new Map<string, { backupId: string; opId: string }>()
  for (const volume of volumes) {
    const ensured = await ensureVolumeBackup(deps, migration, volume, context)
    if (ensured.kind === 'result') return ensured.result
    if (ensured.kind === 'busy') {
      return {
        status: 'PENDING',
        output: quiesceOutput(evidence, publication.publication, {
          waiting: 'volume-backup-busy',
          volumeId: volume.volumeId,
          activeBackupId: ensured.activeBackupId,
        }),
        publicationCellId: migration.sourceCellId,
        publicationRevision: publication.publication.revision,
      }
    }
    known.set(volume.volumeId, { backupId: ensured.backupId, opId: ensured.opId })
  }

  return finishVolumeBackups(deps, evidence, volumes, known, publication.publication)
}

/** Real executor for the `quiescing` saga state. */
export function createContainerMigrationQuiesceExecutors(
  deps: ContainerMigrationQuiesceExecutorDeps
): Pick<ContainerMigrationStepExecutors, 'quiescing'> {
  return {
    quiescing: (context) => executeQuiesce(deps, context),
  }
}
