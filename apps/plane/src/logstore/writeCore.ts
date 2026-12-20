import type { DatabaseSync } from 'node:sqlite'
import { applyClientIpMode, applyClientIpModeToMeta } from './clientIp.ts'
import { INTERNAL_LOG_KIND, isInternalPollRecord } from './internal.ts'
import type { ClientIpMode, LogWriteRecord, WrittenLogRecord } from './types.js'

const DAY_MS = 24 * 60 * 60 * 1000
// Same future allowance as the push parser, so a direct writeBatch caller
// cannot name day files far in the future either.
const MAX_FUTURE_SKEW_MS = DAY_MS
/**
 * Most distinct UTC day files one write batch may open. A normal cell flush
 * covers the current day (plus its neighbours around midnight); a batch
 * naming more days than this keeps only the newest days and drops the rest,
 * so one request cannot force the creation of hundreds of day databases.
 */
export const MAX_LOG_DAYS_PER_BATCH = 8
/**
 * Most day databases one connection cache holds open at once. The least-recently-used handle is
 * closed (its file stays on disk and reopens on next use) when a new day
 * would exceed the cap, so the open-handle count is bounded no matter how
 * many distinct days are touched over time.
 */
export const MAX_OPEN_LOG_DB_HANDLES = 16

export function dayForTs(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10)
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value ? value.slice(0, max) : null
const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
const integer = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : null

export function metaColumns(meta: Record<string, unknown> | null, clientIpMode: ClientIpMode) {
  const geo =
    meta?.geo && typeof meta.geo === 'object' && !Array.isArray(meta.geo)
      ? (meta.geo as Record<string, unknown>)
      : null
  return {
    trigger: text(meta?.trigger, 32),
    method: text(meta?.method, 16),
    url: text(meta?.url, 2048),
    cpuMs: finite(meta?.cpuMs),
    wallMs: finite(meta?.wallMs),
    scriptVersion: text(meta?.scriptVersion, 128),
    clientIp: applyClientIpMode(text(meta?.clientIp, 128), clientIpMode),
    country: text(geo?.country, 32),
    asn: integer(geo?.asn),
  }
}

export interface LogBatchWritePolicy {
  nowMs: number
  clientIpMode?: ClientIpMode
  retentionDays?: number
}

export interface LogBatchConnections {
  open(day: string): DatabaseSync
}

/**
 * Transactional write half of the log store, shared by the in-process inline
 * path used by focused unit tests and by the writer worker used for ingest.
 * It is deliberately synchronous: callers choose which thread runs it.
 */
export function writeBatchToConnections(
  connections: LogBatchConnections,
  cellId: string,
  bootId: string,
  records: readonly LogWriteRecord[],
  policy: LogBatchWritePolicy
): WrittenLogRecord[] {
  if (!records.length) return []
  const written: WrittenLogRecord[] = []
  // Defense in depth behind the push parser's retention check: never open
  // a day file that maintenance would delete as expired (or one far in
  // the future). Dropped records are simply absent from the result, which
  // the ingest route reports as `dropped`; failing the whole batch would
  // make a cell retry a poison batch forever.
  const nowMs = policy.nowMs
  const retentionDays = policy.retentionDays ?? 7
  const earliestMs =
    retentionDays > 0 ? Math.floor((nowMs - retentionDays * DAY_MS) / DAY_MS) * DAY_MS : null
  const latestMs = nowMs + MAX_FUTURE_SKEW_MS
  const byDay = new Map<string, LogWriteRecord[]>()
  const clientIpMode = policy.clientIpMode ?? 'full'
  for (const record of records) {
    if (
      !Number.isSafeInteger(record.tsMs) ||
      record.tsMs <= 0 ||
      record.tsMs > latestMs ||
      (earliestMs !== null && record.tsMs < earliestMs)
    )
      continue
    const day = dayForTs(record.tsMs)
    const list = byDay.get(day) ?? []
    list.push(record)
    byDay.set(day, list)
  }
  if (byDay.size > MAX_LOG_DAYS_PER_BATCH) {
    // Keep the newest days; day strings sort chronologically.
    const keep = new Set([...byDay.keys()].sort().slice(-MAX_LOG_DAYS_PER_BATCH))
    for (const day of [...byDay.keys()]) if (!keep.has(day)) byDay.delete(day)
  }
  for (const [day, rows] of byDay) {
    const db = connections.open(day)
    const insert = db.prepare(
      `insert into logs
         (cell_id, worker_id, team_id, boot_id, seq, ts_ms, level, kind, message, outcome,
          status, code, truncated, invocation_id, "trigger", method, url, cpu_ms, wall_ms,
          script_version, client_ip, country, asn, meta, fields)
       values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       on conflict (cell_id, worker_id, boot_id, seq) do nothing returning id`
    )
    const insertExportOrder = db.prepare('insert into log_export_order (log_id) values (?)')
    const markExportOrder = db.prepare('update logs set export_order_id=? where id=?')
    db.exec('begin immediate')
    try {
      for (const record of rows) {
        // The same address reaches disk through the meta JSON and its
        // allowlisted headers, so the privacy mode has to run on that
        // object as well as on the dedicated column.
        const meta = applyClientIpModeToMeta(record.meta, clientIpMode)
        const columns = metaColumns(meta, clientIpMode)
        // Relabel internal runtime polls here as well as in the push
        // parser, so direct writeBatch callers store (and the live
        // tail publishes) the distinct internal kind too.
        const kind = isInternalPollRecord({
          kind: record.kind,
          message: record.message,
          url: columns.url,
          meta,
        })
          ? INTERNAL_LOG_KIND
          : record.kind
        const inserted = insert.get(
          cellId,
          record.workerId,
          record.teamId,
          bootId || record.bootId,
          record.seq,
          record.tsMs,
          record.level,
          kind,
          record.message,
          record.outcome,
          record.status,
          record.code,
          record.truncated ? 1 : 0,
          record.invocationId,
          columns.trigger,
          columns.method,
          columns.url,
          columns.cpuMs,
          columns.wallMs,
          columns.scriptVersion,
          columns.clientIp,
          columns.country,
          columns.asn,
          meta ? JSON.stringify(meta) : null,
          record.fields ? JSON.stringify(record.fields) : null
        ) as { id: number } | undefined
        if (!inserted) continue
        const order = insertExportOrder.run(inserted.id)
        markExportOrder.run(Number(order.lastInsertRowid), inserted.id)
        written.push({
          ...record,
          kind,
          // The live tail publishes this object, so it must carry the same
          // scrubbed meta that went to disk.
          meta,
          id: `${day}:${inserted.id}`,
          rowId: inserted.id,
          day,
          cellId,
          ...columns,
        })
      }
      db.exec('commit')
    } catch (error) {
      db.exec('rollback')
      throw error
    }
  }
  return written
}
