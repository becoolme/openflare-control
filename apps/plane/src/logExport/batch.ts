import { createHash } from 'node:crypto'
import { logRecordLine } from '../logstore/exportRecord.js'
import type { LogExportScanPosition, WrittenLogRecord } from '../logstore/types.js'

export interface LogExportBatch {
  records: WrittenLogRecord[]
  payload: string
  bytes: number
  sha256: string
  deliveryId: string
  /** True when the byte cap stopped the batch before the record-count page
   * ended. The unwritten rows are not lost: the cursor is only advanced to
   * the last row actually included. */
  truncatedByBytes: boolean
}

export class OversizedLogExportRecordError extends Error {
  constructor(bytes: number, maxBytes: number) {
    super(`one log record serializes to ${bytes} bytes, above the ${maxBytes}-byte batch cap`)
    this.name = 'OversizedLogExportRecordError'
  }
}

const byteLength = (value: string): number => Buffer.byteLength(value, 'utf8')

/** Serialize oldest-first rows as newline-delimited JSON. A row is included
 * only whole; the caller persists the cursor of the last included row after
 * the destination acknowledges the batch, which gives at-least-once delivery
 * without a per-row spool copy. */
export function buildLogExportBatch(
  rows: readonly WrittenLogRecord[],
  maxRecords: number,
  maxBytes: number
): LogExportBatch {
  const lines: string[] = []
  const records: WrittenLogRecord[] = []
  let bytes = 0
  let truncatedByBytes = false
  for (const row of rows.slice(0, maxRecords)) {
    const line = logRecordLine(row)
    const lineBytes = byteLength(line) + 1
    if (lineBytes > maxBytes) throw new OversizedLogExportRecordError(lineBytes, maxBytes)
    if (bytes + lineBytes > maxBytes) {
      truncatedByBytes = true
      break
    }
    lines.push(line)
    records.push(row)
    bytes += lineBytes
  }
  const payload = lines.length ? `${lines.join('\n')}\n` : ''
  const sha256 = createHash('sha256').update(payload, 'utf8').digest('hex')
  return {
    records,
    payload,
    bytes,
    sha256,
    deliveryId: `logexp_${sha256.slice(0, 40)}`,
    truncatedByBytes,
  }
}

/** Reduce scan watermarks to the prefix actually included in a byte-capped
 * batch. Scan positions can include rows past the byte cutoff (and end-of-day
 * positions in later day files), but those rows were not delivered. Days are
 * ISO UTC dates, so lexicographic comparison is scan order. */
export function logExportPositionsForDelivered(
  scannedRows: readonly WrittenLogRecord[],
  scanPositions: Readonly<Record<string, LogExportScanPosition>>,
  deliveredRows: readonly WrittenLogRecord[]
): Record<string, LogExportScanPosition> {
  if (deliveredRows.length >= scannedRows.length) return { ...scanPositions }
  if (deliveredRows.length === 0) return {}
  const firstUndelivered = scannedRows[deliveredRows.length]
  if (!firstUndelivered) return { ...scanPositions }
  const cutoffDay = firstUndelivered.day
  const cutoffScanPosition = scanPositions[cutoffDay]
  if (!cutoffScanPosition) return {}
  const positions: Record<string, LogExportScanPosition> = {}
  for (const [day, position] of Object.entries(scanPositions)) {
    if (day < cutoffDay) positions[day] = position
  }
  let cutoffOrderId = 0
  for (const row of deliveredRows) {
    if (row.day !== cutoffDay) continue
    cutoffOrderId = Math.max(cutoffOrderId, row.exportOrderId ?? row.rowId)
  }
  if (cutoffOrderId > 0) {
    positions[cutoffDay] = { orderId: cutoffOrderId, generation: cutoffScanPosition.generation }
  }
  return positions
}

/** Exponential failure backoff, capped so a recovered destination resumes in
 * minutes rather than hours. `failures` is the consecutive-failure count
 * after the current failure (1 for the first). */
export function logExportBackoffMs(failures: number): number {
  const exponent = Math.min(Math.max(failures - 1, 0), 7)
  return Math.min(5 * 60_000, 5_000 * 2 ** exponent)
}

const keySegment = (value: string): string => value.replaceAll(/[^A-Za-z0-9._~-]/g, '-')

/** Deterministic object key for one batch. Retry after an uncertain write
 * overwrites the same object instead of multiplying duplicates; the payload
 * digest both partitions retries and lets the receiver verify identity. */
export function logExportObjectKey(input: {
  teamId: string
  workerId: string | null
  exportId: string
  firstTsMs: number
  sha256: string
}): string {
  const date = new Date(input.firstTsMs)
  const pad = (value: number) => String(value).padStart(2, '0')
  const day = `${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}`
  const scope = input.workerId ?? 'team'
  return (
    `${keySegment(input.teamId)}/${keySegment(scope)}/${day}/` +
    `${keySegment(input.exportId)}-${input.sha256}.ndjson`
  )
}
