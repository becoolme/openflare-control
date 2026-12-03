import {
  VRT_DEFAULT_QUOTAS,
  VRT_MIN_CPU_MS,
  VRT_MAX_CPU_MS,
  VRT_MIN_MEMORY_MB,
  VRT_MAX_MEMORY_MB,
  VRT_MAX_SUBREQUESTS,
  VRT_MAX_OUTBOUND_CONNECTIONS,
  type VrtCellCapabilities,
  type VrtQuotasRecord,
} from 'openflare-control'

const dimensions = [
  ['cpuMs', VRT_MIN_CPU_MS, VRT_MAX_CPU_MS],
  ['memoryMb', VRT_MIN_MEMORY_MB, VRT_MAX_MEMORY_MB],
  ['subrequests', 0, VRT_MAX_SUBREQUESTS],
  ['outboundConnections', 0, VRT_MAX_OUTBOUND_CONNECTIONS],
] as const

export function quotaNeeds(quotas?: VrtQuotasRecord | null) {
  return {
    quotaDeviation:
      !!quotas && dimensions.some(([k]) => quotas[k] > 0 && quotas[k] !== VRT_DEFAULT_QUOTAS[k]),
    quotaOutboundDeviation:
      !!quotas && quotas.outboundConnections !== VRT_DEFAULT_QUOTAS.outboundConnections,
  }
}

export function describeLimits(quotas: VrtQuotasRecord | null, caps: VrtCellCapabilities | null) {
  return dimensions.map(([key, min, max]) => {
    const value = quotas?.[key] ?? null
    const defaultValue = VRT_DEFAULT_QUOTAS[key]
    const source =
      value === null
        ? 'unrecorded'
        : value === defaultValue
          ? 'default'
          : value === 0
            ? 'no_budget'
            : 'override'
    const required: (keyof VrtCellCapabilities)[] = []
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
