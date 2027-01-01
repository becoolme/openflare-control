import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { payloadFactsFor, payloadKindForVolumeBackup, type PayloadKind } from './backupPayloads.js'
import { cellCapabilityMissingError } from './capabilityMissing.js'

/**
 * Cell-executed staged volume restores (issue #540). The plane owns the
 * restore record, object metadata and confirmation; the target cell downloads
 * through a short-lived presigned URL it must request separately, stages and
 * validates the archive in prepare, then applies exactly that stage after an
 * explicit management-API confirmation. No age identity, S3 credential or
 * presigned URL is ever stored in a cell op payload.
 */

export const VOLUME_RESTORE_OP_KIND = 'CONTAINER_VOLUME_RESTORE'
export const VOLUME_RESTORE_CAPABILITY = 'containerVolumeRestore'
export const VOLUME_RESTORE_PREPARE_TTL_MS = 6 * 60 * 60_000
export const VOLUME_RESTORE_APPLY_TTL_MS = 6 * 60 * 60_000
export const VOLUME_RESTORE_DOWNLOAD_URL_TTL_SEC = 15 * 60
export const DEFAULT_PRE_RESTORE_GRACE_DAYS = 7

export const RESTORE_PREPARE_ACTIVE = ['PREPARE_PENDING', 'PREPARING'] as const
export const RESTORE_APPLY_ACTIVE = ['APPLY_PENDING', 'APPLYING'] as const
export const RESTORE_ACTIVE_STATUSES = [
  ...RESTORE_PREPARE_ACTIVE,
  'READY',
  ...RESTORE_APPLY_ACTIVE,
] as const

type Db = Pool | PoolClient
type Row = Record<string, unknown>

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null)

export function mapVolumeRestore(r: Row) {
  return {
    id: String(r.id),
    backupId: String(r.backup_id),
    volumeId: String(r.volume_id),
    teamId: String(r.team_id),
    sourceCellId: String(r.source_cell_id),
    targetCellId: String(r.target_cell_id),
    containerId: String(r.container_id),
    volumeName: String(r.volume_name ?? ''),
    containerName: String(r.container_name ?? ''),
    status: String(r.status),
    destinationId: r.destination_id ? String(r.destination_id) : null,
    objectKey: String(r.object_key),
    bytes: Number(r.bytes),
    sha256: String(r.sha256),
    payloadKind: String(r.payload_kind),
    payloadFacts: payloadFactsFor(String(r.payload_kind) as PayloadKind),
    validation: String(r.validation),
    applyMode: String(r.apply_mode),
    recipientPublicKey: String(r.recipient_public_key),
    preRestoreGraceDays: Number(r.pre_restore_grace_days),
    prepareOpId: String(r.prepare_op_id),
    applyOpId: r.apply_op_id ? String(r.apply_op_id) : null,
    stageId: r.stage_id ? String(r.stage_id) : null,
    prepareResult: r.prepare_result ?? null,
    applyResult: r.apply_result ?? null,
    confirmedBy: r.confirmed_by ? String(r.confirmed_by) : null,
    confirmedAt: iso(r.confirmed_at),
    error: r.error ? String(r.error) : null,
    errorCode: r.error ? (/^((?:E|OF)_[A-Z0-9_]+):/.exec(String(r.error))?.[1] ?? null) : null,
    createdAt: iso(r.created_at)!,
    startedAt: iso(r.started_at),
    preparedAt: iso(r.prepared_at),
    applyStartedAt: iso(r.apply_started_at),
    finishedAt: iso(r.finished_at),
  }
}

export type VolumeRestoreRefusalReason =
  | 'OF_VOLUME_RESTORE_BUSY'
  | 'OF_VOLUME_RESTORE_CELL_NOT_ACTIVE'
  | 'OF_VOLUME_RESTORE_NOT_READY'
  | 'OF_VOLUME_RESTORE_CONTAINER_RUNNING'
  | 'OF_VOLUME_RESTORE_CONFIRMATION_STALE'
  | 'OF_VOLUME_RESTORE_CONFLICT'

export class VolumeRestoreRefused extends OfControlError {
  constructor(
    message: string,
    readonly reason: VolumeRestoreRefusalReason
  ) {
    super(409, message, reason)
  }
}

const CELL_ID = /^[a-z0-9][a-z0-9-]{0,62}$/
export const AGE_RECIPIENT_SHAPE = /^age1[02-9ac-hj-np-z]{58}$/

export interface RestorePrepareOptions {
  targetCellId?: string
  recipientPublicKey: string
  applyMode?: 'swap-existing' | 'require-empty'
  preRestoreGraceDays?: number
  /** Idempotent caller identity (migration attempts). */
  restoreId?: string
  opId?: string
  /** Set when a migration owns this restore. */
  migrationId?: string
}

export const VOLUME_RESTORE_ID_SHAPE = /^vres_[0-9a-f]{1,64}$/
const UUID_SHAPE = /^[0-9a-f-]{36}$/

function requireRestorableVolumeBackup(row: Row): void {
  if (
    row.status !== 'DONE' ||
    !row.object_key ||
    !row.destination_id ||
    row.bytes == null ||
    typeof row.sha256 !== 'string'
  ) {
    throw new OfControlError(
      409,
      'Only a successful, unpruned backup with verified object metadata can be restored',
      'OF_VOLUME_RESTORE_BACKUP_NOT_RESTORABLE'
    )
  }
}

/** A successful, unpruned backup row with every fact needed by a restore. */
export async function loadRestorableVolumeBackup(
  db: Db,
  volumeId: string,
  backupId: string
): Promise<Row | null> {
  const { rows } = await db.query(
    `select * from plane_volume_backups
      where id=$1 and volume_id=$2 and deleted_at is null`,
    [backupId, volumeId]
  )
  const row = rows[0] as Row | undefined
  if (!row) return null
  requireRestorableVolumeBackup(row)
  return row
}

async function requireRestoreCapableCell(db: Db, cellId: string): Promise<Row> {
  const { rows } = await db.query(
    'select cell_id, cluster_id, status, capabilities from plane_cells where cluster_id=$1',
    [cellId]
  )
  const cell = rows[0] as Row | undefined
  if (!cell) throw new OfControlError(404, 'Target cell not found', 'OF_CELL_NOT_FOUND')
  if (cell.status !== 'ACTIVE') {
    throw new VolumeRestoreRefused(
      `Target cell ${cellId} is not ACTIVE`,
      'OF_VOLUME_RESTORE_CELL_NOT_ACTIVE'
    )
  }
  const capabilities = cell.capabilities as Record<string, unknown> | null
  if (capabilities?.[VOLUME_RESTORE_CAPABILITY] !== true) {
    throw cellCapabilityMissingError(
      cellId,
      [VOLUME_RESTORE_CAPABILITY],
      capabilities,
      `Target cell lacks capability: ${VOLUME_RESTORE_CAPABILITY}`
    )
  }
  return cell
}

function validatePrepareOptions(opts: RestorePrepareOptions) {
  if (opts.targetCellId !== undefined && !CELL_ID.test(opts.targetCellId)) {
    throw new OfControlError(400, 'Invalid targetCellId')
  }
  if (!AGE_RECIPIENT_SHAPE.test(opts.recipientPublicKey)) {
    throw new OfControlError(400, 'recipientPublicKey must be an age X25519 recipient (age1…)')
  }
  if (opts.restoreId !== undefined && !VOLUME_RESTORE_ID_SHAPE.test(opts.restoreId)) {
    throw new Error('mintVolumeRestorePrepare: restoreId must match vres_<lowercase hex>')
  }
  if (opts.opId !== undefined && !UUID_SHAPE.test(opts.opId)) {
    throw new Error('mintVolumeRestorePrepare: opId must be a UUID-shaped identity')
  }
  const grace = opts.preRestoreGraceDays ?? DEFAULT_PRE_RESTORE_GRACE_DAYS
  if (!Number.isSafeInteger(grace) || grace < 1 || grace > 30) {
    throw new OfControlError(400, 'preRestoreGraceDays must be an integer between 1 and 30')
  }
  return {
    applyMode: opts.applyMode ?? 'swap-existing',
    preRestoreGraceDays: grace,
  }
}

function restoreOpPayload(row: Row, phase: 'prepare' | 'apply', stageId?: string) {
  return {
    phase,
    restoreId: String(row.id),
    backupId: String(row.backup_id),
    tenant: String(row.team_id),
    containerId: String(row.container_id),
    volumeId: String(row.volume_id),
    bytes: Number(row.bytes),
    sha256: String(row.sha256),
    payloadKind: String(row.payload_kind),
    validation: String(row.validation),
    recipientPublicKey: String(row.recipient_public_key),
    applyMode: String(row.apply_mode),
    preRestoreGraceDays: Number(row.pre_restore_grace_days),
    ...(stageId ? { stageId } : {}),
  }
}

/**
 * Mint a prepare restore and its cell op atomically. Prepare is deliberately
 * non-destructive: its payload has no target-write authority beyond creating
 * migration/runner-owned staging; the apply op does not exist yet.
 */
export async function mintVolumeRestorePrepare(
  db: Pool,
  backup: Row,
  opts: RestorePrepareOptions
): Promise<Row> {
  const options = validatePrepareOptions(opts)
  const id = opts.restoreId ?? 'vres_' + randomBytes(10).toString('hex')
  const opId = opts.opId ?? randomUUID()
  const payloadKind = payloadKindForVolumeBackup()
  const validation = payloadFactsFor(payloadKind).restore.validation
  const client = await db.connect()
  try {
    await client.query('begin')
    // Retention holds the same row lock across its object delete. Whoever
    // acquires it first therefore orders admission and cleanup: a committed
    // prepare reference makes the prune step back, and a committed tombstone
    // makes this admission report the source as unavailable instead of
    // returning success for an archive that is already gone.
    const { rows: backupRows } = await client.query(
      `select * from plane_volume_backups
        where id=$1 and volume_id=$2
        for update`,
      [backup.id, backup.volume_id]
    )
    const lockedBackup = backupRows[0] as Row | undefined
    if (!lockedBackup || lockedBackup.deleted_at != null) {
      throw new OfControlError(404, 'Backup not found', 'OF_VOLUME_BACKUP_NOT_FOUND')
    }
    requireRestorableVolumeBackup(lockedBackup)
    const targetCellId = opts.targetCellId ?? String(lockedBackup.cluster_id)
    await requireRestoreCapableCell(client, targetCellId)
    const rowForPayload = {
      id,
      backup_id: lockedBackup.id,
      team_id: lockedBackup.team_id,
      container_id: lockedBackup.container_id,
      volume_id: lockedBackup.volume_id,
      bytes: Number(lockedBackup.bytes),
      sha256: lockedBackup.sha256,
      payload_kind: payloadKind,
      validation,
      recipient_public_key: opts.recipientPublicKey,
      apply_mode: options.applyMode,
      pre_restore_grace_days: options.preRestoreGraceDays,
    }
    await client.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,'',$3,$4,$5,now() + make_interval(secs => $6::double precision / 1000))`,
      [
        opId,
        targetCellId,
        lockedBackup.volume_id,
        VOLUME_RESTORE_OP_KIND,
        restoreOpPayload(rowForPayload, 'prepare'),
        VOLUME_RESTORE_PREPARE_TTL_MS,
      ]
    )
    const { rows } = await client.query(
      `insert into plane_volume_restores
         (id, backup_id, volume_id, team_id, source_cell_id, target_cell_id, container_id,
          volume_name, container_name, destination_id, object_key, bytes, sha256,
          payload_kind, validation, apply_mode, recipient_public_key, pre_restore_grace_days,
          status, prepare_op_id, migration_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'PREPARE_PENDING',$19,$20)
       returning *`,
      [
        id,
        lockedBackup.id,
        lockedBackup.volume_id,
        lockedBackup.team_id,
        lockedBackup.cluster_id,
        targetCellId,
        lockedBackup.container_id,
        lockedBackup.volume_name ?? '',
        lockedBackup.container_name ?? '',
        lockedBackup.destination_id,
        lockedBackup.object_key,
        Number(lockedBackup.bytes),
        lockedBackup.sha256,
        payloadKind,
        validation,
        options.applyMode,
        opts.recipientPublicKey,
        options.preRestoreGraceDays,
        opId,
        opts.migrationId ?? null,
      ]
    )
    await client.query('commit')
    return rows[0] as Row
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    if ((error as { code?: string }).code === '23505') {
      throw new VolumeRestoreRefused(
        'A restore of this volume is already active',
        'OF_VOLUME_RESTORE_BUSY'
      )
    }
    throw error
  } finally {
    client.release()
  }
}

/** Mint the apply op for a validated stage after explicit confirmation. */
export async function mintVolumeRestoreApply(
  db: Pool,
  restoreId: string,
  actor: string,
  expectedStageId: string,
  options: { opId?: string } = {}
): Promise<Row> {
  if (options.opId !== undefined && !UUID_SHAPE.test(options.opId)) {
    throw new Error('mintVolumeRestoreApply: opId must be a UUID-shaped identity')
  }
  const client = await db.connect()
  try {
    await client.query('begin')
    const { rows: found } = await client.query(
      'select * from plane_volume_restores where id=$1 for update',
      [restoreId]
    )
    const row = found[0] as Row | undefined
    if (!row) {
      await client.query('rollback')
      throw new OfControlError(404, 'Volume restore not found', 'OF_VOLUME_RESTORE_NOT_FOUND')
    }
    if (row.status !== 'READY' || !row.stage_id) {
      await client.query('rollback')
      throw new VolumeRestoreRefused(
        `Volume restore is not ready to apply (status: ${String(row.status).toLowerCase()})`,
        'OF_VOLUME_RESTORE_NOT_READY'
      )
    }
    if (row.stage_id !== expectedStageId) {
      await client.query('rollback')
      throw new VolumeRestoreRefused(
        'The confirmation does not match the currently staged restore; refresh and confirm again',
        'OF_VOLUME_RESTORE_CONFIRMATION_STALE'
      )
    }
    const { rows: running } = await client.query(
      `select 1 from plane_container_instances
        where container_id=$1 and cluster_id=$2 and state='running' limit 1`,
      [row.container_id, row.target_cell_id]
    )
    if (running.length) {
      await client.query('rollback')
      throw new VolumeRestoreRefused(
        'The target container still has a running instance; stop it before applying the restore',
        'OF_VOLUME_RESTORE_CONTAINER_RUNNING'
      )
    }
    const opId = options.opId ?? randomUUID()
    await client.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,'',$3,$4,$5,now() + make_interval(secs => $6::double precision / 1000))`,
      [
        opId,
        row.target_cell_id,
        row.volume_id,
        VOLUME_RESTORE_OP_KIND,
        restoreOpPayload(row, 'apply', String(row.stage_id)),
        VOLUME_RESTORE_APPLY_TTL_MS,
      ]
    )
    const { rows: updatedRows } = await client.query(
      `update plane_volume_restores
          set status='APPLY_PENDING', apply_op_id=$2, confirmed_by=$3, confirmed_at=now()
        where id=$1 and status='READY'
        returning *`,
      [restoreId, opId, actor]
    )
    if (!updatedRows[0]) {
      await client.query('rollback')
      throw new VolumeRestoreRefused(
        'The restore changed while it was being confirmed; refresh and try again',
        'OF_VOLUME_RESTORE_CONFLICT'
      )
    }
    await client.query('commit')
    return updatedRows[0] as Row
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    if ((error as { code?: string }).code === '23505') {
      throw new VolumeRestoreRefused(
        'Another restore apply is already active for this container',
        'OF_VOLUME_RESTORE_BUSY'
      )
    }
    throw error
  } finally {
    client.release()
  }
}

/** Delivery of a prepare/apply op moves only the matching row forward. */
export async function markVolumeRestoreOpsDelivered(db: Db, opIds: readonly string[]) {
  if (opIds.length === 0) return
  await db.query(
    `update plane_volume_restores
        set status='PREPARING', started_at=coalesce(started_at, now())
      where prepare_op_id = any($1::text[]) and status='PREPARE_PENDING'`,
    [opIds]
  )
  await db.query(
    `update plane_volume_restores
        set status='APPLYING', apply_started_at=coalesce(apply_started_at, now())
      where apply_op_id = any($1::text[]) and status='APPLY_PENDING'`,
    [opIds]
  )
}

/** Active restores whose current op can no longer finish become EXPIRED. */
export async function expireStuckVolumeRestores(db: Db): Promise<number> {
  const { rows } = await db.query(
    `update plane_volume_restores r
        set status='EXPIRED', finished_at=now(),
            error=coalesce(r.error, 'the cell did not finish this restore before its operation expired')
       from plane_cell_ops o
      where ((o.id=r.prepare_op_id and r.status in ('PREPARE_PENDING','PREPARING'))
          or (o.id=r.apply_op_id and r.status in ('APPLY_PENDING','APPLYING')))
        and (o.status<>'PENDING' or (o.expires_at is not null and o.expires_at <= now()))
      returning r.id, r.prepare_op_id, r.apply_op_id, r.status`
  )
  for (const row of rows as Row[]) {
    await db.query(
      `update plane_cell_ops set status='EXPIRED', error='volume restore expired', finished_at=clock_timestamp()
        where id = any($1::text[]) and status='PENDING'`,
      [[String(row.prepare_op_id), ...(row.apply_op_id ? [String(row.apply_op_id)] : [])]]
    )
  }
  return rows.length
}
