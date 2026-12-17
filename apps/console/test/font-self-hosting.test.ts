// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = process.cwd()
const config = readFileSync(join(root, 'nuxt.config.ts'), 'utf8')

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name)
    return entry.isDirectory() ? walk(file) : [file]
  })
}

describe('self-hosted console fonts', () => {
  it('bundles the Geist weights that the external stylesheet requested', () => {
    for (const weight of ['400', '500', '600', '700']) {
      expect(config).toContain(`'@fontsource/geist/${weight}.css'`)
    }
    for (const weight of ['400', '500']) {
      expect(config).toContain(`'@fontsource/geist-mono/${weight}.css'`)
    }
  })

  it('has no runtime dependency on Google Fonts', () => {
    const securityHeaders = readFileSync(join(root, 'server/securityHeaders.mjs'), 'utf8')
    for (const source of [config, securityHeaders]) {
      expect(source).not.toContain('fonts.googleapis.com')
      expect(source).not.toContain('fonts.gstatic.com')
    }
    expect(securityHeaders).toContain('"font-src \'self\'"')
  })

  it('ships the font licenses with the static console', () => {
    for (const family of ['geist', 'geist-mono']) {
      expect(readFileSync(join(root, 'brand/licenses', `${family}-LICENSE.txt`), 'utf8')).toBe(
        readFileSync(join(root, 'node_modules', '@fontsource', family, 'LICENSE'), 'utf8')
      )
    }
  })

  const builtRoot = join(root, '.output', 'public')
  it.skipIf(!existsSync(join(builtRoot, 'index.html')))(
    'emits local font files and no Google Fonts references in the built output',
    () => {
      const files = walk(builtRoot)
      const googleReferences: string[] = []
      for (const file of files) {
        const content = readFileSync(file)
        if (content.includes('fonts.googleapis.com') || content.includes('fonts.gstatic.com')) {
          googleReferences.push(relative(builtRoot, file))
        }
      }
      expect(googleReferences).toEqual([])

      const css = files
        .filter((file) => file.endsWith('.css'))
        .map((file) => readFileSync(file, 'utf8'))
        .join('\n')
      expect(css).not.toContain('data:font/')
      const faces = [...css.matchAll(/@font-face\{([^}]+)\}/g)].map((match) => match[1]!)
      const weightsFor = (family: string) => {
        const familyPattern = new RegExp(`font-family:\\s*["']?${family}["']?\\s*;`)
        return [
          ...new Set(
            faces
              .filter((face) => familyPattern.test(face))
              .map((face) => /font-weight:\s*(\d+)/.exec(face)?.[1] ?? '')
          ),
        ].sort()
      }
      expect(weightsFor('Geist')).toEqual(['400', '500', '600', '700'])
      expect(weightsFor('Geist Mono')).toEqual(['400', '500'])

      for (const weight of ['400', '500', '600', '700']) {
        expect(
          files.some((file) => {
            const name = basename(file)
            return name.startsWith(`geist-latin-${weight}-normal.`) && name.endsWith('.woff2')
          }),
          `Geist ${weight} woff2`
        ).toBe(true)
      }
      for (const weight of ['400', '500']) {
        expect(
          files.some((file) => {
            const name = basename(file)
            return name.startsWith(`geist-mono-latin-${weight}-normal.`) && name.endsWith('.woff2')
          }),
          `Geist Mono ${weight} woff2`
        ).toBe(true)
      }
      expect(files).toContain(join(builtRoot, 'licenses/geist-LICENSE.txt'))
      expect(files).toContain(join(builtRoot, 'licenses/geist-mono-LICENSE.txt'))
    }
  )
})
