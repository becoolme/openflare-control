import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  LOG_EXPORT_MAX_BATCH_BYTES,
  parseStoredLogExportDestination,
  type LogExportTransportConfig,
  type StoredLogExportDestination,
} from './config.js'
import {
  buildLogExportBatch,
  logExportBackoffMs,
  logExportObjectKey,
  logExportPositionsForDelivered,
  type LogExportBatch,
} from './batch.js'
import type { LogStore } from '../logstore/index.js'
import type { LogExportScanPosition } from '../logstore/types.js'
import { sendWebhook as defaultSendWebhook, webhookUrlSecrets } from '../notifications/webhook.js'
import { prefixedKey, putObject as defaultPutObject } from '../s3Client.js'
import type { SecretsCipher } from '../secretsCipher.js'
import { secretContexts } from '../secretContexts.js'
import { redactText } from '../redaction.js'

const DEFAULT_LEASE_MS = 120_000
const DEFAULT_CLAIM_LIMIT = 20
const ERROR_TEXT_CAP = 500

export interface LogExporterDeps {
  pool: Pool
  logstore: LogStore
  secrets: SecretsCipher
  transport?: LogExportTransportConfig
  now?: () => number
  instanceId?: string
  leaseMs?: number
  claimLimit?: number
}

interface ClaimedLogExport {
  export_id: string
  team_id: string
  worker_id: string | null
  enabled: boolean
  destination_kind: 'webhook' | 's3'
  destination_sealed: string
  batch_interval_ms: number | string
  batch_size: number | string
  start_ts_ms: number | string
  cursor: string | null
  cursor_ts_ms: number | string | null
  consecutive_failures: number | string
}

const millis = (value: unknown): number => Number(value)

/** Exact credential material a destination endpoint can reflect back through
 * an error message. Access keys are included as well as secret keys because
 * the pair is sensitive operational material even though the access key is
 * not by itself a signing secret. URL userinfo and common credential shapes
 * are masked by the shared redactor's pattern layer. */
function destinationErrorSecrets(destination: StoredLogExportDestination | null): string[] {
  if (!destination) return []
  if (destination.type === 'webhook') {
    return [...webhookUrlSecrets(destination.url), destination.secret]
  }
  return [destination.accessKeyId, destination.secretAccessKey]
}

function errorText(error: unknown, secrets: Iterable<string | null | undefined> = []): string {
  const text = error instanceof Error ? error.message : String(error)
  return (
    redactText(text, secrets).replaceAll(/\s+/g, ' ').trim().slice(0, ERROR_TEXT_CAP) ||
    'log export delivery failed'
  )
}

/** Claim due exports with a short database lease. `FOR UPDATE SKIP LOCKED`
 * keeps concurrent plane replicas from taking the same row; if the owner
 * crashes before finishing, the lease expiry makes the row claimable again. */
export async function claimDueLogExports(
  deps: Pick<LogExporterDeps, 'pool' | 'instanceId' | 'leaseMs' | 'claimLimit'>,
  limit = deps.claimLimit ?? DEFAULT_CLAIM_LIMIT
): Promise<ClaimedLogExport[]> {
  const owner = deps.instanceId ?? `plane-${process.pid}-${randomBytes(4).toString('hex')}`
  const result = await deps.pool.query(
    `with due as (
       select export_id
         from plane_log_exports
        where enabled
          and next_attempt_at <= now()
          and (lease_expires_at is null or lease_expires_at < now())
        order by next_attempt_at, export_id
        limit $1
        for update skip locked
     )
     update plane_log_exports e
        set lease_owner=$2,
            lease_expires_at=now() + (($3::double precision / 1000.0) * interval '1 second'),
            updated_at=now()
       from due
      where e.export_id=due.export_id
      returning e.*`,
    [limit, owner, deps.leaseMs ?? DEFAULT_LEASE_MS]
  )
  return result.rows as ClaimedLogExport[]
}

async function loadCursorPositions(
  client: PoolClient | Pool,
  exportId: string
): Promise<Record<string, LogExportScanPosition>> {
  const result = await client.query(
    'select day, order_id, generation from plane_log_export_cursors where export_id=$1',
    [exportId]
  )
  const positions: Record<string, LogExportScanPosition> = {}
  for (const row of result.rows as Array<{
    day: string
    order_id: number | string
    generation: string
  }>) {
    const orderId = Number(row.order_id)
    if (Number.isSafeInteger(orderId) && orderId >= 0 && row.generation) {
      positions[row.day] = { orderId, generation: row.generation }
    }
  }
  return positions
}

/** Persist the export-row state and watermark movement in one transaction.
 * The watermark rows are the acknowledgement boundary: they must never commit
 * when the destination outcome was uncertain, and they must commit together
 * with the lease release so a crash cannot leave a delivered-but-still-leased
 * row invisible until lease expiry. */
async function finishWithPositions(
  deps: LogExporterDeps,
  row: ClaimedLogExport,
  owner: string,
  updateSql: string,
  updateParams: unknown[],
  positions: Readonly<Record<string, LogExportScanPosition>>,
  retainedDays: readonly string[]
): Promise<void> {
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    const updated = await client.query(updateSql, updateParams)
    if (updated.rowCount === 1) {
      const entries = Object.entries(positions).filter(([, position]) =>
        Number.isSafeInteger(position.orderId)
      )
      if (entries.length) {
        await client.query(
          `insert into plane_log_export_cursors (export_id, day, order_id, generation, updated_at)
           select $1, u.day, u.order_id, u.generation, now()
             from unnest($2::text[], $3::bigint[], $4::text[]) as u(day, order_id, generation)
           on conflict (export_id, day)
           do update set order_id=excluded.order_id,
                         generation=excluded.generation,
                         updated_at=now()`,
          [
            row.export_id,
            entries.map(([day]) => day),
            entries.map(([, position]) => position.orderId),
            entries.map(([, position]) => position.generation),
          ]
        )
      }
      // Day-file retention is the export spool bound. Once the file is gone
      // its watermark has no meaning; pruning also keeps a keep-forever store
      // from accumulating one row per historical day after those files are
      // removed by byte-cap maintenance or worker/team deletion.
      await client.query(
        `delete from plane_log_export_cursors
          where export_id=$1 and not (day = any($2::text[]))`,
        [row.export_id, retainedDays]
      )
    }
    await client.query('commit')
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function finishIdle(
  deps: LogExporterDeps,
  row: ClaimedLogExport,
  owner: string,
  positions: Readonly<Record<string, LogExportScanPosition>>,
  retainedDays: readonly string[]
) {
  await finishWithPositions(
    deps,
    row,
    owner,
    `update plane_log_exports
        set lease_owner=null,
            lease_expires_at=null,
            next_attempt_at=now() + (($2::double precision / 1000.0) * interval '1 second'),
            updated_at=now()
      where export_id=$1 and lease_owner=$3`,
    [row.export_id, millis(row.batch_interval_ms), owner],
    positions,
    retainedDays
  )
}

async function finishSuccess(
  deps: LogExporterDeps,
  row: ClaimedLogExport,
  owner: string,
  batch: LogExportBatch,
  delayMs: number,
  positions: Readonly<Record<string, LogExportScanPosition>>,
  retainedDays: readonly string[]
) {
  const last = batch.records[batch.records.length - 1]!
  await finishWithPositions(
    deps,
    row,
    owner,
    `update plane_log_exports
        set lease_owner=null,
            lease_expires_at=null,
            cursor=$2,
            cursor_ts_ms=$3,
            next_attempt_at=now() + (($4::double precision / 1000.0) * interval '1 second'),
            consecutive_failures=0,
            last_error=null,
            last_success_at=now(),
            last_delivery_id=$5,
            last_batch_records=$6,
            last_batch_bytes=$7,
            updated_at=now()
      where export_id=$1 and lease_owner=$8`,
    [
      row.export_id,
      last.id,
      last.tsMs,
      delayMs,
      batch.deliveryId,
      batch.records.length,
      batch.bytes,
      owner,
    ],
    positions,
    retainedDays
  )
}

async function finishFailure(
  deps: LogExporterDeps,
  row: ClaimedLogExport,
  owner: string,
  failureText: string
) {
  const failures = millis(row.consecutive_failures) + 1
  const backoffMs = logExportBackoffMs(failures)
  await deps.pool.query(
    `update plane_log_exports
        set lease_owner=null,
            lease_expires_at=null,
            next_attempt_at=now() + (($2::double precision / 1000.0) * interval '1 second'),
            consecutive_failures=$3,
            last_error=$4,
            last_error_at=now(),
            updated_at=now()
      where export_id=$1 and lease_owner=$5`,
    [row.export_id, backoffMs, failures, failureText, owner]
  )
  return { failures, backoffMs }
}

async function deliverBatch(
  deps: LogExporterDeps,
  row: ClaimedLogExport,
  destination: StoredLogExportDestination,
  batch: LogExportBatch
): Promise<void> {
  if (destination.type === 'webhook') {
    const sender = deps.transport?.sendWebhook ?? defaultSendWebhook
    const result = await sender(
      {
        url: destination.url,
        secret: destination.secret,
        body: batch.payload,
        eventType: 'openflare.logs',
        deliveryId: batch.deliveryId,
        contentType: 'application/x-ndjson',
        maxRequestBytes: LOG_EXPORT_MAX_BATCH_BYTES,
        userAgent: 'openflare-log-export/1',
      },
      deps.transport?.network ?? {}
    )
    if (!result.ok) throw new Error(result.error ?? `webhook returned HTTP ${result.statusCode}`)
    return
  }

  const put = deps.transport?.putObject ?? defaultPutObject
  const first = batch.records[0]!
  const key = logExportObjectKey({
    teamId: row.team_id,
    workerId: row.worker_id,
    exportId: row.export_id,
    firstTsMs: first.tsMs,
    sha256: batch.sha256,
  })
  const destinationConfig = {
    endpoint: destination.endpoint,
    bucket: destination.bucket,
    accessKey: destination.accessKeyId,
    secretKey: destination.secretAccessKey,
    region: destination.region,
    prefix: destination.prefix ?? '',
  }
  await put(
    destinationConfig,
    prefixedKey(destinationConfig, key),
    batch.payload,
    'application/x-ndjson',
    deps.transport?.s3Transport
  )
}

/** Process one already-claimed export row. Every failure path finishes by
 * releasing the lease and recording bounded, credential-free error text; an
 * exception must never strand the row until process restart. */
export async function processClaimedLogExport(
  deps: LogExporterDeps,
  row: ClaimedLogExport,
  owner: string
): Promise<void> {
  let destination: StoredLogExportDestination | null = null
  try {
    destination = parseStoredLogExportDestination(
      deps.secrets.decrypt(
        row.destination_sealed,
        secretContexts.logExportDestination(row.export_id)
      )
    )
    const now = deps.now?.() ?? Date.now()
    if (millis(row.start_ts_ms) > now) {
      await finishIdle(deps, row, owner, {}, [])
      return
    }
    const positions = await loadCursorPositions(deps.pool, row.export_id)
    const scan = await deps.logstore.scanForExport({
      teamIds: [row.team_id],
      workerIds: row.worker_id ? [row.worker_id] : undefined,
      since: millis(row.start_ts_ms),
      until: now,
      // Match the default query API view: platform-internal polling rows are
      // not part of application log export in v1.
      includeInternal: false,
      limit: millis(row.batch_size),
      cursors: positions,
    })
    const batch = buildLogExportBatch(scan.logs, millis(row.batch_size), LOG_EXPORT_MAX_BATCH_BYTES)
    const safePositions = logExportPositionsForDelivered(scan.logs, scan.positions, batch.records)
    if (batch.records.length === 0) {
      await finishIdle(deps, row, owner, safePositions, scan.days)
      return
    }

    await deliverBatch(deps, row, destination, batch)
    const caughtUp = !scan.hasMore && !batch.truncatedByBytes
    const delayMs = caughtUp ? millis(row.batch_interval_ms) : 0
    await finishSuccess(deps, row, owner, batch, delayMs, safePositions, scan.days)
  } catch (error) {
    const failureText = errorText(error, destinationErrorSecrets(destination))
    try {
      const failure = await finishFailure(deps, row, owner, failureText)
      console.warn(
        `[openflare-plane] log export ${row.export_id} failed ` +
          `(${failure.failures} consecutive, retry in ${failure.backoffMs}ms): ${failureText}`
      )
    } catch (finishError) {
      // Losing the state update is operational too: the lease will recover the
      // row, but the plane log must make the failure visible rather than silent.
      console.error(
        `[openflare-plane] log export ${row.export_id} state update failed:`,
        finishError
      )
    }
  }
}

export async function runLogExportSweep(deps: LogExporterDeps): Promise<{ claimed: number }> {
  const owner = deps.instanceId ?? `plane-${process.pid}-${randomBytes(4).toString('hex')}`
  const claimedRows = await claimDueLogExports({ ...deps, instanceId: owner })
  // Destinations are independent; bounded parallelism keeps one slow endpoint
  // from serially delaying unrelated teams while the claim limit caps load.
  await Promise.all(claimedRows.map((row) => processClaimedLogExport(deps, row, owner)))
  return { claimed: claimedRows.length }
}
