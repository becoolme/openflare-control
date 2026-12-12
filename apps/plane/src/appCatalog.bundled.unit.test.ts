/**
 * Validity contract for the bundled default catalog. These tests are the
 * curation gate: every template shipped to operators must expand through the
 * real recipe machinery, carry pinned images, describe every configurable
 * key in settings and keep generated secrets write-only.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { expandCatalogTemplate, resetCatalogCacheForTests } from './appCatalog.js'

const bundlePath = path.join(import.meta.dirname, 'appCatalog.default.v1.json')
const bundle = JSON.parse(readFileSync(bundlePath, 'utf8'))

test('bundled catalog carries unique template ids', () => {
  const ids = bundle.templates.map((entry: { id: string }) => entry.id)
  assert.equal(new Set(ids).size, ids.length)
})

test('every bundled template is compatible-current with a recipe', () => {
  for (const template of bundle.templates) {
    assert.equal(template.status, 'compatible-current', template.id)
    assert.ok(template.recipe, template.id)
  }
})

test('every bundled image reference is pinned to an explicit tag', () => {
  for (const template of bundle.templates) {
    const image = template.recipe.image as string
    const tag = image.slice(image.lastIndexOf(':') + 1)
    assert.ok(image.includes(':'), `${template.id} image has no tag`)
    assert.notEqual(tag, 'latest', `${template.id} must not float on latest`)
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
    assert.deepEqual([...settingKeys].sort(), [...keys].sort(), template.id)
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
      assert.ok(declared.has(token), `${template.id} references undeclared ${token}`)
  }
})

test('input placeholders are consistent between env, settings and the map', () => {
  for (const template of bundle.templates) {
    const recipe = template.recipe
    for (const input of recipe.inputPlaceholders ?? []) {
      const setting = recipe.settings.find((entry: { key: string }) => entry.key === input.key)
      assert.ok(setting, `${template.id} input ${input.key} has no setting`)
      assert.equal(setting.inputPlaceholder, true, `${template.id} input ${input.key}`)
      assert.equal(setting.value, input.placeholder, `${template.id} input ${input.key}`)
      const carrier = [...(recipe.env ?? []), ...(recipe.secrets ?? [])].find(
        (entry: { name: string }) => entry.name === input.key
      )
      assert.equal(carrier?.value, input.placeholder, `${template.id} input ${input.key}`)
    }
  }
})

test('every bundled template expands through the real recipe machinery', () => {
  const previous = process.env.OPENFLARE_APP_CATALOG_FILE
  process.env.OPENFLARE_APP_CATALOG_FILE = bundlePath
  resetCatalogCacheForTests()
  try {
    for (const template of bundle.templates) {
      const inputs: Record<string, string> = {}
      for (const setting of template.recipe.settings) {
        if (setting.inputPlaceholder === true && setting.required === true)
          inputs[setting.key] =
            setting.key === 'CLICKHOUSE_DATABASE_URL'
              ? 'http://default:secret@clickhouse:8123/events'
              : 'postgresql://user:secret@postgres:5432/app'
      }
      const expanded = expandCatalogTemplate(
        {
          name: 'catalogcheck',
          template: { source: 'catalog', id: template.id },
          templateInput: { values: inputs },
        },
        { managedHostnameFor: (portName) => `catalogcheck-${portName}.example.com` }
      )
      assert.equal(expanded.body.image, template.recipe.image, template.id)
      assert.ok(expanded.body.ports.length > 0, template.id)
      const unresolved = JSON.stringify(expanded.body).match(/__OPENFLARE_GENERATED_\d+__/)
      assert.equal(unresolved, null, `${template.id} left an unsubstituted token`)
      const sentinel = JSON.stringify(expanded.body).match(/openflare-required-/)
      assert.equal(sentinel, null, `${template.id} left an input placeholder`)
    }
  } finally {
    if (previous === undefined) delete process.env.OPENFLARE_APP_CATALOG_FILE
    else process.env.OPENFLARE_APP_CATALOG_FILE = previous
    resetCatalogCacheForTests()
  }
})

test('required user inputs reject expansion when missing or emptied', () => {
  const previous = process.env.OPENFLARE_APP_CATALOG_FILE
  process.env.OPENFLARE_APP_CATALOG_FILE = bundlePath
  resetCatalogCacheForTests()
  try {
    assert.throws(
      () =>
        expandCatalogTemplate(
          { name: 'catalogcheck', template: { source: 'catalog', id: 'umami' } },
          { managedHostnameFor: (portName) => `catalogcheck-${portName}.example.com` }
        ),
      /template input 'DATABASE_URL' is required/
    )
    assert.throws(
      () =>
        expandCatalogTemplate(
          {
            name: 'catalogcheck',
            template: { source: 'catalog', id: 'umami' },
            templateInput: { values: { DATABASE_URL: '' } },
          },
          { managedHostnameFor: (portName) => `catalogcheck-${portName}.example.com` }
        ),
      /template input 'DATABASE_URL' is required/
    )
  } finally {
    if (previous === undefined) delete process.env.OPENFLARE_APP_CATALOG_FILE
    else process.env.OPENFLARE_APP_CATALOG_FILE = previous
    resetCatalogCacheForTests()
  }
})

test('generated secrets survive expansion and are reported once per deployment', () => {
  const previous = process.env.OPENFLARE_APP_CATALOG_FILE
  process.env.OPENFLARE_APP_CATALOG_FILE = bundlePath
  resetCatalogCacheForTests()
  try {
    const first = expandCatalogTemplate(
      { name: 'catalogcheck', template: { source: 'catalog', id: 'vaultwarden' } },
      { managedHostnameFor: (portName) => `catalogcheck-${portName}.example.com` }
    )
    const second = expandCatalogTemplate(
      { name: 'catalogcheck', template: { source: 'catalog', id: 'vaultwarden' } },
      { managedHostnameFor: (portName) => `catalogcheck-${portName}.example.com` }
    )
    const firstToken = first.generatedSecrets.find((entry) => entry.name === 'ADMIN_TOKEN')
    const secondToken = second.generatedSecrets.find((entry) => entry.name === 'ADMIN_TOKEN')
    assert.ok(firstToken && secondToken)
    assert.notEqual(firstToken.value, secondToken.value)
    const envSecret = first.body.secrets?.find((entry) => entry.name === 'ADMIN_TOKEN')
    assert.equal(envSecret?.value, firstToken.value)
  } finally {
    if (previous === undefined) delete process.env.OPENFLARE_APP_CATALOG_FILE
    else process.env.OPENFLARE_APP_CATALOG_FILE = previous
    resetCatalogCacheForTests()
  }
})
