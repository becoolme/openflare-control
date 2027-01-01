import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { insertAuditEvent } from './audit.js'
import { readJson, readJsonOrEmpty } from './admin/context.js'
import { createHash, randomBytes } from 'node:crypto'
import {
  S3RequestError,
  completeMultipartUpload,
  createMultipartUpload,
  deleteObject,
  getObjectSha256,
  headObject,
  presignUploadPart,
  type S3Destination,
} from './s3Client.js'
import {
  CAPTURE_CONSISTENCIES,
  VOLUME_BACKUP_MAX_PARTS,
  VOLUME_BACKUP_OP_KIND,
  VOLUME_BACKUP_PART_URL_TTL_SEC,
  captureEvidenceValid,
  loadDestination,
  notifyVolumeBackupFailed,
  releaseUpload,
  volumeObjectKey,
  type CaptureEvidence,
  type CaptureConsistency,
  type VolumeBackupDeps,
} from './volumeBackups.js'

type Row = Record<string, unknown>

/**
 * Cell side of a container volume backup (design §4). The cell never holds
 * S3 credentials: it asks the plane to open a multipart upload, fetches one
 * short-lived presigned URL per part, and reports the part ETags so the
 * plane completes the upload. The op ack then has to agree with what the
 * plane recorded at completion — the DONE claim is verified, not trusted.
 */

const opIdShape = z.string().regex(/^[0-9a-f-]{36}$/)
const partNumber = z.coerce.number().int().min(1).max(VOLUME_BACKUP_MAX_PARTS)
const completeInput = z
  .object({
    parts: z
      .array(
        z
          .object({
            n: z.number().int().min(1).max(VOLUME_BACKUP_MAX_PARTS),
            etag: z.string().min(1).max(256),
          })
          .strict()
      )
      .min(1)
      .max(VOLUME_BACKUP_MAX_PARTS),
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()
export const captureEvidenceInput = z
  .object({
    startedAtMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    finishedAtMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    consistency: z.enum(CAPTURE_CONSISTENCIES),
  })
  .strict()
  .refine((value) => value.finishedAtMs >= value.startedAtMs, {
    message: 'capture.finishedAtMs must not precede capture.startedAtMs',
  })
const startInput = z
  .object({
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    parts: z.number().int().min(1).max(VOLUME_BACKUP_MAX_PARTS),
    capture: captureEvidenceInput.optional(),
  })
  .strict()
const abortInput = z.object({ error: z.string().max(2000).optional() }).strict()

type CellAuth = (c: Context) => Promise<string>
type ErrorResponse = (c: Context, error: unknown) => Response

function bad(schema: z.ZodTypeAny, value: unknown) {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new OfControlError(400, parsed.error.issues[0]?.message ?? 'Invalid request')
  }
  return parsed.data
}

const s3Failure = (error: unknown) =>
  new OfControlError(
    502,
    error instanceof S3RequestError ? error.message : 'S3 request failed',
    'OF_VOLUME_BACKUP_S3'
  )

const isNoSuchUpload = (error: unknown) =>
  error instanceof S3RequestError && error.status === 404 && /NoSuchUpload/.test(error.message)

const dateOrNull = (value: unknown): Date | null => {
  if (value == null) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date
}

/** The backup an op belongs to, checked against the calling cell. Missing
 * and foreign ops are the same 404 so cells cannot probe each other. */
async function activeBackup(deps: VolumeBackupDeps, cellId: string, opId: string) {
  const { rows } = await deps.pool.query(
    `select b.*, o.cell_id as op_cell, o.kind as op_kind, o.status as op_status,
            o.expires_at as op_expires_at, o.payload as op_payload
       from plane_volume_backups b
       join plane_cell_ops o on o.id=b.op_id
      where b.op_id=$1`,
    [opId]
  )
  const row = rows[0] as Row | undefined
  if (!row || row.op_cell !== cellId || row.op_kind !== VOLUME_BACKUP_OP_KIND) {
    throw new OfControlError(404, 'Volume backup not found', 'OF_VOLUME_BACKUP_NOT_FOUND')
  }
  const expired = row.op_expires_at && new Date(row.op_expires_at as string).getTime() <= Date.now()
  if (
    row.op_status !== 'PENDING' ||
    expired ||
    !['PENDING', 'RUNNING', 'UPLOADING'].includes(String(row.status))
  ) {
    throw new OfControlError(
      409,
      'Volume backup is no longer active',
      'OF_VOLUME_BACKUP_NOT_ACTIVE'
    )
  }
  return row
}

/** The upload channel fails closed the moment a destination is disabled:
 * minting part URLs or completing objects against it would keep accepting
 * data the operator already withdrew consent to store. Retention, release
 * and cleanup keep the any-state loader — only start/parts/complete gate. */
function assertDestinationEnabled(target: { enabled: boolean }): void {
  if (!target.enabled) {
    throw new OfControlError(
      409,
      'The backup destination is disabled',
      'OF_VOLUME_BACKUP_DESTINATION_DISABLED'
    )
  }
}

async function audit(
  deps: VolumeBackupDeps,
  cellId: string,
  row: Row,
  action: string,
  details: Record<string, unknown>,
  outcome: 'success' | 'failed' = 'success'
) {
  await insertAuditEvent(deps.pool, {
    actorKind: 'cell',
    actorId: cellId,
    teamId: String(row.team_id),
    action,
    resourceKind: 'volume_backup',
    resourceId: String(row.id),
    outcome,
    details: { volumeId: row.volume_id, opId: row.op_id, ...details },
  })
}

const MD5_HEX = /^[0-9a-f]{32}$/i
const MULTIPART_ETAG = /^[0-9a-f]{32}-\d+$/i
const unquote = (etag: string) => etag.trim().replace(/^"|"$/g, '').toLowerCase()

/** verifyCompletedObject verdicts that condemn the stored object (as
 * opposed to retryable OF_VOLUME_BACKUP_S3 read failures, which keep it). */
const OBJECT_MISMATCH_CODES = new Set([
  'OF_VOLUME_BACKUP_SIZE',
  'OF_VOLUME_BACKUP_ETAG_MISMATCH',
  'OF_VOLUME_BACKUP_SHA256_MISMATCH',
])

/** The multipart completion ETag S3 derives from the uploaded parts:
 * md5 of the concatenated binary part md5s, suffixed with the part count.
 * Because completion already validated every part ETag against the bytes
 * actually uploaded, a matching composite proves the finished object is
 * exactly the concatenation of those parts — no trailing or missing data.
 *
 * Returns null when any part ETag is not a plain 32-hex md5. Buckets with
 * SSE-KMS or SSE-C default encryption, and several S3-compatible stores,
 * hand out part ETags that are not md5s of the bytes, so no composite can
 * be derived; the caller then skips the ETag proof rather than failing a
 * backup whose object is fine. */
export function expectedMultipartEtag(
  parts: readonly { n: number; etag: string }[]
): string | null {
  const digests: Buffer[] = []
  for (const part of parts) {
    const hex = unquote(part.etag)
    if (!MD5_HEX.test(hex)) return null
    digests.push(Buffer.from(hex, 'hex'))
  }
  return `"${createHash('md5').update(Buffer.concat(digests)).digest('hex')}-${parts.length}"`
}

export interface CompletedObjectS3 {
  headObject: typeof headObject
  getObjectSha256: typeof getObjectSha256
  deleteObject: typeof deleteObject
}

/** The completed-object S3 operations, bound to the caller's transport
 *  policy when one is configured (tests against a loopback stub). */
function completedObjectS3(deps: VolumeBackupDeps): CompletedObjectS3 {
  const transport = deps.backupS3Transport
  if (!transport) return { headObject, getObjectSha256, deleteObject }
  return {
    headObject: (dest, key) => headObject(dest, key, transport),
    getObjectSha256: (dest, key, maxBytes) => getObjectSha256(dest, key, maxBytes, transport),
    deleteObject: (dest, key) => deleteObject(dest, key, transport),
  }
}

/** Independent measurement of a completed multipart object before anything
 * is recorded: it must exist with exactly the declared size, its SHA-256
 * over the streamed object bytes must equal the declared digest, and — when
 * the ETags allow the comparison — its ETag must be the composite of the
 * part ETags completion validated. Size and that composite only prove the
 * object matches the parts that were listed, so the digest is always
 * computed from the stored bytes, including where the ETag proof cannot
 * apply. Otherwise the DONE ack would certify an object that is empty,
 * truncated, oversized or not what the cell declared.
 *
 * Only a real mismatch deletes the object, so a retry starts clean instead
 * of completing over bad bytes. A failed HEAD or GET (5xx, timeout, network)
 * says nothing about the object: it is kept and the failure surfaces as the
 * retryable OF_VOLUME_BACKUP_S3 upstream error, like every other S3 call. */
export async function verifyCompletedObject(
  dest: S3Destination,
  key: string,
  expected: { bytes: number; sha256: string; parts: readonly { n: number; etag: string }[] },
  s3: CompletedObjectS3 = { headObject, getObjectSha256, deleteObject }
): Promise<void> {
  let head: Awaited<ReturnType<typeof headObject>>
  try {
    head = await s3.headObject(dest, key)
  } catch (error) {
    throw s3Failure(error)
  }
  let mismatch: OfControlError | null = null
  if (head.contentLength !== expected.bytes) {
    mismatch = new OfControlError(
      502,
      `completed object size ${head.contentLength} does not match the declared ${expected.bytes}`,
      'OF_VOLUME_BACKUP_SIZE'
    )
  } else {
    // The ETag proof only applies when every ETag is in plain md5 form: md5
    // part ETags and a "<md5>-<parts>" object ETag on an object that is not
    // SSE-KMS/SSE-C encrypted. Anything else (encrypted buckets, stores
    // with their own ETag schemes) cannot be compared, so the proof is
    // skipped; the digest check below still applies.
    const composite = expectedMultipartEtag(expected.parts)
    const actual = head.etag === null ? null : unquote(head.etag)
    if (
      composite !== null &&
      actual !== null &&
      !head.encrypted &&
      MULTIPART_ETAG.test(actual) &&
      actual !== unquote(composite)
    ) {
      mismatch = new OfControlError(
        502,
        'completed object etag does not match the uploaded parts',
        'OF_VOLUME_BACKUP_ETAG_MISMATCH'
      )
    }
  }
  if (mismatch) {
    await s3.deleteObject(dest, key).catch(() => undefined)
    throw mismatch
  }
  let digest: Awaited<ReturnType<typeof getObjectSha256>>
  try {
    digest = await s3.getObjectSha256(dest, key, expected.bytes)
  } catch (error) {
    throw s3Failure(error)
  }
  if (digest.bytes !== expected.bytes || digest.sha256 !== expected.sha256) {
    await s3.deleteObject(dest, key).catch(() => undefined)
    throw new OfControlError(
      502,
      'completed object sha256 does not match the declared digest',
      'OF_VOLUME_BACKUP_SHA256_MISMATCH'
    )
  }
}

export function registerCellVolumeBackupRoutes(
  app: Hono,
  deps: VolumeBackupDeps,
  auth: CellAuth,
  errorResponse: ErrorResponse
): void {
  const base = '/api/internal/clusters/:clusterId/of/volume-backups/:opId'

  // Open the multipart upload. A second start for the same op (the
  // controller restarted and lost its in-flight upload) replaces the earlier
  // upload: the new one is recorded first, then the old one is aborted (or
  // its completed object deleted), so the row never points at a dead upload.
  app.post(`${base}/start`, async (c) => {
    try {
      const cellId = await auth(c)
      const opId = bad(opIdShape, c.req.param('opId')) as string
      const body = bad(startInput, await readJson(c, 4096)) as z.output<typeof startInput>
      const row = await activeBackup(deps, cellId, opId)
      const partSizeBytes = Number((row.op_payload as Row | null)?.partSizeBytes ?? 0)
      // The cell splits with the op's partSizeBytes; anything else means it
      // is not uploading what the plane minted.
      const expectedParts =
        partSizeBytes > 0 ? Math.max(1, Math.ceil(body.bytes / partSizeBytes)) : null
      if (expectedParts !== null && body.parts !== expectedParts) {
        throw new OfControlError(
          400,
          `parts must be ceil(bytes / partSizeBytes) = ${expectedParts}`
        )
      }
      const target = row.destination_id
        ? await loadDestination(deps.pool, deps.secrets, String(row.destination_id))
        : null
      if (!target) {
        throw new OfControlError(
          409,
          'The backup destination no longer exists',
          'OF_VOLUME_BACKUP_NO_DESTINATION'
        )
      }
      assertDestinationEnabled(target)
      const key = volumeObjectKey(target.dest, row, new Date(), randomBytes(6).toString('hex'))
      let uploadId: string
      try {
        uploadId = await createMultipartUpload(target.dest, key, deps.backupS3Transport)
      } catch (error) {
        throw s3Failure(error)
      }
      // Capture/consistency evidence belongs to the archive, not to the
      // upload: persist it when the upload opens (and never overwrite a
      // cell-reported interval with the weaker plane bound). Without a cell
      // report, bound the capture window between when the op reached the cell
      // and this upload start; the archive was sealed before either upload
      // part could be sent, so this bound is independent of upload completion.
      const now = new Date()
      let captureStartedAt = dateOrNull(row.capture_started_at)
      let captureFinishedAt = dateOrNull(row.capture_finished_at)
      let captureConsistency = (row.capture_consistency ?? null) as CaptureConsistency | null
      let captureReported = row.capture_reported === true
      const reported = body.capture
      if (reported && captureEvidenceValid(reported, now.getTime())) {
        captureStartedAt = new Date(reported.startedAtMs)
        captureFinishedAt = new Date(reported.finishedAtMs)
        captureConsistency = reported.consistency
        captureReported = true
      } else if (!captureReported) {
        if (!captureStartedAt) {
          captureStartedAt = dateOrNull(row.started_at) ?? dateOrNull(row.created_at) ?? now
        }
        if (!captureFinishedAt) captureFinishedAt = now
      }
      // The snapshot names the destination this upload was just created
      // against — the row's stored snapshot may predate it — so a raced start
      // can give its own upload back without touching the winner's row.
      const newUpload = {
        ...row,
        object_key: key,
        upload_id: uploadId,
        upload_completed_at: null,
        destination_endpoint: target.dest.endpoint,
        destination_bucket: target.dest.bucket,
        destination_region: target.dest.region,
      }
      let previous: Row | null = null
      let replaced = false
      try {
        const client = await deps.pool.connect()
        try {
          await client.query('begin')
          // Lock the row and compare the upload identity that was active when
          // this start was authorized: a concurrent start, completion, abort
          // or op ending must not be overwritten by a stale start.
          const { rows: lockedRows } = await client.query(
            'select * from plane_volume_backups where id=$1 for update',
            [row.id]
          )
          const locked = lockedRows[0] as Row | undefined
          if (
            locked &&
            (locked.upload_id ?? null) === (row.upload_id ?? null) &&
            (locked.object_key ?? null) === (row.object_key ?? null) &&
            ['PENDING', 'RUNNING', 'UPLOADING'].includes(String(locked.status))
          ) {
            await client.query(
              `update plane_volume_backups
                  set status='UPLOADING', object_key=$2, upload_id=$3, bytes=null, sha256=null,
                      upload_completed_at=null, upload_verified_id=null, upload_verified_key=null,
                      started_at=coalesce(started_at, now()),
                      declared_bytes=$4, declared_sha256=$5, declared_parts=$6,
                      destination_endpoint=$7, destination_bucket=$8, destination_region=$9,
                      capture_started_at=$10, capture_finished_at=$11, capture_consistency=$12,
                      capture_reported=$13
                where id=$1`,
              [
                row.id,
                key,
                uploadId,
                body.bytes,
                body.sha256,
                body.parts,
                target.dest.endpoint,
                target.dest.bucket,
                target.dest.region,
                captureStartedAt,
                captureFinishedAt,
                captureConsistency,
                captureReported,
              ]
            )
            previous = locked
            await client.query('commit')
            replaced = true
          } else {
            await client.query('rollback')
          }
        } catch (error) {
          await client.query('rollback').catch(() => undefined)
          throw error
        } finally {
          client.release()
        }
      } catch (error) {
        await releaseUpload(deps, newUpload, { clear: false }).catch(() => undefined)
        throw error
      }
      if (!replaced) {
        await releaseUpload(deps, newUpload, { clear: false })
        throw new OfControlError(
          409,
          'Volume backup start raced with another start',
          'OF_VOLUME_BACKUP_CONFLICT'
        )
      }
      if (previous?.upload_id) {
        // Best effort: an orphaned multipart upload or completed object from
        // the replaced attempt only costs storage until the bucket lifecycle
        // rule (or a manual abort) clears it. `previous` carries the state
        // read under the row lock, so a completed-but-unacked old upload is
        // deleted rather than merely aborted.
        await releaseUpload(deps, previous, { clear: false })
      }
      await audit(deps, cellId, row, 'backup.volume.upload_start', {
        objectKey: key,
        bytes: body.bytes,
        sha256: body.sha256,
        parts: body.parts,
        ...(previous?.upload_id ? { replacedObjectKey: previous.object_key } : {}),
      })
      return c.json({ data: { objectKey: key, partSizeBytes } })
    } catch (error) {
      return errorResponse(c, error)
    }
  })

  // One presigned PUT per part, valid for 15 minutes — a leaked URL can
  // only overwrite that part of this in-flight upload.
  app.post(`${base}/parts/:n`, async (c) => {
    try {
      const cellId = await auth(c)
      const opId = bad(opIdShape, c.req.param('opId')) as string
      const n = bad(partNumber, c.req.param('n')) as number
      const row = await activeBackup(deps, cellId, opId)
      if (!row.upload_id || !row.object_key || row.upload_completed_at) {
        throw new OfControlError(
          409,
          'No open upload for this backup: call start first',
          'OF_VOLUME_BACKUP_NOT_STARTED'
        )
      }
      const target = await loadDestination(deps.pool, deps.secrets, String(row.destination_id))
      if (!target) {
        throw new OfControlError(
          409,
          'The backup destination no longer exists',
          'OF_VOLUME_BACKUP_NO_DESTINATION'
        )
      }
      assertDestinationEnabled(target)
      const now = new Date()
      const url = presignUploadPart(
        target.dest,
        String(row.object_key),
        String(row.upload_id),
        n,
        VOLUME_BACKUP_PART_URL_TTL_SEC,
        now
      )
      return c.json({
        data: {
          url,
          method: 'PUT',
          expiresAt: new Date(now.getTime() + VOLUME_BACKUP_PART_URL_TTL_SEC * 1000).toISOString(),
        },
      })
    } catch (error) {
      return errorResponse(c, error)
    }
  })

  app.post(`${base}/complete`, async (c) => {
    try {
      const cellId = await auth(c)
      const opId = bad(opIdShape, c.req.param('opId')) as string
      const body = bad(completeInput, await readJson(c, 2 * 1024 * 1024)) as z.output<
        typeof completeInput
      >
      for (let i = 1; i < body.parts.length; i++) {
        if (body.parts[i]!.n <= body.parts[i - 1]!.n) {
          throw new OfControlError(400, 'parts must be in strictly ascending order')
        }
      }
      const row = await activeBackup(deps, cellId, opId)
      const uploadId =
        typeof row.upload_id === 'string' && row.upload_id.length > 0 ? row.upload_id : null
      const objectKey =
        typeof row.object_key === 'string' && row.object_key.length > 0 ? row.object_key : null
      if (!uploadId || !objectKey) {
        throw new OfControlError(
          409,
          'No open upload for this backup',
          'OF_VOLUME_BACKUP_NOT_STARTED'
        )
      }
      const loadTarget = async () => {
        const loaded = await loadDestination(deps.pool, deps.secrets, String(row.destination_id))
        if (!loaded) {
          throw new OfControlError(
            409,
            'The backup destination no longer exists',
            'OF_VOLUME_BACKUP_NO_DESTINATION'
          )
        }
        return loaded
      }
      const staleUpload = (message: string) =>
        new OfControlError(409, message, 'OF_VOLUME_BACKUP_CONFLICT')
      const sameActiveUpload = async () => {
        const { rows } = await deps.pool.query(
          `select 1 from plane_volume_backups
            where id=$1 and upload_id=$2 and object_key=$3
              and status in ('PENDING','RUNNING','UPLOADING')`,
          [row.id, uploadId, objectKey]
        )
        return rows.length > 0
      }
      // A mismatch cleanup may delete the object only while the row still
      // records this attempt as active. Once a replacement start, abort or
      // DONE ack moved the row on, the old object must be left alone.
      const activeObjectS3 = (): CompletedObjectS3 => {
        const base = completedObjectS3(deps)
        return {
          headObject: base.headObject,
          getObjectSha256: base.getObjectSha256,
          deleteObject: async (dest, key) => {
            const { rows } = await deps.pool.query(
              `select 1 from plane_volume_backups
                where id=$1 and upload_id=$2 and object_key=$3
                  and status in ('PENDING','RUNNING','UPLOADING')`,
              [row.id, uploadId, objectKey]
            )
            if (rows.length > 0) await base.deleteObject(dest, key)
          },
        }
      }
      const discardUnreferencedObject = async (dest: S3Destination) => {
        const { rows } = await deps.pool.query(
          'select object_key from plane_volume_backups where id=$1',
          [row.id]
        )
        const current = rows[0] as Row | undefined
        if (!current || current.object_key !== objectKey) {
          await completedObjectS3(deps)
            .deleteObject(dest, objectKey)
            .catch(() => undefined)
        }
      }
      if (row.upload_completed_at) {
        if (Number(row.bytes) !== body.bytes || row.sha256 !== body.sha256) {
          throw new OfControlError(
            409,
            'Upload already completed with different bytes/sha256',
            'OF_VOLUME_BACKUP_CONFLICT'
          )
        }
        const target = await loadTarget()
        // A replay confirms an already-recorded completion, so it is
        // measured again before being confirmed: accepting no new bytes,
        // the read-only re-measurement uses the any-state destination
        // rather than the enabled gate for fresh completions below. A
        // mismatch condemns the object, so the recorded completion is
        // cleared with it — a later DONE ack must not certify it — but only
        // while this upload identity is still the one the row records. A
        // row a DONE ack finished while this re-hash ran keeps its record.
        try {
          await verifyCompletedObject(target.dest, objectKey, body, activeObjectS3())
        } catch (error) {
          if (error instanceof OfControlError && OBJECT_MISMATCH_CODES.has(error.errorCode ?? '')) {
            const cleared = await deps.pool.query(
              `update plane_volume_backups
                  set bytes=null, sha256=null, upload_completed_at=null,
                      upload_verified_id=null, upload_verified_key=null
                where id=$1 and upload_id=$2 and object_key=$3
                  and upload_completed_at is not null
                  and status in ('PENDING','RUNNING','UPLOADING')`,
              [row.id, uploadId, objectKey]
            )
            if (!cleared.rowCount) {
              const { rows: currentRows } = await deps.pool.query(
                'select upload_id, object_key from plane_volume_backups where id=$1',
                [row.id]
              )
              const current = currentRows[0] as Row | undefined
              if (!current || current.upload_id !== uploadId || current.object_key !== objectKey) {
                throw staleUpload('Upload was replaced while its completion was being verified')
              }
            }
          }
          throw error
        }
        const confirmed = await deps.pool.query(
          `update plane_volume_backups
              set upload_verified_id=upload_id, upload_verified_key=object_key
            where id=$1 and upload_id=$2 and object_key=$3
              and upload_completed_at is not null
              and status in ('PENDING','RUNNING','UPLOADING')
            returning id`,
          [row.id, uploadId, objectKey]
        )
        if (!confirmed.rowCount) {
          throw staleUpload('Upload was replaced while its completion was being replayed')
        }
        return c.json({
          data: { objectKey, bytes: body.bytes, sha256: body.sha256 },
        })
      }
      const target = await loadTarget()
      assertDestinationEnabled(target)
      // The completion must agree with what the cell declared when it opened
      // the upload: the declaration is the value the op payload budgeted, and
      // drifting from it means the cell is not uploading what it announced.
      if (
        row.declared_bytes !== null &&
        row.declared_bytes !== undefined &&
        (Number(row.declared_bytes) !== body.bytes ||
          row.declared_sha256 !== body.sha256 ||
          Number(row.declared_parts) !== body.parts.length)
      ) {
        throw new OfControlError(
          409,
          'complete must match the bytes/sha256/parts declared at start',
          'OF_VOLUME_BACKUP_DECLARATION'
        )
      }
      try {
        await completeMultipartUpload(
          target.dest,
          objectKey,
          uploadId,
          body.parts,
          deps.backupS3Transport
        )
      } catch (error) {
        // NoSuchUpload on a retry: an earlier attempt may already have
        // completed the upload and then failed verification transiently
        // (the object is kept in that case). Fall through and measure the
        // object; a missing object fails the HEAD below as a retryable error.
        if (!isNoSuchUpload(error)) throw s3Failure(error)
      }
      if (!(await sameActiveUpload())) {
        // A stale completion must not measure, condemn or record anything for
        // the upload that replaced it; only an unreferenced attempt object is
        // safe to discard.
        await discardUnreferencedObject(target.dest)
        throw staleUpload('Upload was replaced before its completion was recorded')
      }
      await verifyCompletedObject(target.dest, objectKey, body, activeObjectS3())
      const recorded = await deps.pool.query(
        `update plane_volume_backups
            set bytes=$4, sha256=$5, upload_completed_at=now(),
                upload_verified_id=upload_id, upload_verified_key=object_key
          where id=$1 and upload_id=$2 and object_key=$3
            and upload_completed_at is null
            and status in ('PENDING','RUNNING','UPLOADING')
          returning id`,
        [row.id, uploadId, objectKey, body.bytes, body.sha256]
      )
      if (!recorded.rowCount) {
        const { rows: currentRows } = await deps.pool.query(
          `select upload_id, object_key, upload_completed_at, bytes, sha256, status
             from plane_volume_backups where id=$1`,
          [row.id]
        )
        const current = currentRows[0] as Row | undefined
        const sameActiveIdentity =
          !!current &&
          current.upload_id === uploadId &&
          current.object_key === objectKey &&
          ['PENDING', 'RUNNING', 'UPLOADING'].includes(String(current.status))
        if (
          current &&
          current.object_key === objectKey &&
          current.upload_completed_at != null &&
          Number(current.bytes) === body.bytes &&
          current.sha256 === body.sha256 &&
          (sameActiveIdentity || String(current.status) === 'DONE')
        ) {
          // A concurrent completion of this same attempt won the write; the
          // verified object and recorded metadata are identical.
          return c.json({
            data: { objectKey, bytes: body.bytes, sha256: body.sha256 },
          })
        }
        await discardUnreferencedObject(target.dest)
        throw staleUpload('Upload was replaced before its completion was recorded')
      }
      await audit(deps, cellId, row, 'backup.volume.upload_complete', {
        bytes: body.bytes,
        sha256: body.sha256,
        parts: body.parts.length,
      })
      return c.json({ data: { objectKey, bytes: body.bytes, sha256: body.sha256 } })
    } catch (error) {
      return errorResponse(c, error)
    }
  })

  // The cell gives the upload back (any upload failure, or expiry while
  // uploading). The backup itself is finalized by the op ack that follows,
  // which carries the real E_VOLUME_BACKUP_* code, or by op expiry.
  app.post(`${base}/abort`, async (c) => {
    try {
      const cellId = await auth(c)
      const opId = bad(opIdShape, c.req.param('opId')) as string
      const body = bad(abortInput, await readJsonOrEmpty(c)) as z.output<typeof abortInput>
      const row = await activeBackup(deps, cellId, opId)
      if (row.upload_id && row.object_key) {
        const uploadId = String(row.upload_id)
        const objectKey = String(row.object_key)
        const released = await releaseUpload(deps, row, { clear: false })
        if (released) {
          const cleared = await deps.pool.query(
            `update plane_volume_backups
                set status='RUNNING', upload_id=null, object_key=null, bytes=null, sha256=null,
                    upload_completed_at=null, upload_verified_id=null, upload_verified_key=null
              where id=$1 and upload_id=$2 and object_key=$3
                and status in ('PENDING','RUNNING','UPLOADING')`,
            [row.id, uploadId, objectKey]
          )
          if (!cleared.rowCount) {
            throw new OfControlError(
              409,
              'Upload was replaced before it could be aborted',
              'OF_VOLUME_BACKUP_CONFLICT'
            )
          }
        }
        await audit(
          deps,
          cellId,
          row,
          'backup.volume.upload_abort',
          { objectKey, released, ...(body.error ? { error: body.error } : {}) },
          'failed'
        )
      }
      return c.json({ data: { aborted: true } })
    } catch (error) {
      return errorResponse(c, error)
    }
  })
}

// ------------------------------------------------------------------ op ack

export interface VolumeBackupDoneRef {
  bytes: number
  sha256: string
  stoppedContainer: boolean
  durationMs: number
  capture?: CaptureEvidence
}

/** Shape check of a DONE result; null = malformed. */
export function volumeBackupDoneRef(result: unknown): VolumeBackupDoneRef | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  const r = result as Record<string, unknown>
  if (
    !Number.isSafeInteger(r.bytes) ||
    (r.bytes as number) < 0 ||
    typeof r.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(r.sha256) ||
    typeof r.stoppedContainer !== 'boolean' ||
    !Number.isSafeInteger(r.durationMs) ||
    (r.durationMs as number) < 0
  ) {
    return null
  }
  let capture: CaptureEvidence | undefined
  if (r.capture !== undefined && r.capture !== null) {
    const parsed = captureEvidenceInput.safeParse(r.capture)
    if (!parsed.success) return null
    capture = parsed.data as CaptureEvidence
  }
  return {
    bytes: r.bytes as number,
    sha256: r.sha256,
    stoppedContainer: r.stoppedContainer,
    durationMs: r.durationMs as number,
    ...(capture ? { capture } : {}),
  }
}

/** Inside the ack transaction: a DONE claim must match the completed upload. */
export async function verifyVolumeBackupDone(
  tx: PoolClient,
  opId: string,
  ref: VolumeBackupDoneRef
): Promise<boolean> {
  const { rows } = await tx.query(
    `select bytes, sha256, upload_completed_at, upload_id, object_key,
            upload_verified_id, upload_verified_key, status
       from plane_volume_backups
      where op_id=$1 for update`,
    [opId]
  )
  const row = rows[0] as Row | undefined
  return (
    !!row &&
    typeof row.upload_id === 'string' &&
    row.upload_id.length > 0 &&
    typeof row.object_key === 'string' &&
    row.object_key.length > 0 &&
    row.upload_verified_id === row.upload_id &&
    row.upload_verified_key === row.object_key &&
    !!row.upload_completed_at &&
    ['PENDING', 'RUNNING', 'UPLOADING'].includes(String(row.status)) &&
    Number(row.bytes) === ref.bytes &&
    row.sha256 === ref.sha256
  )
}

/**
 * Inside the ack transaction, after the op row moved: finalize the backup.
 * Returns the row when it ended unsuccessfully, for post-commit S3 cleanup
 * and notification.
 */
export async function applyVolumeBackupAck(
  tx: PoolClient,
  opId: string,
  status: string,
  ref: VolumeBackupDoneRef | null,
  error: string | null
): Promise<Row | null> {
  if (status === 'DONE' && ref) {
    const reportedCapture = ref.capture && captureEvidenceValid(ref.capture) ? ref.capture : null
    const finalized = await tx.query(
      `update plane_volume_backups
          set status='DONE', stopped_container=$2, finished_at=now(), upload_id=null,
              upload_verified_id=null, upload_verified_key=null, error=null,
              capture_started_at=case when $3::boolean then $4::timestamptz else capture_started_at end,
              capture_finished_at=case when $3::boolean then $5::timestamptz else capture_finished_at end,
              capture_consistency=case
                when $3::boolean then $6
                when capture_consistency is null then $7
                else capture_consistency
              end,
              capture_reported=case when $3::boolean then true else capture_reported end
        where op_id=$1 and upload_id is not null and object_key is not null
          and upload_verified_id=upload_id and upload_verified_key=object_key
          and upload_completed_at is not null
          and status in ('PENDING','RUNNING','UPLOADING')`,
      [
        opId,
        ref.stoppedContainer,
        reportedCapture !== null,
        reportedCapture ? new Date(reportedCapture.startedAtMs) : null,
        reportedCapture ? new Date(reportedCapture.finishedAtMs) : null,
        reportedCapture ? reportedCapture.consistency : null,
        ref.stoppedContainer ? 'offline' : 'crash-consistent',
      ]
    )
    if (!finalized.rowCount) {
      throw new OfControlError(
        409,
        'Volume backup changed during acknowledgement',
        'OF_VOLUME_BACKUP_CONFLICT'
      )
    }
    return null
  }
  const { rows } = await tx.query(
    `update plane_volume_backups set status=$2, error=$3, finished_at=now()
      where op_id=$1 and status in ('PENDING','RUNNING','UPLOADING') returning *`,
    [opId, status === 'EXPIRED' ? 'EXPIRED' : 'FAILED', error || `the cell reported ${status}`]
  )
  return (rows[0] as Row | undefined) ?? null
}

/** After commit: give back the S3 upload and tell the operator. */
export async function finishFailedVolumeBackup(
  deps: VolumeBackupDeps,
  cellId: string,
  row: Row
): Promise<void> {
  await releaseUpload(deps, row)
  await notifyVolumeBackupFailed(
    deps.pool,
    row,
    String(row.status).toLowerCase(),
    String(row.error)
  )
  await audit(deps, cellId, row, 'backup.volume.fail', { error: row.error }, 'failed')
}

export async function auditVolumeBackupDone(
  deps: VolumeBackupDeps,
  cellId: string,
  opId: string,
  ref: VolumeBackupDoneRef
): Promise<void> {
  const { rows } = await deps.pool.query('select * from plane_volume_backups where op_id=$1', [
    opId,
  ])
  if (rows[0]) {
    await audit(deps, cellId, rows[0] as Row, 'backup.volume.done', {
      bytes: ref.bytes,
      sha256: ref.sha256,
      stoppedContainer: ref.stoppedContainer,
      durationMs: ref.durationMs,
      ...(ref.capture ? { capture: ref.capture } : {}),
    })
  }
}
