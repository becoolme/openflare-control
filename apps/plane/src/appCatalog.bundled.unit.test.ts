/**
 * Validity contract for the bundled default catalog. These tests are the
 * curation gate: every template shipped to operators must expand through the
 * real recipe machinery, carry pinned images, describe every configurable
 * key in settings and keep generated secrets write-only.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from 'vitest'
import { expandCatalogTemplate, resetCatalogCacheForTests } from './appCatalog.js'

const bundlePath = path.join(import.meta.dirname, 'appCatalog.default.v1.json')
const bundle = JSON.parse(readFileSync(bundlePath, 'utf8'))

function withBundledCatalog(fn: () => void) {
  const previous = process.env.OPENFLARE_APP_CATALOG_FILE
  process.env.OPENFLARE_APP_CATALOG_FILE = bundlePath
  resetCatalogCacheForTests()
  try {
    fn()
  } finally {
    if (previous === undefined) delete process.env.OPENFLARE_APP_CATALOG_FILE
    else process.env.OPENFLARE_APP_CATALOG_FILE = previous
    resetCatalogCacheForTests()
  }
}

const expandBundled = (id: string, values: Record<string, string> = {}) =>
  expandCatalogTemplate(
    {
      name: 'catalogcheck',
      template: { source: 'catalog', id },
      templateInput: { values },
    },
    { managedHostnameFor: (portName) => `catalogcheck-${portName}.example.com` }
  )

test('bundled catalog carries unique template ids', () => {
  const ids = bundle.templates.map((entry: { id: string }) => entry.id)
  expect(new Set(ids).size).toBe(ids.length)
})

test('every bundled template is compatible-current with a recipe', () => {
  for (const template of bundle.templates) {
    expect(template.status, template.id).toBe('compatible-current')
    expect(template.recipe, template.id).toBeTruthy()
  }
})

test('every bundled image reference is pinned to an explicit tag', () => {
  for (const template of bundle.templates) {
    const image = template.recipe.image as string
    const tag = image.slice(image.lastIndexOf(':') + 1)
    expect(image.includes(':'), `${template.id} image has no tag`).toBe(true)
    expect(tag, `${template.id} must not float on latest`).not.toBe('latest')
  }
})

test('settings describe every env and secret key exactly once', () => {
  for (const template of bundle.templates) {
    const recipe = template.recipe
    const keys = [
      ...(recipe.env ?? []).map((entry: { name: string }) => entry.name),
      ...(recipe.secrets ?? []).map((entry: { name: string }) => entry.name),
    ]
    const settingKeys = recipe.settings.map((entry: { key: string }) => entry.key)
    expect([...settingKeys].sort(), template.id).toEqual([...keys].sort())
  }
})

test('every token referenced in values is declared in tokens', () => {
  for (const template of bundle.templates) {
    const recipe = template.recipe
    const declared = new Set(recipe.tokens.map((entry: { token: string }) => entry.token))
    const referenced = new Set<string>()
    const scan = (value: unknown) => {
      if (typeof value === 'string') {
        for (const match of value.matchAll(/__OPENFLARE_GENERATED_\d+__/g)) referenced.add(match[0])
      } else if (Array.isArray(value)) value.forEach(scan)
      else if (value && typeof value === 'object') Object.values(value).forEach(scan)
    }
    scan(recipe.env)
    scan(recipe.secrets)
    scan(recipe.args ?? [])
    scan(recipe.domainRequests)
    for (const token of referenced)
      expect(declared.has(token), `${template.id} references undeclared ${token}`).toBe(true)
  }
})

test('input placeholders are consistent between env, settings and the map', () => {
  for (const template of bundle.templates) {
    const recipe = template.recipe
    for (const input of recipe.inputPlaceholders ?? []) {
      const setting = recipe.settings.find((entry: { key: string }) => entry.key === input.key)
      expect(setting, `${template.id} input ${input.key} has no setting`).toBeTruthy()
      expect(setting.inputPlaceholder, `${template.id} input ${input.key}`).toBe(true)
      expect(setting.value, `${template.id} input ${input.key}`).toBe(input.placeholder)
      const carrier = [...(recipe.env ?? []), ...(recipe.secrets ?? [])].find(
        (entry: { name: string }) => entry.name === input.key
      )
      expect(carrier?.value, `${template.id} input ${input.key}`).toBe(input.placeholder)
    }
  }
})

test('every bundled template expands through the real recipe machinery', () => {
  withBundledCatalog(() => {
    for (const template of bundle.templates) {
      const inputs: Record<string, string> = {}
      for (const setting of template.recipe.settings) {
        if (setting.inputPlaceholder === true && setting.required === true)
          inputs[setting.key] =
            setting.key === 'CLICKHOUSE_DATABASE_URL'
              ? 'http://default:secret@clickhouse:8123/events'
              : 'postgresql://user:secret@postgres:5432/app'
      }
      const expanded = expandBundled(template.id, inputs)
      expect(expanded.body.image, template.id).toBe(template.recipe.image)
      expect(expanded.body.ports.length, template.id).toBeGreaterThan(0)
      expect(
        JSON.stringify(expanded.body).match(/__OPENFLARE_GENERATED_\d+__/),
        `${template.id} left an unsubstituted token`
      ).toBeNull()
      expect(
        JSON.stringify(expanded.body).match(/openflare-required-/),
        `${template.id} left an input placeholder`
      ).toBeNull()
    }
  })
})

test('required user inputs reject expansion when missing or emptied', () => {
  withBundledCatalog(() => {
    expect(() => expandBundled('umami')).toThrow(/template input 'DATABASE_URL' is required/)
    expect(() => expandBundled('umami', { DATABASE_URL: '' })).toThrow(
      /template input 'DATABASE_URL' is required/
    )
  })
})

test('generated secrets survive expansion and are reported once per deployment', () => {
  withBundledCatalog(() => {
    const first = expandBundled('vaultwarden')
    const second = expandBundled('vaultwarden')
    const firstToken = first.generatedSecrets.find((entry) => entry.name === 'ADMIN_TOKEN')
    const secondToken = second.generatedSecrets.find((entry) => entry.name === 'ADMIN_TOKEN')
    expect(firstToken).toBeTruthy()
    expect(secondToken).toBeTruthy()
    expect(firstToken!.value).not.toBe(secondToken!.value)
    const envSecret = first.body.secrets?.find((entry) => entry.name === 'ADMIN_TOKEN')
    expect(envSecret?.value).toBe(firstToken!.value)
  })
})
