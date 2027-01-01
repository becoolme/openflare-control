import type { GitBuildVariable } from '~/composables/useConsoleApi'

/** Stable comparison shape for build-variable drafts. A missing secret value
 *  is significant: it means the plane's stored value is kept, while an empty
 *  string is a typed replacement. */
export function buildVariablesSnapshot(entries: readonly GitBuildVariable[]): string {
  return JSON.stringify(
    entries.map((entry) => ({
      name: entry.name,
      secret: entry.secret,
      ...(entry.value === undefined ? {} : { value: entry.value }),
    }))
  )
}
