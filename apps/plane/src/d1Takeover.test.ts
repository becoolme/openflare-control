import { describe, expect, it } from 'vitest'
import {
  D1_TAKEOVER_ID_RE,
  d1TakeoverFailure,
  generateD1TakeoverId,
  parseD1TakeoverDone,
} from './d1Takeover.js'

describe('parseD1TakeoverDone', () => {
  it('accepts epoch expectedEpoch + 1 with a committed lsn', () => {
    expect(parseD1TakeoverDone(2, { epoch: 3, lsn: 0 })).toEqual({ epoch: 3, lsn: 0 })
    expect(parseD1TakeoverDone(2, { epoch: 3, lsn: 42 })).toEqual({ epoch: 3, lsn: 42 })
    // Runtime outcomes may carry additional writer metadata; only epoch/lsn
    // are required for the catalog CAS.
    expect(parseD1TakeoverDone(2, { epoch: 3, lsn: 7, snapshot: 'gen-1' })).toEqual({
      epoch: 3,
      lsn: 7,
    })
  })

  it('rejects missing, stale and malformed results', () => {
    for (const [expected, result] of [
      [2, null],
      [2, []],
      [2, 'done'],
      [2, { epoch: 3 }],
      [2, { lsn: 7 }],
      [2, { epoch: 2, lsn: 7 }],
      [2, { epoch: 4, lsn: 7 }],
      [2, { epoch: '3', lsn: 7 }],
      [2, { epoch: 3, lsn: -1 }],
      [2, { epoch: 3, lsn: 1.5 }],
      [2, { epoch: 3, lsn: '7' }],
      [2, { success: false, epoch: 3, lsn: 7 }],
      [0, { epoch: 1, lsn: 7 }],
      [1.5, { epoch: 2.5, lsn: 7 }],
    ] as const) {
      expect(parseD1TakeoverDone(expected, result), JSON.stringify(result)).toBeNull()
    }
  })
})

describe('d1TakeoverFailure', () => {
  it('maps FAILED and EXPIRED ops to stable error codes and bounded messages', () => {
    expect(d1TakeoverFailure('EXPIRED', null)).toEqual({
      errorCode: 'D1_TAKEOVER_EXPIRED',
      errorMessage: 'takeover operation expired before the target cell acknowledged it',
    })
    expect(d1TakeoverFailure('FAILED', 'TAKEOVER_UNKNOWN_JOB: job gone')).toEqual({
      errorCode: 'TAKEOVER_UNKNOWN_JOB',
      errorMessage: 'TAKEOVER_UNKNOWN_JOB: job gone',
    })
    expect(d1TakeoverFailure('FAILED', 'store: object store unavailable')).toEqual({
      errorCode: 'D1_TAKEOVER_FAILED',
      errorMessage: 'store: object store unavailable',
    })
    expect(d1TakeoverFailure('FAILED', null)).toEqual({
      errorCode: 'D1_TAKEOVER_FAILED',
      errorMessage: 'takeover operation failed',
    })
    expect(d1TakeoverFailure('FAILED', `internal:\n${'x'.repeat(5000)}`).errorMessage.length).toBe(
      1024
    )
  })
})

describe('takeover ids', () => {
  it('generates a bounded identifiable id', () => {
    const id = generateD1TakeoverId()
    expect(id).toMatch(D1_TAKEOVER_ID_RE)
    expect(generateD1TakeoverId()).not.toBe(id)
  })
})
