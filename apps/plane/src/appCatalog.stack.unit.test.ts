import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  catalogStackOf,
  catalogTemplateById,
  listCatalogTemplates,
  resetCatalogCacheForTests,
} from './appCatalog.js'

const fixtureDir = path.join(import.meta.dirname, '..', 'test-fixtures')
const stackFixture = path.join(fixtureDir, 'app-catalog-stack.v1.json')
const plainFixture = path.join(fixtureDir, 'app-catalog.v1.json')
const bundled = path.join(import.meta.dirname, 'appCatalog.default.v1.json')

const previous = process.env.OPENFLARE_APP_CATALOG_FILE
const tmp = mkdtempSync(path.join(tmpdir(), 'catalog-stack-'))
afterEach(() => {
  if (previous === undefined) delete process.env.OPENFLARE_APP_CATALOG_FILE
  else process.env.OPENFLARE_APP_CATALOG_FILE = previous
  resetCatalogCacheForTests()
})
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }))

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
function load(file: string, mutate?: (bundle: Json) => void) {
  const bundle = JSON.parse(readFileSync(file, 'utf8'))
  mutate?.(bundle)
  const out = path.join(tmp, `bundle-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(out, JSON.stringify(bundle))
  process.env.OPENFLARE_APP_CATALOG_FILE = out
  resetCatalogCacheForTests()
  return listCatalogTemplates()
}
const stackOf = (b: Json) => b.templates[0].stack
const rejects = (mutate: (b: Json) => void, file = stackFixture) =>
  expect(() => load(file, mutate)).toThrow()

describe('catalog stack bundles', () => {
  it('loads a stack template', () => {
    load(stackFixture)
    const template = catalogTemplateById('acme-demo-stack')!
    expect(catalogStackOf(template)!.services.map((s) => s.key)).toEqual(['db', 'web'])
    expect(catalogStackOf(template)!.services.find((s) => s.primary)!.key).toBe('web')
  })

  it('returns null from catalogStackOf for single-service templates', () => {
    load(plainFixture)
    expect(catalogStackOf(catalogTemplateById('acme-notes')!)).toBeNull()
  })

  it('rejects recipe and stack together', () =>
    rejects((b) => {
      b.templates[0].recipe = stackOf(b).services[0].recipe
    }))

  it('rejects a compatible template with neither recipe nor stack', () =>
    rejects((b) => {
      delete b.templates[0].stack
    }))

  it('rejects a non-compatible template carrying a stack', () =>
    rejects((b) => {
      b.templates[0].status = 'blocked-platform'
    }))

  it('rejects zero or two primaries', () => {
    rejects((b) => delete stackOf(b).services[1].primary)
    rejects((b) => (stackOf(b).services[0].primary = true))
  })

  it('rejects an unknown dependsOn key', () =>
    rejects((b) => stackOf(b).services[1].dependsOn.push('cache')))

  it('rejects a dependsOn cycle', () => {
    rejects((b) => stackOf(b).services[0].dependsOn.push('web'))
    rejects((b) => stackOf(b).services[1].dependsOn.push('web'))
  })

  it('rejects duplicate service keys', () =>
    rejects((b) => {
      stackOf(b).services[0].key = 'web'
      stackOf(b).services[1].dependsOn = []
    }))

  it('rejects a service key that is not a DNS label', () =>
    rejects((b) => {
      stackOf(b).services[0].key = 'DB_1'
      stackOf(b).services[1].dependsOn = ['DB_1']
    }))

  it('rejects a token name used at both stack and service level', () =>
    rejects((b) => {
      const dup = stackOf(b).tokens[0]
      stackOf(b).services[0].recipe.tokens.push({ ...dup })
    }))

  it('rejects serviceHost naming an unknown service', () =>
    rejects((b) => {
      stackOf(b).tokens.find((t: Json) => t.helper === 'serviceHost').service = 'nope'
    }))

  it('rejects serviceHost without a service', () =>
    rejects((b) => {
      delete stackOf(b).tokens.find((t: Json) => t.helper === 'serviceHost').service
    }))

  it('rejects features.multiService/serviceCount mismatch', () => {
    rejects((b) => (b.templates[0].features.multiService = false))
    rejects((b) => (b.templates[0].features.serviceCount = 3))
  })

  it('rejects a serviceHost token in a single-service recipe', () =>
    rejects((b) => {
      const recipe = b.templates.find((t: Json) => t.id === 'acme-notes').recipe
      recipe.tokens.push({
        token: '__OPENFLARE_GENERATED_99__',
        helper: 'serviceHost',
        service: 'db',
        sensitive: false,
      })
    }, plainFixture))

  it('rejects a sensitive token outside secrets (stack)', () =>
    rejects((b) => {
      const db = stackOf(b).services[0].recipe
      db.env.push({ name: 'LEAK', value: stackOf(b).tokens[0].token })
    }))

  it('rejects a sensitive token outside secrets (single-service recipe)', () =>
    rejects((b) => {
      const recipe = b.templates.find((t: Json) => t.id === 'acme-notes').recipe
      recipe.env.push({ name: 'LEAK', value: recipe.tokens.find((t: Json) => t.sensitive).token })
    }, plainFixture))

  it('still loads the bundled catalog', () => {
    process.env.OPENFLARE_APP_CATALOG_FILE = bundled
    resetCatalogCacheForTests()
    expect(listCatalogTemplates()).toHaveLength(14)
  })
})
