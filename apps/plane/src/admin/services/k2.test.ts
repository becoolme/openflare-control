import { describe, expect, it } from 'vitest'
import { k2ErrorStatus, translateK2Batch } from './k2.js'

describe('translateK2Batch', () => {
  it('converts hex record content to base64 and keeps seq/headers', () => {
    const content = Buffer.from('hello k2').toString('hex')
    const out = translateK2Batch({
      batchId: 'b'.repeat(32),
      leasedUntilMs: 1234,
      records: [{ seq: 7, timestampMs: 999, content, headers: { 'event-type': 'order.created' } }],
    })
    expect(out.batchId).toBe('b'.repeat(32))
    expect(out.leasedUntilMs).toBe(1234)
    expect(out.records).toEqual([
      {
        seq: 7,
        timestampMs: 999,
        content: Buffer.from('hello k2').toString('base64'),
        headers: { 'event-type': 'order.created' },
      },
    ])
  })

  it('renders the empty batch shape', () => {
    expect(translateK2Batch({ batchId: null, leasedUntilMs: null, records: [] })).toEqual({
      batchId: null,
      leasedUntilMs: null,
      records: [],
    })
    expect(translateK2Batch(undefined)).toEqual({
      batchId: null,
      leasedUntilMs: null,
      records: [],
    })
  })

  it('defaults missing headers to an empty map', () => {
    const out = translateK2Batch({
      batchId: null,
      leasedUntilMs: null,
      records: [{ seq: 1, timestampMs: 2, content: '00ff' }],
    })
    expect(out.records[0]).toEqual({
      seq: 1,
      timestampMs: 2,
      content: Buffer.from([0x00, 0xff]).toString('base64'),
      headers: {},
    })
  })
})

describe('k2ErrorStatus', () => {
  it('mirrors the backend status table', () => {
    expect(k2ErrorStatus('OF_K2_INVALID')).toBe(400)
    expect(k2ErrorStatus('OF_K2_NOT_FOUND')).toBe(404)
    expect(k2ErrorStatus('OF_K2_CONFLICT')).toBe(422)
    expect(k2ErrorStatus('OF_K2_SLOTS_FULL')).toBe(429)
    expect(k2ErrorStatus('OF_K2_LEASE_LOST')).toBe(409)
    expect(k2ErrorStatus('OF_K2_TOO_LARGE')).toBe(413)
    expect(k2ErrorStatus('OF_K2_DROPPED')).toBe(410)
    expect(k2ErrorStatus('OF_UNAVAILABLE')).toBe(503)
    expect(k2ErrorStatus('OF_K2_BACKEND_ERROR')).toBe(502)
  })
})
