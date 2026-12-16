export type TeamQuotaLimitKey = 'requestsMonth' | 'cpuMsMonth' | 'workersMax'

export interface TeamQuotaFieldSpec {
  setting: TeamQuotaLimitKey
  /** The API accepts an explicit `null` (unlimited) for this field. */
  nullable?: boolean
}

const WORKERS_MAX_LIMIT = 2147483647

/**
 * Build the `quotas` patch for the team-threshold editor from the raw form
 * text and the stored values (both renderings of the current limits, with
 * `''` for no limit). Unchanged fields are omitted. Clearing a nullable
 * field (`workersMax`) back to `''` yields an explicit `null` — the only
 * value the API reads as "back to unlimited" — while clearing a
 * non-nullable field is reported invalid like any other non-number.
 */
export function teamQuotaPatch(
  form: Record<TeamQuotaLimitKey, string>,
  stored: Record<TeamQuotaLimitKey, string>,
  fields: readonly TeamQuotaFieldSpec[]
): {
  quotas: Partial<Record<TeamQuotaLimitKey, number | null>>
  invalid: TeamQuotaLimitKey[]
} {
  const quotas: Partial<Record<TeamQuotaLimitKey, number | null>> = {}
  const invalid: TeamQuotaLimitKey[] = []
  for (const f of fields) {
    const raw = form[f.setting]
    if (raw === stored[f.setting]) continue
    if (raw === '' && f.nullable) {
      quotas[f.setting] = null
      continue
    }
    const n = Number(raw)
    if (
      !/^\d+$/.test(raw) ||
      !Number.isSafeInteger(n) ||
      (f.setting === 'workersMax' && n > WORKERS_MAX_LIMIT)
    ) {
      invalid.push(f.setting)
      continue
    }
    quotas[f.setting] = n
  }
  return { quotas, invalid }
}
