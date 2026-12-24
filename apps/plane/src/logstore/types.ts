/** Plane-local observability log store types. */

export type ClientIpMode = 'full' | 'truncate' | 'off'

/** Instance-wide request body capture kill switch
 * (`PLANE_LOGS_REQUEST_BODY`): `allow` honours the per-worker setting,
 * `off` strips every captured body at ingest. */
export type RequestBodyMode = 'allow' | 'off'

export interface LogWriteRecord {
  workerId: string
  teamId: string
  bootId: string
  seq: number
  tsMs: number
  level: string
  kind: string
  message: string
  outcome: string | null
  status: number | null
  code: string | null
  truncated: boolean
  invocationId: string | null
  meta: Record<string, unknown> | null
  fields: Record<string, unknown> | null
}

export interface WrittenLogRecord extends LogWriteRecord {
  id: string
  cellId: string
  day: string
  rowId: number
  /** Monotonic ingestion-order id within the day file. Present only on rows
   * produced by the exporter scan; it is store-internal and never serialized
   * by the query or export wire projection. */
  exportOrderId?: number
  trigger: string | null
  method: string | null
  url: string | null
  cpuMs: number | null
  wallMs: number | null
  scriptVersion: string | null
  clientIp: string | null
  country: string | null
  asn: number | null
}

export type WhereOp = '=' | '!=' | '>' | '<' | 'contains' | 'exists'

export interface LogWhereClause {
  key: string
  op: WhereOp
  value: string
}

export interface LogQueryInput {
  teamIds?: readonly string[]
  workerIds?: readonly string[]
  /** Return no rows after normal input validation; used when an upstream
   * selector (such as an app filter) resolved to no matching workers. */
  matchNone?: boolean
  cellId?: string
  invocationId?: string
  level?: string
  kind?: string
  /**
   * Include internal runtime poll rows (`kind: 'internal'`) in the
   * result. They are excluded by default; asking for `kind: 'internal'`
   * returns only those rows instead.
   */
  includeInternal?: boolean
  outcome?: string
  q?: string
  status?: string
  trigger?: string
  version?: string
  country?: string
  clientIp?: string
  /** Case-insensitive substring matched against the request URL. */
  path?: string
  since?: number
  until?: number
  before?: string
  after?: string
  limit: number
  where?: readonly LogWhereClause[]
}

export interface LogPage {
  logs: WrittenLogRecord[]
  hasMore: boolean
  nextCursor: string | null
}

/** Durable export progress inside one UTC day file. `orderId` is the high
 * ingestion-order sidecar id already covered. The random file generation is
 * part of the position because deleting and recreating a day file resets that
 * sequence; a watermark from the previous file generation must never hide
 * rows in the replacement file. */
export interface LogExportScanPosition {
  orderId: number
  generation: string
}

/** Input for the exporter's insertion-ordered scan. Ingestion order — not
 * event timestamp order — is the completeness order because a row may be
 * ingested late into an older day file. */
export interface LogExportScanInput {
  teamIds: readonly string[]
  workerIds?: readonly string[]
  since?: number
  until?: number
  includeInternal?: boolean
  limit: number
  cursors?: Readonly<Record<string, LogExportScanPosition>>
}

export interface LogExportScanResult {
  logs: WrittenLogRecord[]
  hasMore: boolean
  /** Per-day positions that are safe to persist once every row in `logs` has
   * been accepted by the destination. Completed days advance to the end
   * ingestion-order id even when matching rows were absent, so rows belonging
   * to other exports do not get scanned forever. */
  positions: Record<string, LogExportScanPosition>
  /** Retained day files in the scan window, oldest first. */
  days: string[]
}

export interface InvocationSummary {
  invocationId: string
  teamId: string
  workerId: string
  cellId: string
  startedAtMs: number
  finishedAtMs: number
  trigger: string | null
  method: string | null
  url: string | null
  status: number | null
  outcome: string | null
  cpuMs: number | null
  wallMs: number | null
  scriptVersion: string | null
  clientIp: string | null
  country: string | null
  asn: number | null
  logCount: number
  exceptions: number
}

export interface InvocationPage {
  invocations: InvocationSummary[]
  hasMore: boolean
  nextCursor: string | null
}

export interface LogStatsBucket {
  startMs: number
  total: number
  groups: Record<string, number>
  levels: Record<string, number>
}

export interface LogMaintainReport {
  deletedFiles: number
  bytesBefore: number
  bytesAfter: number
  trimmedForSize: boolean
  /** The current UTC day file alone exceeds the size cap and was kept: its
   * rows include logs the plane already acknowledged, so size maintenance
   * must never delete it. Operators see this as an over-cap warning. */
  currentDayOverCap: boolean
}
