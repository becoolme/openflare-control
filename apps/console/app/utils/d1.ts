/** Helpers shared by the D1 detail page and its components. */
import {
  ConsoleApiError,
  OpOutcomeUnknownError,
  consoleApi,
  waitForOp,
} from '../composables/useConsoleApi'
import type { InterpolationParams } from '../composables/useI18n'

type Translate = (key: string, params?: InterpolationParams) => string

export type D1Row = Record<string, unknown>

/** One statement's result inside a D1 query op envelope. */
export interface D1Statement {
  rows: D1Row[]
  meta: Record<string, unknown> | null
}

/** Result of a query op as the console sees it. `id` is the submitted plane
 *  op id when known; `outcomeUnknown` marks a submit/poll failure where the
 *  plane may still execute the statement — a retry must reuse the same
 *  idempotency key (or follow `id`) instead of sending the write again. */
export interface D1OpResult {
  status: string
  id?: string
  result?: unknown
  error?: string | null
  outcomeUnknown?: boolean
  expiresAt?: string | null
}

const isStatement = (s: unknown): boolean =>
  s !== null &&
  typeof s === 'object' &&
  Array.isArray((s as { results?: unknown }).results) &&
  ('meta' in (s as object) || 'success' in (s as object))

/**
 * D1 ops return a multi-statement envelope: `result.results` holds one
 * `{ meta, results, success }` per statement. Flat `{ rows | results, meta }`
 * shapes are tolerated for forward/backward compat (one statement).
 */
export function unwrapD1Statements(result: unknown): D1Statement[] {
  const r = result as { results?: unknown; rows?: D1Row[]; meta?: Record<string, unknown> } | null
  const outer = r?.results ?? r?.rows
  if (Array.isArray(outer) && outer.length > 0 && outer.every(isStatement)) {
    return (outer as { results: D1Row[]; meta?: Record<string, unknown> }[]).map((s) => ({
      rows: s.results,
      meta: s.meta ?? null,
    }))
  }
  return [{ rows: (outer as D1Row[] | undefined) ?? [], meta: r?.meta ?? null }]
}

/** Quote an SQLite identifier: `a"b` → `"a""b"`. */
export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`

/** Quote an SQLite string literal: `it's` → `'it''s'`. */
export const quoteText = (s: string): string => `'${s.replace(/'/g, "''")}'`

/** Ordered union of keys across the first rows of a result. */
export function columnsOf(rows: D1Row[], sample = 50): string[] {
  const cols: string[] = []
  for (const row of rows.slice(0, sample))
    for (const k of Object.keys(row)) if (!cols.includes(k)) cols.push(k)
  return cols
}

/** Display text for one result cell. */
export function cellText(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}

/** A formula marker after any leading whitespace or control characters: a
 *  spreadsheet trims that padding before it decides whether to evaluate a
 *  cell, so `  =1+1` is still a formula. */
const FORMULA_MARKER = /^[\s\p{Cc}]*[=+\-@]/u
/** A cell that starts with a non-whitespace control character is unsafe on
 *  its own, even without a formula marker behind it. */
const LEADING_CONTROL = /^(?!\s)\p{Cc}/u

/** RFC 4180 quoting plus a spreadsheet formula-injection guard: a cell whose
 *  first meaningful character is `= + - @`, or which starts with a control
 *  character, is prefixed with `'` so Excel/Sheets keep it as text. */
export function csvCell(value: unknown): string {
  let text =
    value === null || value === undefined
      ? ''
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value)
  if (FORMULA_MARKER.test(text) || LEADING_CONTROL.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** RFC 4180 CSV; NULL becomes an empty field, objects are JSON-encoded. */
export function toCsv(rows: D1Row[], cols = columnsOf(rows, rows.length)): string {
  return (
    [
      cols.map((c) => csvCell(c)).join(','),
      ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(',')),
    ].join('\r\n') + '\r\n'
  )
}

/** One-line summary of a statement's meta: `1 row · 0 changes · 1 read · 3 ms`. */
export function statementSummary(s: D1Statement, translate?: Translate): string {
  const rowCount = s.rows.length
  const n = translate
    ? translate(rowCount === 1 ? 'd1db.summary.rowOne' : 'd1db.summary.rowMany', {
        count: rowCount,
      })
    : `${rowCount} row${rowCount === 1 ? '' : 's'}`
  const m = s.meta
  if (!m) return n
  const duration = (m.duration ?? m.duration_ms) as number | undefined
  if (!translate) {
    return `${n} · ${(m.changes ?? 0) as number} changes · ${(m.rows_read ?? '—') as number | string} read${duration !== undefined ? ` · ${Math.round(duration)} ms` : ''}`
  }
  const changeCount = (m.changes ?? 0) as number
  const changes = translate(
    changeCount === 1 ? 'd1db.summary.changeOne' : 'd1db.summary.changeMany',
    { count: changeCount }
  )
  const read = translate('d1db.summary.rowsRead', {
    count: (m.rows_read ?? '—') as number | string,
  })
  return duration !== undefined
    ? translate('d1db.statementSummaryDuration', {
        rows: n,
        changes,
        read,
        duration: Math.round(duration),
      })
    : translate('d1db.statementSummary', { rows: n, changes, read })
}

/** Trigger a browser download of text content. */
export function downloadText(filename: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  // revoking synchronously can cancel the download in some browsers
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export interface D1QueryOptions {
  /** Bound parameters, in statement order. Values are never interpolated. */
  params?: unknown[]
  timeoutMs?: number
  /** Client idempotency key: resending the same statement with the same key
   *  replays the original op instead of executing a write twice. Callers
   *  keep the key for one submission intent and only mint a fresh one once
   *  that intent reaches a known terminal state. */
  idempotencyKey?: string
}

/** Submit one query op and wait for it. A still-PENDING op comes back as
 *  `{status:'PENDING', id}` (submitted, not failed — follow it with
 *  {@link followD1Op}); a poll that cannot confirm the outcome comes back
 *  PENDING with `outcomeUnknown` and the op id. Only a submit the plane
 *  refused outright (or a terminal FAILED/EXPIRED op) is FAILED. */
export async function runD1Query(
  cell: string,
  databaseId: string,
  sql: string,
  options: D1QueryOptions = {}
): Promise<D1OpResult> {
  let submittedId: string | undefined
  try {
    const submitted = await consoleApi<{ opId: string }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/d1/databases/${encodeURIComponent(databaseId)}/query`,
      {
        method: 'POST',
        body: {
          sql,
          params: options.params ?? [],
          ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        },
      }
    )
    submittedId = submitted.opId
    const op = await waitForOp(cell, submitted.opId, options.timeoutMs ?? 15_000)
    return { ...op, id: op.id ?? submitted.opId }
  } catch (e) {
    if (e instanceof OpOutcomeUnknownError) {
      return { status: 'PENDING', id: e.opId, outcomeUnknown: true }
    }
    return {
      status: 'FAILED',
      id: submittedId,
      outcomeUnknown: submittedId !== undefined,
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

export interface FollowD1OpOptions {
  /** Stop following (component gone / superseded by a newer submission). */
  isAborted?: () => boolean
  /** Bound the follow by the op deadline plus this grace (default 5 min);
   *  past it the last PENDING result is returned unresolved. */
  expiresAt?: string | null
  graceMs?: number
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/** Follow a submitted D1 op to its terminal state without user action.
 *  Transient poll failures are already retried inside `waitForOp`; an
 *  unknown-outcome round just starts another one. Resolves null when
 *  aborted. The loop is bounded by the op expiry (plus grace): a delivered
 *  op whose ack never lands returns its last PENDING state instead of
 *  polling forever. */
export async function followD1Op(
  cell: string,
  opId: string,
  options: FollowD1OpOptions = {}
): Promise<D1OpResult | null> {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const deadline =
    options.expiresAt != null
      ? new Date(options.expiresAt).getTime() + (options.graceMs ?? 5 * 60_000)
      : null
  for (;;) {
    if (options.isAborted?.()) return null
    try {
      const op = await waitForOp(cell, opId, 30_000)
      const result: D1OpResult = { ...op, id: op.id ?? opId }
      if (result.status !== 'PENDING') return result
      if (deadline !== null && now() > deadline) return result
    } catch (e) {
      if (e instanceof OpOutcomeUnknownError) {
        if (deadline !== null && now() > deadline)
          return { status: 'PENDING', id: opId, outcomeUnknown: true }
        await sleep(1_000)
        continue
      }
      return {
        status: 'FAILED',
        id: opId,
        error: e instanceof Error ? e.message : String(e),
      }
    }
    await sleep(250)
  }
}

/** Client idempotency key for one D1 submission intent. */
export function newD1SubmissionKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `d1-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** Human message for a query op that did not finish DONE. */
export function opFailure(op: D1OpResult, translate?: Translate): string {
  if (op.outcomeUnknown) {
    return (
      translate?.('d1db.opOutcomeUnknown', { opId: op.id ?? '' }) ??
      `submitted but the outcome is unknown (op ${op.id ?? '?'}) — do not resend; check the operation before retrying`
    )
  }
  if (op.status === 'PENDING') {
    return (
      translate?.('d1db.opPending') ??
      'query op is still PENDING — no cell is connected to execute it'
    )
  }
  if (op.status === 'EXPIRED') {
    return (
      op.error ??
      translate?.('d1db.opExpired') ??
      'query op EXPIRED before the cell received it — nothing was executed; resend to retry'
    )
  }
  return (
    op.error ?? (translate ? translate('d1db.opStatus', { status: op.status }) : `op ${op.status}`)
  )
}

/** True for the plane's 409 `OF_D1_OPS_PENDING`: a D1 write op (migrations,
 *  promote, time travel) was refused because another op is still pending on
 *  the database. Nothing was enqueued. */
export function isD1OpsPending(e: unknown): boolean {
  return e instanceof ConsoleApiError && e.status === 409 && e.serverMessage === 'OF_D1_OPS_PENDING'
}

export interface D1OpsPendingRetry {
  /** Give up and rethrow after this long (default 15 s). */
  timeoutMs?: number
  /** Pause between submissions (default 500 ms). */
  intervalMs?: number
  /** Called before each wait, e.g. to tell the user what is happening. */
  onWait?: () => void
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/**
 * Submit a D1 write op, resubmitting while the plane answers 409
 * `OF_D1_OPS_PENDING`. Only use it for idempotent submissions: the refused
 * request enqueued nothing, so sending it again cannot apply anything twice.
 * The usual cause is the detail page's own schema query, fired on load and
 * still pending when the user acts. Any other error, or a database that stays
 * busy past `timeoutMs`, is rethrown unchanged.
 */
export async function retryWhileD1OpsPending<T>(
  submit: () => Promise<T>,
  options: D1OpsPendingRetry = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const intervalMs = options.intervalMs ?? 500
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const deadline = now() + timeoutMs
  for (;;) {
    try {
      return await submit()
    } catch (e) {
      if (!isD1OpsPending(e) || now() + intervalMs > deadline) throw e
      options.onWait?.()
      await sleep(intervalMs)
    }
  }
}
