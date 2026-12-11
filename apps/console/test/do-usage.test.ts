import { describe, expect, it } from 'vitest'
import {
  billableRequestCount,
  DO_USAGE_PRICING,
  estimateDoUsageCost,
  summarizeDoUsage,
  type DoUsageSlot,
} from '~/utils/doUsage'

const slot = (over: Partial<DoUsageSlot> = {}): DoUsageSlot => {
  const values = {
    doRequestsHttp: 3,
    doRequestsRpc: 2,
    doRequestsAlarm: 1,
    doRequestsWsUpgrade: 4,
    doWsMessagesIn: 21,
    doRowsRead: 10,
    doRowsWritten: 5,
    doKvRowsReadEstimated: 2,
    doKvRowsWrittenEstimated: 1,
    doActiveSeconds: 8,
    doUsageIncomplete: 0,
    ...(over.values ?? {}),
  }
  return { startMs: 1_000, sampledAtMs: 2_000, partial: false, ...over, values }
}

describe('do usage estimate', () => {
  it('sums window deltas and splits SQL from KV estimates', () => {
    const totals = summarizeDoUsage([slot(), slot({ startMs: 3_000 })])
    expect(totals.requests).toEqual({ http: 6, rpc: 4, alarm: 2, wsUpgrade: 8, wsMessagesIn: 42 })
    expect(totals.rowsRead).toBe(20)
    expect(totals.rowsWritten).toBe(10)
    expect(totals.kvRowsReadEstimated).toBe(4)
    expect(totals.kvRowsWrittenEstimated).toBe(2)
    expect(totals.activeSeconds).toBe(16)
    expect(totals.partial).toBe(false)
    expect(totals.incompleteWindows).toBe(0)
  })

  it('bills inbound WebSocket messages at 20:1 and keeps the exact free-tier subtraction', () => {
    const totals = summarizeDoUsage([slot({ values: { doWsMessagesIn: 21 } })])
    // http 3 + rpc 2 + alarm 1 + wsUpgrade 4 + ceil(21/20)=2
    expect(billableRequestCount(totals)).toBe(12)
    expect(DO_USAGE_PRICING.freeRequests).toBe(1_000_000)
    expect(estimateDoUsageCost(totals).billableRequests).toBe(0)
  })

  it('converts active seconds at 128 MB and subtracts every free tier', () => {
    const totals = summarizeDoUsage([
      slot({
        values: {
          doActiveSeconds: 3_200_000,
          doRowsRead: 5_000_005,
          doRowsWritten: 1_000_002,
          doKvRowsReadEstimated: 0,
          doKvRowsWrittenEstimated: 0,
          doRequestsHttp: 1_000_010,
          doWsMessagesIn: 0,
          doRequestsRpc: 0,
          doRequestsAlarm: 0,
          doRequestsWsUpgrade: 0,
        },
      }),
    ])
    const cost = estimateDoUsageCost(totals)
    expect(cost.durationGbSeconds).toBe(400_000)
    expect(cost.billableRequests).toBe(10)
    expect(cost.billableRowsRead).toBe(5)
    expect(cost.billableRowsWritten).toBe(2)
    expect(cost.requestCost).toBeCloseTo((10 / 1_000_000) * 0.15, 12)
    expect(cost.durationCost).toBe(0)
    expect(cost.rowsReadCost).toBeCloseTo((5 / 1_000_000) * 0.001, 12)
    expect(cost.rowsWrittenCost).toBeCloseTo((2 / 1_000_000) * 1, 12)
    expect(cost.total).toBeCloseTo(0.000003505, 10)
  })

  it('marks a partial or incomplete window as a lower bound', () => {
    expect(summarizeDoUsage([slot({ partial: true })]).partial).toBe(true)
    expect(summarizeDoUsage([slot({ values: { doUsageIncomplete: 1 } })]).incompleteWindows).toBe(1)
  })
})
