import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { auditHint, recordAudit } from '../audit.js'
import { presignGetObject } from '../s3Client.js'
import {
  VOLUME_BACKUP_CAPABILITY,
  VOLUME_BACKUP_DOWNLOAD_URL_TTL_SEC,
  defaultStopContainer,
  loadDestination,
  loadLiveVolume,
  mapPolicy,
  mapVolumeBackup,
  mintVolumeBackup,
  nextRunAt,
  resolveRecordedDestination,
  setVolumeBackupProtected,
  type LoadedDestination,
} from '../volumeBackups.js'
import {
  AGE_RECIPIENT_SHAPE,
  loadRestorableVolumeBackup,
  mapVolumeRestore,
  mintVolumeRestoreApply,
  mintVolumeRestorePrepare,
} from '../volumeRestores.js'
import { type AdminDeps, parse, readJson, readJsonOrEmpty, rows, type Row } from './context.js'

export const volumeIdShape = z.string().regex(/^vol_[0-9a-z]{1,64}$/)
export const backupIdShape = z.string().regex(/^vbk_[0-9a-z]{1,64}$/)
const volumeIds = z.array(volumeIdShape).min(1).max(200)

export const backupSettingsInput = z
  .object({
    scheduleHours: z.number().int().min(0).max(720).nullable().optional(),
    retentionCount: z.number().int().min(1).max(1000).nullable().optional(),
    retentionDays: z.number().int().min(0).max(3650).nullable().optional(),
  })
  .strict()

export const volumeBackupPolicyInput = z
  .object({
    volumeIds,
    enabled: z.boolean(),
    intervalHours: z.number().int().min(1).max(720).nullable().optional(),
    dailyAtUtc: z.number().int().min(0).max(23).nullable().optional(),
    stopContainer: z.boolean().optional(),
    beforeDeploy: z.boolean().optional(),
    beforeDeployMode: z.enum(['always', 'image-major']).optional(),
    retentionCount: z.number().int().min(1).max(1000),
    retentionDays: z.number().int().min(0).max(3650),
    destinationId: z.string().min(1).max(64).nullable().optional(),
  })
  .strict()
  .refine((v) => (v.intervalHours == null) !== (v.dailyAtUtc == null), {
    message: 'Exactly one of intervalHours or dailyAtUtc is required',
  })

export const volumeBackupRunInput = z.object({ stopContainer: z.boolean().optional() }).strict()
export const volumeBackupPolicyDeleteInput = z.object({ volumeIds }).strict()
export const volumeBackupProtectionInput = z.object({ protected: z.boolean() }).strict()

/** Exact-volume inventory lookup used by app detail pages. The comma-separated
 * form keeps the public read a single GET while the same 200-volume bound as
 * policy batching caps the fan-out. */
export const volumeBackupListQuery = z
  .object({
    volumeIds: z
      .string()
      .regex(/^vol_[0-9a-z]{1,64}(?:,vol_[0-9a-z]{1,64}){0,199}$/)
      .optional(),
  })
  .strict()

const HISTORY_DEFAULT_LIMIT = 100
const HISTORY_MAX_LIMIT = 1000
const HISTORY_CURSOR_SHAPE = /^[A-Za-z0-9_-]{1,512}$/
const HISTORY_CURSOR_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/

function validHistoryCursorTime(value: string): boolean {
  const match = HISTORY_CURSOR_TIME.exec(value)
  if (!match) return false
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const hour = Number(hourText)
  const minute = Number(minuteText)
  const second = Number(secondText)
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59)
    return false
  const date = new Date(0)
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCFullYear(year, month - 1, day)
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

/** History pages are ordered by `(created_at desc, id desc)` and position with
 * an opaque cursor carrying that tuple. The cursor timestamp keeps Postgres
 * microseconds so equal-millisecond rows are never skipped or repeated. */
export const volumeBackupHistoryQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(HISTORY_MAX_LIMIT).optional(),
    cursor: z.string().regex(HISTORY_CURSOR_SHAPE, 'Invalid backup history cursor').optional(),
    filter: z.enum(['recoverable', 'protected']).optional(),
  })
  .strict()

interface VolumeBackupHistoryCursor {
  createdAt: string
  id: string
}

const historyCursorPayload = z
  .object({
    createdAt: z.string().refine(validHistoryCursorTime, 'Invalid backup history cursor'),
    id: z.string().min(1).max(256),
  })
  .strict()

export function encodeVolumeBackupHistoryCursor(cursor: VolumeBackupHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

export function decodeVolumeBackupHistoryCursor(raw: string): VolumeBackupHistoryCursor {
  const invalid = () => new OfControlError(400, 'Invalid backup history cursor')
  if (!HISTORY_CURSOR_SHAPE.test(raw)) throw invalid()
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw invalid()
  }
  const result = historyCursorPayload.safeParse(parsed)
  if (!result.success) throw invalid()
  return result.data
}

export const restoreIdShape = z.string().regex(/^vres_[0-9a-f]{1,64}$/)
const restoreStageIdShape = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)

/** Row cap for the volume listing and, independently, for the orphan-archive
 * listing. Both must stay bounded so a poll cannot grow with every volume or
 * backup the plane has ever recorded. */
const VOLUME_BACKUP_LIST_LIMIT = 2000
/** Row cap for one volume's staged restore history; `truncated` reports overflow. */
const VOLUME_RESTORE_LIST_LIMIT = 100

export const volumeRestorePrepareInput = z
  .object({
    targetCellId: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
    recipientPublicKey: z.string().regex(AGE_RECIPIENT_SHAPE),
    applyMode: z.enum(['swap-existing', 'require-empty']).optional(),
    preRestoreGraceDays: z.number().int().min(1).max(30).optional(),
  })
  .strict()

/** Apply is destructive. Requiring both the boolean and the staged identity
 * binds the click/acknowledgement to the exact validated stage being applied,
 * rather than to whichever stage happens to be current when the request lands. */
export const volumeRestoreApplyInput = z
  .object({ confirm: z.literal(true), stageId: restoreStageIdShape })
  .strict()

export function mapBackupSettings(r: Row | undefined) {
  return {
    scheduleHours: r?.schedule_hours == null ? null : Number(r.schedule_hours),
    retentionCount: r?.retention_count == null ? null : Number(r.retention_count),
    retentionDays: r?.retention_days == null ? null : Number(r.retention_days),
    updatedAt: r?.updated_at ? new Date(r.updated_at as string).toISOString() : null,
  }
}

/**
 * Backup settings and container volume backups (volume-backup design §2–§3).
 * Registered before `registerBackups`: its `/api/v1/backups/:id` routes
 * would otherwise capture `settings` and `volumes` as job ids.
 */
export function registerVolumeBackups(app: Hono, deps: AdminDeps): void {
  // ---- system backup settings ---------------------------------------------

  app.get('/api/v1/backups/settings', async (c) => {
    const [row] = await rows(deps, 'select * from plane_backup_settings where id=1')
    return c.json({ data: { settings: mapBackupSettings(row) } })
  })

  app.put('/api/v1/backups/settings', async (c) => {
    const body = parse(backupSettingsInput, await readJson(c))
    const [row] = await rows(
      deps,
      `insert into plane_backup_settings (id, schedule_hours, retention_count, retention_days, updated_at)
       values (1,$1,$2,$3,now())
       on conflict (id) do update set schedule_hours=excluded.schedule_hours,
         retention_count=excluded.retention_count, retention_days=excluded.retention_days,
         updated_at=now()
       returning *`,
      [body.scheduleHours ?? null, body.retentionCount ?? null, body.retentionDays ?? null]
    )
    const settings = mapBackupSettings(row)
    auditHint(c, { resourceKind: 'backup_settings', resourceId: 'system', details: settings })
    return c.json({ data: { settings } })
  })

  // ---- container volumes --------------------------------------------------

  app.get('/api/v1/backups/volumes', async (c) => {
    const query = parse(volumeBackupListQuery, c.req.query())
    const lookupIds = query.volumeIds ? [...new Set(query.volumeIds.split(','))] : null
    const volumes = await rows(
      deps,
      `select v.volume_id, v.team_id, v.cluster_id, v.container_id, v.name, v.size_gb,
              v.used_bytes, v.used_bytes_at,
              v.deleted_at, v.purged_at, c.name as container_name, c.template_id,
              d.spec, cl.capabilities,
              p.enabled as p_enabled, p.interval_hours, p.daily_at_utc, p.stop_container,
              p.before_deploy, p.before_deploy_mode,
              p.retention_count, p.retention_days, p.destination_id, p.next_run_at,
              p.updated_at, p.updated_by
         from plane_container_volumes v
         join plane_containers c on c.container_id=v.container_id
         left join plane_container_deployments d on d.deployment_id=c.active_deployment_id
         left join plane_cells cl on cl.cluster_id=v.cluster_id
         left join plane_volume_backup_policies p on p.volume_id=v.volume_id
        where (v.purged_at is null
           or exists (select 1 from plane_volume_backups b
                       where b.volume_id=v.volume_id and b.status='DONE' and b.deleted_at is null
                         and b.object_key is not null and b.destination_id is not null
                         and b.bytes is not null and b.sha256 is not null and b.finished_at is not null))
          and ($1::text[] is null or v.volume_id = any($1::text[]))
        order by v.team_id, c.name, v.name, v.volume_id
        limit $2`,
      [lookupIds, VOLUME_BACKUP_LIST_LIMIT + 1]
    )
    const volumesTruncated = volumes.length > VOLUME_BACKUP_LIST_LIMIT
    if (volumesTruncated) volumes.length = VOLUME_BACKUP_LIST_LIMIT
    const listedVolumeIds = volumes.map((r) => String(r.volume_id))
    // Only the listed volumes need their newest backup rows: an unfiltered
    // DISTINCT ON scans the whole history (up to retention_count rows per
    // volume ever backed up) on every poll, for rows the response cannot show.
    const latest =
      listedVolumeIds.length === 0
        ? []
        : await rows(
            deps,
            `select distinct on (volume_id) * from plane_volume_backups
              where volume_id = any($1::text[])
              order by volume_id, created_at desc, id desc`,
            [listedVolumeIds]
          )
    const lastByVolume = new Map(latest.map((r) => [String(r.volume_id), r]))
    const lastDone =
      listedVolumeIds.length === 0
        ? []
        : await rows(
            deps,
            `select distinct on (volume_id) * from plane_volume_backups
              where volume_id = any($1::text[]) and status='DONE' and deleted_at is null
                and object_key is not null and destination_id is not null
                and bytes is not null and sha256 is not null and finished_at is not null
              order by volume_id, finished_at desc, created_at desc, id desc`,
            [listedVolumeIds]
          )
    const doneByVolume = new Map(lastDone.map((r) => [String(r.volume_id), r]))
    // Archives whose volume row is gone entirely (container hard-deleted)
    // stay listed from their denormalised names until retention removes them.
    // Orphanhood is checked against the complete volume relation, not only the
    // page above: a live volume beyond the cap is absent from this response,
    // but it must not reappear with synthetic deletion flags when a caller
    // pages or looks it up. This listing is capped on its own so the response
    // stays proportional to the volume-list cap instead of every archive ever
    // taken.
    const orphanArchives = await rows(
      deps,
      `select distinct on (b.volume_id) b.*,
              (select to_jsonb(d) from plane_volume_backups d
                where d.volume_id=b.volume_id and d.status='DONE' and d.deleted_at is null
                  and d.object_key is not null and d.destination_id is not null
                  and d.bytes is not null and d.sha256 is not null and d.finished_at is not null
                order by d.finished_at desc, d.created_at desc, d.id desc limit 1) as last_done_backup
         from plane_volume_backups b
        where not exists (select 1 from plane_container_volumes v
                           where v.volume_id=b.volume_id)
          and ($1::text[] is null or b.volume_id = any($1::text[]))
          and exists (select 1 from plane_volume_backups d
                       where d.volume_id=b.volume_id and d.status='DONE' and d.deleted_at is null
                         and d.object_key is not null and d.destination_id is not null
                         and d.bytes is not null and d.sha256 is not null and d.finished_at is not null)
        order by b.volume_id, b.created_at desc, b.id desc
        limit $2`,
      [lookupIds, VOLUME_BACKUP_LIST_LIMIT + 1]
    )
    const orphansTruncated = orphanArchives.length > VOLUME_BACKUP_LIST_LIMIT
    if (orphansTruncated) orphanArchives.length = VOLUME_BACKUP_LIST_LIMIT
    const known = new Set<string>()
    const out = volumes.map((r) => {
      const id = String(r.volume_id)
      known.add(id)
      const spec = r.spec as { volumes?: { name: string; mountPath: string }[] } | null
      const last = lastByVolume.get(id)
      const caps = r.capabilities as Record<string, unknown> | null
      return {
        volumeId: id,
        teamId: String(r.team_id),
        cellId: String(r.cluster_id),
        containerId: String(r.container_id),
        containerName: String(r.container_name),
        name: String(r.name),
        sizeGb: Number(r.size_gb),
        // Last on-disk usage the cell reported (null until the first report).
        usedBytes: r.used_bytes == null ? null : Number(r.used_bytes),
        usedBytesAt:
          r.used_bytes_at == null ? null : new Date(r.used_bytes_at as string).toISOString(),
        mountPath: spec?.volumes?.find((m) => m.name === r.name)?.mountPath ?? null,
        templateId: r.template_id ? String(r.template_id) : null,
        deleted: r.deleted_at != null || r.purged_at != null,
        purged: r.purged_at != null,
        capability: caps?.[VOLUME_BACKUP_CAPABILITY] === true,
        defaultStopContainer: defaultStopContainer(r.template_id ? String(r.template_id) : null),
        policy: r.p_enabled == null ? null : mapPolicy({ ...r, enabled: r.p_enabled }),
        lastBackup: last ? mapVolumeBackup(last) : null,
        lastSuccessAt: doneByVolume.has(id)
          ? new Date(doneByVolume.get(id)!.finished_at as string).toISOString()
          : null,
        lastSuccessBackup: doneByVolume.has(id) ? mapVolumeBackup(doneByVolume.get(id)!) : null,
        active: last ? ['PENDING', 'RUNNING', 'UPLOADING'].includes(String(last.status)) : false,
      }
    })
    for (const last of orphanArchives) {
      const id = String(last.volume_id)
      if (known.has(id)) continue
      const lastSuccess = last.last_done_backup
        ? mapVolumeBackup(last.last_done_backup as Row)
        : null
      out.push({
        volumeId: id,
        teamId: String(last.team_id),
        cellId: String(last.cluster_id),
        containerId: String(last.container_id),
        containerName: String(last.container_name ?? ''),
        name: String(last.volume_name ?? ''),
        sizeGb: 0,
        usedBytes: null,
        usedBytesAt: null,
        mountPath: null,
        templateId: null,
        deleted: true,
        purged: true,
        capability: false,
        defaultStopContainer: false,
        policy: null,
        lastBackup: mapVolumeBackup(last),
        lastSuccessAt: lastSuccess?.finishedAt ?? null,
        lastSuccessBackup: lastSuccess,
        active: false,
      })
    }
    const destinations = await rows(
      deps,
      'select id, name from plane_backup_destinations where enabled order by created_at asc, id asc'
    )
    return c.json({
      data: {
        volumes: out,
        truncated: volumesTruncated || orphansTruncated,
        readiness: {
          encryption: (deps.backupAgeRecipients ?? []).length > 0,
          destinations: destinations.map((d) => ({ id: String(d.id), name: String(d.name) })),
        },
      },
    })
  })

  app.put('/api/v1/backups/volumes/policies', async (c) => {
    const body = parse(volumeBackupPolicyInput, await readJson(c))
    const ids = [...new Set(body.volumeIds)]
    const found = await rows(
      deps,
      `select v.volume_id, c.template_id from plane_container_volumes v
         join plane_containers c on c.container_id=v.container_id
        where v.volume_id = any($1::text[]) and v.deleted_at is null and v.purged_at is null
          and c.deleted_at is null`,
      [ids]
    )
    const templates = new Map(
      found.map((r) => [String(r.volume_id), r.template_id as string | null])
    )
    const missing = ids.filter((id) => !templates.has(id))
    if (missing.length) {
      throw new OfControlError(
        404,
        `Volume not found or deleted: ${missing.slice(0, 10).join(', ')}`,
        'OF_VOLUME_NOT_FOUND'
      )
    }
    if (body.destinationId) {
      const [dest] = await rows(deps, 'select id from plane_backup_destinations where id=$1', [
        body.destinationId,
      ])
      if (!dest) {
        throw new OfControlError(
          400,
          'Unknown backup destination',
          'OF_BACKUP_DESTINATION_NOT_FOUND'
        )
      }
    }
    const cadence = {
      interval_hours: body.intervalHours ?? null,
      daily_at_utc: body.dailyAtUtc ?? null,
    }
    const next = body.enabled ? nextRunAt(cadence, new Date()) : null
    const actor = c.get('auditActor')
    const updatedBy = actor ? `${actor.kind}:${actor.id}` : null
    const client = await deps.pool.connect()
    const policies: Record<string, ReturnType<typeof mapPolicy>> = {}
    try {
      await client.query('begin')
      for (const id of ids) {
        const stop = body.stopContainer ?? defaultStopContainer(templates.get(id) ?? null)
        const { rows: saved } = await client.query(
          `insert into plane_volume_backup_policies
             (volume_id, enabled, interval_hours, daily_at_utc, stop_container,
              before_deploy, before_deploy_mode,
              retention_count, retention_days, destination_id, next_run_at, updated_at, updated_by)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now(),$12)
           on conflict (volume_id) do update set
             enabled=excluded.enabled, interval_hours=excluded.interval_hours,
             daily_at_utc=excluded.daily_at_utc, stop_container=excluded.stop_container,
             before_deploy=excluded.before_deploy,
             before_deploy_mode=excluded.before_deploy_mode,
             retention_count=excluded.retention_count, retention_days=excluded.retention_days,
             destination_id=excluded.destination_id, next_run_at=excluded.next_run_at,
             updated_at=now(), updated_by=excluded.updated_by
           returning *`,
          [
            id,
            body.enabled,
            cadence.interval_hours,
            cadence.daily_at_utc,
            stop,
            body.beforeDeploy ?? false,
            body.beforeDeployMode ?? 'always',
            body.retentionCount,
            body.retentionDays,
            body.destinationId ?? null,
            next,
            updatedBy,
          ]
        )
        policies[id] = mapPolicy(saved[0] as Row)
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    auditHint(c, {
      resourceKind: 'volume',
      resourceId: ids.length === 1 ? ids[0] : `${ids.length} volumes`,
      details: {
        volumeIds: ids.slice(0, 20),
        enabled: body.enabled,
        intervalHours: cadence.interval_hours,
        dailyAtUtc: cadence.daily_at_utc,
        stopContainer: body.stopContainer ?? 'template-default',
        retentionCount: body.retentionCount,
        retentionDays: body.retentionDays,
        destinationId: body.destinationId ?? null,
      },
    })
    return c.json({ data: { policies } })
  })

  app.delete('/api/v1/backups/volumes/policies', async (c) => {
    const body = parse(volumeBackupPolicyDeleteInput, await readJson(c))
    const ids = [...new Set(body.volumeIds)]
    const res = await deps.pool.query(
      'delete from plane_volume_backup_policies where volume_id = any($1::text[])',
      [ids]
    )
    auditHint(c, {
      resourceKind: 'volume',
      resourceId: ids.length === 1 ? ids[0] : `${ids.length} volumes`,
      details: { volumeIds: ids.slice(0, 20), deleted: res.rowCount ?? 0 },
    })
    return c.json({ data: { deleted: res.rowCount ?? 0 } })
  })

  app.post('/api/v1/backups/volumes/:volumeId/run', async (c) => {
    const volumeId = parse(volumeIdShape, c.req.param('volumeId'))
    const body = parse(volumeBackupRunInput, await readJsonOrEmpty(c))
    const volume = await loadLiveVolume(deps.pool, volumeId)
    if (!volume) {
      throw new OfControlError(404, 'Volume not found or deleted', 'OF_VOLUME_NOT_FOUND')
    }
    const [policy] = await rows(
      deps,
      'select stop_container, destination_id from plane_volume_backup_policies where volume_id=$1',
      [volumeId]
    )
    auditHint(c, {
      teamId: volume.team_id,
      resourceKind: 'volume',
      resourceId: volumeId,
    })
    const row = await mintVolumeBackup(deps, volume, {
      kind: 'manual',
      stopContainer: body.stopContainer ?? (policy ? policy.stop_container === true : undefined),
      destinationId: policy?.destination_id ? String(policy.destination_id) : null,
    })
    auditHint(c, {
      teamId: volume.team_id,
      resourceKind: 'volume',
      resourceId: volumeId,
      details: { backupId: row.id, opId: row.op_id, cellId: volume.cluster_id },
    })
    return c.json({ data: { backup: mapVolumeBackup(row) } }, 202)
  })

  app.get('/api/v1/backups/volumes/:volumeId/history', async (c) => {
    const volumeId = parse(volumeIdShape, c.req.param('volumeId'))
    const query = parse(volumeBackupHistoryQuery, c.req.query())
    const cursor = query.cursor ? decodeVolumeBackupHistoryCursor(query.cursor) : null
    const limit = query.limit ?? HISTORY_DEFAULT_LIMIT
    const filters = ['volume_id=$1']
    if (query.filter === 'protected') filters.push('protected')
    else if (query.filter === 'recoverable') {
      filters.push(
        `status='DONE' and deleted_at is null and object_key is not null
          and destination_id is not null and sha256 is not null and bytes is not null`
      )
    }
    const values: unknown[] = [volumeId]
    if (cursor) {
      values.push(cursor.createdAt, cursor.id)
      filters.push(`(created_at, id) < ($${values.length - 1}::timestamptz, $${values.length})`)
    }
    values.push(limit + 1)
    const history = await rows(
      deps,
      `select *,
              to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as history_cursor_at
         from plane_volume_backups where ${filters.join(' and ')}
        order by created_at desc, id desc limit $${values.length}`,
      values
    )
    const more = history.length > limit
    const page = more ? history.slice(0, limit) : history
    if (history.length === 0) {
      const [exists] = await rows(
        deps,
        'select 1 from plane_container_volumes where volume_id=$1',
        [volumeId]
      )
      if (!exists) throw new OfControlError(404, 'Volume not found', 'OF_VOLUME_NOT_FOUND')
    }
    const destinations = new Map<string, LoadedDestination | null>()
    const backups = []
    for (const r of page) {
      let downloadUrl: string | null = null
      if (r.status === 'DONE' && !r.deleted_at && r.object_key && r.destination_id) {
        const destId = String(r.destination_id)
        if (!destinations.has(destId)) {
          destinations.set(destId, await loadDestination(deps.pool, deps.secrets, destId))
        }
        const disposition = resolveRecordedDestination(r, destinations.get(destId) ?? null)
        if (disposition.kind === 'current' || disposition.kind === 'recorded-bucket') {
          downloadUrl = presignGetObject(
            disposition.dest,
            String(r.object_key),
            VOLUME_BACKUP_DOWNLOAD_URL_TTL_SEC
          )
        }
      }
      backups.push({ ...mapVolumeBackup(r), downloadUrl })
    }
    const last = page.at(-1)
    const nextCursor =
      more && last
        ? encodeVolumeBackupHistoryCursor({
            createdAt: String(last.history_cursor_at),
            id: String(last.id),
          })
        : null
    return c.json({ data: { backups, nextCursor } })
  })

  // ---- staged restores ------------------------------------------------------

  app.post('/api/v1/backups/volumes/:volumeId/backups/:backupId/restore', async (c) => {
    const volumeId = parse(volumeIdShape, c.req.param('volumeId'))
    const backupId = parse(backupIdShape, c.req.param('backupId'))
    const body = parse(volumeRestorePrepareInput, await readJson(c))
    const backup = await loadRestorableVolumeBackup(deps.pool, volumeId, backupId)
    if (!backup) {
      throw new OfControlError(404, 'Backup not found', 'OF_VOLUME_BACKUP_NOT_FOUND')
    }
    auditHint(c, {
      teamId: String(backup.team_id),
      resourceKind: 'volume',
      resourceId: volumeId,
    })
    const restore = await mintVolumeRestorePrepare(deps.pool, backup, body)
    auditHint(c, {
      teamId: String(restore.team_id),
      resourceKind: 'volume_restore',
      resourceId: String(restore.id),
      details: {
        backupId,
        targetCellId: restore.target_cell_id,
        prepareOpId: restore.prepare_op_id,
        validation: restore.validation,
        applyMode: restore.apply_mode,
      },
    })
    return c.json({ data: { restore: mapVolumeRestore(restore) } }, 202)
  })

  app.get('/api/v1/backups/volumes/:volumeId/restores', async (c) => {
    const volumeId = parse(volumeIdShape, c.req.param('volumeId'))
    const list = await rows(
      deps,
      `select * from plane_volume_restores where volume_id=$1
        order by created_at desc, id desc limit ${VOLUME_RESTORE_LIST_LIMIT + 1}`,
      [volumeId]
    )
    const truncated = list.length > VOLUME_RESTORE_LIST_LIMIT
    const page = truncated ? list.slice(0, VOLUME_RESTORE_LIST_LIMIT) : list
    if (list.length === 0) {
      const [exists] = await rows(
        deps,
        'select 1 from plane_container_volumes where volume_id=$1',
        [volumeId]
      )
      if (!exists) throw new OfControlError(404, 'Volume not found', 'OF_VOLUME_NOT_FOUND')
    }
    return c.json({ data: { restores: page.map(mapVolumeRestore), truncated } })
  })

  app.get('/api/v1/backups/volumes/:volumeId/restores/:restoreId', async (c) => {
    const volumeId = parse(volumeIdShape, c.req.param('volumeId'))
    const restoreId = parse(restoreIdShape, c.req.param('restoreId'))
    const [restore] = await rows(
      deps,
      'select * from plane_volume_restores where id=$1 and volume_id=$2',
      [restoreId, volumeId]
    )
    if (!restore) {
      throw new OfControlError(404, 'Volume restore not found', 'OF_VOLUME_RESTORE_NOT_FOUND')
    }
    return c.json({ data: { restore: mapVolumeRestore(restore) } })
  })

  app.post('/api/v1/backups/volumes/:volumeId/restores/:restoreId/apply', async (c) => {
    const volumeId = parse(volumeIdShape, c.req.param('volumeId'))
    const restoreId = parse(restoreIdShape, c.req.param('restoreId'))
    const body = parse(volumeRestoreApplyInput, await readJson(c))
    const [existing] = await rows(
      deps,
      'select team_id from plane_volume_restores where id=$1 and volume_id=$2',
      [restoreId, volumeId]
    )
    if (!existing) {
      throw new OfControlError(404, 'Volume restore not found', 'OF_VOLUME_RESTORE_NOT_FOUND')
    }
    const actor = c.get('auditActor')
    const actorId = actor ? `${actor.kind}:${actor.id}` : 'system'
    const restore = await mintVolumeRestoreApply(deps.pool, restoreId, actorId, body.stageId)
    auditHint(c, {
      teamId: String(restore.team_id),
      resourceKind: 'volume_restore',
      resourceId: restoreId,
      details: {
        volumeId,
        backupId: restore.backup_id,
        targetCellId: restore.target_cell_id,
        applyOpId: restore.apply_op_id,
        stageId: body.stageId,
      },
    })
    return c.json({ data: { restore: mapVolumeRestore(restore) } }, 202)
  })

  /**
   * Protect or unprotect one restore point (issue #363). A protected backup
   * is never selected by retention. Only a successful, not-yet-pruned backup
   * is a restore point worth protecting; failures cannot be protected.
   */
  app.put('/api/v1/backups/volumes/:volumeId/backups/:backupId/protection', async (c) => {
    const volumeId = parse(volumeIdShape, c.req.param('volumeId'))
    const backupId = parse(backupIdShape, c.req.param('backupId'))
    const body = parse(volumeBackupProtectionInput, await readJson(c))
    const [existing] = await rows(
      deps,
      'select * from plane_volume_backups where id=$1 and volume_id=$2',
      [backupId, volumeId]
    )
    if (!existing) {
      throw new OfControlError(404, 'Backup not found', 'OF_VOLUME_BACKUP_NOT_FOUND')
    }
    if (body.protected && (existing.status !== 'DONE' || existing.deleted_at != null)) {
      throw new OfControlError(
        409,
        existing.deleted_at != null
          ? 'This backup has been pruned and cannot be protected'
          : `Only a successful backup can be protected (status: ${String(existing.status).toLowerCase()})`,
        'OF_VOLUME_BACKUP_NOT_PROTECTABLE'
      )
    }
    const actor = c.get('auditActor')
    const actorId = actor ? `${actor.kind}:${actor.id}` : 'system'
    const updated = await setVolumeBackupProtected(deps, {
      backupId,
      volumeId,
      teamId: String(existing.team_id),
      protected: body.protected,
      actor: actorId,
    })
    if (!updated) {
      throw new OfControlError(
        409,
        'The backup changed while protecting it; refresh and try again',
        'OF_VOLUME_BACKUP_CONFLICT'
      )
    }
    await recordAudit(c, {
      action: body.protected ? 'backup.volume.protect' : 'backup.volume.unprotect',
      teamId: String(updated.team_id),
      resourceKind: 'volume_backup',
      resourceId: backupId,
      details: { volumeId, protected: body.protected, previous: existing.protected === true },
    })
    return c.json({ data: { backup: mapVolumeBackup(updated) } })
  })
}
