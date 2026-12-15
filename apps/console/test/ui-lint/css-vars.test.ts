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

function cssBlock(css: string, selector: string): string {
  const start = css.indexOf(selector)
  if (start < 0) throw new Error(`missing ${selector}`)
  const open = css.indexOf('{', start)
  const close = css.indexOf('\n}', open)
  return css.slice(open, close)
}

function token(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\b`))
  if (!match?.[1]) throw new Error(`missing ${name}`)
  return match[1]
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
  const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
}

function contrast(a: string, b: string): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (lighter + 0.05) / (darker + 0.05)
}

describe('css variables', () => {
  it('--t4 small text meets WCAG AA on both theme surfaces', () => {
    const css = readFileSync(join(APP, 'assets/css/shell.css'), 'utf8')
    for (const [name, selector] of [
      ['dark', ':root'],
      ['light', ":root[data-theme='light']"],
    ] as const) {
      const block = cssBlock(css, selector)
      const foreground = token(block, '--t4')
      for (const surface of ['--bg', '--s1'] as const) {
        expect(
          contrast(foreground, token(block, surface)),
          `${name} --t4 on ${surface}`
        ).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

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
