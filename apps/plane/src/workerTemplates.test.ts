import { describe, it, expect } from 'vitest'
import { normalizeVrtContainers } from 'openflare-control'
import {
  templateNames,
  planTemplate,
  templateBindings,
  templateContainers,
  templateCrons,
  templateDurableObjects,
  templateCompatibilityFlags,
} from './workerTemplates.js'

/* Every template ships source that tenants run verbatim — a syntax error
 * bricks the worker on the cell (config-load failure, rollout PARTIAL) and
 * only surfaces at runtime. Parse-check them all. */
describe('worker templates', () => {
  for (const name of templateNames) {
    it(`${name} source parses as a valid es module body`, () => {
      const plan = planTemplate(name, 'main.js', '2025-01-01')
      expect(
        () =>
          new Function(
            plan.source
              .replace(/^import .*$/gm, '')
              .replace('export default', 'const __default =')
              .replace('export class', 'class')
          )
      ).not.toThrow()
    })
    it(`${name} source has no raw newline inside a string literal`, () => {
      // The classic template-escaping bug: "\n" intended as a two-character
      // escape in the worker source gets written as a real newline inside a
      // string literal — always a syntax error in single/double-quoted strings.
      const src = planTemplate(name, 'main.js', '2025-01-01').source
      let quote: string | null = null
      for (let i = 0; i < src.length; i++) {
        const ch = src[i]!
        if (quote) {
          if (ch === '\\') {
            i++
            continue
          }
          if (ch === quote) quote = null
          else if (ch === '\n' && quote !== '`') {
            throw new Error(`raw newline inside ${quote}-quoted string at offset ${i}`)
          }
        } else if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch
        }
      }
    })
  }
  it('only the cron template ships a valid cron trigger', () => {
    for (const name of templateNames) {
      const crons = templateCrons(planTemplate(name, 'main.js', '2025-01-01'))
      expect(crons).toEqual(
        name === 'cron' ? [{ scheduleId: 'every-5-min', expression: '*/5 * * * *' }] : []
      )
    }
    expect(planTemplate('cron', 'main.js', '2025-01-01').source).toContain('async scheduled(')
  })
  it('the container template declares a SQLite DO class with a digest-pinned container', () => {
    for (const name of templateNames) {
      const plan = planTemplate(name, 'main.js', '2025-01-01')
      expect(templateCompatibilityFlags(plan)).toEqual(
        name === 'container' ? ['containers_pid_namespace'] : []
      )
      if (name !== 'container') {
        expect(templateContainers(plan)).toEqual([])
        continue
      }
      expect(templateDurableObjects(plan)).toEqual([{ className: 'Sandbox', enableSql: true }])
      expect(templateBindings(plan, 'team:box')).toEqual([
        { name: 'SANDBOX', type: 'DO', resourceId: 'team:box:Sandbox' },
      ])
      const containers = templateContainers(plan)
      const classes = new Map(templateDurableObjects(plan).map((d) => [d.className, d]))
      expect(normalizeVrtContainers(containers, classes)).toEqual(containers)
      expect(plan.source).toContain('export class Sandbox')
      expect(plan.source).toContain('env.SANDBOX')
    }
  })
})
