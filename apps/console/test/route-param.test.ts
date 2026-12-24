import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { paramText, queryText } from '~/utils/routeParam'

describe('paramText', () => {
  it('hands route params through exactly as the router decoded them', () => {
    expect(paramText('alpha-main')).toBe('alpha-main')
    expect(paramText(undefined)).toBe('')
    expect(paramText(null)).toBe('')
    expect(paramText(42)).toBe('42')
  })

  it('never decodes a second time: crafted and legitimate percent input survives', () => {
    // The crafted link input from the audit: vue-router decodes 100%25 once
    // into 100%; a second decodeURIComponent would throw URIError and abort
    // the page render through the layout crumbs.
    expect(paramText('100%')).toBe('100%')
    // A legitimate name fragment containing a percent-encoded-looking byte
    // sequence must not be corrupted either.
    expect(paramText('50%off')).toBe('50%off')
    expect(paramText('a%20b')).toBe('a%20b')
  })
})

describe('queryText', () => {
  it('reads a non-empty query string and ignores repeated or empty values', () => {
    expect(queryText('alpha')).toBe('alpha')
    expect(queryText(['first', 'second'])).toBe('first')
    expect(queryText('')).toBeNull()
    expect(queryText(undefined)).toBeNull()
    expect(queryText(null)).toBeNull()
    expect(queryText([])).toBeNull()
    expect(queryText(['', 'second'])).toBeNull()
  })
})

describe('page crumbs', () => {
  const pagesDir = join(__dirname, '..', 'app', 'pages')
  const vueFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry)
      if (statSync(path).isDirectory()) return vueFiles(path)
      return entry.endsWith('.vue') ? [path] : []
    })

  it('never double-decode route params (vue-router already decoded them once)', () => {
    const offenders: string[] = []
    for (const file of vueFiles(pagesDir)) {
      const source = readFileSync(file, 'utf8')
      if (/decodeURIComponent\(\s*String\(\s*(r|route)\.params\./.test(source)) {
        offenders.push(file)
      }
    }
    expect(offenders).toEqual([])
  })

  it('use the shared paramText helper for param-derived crumb labels', () => {
    const offenders: string[] = []
    for (const file of vueFiles(pagesDir)) {
      const source = readFileSync(file, 'utf8')
      if (!source.includes('paramText(')) continue
      if (!source.includes("from '~/utils/routeParam'")) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })

  it('marks param-derived crumb labels dynamic so resource names are not translated', () => {
    const offenders: string[] = []
    for (const file of vueFiles(pagesDir)) {
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/label:\s*paramText\([^)]*\)/g)) {
        const objectText = source.slice(match.index, match.index + 180)
        if (!objectText.includes('dynamic: true')) offenders.push(file)
      }
    }
    expect(offenders).toEqual([])
  })

  it('keeps the app name in every app-detail child crumb trail', () => {
    const detailDir = join(pagesDir, 'apps', '[name]')
    const offenders: string[] = []
    for (const file of vueFiles(detailDir)) {
      if (file.endsWith(join('[name]', 'index.vue'))) continue
      const source = readFileSync(file, 'utf8')
      if (!source.includes('paramText(r.params.name)')) offenders.push(file)
    }
    expect(offenders).toEqual([])
  })
})
