import type { UiLintRule } from './checks.js'

/**
 * Accepted UI lint findings. Every entry needs a reason. Prefer fixing the UI
 * or marking the element with `data-lint-ignore="<rule>"` in the component;
 * use this list for cases the component cannot express.
 *
 * Fields are matched as substrings (or RegExp) against the violation.
 */
export interface AllowEntry {
  rule: UiLintRule
  where?: string | RegExp
  selector?: string | RegExp
  text?: string | RegExp
  reason: string
}

export const ALLOWLIST: readonly AllowEntry[] = [
  {
    rule: 'untranslated',
    text: 'Lint memory high',
    reason: 'Alert rule name seeded by the crawl: user data, not UI copy.',
  },
]
