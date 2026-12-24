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
import { inspectD1SqlSafety } from '../app/utils/d1SqlSafety'
import { ConsoleApiError } from '../app/composables/useConsoleApi'
import { translate, useI18n, type InterpolationParams } from '../app/composables/useI18n'

const zh = (key: string, params?: InterpolationParams) => translate('zh-CN', key, params)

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
    expect(opFailure({ status: 'EXPIRED' })).toMatch(/EXPIRED before the cell received it/)
    expect(opFailure({ status: 'PENDING', id: 'op-9', outcomeUnknown: true })).toMatch(
      /outcome is unknown \(op op-9\)/
    )
    expect(
      opFailure({ status: 'EXPIRED', error: 'operation expired before the cell received it' })
    ).toBe('operation expired before the cell received it')
  })

  it('localizes statement summaries and console-owned op failures', () => {
    const statement = {
      rows: [{ id: 1 }],
      meta: { changes: 1, rows_read: 2, duration: 1.4 },
    }
    useI18n().setLocale('zh-CN')
    try {
      expect(statementSummary(statement)).toBe(
        '1 \u884c \u00b7 1 \u5904\u53d8\u66f4 \u00b7 \u8bfb\u53d6 2 \u884c \u00b7 1 ms'
      )
    } finally {
      useI18n().setLocale('en')
    }
    expect(opFailure({ status: 'PENDING' }, zh)).toBe(
      '\u67e5\u8be2\u64cd\u4f5c\u4ecd\u5904\u4e8e PENDING \u2014 \u6ca1\u6709\u5df2\u8fde\u63a5\u7684\u5355\u5143\u53ef\u6267\u884c\u5b83'
    )
    expect(opFailure({ status: 'EXPIRED' }, zh)).toBe(
      '\u67e5\u8be2\u64cd\u4f5c\u5728\u5355\u5143\u6536\u5230\u5b83\u4e4b\u524d\u5df2\u8fc7\u671f \u2014 \u672a\u6267\u884c\u4efb\u4f55\u5185\u5bb9\uff1b\u53ef\u91cd\u65b0\u53d1\u9001\u91cd\u8bd5'
    )
    expect(opFailure({ status: 'FAILED', error: 'no such table: t' }, zh)).toBe('no such table: t')
  })
})

describe('inspectD1SqlSafety', () => {
  it('detects destructive statements across comments, case and multiple statements', () => {
    for (const [sql, kinds] of [
      ['DROP TABLE users', ['drop']],
      ['ALTER TABLE users DROP COLUMN secret', ['drop']],
      ['-- drop is not enough in a comment\n  DrOp InDeX idx', ['drop']],
      ['delete from users where id = 1', ['delete']],
      ['TRUNCATE TABLE users', ['truncate']],
      ['update users set admin = 1', ['updateWithoutWhere']],
      ['SELECT 1; DELETE FROM users; UPDATE users SET admin = 1', ['delete', 'updateWithoutWhere']],
    ] as const) {
      expect(inspectD1SqlSafety(sql).destructiveKinds, sql).toEqual(kinds)
    }
  })

  it('does not treat strings, quoted identifiers or comments as statements', () => {
    const safety = inspectD1SqlSafety(`
      SELECT 'DROP TABLE users', "delete" FROM [truncate];
      /* UPDATE users SET admin = 1 */
    `)
    expect(safety.destructiveKinds).toEqual([])
    expect(safety.readOnly).toBe(true)
  })

  it('requires a top-level WHERE for UPDATE and ignores WHERE inside a subquery', () => {
    expect(inspectD1SqlSafety('UPDATE users SET admin = 1 WHERE id = 2').destructiveKinds).toEqual(
      []
    )
    expect(
      inspectD1SqlSafety('UPDATE users SET seen = (SELECT 1 WHERE 1)').destructiveKinds
    ).toEqual(['updateWithoutWhere'])
    expect(
      inspectD1SqlSafety('WITH x AS (SELECT 1) UPDATE users SET admin = 1').destructiveKinds
    ).toEqual(['updateWithoutWhere'])
  })

  it('only marks plainly read-only statements as safe to auto-run', () => {
    expect(inspectD1SqlSafety('SELECT * FROM users').readOnly).toBe(true)
    expect(inspectD1SqlSafety('WITH x AS (SELECT 1) SELECT * FROM x').readOnly).toBe(true)
    expect(inspectD1SqlSafety('EXPLAIN UPDATE users SET admin = 1').readOnly).toBe(true)
    expect(inspectD1SqlSafety('INSERT INTO users VALUES (1)').readOnly).toBe(false)
    expect(inspectD1SqlSafety('PRAGMA table_info(users)').readOnly).toBe(false)
    expect(inspectD1SqlSafety('SELECT 1; UPDATE users SET admin = 1').readOnly).toBe(false)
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
