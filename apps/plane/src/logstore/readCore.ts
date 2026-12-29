import type { DatabaseSync } from 'node:sqlite'
import { applyClientIpModeToMeta } from './clientIp.ts'
import {
  INTERNAL_LOG_KIND,
  INTERNAL_POLL_HOSTS,
  INTERNAL_POLL_PATHS,
  INTERNAL_PROBE_ENTRYPOINT,
  isInternalPollRecord,
} from './internal.ts'
import { logExportGeneration } from './schema.ts'
import { dayForTs } from './writeCore.ts'
import type {
  ClientIpMode,
  InvocationPage,
  InvocationSummary,
  LogExportScanInput,
  LogExportScanPosition,
  LogExportScanResult,
  LogPage,
  LogQueryInput,
  LogStatsBucket,
  LogWhereClause,
  WrittenLogRecord,
} from './types.js'

export interface DayFile {
  day: string
  bytes: number
}

export interface LogReadAccess {
  existing(day: string): DatabaseSync | null
  dayFiles(): DayFile[]
}

export type SqlValue = string | number | null

export interface RawRow {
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
/**
 * Smallest invocation candidate batch read from a day stream. Tiny pages would
 * otherwise need one refill round for every one or two already-returned
 * spanning calls; the floor keeps refill round-trips bounded while still
 * scaling with large pages (capped by MAX_INVOCATION_PAGE_LIMIT).
 */
const MIN_INVOCATION_CANDIDATE_BATCH = 128

export class LogWhereError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LogWhereError'
  }
}

export interface LogReadPolicy {
  clientIpMode: ClientIpMode
  nowMs: number
}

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
  // Rows are relabelled at ingest, so the precise arms below only decide
  // legacy rows, yet they would parse meta and run every LIKE arm for each
  // application outcome. Every arm needs one of these literals to match, so
  // three substring probes settle ordinary rows first.
  const probeHint =
    `(instr(coalesce(meta, ''), '${INTERNAL_PROBE_ENTRYPOINT}') > 0 or ` +
    `instr(lower(coalesce(url, '')), '://of-wu') > 0 or ` +
    `instr(lower(message), '://of-wu') > 0)`
  return (
    `(kind = '${INTERNAL_LOG_KIND}' or (kind in ('outcome', '') and ${probeHint} and ` +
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

const LOG_COLUMNS = `id, cell_id, worker_id, team_id, boot_id, seq, ts_ms, level, kind, message,
  outcome, status, code, truncated, invocation_id, "trigger", method, url, cpu_ms, wall_ms,
  script_version, client_ip, country, asn, meta, fields`

/**
 * Every team present in a day file, read as one index seek per team. The time
 * indexes lead with `team_id`, so an operator query that names no team could
 * not use them and scanned the whole day; this clause makes the same
 * `(team_id, …, ts_ms)` range seeks available without a schema change. It is
 * evaluated inside the statement, so it sees the same snapshot as the rows.
 */
const ANY_TEAM_SQL = `team_id in (
  with recursive teams(id) as (
    select min(team_id) from logs
    union all
    select (select min(next.team_id) from logs next where next.team_id > teams.id)
      from teams where teams.id is not null
  )
  select id from teams where id is not null)`

/** Past this many workers, one seek per team and worker costs more than
 * filtering the team's time range. */
const MAX_WORKER_INDEX_SEEKS = 64

/** The `from` target and extra clause that bound a read by an index range. */
function logSource(q: Pick<LogQueryInput, 'teamIds' | 'workerIds' | 'invocationId'>): {
  from: string
  clause: string
} {
  if (q.invocationId) return { from: 'logs indexed by logs_invocation', clause: '1=1' }
  const workers = q.workerIds?.length ?? 0
  const index = workers > 0 && workers <= MAX_WORKER_INDEX_SEEKS ? 'logs_worker_ts' : 'logs_team_ts'
  return {
    from: `logs indexed by ${index}`,
    clause: q.teamIds?.length ? '1=1' : ANY_TEAM_SQL,
  }
}

const dayStartMs = (day: string): number => Date.parse(`${day}T00:00:00.000Z`)

/**
 * Newest-first reads walk the window in slices that start here and grow by
 * {@link SCAN_SLICE_GROWTH}. A page of recent rows then reads a few minutes of
 * index instead of sorting the entire window, while a selective filter still
 * reaches the window's start in a handful of statements.
 */
const FIRST_SCAN_SLICE_MS = 5 * 60 * 1000
const SCAN_SLICE_GROWTH = 4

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
  // SQLite evaluates unindexed terms in the order written, so the costly poll
  // predicate goes last and only sees rows the cheap filters kept.
  let pollClause = ''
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
    pollClause = INTERNAL_POLL_SQL
    // A conflicting explicit kind still applies as its own filter; the
    // predicate above only widens the internal arm to legacy rows.
    if (q.kind && q.kind !== INTERNAL_LOG_KIND) add('kind = ?', [q.kind])
  } else {
    if (q.kind) add('kind = ?', [q.kind])
    if (!q.includeInternal) pollClause = `not ${INTERNAL_POLL_SQL}`
  }
  if (q.outcome) add('outcome = ?', [q.outcome])
  if (q.q) add('instr(lower(message), lower(?)) > 0', [q.q])
  if (q.path) add("instr(lower(coalesce(url, '')), lower(?)) > 0", [q.path])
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
  if (pollClause) clauses.push(pollClause)
  return { sql: clauses.length ? clauses.join(' and ') : '1=1', params }
}

function cursorParts(cursor: string | undefined): { day: string; id: number } | null {
  if (!cursor) return null
  const match = CURSOR.exec(cursor)
  if (!match) return null
  return { day: match[1]!, id: Number(match[2]) }
}

function assertAggregationWindow(q: LogQueryInput, nowMs: number): void {
  if (q.since === undefined) return
  if (
    q.since < nowMs - MAX_AGGREGATION_WINDOW_MS ||
    (q.until !== undefined && q.until - q.since > MAX_AGGREGATION_WINDOW_MS)
  ) {
    throw new LogWhereError(
      `aggregation window exceeds the maximum of ${MAX_AGGREGATION_WINDOW_MS / DAY_MS} days`
    )
  }
}

function boundQueryWindow(
  q: LogQueryInput,
  nowMs: number
): LogQueryInput & { since: number; until: number } {
  const until = q.until ?? nowMs
  const since = q.since ?? until - DEFAULT_LOG_QUERY_WINDOW_MS
  if (until - since > MAX_AGGREGATION_WINDOW_MS) {
    throw new LogWhereError(
      `log query window exceeds the maximum of ${MAX_AGGREGATION_WINDOW_MS / DAY_MS} days`
    )
  }
  return { ...q, since, until }
}

function relevantDays(
  access: LogReadAccess,
  q: LogQueryInput,
  direction: 'asc' | 'desc'
): string[] {
  const sinceDay = q.since === undefined ? null : dayForTs(q.since)
  const untilDay = q.until === undefined ? null : dayForTs(q.until)
  const cursor = cursorParts(direction === 'asc' ? q.after : q.before)
  return access
    .dayFiles()
    .map((file) => file.day)
    .filter((day) => {
      if (sinceDay && day < sinceDay) return false
      if (untilDay && day > untilDay) return false
      if (cursor && (direction === 'desc' ? day > cursor.day : day < cursor.day)) return false
      return true
    })
    .sort((a, b) => (direction === 'asc' ? a.localeCompare(b) : b.localeCompare(a)))
}

function cursorRow(
  access: LogReadAccess,
  cursor: string | undefined
): { day: string; id: number; tsMs: number } | null {
  const parts = cursorParts(cursor)
  if (!parts) return null
  const db = access.existing(parts.day)
  if (!db) return null
  const row = db.prepare('select ts_ms from logs where id = ?').get(parts.id) as
    { ts_ms: number } | undefined
  return row ? { ...parts, tsMs: row.ts_ms } : null
}

/** Read up to `limit` rows in page order, visiting only as much of the window
 * as that takes. `q` must already carry its `since`/`until` bounds. */
function readOrderedRows<Row>(
  access: LogReadAccess,
  q: LogQueryInput & { since: number; until: number },
  columns: string,
  limit: number
): Array<{ day: string; row: Row }> {
  const direction = q.after ? 'asc' : 'desc'
  const filter = compileFilters(q)
  const source = logSource(q)
  const cursor = cursorRow(access, direction === 'asc' ? q.after : q.before)
  const out: Array<{ day: string; row: Row }> = []
  let sliceMs = FIRST_SCAN_SLICE_MS
  for (const day of relevantDays(access, q, direction)) {
    const db = access.existing(day)
    if (!db) continue
    const clauses = [source.clause, 'ts_ms >= ?', 'ts_ms <= ?']
    const cursorParams: SqlValue[] = []
    let from = Math.max(q.since, dayStartMs(day))
    let to = Math.min(q.until, dayStartMs(day) + DAY_MS - 1)
    if (cursor && day === cursor.day) {
      if (direction === 'asc') {
        clauses.push('(ts_ms > ? or id > ?)')
        from = Math.max(from, cursor.tsMs)
      } else {
        clauses.push('(ts_ms < ? or id < ?)')
        to = Math.min(to, cursor.tsMs)
      }
      cursorParams.push(cursor.tsMs, cursor.id)
    }
    const statement = db.prepare(
      `select ${columns} from ${source.from} where ${clauses.join(' and ')} and ${filter.sql}
        order by ts_ms ${direction}, id ${direction}
        limit ?`
    )
    // An invocation lookup is already a handful of rows, and an ascending
    // read starts at its cursor; neither gains from slicing.
    const sliced = direction === 'desc' && !q.invocationId
    while (to >= from && out.length < limit) {
      const low = sliced ? Math.max(from, to - sliceMs + 1) : from
      const rows = statement.all(
        low,
        to,
        ...cursorParams,
        ...filter.params,
        limit - out.length
      ) as unknown as Row[]
      for (const row of rows) out.push({ day, row })
      to = low - 1
      sliceMs *= SCAN_SLICE_GROWTH
    }
    if (out.length >= limit) break
  }
  return out
}

export function queryLogs(
  access: LogReadAccess,
  input: LogQueryInput,
  policy: LogReadPolicy
): LogPage {
  const q = boundQueryWindow(input, policy.nowMs)
  if (q.matchNone) {
    compileFilters(q)
    return { logs: [], hasMore: false, nextCursor: null }
  }
  const rows = readOrderedRows<RawRow>(access, q, LOG_COLUMNS, q.limit + 1)
  const hasMore = rows.length > q.limit
  const page = rows.slice(0, q.limit).map(({ day, row }) => rowToLog(row, day, policy.clientIpMode))
  return {
    logs: page,
    hasMore,
    nextCursor: !q.after && hasMore && page.length ? page.at(-1)!.id : null,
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
export function scanForExportLogs(
  access: LogReadAccess,
  input: LogExportScanInput,
  policy: LogReadPolicy
): LogExportScanResult {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1) {
    throw new LogWhereError('export scan limit must be a positive integer')
  }
  const since = input.since ?? 0
  const until = input.until ?? policy.nowMs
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
  const days = access
    .dayFiles()
    .map((file) => file.day)
    .filter((day) => day >= sinceDay && day <= untilDay)
    .sort((a, b) => a.localeCompare(b))
  const out: WrittenLogRecord[] = []
  const positions: Record<string, LogExportScanPosition> = {}
  let hasMore = false

  for (const day of days) {
    const db = access.existing(day)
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
        ...rowToLog(row, day, policy.clientIpMode),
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

interface InvocationOrderKey {
  ts: number
  invocationId: string
}

type InvocationCandidate = InvocationOrderKey

interface InvocationDayStream {
  day: string
  position: InvocationOrderKey | null
  exhausted: boolean
  batchSize: number
}

/** SQLite's BINARY text ordering. Invocation streams and cursor comparisons
 * are evaluated inside SQLite, so the JavaScript merge must use the same
 * ordering; locale-aware collation orders common mixed-case ids differently
 * and can make a cursor skip rows. */
function compareSqliteText(a: string, b: string): number {
  if (a === b) return 0
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

/** Newest-first invocation ordering: finish time descending, then invocation
 * id descending as the deterministic cursor tie-break. A positive result means
 * `a` is older than `b` and therefore appears after it in the result list. */
function compareInvocationOrder(a: InvocationOrderKey, b: InvocationOrderKey): number {
  return b.ts - a.ts || compareSqliteText(b.invocationId, a.invocationId)
}

function invocationSummaryOrderKey(row: InvocationSummary): InvocationOrderKey {
  return { ts: row.finishedAtMs, invocationId: row.invocationId }
}

function rankInvocationSummaries(
  rows: InvocationSummary[],
  cursor: InvocationOrderKey | null
): InvocationSummary[] {
  return rows
    .filter((row) => !cursor || compareInvocationOrder(invocationSummaryOrderKey(row), cursor) > 0)
    .sort((a, b) =>
      compareInvocationOrder(invocationSummaryOrderKey(a), invocationSummaryOrderKey(b))
    )
}

function invocationGroupKey(row: InvocationSummary): string {
  return `${row.teamId}:${row.invocationId}`
}

/** Exact cross-day aggregation for one bounded batch of candidate ids. The
 * grouped/window query runs once per day file, never once per invocation, and
 * the id list travels as one JSON array so SQLite's bound-variable limit does
 * not force the batch to be split. */
function aggregateInvocationCandidates(
  access: LogReadAccess,
  days: readonly string[],
  filter: { sql: string; params: SqlValue[] },
  candidateIds: readonly string[]
): Map<string, InvocationSummary> {
  const groups = new Map<string, InvocationSummary>()
  if (!candidateIds.length) return groups
  const outcomeTsByKey = new Map<string, number>()
  const candidateJson = JSON.stringify(candidateIds)
  for (const day of days) {
    const db = access.existing(day)
    if (!db) continue
    const rows = db
      .prepare(
        `with filtered as (
           select id, invocation_id, cell_id, worker_id, team_id, ts_ms, kind, outcome, status,
                  "trigger", method, url, cpu_ms, wall_ms, script_version, client_ip, country, asn,
                  min(ts_ms) over w as started,
                  max(ts_ms) over w as finished,
                  count(*) over w as log_count,
                  sum(case when kind='exception' then 1 else 0 end) over w as exceptions,
                  max(case when kind='outcome' or outcome is not null then ts_ms end) over w as outcome_ts
             from logs indexed by logs_invocation
            where invocation_id in (select value from json_each(?)) and ${filter.sql}
           window w as (partition by invocation_id, cell_id, worker_id, team_id)
         ),
         ranked as (
           select *,
                  row_number() over (
                    partition by invocation_id, cell_id, worker_id, team_id
                    order by case when outcome is not null and ts_ms = outcome_ts then 0 else 1 end,
                             id desc
                  ) as rn
             from filtered
         )
         select * from ranked where rn = 1`
      )
      .all(candidateJson, ...filter.params) as unknown as Array<Record<string, unknown>>
    for (const row of rows) {
      const invocationId = String(row.invocation_id)
      const key = `${row.team_id}:${invocationId}`
      const outcomeTs = row.outcome_ts == null ? null : Number(row.outcome_ts)
      const outcome =
        outcomeTs !== null && row.outcome != null && Number(row.ts_ms) === outcomeTs ? row : null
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
      const currentOutcomeTs = outcome && outcomeTs !== null ? outcomeTs : null
      const existing = groups.get(key)
      if (!existing) {
        groups.set(key, current)
        if (currentOutcomeTs !== null) outcomeTsByKey.set(key, currentOutcomeTs)
      } else {
        existing.startedAtMs = Math.min(existing.startedAtMs, current.startedAtMs)
        existing.finishedAtMs = Math.max(existing.finishedAtMs, current.finishedAtMs)
        existing.logCount += current.logCount
        existing.exceptions += current.exceptions
        if (currentOutcomeTs !== null) {
          const existingOutcomeTs = outcomeTsByKey.get(key)
          if (existingOutcomeTs === undefined || currentOutcomeTs >= existingOutcomeTs) {
            Object.assign(existing, {
              trigger: current.trigger,
              method: current.method,
              url: current.url,
              status: current.status,
              outcome: current.outcome,
              cpuMs: current.cpuMs,
              wallMs: current.wallMs,
              scriptVersion: current.scriptVersion,
              clientIp: current.clientIp,
              country: current.country,
              asn: current.asn,
            })
            outcomeTsByKey.set(key, currentOutcomeTs)
          }
        }
      }
    }
  }
  return groups
}

/** Read the next bounded batch from one day's local invocation stream. The
 * stream is ordered by the finish time visible in this day. `position` is a
 * lexical position in that ordering, initially the global page cursor: a call
 * whose global finish is after the cursor attains that same finish in one day
 * file, so filtering the local streams this way cannot discard a row that
 * belongs on the next page. It can retain already-returned spanning calls as
 * false positives, which is why callers refill below. */
function invocationCandidateBatch(
  db: DatabaseSync,
  source: { from: string; clause: string },
  filter: { sql: string; params: SqlValue[] },
  position: InvocationOrderKey | null,
  limit: number,
  window: { sinceMs: number; newestMs: number }
): InvocationCandidate[] {
  const having = position ? 'having max(ts_ms) < ? or (max(ts_ms) = ? and invocation_id < ?)' : ''
  const positionParams: SqlValue[] = position
    ? [position.ts, position.ts, position.invocationId]
    : []
  const statement = db.prepare(
    `select invocation_id, max(ts_ms) as finished
       from ${source.from}
      where ${source.clause} and ts_ms >= ? and invocation_id is not null and ${filter.sql}
      group by invocation_id, cell_id, worker_id, team_id
      ${having}
      order by finished desc, invocation_id desc
      limit ?`
  )
  // A call that finishes at or after `low` has its newest row there, so the
  // rows from `low` on give the exact finish of every such call, and any call
  // they miss is older than all of them. A full batch is therefore final;
  // a short one widens the range until it reaches the window's start.
  const newest = Math.min(window.newestMs, position?.ts ?? window.newestMs)
  for (let sliceMs = FIRST_SCAN_SLICE_MS; ; sliceMs *= SCAN_SLICE_GROWTH) {
    const low = Math.max(window.sinceMs, newest - sliceMs)
    const rows = statement.all(
      low,
      ...filter.params,
      ...positionParams,
      limit
    ) as unknown as Array<{
      invocation_id: string
      finished: number
    }>
    if (rows.length >= limit || low <= window.sinceMs) {
      return rows.map((row) => ({
        invocationId: String(row.invocation_id),
        ts: Number(row.finished),
      }))
    }
  }
}

export function invocationPageLogs(
  access: LogReadAccess,
  q: LogQueryInput & { cursor?: string },
  policy: LogReadPolicy
): InvocationPage {
  assertAggregationWindow(q, policy.nowMs)
  if (!Number.isSafeInteger(q.limit) || q.limit < 1 || q.limit > MAX_INVOCATION_PAGE_LIMIT) {
    throw new LogWhereError(`limit must be an integer between 1 and ${MAX_INVOCATION_PAGE_LIMIT}`)
  }
  let cursor: InvocationOrderKey | null = null
  if (q.cursor) {
    const sep = q.cursor.indexOf(':')
    const ts = sep > 0 ? Number(q.cursor.slice(0, sep)) : Number.NaN
    const invocationId = sep > 0 ? q.cursor.slice(sep + 1) : ''
    if (!Number.isSafeInteger(ts) || !invocationId)
      throw new LogWhereError('Invalid invocation cursor')
    cursor = { ts, invocationId }
  }
  const filter = compileFilters({ ...q, invocationId: undefined })
  const source = logSource({ ...q, invocationId: undefined })
  const direction: 'asc' | 'desc' = 'desc'
  const days = relevantDays(access, { ...q, before: undefined, after: undefined }, direction)
  const targetCount = q.limit + 1

  // Candidate discovery walks each day file in bounded batches. A fixed
  // per-day `limit + 1` selection is not sufficient: rows of a spanning call
  // in an older day can survive that day's local cursor comparison even after
  // the call's later cross-day finish has already been returned, occupying
  // every candidate slot and hiding older calls. Refilling must still be
  // bounded, so each round reads at most one batch per day, aggregates that
  // batch exactly with one query per day, and retains only the current best
  // `targetCount` exact summaries. An exact summary outside that set already
  // has `targetCount` exact rows ahead of it and can never re-enter the page
  // window as more candidates are discovered.
  // The first read stays at the page size: in the common no-refill case it
  // is already enough. Once a stream has to be refilled, widen its following
  // batches so a tiny page does not cause one full scan for every false
  // positive left behind by already-returned spanning calls.
  const refillBatchSize = Math.max(targetCount, MIN_INVOCATION_CANDIDATE_BATCH)
  const streams: InvocationDayStream[] = days.map((day) => ({
    day,
    position: cursor,
    exhausted: false,
    batchSize: targetCount,
  }))
  const exactGroups = new Map<string, InvocationSummary>()

  for (;;) {
    const ranked = rankInvocationSummaries([...exactGroups.values()], cursor).slice(0, targetCount)
    const boundary = ranked.length === targetCount ? ranked[targetCount - 1]! : null
    const boundaryKey = boundary ? invocationSummaryOrderKey(boundary) : null
    const refill = streams.filter((stream) => {
      if (stream.exhausted) return false
      if (!boundaryKey || !stream.position) return true
      // Once a stream has advanced to (or beyond) the current boundary, every
      // local invocation that could sort ahead of that boundary has been
      // offered to exact aggregation. Otherwise it may still hide one.
      return compareInvocationOrder(stream.position, boundaryKey) < 0
    })
    if (!refill.length) break

    const batchIds = new Set<string>()
    for (const stream of refill) {
      const db = access.existing(stream.day)
      if (!db) {
        stream.exhausted = true
        continue
      }
      const rows = invocationCandidateBatch(db, source, filter, stream.position, stream.batchSize, {
        sinceMs: Math.max(q.since ?? 0, dayStartMs(stream.day)),
        newestMs: Math.min(q.until ?? policy.nowMs, dayStartMs(stream.day) + DAY_MS - 1),
      })
      if (rows.length < stream.batchSize) stream.exhausted = true
      stream.batchSize = refillBatchSize
      if (rows.length) stream.position = rows.at(-1)!
      for (const row of rows) batchIds.add(row.invocationId)
    }

    const knownIds = new Set([...exactGroups.values()].map((row) => row.invocationId))
    const newIds = [...batchIds].filter((invocationId) => !knownIds.has(invocationId))
    if (!newIds.length) continue
    const aggregated = aggregateInvocationCandidates(access, days, filter, newIds)
    for (const [key, row] of aggregated) exactGroups.set(key, row)

    const keep = rankInvocationSummaries([...exactGroups.values()], cursor).slice(0, targetCount)
    exactGroups.clear()
    for (const row of keep) exactGroups.set(invocationGroupKey(row), row)
  }

  const sorted = rankInvocationSummaries([...exactGroups.values()], cursor)
  const slice = sorted.slice(0, targetCount)
  const page = slice.slice(0, q.limit)
  const last = page.at(-1)
  return {
    invocations: page,
    hasMore: slice.length > q.limit,
    nextCursor: slice.length > q.limit && last ? `${last.finishedAtMs}:${last.invocationId}` : null,
  }
}

export function invocationRecordsLogs(
  access: LogReadAccess,
  invocationId: string,
  q: Omit<LogQueryInput, 'invocationId' | 'limit'> & { limit?: number },
  policy: LogReadPolicy
) {
  // An id lookup carries no time range of its own. Look back as far as the
  // invocations list can reach (MAX_AGGREGATION_WINDOW_MS), not the 24-hour
  // page default, so an invocation opened from a 7-day list still resolves.
  const until = q.until ?? policy.nowMs
  return queryLogs(
    access,
    {
      ...q,
      until,
      since: q.since ?? until - MAX_AGGREGATION_WINDOW_MS,
      invocationId,
      limit: q.limit ?? 1000,
      after: undefined,
      before: undefined,
    },
    policy
  ).logs.sort((a, b) => a.tsMs - b.tsMs || a.rowId - b.rowId)
}

export function statsLogs(
  access: LogReadAccess,
  q: LogQueryInput,
  opts: { intervalMs: number; groupBy: string },
  policy: LogReadPolicy
): LogStatsBucket[] {
  if (
    !Number.isSafeInteger(opts.intervalMs) ||
    opts.intervalMs < 1000 ||
    opts.intervalMs > DAY_MS
  ) {
    throw new LogWhereError('interval must be an integer between 1000 and 86400000')
  }
  assertAggregationWindow(q, policy.nowMs)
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
  const days = relevantDays(access, { ...q, before: undefined, after: undefined }, 'asc')
  for (const day of days) {
    const db = access.existing(day)
    if (!db) continue
    // Counting a whole day of every team reads every row anyway; following
    // an index to each of them is slower than one sequential pass.
    const wholeDay =
      !q.teamIds?.length &&
      !q.workerIds?.length &&
      !q.invocationId &&
      (q.since ?? 0) <= dayStartMs(day) &&
      (q.until ?? policy.nowMs) >= Math.min(policy.nowMs, dayStartMs(day) + DAY_MS - 1)
    const source = wholeDay ? { from: 'logs not indexed', clause: '1=1' } : logSource(q)
    const rows = db
      .prepare(
        `select ts_ms - (ts_ms % ?) as bucket, coalesce(cast(${expr.sql} as text), '_null') as grp,
                level, count(*) as count
           from ${source.from} where ${source.clause} and ${filter.sql}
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

export function fieldKeysLogs(
  access: LogReadAccess,
  q: Omit<LogQueryInput, 'limit'> & { hours: number; sample?: number },
  policy: LogReadPolicy
): string[] {
  const sample = Math.max(1, Math.min(q.sample ?? 10_000, 10_000))
  const now = policy.nowMs
  const since = q.since ?? now - q.hours * 60 * 60 * 1000
  // Pin `until` to the same clock reading as `since`: the default window is
  // derived from it, and two separate `now()` calls would push a maximum
  // `hours` look-back past the query window bound.
  const window = boundQueryWindow({ ...q, since, until: q.until ?? now, limit: sample }, now)
  if (q.matchNone) return []
  // Only the field names matter, so read that one column instead of building
  // up to 10,000 complete records.
  const rows = readOrderedRows<Pick<RawRow, 'fields'>>(access, window, 'fields', sample)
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
  for (const { row } of rows) walk(parseJsonObject(row.fields), '', 1)
  return [...keys].sort()
}

/** Delete every stored row of one team across all day files. Teams are
 * lifecycle boundaries: a deleted team's logs must not survive to be
 * re-attached to a recreated team id, so team deletion calls this after
 * the postgres purge. Returns the number of rows removed. */
export function deleteTeamRowsLogs(access: LogReadAccess, teamId: string): number {
  let removed = 0
  for (const file of access.dayFiles()) {
    const db = access.existing(file.day)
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
 * would otherwise reattach to a same-named recreation. `throughMs` keeps rows
 * logged after that instant, so a late retry never touches the logs of a
 * worker recreated since. Returns the number of rows removed. */
export function deleteWorkerRowsLogs(
  access: LogReadAccess,
  cellId: string,
  workerId: string,
  throughMs: number = Number.MAX_SAFE_INTEGER
): number {
  let removed = 0
  let firstError: unknown
  for (const file of access.dayFiles()) {
    try {
      const db = access.existing(file.day)
      if (!db) continue
      db.exec('begin immediate')
      try {
        db.prepare(
          `delete from log_export_order
            where log_id in (
              select id from logs where cell_id = ? and worker_id = ? and ts_ms <= ?)`
        ).run(cellId, workerId, throughMs)
        const result = db
          .prepare('delete from logs where cell_id = ? and worker_id = ? and ts_ms <= ?')
          .run(cellId, workerId, throughMs)
        removed += Number(result.changes)
        db.exec('commit')
      } catch (error) {
        try {
          db.exec('rollback')
        } catch {
          // ignore: the original delete error is the one reported below
        }
        throw error
      }
    } catch (error) {
      // One locked or corrupt day file must not leave the dead worker's rows
      // in every later day file; keep attempting the remaining files and
      // rethrow the first failure once every day has been tried.
      // ignore: rethrown after the loop
      firstError ??= error
    }
  }
  if (firstError !== undefined) throw firstError
  return removed
}
