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
export function quickActionErrorGuidance(status: number | undefined, message: string): string {
  if (status !== 409) return message
  if (/not provisioned/i.test(message)) {
    return 'The Browser Run runner is not enabled for this team — another session may have removed it. Enable the runner first, then run the action again.'
  }
  if (/reprovision/i.test(message)) {
    return `${message} Use the runner button above, then run the action again.`
  }
  return message
}
