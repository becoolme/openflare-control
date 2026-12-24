import {
  OF_DEFAULT_QUOTAS,
  OF_MIN_CPU_MS,
  OF_MAX_CPU_MS,
  OF_MIN_MEMORY_MB,
  OF_MAX_MEMORY_MB,
  OF_MAX_SUBREQUESTS,
  OF_MAX_OUTBOUND_CONNECTIONS,
  type OfCellCapabilities,
  type OfCellCapabilityKey,
  type OfQuotasRecord,
} from 'openflare-control'

const dimensions = [
  ['cpuMs', OF_MIN_CPU_MS, OF_MAX_CPU_MS],
  ['memoryMb', OF_MIN_MEMORY_MB, OF_MAX_MEMORY_MB],
  ['subrequests', 0, OF_MAX_SUBREQUESTS],
  ['outboundConnections', 0, OF_MAX_OUTBOUND_CONNECTIONS],
] as const

export function quotaNeeds(quotas?: OfQuotasRecord | null) {
  return {
    quotaDeviation:
      !!quotas && dimensions.some(([k]) => quotas[k] > 0 && quotas[k] !== OF_DEFAULT_QUOTAS[k]),
    quotaOutboundDeviation:
      !!quotas && quotas.outboundConnections !== OF_DEFAULT_QUOTAS.outboundConnections,
  }
}

export function describeLimits(quotas: OfQuotasRecord | null, caps: OfCellCapabilities | null) {
  return dimensions.map(([key, min, max]) => {
    const value = quotas?.[key] ?? null
    const defaultValue = OF_DEFAULT_QUOTAS[key]
    const source =
      value === null
        ? 'unrecorded'
        : value === defaultValue
          ? 'default'
          : value === 0
            ? 'no_budget'
            : 'override'
    const required: OfCellCapabilityKey[] = []
    if (source === 'override') required.push('quotas')
    if (key === 'outboundConnections' && value !== null && value !== defaultValue)
      required.push('quotasOutboundConnections')
    const support = !required.length
      ? 'not_required'
      : !caps
        ? 'unreported'
        : required.every((k) => caps[k])
          ? 'supported'
          : 'unsupported'
    return { key, min, max, defaultValue, value, source, required, support }
  })
}
