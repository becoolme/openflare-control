import { describe, expect, it } from 'vitest'
import {
  cellText,
  columnsOf,
  csvCell,
  isD1OpsPending,
  opFailure,
  quoteIdent,
  quoteText,
  retryWhileD1OpsPending,
  statementSummary,
  toCsv,
  unwrapD1Statements,
} from '../app/utils/d1'
import { ConsoleApiError } from '../app/composables/useConsoleApi'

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

  it('neutralizes spreadsheet formulas in CSV cells', () => {
    // A D1 row can hold attacker-controlled text. Every marker is prefixed with
    // an apostrophe so Excel/Sheets treat the cell as text, not a formula.
    expect(csvCell('=1+1')).toBe("'=1+1")
    expect(csvCell('+SUM(A1)')).toBe("'+SUM(A1)")
    expect(csvCell('-2+3')).toBe("'-2+3")
    expect(csvCell('@HYPERLINK("x")')).toBe(`"'@HYPERLINK(""x"")"`)
    expect(csvCell(-5)).toBe("'-5")
    // Padding is trimmed by spreadsheets before parsing, so look past it.
    expect(csvCell('  =1+1')).toBe("'  =1+1")
    expect(csvCell('\t@SUM(A1)')).toBe("'\t@SUM(A1)")
    expect(csvCell('\r\n=1+1')).toBe(`"'\r\n=1+1"`)
    // A leading control character is unsafe even without a formula marker.
    expect(csvCell('\u0000plain')).toBe("'\u0000plain")
    expect(csvCell('\u007fplain')).toBe("'\u007fplain")
    // Ordinary text and structured values are untouched.
    expect(csvCell('plain')).toBe('plain')
    expect(csvCell(null)).toBe('')
    expect(csvCell({ '=k': 1 })).toBe('"{""=k"":1}"')
    expect(toCsv([{ v: '=1+1' }])).toBe("v\r\n'=1+1\r\n")
  })

  it('explains non-DONE ops', () => {
    expect(opFailure({ status: 'PENDING' })).toMatch(/no cell is connected/)
    expect(opFailure({ status: 'FAILED', error: 'no such table: t' })).toBe('no such table: t')
    expect(opFailure({ status: 'EXPIRED' })).toBe('op EXPIRED')
  })
})

describe('retryWhileD1OpsPending', () => {
  const pending = () => new ConsoleApiError(409, 'OF_D1_OPS_PENDING', 'REQUEST_REJECTED')
  /** a fake clock: sleep advances it instead of waiting */
  const clock = () => {
    let t = 0
    return { now: () => t, sleep: async (ms: number) => void (t += ms) }
  }

  it('recognises only the pending-ops 409', () => {
    expect(isD1OpsPending(pending())).toBe(true)
    expect(isD1OpsPending(new ConsoleApiError(409, 'OF_D1_WRITER_FENCED'))).toBe(false)
    expect(isD1OpsPending(new ConsoleApiError(400, 'OF_D1_OPS_PENDING'))).toBe(false)
    expect(isD1OpsPending(new Error('OF_D1_OPS_PENDING'))).toBe(false)
  })

  it('resubmits while the database is busy, then returns the accepted result', async () => {
    let calls = 0
    let waits = 0
    const result = await retryWhileD1OpsPending(
      async () => {
        calls++
        if (calls < 3) throw pending()
        return { opId: 'op-1' }
      },
      { ...clock(), onWait: () => waits++ }
    )
    expect(result).toEqual({ opId: 'op-1' })
    expect(calls).toBe(3)
    expect(waits).toBe(2)
  })

  it('rethrows any other error at once', async () => {
    let calls = 0
    const boom = new ConsoleApiError(400, 'duplicate migration name')
    await expect(
      retryWhileD1OpsPending(async () => {
        calls++
        throw boom
      }, clock())
    ).rejects.toBe(boom)
    expect(calls).toBe(1)
  })

  it('gives up with the 409 once the database stays busy past the timeout', async () => {
    let calls = 0
    await expect(
      retryWhileD1OpsPending(
        async () => {
          calls++
          throw pending()
        },
        { ...clock(), timeoutMs: 2_000, intervalMs: 500 }
      )
    ).rejects.toSatisfy(isD1OpsPending)
    // submissions at t = 0, 500, 1000, 1500 and 2000
    expect(calls).toBe(5)
  })
})
