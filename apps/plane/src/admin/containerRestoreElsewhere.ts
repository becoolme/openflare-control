/**
 * Disaster recovery for one volume-backed standalone container whose cell has
 * explicitly been declared lost. The route does not invent a second data-mover:
 * it seeds the durable migration state machine at `moving-data` with the
 * operator-confirmed backups, so the existing staged prepare/apply executor,
 * target deployment verification and migration cutover own the dangerous work.
 */
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError, publicTcpCapabilityOf, type OfCellCapabilities } from 'openflare-control'
import type { PoolClient } from 'pg'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import { containerMigrationEndpointDigest } from '../containerMigrationEndpoints.js'
import type { ContainerMigrationJsonObject } from '../containerMigrationDriver.js'
import { newContainerMigrationId } from '../containerMigrationStore.js'
import { CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT } from '../containerMigrationState.js'
import { AGE_RECIPIENT_SHAPE, VOLUME_RESTORE_CAPABILITY } from '../volumeRestores.js'
import { volumeBackupRecoveryPoint, type VolumeBackupRecoveryPoint } from '../volumeBackups.js'
import { recordAudit, resolveAuditActor, type AuditActorKind } from '../audit.js'
import {
  type AdminDeps,
  cellId,
  parse,
  readJson,
  requireTeam,
  rows,
  s,
  withTransaction,
  type Row,
} from './context.js'
import {
  assertNoServiceConsumers,
  assertTargetCellCapabilities,
  assertTargetNameFree,
  frozenActiveDeployment,
  mapContainerMigration,
  planMigrationPublicTcp,
  recordFromRow,
} from './containerMigrations.js'
import { assertMemberContainerDeployGrant } from './standaloneContainers.js'

const restoreBackupExpectation = z
  .object({
    volumeId: z.string().regex(/^vol_[0-9a-z]{1,64}$/),
    backupId: z.string().regex(/^vbk_[0-9a-z]{1,64}$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()

export const restoreContainerElsewhereInput = z
  .object({
    targetCellId: cellId,
    backupId: z
      .string()
      .regex(/^vbk_[0-9a-z]{1,64}$/)
      .optional(),
    deploymentId: z.string().min(1).max(128),
    confirmDataLossSince: z.string().datetime({ offset: true }),
    backups: z.array(restoreBackupExpectation).min(1).max(200),
  })
  .strict()
  .superRefine((value, ctx) => {
    const volumes = new Set<string>()
    const backups = new Set<string>()
    for (const item of value.backups) {
      if (volumes.has(item.volumeId)) {
        ctx.addIssue({ code: 'custom', message: 'backups must name each volume once' })
      }
      if (backups.has(item.backupId)) {
        ctx.addIssue({ code: 'custom', message: 'backups must name each backup once' })
      }
      volumes.add(item.volumeId)
      backups.add(item.backupId)
    }
  })
export type RestoreContainerElsewhereInput = z.infer<typeof restoreContainerElsewhereInput>

interface SelectedBackup {
  volumeId: string
  volumeName: string
  mountPath: string
  backup: Row
  backupId: string
  sha256: string
  finishedAt: Date
  recoveryPoint: VolumeBackupRecoveryPoint
}

const containerNotFound = () =>
  new OfControlError(404, 'Container not found', 'OF_CONTAINER_NOT_FOUND')

function backupFinishedAt(row: Row): Date | null {
  if (row.finished_at == null) return null
  const value =
    row.finished_at instanceof Date ? row.finished_at : new Date(String(row.finished_at))
  return Number.isNaN(value.getTime()) ? null : value
}

function restorableBackup(row: Row): boolean {
  return (
    row.status === 'DONE' &&
    row.deleted_at == null &&
    typeof row.object_key === 'string' &&
    row.object_key.length > 0 &&
    row.destination_id != null &&
    row.bytes != null &&
    Number.isSafeInteger(Number(row.bytes)) &&
    Number(row.bytes) >= 0 &&
    typeof row.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(row.sha256) &&
    backupFinishedAt(row) !== null &&
    volumeBackupRecoveryPoint(row) !== null
  )
}

function backupMissing(volumeName: string): OfControlError {
  return new OfControlError(
    409,
    `Volume ${volumeName} has no completed restorable backup; restore elsewhere is refused because there is no known recovery point`,
    'OF_CONTAINER_RESTORE_BACKUP_MISSING'
  )
}

async function loadContainerForRestore(
  deps: AdminDeps,
  team: string,
  cell: string,
  name: string
): Promise<Row> {
  const [row] = await rows(
    deps,
    `select c.*, e.environment_id, e.name as environment_name, p.name as project_name
       from plane_containers c
       join plane_project_environments e on e.environment_id=c.environment_id
       join plane_projects p on p.project_id=e.project_id
      where c.team_id=$1 and c.cluster_id=$2 and c.name=$3 and c.deleted_at is null`,
    [team, cell, name]
  )
  if (!row) throw containerNotFound()
  return row
}

async function newestRestorableBackup(deps: AdminDeps, volumeId: string): Promise<Row | undefined> {
  const [row] = await rows(
    deps,
    `select * from plane_volume_backups
      where volume_id=$1 and status='DONE' and deleted_at is null
        and object_key is not null and destination_id is not null
        and bytes is not null and sha256 is not null and finished_at is not null
      order by finished_at desc, created_at desc, id desc
      limit 1`,
    [volumeId]
  )
  return row && restorableBackup(row) ? row : undefined
}

/**
 * Select one restorable backup for every frozen volume. `backupId` pins the
 * volume it belongs to; the other volumes use their newest completed backup.
 * For a multi-volume container the confirmation instant is the oldest selected
 * backup finish time, the conservative point after which data may be lost.
 */
async function selectRestoreBackups(
  deps: AdminDeps,
  container: Row,
  volumes: readonly { name: string; mountPath: string }[],
  backupId: string | undefined
): Promise<{ selected: SelectedBackup[]; dataLossSince: Date }> {
  const volumeRows = await rows(
    deps,
    `select volume_id, name from plane_container_volumes
      where container_id=$1 and deleted_at is null and purged_at is null`,
    [container.container_id]
  )
  const byName = new Map(volumeRows.map((row) => [s(row.name), row]))
  let pinned: Row | undefined
  if (backupId !== undefined) {
    const [row] = await rows(deps, 'select * from plane_volume_backups where id=$1', [backupId])
    const ownedVolumeIds = new Set(volumeRows.map((volume) => s(volume.volume_id)))
    if (
      !row ||
      row.deleted_at != null ||
      !ownedVolumeIds.has(s(row.volume_id)) ||
      s(row.container_id) !== s(container.container_id) ||
      s(row.team_id) !== s(container.team_id)
    ) {
      throw new OfControlError(404, 'Volume backup not found', 'OF_VOLUME_BACKUP_NOT_FOUND')
    }
    if (!restorableBackup(row)) {
      throw new OfControlError(
        409,
        'Only a successful, unpruned backup with verified object metadata can be restored',
        'OF_VOLUME_RESTORE_BACKUP_NOT_RESTORABLE'
      )
    }
    pinned = row
  }

  const selected: SelectedBackup[] = []
  for (const volume of volumes) {
    const live = byName.get(volume.name)
    if (!live) {
      throw new OfControlError(
        409,
        `Frozen volume ${volume.name} has no live volume row; restore elsewhere cannot name the volume to restore`,
        'OF_CONTAINER_MIGRATION_VOLUME_MISSING'
      )
    }
    const volumeId = s(live.volume_id)
    const backup =
      pinned && s(pinned.volume_id) === volumeId
        ? pinned
        : await newestRestorableBackup(deps, volumeId)
    if (!backup) throw backupMissing(volume.name)
    const finishedAt = backupFinishedAt(backup)
    const recoveryPoint = volumeBackupRecoveryPoint(backup)
    if (!finishedAt || !recoveryPoint) throw backupMissing(volume.name)
    selected.push({
      volumeId,
      volumeName: volume.name,
      mountPath: volume.mountPath,
      backup,
      backupId: s(backup.id),
      sha256: s(backup.sha256),
      finishedAt,
      recoveryPoint,
    })
  }
  if (pinned && !selected.some((entry) => entry.backupId === s(pinned.id))) {
    throw new OfControlError(
      409,
      'The pinned backup does not belong to a volume in the frozen deployment that would be restored',
      'OF_VOLUME_RESTORE_BACKUP_NOT_RESTORABLE'
    )
  }
  const dataLossSince = new Date(
    Math.min(...selected.map((entry) => entry.recoveryPoint.at.getTime()))
  )
  return { selected, dataLossSince }
}

/** The operator's confirmation names the frozen deployment and the exact
 * backup identity/digest selected for every volume. Comparing the submitted
 * expectation with the selection computed now refuses a request that raced a
 * newer backup of any volume (including a non-minimum one whose timestamp
 * would not move the recovery point). */
function assertSelectionBound(
  body: RestoreContainerElsewhereInput,
  frozen: { deploymentId: string },
  chosen: { selected: SelectedBackup[]; dataLossSince: Date }
): void {
  if (body.deploymentId !== frozen.deploymentId) {
    throw new OfControlError(
      409,
      'The active deployment changed since this restore was confirmed; fetch the latest container and backup state and confirm again',
      'OF_CONTAINER_RESTORE_CONFIRMATION_STALE'
    )
  }
  const expected = new Map(body.backups.map((item) => [item.volumeId, item]))
  if (expected.size !== chosen.selected.length) {
    throw new OfControlError(
      409,
      'The set of selected volume backups changed since this restore was confirmed; fetch the latest backup state and confirm again',
      'OF_CONTAINER_RESTORE_CONFIRMATION_STALE'
    )
  }
  for (const entry of chosen.selected) {
    const item = expected.get(entry.volumeId)
    if (!item || item.backupId !== entry.backupId || item.sha256 !== entry.sha256) {
      throw new OfControlError(
        409,
        `The selected backup of volume ${entry.volumeName} changed since this restore was confirmed; fetch the latest backup state and confirm again`,
        'OF_CONTAINER_RESTORE_CONFIRMATION_STALE'
      )
    }
  }
}

function assertConfirmation(selected: { dataLossSince: Date; confirm: Date }): void {
  if (selected.confirm.getTime() !== selected.dataLossSince.getTime()) {
    throw new OfControlError(
      409,
      `confirmDataLossSince must equal the recovery point that will be restored (${selected.dataLossSince.toISOString()}); fetch the latest backup state and confirm again`,
      'OF_CONTAINER_RESTORE_CONFIRMATION_STALE'
    )
  }
}

async function insertMigrationEvent(
  db: PoolClient,
  migrationId: string,
  details: ContainerMigrationJsonObject,
  actorKind: AuditActorKind,
  actorId: string
): Promise<void> {
  await db.query(
    `insert into plane_container_migration_events
       (migration_id, kind, state, actor_kind, actor_id, details)
     values ($1,'state','moving-data',$2,$3,$4::jsonb)`,
    [migrationId, actorKind, actorId, JSON.stringify(details)]
  )
}

export function registerContainerRestoreElsewhere(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/containers'

  app.post(`${base}/:name/restore-elsewhere`, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const body = parse(restoreContainerElsewhereInput, await readJson(c))
    if (body.targetCellId === cell) {
      throw new OfControlError(
        400,
        'Invalid request: targetCellId must differ from the lost source cell'
      )
    }
    await requireTeam(deps, team)
    const container = await loadContainerForRestore(deps, team, cell, name)
    const containerName = s(container.name)

    const frozen = await frozenActiveDeployment(deps, container)
    if (frozen.spec.volumes.length === 0) {
      throw new OfControlError(
        409,
        'Container has no volumes in its frozen deployment; there is no volume backup recovery point to restore',
        'OF_CONTAINER_RESTORE_NO_VOLUMES'
      )
    }
    const chosen = await selectRestoreBackups(deps, container, frozen.spec.volumes, body.backupId)
    assertSelectionBound(body, frozen, chosen)
    assertConfirmation({
      dataLossSince: chosen.dataLossSince,
      confirm: new Date(body.confirmDataLossSince),
    })

    const actor = resolveAuditActor(c)
    const migrationId = newContainerMigrationId()
    const protectionActor = `system:container-migration-driver:${migrationId}`

    let migrationRow: Row
    let resumed = false
    try {
      migrationRow = await withTransaction(deps, async (db) => {
        // Member authorization is re-evaluated inside the transaction because
        // creation can wait on cell, container, volume and backup row locks.
        // The share locks then keep the admitted grant stable until commit.
        await assertMemberContainerDeployGrant(db, c, team, deps)
        // Cell rows come before the container row, matching the mutation /
        // publication path (cell lock first, then the container row). Lock the
        // two cells in ascending id order so opposite-direction restores
        // cannot wait on one another's second cell.
        const cellRows: Row[] = []
        for (const lockedCellId of [...new Set([cell, body.targetCellId])].sort()) {
          const [lockedCell] = await rows(
            db,
            'select cluster_id, status, capabilities from plane_cells where cluster_id=$1 for update',
            [lockedCellId]
          )
          if (lockedCell) cellRows.push(lockedCell)
        }
        const [lockedContainer] = await rows(
          db,
          `select container_id, team_id, cluster_id, environment_id, name, status, active_deployment_id
             from plane_containers where container_id=$1 and deleted_at is null for update`,
          [container.container_id]
        )
        if (
          !lockedContainer ||
          s(lockedContainer.team_id) !== team ||
          s(lockedContainer.cluster_id) !== cell ||
          s(lockedContainer.name) !== containerName
        )
          throw containerNotFound()
        // Retry safety without an input-supplied idempotency key: at most one
        // active migration can exist per container, and creation quiesces the
        // row. If this exact restore is already in flight — the response was
        // lost after commit, or the operator repeated the same confirmation —
        // return it instead of refusing merely because the row was stopped.
        // A terminal migration never matches here, so a deliberate re-attempt
        // after rollback creates a fresh restore.
        const [activeMigration] = await rows(
          db,
          `select * from plane_container_migrations
            where container_id=$1 and state not in ('done','rolled-back') limit 1`,
          [container.container_id]
        )
        if (activeMigration) {
          const activeVolumes = await rows(
            db,
            `select volume_id, backup_id, backup_sha256 from plane_container_migration_volumes
              where migration_id=$1`,
            [activeMigration.migration_id]
          )
          const activeBackups = new Map(
            activeVolumes.map((row) => [
              s(row.volume_id),
              { backupId: s(row.backup_id), sha256: s(row.backup_sha256) },
            ])
          )
          const sameRestore =
            s(activeMigration.origin_kind) === 'lost-cell-restore' &&
            s(activeMigration.source_cell_id) === cell &&
            s(activeMigration.target_cell_id) === body.targetCellId &&
            s(activeMigration.deployment_id) === frozen.deploymentId &&
            activeBackups.size === chosen.selected.length &&
            chosen.selected.every((entry) => {
              const active = activeBackups.get(entry.volumeId)
              return active?.backupId === entry.backupId && active.sha256 === entry.sha256
            })
          if (sameRestore) {
            resumed = true
            return activeMigration
          }
          throw new OfControlError(
            409,
            'An active migration already exists for this container',
            'OF_CONTAINER_MIGRATION_ACTIVE_EXISTS'
          )
        }
        if (s(lockedContainer.status) === 'STOPPED') {
          throw new OfControlError(
            409,
            'Container is stopped; start it before restoring it elsewhere',
            'OF_CONTAINER_STOPPED'
          )
        }
        if (s(lockedContainer.status) !== 'ACTIVE') {
          throw new OfControlError(
            409,
            `Container is ${s(lockedContainer.status)}; only an active container can be restored elsewhere`,
            'OF_CONTAINER_NOT_ACTIVE'
          )
        }
        if (s(lockedContainer.active_deployment_id) !== frozen.deploymentId) {
          throw new OfControlError(
            409,
            'Active deployment changed while the restore was being created; fetch the latest container and backup state and confirm again',
            'OF_CONTAINER_MIGRATION_DEPLOYMENT_NOT_FROZEN'
          )
        }
        await assertNoServiceConsumers(db, lockedContainer)
        const selectedVolumeIds = chosen.selected.map((entry) => entry.volumeId).sort()
        const lockedVolumes = await rows(
          db,
          `select volume_id from plane_container_volumes
            where container_id=$1 and deleted_at is null and purged_at is null
            order by volume_id
            for update`,
          [container.container_id]
        )
        const lockedVolumeIds = lockedVolumes.map((row) => s(row.volume_id)).sort()
        if (
          lockedVolumeIds.length !== selectedVolumeIds.length ||
          lockedVolumeIds.some((id, index) => id !== selectedVolumeIds[index])
        ) {
          throw new OfControlError(
            409,
            'The live volume set changed while the restore was being created; fetch the latest backup state and confirm again',
            'OF_CONTAINER_MIGRATION_VOLUME_MISSING'
          )
        }
        const sourceNow = cellRows.find((row) => s(row.cluster_id) === cell)
        const targetNow = cellRows.find((row) => s(row.cluster_id) === body.targetCellId)
        if (s(sourceNow?.status ?? '') !== 'LOST') {
          throw new OfControlError(
            409,
            'Restore elsewhere is refused until the source cell has explicitly been declared LOST',
            'OF_CONTAINER_RESTORE_SOURCE_NOT_LOST'
          )
        }
        if (!targetNow) {
          throw new OfControlError(
            404,
            'Target cell not found',
            'OF_CONTAINER_MIGRATION_TARGET_NOT_FOUND'
          )
        }
        if (s(targetNow.status ?? 'ACTIVE') !== 'ACTIVE') {
          throw new OfControlError(
            409,
            `Target cell is ${s(targetNow.status)} and refuses new placements`,
            'OF_CONTAINER_MIGRATION_TARGET_NOT_ACTIVE'
          )
        }
        const restoreRecipient = deps.backupAgeRecipients?.[0]
        if (!restoreRecipient || !AGE_RECIPIENT_SHAPE.test(restoreRecipient)) {
          throw new OfControlError(
            409,
            'Volume restore encryption is not configured: configure OPENFLARE_BACKUP_AGE_RECIPIENTS and provision its matching age identity on the target runner',
            'OF_CONTAINER_MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED'
          )
        }
        // Public exposures and verified hostnames are container mutations that
        // take the same container row lock. Re-read them here, then bind the
        // resulting endpoint plan into the migration row; an exposure racing
        // creation either commits first and is represented, or blocks until
        // the active migration exists and is refused.
        const lockedPublicPorts = await rows(
          db,
          `select port_name, host_port, allow_cidrs from plane_container_public_ports
            where container_id=$1 and released_at is null order by port_name`,
          [container.container_id]
        )
        const targetCapabilities = (targetNow.capabilities as OfCellCapabilities | null) ?? null
        assertTargetCellCapabilities(
          body.targetCellId,
          targetCapabilities,
          frozen.spec,
          lockedPublicPorts
        )
        if (targetCapabilities?.[VOLUME_RESTORE_CAPABILITY] !== true) {
          throw cellCapabilityMissingError(
            body.targetCellId,
            [VOLUME_RESTORE_CAPABILITY],
            targetCapabilities,
            `Target cell lacks capability: ${VOLUME_RESTORE_CAPABILITY}`
          )
        }
        const [verified] = await rows(
          db,
          "select 1 from plane_hostnames where container_id=$1 and status='VERIFIED' limit 1",
          [container.container_id]
        )
        if (verified) {
          const [edge] = await rows(
            db,
            'select endpoints from plane_cell_endpoints where cell_id=$1',
            [body.targetCellId]
          )
          const endpoints = edge?.endpoints
          if (!Array.isArray(endpoints) || endpoints.length === 0)
            throw new OfControlError(
              409,
              'Target cell has no registered edge endpoint for the verified hostnames of this container',
              'OF_CONTAINER_MIGRATION_TARGET_NO_EDGE'
            )
        }
        await assertTargetNameFree(db, lockedContainer, body.targetCellId)
        const sourceCapabilities = (sourceNow?.capabilities as OfCellCapabilities | null) ?? null
        const sourcePool = publicTcpCapabilityOf(sourceCapabilities)
        const targetPool = publicTcpCapabilityOf(targetCapabilities)
        const publicTcpPlan = await planMigrationPublicTcp(db, {
          targetCellId: body.targetCellId,
          sourceAddress: sourcePool?.address ?? null,
          targetAddress: targetPool?.address ?? null,
          targetPoolRange: targetPool?.portRange ?? null,
          targetCapabilities,
          publicPorts: lockedPublicPorts,
        })
        const confirmationDigest = containerMigrationEndpointDigest({
          targetCellId: body.targetCellId,
          publicTcpPlan,
        })

        // Re-read and lock the exact backup rows before the migration becomes
        // visible. Newest-per-volume backups are already retention anchors;
        // protection here additionally keeps an explicitly selected older
        // backup stable while the staged restore runs.
        const protectionOwned = new Set<string>()
        for (const entry of [...chosen.selected].sort((a, b) =>
          a.backupId.localeCompare(b.backupId)
        )) {
          if (body.backupId !== entry.backupId) {
            const [newest] = await rows(
              db,
              `select id from plane_volume_backups
                where volume_id=$1 and status='DONE' and deleted_at is null
                  and object_key is not null and destination_id is not null
                  and bytes is not null and sha256 is not null and finished_at is not null
                order by finished_at desc, created_at desc, id desc
                limit 1`,
              [entry.volumeId]
            )
            if (!newest || s(newest.id) !== entry.backupId) {
              throw new OfControlError(
                409,
                `A newer completed backup of volume ${entry.volumeName} became visible while the restore was being created; confirm the recovery point again`,
                'OF_CONTAINER_RESTORE_CONFIRMATION_STALE'
              )
            }
          }
          const [lockedBackup] = await rows(
            db,
            'select * from plane_volume_backups where id=$1 and volume_id=$2 for update',
            [entry.backupId, entry.volumeId]
          )
          if (!lockedBackup || !restorableBackup(lockedBackup)) {
            throw new OfControlError(
              409,
              `The selected backup of volume ${entry.volumeName} is no longer restorable; fetch the latest backup state and confirm again`,
              'OF_CONTAINER_RESTORE_CONFIRMATION_STALE'
            )
          }
          const finishedAt = backupFinishedAt(lockedBackup)
          const recoveryPoint = volumeBackupRecoveryPoint(lockedBackup)
          if (
            !finishedAt ||
            finishedAt.getTime() !== entry.finishedAt.getTime() ||
            s(lockedBackup.sha256) !== entry.sha256 ||
            s(lockedBackup.object_key) !== s(entry.backup.object_key) ||
            Number(lockedBackup.bytes) !== Number(entry.backup.bytes) ||
            !recoveryPoint ||
            recoveryPoint.at.getTime() !== entry.recoveryPoint.at.getTime() ||
            recoveryPoint.basis !== entry.recoveryPoint.basis ||
            recoveryPoint.uncertain !== entry.recoveryPoint.uncertain ||
            recoveryPoint.consistency !== entry.recoveryPoint.consistency
          ) {
            throw new OfControlError(
              409,
              `The selected backup of volume ${entry.volumeName} changed while the restore was being created; confirm the recovery point again`,
              'OF_CONTAINER_RESTORE_CONFIRMATION_STALE'
            )
          }
          if (lockedBackup.protected !== true) {
            const updated = await db.query(
              `update plane_volume_backups
                  set protected=true, protected_at=now(), protected_by=$2
                where id=$1 and protected=false`,
              [entry.backupId, protectionActor]
            )
            if ((updated.rowCount ?? 0) === 1) protectionOwned.add(entry.backupId)
          }
        }

        // The lost source skipped quiescing because no cell can acknowledge it.
        // Stop the canonical row in the control plane instead: if the cell is
        // activated again before cutover, the ordinary projection already keeps
        // the old instance stopped rather than reviving it beside the restore.
        await db.query(
          `update plane_containers set status='STOPPED', updated_at=now()
            where container_id=$1 and deleted_at is null and status='ACTIVE'`,
          [container.container_id]
        )
        const inserted = await db.query(
          `insert into plane_container_migrations
             (migration_id, container_id, team_id, environment_id, source_cell_id, target_cell_id,
              state, deployment_id, image_digest, spec_sha256, env_snapshot_id, env_secret_meta, source_commit,
              caller_key, public_tcp_plan, confirmation_digest, cutover_mode, source_retention_hours,
              origin_kind, actor_kind, actor_id)
           values ($1,$2,$3,$4,$5,$6,'moving-data',$7,$8,$9,$10,$11::jsonb,$12,$13,$14::jsonb,$15,'automatic',$16,
                   'lost-cell-restore',$17,$18)
           returning *`,
          [
            migrationId,
            container.container_id,
            team,
            container.environment_id,
            cell,
            body.targetCellId,
            frozen.deploymentId,
            frozen.imageDigest,
            frozen.specSha256,
            frozen.envSnapshotId,
            JSON.stringify(frozen.envSecretMeta),
            frozen.sourceCommit,
            `restore-elsewhere:${migrationId}`,
            JSON.stringify(publicTcpPlan),
            confirmationDigest,
            CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT,
            actor.kind,
            actor.id,
          ]
        )
        const row = inserted.rows[0] as Row | undefined
        if (!row) throw new Error('restore-elsewhere migration insert returned no row')
        for (const entry of chosen.selected) {
          await db.query(
            `insert into plane_container_migration_volumes
               (migration_id, volume_id, volume_name, mount_path, backup_id, backup_op_id,
                backup_status, backup_object_key, backup_bytes, backup_sha256,
                backup_protected_by_migration, updated_at)
             values ($1,$2,$3,$4,$5,$6,'DONE',$7,$8,$9,$10,now())`,
            [
              migrationId,
              entry.volumeId,
              entry.volumeName,
              entry.mountPath,
              entry.backupId,
              entry.backup.op_id == null ? null : s(entry.backup.op_id),
              s(entry.backup.object_key),
              Number(entry.backup.bytes),
              s(entry.backup.sha256),
              protectionOwned.has(entry.backupId),
            ]
          )
        }
        await insertMigrationEvent(
          db,
          migrationId,
          {
            created: true,
            originKind: 'lost-cell-restore',
            recoveryPoint: chosen.dataLossSince.toISOString(),
            recoveryPointUncertain: chosen.selected.some((entry) => entry.recoveryPoint.uncertain),
            backups: chosen.selected.map((entry) => ({
              volumeId: entry.volumeId,
              volumeName: entry.volumeName,
              backupId: entry.backupId,
              sha256: entry.sha256,
              finishedAt: entry.finishedAt.toISOString(),
              recoveryPoint: entry.recoveryPoint.at.toISOString(),
              recoveryPointBasis: entry.recoveryPoint.basis,
              recoveryPointUncertain: entry.recoveryPoint.uncertain,
              capturedAt: entry.recoveryPoint.capturedAt?.toISOString() ?? null,
              capturedUntil: entry.recoveryPoint.capturedUntil?.toISOString() ?? null,
            })),
          },
          actor.kind,
          actor.id
        )
        await recordAudit(
          c,
          {
            teamId: team,
            action: 'container.restore_elsewhere',
            resourceKind: 'container',
            resourceId: s(container.container_id),
            details: {
              name: containerName,
              sourceCellId: cell,
              targetCellId: body.targetCellId,
              migrationId,
              recoveryPoint: chosen.dataLossSince.toISOString(),
              recoveryPointUncertain: chosen.selected.some(
                (entry) => entry.recoveryPoint.uncertain
              ),
              backups: chosen.selected.map((entry) => ({
                volumeId: entry.volumeId,
                volumeName: entry.volumeName,
                backupId: entry.backupId,
                sha256: entry.sha256,
                finishedAt: entry.finishedAt.toISOString(),
                recoveryPoint: entry.recoveryPoint.at.toISOString(),
                recoveryPointBasis: entry.recoveryPoint.basis,
                recoveryPointUncertain: entry.recoveryPoint.uncertain,
              })),
            },
          },
          db
        )
        return row
      })
    } catch (error) {
      if (
        (error as { code?: unknown; constraint?: unknown })?.code === '23505' &&
        String((error as { constraint?: unknown }).constraint ?? '') ===
          'plane_container_migrations_one_active'
      ) {
        throw new OfControlError(
          409,
          'An active migration already exists for this container',
          'OF_CONTAINER_MIGRATION_ACTIVE_EXISTS'
        )
      }
      throw error
    }

    const record = recordFromRow(migrationRow)
    return c.json(
      {
        data: {
          migration: mapContainerMigration(record, containerName),
          recoveryPoint: chosen.dataLossSince.toISOString(),
          recoveryPointUncertain: chosen.selected.some((entry) => entry.recoveryPoint.uncertain),
          volumes: chosen.selected.map((entry) => ({
            volumeId: entry.volumeId,
            volumeName: entry.volumeName,
            backupId: entry.backupId,
            backupSha256: entry.sha256,
            backupFinishedAt: entry.finishedAt.toISOString(),
            recoveryPoint: entry.recoveryPoint.at.toISOString(),
            recoveryPointBasis: entry.recoveryPoint.basis,
            recoveryPointUncertain: entry.recoveryPoint.uncertain,
            capturedAt: entry.recoveryPoint.capturedAt?.toISOString() ?? null,
            capturedUntil: entry.recoveryPoint.capturedUntil?.toISOString() ?? null,
            captureConsistency: entry.recoveryPoint.consistency,
          })),
          ...(resumed ? { resumed: true } : {}),
        },
      },
      resumed ? 200 : 201
    )
  })
}
