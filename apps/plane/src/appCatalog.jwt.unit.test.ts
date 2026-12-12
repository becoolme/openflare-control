import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHmac } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { OfControlError } from 'openflare-control'
import {
  createFromCatalogTemplateInput,
  expandCatalogTemplate,
  resetCatalogCacheForTests,
} from './appCatalog.js'

const fixture = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'test-fixtures',
  'app-catalog.v1.json'
)

type Token = Record<string, unknown> & { token: string }

/** Clone the single-service payments fixture with a custom token list. */
type FixtureTemplate = {
  id: string
  recipe: {
    tokens: Token[]
    secrets: { name: string; value: string }[]
    settings: { generated: boolean }[]
  }
}

function jwtTemplate(base: FixtureTemplate, id: string, tokens: Token[]) {
  const template = structuredClone(base)
  template.id = id
  template.recipe.tokens = [template.recipe.tokens[0]!, ...tokens]
  template.recipe.secrets = [
    { name: 'STRIPE_API_KEY', value: 'openflare-required-stripe-api-key' },
    ...tokens.map((token, index) => ({ name: `GEN_${index}`, value: token.token })),
  ]
  template.recipe.settings = template.recipe.settings.filter((setting) => !setting.generated)
  return template
}

let dir: string
let previous: string | undefined

beforeAll(() => {
  const catalog = JSON.parse(readFileSync(fixture, 'utf8'))
  const base = (catalog.templates as FixtureTemplate[]).find(
    (entry) => entry.id === 'acme-payments'
  )!
  const key: Token = {
    token: '__OPENFLARE_GENERATED_2__',
    helper: 'base64',
    bytes: 32,
    sensitive: true,
  }
  catalog.templates.push(
    jwtTemplate(base, 'jwt-ok', [
      key,
      {
        token: '__OPENFLARE_GENERATED_3__',
        helper: 'jwt',
        sensitive: true,
        secret: '__OPENFLARE_GENERATED_2__',
        payload: { role: 'anon' },
      },
    ]),
    jwtTemplate(base, 'jwt-forward', [
      {
        token: '__OPENFLARE_GENERATED_2__',
        helper: 'jwt',
        sensitive: true,
        secret: '__OPENFLARE_GENERATED_3__',
        payload: { role: 'service_role' },
      },
      { ...key, token: '__OPENFLARE_GENERATED_3__' },
    ]),
    jwtTemplate(base, 'jwt-literal', [
      {
        token: '__OPENFLARE_GENERATED_2__',
        helper: 'jwt',
        sensitive: true,
        secret: 'catalog-published-signing-key',
      },
    ]),
    jwtTemplate(base, 'jwt-public-domain', [
      {
        token: '__OPENFLARE_GENERATED_2__',
        helper: 'jwt',
        sensitive: true,
        secret: '__OPENFLARE_GENERATED_1__',
      },
    ])
  )
  dir = mkdtempSync(path.join(tmpdir(), 'of-app-catalog-jwt-'))
  writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(catalog))
  previous = process.env.OPENFLARE_APP_CATALOG_FILE
  process.env.OPENFLARE_APP_CATALOG_FILE = path.join(dir, 'catalog.json')
  resetCatalogCacheForTests()
})

afterAll(() => {
  if (previous === undefined) delete process.env.OPENFLARE_APP_CATALOG_FILE
  else process.env.OPENFLARE_APP_CATALOG_FILE = previous
  resetCatalogCacheForTests()
  rmSync(dir, { recursive: true, force: true })
})

const expand = (id: string) =>
  expandCatalogTemplate(
    createFromCatalogTemplateInput.parse({
      name: 'jwt-app',
      template: { source: 'catalog', id },
      templateInput: { values: { STRIPE_API_KEY: 'sk_test_x' } },
    }),
    { managedHostnameFor: () => 'app.apps.example.test' }
  )

function expectUnsupported(fn: () => unknown) {
  try {
    fn()
    expect.unreachable()
  } catch (error) {
    // ignore: the test intentionally captures the typed rejection for assertions
    expect(error).toBeInstanceOf(OfControlError)
    expect((error as OfControlError).status).toBe(422)
    expect((error as OfControlError).errorCode).toBe('OF_TEMPLATE_UNSUPPORTED')
    expect((error as OfControlError).message).toMatch(/not generated for this deployment/)
  }
}

describe('catalog JWT signing secrets', () => {
  it('signs with the sensitive key generated earlier in the same expansion', () => {
    const secrets = expand('jwt-ok').body.secrets ?? []
    const key = secrets.find((entry) => entry.name === 'GEN_0')!.value
    const jwt = secrets.find((entry) => entry.name === 'GEN_1')!.value
    const [header, payload, signature] = jwt.split('.')
    const expected = createHmac('SHA256', key)
      .update(`${header}.${payload}`)
      .digest('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
    expect(signature).toBe(expected)
    expect(JSON.parse(Buffer.from(payload!, 'base64url').toString()).role).toBe('anon')
  })

  it('refuses a secret that references a token generated later', () => {
    expectUnsupported(() => expand('jwt-forward'))
  })

  it('refuses a literal signing secret published in the catalog', () => {
    expectUnsupported(() => expand('jwt-literal'))
  })

  it('refuses a secret derived from a non-sensitive token such as the hostname', () => {
    expectUnsupported(() => expand('jwt-public-domain'))
  })
})
