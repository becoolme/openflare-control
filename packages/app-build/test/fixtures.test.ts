import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { planAppBuild } from '../src/index.js'

const FIXTURES = fileURLToPath(new URL('./fixtures/apps', import.meta.url))

/** The real fixtures the release-matrix lane uploads and builds (issue #548). */
const EXPECTED = {
  angular: { framework: 'angular', port: 8080 },
  astro: { framework: 'astro', port: 4321 },
  cra: { framework: 'cra', port: 8080 },
  go: { framework: 'go', port: 8080 },
  next: { framework: 'next', port: 3000 },
  node: { framework: 'node', port: 3000 },
  nuxt: { framework: 'nuxt', port: 3000 },
  python: { framework: 'python', port: 8000 },
  static: { framework: 'static', port: 8080 },
  sveltekit: { framework: 'sveltekit', port: 3000 },
  'vite-spa': { framework: 'vite-spa', port: 8080 },
} as const

function readFixture(name: string): { files: string[]; contents: Map<string, Buffer> } {
  const directory = join(FIXTURES, name)
  const files: string[] = []
  const contents = new Map<string, Buffer>()
  const walk = (current: string) => {
    for (const entry of readdirSync(current).sort()) {
      const path = join(current, entry)
      const info = statSync(path)
      if (info.isDirectory()) walk(path)
      else if (info.isFile()) {
        const relativePath = relative(directory, path).split(sep).join('/')
        files.push(relativePath)
        contents.set(relativePath, readFileSync(path))
      }
    }
  }
  walk(directory)
  return { files, contents }
}

describe('release-matrix app fixtures', () => {
  it('covers every template family with a real fixture', () => {
    const found = readdirSync(FIXTURES, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    expect(found).toEqual(Object.keys(EXPECTED).sort())
  })

  it.each(Object.entries(EXPECTED))(
    'plans %s as a generated Dockerfile on its template port',
    async (name, expected) => {
      const fixture = readFixture(name)
      const result = await planAppBuild(
        {
          files: fixture.files,
          read: async (path) => fixture.contents.get(path)?.toString('utf8') ?? null,
        },
        { strategy: 'generated' }
      )
      if (!result.ok) throw new Error(`${name}: ${result.error.code} ${result.error.message}`)
      expect(result.plan.strategy).toBe('generated')
      expect(result.plan.detection?.framework).toBe(expected.framework)
      expect(result.plan.templateId).toBe(`${expected.framework}@1`)
      expect(result.plan.port).toBe(expected.port)
      expect(result.plan.dockerfile).toContain(`EXPOSE ${expected.port}`)
      expect(result.plan.dockerignore).toContain('node_modules')
    }
  )
})
