import { describe, expect, it } from 'vitest'
import {
  D1_TAKEOVER_ID_RE,
  d1TakeoverFailure,
  d1TakeoverUnexecutedProof,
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

describe('d1TakeoverUnexecutedProof', () => {
  it('recognizes outcomes that cannot have started writer-side promotion work', () => {
    for (const [status, error, proof] of [
      ['EXPIRED', null, 'attempt'],
      ['EXPIRED', 'dispatch deadline passed', 'attempt'],
      ['FAILED', 'invalid resourceId', 'chain'],
      ['FAILED', 'takeover payload must be an object', 'chain'],
      ['FAILED', "takeover payload key 'surprise' unknown", 'chain'],
      ['FAILED', 'expectedEpoch must be u64', 'chain'],
      [
        'FAILED',
        'OF_TAKEOVER_MALFORMED: takeover body must be JSON with expectedEpoch (HTTP 400)',
        'chain',
      ],
      ['FAILED', 'manifest does not exist', 'chain'],
    ] as const) {
      expect(d1TakeoverUnexecutedProof(status, error, false), `${status}: ${error}`).toBe(proof)
    }
  })

  it('treats transport, lost-job, poll-timeout and CAS/adoption outcomes as unknown', () => {
    expect(d1TakeoverUnexecutedProof('EXPIRED', 'dispatch deadline passed', true)).toBe('unknown')
    for (const error of [
      null,
      '',
      'request timeout',
      'transport: connection reset',
      'of-sql takeover non-JSON response',
      'takeover response missing takeoverId',
      'takeover job lost writer-side (OF_TAKEOVER_UNKNOWN_JOB: unknown takeoverId); retry the op to resume',
      'OF_TAKEOVER_UNAUTHORIZED: invalid service auth (HTTP 401)',
      'OF_TAKEOVER_NO_PERSISTENCE: takeover requires object-store persistence (HTTP 503)',
      'OF_TAKEOVER_TIMEOUT: takeover body read timed out (HTTP 408)',
      'OF_TAKEOVER_NO_ID: takeover id randomness unavailable (HTTP 500)',
      'OF_TAKEOVER_TOO_MANY_JOBS: too many takeover jobs (HTTP 429)',
      'object-store materialization failed: store unavailable',
      'local io: takeover work dir unavailable',
      'OF_TAKEOVER_DRAINING: of-sql is draining (HTTP 503)',
      'writer takeover gate: another takeover is already running',
      'live writer did not drain; takeover aborted before lease release',
      'writer database is open by a live writer',
      'expected epoch 4 does not match manifest epoch 2',
      'takeover did not finish within the op deadline; it may still complete writer-side (check database state before retrying)',
      'takeover CAS/adoption failed: store: object store unavailable',
      'takeover CAS/adoption failed: local io: rename generation',
      'takeover task panicked',
      'store: object store unavailable',
    ]) {
      expect(d1TakeoverUnexecutedProof('FAILED', error, false), String(error)).toBe('unknown')
    }
  })
})

describe('takeover ids', () => {
  it('generates a bounded identifiable id', () => {
    const id = generateD1TakeoverId()
    expect(id).toMatch(D1_TAKEOVER_ID_RE)
    expect(generateD1TakeoverId()).not.toBe(id)
  })
})
