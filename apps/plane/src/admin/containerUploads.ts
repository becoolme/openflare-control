/** Local build-context upload intake (image build pipeline §9.1).
 *
 * Uploads are stored, quotaed, audited and expired here; upload-backed
 * deployment enqueue lives with the container deployment routes, and execution
 * is leased through the internal image-build runner queue. The feature flag
 * fails closed by default across all three pieces.
 */
import type { Hono } from 'hono'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { OfControlError } from 'openflare-control'
import type { Pool, PoolClient } from 'pg'
import { containerName } from '../containerSpec.js'
import {
  ContainerUploadArchiveError,
  ContainerUploadDetectionAbortedError,
  detectUploadedAppBuild,
} from '../containerUploadDetection.js'
import {
  assertContainerUploadDetectionTimeoutMs,
  createContainerUploadDetectionLimiter,
  DEFAULT_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS,
} from '../containerUploadDetectionLimiter.js'
import {
  CONTAINER_UPLOAD_ID_SHAPE,
  ContainerUploadTooLargeError,
  DEFAULT_CONTAINER_UPLOAD_MAX_BYTES,
  DEFAULT_CONTAINER_UPLOAD_STORAGE_BYTES,
  DEFAULT_CONTAINER_UPLOAD_TTL_MS,
} from '../containerUploadStore.js'
import type { Context } from 'hono'
import type { AuditActor } from '../audit.js'
import {
  type AdminDeps,
  iso,
  opSubmitter,
  parse,
  requireTeam,
  s,
  withAdvisoryLocks,
} from './context.js'
import { writeAudit } from './standaloneContainers.js'
import { imageBuildsFeatureEnabled } from '../featureGates.js'
import {
  emitImageBuildMetrics,
  imageBuildUploadPoints,
  imageBuildUploadsExpiredPoints,
} from '../metrics/imageBuilds.js'

const newUploadId = () => 'upl_' + randomBytes(12).toString('hex')

type UploadRow = Record<string, unknown>

function mapUpload(row: UploadRow) {
  return {
    uploadId: s(row.upload_id),
    sha256: s(row.sha256),
    bytes: Number(row.bytes),
    expiresAt: iso(row.expires_at),
  }
}

export function uploadsEnabled(deps: AdminDeps): boolean {
  return imageBuildsFeatureEnabled(deps)
}

export function uploadSettings(deps: AdminDeps) {
  return {
    maxBytes: deps.imageBuilds?.uploadMaxBytes ?? DEFAULT_CONTAINER_UPLOAD_MAX_BYTES,
    ttlMs: deps.imageBuilds?.uploadTtlMs ?? DEFAULT_CONTAINER_UPLOAD_TTL_MS,
    storageBytes: deps.imageBuilds?.uploadStorageBytes ?? DEFAULT_CONTAINER_UPLOAD_STORAGE_BYTES,
  }
}

export function assertUploadsEnabled(deps: AdminDeps): void {
  if (!uploadsEnabled(deps)) {
    throw new OfControlError(
      409,
      'Image builds are disabled on this control plane',
      'OF_IMAGE_BUILDS_DISABLED'
    )
  }
}

export function assertGzipContentType(header: string | undefined): void {
  const mediaType = (header ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/gzip') {
    throw new OfControlError(
      400,
      'Build context uploads require Content-Type: application/gzip',
      'OF_BUILD_CONTEXT_CONTENT_TYPE'
    )
  }
}

async function expiredReadyUploads(
  client: PoolClient,
  team: string,
  cell: string,
  name: string,
  sha256: string
): Promise<UploadRow[]> {
  const result = await client.query(
    `delete from plane_container_uploads
      where team_id=$1 and cell_id=$2 and container_name=$3 and sha256=$4
        and status='READY' and expires_at <= now()
      returning upload_id, storage_key`,
    [team, cell, name, sha256]
  )
  return result.rows as UploadRow[]
}

/** In-flight build-context uploads per team, in bytes. A stream reserves its
 * declared length (or what the team quota still allows) before the first byte
 * is stored and releases it once its row commits, so concurrent streams cannot
 * multiply past the quota before the quota query can see their rows. Mirrors
 * the D1 transfer reservation ledger. */
const uploadInflight = new Map<string, number>()

function uploadQuotaDisabled(): OfControlError {
  return new OfControlError(
    429,
    'Build upload quota exceeded: uploadStorageBytes is disabled for this team',
    'OF_BUILD_QUOTA_EXCEEDED'
  )
}

function uploadQuotaExceeded(used: number, quota: number): OfControlError {
  return new OfControlError(
    429,
    `Build upload quota exceeded: uploadStorageBytes (${used}/${quota} bytes)`,
    'OF_BUILD_QUOTA_EXCEEDED'
  )
}

async function readUploadQuota(
  db: Pool | PoolClient,
  team: string,
  platformDefault: number
): Promise<number> {
  const quotaRows = await db.query(
    'select upload_storage_bytes from plane_team_quotas where team_id=$1',
    [team]
  )
  const configured = quotaRows.rows[0]?.upload_storage_bytes
  const quota = configured == null ? platformDefault : Number(configured)
  if (quota === 0) throw uploadQuotaDisabled()
  return quota
}

async function readUploadUsage(db: Pool | PoolClient, team: string): Promise<number> {
  const usedRows = await db.query(
    `select coalesce(sum(bytes),0)::bigint as used
       from plane_container_uploads
      where team_id=$1 and status <> 'EXPIRED'`,
    [team]
  )
  return Number(usedRows.rows[0]?.used ?? 0)
}

interface UploadReservation {
  /** Hard cap for the streaming write: the declared length, or the bytes the
   * team quota still allows when the length is not declared (chunked). */
  maxBytes: number
  /** True when the cap came from the team quota rather than the per-upload
   * limit, so a stream that hits it is a quota rejection (429), not a 413. */
  quotaLimited: boolean
  quota: number
  usedAtReservation: number
  release: () => void
}

/**
 * Reserve quota for one stream before it starts. The read and the ledger write
 * are one synchronous step (no await between them), so concurrent requests in
 * this process cannot both pass the same free-byte snapshot. A declared length
 * that cannot fit is refused before the body is read; an undeclared (chunked)
 * body streams only up to the remaining quota.
 */
async function reserveUploadQuota(
  deps: AdminDeps,
  team: string,
  declaredBytes: number | undefined,
  settings: ReturnType<typeof uploadSettings>
): Promise<UploadReservation> {
  const quota = await readUploadQuota(deps.pool, team, settings.storageBytes)
  const used = await readUploadUsage(deps.pool, team)
  const inflight = uploadInflight.get(team) ?? 0
  const available = quota - used - inflight
  const declared =
    declaredBytes !== undefined && declaredBytes > 0
      ? Math.min(declaredBytes, settings.maxBytes)
      : undefined
  if (declared !== undefined && declared > available) {
    throw uploadQuotaExceeded(used + inflight + declared, quota)
  }
  const wanted = declared ?? settings.maxBytes
  const maxBytes = Math.min(wanted, available)
  if (maxBytes <= 0) throw uploadQuotaExceeded(used + inflight, quota)
  uploadInflight.set(team, inflight + maxBytes)
  let released = false
  return {
    maxBytes,
    quotaLimited: maxBytes < wanted,
    quota,
    usedAtReservation: used + inflight,
    release: () => {
      if (released) return
      released = true
      const left = (uploadInflight.get(team) ?? 0) - maxBytes
      if (left > 0) uploadInflight.set(team, left)
      else uploadInflight.delete(team)
    },
  }
}

async function assertUploadQuota(
  client: PoolClient,
  team: string,
  platformDefault: number
): Promise<void> {
  const quota = await readUploadQuota(client, team, platformDefault)
  const used = await readUploadUsage(client, team)
  // The reservation ledger already covers every stream in this process whose
  // row is not committed yet, including this one.
  const inflight = uploadInflight.get(team) ?? 0
  if (used + inflight > quota) throw uploadQuotaExceeded(used + inflight, quota)
}

export interface StoreContainerUploadInput {
  team: string
  cell: string
  name: string
  body: Readable
  /** Honest Content-Length when the caller has one; absent for chunked bodies,
   * which then reserve (and stream at most) the remaining team quota. */
  declaredBytes?: number
  auditActor?: AuditActor
  auditDetailExtra?: Record<string, unknown>
}

/**
 * Stream one compressed context into the build-context store and record its
 * upload row: the team quota is reserved before the first stored byte, the
 * per-upload byte cap is enforced while streaming, same-digest READY rows are
 * replayed idempotently, expired same-digest rows are replaced, the committed
 * bytes are rechecked under the per-team advisory lock, and the intake is
 * audited. Shared by the user upload endpoint and the internal
 * git-runner context intake; callers own their feature-flag, content-type,
 * declared-length and empty-body prechecks.
 */
export async function storeContainerUpload(
  deps: AdminDeps,
  c: Context,
  input: StoreContainerUploadInput
): Promise<UploadRow> {
  const store = deps.containerUploadStore
  if (!store) {
    throw new OfControlError(
      503,
      'Container upload object store is not configured',
      'OF_BUILD_CONTEXT_STORE_UNAVAILABLE'
    )
  }
  const { team, cell, name } = input
  const settings = uploadSettings(deps)
  const uploadId = newUploadId()
  const cleanup = new Set<string>()
  let expiredReplaced = 0
  let row: UploadRow | null = null
  let stored: { sha256: string; bytes: number } | null = null
  let keepStored = false
  let idempotentReplay = false

  // Reserve before the first stored byte: the quota check must not wait for a
  // complete stream, or concurrent uploads could each fill the shared disk
  // before any of their rows is visible to the quota query.
  const reservation = await reserveUploadQuota(deps, team, input.declaredBytes, settings)
  try {
    let storedResult: { sha256: string; bytes: number }
    try {
      storedResult = await store.putStream(uploadId, input.body, reservation.maxBytes)
    } catch (error) {
      if (error instanceof ContainerUploadTooLargeError) {
        if (reservation.quotaLimited) {
          // The stream hit the remaining team quota, not the per-upload cap.
          throw uploadQuotaExceeded(
            reservation.usedAtReservation + reservation.maxBytes,
            reservation.quota
          )
        }
        throw new OfControlError(
          413,
          `Build context exceeds the ${settings.maxBytes}-byte compressed upload limit`,
          'OF_BUILD_CONTEXT_TOO_LARGE'
        )
      }
      throw error
    }
    stored = storedResult
    const digest = storedResult.sha256
    const expiresAt = new Date(Date.now() + settings.ttlMs)
    await withAdvisoryLocks(deps, [`plane-container-uploads:${team}`], async (client) => {
      await client.query('begin')
      try {
        for (const expired of await expiredReadyUploads(client, team, cell, name, digest)) {
          cleanup.add(s(expired.storage_key))
          expiredReplaced++
        }
        const existing = await client.query(
          `select upload_id, sha256, bytes, expires_at, storage_key
             from plane_container_uploads
            where team_id=$1 and cell_id=$2 and container_name=$3 and sha256=$4
              and status='READY' and expires_at > now()
            order by expires_at desc, upload_id desc
            limit 1
            for update`,
          [team, cell, name, digest]
        )
        if (existing.rows[0]) {
          row = existing.rows[0] as UploadRow
          idempotentReplay = true
        } else {
          await assertUploadQuota(client, team, settings.storageBytes)
          const inserted = await client.query(
            `insert into plane_container_uploads
               (upload_id, team_id, cell_id, container_name, sha256, bytes, storage_key, expires_at)
             values ($1,$2,$3,$4,$5,$6,$7,$8)
             returning upload_id, sha256, bytes, expires_at, storage_key`,
            [uploadId, team, cell, name, digest, storedResult.bytes, uploadId, expiresAt]
          )
          row = inserted.rows[0] as UploadRow
          keepStored = true
        }
        await writeAudit(client, c, {
          teamId: team,
          action: 'container.upload.create',
          targetKind: 'container.upload',
          targetId: s(row.upload_id),
          ...(input.auditActor ? { actor: input.auditActor } : {}),
          detail: {
            containerName: name,
            sha256: digest,
            bytes: storedResult.bytes,
            expiresAt: iso(row.expires_at),
            ...(idempotentReplay ? { idempotentReplay: true } : {}),
            ...(input.auditDetailExtra ?? {}),
          },
        })
        await client.query('commit')
      } catch (error) {
        await client.query('rollback').catch(() => undefined)
        throw error
      }
    })
  } catch (error) {
    if (stored && !keepStored) await store.delete(uploadId)
    throw error
  } finally {
    reservation.release()
  }

  if (!row || !stored) throw new OfControlError(500, 'Container upload did not round-trip')
  if (!keepStored) await store.delete(uploadId)
  for (const key of cleanup) await store.delete(key)
  // The upload row committed above; count its bytes once (an idempotent
  // replay stored nothing new) plus any expired same-digest rows replaced.
  emitImageBuildMetrics(deps.metrics, [
    ...(keepStored ? imageBuildUploadPoints(cell, stored.bytes, Date.now()) : []),
    ...imageBuildUploadsExpiredPoints(cell, expiredReplaced, Date.now()),
  ])
  return row
}

export function registerContainerUploads(app: Hono, deps: AdminDeps): void {
  // One limiter per registration: the plane registers these routes once, so
  // the bound is process-wide there, while tests wiring a fresh app get a
  // fresh bound instead of leaking slots between apps.
  const detectionLimiter =
    deps.imageBuilds?.detectionPreviewLimiter ??
    createContainerUploadDetectionLimiter({
      maxConcurrent: deps.imageBuilds?.detectionPreviewMaxConcurrent,
      maxPerPrincipal: deps.imageBuilds?.detectionPreviewMaxPerPrincipal,
      maxPerTeam: deps.imageBuilds?.detectionPreviewMaxPerTeam,
    })
  const detectionTimeoutMs =
    deps.imageBuilds?.detectionPreviewTimeoutMs ?? DEFAULT_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS
  assertContainerUploadDetectionTimeoutMs(detectionTimeoutMs)
  // Read-only build availability. The console uses it to explain the upload
  // CLI command on New app, and a client can read the limits before it packs
  // a context. `enabled` is the plane-wide flag that gates uploads and
  // upload-backed deployments (`OF_IMAGE_BUILDS_DISABLED`).
  app.get('/api/v1/image-builds/settings', (c) => {
    const limits = uploadSettings(deps)
    return c.json({
      data: {
        enabled: uploadsEnabled(deps),
        maxUploadBytes: limits.maxBytes,
        uploadTtlMs: limits.ttlMs,
      },
    })
  })

  app.post('/api/v1/cells/:cellId/teams/:teamId/containers/:name/uploads', async (c) => {
    assertUploadsEnabled(deps)
    const store = deps.containerUploadStore
    if (!store) {
      throw new OfControlError(
        503,
        'Container upload object store is not configured',
        'OF_BUILD_CONTEXT_STORE_UNAVAILABLE'
      )
    }
    const { cellId: cell, teamId: team, name: rawName } = c.req.param()
    const name = parse(containerName, rawName)
    await requireTeam(deps, team)
    assertGzipContentType(c.req.header('content-type'))

    const settings = uploadSettings(deps)
    const declared = Number(c.req.header('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > settings.maxBytes) {
      throw new OfControlError(
        413,
        `Build context exceeds the ${settings.maxBytes}-byte compressed upload limit`,
        'OF_BUILD_CONTEXT_TOO_LARGE'
      )
    }
    if (!c.req.raw.body) {
      throw new OfControlError(400, 'Build context upload body is empty', 'OF_BUILD_CONTEXT_EMPTY')
    }

    const row = await storeContainerUpload(deps, c, {
      team,
      cell,
      name,
      body: Readable.fromWeb(c.req.raw.body as never),
      ...(Number.isFinite(declared) && declared > 0 ? { declaredBytes: declared } : {}),
    })
    return c.json({ data: mapUpload(row) }, 201)
  })

  // Detection preview reads the same team/cell/container-scoped upload row and
  // applies the same upload authorization (containers:write, deployer with
  // member deploys enabled) even though the HTTP method is a read. The bytes
  // are streamed through the tar parser; nothing is extracted to disk.
  app.get(
    '/api/v1/cells/:cellId/teams/:teamId/containers/:name/uploads/:uploadId/detection-preview',
    async (c) => {
      assertUploadsEnabled(deps)
      const store = deps.containerUploadStore
      if (!store) {
        throw new OfControlError(
          503,
          'Container upload object store is not configured',
          'OF_BUILD_CONTEXT_STORE_UNAVAILABLE'
        )
      }
      const { cellId: cell, teamId: team, name: rawName, uploadId } = c.req.param()
      const name = parse(containerName, rawName)
      await requireTeam(deps, team)
      if (!CONTAINER_UPLOAD_ID_SHAPE.test(uploadId)) {
        throw new OfControlError(
          404,
          'Build context upload not found',
          'OF_BUILD_CONTEXT_NOT_FOUND'
        )
      }

      const result = await deps.pool.query(
        `select status, expires_at, storage_key
           from plane_container_uploads
          where upload_id=$1 and team_id=$2 and cell_id=$3 and container_name=$4`,
        [uploadId, team, cell, name]
      )
      const row = result.rows[0] as UploadRow | undefined
      // A missing row also covers an upload id from another team or container:
      // those queries never see the row, so the refusal does not leak existence.
      if (!row) {
        throw new OfControlError(
          404,
          'Build context upload not found',
          'OF_BUILD_CONTEXT_NOT_FOUND'
        )
      }
      if (row.status === 'EXPIRED' || new Date(String(row.expires_at)).getTime() <= Date.now()) {
        throw new OfControlError(
          410,
          'Build context upload has expired',
          'OF_BUILD_CONTEXT_EXPIRED'
        )
      }

      // Bound the inflation work before opening the stored object: a preview
      // streams up to the detector's decompressed cap through gunzip on this
      // process, and the same object can be re-previewed for its whole TTL.
      // Excess previews refuse immediately (429) instead of queueing behind
      // CPU-bound work; the per-principal and per-team caps keep one
      // credential from taking every process-wide slot.
      const submitter = opSubmitter(c)
      const principal = submitter.id ? `${submitter.kind}:${submitter.id}` : `team:${team}`
      const lease = detectionLimiter.tryAcquire({ principal, team })
      if (!lease) {
        c.header('Retry-After', '1')
        throw new OfControlError(
          429,
          'Too many concurrent detection previews; retry shortly',
          'OF_BUILD_CONTEXT_DETECTION_BUSY'
        )
      }

      // One controller carries both cancellation sources into the detector:
      // the overall deadline and the HTTP client disconnecting. `timedOut`
      // is the only thing that tells them apart when the detector reports
      // the cancellation, so a client that simply goes away is not reported
      // as a server-side timeout (or as a malformed archive).
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, detectionTimeoutMs)
      timer.unref?.()
      const clientSignal = c.req.raw.signal
      const forwardClientAbort = () => controller.abort(clientSignal.reason)
      const abortedPreviewError = (): OfControlError =>
        timedOut
          ? new OfControlError(
              504,
              'Build context detection preview did not complete in time',
              'OF_BUILD_CONTEXT_TIMEOUT'
            )
          : new OfControlError(
              499,
              'Build context detection preview was cancelled',
              'OF_BUILD_CONTEXT_CANCELLED'
            )
      try {
        if (clientSignal.aborted) forwardClientAbort()
        else clientSignal.addEventListener('abort', forwardClientAbort, { once: true })
        if (controller.signal.aborted) throw abortedPreviewError()

        // The deadline also bounds opening the stored object: a store whose
        // open stalls must not hold the limiter slot past the deadline. When
        // the deadline wins the race the open may still land later, so its
        // stream is destroyed (and a late failure swallowed) instead of
        // leaking a reader nobody owns.
        const openPromise = store.open(s(String(row.storage_key)))
        let rejectOpenOnAbort: ((error: unknown) => void) | undefined
        const abortedOpen = new Promise<never>((_, reject) => {
          rejectOpenOnAbort = reject
        })
        const onControllerAbort = () =>
          rejectOpenOnAbort?.(new ContainerUploadDetectionAbortedError())
        controller.signal.addEventListener('abort', onControllerAbort, { once: true })
        let source: Readable | null
        try {
          source = await Promise.race([openPromise, abortedOpen])
        } catch (error) {
          if (error instanceof ContainerUploadDetectionAbortedError) {
            void openPromise.then(
              (lateSource) => lateSource?.destroy(),
              () => undefined
            )
            throw abortedPreviewError()
          }
          throw error
        } finally {
          controller.signal.removeEventListener('abort', onControllerAbort)
        }
        if (!source) {
          throw new OfControlError(
            410,
            'Build context upload has expired',
            'OF_BUILD_CONTEXT_EXPIRED'
          )
        }
        if (controller.signal.aborted) {
          source.destroy()
          throw abortedPreviewError()
        }
        try {
          return c.json({
            data: await detectUploadedAppBuild(source, { signal: controller.signal }),
          })
        } catch (error) {
          if (error instanceof ContainerUploadDetectionAbortedError) {
            throw abortedPreviewError()
          }
          if (controller.signal.aborted) throw abortedPreviewError()
          if (!(error instanceof ContainerUploadArchiveError)) throw error
          if (error.failure === 'too-large') {
            throw new OfControlError(413, error.message, 'OF_BUILD_CONTEXT_TOO_LARGE')
          }
          throw new OfControlError(400, error.message, 'OF_BUILD_CONTEXT_INVALID')
        }
      } finally {
        clearTimeout(timer)
        clientSignal.removeEventListener('abort', forwardClientAbort)
        lease.release()
      }
    }
  )
}
