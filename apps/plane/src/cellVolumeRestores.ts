import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { insertAuditEvent } from './audit.js'
import { readJsonOrEmpty } from './admin/context.js'
import { presignGetObject } from './s3Client.js'
import { VOLUME_RESTORE_DOWNLOAD_URL_TTL_SEC, VOLUME_RESTORE_OP_KIND } from './volumeRestores.js'
import {
  loadDestination,
  resolveRecordedDestination,
  type VolumeBackupDeps,
} from './volumeBackups.js'
import { RESTORE_VALIDATIONS } from './backupPayloads.js'

type Row = Record<string, unknown>
type CellAuth = (c: Context) => Promise<string>
type ErrorResponse = (c: Context, error: unknown) => Response

const opIdShape = z.string().regex(/^[0-9a-f-]{36}$/)
const safeIdShape = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)

const restoreDoneSchema = z
  .object({
    phase: z.enum(['prepare', 'apply']),
    restoreId: z.string().regex(/^vres_[0-9a-z]{1,64}$/),
    stageId: safeIdShape,
    validation: z.enum(RESTORE_VALIDATIONS),
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    fileCount: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    durationMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    preRestoreVolume: safeIdShape.nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.phase === 'apply' && !value.preRestoreVolume) {
      ctx.addIssue({ code: 'custom', path: ['preRestoreVolume'], message: 'Required for apply' })
    }
    if (value.phase === 'prepare' && value.preRestoreVolume) {
      ctx.addIssue({
        code: 'custom',
        path: ['preRestoreVolume'],
        message: 'Prepare has no pre-restore volume',
      })
    }
  })

export type VolumeRestoreDoneRef = z.output<typeof restoreDoneSchema>

/** Shape check of a DONE result; null = malformed. */
export function volumeRestoreDoneRef(result: unknown): VolumeRestoreDoneRef | null {
  const parsed = restoreDoneSchema.safeParse(result)
  return parsed.success ? parsed.data : null
}

/** A DONE claim must bind to the exact row, phase and staged identity. */
export async function verifyVolumeRestoreDone(
  tx: PoolClient,
  opId: string,
  ref: VolumeRestoreDoneRef
): Promise<boolean> {
  const { rows } = await tx.query(
    `select * from plane_volume_restores
      where prepare_op_id=$1 or apply_op_id=$1 for update`,
    [opId]
  )
  const row = rows[0] as Row | undefined
  if (!row || row.id !== ref.restoreId || row.validation !== ref.validation) return false
  if (ref.phase === 'prepare') {
    return (
      row.prepare_op_id === opId && ['PREPARE_PENDING', 'PREPARING'].includes(String(row.status))
    )
  }
  return (
    row.apply_op_id === opId &&
    ['APPLY_PENDING', 'APPLYING'].includes(String(row.status)) &&
    row.stage_id === ref.stageId
  )
}

async function auditRestore(
  tx: PoolClient,
  cellId: string,
  row: Row,
  action: string,
  details: Record<string, unknown>,
  outcome: 'success' | 'failed' = 'success'
) {
  await insertAuditEvent(tx, {
    actorKind: 'cell',
    actorId: cellId,
    teamId: String(row.team_id),
    action,
    resourceKind: 'volume_restore',
    resourceId: String(row.id),
    outcome,
    details: { volumeId: row.volume_id, backupId: row.backup_id, ...details },
  })
}

/** Inside the ack transaction, after the op row moved: finalize the restore phase. */
export async function applyVolumeRestoreAck(
  tx: PoolClient,
  cellId: string,
  opId: string,
  status: string,
  ref: VolumeRestoreDoneRef | null,
  error: string | null
): Promise<void> {
  if (status === 'DONE' && ref?.phase === 'prepare') {
    const { rows } = await tx.query(
      `update plane_volume_restores
          set status='READY', stage_id=$2, prepare_result=$3::jsonb, prepared_at=now(), error=null
        where prepare_op_id=$1 and status in ('PREPARE_PENDING','PREPARING')
        returning *`,
      [opId, ref.stageId, JSON.stringify(ref)]
    )
    if (rows[0]) {
      await auditRestore(tx, cellId, rows[0] as Row, 'backup.volume_restore.prepare_done', {
        opId,
        stageId: ref.stageId,
        bytes: ref.bytes,
        fileCount: ref.fileCount,
        durationMs: ref.durationMs,
      })
    }
    return
  }
  if (status === 'DONE' && ref?.phase === 'apply') {
    const { rows } = await tx.query(
      `update plane_volume_restores
          set status='DONE', apply_result=$2::jsonb, finished_at=now(), error=null
        where apply_op_id=$1 and status in ('APPLY_PENDING','APPLYING')
        returning *`,
      [opId, JSON.stringify(ref)]
    )
    if (rows[0]) {
      await auditRestore(tx, cellId, rows[0] as Row, 'backup.volume_restore.apply_done', {
        opId,
        stageId: ref.stageId,
        preRestoreVolume: ref.preRestoreVolume ?? null,
        bytes: ref.bytes,
        fileCount: ref.fileCount,
        durationMs: ref.durationMs,
      })
    }
    return
  }
  const terminal = status === 'EXPIRED' ? 'EXPIRED' : 'FAILED'
  const message = error || `the cell reported ${status}`
  const { rows } = await tx.query(
    `update plane_volume_restores
        set status=$2, error=$3, finished_at=now()
      where (prepare_op_id=$1 and status in ('PREPARE_PENDING','PREPARING'))
         or (apply_op_id=$1 and status in ('APPLY_PENDING','APPLYING'))
      returning *`,
    [opId, terminal, message]
  )
  if (rows[0]) {
    await auditRestore(
      tx,
      cellId,
      rows[0] as Row,
      'backup.volume_restore.fail',
      { opId, error: message },
      'failed'
    )
  }
}

/** The prepare op a download URL belongs to, checked against the calling cell. */
async function activePrepare(deps: VolumeBackupDeps, cellId: string, opId: string) {
  const { rows } = await deps.pool.query(
    `select r.*,
            b.destination_endpoint, b.destination_bucket, b.destination_region,
            o.cell_id as op_cell, o.kind as op_kind, o.status as op_status,
            o.expires_at as op_expires_at
       from plane_volume_restores r
       left join plane_volume_backups b on b.id=r.backup_id
       join plane_cell_ops o on o.id=r.prepare_op_id
      where r.prepare_op_id=$1`,
    [opId]
  )
  const row = rows[0] as Row | undefined
  if (!row || row.op_cell !== cellId || row.op_kind !== VOLUME_RESTORE_OP_KIND) {
    throw new OfControlError(404, 'Volume restore not found', 'OF_VOLUME_RESTORE_NOT_FOUND')
  }
  const expired = row.op_expires_at && new Date(row.op_expires_at as string).getTime() <= Date.now()
  if (
    row.op_status !== 'PENDING' ||
    expired ||
    !['PREPARE_PENDING', 'PREPARING'].includes(String(row.status))
  ) {
    throw new OfControlError(
      409,
      'Volume restore prepare is no longer active',
      'OF_VOLUME_RESTORE_NOT_ACTIVE'
    )
  }
  return row
}

export function registerCellVolumeRestoreRoutes(
  app: Hono,
  deps: VolumeBackupDeps,
  auth: CellAuth,
  errorResponse: ErrorResponse
): void {
  // Mint one short-lived GET URL for the verified archive. The URL answers
  // this request only; it is never written to the op payload, restore row,
  // logs or audit details.
  app.post('/api/internal/clusters/:clusterId/of/volume-restores/:opId/download-url', async (c) => {
    try {
      const cellId = await auth(c)
      const parsed = opIdShape.safeParse(c.req.param('opId'))
      if (!parsed.success) throw new OfControlError(400, 'Invalid restore operation id')
      await readJsonOrEmpty(c, 1024)
      const row = await activePrepare(deps, cellId, parsed.data)
      const target = row.destination_id
        ? await loadDestination(deps.pool, deps.secrets, String(row.destination_id))
        : null
      const disposition = resolveRecordedDestination(row, target)
      if (disposition.kind === 'orphaned' || disposition.kind === 'missing') {
        throw new OfControlError(
          409,
          disposition.kind === 'missing'
            ? 'The backup destination no longer exists'
            : 'The backup destination no longer points at the recorded archive location',
          'OF_VOLUME_RESTORE_NO_DESTINATION'
        )
      }
      const now = new Date()
      const url = presignGetObject(
        disposition.dest,
        String(row.object_key),
        VOLUME_RESTORE_DOWNLOAD_URL_TTL_SEC,
        now
      )
      await insertAuditEvent(deps.pool, {
        actorKind: 'cell',
        actorId: cellId,
        teamId: String(row.team_id),
        action: 'backup.volume_restore.download_url',
        resourceKind: 'volume_restore',
        resourceId: String(row.id),
        details: {
          volumeId: row.volume_id,
          backupId: row.backup_id,
          opId: row.prepare_op_id,
          objectKey: row.object_key,
        },
      })
      return c.json({
        data: {
          url,
          method: 'GET',
          expiresAt: new Date(
            now.getTime() + VOLUME_RESTORE_DOWNLOAD_URL_TTL_SEC * 1000
          ).toISOString(),
          bytes: Number(row.bytes),
          sha256: String(row.sha256),
        },
      })
    } catch (error) {
      return errorResponse(c, error)
    }
  })
}
