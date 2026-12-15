/** Capability keys a worker template still needs.
 *
 * `null` capabilities mean the cell has not reported its inventory yet (or an
 * older plane returned no report): every required bit is missing, matching
 * the plane's `missingCapabilities`. While the cell list is still loading,
 * `loaded` is false and no template is marked unavailable.
 */
export function missingTemplateCapabilities(
  requires: readonly string[] | undefined,
  capabilities: Record<string, unknown> | null | undefined,
  loaded = true
): string[] {
  if (!loaded) return []
  return (requires ?? []).filter((key) => capabilities?.[key] !== true)
}
