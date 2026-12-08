import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  consoleApi: vi.fn(async (_path: string, _init?: unknown) => ({ opId: 'op-1' })),
  waitForOp: vi.fn(async (_cell: string, _opId: string, _timeoutMs?: number) => ({
    status: 'DONE',
    result: { results: [] },
  })),
}))
vi.mock('../app/composables/useConsoleApi', () => mocks)

import { runD1Query } from '../app/utils/d1'

describe('runD1Query', () => {
  beforeEach(() => {
    mocks.consoleApi.mockClear()
    mocks.waitForOp.mockClear()
  })

  it('posts bound parameters instead of interpolating them into the SQL', async () => {
    const sql = 'INSERT INTO "t" ("name") VALUES (?)'
    const params = [`O'Brien; DROP TABLE t; -- ✓`]
    const result = await runD1Query('cell-1', 'db/1', sql, { params })

    expect(result.status).toBe('DONE')
    expect(mocks.consoleApi).toHaveBeenCalledTimes(1)
    expect(mocks.consoleApi).toHaveBeenCalledWith(
      '/api/v1/cells/cell-1/d1/databases/db%2F1/query',
      { method: 'POST', body: { sql, params } }
    )
    expect(mocks.waitForOp).toHaveBeenCalledWith('cell-1', 'op-1', 15_000)
  })

  it('keeps sending an empty params array when none are supplied', async () => {
    await runD1Query('cell-1', 'db-1', 'SELECT 1')
    expect(mocks.consoleApi.mock.calls[0]![1]).toEqual({
      method: 'POST',
      body: { sql: 'SELECT 1', params: [] },
    })
  })
})
