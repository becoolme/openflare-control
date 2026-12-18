/**
 * Presentation helpers for the Browser Run console surface. Kept pure and
 * dependency-free so the mapping rules are unit-testable without mounting.
 */

/**
 * Map a failed Quick Action enqueue to actionable guidance. The plane answers
 * 409 both when the runner is missing (someone deprovisioned it in another
 * session, or the team never enabled it) and when it is degraded; the raw
 * server strings do not tell the operator which console control fixes the
 * situation, so rewrite them in terms of the runner button. Non-409 errors
 * (validation, capability mismatches) are already specific and pass through.
 */
export interface QuickActionGuidanceMessages {
  notProvisioned: string
  reprovisionSuffix: string
}

export function quickActionErrorGuidance(
  status: number | undefined,
  message: string,
  messages: QuickActionGuidanceMessages
): string {
  if (status !== 409) return message
  if (/not provisioned/i.test(message)) return messages.notProvisioned
  if (/reprovision/i.test(message)) return `${message} ${messages.reprovisionSuffix}`
  return message
}
