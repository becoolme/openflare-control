import type { Hono } from 'hono'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import { type AdminDeps, iso, parse, readJson, rows, s } from './context.js'
import { Readable } from 'node:stream'

const backupKind = z.enum(['manual', 'scheduled', 'pre-upgrade'])
const jobId = z.string().regex(/^[0-9a-z]+$/)
// Artifact filenames are plane/runner-generated inside the shared backup
// directory — the shape check makes path traversal structurally impossible
// instead of relying on the writer's honesty.
const ARTIFACT_SHAPE = /^openflare-backup-[0-9A-Za-z.-]+\.tar\.gz$/

export function mapBackupJob(r: Record<string, unknown>) {
  return {
    id: s(r.id),
    kind: s(r.kind),
    status: s(r.status),
    requestedAt: iso(r.requested_at),
    startedAt: r.started_at ? iso(r.started_at) : null,
    finishedAt: r.finished_at ? iso(r.finished_at) : null,
    artifactFile: r.artifact_file ? s(r.artifact_file) : null,
    artifactBytes:
      r.artifact_bytes === null || r.artifact_bytes === undefined ? null : Number(r.artifact_bytes),
    artifactSha256: r.artifact_sha256 ? s(r.artifact_sha256) : null,
    error: r.error ? s(r.error) : null,
  }
}

/**
 * Operator surface for backups. The plane owns the job queue and history;
 * execution lives in the pull-model backup-runner. Triggering here only
 * enqueues — a backup is serialized infrastructure work, so a second job
 * while one is pending/running is a 409, not a queue explosion. Downloads
 * stream from the backup directory the plane shares read-only with the
 * runner; a pruned artifact is already gone from the table entirely.
 */
export function registerBackups(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/backups', async (c) => {
    const body = parse(
      z.object({ kind: backupKind.optional() }).strict(),
      await readJson(c).catch(() => ({}))
    )
    const [busy] = await rows(
      deps,
      "select id from plane_backup_jobs where status in ('pending','running') limit 1"
    )
    if (busy) {
      throw new VrtControlError(
        409,
        'A backup job is already pending or running — backups are serialized',
        'VRT_BACKUP_BUSY'
      )
    }
    const id = randomBytes(13).toString('hex')
    const kind = body.kind ?? 'manual'
    await deps.pool.query('insert into plane_backup_jobs (id, kind, status) values ($1,$2,$3)', [
      id,
      kind,
      'pending',
    ])
    return c.json({ data: { id, kind, status: 'pending' } }, 201)
  })

  app.get('/api/v1/backups', async (c) => {
    const list = await rows(
      deps,
      'select * from plane_backup_jobs order by requested_at desc limit 200'
    )
    return c.json({ data: { backups: list.map(mapBackupJob) } })
  })

  app.get('/api/v1/backups/:id/download', async (c) => {
    const id = parse(jobId, c.req.param('id'))
    const [job] = await rows(deps, 'select * from plane_backup_jobs where id=$1', [id])
    if (!job) throw new VrtControlError(404, 'Backup not found', 'VRT_BACKUP_NOT_FOUND')
    const file = job.artifact_file ? String(job.artifact_file) : ''
    if (!file || !ARTIFACT_SHAPE.test(file)) {
      throw new VrtControlError(
        409,
        'Backup has no downloadable artifact (not finished, failed, or pruned)',
        'VRT_BACKUP_NO_ARTIFACT'
      )
    }
    if (!deps.backupDir) {
      throw new VrtControlError(
        503,
        'Backup directory is not configured on the plane',
        'VRT_BACKUP_DIR_UNAVAILABLE'
      )
    }
    // ARTIFACT_SHAPE admits no slashes, so the join below cannot traverse —
    // the shape check IS the path safety proof, not a helper of it.
    const path = join(deps.backupDir, file)
    let size: number
    try {
      size = (await stat(path)).size
    } catch {
      throw new VrtControlError(
        409,
        'Artifact file is missing from the backup directory',
        'VRT_BACKUP_FILE_MISSING'
      )
    }
    c.header('content-type', 'application/gzip')
    c.header('content-disposition', `attachment; filename="${file}"`)
    c.header('content-length', String(size))
    c.header('cache-control', 'no-store')
    return c.body(Readable.toWeb(createReadStream(path)) as never)
  })

  app.delete('/api/v1/backups/:id', async (c) => {
    const id = parse(jobId, c.req.param('id'))
    const [job] = await rows(deps, 'select status from plane_backup_jobs where id=$1', [id])
    if (!job) throw new VrtControlError(404, 'Backup not found', 'VRT_BACKUP_NOT_FOUND')
    if (job.status === 'running' || job.status === 'pending') {
      throw new VrtControlError(
        409,
        'Cannot delete a pending or running backup job',
        'VRT_BACKUP_ACTIVE'
      )
    }
    await deps.pool.query('delete from plane_backup_jobs where id=$1', [id])
    // The artifact file itself is the runner's lifecycle: it owns the backup
    // directory write access and sweeps orphans on every pass — the plane
    // mount is read-only by design, so nothing here can unlink.
    return c.json({ data: { deleted: true } })
  })
}
