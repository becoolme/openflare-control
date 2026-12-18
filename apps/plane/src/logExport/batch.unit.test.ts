import { describe, expect, it } from 'vitest'
import {
  buildLogExportBatch,
  logExportBackoffMs,
  logExportObjectKey,
  logExportPositionsForDelivered,
  OversizedLogExportRecordError,
} from './batch.js'
import { observabilityLogRecord } from '../logstore/exportRecord.js'
import type { WrittenLogRecord } from '../logstore/types.js'

function row(overrides: Partial<WrittenLogRecord> = {}): WrittenLogRecord {
  return {
    id: '2026-01-10:1',
    cellId: 'cell-a',
    day: '2026-01-10',
    rowId: 1,
    exportOrderId: 1,
    workerId: 'team-a:api',
    teamId: 'team-a',
    bootId: 'boot-1',
    seq: 1,
    tsMs: Date.parse('2026-01-10T12:00:00Z'),
    level: 'info',
    kind: 'log',
    message: 'hello',
    outcome: null,
    status: null,
    code: null,
    truncated: false,
    invocationId: null,
    meta: null,
    fields: null,
    trigger: null,
    method: null,
    url: null,
    cpuMs: null,
    wallMs: null,
    scriptVersion: null,
    clientIp: null,
    country: null,
    asn: null,
    ...overrides,
  }
}

describe('buildLogExportBatch', () => {
  it('serializes whole records as NDJSON with a deterministic delivery id', () => {
    const rows = [row(), row({ id: '2026-01-10:2', rowId: 2, seq: 2 })]
    const batch = buildLogExportBatch(rows, 10, 1024 * 1024)
    expect(batch.payload).toBe(
      rows.map((entry) => JSON.stringify(observabilityLogRecord(entry))).join('\n') + '\n'
    )
    expect(batch.bytes).toBe(Buffer.byteLength(batch.payload, 'utf8'))
    expect(batch.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(batch.deliveryId).toBe(`logexp_${batch.sha256.slice(0, 40)}`)
    expect(buildLogExportBatch(rows, 10, 1024 * 1024).deliveryId).toBe(batch.deliveryId)
    expect(batch.truncatedByBytes).toBe(false)
  })

  it('stops before the byte cap without splitting a record', () => {
    const first = row({ message: 'a'.repeat(100) })
    const second = row({ id: '2026-01-10:2', rowId: 2, seq: 2, message: 'b'.repeat(100) })
    const firstBytes = Buffer.byteLength(JSON.stringify(observabilityLogRecord(first)), 'utf8') + 1
    const batch = buildLogExportBatch([first, second], 10, firstBytes + 10)
    expect(batch.records).toEqual([first])
    expect(batch.truncatedByBytes).toBe(true)
  })

  it('rejects a single record larger than the transport cap instead of dropping it', () => {
    expect(() => buildLogExportBatch([row()], 10, 10)).toThrow(OversizedLogExportRecordError)
  })
})

describe('logExportPositionsForDelivered', () => {
  it('keeps only scan watermarks before a byte-trimmed delivery prefix', () => {
    const one = row({ exportOrderId: 2 })
    const two = row({ id: '2026-01-10:3', rowId: 3, exportOrderId: 3, seq: 2 })
    const laterDay = row({
      id: '2026-01-11:1',
      rowId: 1,
      exportOrderId: 1,
      day: '2026-01-11',
      seq: 3,
    })
    const positions = logExportPositionsForDelivered(
      [one, two, laterDay],
      {
        '2026-01-10': { orderId: 8, generation: 'g1' },
        '2026-01-11': { orderId: 4, generation: 'g2' },
      },
      [one]
    )
    expect(positions).toEqual({ '2026-01-10': { orderId: 2, generation: 'g1' } })
  })

  it('keeps completed earlier days when the first undelivered row is in a later day', () => {
    const one = row({ exportOrderId: 2 })
    const laterDay = row({
      id: '2026-01-11:1',
      rowId: 1,
      exportOrderId: 1,
      day: '2026-01-11',
      seq: 2,
    })
    expect(
      logExportPositionsForDelivered(
        [one, laterDay],
        {
          '2026-01-10': { orderId: 8, generation: 'g1' },
          '2026-01-11': { orderId: 4, generation: 'g2' },
        },
        [one]
      )
    ).toEqual({ '2026-01-10': { orderId: 8, generation: 'g1' } })
  })
})

describe('delivery retry helpers', () => {
  it('uses bounded exponential backoff', () => {
    expect(logExportBackoffMs(1)).toBe(5_000)
    expect(logExportBackoffMs(2)).toBe(10_000)
    expect(logExportBackoffMs(8)).toBe(5 * 60_000)
    expect(logExportBackoffMs(100)).toBe(5 * 60_000)
  })

  it('builds deterministic safe object keys', () => {
    const key = logExportObjectKey({
      teamId: 'team-a',
      workerId: 'team-a:api',
      exportId: 'abc123',
      firstTsMs: Date.parse('2026-01-10T12:00:00Z'),
      sha256: 'f'.repeat(64),
    })
    expect(key).toBe(`team-a/team-a-api/2026/01/10/abc123-${'f'.repeat(64)}.ndjson`)
  })
})
