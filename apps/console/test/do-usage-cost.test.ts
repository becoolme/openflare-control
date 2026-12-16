import { describe, expect, it } from 'vitest'
import { CLOUDFLARE_DO_COST, calculateDoUsageCost } from '~/utils/doUsageCost'

const usage = (over: Record<string, unknown> = {}) => ({
  rowsRead: 0,
  rowsWritten: 0,
  kvRowsReadEstimated: 0,
  kvRowsWrittenEstimated: 0,
  requests: { http: 0, rpc: 0, alarm: 0, wsUpgrade: 0, wsMessagesIn: 0 },
  activeSeconds: 0,
  ...over,
})

describe('calculateDoUsageCost', () => {
  it('bills incoming WebSocket messages at a 20:1 ratio, rounded up once', () => {
    const cost = calculateDoUsageCost(
      usage({
        requests: { http: 10, rpc: 5, alarm: 3, wsUpgrade: 2, wsMessagesIn: 41 },
      })
    )
    expect(cost.billableRequests).toBe(23)

    const exactRatio = calculateDoUsageCost(
      usage({ requests: { http: 0, rpc: 0, alarm: 0, wsUpgrade: 0, wsMessagesIn: 40 } })
    )
    expect(exactRatio.billableRequests).toBe(2)
  })

  it('converts active seconds to duration GB-s at the fixed 128 MB allocation', () => {
    const cost = calculateDoUsageCost(usage({ activeSeconds: 80 }))
    expect(cost.durationGbSeconds).toBeCloseTo(10)
    expect(cost.duration.usage).toBeCloseTo(10)
  })

  it('combines exact SQL rows with estimated KV rows', () => {
    const cost = calculateDoUsageCost(
      usage({ rowsRead: 100, kvRowsReadEstimated: 50, rowsWritten: 20, kvRowsWrittenEstimated: 7 })
    )
    expect(cost.rowsRead.usage).toBe(150)
    expect(cost.rowsWritten.usage).toBe(27)
  })

  it('subtracts each monthly free tier before applying the unit price', () => {
    const activeSeconds = 1_400_000 / CLOUDFLARE_DO_COST.memoryGb
    const cost = calculateDoUsageCost(
      usage({
        rowsRead: 26_000_000_000,
        rowsWritten: 51_000_000,
        requests: { http: 2_000_000, rpc: 0, alarm: 0, wsUpgrade: 0, wsMessagesIn: 0 },
        activeSeconds,
      })
    )

    expect(cost.requests.usage).toBe(2_000_000)
    expect(cost.requests.billable).toBe(1_000_000)
    expect(cost.requests.costUsd).toBeCloseTo(0.15)

    expect(cost.duration.usage).toBeCloseTo(1_400_000)
    expect(cost.duration.billable).toBe(1_000_000)
    expect(cost.duration.costUsd).toBeCloseTo(12.5)

    expect(cost.rowsRead.billable).toBe(1_000_000_000)
    expect(cost.rowsRead.costUsd).toBeCloseTo(1)
    expect(cost.rowsWritten.billable).toBe(1_000_000)
    expect(cost.rowsWritten.costUsd).toBeCloseTo(1)
    expect(cost.totalCostUsd).toBeCloseTo(14.65)
  })

  it('prices post-free-tier usage pro rata instead of rounding up to a unit', () => {
    const cost = calculateDoUsageCost(
      usage({
        requests: {
          http: CLOUDFLARE_DO_COST.requests.monthlyFree + 500_000,
          rpc: 0,
          alarm: 0,
          wsUpgrade: 0,
          wsMessagesIn: 0,
        },
        activeSeconds: (CLOUDFLARE_DO_COST.duration.monthlyFree + 1) / CLOUDFLARE_DO_COST.memoryGb,
      })
    )
    expect(cost.requests.afterFreeTier).toBe(500_000)
    expect(cost.requests.billable).toBe(500_000)
    expect(cost.requests.costUsd).toBeCloseTo(CLOUDFLARE_DO_COST.requests.usdPerUnit / 2)
    expect(cost.duration.afterFreeTier).toBeCloseTo(1)
    expect(cost.duration.costUsd).toBeCloseTo(
      CLOUDFLARE_DO_COST.duration.usdPerUnit / 1_000_000,
      10
    )
  })

  it('stays at zero inside every free tier', () => {
    const cost = calculateDoUsageCost(
      usage({
        rowsRead: 1_000,
        rowsWritten: 1_000,
        requests: { http: 1_000, rpc: 0, alarm: 0, wsUpgrade: 0, wsMessagesIn: 19 },
        activeSeconds: 1_000,
      })
    )
    expect(cost.totalCostUsd).toBe(0)
  })
})
