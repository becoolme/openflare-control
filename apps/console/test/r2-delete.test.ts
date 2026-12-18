import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  class ConsoleApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly code?: string
    ) {
      super(message)
      this.name = 'ConsoleApiError'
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
  return { ConsoleApiError, OpOutcomeUnknownError }
})
vi.mock('../app/composables/useConsoleApi', () => mocks)

import {
  classifyR2DeleteThrow,
  r2DeleteAccountingSummary,
  r2DeleteNeedsRecovery,
  r2FolderDeleteConfirmed,
  runR2DeleteBatches,
} from '../app/utils/r2Delete'

const keys = (n: number, prefix = 'docs/') =>
  Array.from({ length: n }, (_, i) => `${prefix}f${String(i).padStart(4, '0')}.txt`)

describe('classifyR2DeleteThrow', () => {
  it('treats a definitive 4xx refusal as rejected before acceptance', () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      expect(
        classifyR2DeleteThrow(new mocks.ConsoleApiError(status, 'no')),
        `status ${status}`
      ).toMatchObject({ outcome: 'rejected' })
    }
  })

  it('treats a lost response and transient statuses as unknown, never rejected', () => {
    // A response dropped after the plane accepted the op reaches the page as
    // a status-0 ConsoleApiError (no HTTP answer at all).
    for (const status of [0, 408, 429, 500, 502, 503]) {
      expect(
        classifyR2DeleteThrow(new mocks.ConsoleApiError(status, 'request failed')),
        `status ${status}`
      ).toMatchObject({ outcome: 'unknown' })
    }
    expect(classifyR2DeleteThrow(new Error('network down'))).toMatchObject({ outcome: 'unknown' })
    expect(classifyR2DeleteThrow('boom')).toMatchObject({ outcome: 'unknown' })
  })

  it('keeps the op id of an accepted op whose outcome could not be polled', () => {
    const thrown = classifyR2DeleteThrow(new mocks.OpOutcomeUnknownError('cell-1', 'op-42'))
    expect(thrown).toMatchObject({ outcome: 'unknown', opId: 'op-42' })
  })
})

describe('runR2DeleteBatches', () => {
  beforeEach(() => vi.clearAllMocks())

  it('confirms every batch across the 1,000-key boundary', async () => {
    const all = keys(1001)
    const submit = vi.fn(async (batch: string[]) => ({ status: 'DONE', id: `op-${batch[0]}` }))
    const accounting = await runR2DeleteBatches(all, submit)
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit.mock.calls[0]![0]).toHaveLength(1000)
    expect(submit.mock.calls[1]![0]).toEqual(['docs/f1000.txt'])
    expect(accounting.confirmed).toEqual(all)
    expect(accounting.unknown).toEqual([])
    expect(accounting.notSubmitted).toEqual([])
    expect(accounting.attempted).toBe(true)
    expect(r2DeleteNeedsRecovery(accounting)).toBe(false)
    expect(r2DeleteAccountingSummary(accounting)).toBe('1001 of 1001 confirmed deleted')
  })

  it('reports a lost response after acceptance as unknown, and submits nothing further', async () => {
    const all = keys(2500)
    const submit = vi
      .fn()
      .mockResolvedValueOnce({ status: 'DONE', id: 'op-1' })
      // The plane accepted batch 2 (202) but the response never reached the
      // page: a status-0 failure with no op id.
      .mockRejectedValueOnce(new mocks.ConsoleApiError(0, 'request failed'))
    const accounting = await runR2DeleteBatches(all, submit)
    // The third batch is never sent: no retry can replay any stale list.
    expect(submit).toHaveBeenCalledTimes(2)
    expect(accounting.confirmed).toEqual(all.slice(0, 1000))
    expect(accounting.unknown).toEqual(all.slice(1000, 2000))
    expect(accounting.rejected).toEqual([])
    expect(accounting.notSubmitted).toEqual(all.slice(2000))
    expect(accounting.errorMessage).toBe('request failed')
    expect(r2DeleteNeedsRecovery(accounting)).toBe(true)
    const summary = r2DeleteAccountingSummary(accounting)
    expect(summary).toBe('1000 of 2500 confirmed deleted; 1000 outcome unknown; 500 not submitted')
    // The unknown batch may well be deleted — the summary must not claim the
    // rest survived.
    expect(summary).not.toContain('were not deleted')
    expect(summary).not.toContain('not deleted')
  })

  it('reports a rejection before acceptance as refused, with the remainder unsubmitted', async () => {
    const all = keys(1001)
    const submit = vi
      .fn()
      .mockResolvedValueOnce({ status: 'DONE', id: 'op-1' })
      .mockRejectedValueOnce(new mocks.ConsoleApiError(403, 'forbidden'))
    const accounting = await runR2DeleteBatches(all, submit)
    expect(submit).toHaveBeenCalledTimes(2)
    expect(accounting.confirmed).toHaveLength(1000)
    expect(accounting.rejected).toEqual(['docs/f1000.txt'])
    expect(accounting.unknown).toEqual([])
    expect(accounting.notSubmitted).toEqual([])
    expect(r2DeleteNeedsRecovery(accounting)).toBe(false)
    expect(r2DeleteAccountingSummary(accounting)).toBe(
      '1000 of 1001 confirmed deleted; 1 refused before acceptance'
    )
    expect(accounting.errorMessage).toBe('forbidden')
  })

  it('keeps the op id when an accepted op cannot be polled to a outcome', async () => {
    const all = keys(3)
    const submit = vi.fn().mockRejectedValueOnce(new mocks.OpOutcomeUnknownError('cell-1', 'op-42'))
    const accounting = await runR2DeleteBatches(all, submit, 2)
    expect(submit).toHaveBeenCalledTimes(1)
    expect(accounting.unknown).toEqual(all.slice(0, 2))
    expect(accounting.unknownOpId).toBe('op-42')
    expect(accounting.notSubmitted).toEqual(all.slice(2))
    expect(r2DeleteAccountingSummary(accounting)).toBe(
      '0 of 3 confirmed deleted; 2 outcome unknown (op op-42); 1 not submitted'
    )
  })

  it('distinguishes a still-pending submission from a confirmed delete', async () => {
    const all = keys(1001)
    const submit = vi
      .fn()
      .mockResolvedValueOnce({ status: 'DONE', id: 'op-1' })
      .mockResolvedValueOnce({ status: 'PENDING', id: 'op-2' })
    const accounting = await runR2DeleteBatches(all, submit)
    expect(accounting.confirmed).toHaveLength(1000)
    expect(accounting.pending).toEqual(['docs/f1000.txt'])
    expect(accounting.pendingOp).toMatchObject({ status: 'PENDING', id: 'op-2' })
    expect(r2DeleteNeedsRecovery(accounting)).toBe(true)
    expect(r2DeleteAccountingSummary(accounting)).toBe(
      '1000 of 1001 confirmed deleted; 1 submitted, still pending (op op-2)'
    )
  })

  it('distinguishes a terminally failed op (known not deleted) from unknown', async () => {
    const all = keys(3)
    const submit = vi
      .fn()
      .mockResolvedValueOnce({ status: 'DONE', id: 'op-1' })
      .mockResolvedValueOnce({ status: 'FAILED', id: 'op-2', error: 'cell exploded' })
    const accounting = await runR2DeleteBatches(all, submit, 2)
    expect(accounting.confirmed).toEqual(all.slice(0, 2))
    expect(accounting.failed).toEqual(['docs/f0002.txt'])
    expect(accounting.failedOp).toMatchObject({ status: 'FAILED', error: 'cell exploded' })
    expect(r2DeleteNeedsRecovery(accounting)).toBe(false)
    expect(r2DeleteAccountingSummary(accounting)).toBe(
      '2 of 3 confirmed deleted; 1 failed: cell exploded'
    )
  })

  it('falls back to single-key batches for a degenerate batch size', async () => {
    const submit = vi.fn(async () => ({ status: 'DONE', id: 'op-1' }))
    const accounting = await runR2DeleteBatches(['a', 'b'], submit, Number.NaN)
    expect(submit.mock.calls.map((c) => c[0])).toEqual([['a'], ['b']])
    expect(accounting.confirmed).toEqual(['a', 'b'])
  })

  it('never marks an unattempted run as attempted', async () => {
    const submit = vi.fn(async () => ({ status: 'DONE', id: 'op-1' }))
    const accounting = await runR2DeleteBatches([], submit)
    expect(submit).not.toHaveBeenCalled()
    expect(accounting.attempted).toBe(false)
    expect(accounting.total).toBe(0)
  })
})

describe('r2FolderDeleteConfirmed', () => {
  it('requires the exact folder prefix, nothing less', () => {
    expect(r2FolderDeleteConfirmed('docs/', 'docs/')).toBe(true)
    expect(r2FolderDeleteConfirmed('docs/', 'docs')).toBe(false)
    expect(r2FolderDeleteConfirmed('docs/', 'Docs/')).toBe(false)
    expect(r2FolderDeleteConfirmed('docs/', ' docs/')).toBe(false)
    expect(r2FolderDeleteConfirmed('docs/', '')).toBe(false)
    expect(r2FolderDeleteConfirmed('docs/', 'delete')).toBe(false)
    expect(r2FolderDeleteConfirmed(undefined, 'docs/')).toBe(false)
    expect(r2FolderDeleteConfirmed('', '')).toBe(false)
  })
})
