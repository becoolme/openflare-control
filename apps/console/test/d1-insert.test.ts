import { describe, expect, it } from 'vitest'
import {
  buildInsertStatement,
  buildInsertStatements,
  clearInsertValues,
  copyRowsAsSql,
  fieldsFromPastedRows,
  hasDefault,
  initialInsertFields,
  inputKind,
  insertGuardReason,
  isAutoKey,
  isVirtualTable,
  parseCsv,
  parseFieldValue,
  parsePastedRows,
  validateInsertRow,
  type D1Column,
  type InsertField,
} from '../app/utils/d1Insert'

const column = (partial: Partial<D1Column> & Pick<D1Column, 'name'>): D1Column => ({
  cid: 0,
  type: 'TEXT',
  notnull: 0,
  dflt_value: null,
  pk: 0,
  ...partial,
})

const users = [
  column({ cid: 0, name: 'id', type: 'INTEGER', pk: 1 }),
  column({ cid: 1, name: 'name', type: 'TEXT', notnull: 1 }),
  column({ cid: 2, name: 'note', type: 'TEXT' }),
]

const field = (
  column: string,
  value: string,
  mode: InsertField['mode'] = 'value'
): InsertField => ({
  column,
  mode,
  value,
})

describe('d1 insert helpers', () => {
  it('maps declared types to input kinds', () => {
    expect(inputKind({ type: 'INTEGER' })).toBe('integer')
    expect(inputKind({ type: 'BIGINT' })).toBe('integer')
    expect(inputKind({ type: 'REAL' })).toBe('number')
    expect(inputKind({ type: 'DOUBLE PRECISION' })).toBe('number')
    expect(inputKind({ type: 'BLOB' })).toBe('blob')
    expect(inputKind({ type: 'TEXT' })).toBe('text')
    expect(inputKind({ type: 'VARCHAR(40)' })).toBe('text')
    expect(inputKind({ type: '' })).toBe('text')
  })

  it('starts integer primary keys in the default state', () => {
    const fields = initialInsertFields(users)
    expect(fields.map((f) => [f.column, f.mode])).toEqual([
      ['id', 'default'],
      ['name', 'value'],
      ['note', 'value'],
    ])
    expect(isAutoKey(users[0]!)).toBe(true)
    expect(isAutoKey(column({ name: 'code', type: 'TEXT', pk: 1 }))).toBe(false)
    expect(
      hasDefault(column({ name: 'created', type: 'TEXT', dflt_value: 'CURRENT_TIMESTAMP' }))
    ).toBe(true)
    expect(hasDefault(column({ name: 'x', type: 'TEXT', dflt_value: 'NULL' }))).toBe(false)
  })

  it('binds values as parameters, never as SQL text', () => {
    const statement = buildInsertStatement('users', users, [
      field('id', 'default', 'default'),
      field('name', `O'Brien; DROP TABLE users; -- ✓`),
      field('note', 'a "quoted" note'),
    ])
    expect(statement.sql).toBe('INSERT INTO "users" ("name", "note") VALUES (?, ?)')
    expect(statement.params).toEqual([`O'Brien; DROP TABLE users; -- ✓`, 'a "quoted" note'])
  })

  it('omits default columns and sends NULL explicitly', () => {
    const statement = buildInsertStatement('users', users, [
      field('id', '', 'default'),
      field('name', 'ada'),
      field('note', '', 'null'),
    ])
    expect(statement.sql).toBe('INSERT INTO "users" ("name", "note") VALUES (?, ?)')
    expect(statement.params).toEqual(['ada', null])

    const allDefault = buildInsertStatement(
      'users',
      users,
      initialInsertFields(users).map((f) => ({ ...f, mode: 'default' }))
    )
    expect(allDefault).toEqual({ sql: 'INSERT INTO "users" DEFAULT VALUES', params: [] })
  })

  it('keeps an integer primary key out of the statement when left on default', () => {
    const statement = buildInsertStatement('users', users, [
      field('id', '', 'default'),
      field('name', 'grace'),
      field('note', '', 'default'),
    ])
    expect(statement.sql).toBe('INSERT INTO "users" ("name") VALUES (?)')
    expect(statement.params).toEqual(['grace'])
  })

  it('validates NOT NULL, nullable NULL and numeric input', () => {
    const errors = validateInsertRow(users, [
      field('id', '', 'default'),
      field('name', '', 'default'),
      field('note', '', 'null'),
    ])
    expect(errors).toEqual({ name: 'NOT NULL column has no default; enter a value' })

    expect(
      validateInsertRow(users, [
        field('id', '', 'null'),
        field('name', 'a'),
        field('note', '', 'null'),
      ])
    ).toEqual({})

    const nums = [column({ name: 'n', type: 'INTEGER' }), column({ name: 'r', type: 'REAL' })]
    expect(validateInsertRow(nums, [field('n', 'x'), field('r', '')])).toEqual({
      n: 'not an integer',
      r: 'enter a value or choose Default',
    })
    expect(validateInsertRow(nums, [field('n', '9007199254740993'), field('r', '1.5')])).toEqual({
      n: 'integer is out of range',
    })
    expect(validateInsertRow(nums, [field('n', '-2'), field('r', '0.25')])).toEqual({})
  })

  it('parses BLOB input as hex or base64', () => {
    const blob = column({ name: 'b', type: 'BLOB' })
    expect(parseFieldValue(blob, field('b', '0x00ff10'))).toEqual({
      value: [0, 255, 16],
      error: null,
    })
    expect(parseFieldValue(blob, field('b', 'AP8Q')).value).toEqual([0, 255, 16])
    expect(parseFieldValue(blob, field('b', ''))).toEqual({ value: [], error: null })
    expect(parseFieldValue(blob, field('b', '0xzz')).error).toBeTruthy()
  })

  it('chunks multi-row inserts under the parameter limit and preserves order', () => {
    const rows = [0, 1, 2].map((i) => [
      field('id', i === 2 ? '7' : '', i === 2 ? 'value' : 'default'),
      field('name', `user-${i}`),
      field('note', '', 'default'),
    ])
    const statements = buildInsertStatements('users', users, rows, 2)
    expect(statements).toHaveLength(2)
    expect(statements[0]!.sql).toBe('INSERT INTO "users" ("name") VALUES (?), (?)')
    expect(statements[0]!.params).toEqual(['user-0', 'user-1'])
    expect(statements[0]!.rows).toBe(2)
    expect(statements[1]!.sql).toBe('INSERT INTO "users" ("id", "name") VALUES (?, ?)')
    expect(statements[1]!.params).toEqual([7, 'user-2'])
    expect(statements.reduce((n, s) => n + s.rows, 0)).toBe(3)
  })

  it('splits rows with different omitted columns into separate statements', () => {
    const rows = [
      [field('id', '', 'default'), field('name', 'a'), field('note', '', 'default')],
      [field('id', '', 'default'), field('name', 'b'), field('note', '', 'null')],
    ]
    const statements = buildInsertStatements('users', users, rows)
    expect(statements.map((s) => s.sql)).toEqual([
      'INSERT INTO "users" ("name") VALUES (?)',
      'INSERT INTO "users" ("name", "note") VALUES (?, ?)',
    ])
    expect(statements.flatMap((s) => s.params)).toEqual(['a', 'b', null])
  })

  it('errors when one row alone exceeds the parameter limit', () => {
    const wide = Array.from({ length: 3 }, (_, i) => column({ name: `c${i}`, type: 'TEXT' }))
    const row = wide.map((c, i) => field(c.name, String(i)))
    expect(() => buildInsertStatements('wide', wide, [row], 2)).toThrow(/needs 3 parameters/)
  })

  it('quotes copy-as-SQL literals and keeps the same values', () => {
    const sql = copyRowsAsSql('users', users, [
      [field('id', '', 'default'), field('name', "O'Brien"), field('note', '', 'null')],
      [field('id', '2'), field('name', 'ada'), field('note', 'ünïcode; ok')],
    ])
    expect(sql).toBe(
      `INSERT INTO "users" ("name", "note") VALUES ('O''Brien', NULL);\nINSERT INTO "users" ("id", "name", "note") VALUES (2, 'ada', 'ünïcode; ok');`
    )
  })

  it('clears entered values but keeps every mode', () => {
    const fields = [field('id', '', 'default'), field('name', 'ada'), field('note', '', 'null')]
    expect(clearInsertValues(fields)).toEqual([
      field('id', '', 'default'),
      field('name', ''),
      field('note', '', 'null'),
    ])
  })

  it('parses RFC 4180 CSV including quotes, commas and newlines', () => {
    expect(parseCsv('a,b\r\n"x,y","say ""hi"""\r\n"line\nbreak",z\r\n')).toEqual([
      ['a', 'b'],
      ['x,y', 'say "hi"'],
      ['line\nbreak', 'z'],
    ])
  })

  it('maps CSV headers and JSON keys to columns', () => {
    const csv = parsePastedRows('name,note\r\nada,"line 1\nline 2"\r\ngrace,')
    expect(csv.format).toBe('csv')
    const rows = fieldsFromPastedRows(users, csv)
    expect(rows[0]).toEqual([
      field('id', '', 'default'),
      field('name', 'ada'),
      field('note', 'line 1\nline 2'),
    ])
    expect(rows[1]![2]).toEqual(field('note', ''))

    const json = parsePastedRows('[{"id":4,"name":"lin","note":null},{"name":"mo"}]')
    expect(json.format).toBe('json')
    const jsonRows = fieldsFromPastedRows(users, json)
    expect(jsonRows[0]!.map((f) => [f.column, f.mode, f.value])).toEqual([
      ['id', 'value', '4'],
      ['name', 'value', 'lin'],
      ['note', 'null', ''],
    ])
    expect(jsonRows[1]!.map((f) => [f.column, f.mode])).toEqual([
      ['id', 'default'],
      ['name', 'value'],
      ['note', 'default'],
    ])
  })

  it('rejects unknown paste columns and bad JSON', () => {
    const pasted = parsePastedRows('name,nope\r\nada,x')
    expect(() => fieldsFromPastedRows(users, pasted)).toThrow('unknown column "nope"')
    expect(() => parsePastedRows('[]')).toThrow(/empty/)
    expect(() => parsePastedRows('[{"name":true}]')).not.toThrow()
    const bool = parsePastedRows('[{"name":true}]')
    expect(() => fieldsFromPastedRows(users, bool)).toThrow(/booleans/)
  })

  it('detects virtual tables and explains every guard', () => {
    expect(isVirtualTable('CREATE VIRTUAL TABLE docs USING fts5(body)')).toBe(true)
    expect(isVirtualTable('CREATE TABLE docs (body TEXT)')).toBe(false)
    expect(insertGuardReason({})).toBeNull()
    expect(insertGuardReason({ tableType: 'view' })).toMatch(/Views are read-only/)
    expect(insertGuardReason({ createSql: 'CREATE VIRTUAL TABLE docs USING fts5(body)' })).toMatch(
      /Virtual tables/
    )
    expect(insertGuardReason({ readOnly: true })).toMatch(/read-only/)
    expect(insertGuardReason({ snapshot: true })).toMatch(/snapshot/)
    expect(insertGuardReason({ canWrite: false })).toMatch(/write permission/)
  })
})
