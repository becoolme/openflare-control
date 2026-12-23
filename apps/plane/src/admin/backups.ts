import type { Hono } from 'hono'
import { randomBytes } from 'node:crypto'
import { auditHint } from '../audit.js'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, iso, parse, readJson, rows, s } from './context.js'
import { Readable } from 'node:stream'
import { enqueueBackupJob } from '../backupEnqueue.js'
import { secretContexts } from '../secretContexts.js'
import { blockedEgressHost } from '../outboundUrl.js'
import { sqlFragment } from '../sqlFragment.js'

const backupKind = z.enum(['manual', 'scheduled', 'pre-upgrade'])
const jobId = z.string().regex(/^[0-9a-z]+$/)

export const createBackupJobInput = z.object({ kind: backupKind.optional() }).strict()
// Artifact filenames are plane/runner-generated inside the shared backup
// directory — the shape check makes path traversal structurally impossible
// instead of relying on the writer's honesty.
// `.age` is the age-sealed form backup-runner writes when recipients are set.
const ARTIFACT_SHAPE = /^openflare-backup-[0-9A-Za-z.-]+\.tar\.gz(?:\.age)?$/

// The endpoint is echoed on every admin read and rebuilt into request URLs by
// the runner (whose fetch errors quote it back), so it must stay a bare
// http(s) origin/path: keys belong in accessKey/secretKey, never in userinfo
// or a query/fragment.
export function assertBackupEndpoint(endpoint: string): void {
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new OfControlError(400, 'endpoint must be an http or https URL')
  }
  const authority = endpoint.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0]!
  if (url.username || url.password || authority.includes('@')) {
    throw new OfControlError(
      400,
      'endpoint must not embed credentials — put them in accessKey/secretKey'
    )
  }
  if (url.search || url.hash || /[?#]/.test(endpoint)) {
    throw new OfControlError(400, 'endpoint must not carry a query string or fragment')
  }
  if (blockedEgressHost(url.hostname, 'private-network')) {
    throw new OfControlError(
      400,
      'endpoint host is not allowed — loopback, link-local and cloud metadata endpoints are rejected'
    )
  }
}

// Rows written before endpoint validation may still carry userinfo.
const maskEndpointUserinfo = (endpoint: unknown) =>
  typeof endpoint === 'string'
    ? endpoint.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1***@')
    : endpoint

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
    // Derived, not stored: the runner names sealed artifacts `.tar.gz.age`,
    // so the filename is the single source of truth for this flag.
    encrypted: r.artifact_file ? s(r.artifact_file).endsWith('.age') : null,
    // Upload entries record the endpoint they targeted (#872); mask legacy
    // userinfo the same way destination reads do.
    uploads: Array.isArray(r.uploads)
      ? r.uploads.map((u: unknown) =>
          u && typeof u === 'object' && 'endpoint' in u
            ? { ...u, endpoint: maskEndpointUserinfo((u as { endpoint: unknown }).endpoint) }
            : u
        )
      : [],
    error: r.error ? s(r.error) : null,
    attemptCount: Number(r.attempt_count ?? 0),
    // Set only when a done report was accepted after the lease had already
    // lapsed (#1773): the artifact is a genuine restore point, recorded late.
    late: r.late === true,
  }
}

/** Body of `POST /api/v1/backup-destinations`. The secret key is write-only. */
export const backupDestinationInput = z
  .object({
    name: z.string().min(1).max(80),
    endpoint: z.string().url().max(300),
    bucket: z.string().min(1).max(120),
    accessKey: z.string().min(1).max(200),
    secretKey: z.string().min(1).max(200),
    region: z.string().min(1).max(60).optional(),
    prefix: z.string().max(200).optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

/** Body of `PATCH /api/v1/backup-destinations/{id}`. The secret key is write-only. */
export const backupDestinationPatchInput = z
  .object({
    name: z.string().min(1).max(80).optional(),
    endpoint: z.string().url().max(300).optional(),
    bucket: z.string().min(1).max(120).optional(),
    accessKey: z.string().min(1).max(200).optional(),
    secretKey: z.string().min(1).max(200).optional(),
    region: z.string().min(1).max(60).optional(),
    prefix: z.string().max(200).optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

const mapDestination = (r: Record<string, unknown>) => ({
  id: r.id,
  name: r.name,
  type: r.type,
  endpoint: maskEndpointUserinfo(r.endpoint),
  bucket: r.bucket,
  accessKey: r.access_key,
  region: r.region,
  prefix: r.prefix,
  enabled: r.enabled,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  // secret_key deliberately absent — write-only over this API.
})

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
    const body = parse(createBackupJobInput, await readJson(c).catch(() => ({})))
    // The insert is the single-flight check: concurrent triggers are decided
    // by the one-active unique index, not by a separate read.
    const job = await enqueueBackupJob(deps.pool, {
      kind: body.kind ?? 'manual',
      busyMessage: 'A backup job is already pending or running — backups are serialized',
    })
    auditHint(c, { resourceId: job.id, details: { kind: job.kind } })
    return c.json({ data: job }, 201)
  })

  app.get('/api/v1/backups', async (c) => {
    const list = await rows(
      deps,
      `select * from plane_backup_jobs where status<>'deleted' order by requested_at desc limit 200`
    )
    return c.json({ data: { backups: list.map(mapBackupJob) } })
  })

  app.get('/api/v1/backups/:id', async (c) => {
    const id = parse(jobId, c.req.param('id'))
    const [job] = await rows(
      deps,
      `select * from plane_backup_jobs where id=$1 and status<>'deleted'`,
      [id]
    )
    if (!job) throw new OfControlError(404, 'Backup not found', 'OF_BACKUP_NOT_FOUND')
    return c.json({ data: { backup: mapBackupJob(job) } })
  })

  app.get('/api/v1/backups/:id/download', async (c) => {
    const id = parse(jobId, c.req.param('id'))
    const [job] = await rows(
      deps,
      `select * from plane_backup_jobs where id=$1 and status<>'deleted'`,
      [id]
    )
    if (!job) throw new OfControlError(404, 'Backup not found', 'OF_BACKUP_NOT_FOUND')
    const file = job.artifact_file ? String(job.artifact_file) : ''
    if (!file || !ARTIFACT_SHAPE.test(file)) {
      throw new OfControlError(
        409,
        'Backup has no downloadable artifact (not finished, failed, or pruned)',
        'OF_BACKUP_NO_ARTIFACT'
      )
    }
    if (!deps.backupDir) {
      throw new OfControlError(
        503,
        'Backup directory is not configured on the plane',
        'OF_BACKUP_DIR_UNAVAILABLE'
      )
    }
    // ARTIFACT_SHAPE admits no slashes, so lexical join cannot traverse.
    // The shared directory is writable by the lower-privileged runner,
    // though: resolve symlinks on both sides and require the real artifact
    // to remain inside the real backup directory before streaming it.
    let size: number
    let artifactPath: string
    let artifactFd: import('node:fs/promises').FileHandle | undefined
    try {
      // ARTIFACT_SHAPE's fixed `openflare-backup-` prefix means the artifact
      // name is always a plain basename — no traversal, no nesting — so the
      // artifact is exactly the final path component inside the backup
      // directory. Resolving the directory alone keeps deployments where the
      // directory itself is a legitimate symlink working, while the artifact
      // open below never resolves the artifact name at all.
      const realDir = await realpath(deps.backupDir)
      artifactPath = join(realDir, file)
      // Validation and streaming must not be two separate lookups of the
      // artifact name: the shared directory is writable by the
      // lower-privileged runner, which can swap the artifact for a symlink
      // after any check and have the plane stream any file it can read.
      // Opening the artifact once with O_NOFOLLOW atomically refuses a
      // symlinked final component — whether statically planted or swapped in
      // mid-race — and taking both the size and the bytes from that single
      // descriptor means the checked file and the served file are the same
      // incarnation. Containment then holds by construction: every component
      // above the basename is the plane-controlled real directory, and the
      // basename itself cannot be a symlink.
      artifactFd = await open(artifactPath, constants.O_RDONLY | constants.O_NOFOLLOW)
      const opened = await artifactFd.stat()
      if (!opened.isFile()) {
        throw new OfControlError(
          409,
          'Artifact file is missing from the backup directory',
          'OF_BACKUP_FILE_MISSING'
        )
      }
      size = opened.size
    } catch (error) {
      if (artifactFd) await artifactFd.close().catch(() => undefined)
      if (error instanceof OfControlError) throw error
      // ELOOP: the artifact itself was a symlink even where containment
      // resolved inside the directory — same refusal either way.
      const code = (error as NodeJS.ErrnoException)?.code
      throw new OfControlError(
        409,
        code === 'ELOOP'
          ? 'Artifact file escapes the backup directory'
          : 'Artifact file is missing from the backup directory',
        code === 'ELOOP' ? 'OF_BACKUP_ARTIFACT_ESCAPE' : 'OF_BACKUP_FILE_MISSING'
      )
    }
    c.header(
      'content-type',
      file.endsWith('.age') ? 'application/octet-stream' : 'application/gzip'
    )
    c.header('content-disposition', `attachment; filename="${file}"`)
    c.header('content-length', String(size))
    c.header('cache-control', 'no-store')
    // Stream from the already-open descriptor, so nothing in this path can
    // reopen a swapped name. The stream takes the FileHandle itself, not its
    // raw fd number, and closes it when done: handing over only the number
    // left the FileHandle unclosed, and garbage collection later closed the
    // same number again — EBADF, or worse, a descriptor reused by then.
    return c.body(Readable.toWeb(artifactFd.createReadStream()) as never)
  })

  app.delete('/api/v1/backups/:id', async (c) => {
    const id = parse(jobId, c.req.param('id'))
    const [job] = await rows(
      deps,
      'select status, artifact_file from plane_backup_jobs where id=$1',
      [id]
    )
    if (!job) throw new OfControlError(404, 'Backup not found', 'OF_BACKUP_NOT_FOUND')
    if (job.status === 'running' || job.status === 'pending') {
      throw new OfControlError(
        409,
        'Cannot delete a pending or running backup job',
        'OF_BACKUP_ACTIVE'
      )
    }
    // A job without an artifact has nothing to propagate — hard-delete it.
    // Otherwise the row becomes a tombstone the runner consumes on its next
    // sweep: it unlinks the artifact and its offsite copies, then drops the
    // row through the internal channel. The plane mount is read-only by
    // design, so nothing here can unlink — and a hard delete would strand
    // the file forever, because retention reconciles nothing.
    if (!job.artifact_file) {
      await deps.pool.query('delete from plane_backup_jobs where id=$1', [id])
    } else {
      await deps.pool.query(
        `update plane_backup_jobs set status='deleted', finished_at=coalesce(finished_at, now())
          where id=$1`,
        [id]
      )
    }
    return c.json({ data: { deleted: true } })
  })

  // ---- backup destinations: dynamic, database-stored, plural ---------------
  // The offsite targets live here instead of env vars so operators can add,
  // tune or disable copies without recreating any service. The secret key is
  // write-only over the admin API and sealed with the plane secrets cipher;
  // the only plaintext read path is the scoped internal backup channel the
  // runner uses at execution time.

  app.get('/api/v1/backup-destinations', async (c) => {
    const list = await rows(
      deps,
      'select * from plane_backup_destinations order by created_at asc limit 100'
    )
    return c.json({ data: { destinations: list.map(mapDestination) } })
  })

  app.post('/api/v1/backup-destinations', async (c) => {
    const body = parse(backupDestinationInput, await readJson(c))
    assertBackupEndpoint(body.endpoint)
    const id = randomBytes(8).toString('hex')
    await deps.pool.query(
      `insert into plane_backup_destinations
         (id, name, type, endpoint, bucket, access_key, secret_key, region, prefix, enabled)
       values ($1,$2,'s3',$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        body.name,
        body.endpoint.replace(/\/+$/, ''),
        body.bucket,
        body.accessKey,
        deps.secrets.encrypt(body.secretKey, secretContexts.backupDestinationSecretKey(id)),
        body.region ?? 'auto',
        (body.prefix ?? 'openflare-backups').replace(/^\/+|\/+$/g, ''),
        body.enabled ?? true,
      ]
    )
    const [row] = await rows(deps, 'select * from plane_backup_destinations where id=$1', [id])
    return c.json({ data: { destination: mapDestination(row!) } }, 201)
  })

  app.patch('/api/v1/backup-destinations/:id', async (c) => {
    const id = c.req.param('id')
    const [existing] = await rows(deps, 'select * from plane_backup_destinations where id=$1', [id])
    if (!existing) {
      throw new OfControlError(404, 'Backup destination not found', 'OF_BACKUP_DEST_NOT_FOUND')
    }
    const body = parse(backupDestinationPatchInput, await readJson(c))
    if (body.endpoint !== undefined) assertBackupEndpoint(body.endpoint)
    const sets: string[] = []
    const values: unknown[] = []
    const push = (column: string, value: unknown) => {
      values.push(value)
      sets.push(`${column}=$${values.length}`)
    }
    if (body.name !== undefined) push('name', body.name)
    if (body.endpoint !== undefined) push('endpoint', body.endpoint.replace(/\/+$/, ''))
    if (body.bucket !== undefined) push('bucket', body.bucket)
    if (body.accessKey !== undefined) push('access_key', body.accessKey)
    if (body.secretKey !== undefined)
      push(
        'secret_key',
        deps.secrets.encrypt(body.secretKey, secretContexts.backupDestinationSecretKey(id))
      )
    if (body.region !== undefined) push('region', body.region)
    if (body.prefix !== undefined) push('prefix', body.prefix.replace(/^\/+|\/+$/g, ''))
    if (body.enabled !== undefined) push('enabled', body.enabled)
    if (sets.length > 0) {
      sets.push('updated_at=now()')
      values.push(id)
      await deps.pool.query(
        `update plane_backup_destinations set ${sqlFragment(sets.join(', '))} where id=$${sqlFragment(values.length)}`,
        values
      )
    }
    const [row] = await rows(deps, 'select * from plane_backup_destinations where id=$1', [id])
    return c.json({ data: { destination: mapDestination(row!) } })
  })

  app.delete('/api/v1/backup-destinations/:id', async (c) => {
    const id = c.req.param('id')
    const result = await deps.pool.query('delete from plane_backup_destinations where id=$1', [id])
    if (result.rowCount === 0) {
      throw new OfControlError(404, 'Backup destination not found', 'OF_BACKUP_DEST_NOT_FOUND')
    }
    return c.json({ data: { deleted: true } })
  })
}
