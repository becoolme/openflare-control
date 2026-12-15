import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  class ConsoleApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string
    ) {
      super(message)
    }
  }
  class OpOutcomeUnknownError extends Error {
    constructor(
      readonly cellId: string,
      readonly opId: string
    ) {
      super(`operation submitted but its outcome is unknown (op ${opId}) — do not resend`)
      this.name = 'OpOutcomeUnknownError'
    }
  }
  return {
    ConsoleApiError,
    OpOutcomeUnknownError,
    consoleApi: vi.fn(async (_path: string, _init?: unknown) => ({ opId: 'op-1' })),
    waitForOp: vi.fn(async (_cell: string, _opId: string, _timeoutMs?: number) => ({
      status: 'DONE',
      result: { results: [] },
    })),
  }
})
vi.mock('../app/composables/useConsoleApi', () => mocks)

import { followD1Op, runD1Query } from '../app/utils/d1'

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

  it('sends the caller idempotency key so a retry replays instead of duplicating', async () => {
    await runD1Query('cell-1', 'db-1', 'INSERT INTO t VALUES (?)', {
      params: [1],
      idempotencyKey: 'submit-1',
    })
    expect(mocks.consoleApi.mock.calls[0]![1]).toEqual({
      method: 'POST',
      body: { sql: 'INSERT INTO t VALUES (?)', params: [1], idempotencyKey: 'submit-1' },
    })
  })

  it('returns a still-PENDING op as submitted (with its id), not as a failure', async () => {
    mocks.waitForOp.mockResolvedValueOnce({ status: 'PENDING', id: 'op-1' })
    const result = await runD1Query('cell-1', 'db-1', 'INSERT INTO t VALUES (1)')
    expect(result).toMatchObject({ status: 'PENDING', id: 'op-1' })
    expect(result.outcomeUnknown).toBeUndefined()
  })

  it('keeps the op id when polling cannot confirm the outcome', async () => {
    mocks.waitForOp.mockRejectedValueOnce(new mocks.OpOutcomeUnknownError('cell-1', 'op-1'))
    const result = await runD1Query('cell-1', 'db-1', 'INSERT INTO t VALUES (1)')
    expect(result).toMatchObject({ status: 'PENDING', id: 'op-1', outcomeUnknown: true })
  })

  it('marks a post-submit poll refusal outcome-unknown but keeps the op id', async () => {
    mocks.waitForOp.mockRejectedValueOnce(new mocks.ConsoleApiError(403, 'forbidden'))
    const result = await runD1Query('cell-1', 'db-1', 'INSERT INTO t VALUES (1)')
    expect(result).toMatchObject({ status: 'FAILED', id: 'op-1', outcomeUnknown: true })
  })
})

describe('followD1Op', () => {
  beforeEach(() => {
    mocks.waitForOp.mockReset()
    mocks.waitForOp.mockResolvedValue({ status: 'DONE', result: { results: [] } })
  })

  it('polls through PENDING rounds to the terminal state', async () => {
    mocks.waitForOp
      .mockResolvedValueOnce({ status: 'PENDING', id: 'op-1' })
      .mockResolvedValueOnce({ status: 'PENDING', id: 'op-1' })
      .mockResolvedValueOnce({ status: 'DONE', id: 'op-1', result: { results: [] } })
    const result = await followD1Op('cell-1', 'op-1', { sleep: async () => {} })
    expect(result?.status).toBe('DONE')
    expect(mocks.waitForOp).toHaveBeenCalledTimes(3)
  })

  it('starts another wait round when a round ends outcome-unknown', async () => {
    mocks.waitForOp
      .mockRejectedValueOnce(new mocks.OpOutcomeUnknownError('cell-1', 'op-1'))
      .mockResolvedValueOnce({ status: 'DONE', id: 'op-1', result: { results: [] } })
    const result = await followD1Op('cell-1', 'op-1', { sleep: async () => {} })
    expect(result?.status).toBe('DONE')
  })

  it('does not declare FAILED on a poll refusal: the next round can still land DONE', async () => {
    mocks.waitForOp
      .mockRejectedValueOnce(new mocks.ConsoleApiError(403, 'forbidden'))
      .mockResolvedValueOnce({ status: 'DONE', id: 'op-1', result: { results: [] } })
    const result = await followD1Op('cell-1', 'op-1', { sleep: async () => {} })
    expect(result?.status).toBe('DONE')
  })

  it('resolves null when aborted', async () => {
    let aborted = false
    mocks.waitForOp.mockImplementation(async () => {
      aborted = true
      return { status: 'PENDING', id: 'op-1' }
    })
    const result = await followD1Op('cell-1', 'op-1', {
      sleep: async () => {},
      isAborted: () => aborted,
    })
    expect(result).toBeNull()
  })

  it('stops at the op expiry plus grace instead of polling forever', async () => {
    mocks.waitForOp.mockResolvedValue({ status: 'PENDING', id: 'op-1' })
    let t = 0
    const result = await followD1Op('cell-1', 'op-1', {
      expiresAt: new Date(1_000).toISOString(),
      graceMs: 500,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms + 2_000
      },
    })
    expect(result).toMatchObject({ status: 'PENDING', id: 'op-1' })
  })
})
