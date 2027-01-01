import { formatNumber } from './format'

export const CLOUDFLARE_DO_COST = {
  memoryGb: 0.125,
  websocketMessagesPerRequest: 20,
  requests: { monthlyFree: 1_000_000, unit: 1_000_000, usdPerUnit: 0.15 },
  duration: { monthlyFree: 400_000, unit: 1_000_000, usdPerUnit: 12.5 },
  rowsRead: { monthlyFree: 25_000_000_000, unit: 1_000_000, usdPerUnit: 0.001 },
  rowsWritten: { monthlyFree: 50_000_000, unit: 1_000_000, usdPerUnit: 1 },
} as const

export interface DoUsageCostInput {
  rowsRead: number
  rowsWritten: number
  kvRowsReadEstimated: number
  kvRowsWrittenEstimated: number
  requests: {
    http: number
    rpc: number
    alarm: number
    wsUpgrade: number
    wsMessagesIn: number
  }
  activeSeconds: number
}

export interface DoUsageCharge {
  usage: number
  freeTier: number
  afterFreeTier: number
  billable: number
  unit: number
  usdPerUnit: number
  costUsd: number
}

export interface DoUsageCost {
  billableRequests: number
  durationGbSeconds: number
  requests: DoUsageCharge
  duration: DoUsageCharge
  rowsRead: DoUsageCharge
  rowsWritten: DoUsageCharge
  totalCostUsd: number
}

interface PriceRule {
  monthlyFree: number
  unit: number
  usdPerUnit: number
}

// Cloudflare meters these dimensions pro rata ("$X per million"), so a usage
// just past the free tier costs a fraction of one unit, not a whole unit.
function charge(usage: number, rule: PriceRule): DoUsageCharge {
  const afterFreeTier = Math.max(0, usage - rule.monthlyFree)
  return {
    usage,
    freeTier: rule.monthlyFree,
    afterFreeTier,
    billable: afterFreeTier,
    unit: rule.unit,
    usdPerUnit: rule.usdPerUnit,
    costUsd: (afterFreeTier / rule.unit) * rule.usdPerUnit,
  }
}

export function calculateDoUsageCost(input: DoUsageCostInput): DoUsageCost {
  const billableRequests =
    input.requests.http +
    input.requests.rpc +
    input.requests.alarm +
    input.requests.wsUpgrade +
    Math.ceil(input.requests.wsMessagesIn / CLOUDFLARE_DO_COST.websocketMessagesPerRequest)
  const durationGbSeconds = input.activeSeconds * CLOUDFLARE_DO_COST.memoryGb
  const requests = charge(billableRequests, CLOUDFLARE_DO_COST.requests)
  const duration = charge(durationGbSeconds, CLOUDFLARE_DO_COST.duration)
  const rowsRead = charge(input.rowsRead + input.kvRowsReadEstimated, CLOUDFLARE_DO_COST.rowsRead)
  const rowsWritten = charge(
    input.rowsWritten + input.kvRowsWrittenEstimated,
    CLOUDFLARE_DO_COST.rowsWritten
  )
  return {
    billableRequests,
    durationGbSeconds,
    requests,
    duration,
    rowsRead,
    rowsWritten,
    totalCostUsd: requests.costUsd + duration.costUsd + rowsRead.costUsd + rowsWritten.costUsd,
  }
}

export function formatUsd(value: number): string {
  return formatNumber(value, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: Math.abs(value) < 1 ? 4 : 2,
  })
}
