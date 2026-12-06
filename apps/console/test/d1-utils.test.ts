import { describe, expect, it } from 'vitest'
import {
  cellText,
  columnsOf,
  opFailure,
  quoteIdent,
  quoteText,
  statementSummary,
  toCsv,
  unwrapD1Statements,
} from '../app/utils/d1'

describe('d1 utils', () => {
  it('unwraps every statement of a multi-statement envelope', () => {
    const stmts = unwrapD1Statements({
      results: [
        { results: [{ n: 2 }], success: true, meta: { changes: 0, rows_read: 2, duration: 1.4 } },
        { results: [{ id: 1 }, { id: 2 }], success: true, meta: { changes: 0, rows_read: 2 } },
      ],
    })
    expect(stmts).toHaveLength(2)
    expect(stmts[0]!.rows).toEqual([{ n: 2 }])
    expect(stmts[1]!.rows).toEqual([{ id: 1 }, { id: 2 }])
    expect(statementSummary(stmts[0]!)).toBe('1 row · 0 changes · 2 read · 1 ms')
    expect(statementSummary(stmts[1]!)).toBe('2 rows · 0 changes · 2 read')
  })

  it('tolerates flat result shapes', () => {
    expect(unwrapD1Statements({ rows: [{ a: 1 }], meta: { changes: 1 } })).toEqual([
      { rows: [{ a: 1 }], meta: { changes: 1 } },
    ])
    expect(unwrapD1Statements(null)).toEqual([{ rows: [], meta: null }])
    expect(statementSummary({ rows: [], meta: null })).toBe('0 rows')
  })

  it('quotes identifiers and literals', () => {
    expect(quoteIdent('we"ird')).toBe('"we""ird"')
    expect(quoteText("it's")).toBe("'it''s'")
  })

  it('collects columns across rows and renders cells', () => {
    expect(columnsOf([{ a: 1 }, { b: 2, a: 3 }])).toEqual(['a', 'b'])
    expect(cellText(null)).toBe('NULL')
    expect(cellText({ x: 1 })).toBe('{"x":1}')
    expect(cellText(5)).toBe('5')
  })

  it('writes RFC 4180 CSV', () => {
    expect(
      toCsv([
        { a: 'x,y', b: null },
        { a: 'say "hi"', b: { k: 1 } },
      ])
    ).toBe('a,b\r\n"x,y",\r\n"say ""hi""","{""k"":1}"\r\n')
  })

  it('explains non-DONE ops', () => {
    expect(opFailure({ status: 'PENDING' })).toMatch(/no cell is connected/)
    expect(opFailure({ status: 'FAILED', error: 'no such table: t' })).toBe('no such table: t')
    expect(opFailure({ status: 'EXPIRED' })).toBe('op EXPIRED')
  })
})
