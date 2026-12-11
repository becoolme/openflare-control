/**
 * Per-class Durable Object usage totals and a Cloudflare list-price estimate.
 *
 * The plane writes the cell's per-window deltas as immutable resource-bucket
 * counters (`doRowsRead`, `doRequestsHttp`, …); the history endpoint sums them
 * per slot. The cost formula is deliberately pure and lives here, not in the
 * template, so the 20:1 WebSocket rule, the fixed 128 MB duration basis and
 * the free-tier subtraction are testable without a browser or a cell.
 */

export interface DoUsageSlot {
  startMs: number
  sampledAtMs: number | null
  values: Record<string, number | null> | null
  partial: boolean | null
}

export interface DoUsageTotals {
  requests: {
    http: number
    rpc: number
    alarm: number
    wsUpgrade: number
    wsMessagesIn: number
  }
  /** Exact SQLite rows read/written. */
  rowsRead: number
  rowsWritten: number
  /** The KV wrapper's estimates, kept separate so the UI can label them. */
  kvRowsReadEstimated: number
  kvRowsWrittenEstimated: number
  deleteAllCalls: number
  /** Approximate billable active seconds (128 MB basis when converted). */
  activeSeconds: number
  /** Windows the host could not fully measure; >0 means the totals are low. */
  incompleteWindows: number
  /** True when any sampled slot carried `partial`. */
  partial: boolean
}

export interface DoUsageCost {
  billableRequests: number
  billableRowsRead: number
  billableRowsWritten: number
  durationGbSeconds: number
  requestCost: number
  durationCost: number
  rowsReadCost: number
  rowsWrittenCost: number
  total: number
}

/**
 * Public Cloudflare Durable Objects list prices and free-tier allowances at
 * the time of writing. These are an estimate for an operator's dashboard, not
 * a bill: Cloudflare can change prices, and the KV row counts/duration are
 * approximations. Update this one object when the published prices move.
 */
export const DO_USAGE_PRICING = {
  freeRequests: 1_000_000,
  freeDurationGbSeconds: 400_000,
  freeRowsRead: 5_000_000,
  freeRowsWritten: 1_000_000,
  perMillionRequests: 0.15,
  perMillionGbSeconds: 12.5,
  perMillionRowsRead: 0.001,
  perMillionRowsWritten: 1.0,
} as const

const num = (slot: DoUsageSlot, key: string): number => {
  const value = slot.values?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

export function summarizeDoUsage(slots: readonly DoUsageSlot[]): DoUsageTotals {
  const totals: DoUsageTotals = {
    requests: { http: 0, rpc: 0, alarm: 0, wsUpgrade: 0, wsMessagesIn: 0 },
    rowsRead: 0,
    rowsWritten: 0,
    kvRowsReadEstimated: 0,
    kvRowsWrittenEstimated: 0,
    deleteAllCalls: 0,
    activeSeconds: 0,
    incompleteWindows: 0,
    partial: false,
  }
  for (const slot of slots) {
    if (slot.sampledAtMs === null || !slot.values) continue
    if (slot.partial === true) totals.partial = true
    totals.requests.http += num(slot, 'doRequestsHttp')
    totals.requests.rpc += num(slot, 'doRequestsRpc')
    totals.requests.alarm += num(slot, 'doRequestsAlarm')
    totals.requests.wsUpgrade += num(slot, 'doRequestsWsUpgrade')
    totals.requests.wsMessagesIn += num(slot, 'doWsMessagesIn')
    totals.rowsRead += num(slot, 'doRowsRead')
    totals.rowsWritten += num(slot, 'doRowsWritten')
    totals.kvRowsReadEstimated += num(slot, 'doKvRowsReadEstimated')
    totals.kvRowsWrittenEstimated += num(slot, 'doKvRowsWrittenEstimated')
    totals.deleteAllCalls += num(slot, 'doDeleteAllCalls')
    totals.activeSeconds += num(slot, 'doActiveSeconds')
    totals.incompleteWindows += num(slot, 'doUsageIncomplete')
  }
  return totals
}

/** 20 inbound WebSocket messages count as one billable request. */
export const billableRequestCount = (totals: DoUsageTotals): number =>
  totals.requests.http +
  totals.requests.rpc +
  totals.requests.alarm +
  totals.requests.wsUpgrade +
  Math.ceil(totals.requests.wsMessagesIn / 20)

const chargeable = (value: number, free: number): number => Math.max(0, value - free)
const atPrice = (value: number, perMillion: number): number => (value / 1_000_000) * perMillion

export function estimateDoUsageCost(totals: DoUsageTotals): DoUsageCost {
  const p = DO_USAGE_PRICING
  // Cloudflare bills SQLite DO duration as GB-s on a fixed 128 MB basis.
  const durationGbSeconds = totals.activeSeconds * 0.125
  const billableRequests = chargeable(billableRequestCount(totals), p.freeRequests)
  const billableRowsRead = chargeable(totals.rowsRead + totals.kvRowsReadEstimated, p.freeRowsRead)
  const billableRowsWritten = chargeable(
    totals.rowsWritten + totals.kvRowsWrittenEstimated,
    p.freeRowsWritten
  )
  const billableDuration = chargeable(durationGbSeconds, p.freeDurationGbSeconds)
  const requestCost = atPrice(billableRequests, p.perMillionRequests)
  const durationCost = atPrice(billableDuration, p.perMillionGbSeconds)
  const rowsReadCost = atPrice(billableRowsRead, p.perMillionRowsRead)
  const rowsWrittenCost = atPrice(billableRowsWritten, p.perMillionRowsWritten)
  return {
    billableRequests,
    billableRowsRead,
    billableRowsWritten,
    durationGbSeconds,
    requestCost,
    durationCost,
    rowsReadCost,
    rowsWrittenCost,
    total: requestCost + durationCost + rowsReadCost + rowsWrittenCost,
  }
}
