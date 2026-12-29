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
  {
    rule: 'untranslated',
    selector: 'span.su-row-name',
    reason:
      'Step-up action descriptions come from the plane catalog (stepUp/catalog.ts) in English; follow-up: map them by action id in utils/serverCopy.ts, as notification events already are.',
  },
  // Other English the plane API sends as display text (same serverCopy.ts follow-up).
  {
    rule: 'untranslated',
    where: '/browser-run',
    selector: 'td.muted',
    reason: 'Capability notes from admin/browserRun.ts.',
  },
  {
    rule: 'untranslated',
    selector: 'button.card.nc-tpl > span.muted',
    reason: 'Template descriptions from the generated container template catalog.',
  },
  {
    rule: 'untranslated',
    text: /^(Passkeys need CONSOLE_PUBLIC_ORIGIN|the runtime has not reported queue|A backup job is already pending)/,
    reason:
      'Status and error messages written by the plane (mfa/passkeys.ts, admin/stats.ts, admin/backups.ts).',
  },
]
