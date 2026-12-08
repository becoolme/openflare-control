// @vitest-environment node
/**
 * Static theme check: every `var(--x)` in the console's styles and templates
 * must name a custom property that is defined somewhere (CSS, a style
 * binding, or setProperty). An undefined variable silently falls back to its
 * hard-coded default, which is how off-theme controls (a dark input on the
 * light theme, a stray blue button) slip in.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const APP = join(__dirname, '../../app')

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory()
      ? files(join(dir, d.name))
      : /\.(vue|css|ts)$/.test(d.name)
        ? [join(dir, d.name)]
        : []
  )
}

describe('css variables', () => {
  it('every var(--x) used in app/ is defined', () => {
    const defined = new Set<string>()
    const used: { name: string; at: string }[] = []
    for (const f of files(APP)) {
      const src = readFileSync(f, 'utf8')
      // `--x: …` in CSS, `'--x': …` in a style binding, setProperty('--x', …)
      for (const m of src.matchAll(/(--[\w-]+)['"]?\s*:|setProperty\(\s*['"](--[\w-]+)/g))
        defined.add(m[1] ?? m[2])
      src.split('\n').forEach((line, i) => {
        for (const m of line.matchAll(/var\(\s*(--[\w-]+)/g))
          used.push({ name: m[1], at: `${relative(APP, f)}:${i + 1}` })
      })
    }
    const undefinedVars = used.filter((u) => !defined.has(u.name)).map((u) => `${u.name} (${u.at})`)
    expect(undefinedVars, 'use a theme token from assets/css/shell.css instead').toEqual([])
  })
})
