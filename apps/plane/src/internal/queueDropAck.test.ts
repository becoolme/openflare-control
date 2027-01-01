import { describe, expect, it } from 'vitest'
import { QUEUE_DROP_NOOP_REASON, normalizeQueueDropAck } from './queueDropAck.js'

describe('normalizeQueueDropAck', () => {
  it('accepts a real drop unchanged', () => {
    expect(normalizeQueueDropAck('DONE', { success: true, dropped: true }, null, true)).toEqual({
      status: 'DONE',
      result: { success: true, dropped: true },
      error: null,
    })
  })

  it('records an explicit reason for an untouched queue no-op', () => {
    expect(normalizeQueueDropAck('DONE', { success: true, dropped: false }, null, false)).toEqual({
      status: 'DONE',
      result: { success: true, dropped: false, reason: QUEUE_DROP_NOOP_REASON },
      error: null,
    })
  })

  it('fails a no-op when the plane observed queue state', () => {
    const normalized = normalizeQueueDropAck('DONE', { success: true, dropped: false }, null, true)
    expect(normalized.status).toBe('FAILED')
    expect(normalized.result).toEqual({ success: true, dropped: false })
    expect(normalized.error).toContain('observed queue state')
  })

  it('trusts a cell-supplied reason even when state was observed', () => {
    expect(
      normalizeQueueDropAck(
        'DONE',
        { success: true, dropped: false, reason: 'already-dropped' },
        null,
        true
      )
    ).toEqual({
      status: 'DONE',
      result: { success: true, dropped: false, reason: 'already-dropped' },
      error: null,
    })
  })

  it('fails a DONE ack that reports success:false', () => {
    const normalized = normalizeQueueDropAck(
      'DONE',
      { success: false, error: 'drop failed' },
      null,
      false
    )
    expect(normalized.status).toBe('FAILED')
    expect(normalized.error).toBe('queue DROP ack reported failure: drop failed')
  })

  it('fails a success result without a dropped flag', () => {
    const normalized = normalizeQueueDropAck('DONE', { success: true }, null, false)
    expect(normalized.status).toBe('FAILED')
    expect(normalized.error).toContain('did not report dropped')
  })

  it('fails a DONE ack without a result and stores a null result', () => {
    const normalized = normalizeQueueDropAck('DONE', undefined, null, false)
    expect(normalized).toEqual({
      status: 'FAILED',
      result: null,
      error: 'queue DROP ack reported DONE without a result object',
    })
  })

  it('leaves non-DONE acks unchanged', () => {
    expect(
      normalizeQueueDropAck('FAILED', { success: true, dropped: true }, 'cell failed', true)
    ).toEqual({
      status: 'FAILED',
      result: { success: true, dropped: true },
      error: 'cell failed',
    })
  })
})
