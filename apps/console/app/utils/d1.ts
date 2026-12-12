/** Helpers shared by the D1 detail page and its components. */
import { consoleApi, waitForOp } from '../composables/useConsoleApi'

export type D1Row = Record<string, unknown>

/** One statement's result inside a D1 query op envelope. */
export interface D1Statement {
  rows: D1Row[]
  meta: Record<string, unknown> | null
}

/** Result of a query op as the console sees it. */
export interface D1OpResult {
  status: string
  result?: unknown
  error?: string | null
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
export function statementSummary(s: D1Statement): string {
  const n = `${s.rows.length} row${s.rows.length === 1 ? '' : 's'}`
  const m = s.meta
  if (!m) return n
  const duration = (m.duration ?? m.duration_ms) as number | undefined
  return `${n} · ${(m.changes ?? 0) as number} changes · ${(m.rows_read ?? '—') as number | string} read${duration !== undefined ? ` · ${Math.round(duration)} ms` : ''}`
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
}

/** Submit one query op and wait for it; transport errors surface as a FAILED result. */
export async function runD1Query(
  cell: string,
  databaseId: string,
  sql: string,
  options: D1QueryOptions = {}
): Promise<D1OpResult> {
  try {
    const submitted = await consoleApi<{ opId: string }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/d1/databases/${encodeURIComponent(databaseId)}/query`,
      { method: 'POST', body: { sql, params: options.params ?? [] } }
    )
    return await waitForOp(cell, submitted.opId, options.timeoutMs ?? 15_000)
  } catch (e) {
    return { status: 'FAILED', error: e instanceof Error ? e.message : String(e) }
  }
}

/** Human message for a query op that did not finish DONE. */
export function opFailure(op: D1OpResult): string {
  return op.status === 'PENDING'
    ? 'query op is still PENDING — no cell is connected to execute it'
    : (op.error ?? `op ${op.status}`)
}
