import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  catalogStackOf,
  catalogTemplateDetail,
  catalogTemplateSummary,
  catalogTemplateById,
  catalogServiceContainerName,
  createFromCatalogTemplateInput,
  expandCatalogStack,
  expandCatalogTemplate,
  isCatalogStack,
  lockedCatalogKeys,
  listCatalogTemplates,
  regenerateCatalogTokenValue,
  resetCatalogCacheForTests,
} from './appCatalog.js'

// Deterministic randomness so expansion output can be compared byte for byte.
// Hashing (createHash/createHmac) stays real; only the random sources are stubbed.
const rng = vi.hoisted(() => ({
  counter: 0,
  randomIntRanges: [] as number[],
  randomIntValues: [] as number[],
}))
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>()
  const next = () => (rng.counter = (rng.counter * 1103515245 + 12345) % 2147483648) >>> 16
  return {
    ...real,
    randomInt: (a: number, b?: number) => {
      rng.randomIntRanges.push(b === undefined ? a : b - a)
      const value = rng.randomIntValues.length > 0 ? rng.randomIntValues.shift()! : next()
      return b === undefined ? value % a : a + (value % (b - a))
    },
    randomBytes: (n: number) => Buffer.from(Array.from({ length: n }, () => next() % 256)),
    randomUUID: () => {
      const hex = Buffer.from(Array.from({ length: 16 }, () => next() % 256)).toString('hex')
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    },
  }
})
beforeEach(() => {
  rng.counter = 42
  rng.randomIntRanges = []
  rng.randomIntValues = []
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-15T00:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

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

  it.each([true, false])('rejects a short password token length (sensitive: %s)', (sensitive) => {
    expect(() =>
      load(plainFixture, (b) => {
        const recipe = b.templates.find((t: Json) => t.id === 'acme-notes').recipe
        const token = recipe.tokens.find((t: Json) => t.helper === 'password')
        token.length = 15
        token.sensitive = sensitive
      })
    ).toThrow(/password tokens must be at least 16 characters/)
  })

  it('still loads the bundled catalog', () => {
    process.env.OPENFLARE_APP_CATALOG_FILE = bundled
    resetCatalogCacheForTests()
    expect(listCatalogTemplates()).toHaveLength(14)
  })
})

describe('single-service expansion is unchanged', () => {
  const managedHostnameFor = (portName: string, index: number, total: number) =>
    `${portName}-${index}-of-${total}.apps.example.test`
  const expand = (raw: unknown) =>
    expandCatalogTemplate(createFromCatalogTemplateInput.parse(raw), { managedHostnameFor })

  it('samples password characters from the exact lowercase alphanumeric alphabet', () => {
    load(plainFixture)
    rng.randomIntValues = Array(4).fill([0, 25, 26, 35]).flat()
    const out = expand({ name: 'notes', template: { source: 'catalog', id: 'acme-notes' } })
    expect(rng.randomIntRanges).toEqual(Array(16).fill(36))
    expect(out.generatedSecrets[0]?.value).toBe('az09az09az09az09')
  })

  it('bundled vaultwarden with an automatic domain', () => {
    process.env.OPENFLARE_APP_CATALOG_FILE = bundled
    resetCatalogCacheForTests()
    expect(
      expand({ name: 'vault', template: { source: 'catalog', id: 'vaultwarden' } })
    ).toMatchSnapshot()
  })

  it('bundled umami with project, environment, instance and values', () => {
    process.env.OPENFLARE_APP_CATALOG_FILE = bundled
    resetCatalogCacheForTests()
    expect(
      expand({
        name: 'stats',
        project: 'web',
        environment: 'staging',
        instance: 'standard',
        template: { source: 'catalog', id: 'umami' },
        templateInput: { values: { DATABASE_URL: 'postgres://u:p@db.internal:5432/umami' } },
      })
    ).toMatchSnapshot()
  })

  it('fixture acme-storage with custom domains and a volume override', () => {
    load(plainFixture)
    expect(
      expand({
        name: 'store',
        template: { source: 'catalog', id: 'acme-storage' },
        templateInput: {
          domains: [
            { hostname: 'Console.Example.com' },
            { hostname: 's3.example.com', portName: 'p9000' },
          ],
          volumes: { 'storage-data': 7 },
        },
      })
    ).toMatchSnapshot()
  })

  it('fixture acme-notes without public domains', () => {
    load(plainFixture)
    expect(
      expand({
        name: 'notes',
        template: { source: 'catalog', id: 'acme-notes' },
        templateInput: { autoDomain: false, values: { TIMEZONE: 'Asia/Shanghai' } },
      })
    ).toMatchSnapshot()
  })
})

describe('catalog stack expansion', () => {
  const managedHostnameFor = (
    containerName: string,
    portName: string,
    index: number,
    total: number
  ) => `${containerName}-${portName}-${index}-of-${total}.apps.example.test`
  const expandStack = (raw: Json, mutate?: (bundle: Json) => void) => {
    load(stackFixture, mutate)
    return expandCatalogStack(
      createFromCatalogTemplateInput.parse({
        name: 'myapp',
        template: { source: 'catalog', id: 'acme-demo-stack' },
        ...raw,
      }),
      { managedHostnameFor }
    )
  }
  const service = (out: ReturnType<typeof expandCatalogStack>, key: string) =>
    out.services.find((s) => s.key === key)!.expanded
  const entry = (list: { name: string; value: string }[] | undefined, name: string) =>
    list?.find((e) => e.name === name)?.value
  const status400 = (fn: () => unknown, pattern: RegExp) => {
    expect(fn).toThrow(pattern)
    expect(fn).toThrow(expect.objectContaining({ status: 400 }))
  }

  it('reports which templates are stacks', () => {
    load(stackFixture)
    expect(isCatalogStack('acme-demo-stack')).toBe(true)
    expect(isCatalogStack('missing')).toBe(false)
    load(plainFixture)
    expect(isCatalogStack('acme-notes')).toBe(false)
  })

  it('derives service container names', () => {
    expect(catalogServiceContainerName('myapp', 'web', true)).toBe('myapp')
    expect(catalogServiceContainerName('myapp', 'db', false)).toBe('myapp-db')
  })

  it('names services', () => {
    const out = expandStack({})
    expect(service(out, 'db').body.name).toBe('myapp-db')
    expect(service(out, 'web').body.name).toBe('myapp')
    expect(service(out, 'db').templateId).toBe('catalog:acme-demo-stack:db')
    expect(service(out, 'web').templateId).toBe('catalog:acme-demo-stack')
    expect(out.templateId).toBe('catalog:acme-demo-stack')
    for (const s of out.services) expect(s.expanded.major).toBe(out.major)
    expect(out.services.map((s) => [s.key, s.primary, s.dependsOn])).toEqual([
      ['db', false, []],
      ['web', true, ['db']],
    ])
  })

  it('orders services by dependsOn', () => {
    // Declare web first so the order comes from dependsOn, not bundle order.
    const out = expandStack({}, (b) => stackOf(b).services.reverse())
    expect(out.services.map((s) => s.key)).toEqual(['db', 'web'])
  })

  it('orders independent services stably by key', () => {
    const out = expandStack({}, (b) => {
      const db = stackOf(b).services[0]
      stackOf(b).services.unshift({
        ...structuredClone(db),
        key: 'cache',
        recipe: { ...structuredClone(db.recipe), volumes: [], secrets: [], settings: [] },
      })
      stackOf(b).services.reverse()
      b.templates[0].features.serviceCount = 3
      b.templates[0].features.activeServiceCount = 3
    })
    expect(out.services.map((s) => s.key)).toEqual(['cache', 'db', 'web'])
  })

  it('shares one generated value across services and preserves its rotation templates', () => {
    const out = expandStack({})
    const password = entry(service(out, 'db').body.secrets, 'POSTGRES_PASSWORD')!
    expect(password).toMatch(/^[a-z0-9]{24}$/)
    expect(entry(service(out, 'web').body.secrets, 'DATABASE_URL')).toBe(
      `postgres://demo:${password}@myapp-db.internal:5432/demo`
    )
    const token = '__OPENFLARE_GENERATED_1__'
    expect(out.services.find((s) => s.key === 'db')!.sharedValueRefs).toEqual([
      { token, kind: 'secret', key: 'POSTGRES_PASSWORD', template: token },
    ])
    expect(out.services.find((s) => s.key === 'web')!.sharedValueRefs).toEqual([
      {
        token,
        kind: 'secret',
        key: 'DATABASE_URL',
        template: `postgres://demo:${token}@myapp-db.internal:5432/demo`,
      },
    ])
  })

  it('keeps every shared token in a compound rotation template', () => {
    const out = expandStack({}, (b) => {
      const stack = stackOf(b)
      stack.tokens.push({
        token: '__OPENFLARE_GENERATED_4__',
        helper: 'password',
        length: 18,
        sensitive: true,
      })
      const web = stack.services.find((s: Json) => s.key === 'web')
      web.recipe.secrets[0].value = `${web.recipe.secrets[0].value}:__OPENFLARE_GENERATED_4__`
    })
    const refs = out.services
      .find((item) => item.key === 'web')!
      .sharedValueRefs.filter((ref) => ref.key === 'DATABASE_URL')
    expect(refs).toHaveLength(2)
    for (const ref of refs) {
      expect(ref.template).toContain('__OPENFLARE_GENERATED_1__')
      expect(ref.template).toContain('__OPENFLARE_GENERATED_4__')
    }
  })

  it('keeps a derived token in provenance so rotation rejects instead of skipping it', () => {
    const out = expandStack({}, (b) => {
      const web = stackOf(b).services.find((s: Json) => s.key === 'web').recipe
      web.tokens.push(
        {
          token: '__OPENFLARE_GENERATED_6__',
          helper: 'jwt',
          sensitive: true,
          secret: '__OPENFLARE_GENERATED_1__',
          payload: { service: 'web' },
        },
        {
          token: '__OPENFLARE_GENERATED_5__',
          helper: 'jwt',
          sensitive: true,
          secret: '__OPENFLARE_GENERATED_6__',
          payload: { service: 'web' },
        }
      )
      web.secrets.push({ name: 'AUTH_TOKEN', value: 'Bearer __OPENFLARE_GENERATED_5__' })
    })
    const refs = out.services
      .find((item) => item.key === 'web')!
      .sharedValueRefs.filter((ref) => ref.key === 'AUTH_TOKEN')
    expect(refs).toHaveLength(1)
    expect(refs[0]!).toMatchObject({ token: '__OPENFLARE_GENERATED_1__', kind: 'secret' })
    expect(refs[0]!.template).toBe('Bearer __OPENFLARE_GENERATED_5__')
    const stack = catalogStackOf(catalogTemplateById('acme-demo-stack')!)!
    expect(lockedCatalogKeys(stack, 'web')).toContain('AUTH_TOKEN')
  })

  it('does not track a shared reference scrubbed with a missing optional input', () => {
    const out = expandStack({}, (b) => {
      const web = stackOf(b).services.find((s: Json) => s.key === 'web').recipe
      web.secrets[0].value = web.secrets[0].value.replace(
        '__OPENFLARE_GENERATED_2__',
        'openflare-required-db-host'
      )
      web.inputPlaceholders.push({ key: 'DB_HOST', placeholder: 'openflare-required-db-host' })
    })
    expect(entry(service(out, 'web').body.secrets, 'DATABASE_URL')).toBe('')
    expect(out.services.find((item) => item.key === 'web')!.sharedValueRefs).toEqual([])
    expect(out.services.find((item) => item.key === 'db')!.sharedValueRefs).toHaveLength(1)
  })

  it('regenerates a shared password with its original length', () => {
    load(stackFixture)
    const token = catalogTemplateById('acme-demo-stack')!.stack!.tokens.find(
      (entry) => entry.helper === 'password'
    )!
    expect(regenerateCatalogTokenValue(token)).toMatch(/^[a-z0-9]{24}$/)
  })

  it('scopes service-level tokens to their own service', () => {
    const out = expandStack({}, (b) => {
      for (const s of stackOf(b).services) {
        s.recipe.tokens.push({
          token: '__OPENFLARE_GENERATED_9__',
          helper: 'password',
          length: 20,
          sensitive: true,
        })
        s.recipe.secrets.push({ name: 'OWN_SECRET', value: '__OPENFLARE_GENERATED_9__' })
      }
    })
    const db = entry(service(out, 'db').body.secrets, 'OWN_SECRET')!
    const web = entry(service(out, 'web').body.secrets, 'OWN_SECRET')!
    expect(db).toMatch(/^[a-z0-9]{20}$/)
    expect(web).toMatch(/^[a-z0-9]{20}$/)
    expect(db).not.toBe(web)
  })

  it('substitutes serviceHost', () => {
    const out = expandStack({})
    expect(entry(service(out, 'web').body.secrets, 'DATABASE_URL')).toContain('myapp-db.internal')
    // Rotation provenance deliberately keeps the shared token in
    // `sharedValueRefs`; every materialized container body and one-time
    // generated secret must still be fully substituted.
    for (const item of out.services)
      expect(JSON.stringify(item.expanded)).not.toContain('__OPENFLARE_GENERATED_')
    expect(JSON.stringify(out.generatedSecrets)).not.toContain('__OPENFLARE_GENERATED_')
  })

  it('substitutes a service-level serviceHost token', () => {
    const out = expandStack({}, (b) => {
      const web = stackOf(b).services[1].recipe
      web.tokens.push({
        token: '__OPENFLARE_GENERATED_8__',
        helper: 'serviceHost',
        service: 'db',
        sensitive: false,
      })
      web.env.push({ name: 'DB_HOST', value: '__OPENFLARE_GENERATED_8__' })
    })
    expect(entry(service(out, 'web').body.env, 'DB_HOST')).toBe('myapp-db.internal')
  })

  it('sets project and environment on every body', () => {
    for (const s of expandStack({}).services) {
      expect(s.expanded.body.project).toBe('myapp')
      expect(s.expanded.body.environment).toBe('production')
    }
    for (const s of expandStack({ project: 'shop', environment: 'staging' }).services) {
      expect(s.expanded.body.project).toBe('shop')
      expect(s.expanded.body.environment).toBe('staging')
    }
  })

  it('applies instance only to the primary service', () => {
    const out = expandStack({ instance: 'standard' })
    expect(service(out, 'web').body.instance).toBe('standard')
    expect(service(out, 'db').body.instance).toBe('basic')
  })

  it('rejects a name that overflows a service container name', () => {
    // 61 + '-db' = 64 characters, one past the 63-character DNS label limit.
    status400(() => expandStack({ name: 'a'.repeat(61) }), /db/)
  })

  it('rejects top-level values for a stack template', () => {
    status400(() => expandStack({ templateInput: { values: { POSTGRES_USER: 'x' } } }), /services/)
    status400(() => expandStack({ templateInput: { volumes: { 'db-data': 2 } } }), /services/)
  })

  it('rejects services for a single-service template', () => {
    load(plainFixture)
    status400(
      () =>
        expandCatalogTemplate(
          createFromCatalogTemplateInput.parse({
            name: 'notes',
            template: { source: 'catalog', id: 'acme-notes' },
            templateInput: { services: { web: { values: { TIMEZONE: 'UTC' } } } },
          }),
          {}
        ),
      /services/
    )
  })

  it('rejects an unknown service key in services', () => {
    status400(
      () => expandStack({ templateInput: { services: { cache: { values: {} } } } }),
      /cache/
    )
  })

  it('rejects a stack id in expandCatalogTemplate', () => {
    load(stackFixture)
    status400(
      () =>
        expandCatalogTemplate(
          createFromCatalogTemplateInput.parse({
            name: 'myapp',
            template: { source: 'catalog', id: 'acme-demo-stack' },
          }),
          {}
        ),
      /stack/
    )
  })

  it('applies per-service values and volumes', () => {
    const out = expandStack({
      templateInput: {
        services: {
          db: { values: { POSTGRES_USER: 'owner' }, volumes: { 'db-data': 5 } },
        },
      },
    })
    expect(entry(service(out, 'db').body.env, 'POSTGRES_USER')).toBe('owner')
    expect(service(out, 'db').body.volumes![0]!.sizeGb).toBe(5)
    status400(
      () => expandStack({ templateInput: { services: { web: { volumes: { 'db-data': 5 } } } } }),
      /db-data/
    )
  })

  it('refuses to override a shared-token entry', () => {
    status400(
      () =>
        expandStack({
          templateInput: { services: { web: { values: { DATABASE_URL: 'postgres://x' } } } },
        }),
      /DATABASE_URL/
    )
    status400(
      () =>
        expandStack({
          templateInput: { services: { db: { values: { POSTGRES_PASSWORD: 'hunter2' } } } },
        }),
      /POSTGRES_PASSWORD/
    )
  })

  it('reports locked keys from template data alone', () => {
    load(stackFixture)
    const stack = catalogStackOf(catalogTemplateById('acme-demo-stack')!)!
    expect([...lockedCatalogKeys(stack, 'db')]).toEqual(['POSTGRES_PASSWORD'])
    expect([...lockedCatalogKeys(stack, 'web')]).toEqual(['DATABASE_URL'])
    expect(() => lockedCatalogKeys(stack, 'nope')).toThrow()
  })

  it('routes domains to the named service', () => {
    const out = expandStack({
      templateInput: { domains: [{ hostname: 'Stats.Example.com', portName: 'http' }] },
    })
    expect(service(out, 'web').body.domains).toEqual([
      { hostname: 'stats.example.com', portName: 'http' },
    ])
    expect(entry(service(out, 'web').body.env, 'PUBLIC_URL')).toBe('https://stats.example.com/')
    expect(service(out, 'db').body.domains).toBeUndefined()
    expect(service(out, 'web').managedDomains).toEqual([])
    const explicit = expandStack({
      templateInput: { domains: [{ hostname: 'stats.example.com', service: 'web' }] },
    })
    expect(service(explicit, 'web').body.domains).toEqual([
      { hostname: 'stats.example.com', portName: 'http' },
    ])
    status400(
      () =>
        expandStack({
          templateInput: { domains: [{ hostname: 'db.example.com', service: 'db' }] },
        }),
      /domains\[0\]/
    )
    status400(
      () =>
        expandStack({
          templateInput: { domains: [{ hostname: 'db.example.com', service: 'cache' }] },
        }),
      /cache/
    )
  })

  it('names managed hostnames after the service container', () => {
    const out = expandStack({})
    expect(service(out, 'web').managedDomains).toEqual([
      { hostname: 'myapp-http-0-of-1.apps.example.test', portName: 'http' },
    ])
    expect(entry(service(out, 'web').body.env, 'PUBLIC_URL')).toBe(
      'https://myapp-http-0-of-1.apps.example.test/'
    )
    expect(service(out, 'db').managedDomains).toEqual([])
  })

  it('labels generated secrets with their service', () => {
    const out = expandStack({})
    expect(out.generatedSecrets.map((s) => [s.service, s.name])).toEqual([
      ['db', 'POSTGRES_PASSWORD'],
      ['web', 'DATABASE_URL'],
    ])
    for (const s of out.generatedSecrets) expect(s.service).toBeTruthy()
    expect(service(out, 'db').generatedSecrets).toEqual([
      { service: 'db', name: 'POSTGRES_PASSWORD', value: out.generatedSecrets[0]!.value },
    ])
  })

  describe('list and detail', () => {
    const caps = { standaloneContainers: true, containerTcpPorts: true }

    it('summary marks a stack unavailable when any service needs tcp', () => {
      load(stackFixture)
      const template = catalogTemplateById('acme-demo-stack')!
      expect(catalogTemplateSummary(template, caps)).toMatchObject({
        available: true,
        multiService: true,
      })
      expect(catalogTemplateSummary(template, { ...caps, containerTcpPorts: false })).toMatchObject(
        { available: false, unavailableReason: 'container_tcp_ports_unsupported' }
      )
    })

    it('detail lists services and locks shared settings', () => {
      load(stackFixture)
      const detail: Json = catalogTemplateDetail(catalogTemplateById('acme-demo-stack')!, caps)
      expect(detail).not.toHaveProperty('recipe')
      expect(detail.stack.services.map((s: Json) => [s.key, s.primary, s.dependsOn])).toEqual([
        ['db', false, []],
        ['web', true, ['db']],
      ])
      const web = detail.stack.services.find((s: Json) => s.key === 'web').recipe
      const db = detail.stack.services.find((s: Json) => s.key === 'db').recipe
      expect(web.image).toBeTruthy()
      expect(web.ports.length).toBeGreaterThan(0)
      expect(web.settings.find((s: Json) => s.key === 'DATABASE_URL')).toMatchObject({
        editable: false,
        sensitive: true,
        defaultValue: null,
      })
      expect(db.settings.find((s: Json) => s.key === 'POSTGRES_PASSWORD')).toMatchObject({
        editable: false,
        defaultValue: null,
      })
      expect(web.domainRequests[0].requestedHost).toBe('<automatic hostname>')
      expect(JSON.stringify(detail)).not.toMatch(/__OPENFLARE_GENERATED/)
    })

    it('shows non-sensitive shared tokens by label and leaves single-service detail unchanged', () => {
      load(plainFixture)
      const detail: Json = catalogTemplateDetail(catalogTemplateById('acme-notes')!, caps)
      expect(detail.recipe).toBeTruthy()
      expect(detail).not.toHaveProperty('stack')
    })
  })
})
