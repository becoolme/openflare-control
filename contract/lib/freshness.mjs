/** Shared freshness predicate for eventually collected resource scans. It is
 * deliberately pure so planted negative controls can prove which failure the
 * checker localizes without needing a real stack.
 */
export function evaluateFreshStats(stats, actionMs, expected, { skewMs = 2_000 } = {}) {
  const reasons = []
  const sampledMs = stats?.sampledAt ? Date.parse(stats.sampledAt) : Number.NaN
  if (!Number.isFinite(sampledMs)) reasons.push('missing-or-invalid-sampledAt')
  else if (sampledMs < actionMs + skewMs) {
    reasons.push(
      `stale-sample:sampledAt=${stats.sampledAt},required>=${new Date(actionMs + skewMs).toISOString()}`
    )
  }
  for (const flag of ['stale', 'pending', 'truncated']) {
    if (stats?.[flag] !== false) reasons.push(`${flag}-not-false`)
  }
  if (stats?.error !== null) reasons.push(`error-not-null:${String(stats?.error)}`)
  if (stats?.objects !== expected.objects) {
    reasons.push(`objects-mismatch:expected=${expected.objects},actual=${String(stats?.objects)}`)
  }
  if (stats?.sizeBytes !== expected.sizeBytes) {
    reasons.push(
      `sizeBytes-mismatch:expected=${expected.sizeBytes},actual=${String(stats?.sizeBytes)}`
    )
  }
  return { ok: reasons.length === 0, reasons }
}
