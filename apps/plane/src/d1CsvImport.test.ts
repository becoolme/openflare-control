/** CSV conversion correctness, including the exact edge cases the SQL import
 * execution path must preserve: quoting, embedded commas/newlines, unicode,
 * explicit NULL markers, schema mismatch and transaction atomicity. The
 * generated script is executed through Node's bundled SQLite so these tests
 * exercise real SQLite string-literal and affinity semantics rather than a
 * mock of them. */
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { D1CsvImportError, createD1CsvSqlStream, type D1CsvConversionStats } from './d1CsvImport.js'

const bytes = (text: string) => new TextEncoder().encode(text)

async function convert(
  input: Uint8Array | string,
  options: { table?: string; nullValue?: string; inputMaxBytes?: number; chunks?: number[] } = {}
): Promise<{ sql: string; stats: D1CsvConversionStats }> {
  const data = typeof input === 'string' ? bytes(input) : input
  const sizes = options.chunks ?? [data.byteLength]
  const parts: Uint8Array[] = []
  let offset = 0
  let sizeIndex = 0
  while (offset < data.byteLength) {
    const size = sizes[Math.min(sizeIndex, sizes.length - 1)]!
    parts.push(data.slice(offset, Math.min(data.byteLength, offset + size)))
    offset += size
    sizeIndex += 1
  }
  const conversion = createD1CsvSqlStream(Readable.from(parts), {
    table: options.table ?? 'target',
    nullValue: options.nullValue,
    inputMaxBytes: options.inputMaxBytes ?? 1024 * 1024,
  })
  const out: Uint8Array[] = []
  for await (const chunk of conversion.stream) out.push(chunk)
  const sql = Buffer.concat(out.map((chunk) => Buffer.from(chunk))).toString('utf8')
  return { sql, stats: conversion.stats() }
}

async function convertError(
  input: Uint8Array | string,
  options: Parameters<typeof convert>[1] = {}
): Promise<D1CsvImportError> {
  try {
    await convert(input, options)
  } catch (error) {
    expect(error).toBeInstanceOf(D1CsvImportError)
    return error as D1CsvImportError
  }
  throw new Error('conversion unexpectedly succeeded')
}

function inTransaction(db: DatabaseSync, sql: string): void {
  db.exec('BEGIN')
  try {
    db.exec(sql)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

describe('d1 CSV to SQL conversion', () => {
  it('round-trips quoting, embedded commas/newlines, unicode and explicit NULLs', async () => {
    const csv = [
      'id,name,note,num,nul',
      '1,"comma, inside","line1\nline2",00123,\\N',
      '2,"quote ""inside""","it\'s unicode héllo 你好 😀",-4.5,""',
      ',empty unquoted,plain,0,text',
    ].join('\n')
    const { sql, stats } = await convert(csv, { nullValue: '\\N' })
    expect(stats.rows).toBe(3)
    expect(stats.columns).toEqual(['id', 'name', 'note', 'num', 'nul'])
    expect(stats.inputBytes).toBe(bytes(csv).byteLength)
    expect(stats.inputSha256).toBe(createHash('sha256').update(csv).digest('hex'))

    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE target(id INTEGER, name TEXT, note TEXT, num NUMERIC, nul TEXT)')
    inTransaction(db, sql)
    const rows = db
      .prepare(
        `SELECT id, typeof(id) AS id_type, name, note, num, typeof(num) AS num_type, nul,
                typeof(nul) AS nul_type
           FROM target ORDER BY rowid`
      )
      .all() as Record<string, unknown>[]
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({
      id: 1,
      id_type: 'integer',
      name: 'comma, inside',
      note: 'line1\nline2',
      num: 123,
      num_type: 'integer',
      nul: null,
      nul_type: 'null',
    })
    expect(rows[1]).toMatchObject({
      id: 2,
      name: 'quote "inside"',
      note: "it's unicode héllo 你好 😀",
      num: -4.5,
      num_type: 'real',
      nul: '',
      nul_type: 'text',
    })
    expect(rows[2]).toMatchObject({ id: '', name: 'empty unquoted', nul: 'text' })
    db.close()
  })

  it('preserves SQL metacharacters as data and quotes identifiers safely', async () => {
    const csv = 'select,"x""y"\n"\'); DROP TABLE target;--","a""b"\n'
    const table = 'weird"table'
    const { sql } = await convert(csv, { table })
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE "weird""table" ("select" TEXT, "x""y" TEXT)')
    inTransaction(db, sql)
    const rows = db.prepare('SELECT "select", "x""y" FROM "weird""table"').all() as Record<
      string,
      unknown
    >[]
    expect(rows).toEqual([{ select: "'); DROP TABLE target;--", 'x"y': 'a"b' }])
    db.close()
  })

  it('is byte-chunking invariant across UTF-8, quote and CRLF boundaries', async () => {
    const csv = 'a,b\r\n"😀","x\r\ny""z"\r\n3,4\r\n'
    const expected = await convert(csv, { chunks: [bytes(csv).byteLength] })
    for (const n of [1, 2, 3, 4, 5, 7, 13]) {
      const chunked = await convert(csv, { chunks: [n] })
      expect(chunked.sql).toBe(expected.sql)
      expect(chunked.stats).toEqual(expected.stats)
    }
  })

  it('strips one UTF-8 BOM from the header only', async () => {
    const csv = '\ufeffa,b\n1,\ufeff2\n'
    const { sql, stats } = await convert(csv)
    expect(stats.columns).toEqual(['a', 'b'])
    expect(sql).toContain("VALUES('1','\ufeff2')")
  })

  it('accepts a final unterminated record and a final closing quote at EOF', async () => {
    expect((await convert('a,b\n1,2')).sql).toContain("VALUES('1','2')")
    expect((await convert('a,b\n1,"x"')).sql).toContain("VALUES('1','x')")
  })

  it('treats the exact configured NULL marker as NULL even when quoted', async () => {
    const csv = 'a,b,c\nNULL,"NULL",xNULL\n'
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE target(a TEXT, b TEXT, c TEXT)')
    const { sql } = await convert(csv, { nullValue: 'NULL' })
    inTransaction(db, sql)
    const row = db.prepare('SELECT a, b, c FROM target').get() as Record<string, unknown>
    expect(row).toEqual({ a: null, b: null, c: 'xNULL' })
    db.close()
  })

  it('supports an explicit empty-string NULL marker without changing the default', async () => {
    const csv = 'a,b\n,""\n'
    const asNull = await convert(csv, { nullValue: '' })
    expect(asNull.sql).toContain('VALUES(NULL,NULL)')
    const asText = await convert(csv)
    expect(asText.sql).toContain("VALUES('','')")
  })

  it('rejects malformed quoting and row arity with typed errors', async () => {
    await expect(convertError('a\n"unterminated')).resolves.toMatchObject({
      errorCode: 'OF_D1_CSV_PARSE',
    })
    await expect(convertError('a,b\n"x"junk,2')).resolves.toMatchObject({
      errorCode: 'OF_D1_CSV_PARSE',
    })
    await expect(convertError('a,b\n1"quote",2')).resolves.toMatchObject({
      errorCode: 'OF_D1_CSV_PARSE',
    })
    const arity = await convertError('a,b\n1\n')
    expect(arity.errorCode).toBe('OF_D1_CSV_ROW_ARITY')
    expect(arity.message).toContain('record 2 has 1 field')
  })

  it('rejects invalid headers before any data is converted', async () => {
    for (const csv of ['a,a\n1,2\n', 'a,A\n1,2\n', ',b\n1,2\n']) {
      await expect(convertError(csv)).resolves.toMatchObject({ errorCode: 'OF_D1_CSV_HEADER' })
    }
  })

  it('rejects invalid UTF-8 and truncated multibyte input', async () => {
    await expect(convertError(new Uint8Array([0x61, 0x0a, 0xff]))).resolves.toMatchObject({
      errorCode: 'OF_D1_CSV_INVALID_UTF8',
    })
    await expect(convertError(new Uint8Array([0x61, 0x0a, 0xf0, 0x9f]))).resolves.toMatchObject({
      errorCode: 'OF_D1_CSV_INVALID_UTF8',
    })
  })

  it('rejects empty/header-only input and input over the byte cap', async () => {
    await expect(convertError('')).resolves.toMatchObject({ errorCode: 'OF_D1_CSV_NO_ROWS' })
    await expect(convertError('a,b\n')).resolves.toMatchObject({ errorCode: 'OF_D1_CSV_NO_ROWS' })
    await expect(convertError('a\n12345', { inputMaxBytes: 4 })).resolves.toMatchObject({
      status: 413,
      errorCode: 'OF_D1_CSV_TOO_LARGE',
    })
  })

  it('schema mismatch fails before any row can land because columns are explicit', async () => {
    const { sql } = await convert('missing,value\n1,x\n')
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE target(id INTEGER, value TEXT)')
    expect(() => inTransaction(db, sql)).toThrow(/no column named|no such column/)
    const count = db.prepare('SELECT count(*) AS n FROM target').get() as { n: number }
    expect(count.n).toBe(0)
    db.close()
  })

  it('a constraint violation rolls back the whole generated import atomically', async () => {
    const { sql } = await convert('id,value\n1,a\n1,b\n')
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE target(id INTEGER PRIMARY KEY, value TEXT)')
    expect(() => inTransaction(db, sql)).toThrow(/UNIQUE|constraint/i)
    const count = db.prepare('SELECT count(*) AS n FROM target').get() as { n: number }
    expect(count.n).toBe(0)
    db.close()
  })
})
