import { Hono, type Context } from 'hono'
import { randomUUID } from 'node:crypto'
import { withAdvisoryLocks } from '../admin/context.js'
import {
  DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES,
  browserRunArtifactRef,
} from '../browserRunArtifacts.js'
import { browserRunPayloadForCell } from '../browserRunPayload.js'
import { readJson } from '../requestJson.js'
import { DEFAULT_D1_TRANSFER_MAX_BYTES, d1TransferExportRef } from '../d1TransferArtifacts.js'
import { VOLUME_BACKUP_OP_KIND } from '../volumeBackups.js'
import { VOLUME_RESTORE_OP_KIND, markVolumeRestoreOpsDelivered } from '../volumeRestores.js'
import {
  CONTAINER_EXEC_OP_KIND,
  expireContainerExecs,
  parseContainerExecDoneResult,
} from '../containerExec.js'
import {
  applyVolumeBackupAck,
  auditVolumeBackupDone,
  finishFailedVolumeBackup,
  verifyVolumeBackupDone,
  volumeBackupDoneRef,
} from '../cellVolumeBackups.js'
import {
  applyVolumeRestoreAck,
  verifyVolumeRestoreDone,
  volumeRestoreDoneRef,
} from '../cellVolumeRestores.js'

import type { AppDeps } from '../routes.js'

type ErrorResponder = (c: Context, error: unknown) => Response
type CellAuthenticator = (c: Context, deps: AppDeps) => Promise<string>

/**
 * A Vectorize purge ack that reports leftover keys is retried, but not
 * forever: a cell bug or a permission problem that makes every ack return
 * `complete:false` used to re-insert an immediately deliverable op on every
 * poll, so the op table grew without bound and the index could never be
 * deleted. Each retry carries its attempt count, waits an exponential delay,
 * and the chain stops after this many attempts, leaving the index in place
 * for an operator to retry.
 */
export const MAX_VECTORIZE_PURGE_ATTEMPTS = 6
const VECTORIZE_PURGE_BASE_DELAY_MS = 60_000
const VECTORIZE_PURGE_MAX_DELAY_MS = 30 * 60_000
const VECTORIZE_PURGE_OP_TTL_MS = 60 * 60_000

/**
 * Next retry for an incomplete vectorize purge, or null when the attempt cap
 * is reached. The delay doubles per attempt (1, 2, 4, 8, 16, then 30 minutes
 * at the cap); `expiresAt` stays an hour past delivery so the retry is not
 * born expired.
 */
export function nextVectorizePurgeOp(
  payload: Record<string, unknown>,
  nowMs: number
): { payload: Record<string, unknown>; notBefore: Date; expiresAt: Date } | null {
  const raw = Number(payload.purgeAttempt ?? 0)
  const attempt = Number.isSafeInteger(raw) && raw >= 0 ? raw : 0
  if (attempt >= MAX_VECTORIZE_PURGE_ATTEMPTS) return null
  const delayMs = Math.min(
    VECTORIZE_PURGE_BASE_DELAY_MS * 2 ** attempt,
    VECTORIZE_PURGE_MAX_DELAY_MS
  )
  return {
    payload: { ...payload, purgeAttempt: attempt + 1 },
    notBefore: new Date(nowMs + delayMs),
    expiresAt: new Date(nowMs + delayMs + VECTORIZE_PURGE_OP_TTL_MS),
  }
}

/** A FAILED volume backup ack carries `error: "<CODE>: <message>"` and
 * `result: {code, message}`; keep whichever is present, code first. */
function volumeAckError(error: unknown, result: unknown): string | null {
  if (typeof error === 'string' && error.trim()) return error.slice(0, 2048)
  const r = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
  const code = typeof r.code === 'string' ? r.code.slice(0, 64) : ''
  const message = typeof r.message === 'string' ? r.message.slice(0, 1900) : ''
  return code || message ? `${code}${code && message ? ': ' : ''}${message}` : null
}

export function registerCellOpsReadRoutes(
  app: Hono,
  deps: AppDeps,
  auth: CellAuthenticator,
  respondError: ErrorResponder
): void {
  app.get('/api/internal/clusters/:clusterId/of/cell-ops', async (c) => {
    try {
      const cellId = await auth(c, deps)
      await expireContainerExecs(deps.pool)
      const { rows } = await deps.pool.query(
        `select id, seq, worker_id, resource_key, kind, payload, expires_at
           from plane_cell_ops
          where cell_id=$1 and status='PENDING'
            and (expires_at is null or expires_at > now())
            and (not_before is null or not_before <= now())
            and (kind<>'R2_PROXY_DETACH' or created_at<now()-interval '35 seconds')
          order by seq limit 100`,
        [cellId]
      )
      const volumeOps = rows.filter((r) => r.kind === VOLUME_BACKUP_OP_KIND).map((r) => r.id)
      if (volumeOps.length) {
        // Delivered to the cell: the backup is now in its hands.
        await deps.pool.query(
          `update plane_volume_backups set status='RUNNING', started_at=coalesce(started_at, now())
            where op_id = any($1::text[]) and status='PENDING'`,
          [volumeOps]
        )
      }
      const restoreOps = rows.filter((r) => r.kind === VOLUME_RESTORE_OP_KIND).map((r) => r.id)
      if (restoreOps.length) await markVolumeRestoreOpsDelivered(deps.pool, restoreOps)
      const execOps = rows.filter((r) => r.kind === CONTAINER_EXEC_OP_KIND).map((r) => r.id)
      if (execOps.length) {
        await deps.pool.query(
          `update plane_container_execs set status='RUNNING', started_at=coalesce(started_at, now())
            where op_id = any($1::text[]) and status='PENDING'`,
          [execOps]
        )
      }
      return c.json({
        data: {
          ops: rows.map((r) => ({
            id: r.id,
            seq: Number(r.seq),
            kind: r.kind,
            workerId: r.worker_id ?? '',
            resourceKey: r.resource_key ?? '',
            payload: browserRunPayloadForCell(deps.secrets, r.kind, r.payload),
            expiresAt: r.expires_at ? Math.floor(new Date(r.expires_at).getTime() / 1000) : null,
          })),
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })
}

export function registerCellOpsAckRoutes(
  app: Hono,
  deps: AppDeps,
  auth: CellAuthenticator,
  respondError: ErrorResponder
): void {
  app.post('/api/internal/clusters/:clusterId/of/cell-ops/ack', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 16 * 1024 * 1024)) as { acks?: unknown }
      const acks = Array.isArray(body.acks) ? body.acks : []
      let acked = 0
      let malformed = 0
      const statuses = new Set(['DONE', 'FAILED', 'EXPIRED'])
      for (const raw of acks.slice(0, 500)) {
        const ack = raw as { seq?: unknown; status?: unknown; result?: unknown; error?: unknown }
        const seq = Number(ack.seq)
        const status = ack.status
        if (
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          typeof status !== 'string' ||
          !statuses.has(status)
        ) {
          malformed++
          continue
        }
        const [pendingLifecycle] = (
          await deps.pool.query(
            `select id, kind, payload, resource_key from plane_cell_ops
              where cell_id=$1 and seq=$2 and status='PENDING'`,
            [cellId, seq]
          )
        ).rows as { id: string; kind: string; payload: unknown; resource_key: string }[]
        const lifecyclePayload = (pendingLifecycle?.payload ?? null) as Record<
          string,
          unknown
        > | null
        const lifecycleKeys: string[] = []
        if (pendingLifecycle?.kind === 'DROP' && lifecyclePayload) {
          if (lifecyclePayload.kind === 'k2')
            lifecycleKeys.push(`k2-stream:${pendingLifecycle.resource_key}`)
          if (lifecyclePayload.kind === 'd1')
            lifecycleKeys.push(`d1:${pendingLifecycle.resource_key}`)
          if (lifecyclePayload.kind === 'queue')
            lifecycleKeys.push(`queue:${pendingLifecycle.resource_key}`)
        }
        if (
          pendingLifecycle?.kind === 'STORAGE_PURGE' &&
          lifecyclePayload?.storage === 'vectorize'
        ) {
          lifecycleKeys.push(`vectorize:${pendingLifecycle.resource_key}`)
        }
        const artifactMaxBytes =
          deps.browserRunArtifactMaxBytes ?? DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES
        const artifactRef =
          pendingLifecycle?.kind === 'BROWSER_RUN' && status === 'DONE'
            ? browserRunArtifactRef(
                ack.result,
                pendingLifecycle.id,
                (pendingLifecycle.payload as { action?: unknown })?.action,
                artifactMaxBytes
              )
            : 'none'
        if (artifactRef === 'invalid') {
          malformed++
          continue
        }
        // D1 EXPORT: the DONE result is only trustworthy when its compact
        // reference exactly matches the stored artifact metadata — same
        // honest-verification rule as the browser-run channel.
        const transferMaxBytes = deps.d1TransferArtifactMaxBytes ?? DEFAULT_D1_TRANSFER_MAX_BYTES
        const transferRef =
          pendingLifecycle?.kind === 'EXPORT' && status === 'DONE'
            ? d1TransferExportRef(ack.result, pendingLifecycle.id, transferMaxBytes)
            : 'none'
        if (transferRef === 'invalid') {
          malformed++
          continue
        }
        // Container volume backup: DONE must carry the archive digest the
        // plane recorded when it completed the multipart upload.
        const isVolumeBackup = pendingLifecycle?.kind === VOLUME_BACKUP_OP_KIND
        const volumeRef =
          isVolumeBackup && status === 'DONE' ? volumeBackupDoneRef(ack.result) : null
        if (isVolumeBackup && status === 'DONE' && !volumeRef) {
          malformed++
          continue
        }
        // Staged volume restore: DONE must name the exact restore, phase,
        // validation and staging identity. It is never enough for the cell
        // merely to report success.
        const isVolumeRestore = pendingLifecycle?.kind === VOLUME_RESTORE_OP_KIND
        const restoreRef =
          isVolumeRestore && status === 'DONE' ? volumeRestoreDoneRef(ack.result) : null
        if (isVolumeRestore && status === 'DONE' && !restoreRef) {
          malformed++
          continue
        }
        // Mediated exec output is inline, so DONE is accepted only with the
        // strict bounded result shape. A malformed result must never reach
        // the team-facing operation row.
        const isContainerExec = pendingLifecycle?.kind === CONTAINER_EXEC_OP_KIND
        const execDone =
          isContainerExec && status === 'DONE' ? parseContainerExecDoneResult(ack.result) : null
        if (isContainerExec && status === 'DONE' && !execDone) {
          malformed++
          continue
        }
        let volumeFailure: Record<string, unknown> | null = null
        // Transfer artifacts retired by a successful D1 DROP in this ack's
        // transaction; their bytes are deleted after commit below.
        const droppedD1Artifacts: { cellId: string; artifactId: string }[] = []
        const written = await withAdvisoryLocks(deps, lifecycleKeys, async (lockClient) => {
          const tx = lockClient
          try {
            await tx.query('begin')
            if (artifactRef !== 'none') {
              const [artifact] = (
                await tx.query(
                  `select sha256, bytes, content_type from plane_browser_run_artifacts
                     where cell_id=$1 and op_id=$2`,
                  [cellId, artifactRef.opId]
                )
              ).rows as { sha256: string; bytes: number | string; content_type: string }[]
              if (
                !artifact ||
                artifact.sha256 !== artifactRef.sha256 ||
                Number(artifact.bytes) !== artifactRef.bytes ||
                artifact.content_type !== artifactRef.contentType
              ) {
                await tx.query('rollback')
                return -1
              }
            }
            if (transferRef !== 'none') {
              const [artifact] = (
                await tx.query(
                  `select sha256, bytes from plane_d1_transfer_artifacts
                     where cell_id=$1 and op_id=$2`,
                  [cellId, pendingLifecycle!.id]
                )
              ).rows as { sha256: string; bytes: number | string }[]
              if (
                !artifact ||
                artifact.sha256 !== transferRef.sha256 ||
                Number(artifact.bytes) !== transferRef.bytes
              ) {
                await tx.query('rollback')
                return -1
              }
            }
            if (volumeRef && !(await verifyVolumeBackupDone(tx, pendingLifecycle!.id, volumeRef))) {
              await tx.query('rollback')
              return -1
            }
            if (
              restoreRef &&
              !(await verifyVolumeRestoreDone(tx, pendingLifecycle!.id, restoreRef))
            ) {
              await tx.query('rollback')
              return -1
            }
            const r = await tx.query(
              `update plane_cell_ops
                 set status=$1, result=$2, error=$3, finished_at=clock_timestamp(),
                   payload=case when kind='BROWSER_RUN' then payload-'token' else payload end
              where cell_id=$4 and seq=$5 and status='PENDING'
              returning id, kind, payload, resource_key`,
              [
                status,
                ack.result ?? null,
                typeof ack.error === 'string' ? ack.error.slice(0, 2048) : null,
                cellId,
                seq,
              ]
            )
            const done = r.rows[0] as
              { id: string; kind: string; payload: unknown; resource_key: string } | undefined
            if (done?.kind === VOLUME_BACKUP_OP_KIND) {
              volumeFailure = await applyVolumeBackupAck(
                tx,
                done.id,
                status,
                volumeRef,
                volumeAckError(ack.error, ack.result)
              )
            }
            if (done?.kind === VOLUME_RESTORE_OP_KIND) {
              await applyVolumeRestoreAck(
                tx,
                cellId,
                done.id,
                status,
                restoreRef,
                volumeAckError(ack.error, ack.result)
              )
            }
            if (done?.kind === CONTAINER_EXEC_OP_KIND) {
              const updated = await tx.query(
                `update plane_container_execs
                    set status=$2,
                        result=case when $2='DONE' then $3::jsonb else null end,
                        error=$4,
                        started_at=coalesce(started_at, now()),
                        finished_at=now()
                  where op_id=$1 and status in ('PENDING','RUNNING')`,
                [
                  done.id,
                  status,
                  status === 'DONE' ? JSON.stringify(execDone) : null,
                  typeof ack.error === 'string' ? ack.error.slice(0, 2048) : null,
                ]
              )
              if (updated.rowCount !== 1) {
                await tx.query('rollback')
                return -1
              }
            }
            if (done?.kind === 'R2_PROXY_DETACH') {
              const {
                rows: [m],
              } = await tx.query(
                'select * from plane_r2_mounts where detach_op=$1 and cell_id=$2 for update',
                [done.id, cellId]
              )
              if (
                m &&
                status === 'DONE' &&
                (ack.result as { emptyUploads?: boolean })?.emptyUploads === true
              ) {
                await tx.query(
                  `insert into plane_retired_r2_buckets(bucket_id,bucket_name,cluster_id,team_id)
                  select bucket_id,bucket_name,cluster_id,team_id from plane_r2_buckets where bucket_id=$1`,
                  [m.bucket_id]
                )
                await tx.query('delete from plane_r2_buckets where bucket_id=$1', [m.bucket_id])
                await tx.query(
                  "update plane_r2_mounts set state='detached',detach_op=null,credentials=null,next_credentials=null,probe_key=null,probe_id=null where bucket_id=$1",
                  [m.bucket_id]
                )
              } else if (m) {
                await tx.query(
                  'update plane_r2_mounts set detach_op=null,probe_key=null,last_probe=$2,checked_at=now() where bucket_id=$1',
                  [m.bucket_id, status === 'DONE' ? 'unfinished-uploads' : 'detach-check-failed']
                )
              }
            }
            if (done?.kind === 'R2_PROXY_PROBE') {
              const result = ack.result as
                { reachable?: boolean; empty?: boolean; readWrite?: boolean } | undefined
              const requiresWrite = (done.payload as { writeTest?: boolean })?.writeTest === true
              const ok =
                status === 'DONE' &&
                result?.reachable === true &&
                (!requiresWrite || result.readWrite === true)
              await tx.query(
                `update plane_r2_mounts set
                last_probe=case when $2 and (initialized or $3) then 'connected' when $2 then 'prefix-in-use' else 'failed' end,
                state=case when initialized or ($2 and $3) then 'ready' else 'failed' end,
                credentials=case when $2 and (initialized or $3) then coalesce(next_credentials,credentials) else credentials end,
                version=case when $2 and (initialized or $3) and next_credentials is not null then probe_id else version end,
                initialized=initialized or ($2 and $3),probe_key=null,next_credentials=null,checked_at=now()
                where probe_id=$1 and state<>'detached'`,
                [done.id, ok, result?.empty === true]
              )
            }
            if (done?.kind === 'R2_PROXY_PROBE')
              await tx.query(
                'delete from plane_r2_mounts where probe_id=$1 and temporary_until is not null',
                [done.id]
              )
            if (done && status === 'DONE' && done.kind === 'DROP') {
              const p = done.payload as Record<string, unknown> | null
              const result = (ack.result ?? {}) as Record<string, unknown>
              // DONE is a cell claim, not proof of storage deletion. Only a
              // successful of-sql drop result may retire the catalog row; a
              // contradictory DONE+failure ack leaves the row in place so a
              // later DELETE can submit a fresh purge op.
              if (
                p &&
                (p.kind === 'k2' || p.kind === 'd1' || p.kind === 'queue') &&
                typeof p.tenantId === 'string'
              ) {
                if (result.success === true) {
                  if (p.kind === 'k2') {
                    await tx.query(
                      `delete from plane_k2_streams
                      where stream_id=$1 and team_id=$2 and cluster_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                  } else if (p.kind === 'd1') {
                    // Retire the database's transfer artifacts with the
                    // catalog row: export bytes behind a signed URL and
                    // import assets must not outlive the dropped database
                    // until ops retention happens to cascade them. The
                    // EXPORT op rows stay as history; the signed-download
                    // verify also re-joins the live catalog row, so a
                    // surviving row alone can never serve bytes again.
                    const { rows: doomedArtifacts } = await tx.query(
                      `select cell_id, artifact_id from plane_d1_transfer_artifacts
                        where database_id=$1 and team_id=$2 and cell_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                    for (const row of doomedArtifacts as {
                      cell_id: string
                      artifact_id: string
                    }[]) {
                      droppedD1Artifacts.push({
                        cellId: String(row.cell_id),
                        artifactId: String(row.artifact_id),
                      })
                    }
                    await tx.query(
                      `delete from plane_d1_transfer_artifacts
                        where database_id=$1 and team_id=$2 and cell_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                    await tx.query(
                      `delete from plane_d1_databases
                      where database_id=$1 and team_id=$2 and cluster_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                  } else {
                    await tx.query(
                      `delete from plane_queues
                      where queue_id=$1 and team_id=$2 and cluster_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                  }
                } else {
                  console.warn(
                    `[openflare-plane] ${String(p.kind).toUpperCase()} DROP acked DONE without a successful result`
                  )
                }
              }
            }
            if (done && status === 'DONE' && done.kind === 'STORAGE_PURGE') {
              const p = done.payload as Record<string, unknown> | null
              if (
                p &&
                p.storage === 'vectorize' &&
                typeof p.storageId === 'string' &&
                typeof p.tenantId === 'string'
              ) {
                const result = (ack.result ?? {}) as Record<string, unknown>
                if (result.complete === true) {
                  await tx.query(
                    `delete from plane_vectorize_indexes
                    where index_id=$1 and team_id=$2 and cluster_id=$3`,
                    [p.storageId, p.tenantId, cellId]
                  )
                } else if (result.complete === false) {
                  const retry = nextVectorizePurgeOp(p, Date.now())
                  if (!retry) {
                    console.warn(
                      `[openflare-plane] vectorize purge for ${p.storageId} still incomplete after ${MAX_VECTORIZE_PURGE_ATTEMPTS} attempts; leaving the index in place`
                    )
                  } else {
                    await tx.query(
                      `insert into plane_cell_ops
                       (id, cell_id, worker_id, resource_key, kind, payload, expires_at, not_before)
                     values ($1,$2,'',$3,'STORAGE_PURGE',$4,$5,$6)`,
                      [
                        randomUUID(),
                        cellId,
                        done.resource_key,
                        retry.payload,
                        retry.expiresAt,
                        retry.notBefore,
                      ]
                    )
                  }
                }
              }
            }
            await tx.query('commit')
            return r.rowCount ?? 0
          } catch (error) {
            await tx.query('rollback').catch(() => undefined)
            throw error
          }
        })
        if (written < 0) malformed++
        else acked += written
        if (written > 0 && isVolumeBackup) {
          if (volumeFailure) await finishFailedVolumeBackup(deps, cellId, volumeFailure)
          else if (volumeRef)
            await auditVolumeBackupDone(deps, cellId, pendingLifecycle!.id, volumeRef)
        }
        if (written > 0 && droppedD1Artifacts.length > 0 && deps.d1TransferArtifactStore) {
          for (const artifact of droppedD1Artifacts) {
            try {
              await deps.d1TransferArtifactStore.delete(artifact.cellId, artifact.artifactId)
            } catch {
              // ignore: best-effort byte cleanup after the metadata row is
              // gone; the prune scan collects orphaned bytes, so a failed
              // delete only leaves them unreachable on disk until then.
            }
          }
        }
      }
      return c.json({ data: { acked, malformed } })
    } catch (error) {
      return respondError(c, error)
    }
  })
}
