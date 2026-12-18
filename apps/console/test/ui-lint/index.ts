/**
 * UI lint: generic layout + readability checks for any Playwright page.
 *
 *   const v = await lintPage(page, { where: '/workers' })
 *   const v2 = await lintPage(page, { where: '/workers dialog "Create"', root: '[role="dialog"]' })
 *
 * Layout rules run in-page (./checks.ts); text contrast uses axe-core's
 * WCAG `color-contrast` rule. Known, accepted findings go in ./allowlist.ts.
 */
import AxeBuilder from '@axe-core/playwright'
import type { Page } from 'playwright'
import { DEFAULT_CONFIG, inPageLint, type UiLintConfig, type UiLintRule } from './checks.js'
import { ALLOWLIST, type AllowEntry } from './allowlist.js'

export { DEFAULT_CONFIG, type UiLintRule } from './checks.js'

export interface Violation {
  rule: UiLintRule
  /** Where it was found: a route, optionally with the dialog name. */
  where: string
  selector: string
  text: string
  detail: string
}

export interface LintOptions {
  where: string
  /** Lint only inside this element (e.g. an open dialog). */
  root?: string
  config?: Partial<UiLintConfig>
  /** Skip axe contrast (it is the slowest check). */
  contrast?: boolean
  /** Report text below this contrast ratio. Default 3 ("unreadable"): the
   * WCAG floor for large text and UI parts. Use 4.5 for strict WCAG AA. */
  minContrast?: number
  allowlist?: readonly AllowEntry[]
}

export async function lintPage(page: Page, opts: LintOptions): Promise<Violation[]> {
  const cfg: UiLintConfig = { ...DEFAULT_CONFIG, ...opts.config, root: opts.root }
  const raw = await page.evaluate(inPageLint, cfg)
  const found: Violation[] = raw.map((v) => ({ ...v, where: opts.where }))

  if (opts.contrast !== false) {
    let axe = new AxeBuilder({ page }).withRules(['color-contrast'])
    if (opts.root) axe = axe.include(opts.root)
    const res = await axe.analyze()
    for (const v of res.violations)
      for (const n of v.nodes) {
        const data = (n.any[0]?.data ?? {}) as {
          contrastRatio?: number
          fgColor?: string
          bgColor?: string
        }
        const min = opts.minContrast ?? 3
        if (data.contrastRatio !== undefined && data.contrastRatio >= min) continue
        const target = n.target.map(String).join(' ')
        const optedOut = await page
          .locator(target)
          .first()
          .evaluate(
            (el) => !!el.closest('[data-lint-ignore~="contrast"], [data-lint-ignore~="all"]')
          )
          .catch(() => false)
        if (optedOut) continue
        found.push({
          rule: 'contrast',
          where: opts.where,
          selector: target,
          text: (n.html.replace(/<[^>]+>/g, '').trim() || n.html).slice(0, 40),
          detail: `contrast ${data.contrastRatio ?? '?'}:1 (needs ${min}:1), ${data.fgColor} on ${data.bgColor}`,
        })
      }
  }

  const allow = opts.allowlist ?? ALLOWLIST
  return found.filter((v) => !allow.some((a) => allows(a, v)))
}

function allows(a: AllowEntry, v: Violation) {
  if (a.rule !== v.rule) return false
  const m = (p: string | RegExp | undefined, s: string) =>
    p === undefined || (typeof p === 'string' ? s.includes(p) : p.test(s))
  return m(a.where, v.where) && m(a.selector, v.selector) && m(a.text, v.text)
}

/** Stable key for de-duplicating the same finding seen on many pages. */
export const violationKey = (v: Violation) =>
  `${v.rule}|${v.selector}|${v.detail.replace(/\d+/g, 'N')}`

export function formatViolations(vs: readonly Violation[]) {
  const byRule = new Map<string, Violation[]>()
  for (const v of vs) byRule.set(v.rule, [...(byRule.get(v.rule) ?? []), v])
  const lines: string[] = []
  for (const [rule, list] of byRule) {
    lines.push(`\n[${rule}] ${list.length}`)
    for (const v of list)
      lines.push(`  ${v.where}\n    ${v.selector}${v.text ? ` "${v.text}"` : ''}\n    ${v.detail}`)
  }
  return lines.join('\n')
}
