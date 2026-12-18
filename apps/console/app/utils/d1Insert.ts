/**
 * Pure statement-building and paste-parsing helpers for the D1 "Add data" tab.
 *
 * The UI never concatenates values into SQL: every write is one parameterized
 * statement sent through `runD1Query`. Identifiers still go through
 * `quoteIdent`; literals are only generated for the explicit "Copy as SQL"
 * action, which must produce a statement the SQL editor can run.
 *
 * A D1 request is executed inside one SQLite transaction. The runtime rejects
 * parameters on a multi-statement request ("multi-statement SQL cannot use
 * parameters"), so a batch is split into one parameterized INSERT per request.
 * That keeps every request atomic; a later failure leaves the earlier requests
 * committed, and the caller reports the exact committed row count.
 */
import { quoteIdent, quoteText } from './d1'

/** A column as returned by `PRAGMA table_info`. */
export interface D1Column {
  cid: number
  name: string
  type: string
  notnull: number
  dflt_value: unknown
  pk: number
}

/** How one field of an insert row is supplied. */
export type FieldMode = 'value' | 'null' | 'default'

/** One editable field: the column name, its state and the raw input text. */
export interface InsertField {
  column: string
  mode: FieldMode
  value: string
}

/** A value accepted by the parameter list of a D1 query. */
export type InsertValue = string | number | number[] | null

export interface InsertStatement {
  sql: string
  params: unknown[]
  /** How many rows this single statement inserts. */
  rows: number
}

export type InputKind = 'integer' | 'number' | 'text' | 'blob'

const upperType = (type: string) => type.toUpperCase()

/** SQLite type affinity, as the insert form needs to render inputs. */
export function inputKind(column: Pick<D1Column, 'type'>): InputKind {
  const t = upperType(column.type ?? '')
  if (t.includes('INT')) return 'integer'
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 'number'
  if (t.includes('BLOB')) return 'blob'
  // NUMERIC, BOOLEAN, DECIMAL and unknown/empty declared types are text:
  // SQLite accepts text there and we must not reject a legal value early.
  return 'text'
}

/** An INTEGER PRIMARY KEY is the rowid alias and is assigned automatically. */
export function isAutoKey(column: D1Column): boolean {
  return column.pk > 0 && inputKind(column) === 'integer'
}

/** True when SQLite will apply `DEFAULT` (or rowid) for an omitted column. */
export function hasDefault(column: D1Column): boolean {
  return (
    isAutoKey(column) ||
    (column.dflt_value !== null && column.dflt_value !== undefined && column.dflt_value !== 'NULL')
  )
}

/** Fresh form state: integer primary keys start omitted, everything else empty. */
export function initialInsertFields(columns: D1Column[]): InsertField[] {
  return columns.map((c) => ({
    column: c.name,
    mode: isAutoKey(c) ? 'default' : 'value',
    value: '',
  }))
}

/** Keep every field's mode (value/NULL/default) but drop the entered text. */
export function clearInsertValues(fields: InsertField[]): InsertField[] {
  return fields.map((f) => ({ ...f, value: '' }))
}

const fail = (message: string): never => {
  throw new Error(message)
}

/** Hex (`0x…` or bare even-length hex) or base64 (everything else) to bytes. */
export function blobBytes(raw: string): number[] {
  const text = raw.trim()
  if (!text) return []
  const hex = text.startsWith('0x') || text.startsWith('0X') ? text.slice(2) : null
  if (hex !== null || /^[0-9a-fA-F\s]+$/.test(text)) {
    const digits = (hex ?? text).replace(/\s+/g, '')
    if (digits.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(digits)) {
      const out: number[] = []
      for (let i = 0; i < digits.length; i += 2) out.push(parseInt(digits.slice(i, i + 2), 16))
      return out
    }
    if (hex !== null) fail('not valid hex bytes')
  }
  const compact = text.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
    fail('not valid base64 bytes')
  }
  try {
    const decoded = atob(compact)
    return Array.from(decoded, (ch) => ch.charCodeAt(0))
  } catch {
    return fail('not valid base64 bytes')
  }
}

/** Parse one field into a D1 parameter value. `default` means "omit". */
export function parseFieldValue(
  column: D1Column,
  field: InsertField
): { value: InsertValue | undefined; error: string | null } {
  if (field.mode === 'default') return { value: undefined, error: null }
  if (field.mode === 'null') {
    return column.notnull && !isAutoKey(column)
      ? { value: undefined, error: 'this column is NOT NULL' }
      : { value: null, error: null }
  }
  const kind = inputKind(column)
  const raw = field.value
  if (kind === 'text') return { value: raw, error: null }
  if (kind === 'blob') {
    try {
      return { value: blobBytes(raw), error: null }
    } catch (e) {
      return { value: undefined, error: e instanceof Error ? e.message : 'invalid bytes' }
    }
  }
  const text = raw.trim()
  if (!text) return { value: undefined, error: 'enter a value or choose Default' }
  if (kind === 'integer') {
    if (!/^[+-]?\d+$/.test(text)) return { value: undefined, error: 'not an integer' }
    const n = Number(text)
    if (!Number.isSafeInteger(n)) return { value: undefined, error: 'integer is out of range' }
    return { value: n, error: null }
  }
  const n = Number(text)
  if (!Number.isFinite(n)) return { value: undefined, error: 'not a number' }
  return { value: n, error: null }
}

/**
 * Client-side validation for one row. Returns a message per column name; an
 * empty object means the row can be inserted.
 */
export function validateInsertRow(
  columns: D1Column[],
  fields: InsertField[]
): Record<string, string> {
  const errors: Record<string, string> = {}
  const byName = new Map(fields.map((f) => [f.column, f]))
  for (const column of columns) {
    const field = byName.get(column.name) ?? { column: column.name, mode: 'default', value: '' }
    if (field.mode === 'default' && column.notnull && !hasDefault(column)) {
      errors[column.name] = 'NOT NULL column has no default; enter a value'
      continue
    }
    const parsed = parseFieldValue(column, field)
    if (parsed.error) errors[column.name] = parsed.error
  }
  return errors
}

interface RowParts {
  columns: string[]
  params: unknown[]
}

function rowParts(columns: D1Column[], fields: InsertField[]): RowParts {
  const byName = new Map(fields.map((f) => [f.column, f]))
  const names: string[] = []
  const params: unknown[] = []
  for (const column of columns) {
    const field = byName.get(column.name) ?? { column: column.name, mode: 'default', value: '' }
    const parsed = parseFieldValue(column, field)
    if (parsed.error) throw new Error(`${column.name}: ${parsed.error}`)
    if (field.mode === 'default') continue
    if (parsed.value === undefined) continue
    names.push(column.name)
    params.push(parsed.value)
  }
  return { columns: names, params }
}

/** One-row INSERT. Falls back to `DEFAULT VALUES` when every field is omitted. */
export function buildInsertStatement(
  table: string,
  columns: D1Column[],
  fields: InsertField[]
): { sql: string; params: unknown[] } {
  const parts = rowParts(columns, fields)
  if (parts.columns.length === 0) {
    return { sql: `INSERT INTO ${quoteIdent(table)} DEFAULT VALUES`, params: [] }
  }
  return {
    sql: `INSERT INTO ${quoteIdent(table)} (${parts.columns.map(quoteIdent).join(', ')}) VALUES (${parts.columns.map(() => '?').join(', ')})`,
    params: parts.params,
  }
}

/**
 * Split rows into atomic requests. Adjacent rows with the same included
 * columns become one multi-values INSERT; a request never carries more than
 * `maxParams` parameters (the plane's limit). Row order is preserved.
 */
export function buildInsertStatements(
  table: string,
  columns: D1Column[],
  rows: InsertField[][],
  maxParams = 100
): InsertStatement[] {
  if (maxParams < 1) throw new Error('parameter limit must be positive')
  const out: InsertStatement[] = []
  let pending: { signature: string; names: string[]; params: unknown[]; rows: number } | null = null
  const flush = () => {
    if (!pending) return
    const names = pending.names.map(quoteIdent).join(', ')
    out.push({
      sql: `INSERT INTO ${quoteIdent(table)} (${names}) VALUES ${Array.from(
        { length: pending.rows },
        () => `(${pending!.names.map(() => '?').join(', ')})`
      ).join(', ')}`,
      params: pending.params,
      rows: pending.rows,
    })
    pending = null
  }
  for (const fields of rows) {
    const parts = rowParts(columns, fields)
    if (parts.columns.length === 0) {
      flush()
      out.push({ sql: `INSERT INTO ${quoteIdent(table)} DEFAULT VALUES`, params: [], rows: 1 })
      continue
    }
    if (parts.params.length > maxParams) {
      throw new Error(
        `one row needs ${parts.params.length} parameters, above the ${maxParams}-parameter limit`
      )
    }
    const signature = parts.columns.join('\u0000')
    if (
      pending &&
      (pending.signature !== signature || pending.params.length + parts.params.length > maxParams)
    ) {
      flush()
    }
    if (!pending) pending = { signature, names: parts.columns, params: [], rows: 0 }
    pending.params.push(...parts.params)
    pending.rows += 1
  }
  flush()
  return out
}

function literal(value: InsertValue): string {
  if (value === null) return 'NULL'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  if (Array.isArray(value)) {
    return `X'${value.map((b) => b.toString(16).padStart(2, '0')).join('')}'`
  }
  return quoteText(value)
}

/**
 * `Copy as SQL`: literal INSERT statements for the current rows. Only this
 * path formats values into SQL; it is never sent to the database.
 */
export function copyRowsAsSql(table: string, columns: D1Column[], rows: InsertField[][]): string {
  const statements: string[] = []
  let pending: { names: string[]; tuples: string[] } | null = null
  const flush = () => {
    if (!pending) return
    statements.push(
      `INSERT INTO ${quoteIdent(table)} (${pending.names.map(quoteIdent).join(', ')}) VALUES ${pending.tuples.join(', ')};`
    )
    pending = null
  }
  for (const fields of rows) {
    const byName = new Map(fields.map((f) => [f.column, f]))
    const names: string[] = []
    const values: string[] = []
    for (const column of columns) {
      const field = byName.get(column.name) ?? { column: column.name, mode: 'default', value: '' }
      const parsed = parseFieldValue(column, field)
      if (parsed.error) throw new Error(`${column.name}: ${parsed.error}`)
      if (field.mode === 'default' || parsed.value === undefined) continue
      names.push(column.name)
      values.push(literal(parsed.value))
    }
    if (names.length === 0) {
      flush()
      statements.push(`INSERT INTO ${quoteIdent(table)} DEFAULT VALUES;`)
      continue
    }
    const signature = names.join('\u0000')
    if (pending && pending.names.join('\u0000') !== signature) flush()
    if (!pending) pending = { names, tuples: [] }
    pending.tuples.push(`(${values.join(', ')})`)
  }
  flush()
  return statements.join('\n')
}

/** RFC 4180 CSV rows (quoted fields, embedded commas/quotes/newlines). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let started = false
  let i = 0
  const pushRow = () => {
    row.push(field)
    // A completely empty line is not a row.
    if (!(row.length === 1 && row[0] === '')) rows.push(row)
    row = []
    field = ''
    started = false
  }
  while (i < text.length) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        quoted = false
        i += 1
        continue
      }
      field += ch
      i += 1
      continue
    }
    if (ch === '"' && !started) {
      quoted = true
      started = true
      i += 1
      continue
    }
    if (ch === ',') {
      row.push(field)
      field = ''
      started = false
      i += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      pushRow()
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      i += 1
      continue
    }
    field += ch
    started = true
    i += 1
  }
  if (quoted) throw new Error('unterminated quoted CSV field')
  if (field !== '' || row.length > 0) pushRow()
  return rows
}

export interface PastedRows {
  format: 'csv' | 'json'
  headers: string[]
  rows: Record<string, unknown>[]
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/** Parse a CSV grid (first row is the header) or a JSON array of objects. */
export function parsePastedRows(source: string): PastedRows {
  const text = source.replace(/^\uFEFF/, '').trim()
  if (!text) throw new Error('paste is empty')
  if (text.startsWith('[') || text.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      throw new Error(`invalid JSON: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
    }
    const items = Array.isArray(parsed) ? parsed : [parsed]
    if (items.length === 0) throw new Error('the JSON array is empty')
    const rows: Record<string, unknown>[] = []
    const headers: string[] = []
    for (const item of items) {
      if (!isPlainObject(item)) throw new Error('every JSON row must be an object')
      const row: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(item)) {
        if (!headers.includes(key)) headers.push(key)
        row[key] = value
      }
      rows.push(row)
    }
    if (headers.length === 0) throw new Error('the JSON rows have no columns')
    return { format: 'json', headers, rows }
  }
  const csv = parseCsv(text)
  if (csv.length === 0) throw new Error('paste is empty')
  const headers = csv[0]!.map((h) => h.trim())
  if (headers.length === 0 || headers.every((h) => h === '')) {
    throw new Error('CSV needs a header row')
  }
  if (new Set(headers).size !== headers.length) throw new Error('CSV header has duplicate names')
  const rows = csv.slice(1).map((fields, i) => {
    if (fields.length > headers.length) {
      throw new Error(
        `CSV row ${i + 1} has ${fields.length} fields but the header has ${headers.length}`
      )
    }
    const row: Record<string, unknown> = {}
    headers.forEach((header, j) => {
      if (j < fields.length) row[header] = fields[j]
    })
    return row
  })
  return { format: 'csv', headers, rows }
}

const columnByName = (columns: D1Column[], name: string): D1Column | undefined =>
  columns.find((c) => c.name === name) ??
  columns.find((c) => c.name.toLowerCase() === name.toLowerCase())

/** JSON/CSV values may be strings, numbers, arrays (BLOB) or null. */
function rawToFieldValue(column: D1Column, raw: unknown): { mode: FieldMode; value: string } {
  if (raw === null || raw === undefined) return { mode: 'null', value: '' }
  if (typeof raw === 'number') {
    return { mode: 'value', value: Number.isFinite(raw) ? String(raw) : '' }
  }
  if (typeof raw === 'boolean') {
    throw new Error(`column ${column.name}: booleans are not supported, use 0 or 1`)
  }
  if (Array.isArray(raw)) {
    if (inputKind(column) !== 'blob') {
      throw new Error(`column ${column.name}: only BLOB columns accept JSON arrays`)
    }
    if (!raw.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) {
      throw new Error(`column ${column.name}: BLOB arrays must contain bytes 0-255`)
    }
    return {
      mode: 'value',
      value: `0x${raw.map((b) => (b as number).toString(16).padStart(2, '0')).join('')}`,
    }
  }
  if (typeof raw !== 'string') {
    throw new Error(`column ${column.name}: objects are not supported`)
  }
  const kind = inputKind(column)
  if (raw === '' && kind !== 'text' && kind !== 'blob') return { mode: 'default', value: '' }
  return { mode: 'value', value: raw }
}

/**
 * Map pasted rows onto table columns. Unknown headers/keys are an error (a
 * typo must not silently become a default); a missing key is omitted.
 */
export function fieldsFromPastedRows(columns: D1Column[], pasted: PastedRows): InsertField[][] {
  const mapping = new Map<string, D1Column>()
  for (const header of pasted.headers) {
    const column = columnByName(columns, header)
    if (!column) throw new Error(`unknown column "${header}"`)
    if ([...mapping.values()].includes(column)) {
      throw new Error(`column ${column.name} is mapped more than once`)
    }
    mapping.set(header, column)
  }
  return pasted.rows.map((row) => {
    const fields = initialInsertFields(columns).map((f) => ({ ...f, mode: 'default' as FieldMode }))
    for (const [header, column] of mapping) {
      if (!(header in row)) continue
      const field = fields.find((f) => f.column === column.name)!
      Object.assign(field, rawToFieldValue(column, row[header]))
    }
    return fields
  })
}

/** Views and virtual tables cannot take an INSERT. */
export function isVirtualTable(createSql: string | null | undefined): boolean {
  return Boolean(createSql && /\bCREATE\s+VIRTUAL\s+TABLE\b/i.test(createSql))
}

export interface InsertGuardState {
  tableType?: string | null
  createSql?: string | null
  readOnly?: boolean
  snapshot?: boolean
  canWrite?: boolean
}

/** Human reason the Add data tab is unavailable, or null when it can write. */
export function insertGuardReason(state: InsertGuardState): string | null {
  if (state.tableType === 'view') return 'Views are read-only and cannot take inserts.'
  if (isVirtualTable(state.createSql)) return 'Virtual tables cannot take inserts.'
  if (state.readOnly) return 'This database connection is read-only.'
  if (state.snapshot) return 'Browsing a time-travel snapshot is read-only.'
  if (state.canWrite === false) return 'You do not have write permission for this database.'
  return null
}
