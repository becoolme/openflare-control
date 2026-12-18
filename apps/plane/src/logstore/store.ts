import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { applyClientIpModeToMeta } from './clientIp.js'
import {
  IngestWriterClient,
  idleIngestWriterStatus,
  siblingWorkerUrl,
  type IngestWriterStatus,
} from '../ingestWriter.js'
import {
  INTERNAL_LOG_KIND,
  INTERNAL_POLL_HOSTS,
  INTERNAL_POLL_PATHS,
  INTERNAL_PROBE_ENTRYPOINT,
  isInternalPollRecord,
} from './internal.js'
import { maintainLogFiles, readLogDayFiles } from './maintenanceCore.js'
import { logExportGeneration, migrateLogDb, PRAGMAS } from './schema.js'
import { MAX_OPEN_LOG_DB_HANDLES, dayForTs, writeBatchToConnections } from './writeCore.js'
import type {
  ClientIpMode,
  InvocationPage,
  InvocationSummary,
  LogExportScanInput,
  LogExportScanPosition,
  LogExportScanResult,
  LogMaintainReport,
  LogPage,
  LogQueryInput,
  LogStatsBucket,
  LogWhereClause,
  LogWriteRecord,
  RequestBodyMode,
  WrittenLogRecord,
} from './types.js'

export { MAX_LOG_DAYS_PER_BATCH, MAX_OPEN_LOG_DB_HANDLES, dayForTs } from './writeCore.js'

/** Largest ingest write queue retained in the plane process. Overflow fails
 * the push with a retryable 503 instead of buffering unbounded request
 * payloads in memory while SQLite is busy. */
export const LOG_INGEST_WRITER_QUEUE_MAX = 16

type SqlValue = string | number | null

interface RawRow {
  id: number
  cell_id: string
  worker_id: string
  team_id: string
  boot_id: string
  seq: number
  ts_ms: number
  level: string
  kind: string
  message: string
  outcome: string | null
  status: number | null
  code: string | null
  truncated: number
  invocation_id: string | null
  trigger: string | null
  method: string | null
  url: string | null
  cpu_ms: number | null
  wall_ms: number | null
  script_version: string | null
  client_ip: string | null
  country: string | null
  asn: number | null
  meta: string | null
  fields: string | null
}

interface ExportRawRow extends RawRow {
  export_order_id: number
}

interface DayFile {
  day: string
  bytes: number
}

const CURSOR = /^(\d{4}-\d{2}-\d{2}):(\d+)$/
const DAY_MS = 24 * 60 * 60 * 1000
export const LOG_CURSOR_PATTERN = /^\d{4}-\d{2}-\d{2}:\d+$/

/**
 * Hard bounds for the aggregating reads (`invocationPage`, `stats`). Both
 * used to materialize one entry per distinct invocation or group value in
 * the window, so a high-cardinality tenant could exhaust the plane heap
 * with a single request. Aggregation is now limited to a fixed window,
 * invocations are selected with a per-day SQL `LIMIT` (see
 * `invocationPage`), and stats rejects requests whose grouped rows or
 * distinct group values exceed the caps below.
 */
export const MAX_AGGREGATION_WINDOW_MS = 7 * DAY_MS
/**
 * Look-back applied to a page query that carries no `since` bound. A missing
 * bound used to mean "every retained day file", so one search with a rare
 * term scanned the whole retention window synchronously on the event loop and
 * stalled ingest for the duration of the scan.
 */
export const DEFAULT_LOG_QUERY_WINDOW_MS = DAY_MS
export const MAX_STATS_BUCKETS = 10_000
export const MAX_STATS_GROUPS = 1_000
export const MAX_STATS_ROWS = 100_000
export const MAX_INVOCATION_PAGE_LIMIT = 1_000

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    // ignore: a malformed stored JSON value is treated as absent metadata
    return null
  }
}

/**
 * SQL form of the internal-poll classifier (`internal.ts`): rows already
 * relabelled at ingest match on `kind`, and rows stored before that
 * relabelling — still `kind: 'outcome'` — match on their probe URL, the
 * probe URL inside the rendered outcome message, or the probe
 * entrypoint in meta. The URL/message arms stay behind the `outcome`
 * gate the classifier applies, so a tenant log line mentioning a probe
 * URL is never treated as a poll.
 */
const INTERNAL_POLL_SQL = ((): string => {
  const urlArms: string[] = []
  const messageArms: string[] = []
  for (const scheme of ['http', 'https'] as const) {
    for (const host of INTERNAL_POLL_HOSTS) {
      for (const path of INTERNAL_POLL_PATHS) {
        const base = `${scheme}://${host}${path}`
        // `coalesce` keeps every arm boolean on rows with no URL: a NULL
        // arm would make the whole predicate NULL, and `not <NULL>`
        // filters the application rows out too. The equality arm is
        // case-insensitive like the URL parser behind the JS classifier.
        urlArms.push(
          `coalesce(url, '') collate nocase = '${base}'`,
          `coalesce(url, '') like '${base}?%'`,
          `coalesce(url, '') like '${base}#%'`
        )
        messageArms.push(`message like '%${base}%'`)
      }
    }
  }
  const entrypoint = `coalesce(json_extract(meta, '$.entrypoint'), '')`
  // Mirror the classifier's entrypoint gate: a captured non-probe
  // entrypoint means application traffic even on a probe-shaped URL, so
  // the URL/message arms only count when no entrypoint was captured.
  return (
    `(kind = '${INTERNAL_LOG_KIND}' or (kind in ('outcome', '') and ` +
    `(${entrypoint} = '${INTERNAL_PROBE_ENTRYPOINT}' or ` +
    `(${entrypoint} = '' and (${urlArms.join(' or ')} or ${messageArms.join(' or ')})))))`
  )
})()

function rowToLog(row: RawRow, day: string, clientIpMode: ClientIpMode): WrittenLogRecord {
  // Rows written before the meta scrub, or while the mode was `full`, may
  // still hold the raw address; apply the current mode on the way out too.
  const meta = applyClientIpModeToMeta(parseJsonObject(row.meta), clientIpMode)
  const fields = parseJsonObject(row.fields)
  // Rows stored before polls were relabelled at ingest still carry
  // `kind: 'outcome'`; present them under the internal kind so a
  // blank-message poll row is recognizable without reading its URL.
  const kind = isInternalPollRecord({ kind: row.kind, message: row.message, url: row.url, meta })
    ? INTERNAL_LOG_KIND
    : row.kind
  return {
    id: `${day}:${row.id}`,
    rowId: row.id,
    day,
    cellId: row.cell_id,
    workerId: row.worker_id,
    teamId: row.team_id,
    bootId: row.boot_id,
    seq: row.seq,
    tsMs: row.ts_ms,
    level: row.level,
    kind,
    message: row.message,
    outcome: row.outcome,
    status: row.status,
    code: row.code,
    truncated: row.truncated !== 0,
    invocationId: row.invocation_id,
    trigger: row.trigger,
    method: row.method,
    url: row.url,
    cpuMs: row.cpu_ms,
    wallMs: row.wall_ms,
    scriptVersion: row.script_version,
    clientIp: row.client_ip,
    country: row.country,
    asn: row.asn,
    meta,
    fields,
  }
}

const SELECT = `select id, cell_id, worker_id, team_id, boot_id, seq, ts_ms, level, kind, message,
  outcome, status, code, truncated, invocation_id, "trigger", method, url, cpu_ms, wall_ms,
  script_version, client_ip, country, asn, meta, fields from logs`

const EXPORT_SELECT = `select export_order.id as export_order_id, logs.id, logs.cell_id,
  logs.worker_id, logs.team_id, logs.boot_id, logs.seq, logs.ts_ms, logs.level, logs.kind,
  logs.message, logs.outcome, logs.status, logs.code, logs.truncated, logs.invocation_id,
  logs."trigger", logs.method, logs.url, logs.cpu_ms, logs.wall_ms, logs.script_version,
  logs.client_ip, logs.country, logs.asn, logs.meta, logs.fields
  from log_export_order export_order
  join logs on logs.id = export_order.log_id and logs.export_order_id = export_order.id`

const COLUMN_KEYS: Record<string, { sql: string; numeric?: boolean }> = {
  cellId: { sql: 'cell_id' },
  cell_id: { sql: 'cell_id' },
  workerId: { sql: 'worker_id' },
  worker_id: { sql: 'worker_id' },
  teamId: { sql: 'team_id' },
  team_id: { sql: 'team_id' },
  bootId: { sql: 'boot_id' },
  boot_id: { sql: 'boot_id' },
  seq: { sql: 'seq', numeric: true },
  tsMs: { sql: 'ts_ms', numeric: true },
  ts_ms: { sql: 'ts_ms', numeric: true },
  level: { sql: 'level' },
  kind: { sql: 'kind' },
  message: { sql: 'message' },
  outcome: { sql: 'outcome' },
  status: { sql: 'status', numeric: true },
  code: { sql: 'code' },
  invocationId: { sql: 'invocation_id' },
  invocation_id: { sql: 'invocation_id' },
  trigger: { sql: '"trigger"' },
  method: { sql: 'method' },
  url: { sql: 'url' },
  cpuMs: { sql: 'cpu_ms', numeric: true },
  cpu_ms: { sql: 'cpu_ms', numeric: true },
  wallMs: { sql: 'wall_ms', numeric: true },
  wall_ms: { sql: 'wall_ms', numeric: true },
  scriptVersion: { sql: 'script_version' },
  script_version: { sql: 'script_version' },
  clientIp: { sql: 'client_ip' },
  client_ip: { sql: 'client_ip' },
  country: { sql: 'country' },
  asn: { sql: 'asn', numeric: true },
}

export class LogWhereError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LogWhereError'
  }
}

const KEY_SHAPE = /^[A-Za-z0-9_.]{1,128}$/
const PATH_SEGMENT = /^[A-Za-z0-9_]{1,64}$/

export function whereExpression(clause: LogWhereClause): { sql: string; numeric: boolean } {
  if (!KEY_SHAPE.test(clause.key)) throw new LogWhereError('where key must match [A-Za-z0-9_.]')
  if (clause.key.startsWith('fields.')) {
    const parts = clause.key.slice('fields.'.length).split('.').filter(Boolean)
    if (!parts.length || parts.length > 4 || parts.some((part) => !PATH_SEGMENT.test(part))) {
      throw new LogWhereError('fields where key must have one to four safe path segments')
    }
    return { sql: `json_extract(fields, '$.${parts.join('.')}')`, numeric: false }
  }
  const column = COLUMN_KEYS[clause.key]
  if (!column) throw new LogWhereError(`unsupported where key ${JSON.stringify(clause.key)}`)
  return { sql: column.sql, numeric: column.numeric === true }
}

function filterValue(raw: string, numeric: boolean): SqlValue {
  if (!numeric) {
    if (/^-?(?:\d+|\d*\.\d+)$/.test(raw)) {
      const n = Number(raw)
      if (Number.isFinite(n)) return n
    }
    return raw
  }
  const n = Number(raw)
  return Number.isFinite(n) ? n : raw
}

function compileWhere(clause: LogWhereClause): { sql: string; params: SqlValue[] } {
  const expr = whereExpression(clause)
  const numeric =
    expr.numeric ||
    clause.op === '>' ||
    clause.op === '<' ||
    /^-?(?:\d+|\d*\.\d+)$/.test(clause.value)
  const value = filterValue(clause.value, numeric)
  switch (clause.op) {
    case '=':
      return { sql: `${expr.sql} = ?`, params: [value] }
    case '!=':
      return { sql: `${expr.sql} != ?`, params: [value] }
    case '>':
      return { sql: `${expr.sql} > ?`, params: [value] }
    case '<':
      return { sql: `${expr.sql} < ?`, params: [value] }
    case 'contains':
      return {
        sql: `instr(lower(coalesce(${expr.sql}, '')), lower(?)) > 0`,
        params: [clause.value],
      }
    case 'exists':
      return { sql: `${expr.sql} is not null`, params: [] }
  }
}

function inList(
  column: string,
  values: readonly string[] | undefined
): { sql: string; params: SqlValue[] } {
  if (!values?.length) return { sql: '', params: [] }
  return { sql: `${column} in (${values.map(() => '?').join(',')})`, params: [...values] }
}

function compileFilters(q: LogQueryInput): { sql: string; params: SqlValue[] } {
  const clauses: string[] = []
  const params: SqlValue[] = []
  const add = (sql: string, values: SqlValue[]) => {
    if (!sql) return
    clauses.push(sql)
    params.push(...values)
  }
  const teams = inList('team_id', q.teamIds)
  const workers = inList('worker_id', q.workerIds)
  add(teams.sql, teams.params)
  add(workers.sql, workers.params)
  if (q.cellId) add('cell_id = ?', [q.cellId])
  if (q.invocationId) add('invocation_id = ?', [q.invocationId])
  if (q.level) add('level = ?', [q.level])
  // Internal runtime polls are excluded from default listings; an
  // explicit `kind=internal` (parameter or where clause) asks for only
  // those rows, and `includeInternal` asks for the mixed view. The
  // positive arm matches the poll predicate rather than the stored
  // kind alone so rows stored before the ingest relabelling qualify.
  const whereKindInternal = (q.where ?? []).some(
    (clause) => clause.key === 'kind' && clause.op === '=' && clause.value === INTERNAL_LOG_KIND
  )
  const onlyInternal = q.kind === INTERNAL_LOG_KIND || whereKindInternal
  if (onlyInternal) {
    add(INTERNAL_POLL_SQL, [])
    // A conflicting explicit kind still applies as its own filter; the
    // predicate above only widens the internal arm to legacy rows.
    if (q.kind && q.kind !== INTERNAL_LOG_KIND) add('kind = ?', [q.kind])
  } else {
    if (q.kind) add('kind = ?', [q.kind])
    if (!q.includeInternal) add(`not ${INTERNAL_POLL_SQL}`, [])
  }
  if (q.outcome) add('outcome = ?', [q.outcome])
  if (q.q) add('instr(lower(message), lower(?)) > 0', [q.q])
  if (q.trigger) add('"trigger" = ?', [q.trigger])
  if (q.version) add('script_version = ?', [q.version])
  if (q.country) add('country = ?', [q.country])
  if (q.clientIp) add('client_ip = ?', [q.clientIp])
  if (q.status) {
    if (/^\d{3}$/.test(q.status)) add('status = ?', [Number(q.status)])
    else if (/^[1-5]xx$/.test(q.status)) {
      const lo = Number(q.status[0]) * 100
      add('status >= ? and status < ?', [lo, lo + 100])
    }
  }
  if (q.since !== undefined) add('ts_ms >= ?', [q.since])
  if (q.until !== undefined) add('ts_ms <= ?', [q.until])
  for (const clause of q.where ?? []) {
    // The positive poll predicate above already carries a `kind =
    // internal` where clause; compiling it too would drop pre-relabelling
    // rows whose stored kind is still `outcome`.
    if (
      onlyInternal &&
      clause.key === 'kind' &&
      clause.op === '=' &&
      clause.value === INTERNAL_LOG_KIND
    )
      continue
    const compiled = compileWhere(clause)
    add(compiled.sql, compiled.params)
  }
  return { sql: clauses.length ? clauses.join(' and ') : '1=1', params }
}

function cursorParts(cursor: string | undefined): { day: string; id: number } | null {
  if (!cursor) return null
  const match = CURSOR.exec(cursor)
  if (!match) return null
  return { day: match[1]!, id: Number(match[2]) }
}

export class LogStore {
  private readonly dbs = new Map<string, DatabaseSync>()
  private writer: IngestWriterClient | null = null

  constructor(
    private readonly dir: string,
    private readonly opts: {
      clientIpMode?: ClientIpMode
      retentionDays?: number
      maxBytes?: number
      requestBodyMode?: RequestBodyMode
      now?: () => number
      ingestQueueMax?: number
    } = {}
  ) {
    mkdirSync(dir, { recursive: true })
  }

  /**
   * Reject aggregation windows that are too old or too wide before any
   * rows are scanned. A missing `since` keeps the historical store-level
   * meaning (all retained days); the HTTP handlers always set one.
   */
  private assertAggregationWindow(q: LogQueryInput): void {
    if (q.since === undefined) return
    const now = this.opts.now?.() ?? Date.now()
    if (
      q.since < now - MAX_AGGREGATION_WINDOW_MS ||
      (q.until !== undefined && q.until - q.since > MAX_AGGREGATION_WINDOW_MS)
    ) {
      throw new LogWhereError(
        `aggregation window exceeds the maximum of ${MAX_AGGREGATION_WINDOW_MS / DAY_MS} days`
      )
    }
  }

  /**
   * Bound a page query to a fixed look-back window before any day file is
   * opened. A caller that omits `since` (the `/logs` handler used to pass it
   * straight through) would otherwise scan every retained day synchronously
   * and stall ingest; a window wider than MAX_AGGREGATION_WINDOW_MS is
   * refused for the same reason. The window is measured from `until` so a
   * caller paging back from an explicit upper bound keeps its width.
   */
  private boundQueryWindow(q: LogQueryInput): LogQueryInput {
    const now = this.opts.now?.() ?? Date.now()
    const until = q.until ?? now
    const since = q.since ?? until - DEFAULT_LOG_QUERY_WINDOW_MS
    if (until - since > MAX_AGGREGATION_WINDOW_MS) {
      throw new LogWhereError(
        `log query window exceeds the maximum of ${MAX_AGGREGATION_WINDOW_MS / DAY_MS} days`
      )
    }
    return { ...q, since, until }
  }

  updatePolicy(policy: {
    clientIpMode?: ClientIpMode
    requestBodyMode?: RequestBodyMode
    retentionDays?: number
  }) {
    Object.assign(this.opts, policy)
  }

  /** Read-only instance observability settings surfaced to the console. */
  observabilitySettings(): { requestBody: RequestBodyMode; logRetentionDays: number } {
    return {
      requestBody: this.opts.requestBodyMode ?? 'allow',
      logRetentionDays: this.opts.retentionDays ?? 7,
    }
  }

  private open(day: string): DatabaseSync {
    const existing = this.dbs.get(day)
    if (existing) {
      // Refresh recency so eviction below drops the least-recently-used day.
      this.dbs.delete(day)
      this.dbs.set(day, existing)
      return existing
    }
    while (this.dbs.size >= MAX_OPEN_LOG_DB_HANDLES) {
      const oldest = this.dbs.keys().next().value as string | undefined
      if (oldest === undefined) break
      const evicted = this.dbs.get(oldest)!
      this.dbs.delete(oldest)
      evicted.close()
    }
    mkdirSync(this.dir, { recursive: true })
    const db = new DatabaseSync(join(this.dir, `${day}.db`))
    for (const pragma of PRAGMAS) db.exec(pragma)
    migrateLogDb(db)
    this.dbs.set(day, db)
    return db
  }

  private existing(day: string): DatabaseSync | null {
    const cached = this.dbs.get(day)
    if (cached) return cached
    if (!existsSync(join(this.dir, `${day}.db`))) return null
    return this.open(day)
  }

  /** Synchronous write against the store's read connections. This inline
   * path is kept for focused store tests and maintenance tooling; the ingest
   * route uses {@link writeBatch}, whose SQLite work runs in the writer
   * worker. Both paths execute the same transactional implementation. */
  writeBatchInline(
    cellId: string,
    bootId: string,
    records: readonly LogWriteRecord[]
  ): WrittenLogRecord[] {
    return writeBatchToConnections({ open: (day) => this.open(day) }, cellId, bootId, records, {
      nowMs: this.opts.now?.() ?? Date.now(),
      clientIpMode: this.opts.clientIpMode ?? 'full',
      retentionDays: this.opts.retentionDays ?? 7,
    })
  }

  /**
   * Ingest a batch through the dedicated writer worker. The returned promise
   * resolves only after the worker confirms the transactional commit, so the
   * push route keeps its durable-acknowledgement semantics without blocking
   * the request-serving event loop while SQLite writes.
   */
  async writeBatch(
    cellId: string,
    bootId: string,
    records: readonly LogWriteRecord[]
  ): Promise<WrittenLogRecord[]> {
    if (!records.length) return []
    return await this.ingestWriter().call<WrittenLogRecord[]>('writeBatch', {
      cellId,
      bootId,
      records,
      policy: {
        nowMs: this.opts.now?.() ?? Date.now(),
        clientIpMode: this.opts.clientIpMode ?? 'full',
        retentionDays: this.opts.retentionDays ?? 7,
      },
    })
  }

  ingestWriterStatus(): IngestWriterStatus {
    return (
      this.writer?.status() ??
      idleIngestWriterStatus(this.opts.ingestQueueMax ?? LOG_INGEST_WRITER_QUEUE_MAX)
    )
  }

  private ingestWriter(): IngestWriterClient {
    if (!this.writer) {
      this.writer = new IngestWriterClient({
        name: 'log',
        workerUrl: siblingWorkerUrl(import.meta.url, 'writeWorker'),
        workerData: { dir: this.dir },
        maxPending: this.opts.ingestQueueMax ?? LOG_INGEST_WRITER_QUEUE_MAX,
      })
    }
    return this.writer
  }

  private dayFiles(): DayFile[] {
    return readLogDayFiles(this.dir)
  }

  private relevantDays(q: LogQueryInput, direction: 'asc' | 'desc'): string[] {
    const sinceDay = q.since === undefined ? null : dayForTs(q.since)
    const untilDay = q.until === undefined ? null : dayForTs(q.until)
    const cursor = cursorParts(direction === 'asc' ? q.after : q.before)
    return this.dayFiles()
      .map((file) => file.day)
      .filter((day) => {
        if (sinceDay && day < sinceDay) return false
        if (untilDay && day > untilDay) return false
        if (cursor && (direction === 'desc' ? day > cursor.day : day < cursor.day)) return false
        return true
      })
      .sort((a, b) => (direction === 'asc' ? a.localeCompare(b) : b.localeCompare(a)))
  }

  private cursorRow(cursor: string | undefined): { day: string; id: number; tsMs: number } | null {
    const parts = cursorParts(cursor)
    if (!parts) return null
    const db = this.existing(parts.day)
    if (!db) return null
    const row = db.prepare('select ts_ms from logs where id = ?').get(parts.id) as
      { ts_ms: number } | undefined
    return row ? { ...parts, tsMs: row.ts_ms } : null
  }

  query(input: LogQueryInput): LogPage {
    const q = this.boundQueryWindow(input)
    const direction = q.after ? 'asc' : 'desc'
    const filter = compileFilters(q)
    if (q.matchNone) return { logs: [], hasMore: false, nextCursor: null }
    const cursor = this.cursorRow(direction === 'asc' ? q.after : q.before)
    const out: WrittenLogRecord[] = []
    for (const day of this.relevantDays(q, direction)) {
      const db = this.existing(day)
      if (!db) continue
      const clauses = [filter.sql]
      const params = [...filter.params]
      if (cursor && day === cursor.day) {
        if (direction === 'asc') clauses.push('(ts_ms > ? or (ts_ms = ? and id > ?))')
        else clauses.push('(ts_ms < ? or (ts_ms = ? and id < ?))')
        params.push(cursor.tsMs, cursor.tsMs, cursor.id)
      }
      params.push(q.limit + 1 - out.length)
      const rows = db
        .prepare(
          `${SELECT} where ${clauses.join(' and ')}
           order by ts_ms ${direction === 'asc' ? 'asc' : 'desc'}, id ${direction === 'asc' ? 'asc' : 'desc'}
           limit ?`
        )
        .all(...params) as unknown as RawRow[]
      out.push(...rows.map((row) => rowToLog(row, day, this.opts.clientIpMode ?? 'full')))
      if (out.length > q.limit) break
    }
    const hasMore = out.length > q.limit
    const page = out.slice(0, q.limit)
    return {
      logs: page,
      hasMore,
      nextCursor: direction === 'desc' && hasMore && page.length ? page.at(-1)!.id : null,
    }
  }

  /** Insertion-ordered scan used by the batched exporter. Completeness is
   * keyed by the durable per-day ingestion-order watermark, not by event
   * timestamp: a late-arriving row is appended to whatever UTC day file its
   * event time names. Rows are ordered by ingestion within each day and by
   * day across files, not by event timestamp.
   *
   * `positions` are watermarks that are safe if every returned row is
   * delivered. A day scanned to a fixed snapshot end advances to that end,
   * including rows excluded by this export's team/worker filter; those rows
   * never need delivery here and rescanning them forever would make a
   * worker-scoped export degrade linearly with unrelated log volume. The
   * snapshot end is read before the scan and included as an upper bound, so
   * a row inserted concurrently can never be covered by a watermark before
   * the scan had a chance to see it.
   */
  scanForExport(input: LogExportScanInput): LogExportScanResult {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
      throw new LogWhereError('export scan limit must be a positive integer')
    }
    const since = input.since ?? 0
    const until = input.until ?? this.opts.now?.() ?? Date.now()
    if (until < since) return { logs: [], hasMore: false, positions: {}, days: [] }
    const filter = compileFilters({
      teamIds: input.teamIds,
      workerIds: input.workerIds,
      since,
      // Deliberately no event-time upper bound in SQL. `until` is only the
      // ingestion snapshot clock used to choose day files; ingest accepts
      // modestly future-dated rows for clock skew. If such a row were
      // excluded here while the watermark jumped to the file end, it would
      // become eligible later behind an already-advanced cursor and be lost.
      // Exporting it as soon as it is ingested is the complete and simpler
      // semantic.
      until: undefined,
      includeInternal: input.includeInternal,
      limit: input.limit,
    })
    const sinceDay = dayForTs(since)
    const untilDay = dayForTs(until)
    const days = this.dayFiles()
      .map((file) => file.day)
      .filter((day) => day >= sinceDay && day <= untilDay)
      .sort((a, b) => a.localeCompare(b))
    const out: WrittenLogRecord[] = []
    const positions: Record<string, LogExportScanPosition> = {}
    let hasMore = false

    for (const day of days) {
      const db = this.existing(day)
      if (!db) continue
      const generation = logExportGeneration(db)
      const prior = input.cursors?.[day]
      // A recreated day file starts a new ingestion-order namespace. Progress
      // made against the deleted file generation must not hide rows appended
      // to the replacement file, whose sidecar sequence begins again at one.
      const cursor =
        prior?.generation === generation && Number.isSafeInteger(prior.orderId) && prior.orderId > 0
          ? Math.min(prior.orderId, Number.MAX_SAFE_INTEGER)
          : 0
      const remaining = input.limit - out.length
      if (remaining <= 0) {
        hasMore = true
        break
      }
      const end = db.prepare('select id from log_export_order order by id desc limit 1').get() as
        { id: number } | undefined
      const snapshotEnd = end ? Number(end.id) : 0
      if (snapshotEnd <= cursor) {
        positions[day] = { orderId: cursor, generation }
        continue
      }

      const clauses = [filter.sql, 'export_order.id > ?', 'export_order.id <= ?']
      const params: SqlValue[] = [...filter.params, cursor, snapshotEnd, remaining + 1]
      const rows = db
        .prepare(
          `${EXPORT_SELECT} where ${clauses.join(' and ')}
           order by export_order.id asc
           limit ?`
        )
        .all(...params) as unknown as ExportRawRow[]
      const endOfMatchingRows = rows.length <= remaining
      const selected = rows.slice(0, remaining)
      out.push(
        ...selected.map((row) => ({
          ...rowToLog(row, day, this.opts.clientIpMode ?? 'full'),
          exportOrderId: row.export_order_id,
        }))
      )

      let high = cursor
      if (selected.length) high = Math.max(high, selected.at(-1)!.export_order_id)
      if (endOfMatchingRows) {
        // The filtered query reached the fixed snapshot end. It is safe to
        // jump over rows belonging to other teams/workers too: they can never
        // become eligible for this export later. Rows inserted after the
        // snapshot have larger AUTOINCREMENT ids and are scanned next time.
        high = Math.max(high, snapshotEnd)
      }
      positions[day] = { orderId: high, generation }

      if (!endOfMatchingRows) {
        hasMore = true
        break
      }
      if (out.length >= input.limit) {
        // A full page can be exactly at the end of the store. Report more
        // conservatively; the immediate extra scan is empty and then idles.
        hasMore = true
        break
      }
    }

    return { logs: out, hasMore, positions, days }
  }

  invocationPage(q: LogQueryInput & { cursor?: string }): InvocationPage {
    this.assertAggregationWindow(q)
    if (!Number.isSafeInteger(q.limit) || q.limit < 1 || q.limit > MAX_INVOCATION_PAGE_LIMIT) {
      throw new LogWhereError(`limit must be an integer between 1 and ${MAX_INVOCATION_PAGE_LIMIT}`)
    }
    let cursor: { ts: number; invocationId: string } | null = null
    if (q.cursor) {
      const sep = q.cursor.indexOf(':')
      const ts = sep > 0 ? Number(q.cursor.slice(0, sep)) : Number.NaN
      const invocationId = sep > 0 ? q.cursor.slice(sep + 1) : ''
      if (!Number.isSafeInteger(ts) || !invocationId)
        throw new LogWhereError('Invalid invocation cursor')
      cursor = { ts, invocationId }
    }
    const filter = compileFilters({ ...q, invocationId: undefined })
    const direction: 'asc' | 'desc' = 'desc'
    const days = this.relevantDays({ ...q, before: undefined, after: undefined }, direction)

    // Phase 1: candidate selection in SQL. Per day, keep only the newest
    // `limit + 1` invocation groups (strictly after the cursor, when one is
    // given). A group in the global top `limit + 1` attains its finished
    // time in some day file, where its rank cannot exceed its global rank,
    // so the per-day limit never drops a page member. This replaces the
    // previous scan that built one Map entry per invocation in the window.
    const candidateIds = new Set<string>()
    for (const day of days) {
      const db = this.existing(day)
      if (!db) continue
      const having = cursor ? 'having max(ts_ms) < ? or (max(ts_ms) = ? and invocation_id < ?)' : ''
      const params: SqlValue[] = cursor
        ? [...filter.params, cursor.ts, cursor.ts, cursor.invocationId, q.limit + 1]
        : [...filter.params, q.limit + 1]
      const rows = db
        .prepare(
          `select invocation_id, max(ts_ms) as finished
             from logs
            where invocation_id is not null and ${filter.sql}
            group by invocation_id, cell_id, worker_id, team_id
            ${having}
            order by finished desc, invocation_id desc
            limit ?`
        )
        .all(...params) as unknown as Array<{ invocation_id: string }>
      for (const row of rows) candidateIds.add(String(row.invocation_id))
    }
    if (!candidateIds.size) return { invocations: [], hasMore: false, nextCursor: null }

    // Phase 2: exact aggregation for the candidates only, so an invocation
    // spanning several day files still reports the merged counts, times and
    // outcome even when its row in one day fell outside that day's phase 1
    // selection. Candidate ids are queried in chunks to stay well under
    // SQLite's bound-variable limit.
    const groups = new Map<string, InvocationSummary>()
    const ids = [...candidateIds]
    for (const day of days) {
      const db = this.existing(day)
      if (!db) continue
      for (let startAt = 0; startAt < ids.length; startAt += 500) {
        const chunk = ids.slice(startAt, startAt + 500)
        const rows = db
          .prepare(
            `select invocation_id, cell_id, worker_id, team_id, min(ts_ms) as started, max(ts_ms) as finished,
                    count(*) as log_count, sum(case when kind='exception' then 1 else 0 end) as exceptions,
                    max(case when kind='outcome' or outcome is not null then ts_ms end) as outcome_ts
               from logs
              where invocation_id is not null and ${filter.sql}
                and invocation_id in (${chunk.map(() => '?').join(',')})
              group by invocation_id, cell_id, worker_id, team_id`
          )
          .all(...filter.params, ...chunk) as unknown as Array<Record<string, unknown>>
        for (const row of rows) {
          const invocationId = String(row.invocation_id)
          const key = `${row.team_id}:${invocationId}`
          const outcome =
            row.outcome_ts == null
              ? null
              : ((db
                  .prepare(
                    `select outcome,status,"trigger",method,url,cpu_ms,wall_ms,script_version,client_ip,country,asn
                       from logs where invocation_id=? and ts_ms=? and team_id=? and worker_id=? and cell_id=?
                         and outcome is not null and ${filter.sql}
                       order by id desc limit 1`
                  )
                  .get(
                    invocationId,
                    Number(row.outcome_ts),
                    String(row.team_id),
                    String(row.worker_id),
                    String(row.cell_id),
                    ...filter.params
                  ) as Record<string, unknown> | undefined) ?? null)
          const current: InvocationSummary = {
            invocationId,
            teamId: String(row.team_id),
            workerId: String(row.worker_id),
            cellId: String(row.cell_id),
            startedAtMs: Number(row.started),
            finishedAtMs: Number(row.finished),
            trigger: (outcome?.trigger as string | null) ?? null,
            method: (outcome?.method as string | null) ?? null,
            url: (outcome?.url as string | null) ?? null,
            status: outcome?.status == null ? null : Number(outcome.status),
            outcome: (outcome?.outcome as string | null) ?? null,
            cpuMs: outcome?.cpu_ms == null ? null : Number(outcome.cpu_ms),
            wallMs: outcome?.wall_ms == null ? null : Number(outcome.wall_ms),
            scriptVersion: (outcome?.script_version as string | null) ?? null,
            clientIp: (outcome?.client_ip as string | null) ?? null,
            country: (outcome?.country as string | null) ?? null,
            asn: outcome?.asn == null ? null : Number(outcome.asn),
            logCount: Number(row.log_count),
            exceptions: Number(row.exceptions ?? 0),
          }
          const existing = groups.get(key)
          if (!existing) groups.set(key, current)
          else {
            existing.startedAtMs = Math.min(existing.startedAtMs, current.startedAtMs)
            existing.finishedAtMs = Math.max(existing.finishedAtMs, current.finishedAtMs)
            existing.logCount += current.logCount
            existing.exceptions += current.exceptions
            if (current.outcome && current.finishedAtMs >= existing.finishedAtMs)
              Object.assign(existing, current)
          }
        }
      }
    }
    const sorted = [...groups.values()].sort(
      (a, b) => b.finishedAtMs - a.finishedAtMs || b.invocationId.localeCompare(a.invocationId)
    )
    let start = 0
    if (cursor) {
      start = sorted.findIndex(
        (row) =>
          row.finishedAtMs < cursor.ts ||
          (row.finishedAtMs === cursor.ts && row.invocationId < cursor.invocationId)
      )
      if (start < 0) start = sorted.length
    }
    const slice = sorted.slice(start, start + q.limit + 1)
    const page = slice.slice(0, q.limit)
    const last = page.at(-1)
    return {
      invocations: page,
      hasMore: slice.length > q.limit,
      nextCursor:
        slice.length > q.limit && last ? `${last.finishedAtMs}:${last.invocationId}` : null,
    }
  }

  invocationRecords(
    invocationId: string,
    q: Omit<LogQueryInput, 'invocationId' | 'limit'> & { limit?: number }
  ) {
    // An id lookup carries no time range of its own. Look back as far as the
    // invocations list can reach (MAX_AGGREGATION_WINDOW_MS), not the 24-hour
    // page default, so an invocation opened from a 7-day list still resolves.
    const until = q.until ?? this.opts.now?.() ?? Date.now()
    return this.query({
      ...q,
      until,
      since: q.since ?? until - MAX_AGGREGATION_WINDOW_MS,
      invocationId,
      limit: q.limit ?? 1000,
      after: undefined,
      before: undefined,
    }).logs.sort((a, b) => a.tsMs - b.tsMs || a.rowId - b.rowId)
  }

  stats(q: LogQueryInput, opts: { intervalMs: number; groupBy: string }): LogStatsBucket[] {
    if (
      !Number.isSafeInteger(opts.intervalMs) ||
      opts.intervalMs < 1000 ||
      opts.intervalMs > DAY_MS
    ) {
      throw new LogWhereError('interval must be an integer between 1000 and 86400000')
    }
    this.assertAggregationWindow(q)
    if (
      q.since !== undefined &&
      q.until !== undefined &&
      (q.until - q.since) / opts.intervalMs > MAX_STATS_BUCKETS
    ) {
      throw new LogWhereError(
        `interval too small for the time range (max ${MAX_STATS_BUCKETS} buckets)`
      )
    }
    const groupExpr = whereExpression({ key: opts.groupBy, op: 'exists', value: '' })
    // Grouping by kind reports the presented kind: rows stored before
    // the ingest relabelling still carry `outcome` in the column, so
    // they group under the internal kind the read path presents.
    const expr =
      opts.groupBy === 'kind'
        ? {
            sql: `(case when ${INTERNAL_POLL_SQL} then '${INTERNAL_LOG_KIND}' else ${groupExpr.sql} end)`,
            numeric: false,
          }
        : groupExpr
    const filter = compileFilters(q)
    const buckets = new Map<number, LogStatsBucket>()
    const totals = new Map<string, number>()
    // The grouped result is capped in SQL (`limit ?` below fetches at most
    // one row past the cap, which the check then rejects), so a
    // high-cardinality `groupBy` cannot materialize unbounded rows or
    // distinct group values in JavaScript before the top-20 folding.
    let groupedRows = 0
    for (const day of this.relevantDays({ ...q, before: undefined, after: undefined }, 'asc')) {
      const db = this.existing(day)
      if (!db) continue
      const rows = db
        .prepare(
          `select ts_ms - (ts_ms % ?) as bucket, coalesce(cast(${expr.sql} as text), '_null') as grp,
                  level, count(*) as count
             from logs where ${filter.sql}
            group by bucket, grp, level
            limit ?`
        )
        .all(
          opts.intervalMs,
          ...filter.params,
          MAX_STATS_ROWS + 1 - groupedRows
        ) as unknown as Array<{
        bucket: number
        grp: string
        level: string
        count: number
      }>
      groupedRows += rows.length
      if (groupedRows > MAX_STATS_ROWS) {
        throw new LogWhereError(
          `stats aggregation exceeds the maximum of ${MAX_STATS_ROWS} grouped rows; ` +
            'narrow the time range or filters, or choose a lower-cardinality groupBy'
        )
      }
      for (const row of rows) {
        const key = Number(row.bucket)
        const bucket = buckets.get(key) ?? { startMs: key, total: 0, groups: {}, levels: {} }
        bucket.total += Number(row.count)
        bucket.groups[row.grp] = (bucket.groups[row.grp] ?? 0) + Number(row.count)
        bucket.levels[row.level] = (bucket.levels[row.level] ?? 0) + Number(row.count)
        buckets.set(key, bucket)
        totals.set(row.grp, (totals.get(row.grp) ?? 0) + Number(row.count))
        if (totals.size > MAX_STATS_GROUPS) {
          throw new LogWhereError(
            `stats aggregation exceeds the maximum of ${MAX_STATS_GROUPS} groups; ` +
              'narrow the time range or filters, or choose a lower-cardinality groupBy'
          )
        }
      }
    }
    const top = new Set(
      [...totals.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 20)
        .map(([key]) => key)
    )
    return [...buckets.values()]
      .sort((a, b) => a.startMs - b.startMs)
      .map((bucket) => {
        const groups: Record<string, number> = {}
        for (const [key, count] of Object.entries(bucket.groups)) {
          const folded = top.has(key) ? key : '_other'
          groups[folded] = (groups[folded] ?? 0) + count
        }
        return { ...bucket, groups }
      })
  }

  fieldKeys(q: Omit<LogQueryInput, 'limit'> & { hours: number; sample?: number }): string[] {
    const sample = Math.max(1, Math.min(q.sample ?? 10_000, 10_000))
    const now = this.opts.now?.() ?? Date.now()
    const since = q.since ?? now - q.hours * 60 * 60 * 1000
    // Pin `until` to the same clock reading as `since`: the default window is
    // derived from it, and two separate `now()` calls would push a maximum
    // `hours` look-back past the query window bound.
    const rows = this.query({ ...q, since, until: q.until ?? now, limit: sample }).logs
    const keys = new Set<string>()
    const walk = (value: unknown, prefix: string, depth: number) => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 2) return
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (!PATH_SEGMENT.test(key)) continue
        const path = prefix ? `${prefix}.${key}` : key
        keys.add(path)
        walk(child, path, depth + 1)
      }
    }
    for (const row of rows) walk(row.fields, '', 1)
    return [...keys].sort()
  }

  /** Delete every stored row of one team across all day files. Teams are
   * lifecycle boundaries: a deleted team's logs must not survive to be
   * re-attached to a recreated team id, so team deletion calls this after
   * the postgres purge. Returns the number of rows removed. */
  deleteTeamRows(teamId: string): number {
    let removed = 0
    for (const file of this.dayFiles()) {
      const db = this.existing(file.day)
      if (!db) continue
      db.exec('begin immediate')
      try {
        // The sidecar rows are lifecycle state for the log rows, not export
        // progress (that lives in Postgres). Remove them with the logs so
        // log_id stays a usable unique key; AUTOINCREMENT still preserves the
        // high ingestion id even when the sidecar is emptied.
        db.prepare(
          'delete from log_export_order where log_id in (select id from logs where team_id = ?)'
        ).run(teamId)
        const result = db.prepare('delete from logs where team_id = ?').run(teamId)
        removed += Number(result.changes)
        db.exec('commit')
      } catch (error) {
        db.exec('rollback')
        throw error
      }
    }
    return removed
  }

  /** Delete every stored row of one worker in one cell across all day files.
   * Worker ids are deterministic (`team:name`), so a deleted worker's logs
   * would otherwise reattach to a same-named recreation. Returns the number
   * of rows removed. */
  deleteWorkerRows(cellId: string, workerId: string): number {
    let removed = 0
    for (const file of this.dayFiles()) {
      const db = this.existing(file.day)
      if (!db) continue
      db.exec('begin immediate')
      try {
        db.prepare(
          `delete from log_export_order
            where log_id in (select id from logs where cell_id = ? and worker_id = ?)`
        ).run(cellId, workerId)
        const result = db
          .prepare('delete from logs where cell_id = ? and worker_id = ?')
          .run(cellId, workerId)
        removed += Number(result.changes)
        db.exec('commit')
      } catch (error) {
        db.exec('rollback')
        throw error
      }
    }
    return removed
  }

  /** Inline maintenance for focused store tests and maintenance tooling. */
  maintainInline(overrides: { retentionDays?: number; maxBytes?: number } = {}): LogMaintainReport {
    return maintainLogFiles(
      this.dir,
      {
        close: (day) => {
          const db = this.dbs.get(day)
          if (db) {
            db.close()
            this.dbs.delete(day)
          }
        },
      },
      {
        nowMs: this.opts.now?.() ?? Date.now(),
        retentionDays: overrides.retentionDays ?? this.opts.retentionDays ?? 7,
        maxBytes: overrides.maxBytes ?? this.opts.maxBytes ?? 0,
      }
    ).report
  }

  /** Run retention on the writer worker, ordered behind every queued ingest
   * batch. The worker closes its own write handles before unlinking day files;
   * the read handles closed here are then harmless even if a concurrent query
   * already holds one open. */
  async maintain(
    overrides: { retentionDays?: number; maxBytes?: number } = {}
  ): Promise<LogMaintainReport> {
    const result = await this.ingestWriter().call<{
      report: LogMaintainReport
      deletedDays: string[]
    }>('maintain', {
      nowMs: this.opts.now?.() ?? Date.now(),
      retentionDays: overrides.retentionDays ?? this.opts.retentionDays ?? 7,
      maxBytes: overrides.maxBytes ?? this.opts.maxBytes ?? 0,
    })
    for (const day of result.deletedDays) {
      const db = this.dbs.get(day)
      if (db) {
        db.close()
        this.dbs.delete(day)
      }
    }
    return result.report
  }

  close(): void {
    for (const db of this.dbs.values()) db.close()
    this.dbs.clear()
    this.writer?.close()
  }

  async closeAsync(): Promise<void> {
    for (const db of this.dbs.values()) db.close()
    this.dbs.clear()
    await this.writer?.closeAsync()
  }
}
