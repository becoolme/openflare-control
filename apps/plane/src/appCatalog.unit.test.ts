import { fileURLToPath } from 'node:url'
import path from 'node:path'

process.env.OPENFLARE_APP_CATALOG_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'test-fixtures',
  'app-catalog.v1.json'
)

import { describe, expect, it } from 'vitest'
import { OfControlError } from 'openflare-control'
import { createContainerInput } from './containerSpec.js'
import {
  catalogTemplateById,
  catalogTemplateSummary,
  createFromCatalogTemplateInput,
  expandCatalogTemplate,
  listCatalogTemplates,
} from './appCatalog.js'

const expand = (raw: unknown) =>
  expandCatalogTemplate(createFromCatalogTemplateInput.parse(raw), {
    managedHostnameFor: (portName, index, total) =>
      `${total === 1 ? 'app' : `${portName}-app`}.apps.example.test`,
  })

describe('app catalog template materialization', () => {
  it('expands every compatible recipe into the strict standalone-container create schema', () => {
    const compatible = listCatalogTemplates().filter((template) => template.recipe)
    expect(compatible).toHaveLength(3)
    for (const template of compatible) {
      const requiredInputs = Object.fromEntries(
        (template.recipe?.settings ?? [])
          .filter((setting) => setting.inputPlaceholder === true && setting.required === true)
          .map((setting) => [setting.key, 'test-input-value'])
      )
      const out = expand({
        name: 'app',
        template: { source: 'catalog', id: template.id },
        templateInput: { values: requiredInputs },
      })
      const body = createContainerInput.parse(out.body)
      expect(body.image).toBeTruthy()
      expect(body.ports.length).toBeGreaterThan(0)
      expect(JSON.stringify(body)).not.toContain('__OPENFLARE_GENERATED_')
      expect(JSON.stringify(body)).not.toContain('openflare-required-')
      expect(out.managedDomains).toHaveLength(template.recipe!.domainRequests.length)
      for (const secret of out.generatedSecrets) {
        expect(secret.value).toBeTruthy()
        expect(secret.value).not.toContain('__OPENFLARE_GENERATED_')
      }
    }
  })

  it('orders headline compatibility reasons by lifecycle significance', () => {
    const stack = catalogTemplateById('acme-stack')
    expect(stack).toBeTruthy()
    const summary = catalogTemplateSummary(stack!, {
      standaloneContainers: true,
      containerTcpPorts: true,
    })
    expect(summary.reasons.map((reason) => reason.code)).toEqual([
      'multi-service',
      'startup-ordering',
      'exec-healthcheck',
      'template-file-mounts',
    ])
  })

  it('binds host-dependent settings to the managed hostname', () => {
    const out = expand({ name: 'notes-app', template: { source: 'catalog', id: 'acme-notes' } })
    expect(out.managedDomains).toEqual([{ hostname: 'app.apps.example.test', portName: 'p8080' }])
    expect(out.body.env).toEqual(
      expect.arrayContaining([
        { name: 'NOTES_HOST', value: 'app.apps.example.test' },
        { name: 'PUBLIC_URL', value: 'https://app.apps.example.test/' },
      ])
    )
  })

  it('assigns distinct managed hostnames to multi-domain templates in catalog order', () => {
    const out = expand({ name: 'storage', template: { source: 'catalog', id: 'acme-storage' } })
    expect(out.managedDomains).toEqual([
      { hostname: 'p9001-app.apps.example.test', portName: 'p9001' },
      { hostname: 'p9000-app.apps.example.test', portName: 'p9000' },
    ])
    expect(out.body.env).toContainEqual({
      name: 'STORAGE_CONSOLE_URL',
      value: 'http://p9001-app.apps.example.test',
    })
    expect(out.body.env).toContainEqual({
      name: 'STORAGE_SERVER_URL',
      value: 'http://p9000-app.apps.example.test',
    })
    expect(out.body.domains).toBeUndefined()
  })

  it('uses the internal hostname for host-dependent settings when public domains are disabled', () => {
    const out = expand({
      name: 'notes-app',
      template: { source: 'catalog', id: 'acme-notes' },
      templateInput: { autoDomain: false },
    })
    expect(out.managedDomains).toEqual([])
    expect(out.body.domains).toBeUndefined()
    expect(out.body.env).toEqual(
      expect.arrayContaining([
        { name: 'NOTES_HOST', value: 'notes-app.internal' },
        { name: 'PUBLIC_URL', value: 'https://notes-app.internal/' },
      ])
    )
  })

  it('uses explicit custom domains for matching catalog ports', () => {
    const out = expand({
      name: 'storage',
      template: { source: 'catalog', id: 'acme-storage' },
      templateInput: {
        domains: [
          { hostname: 'console.example.test', portName: 'p9001' },
          { hostname: 's3.example.test', portName: 'p9000' },
        ],
      },
    })
    expect(out.managedDomains).toEqual([])
    expect(out.body.domains).toEqual([
      { hostname: 'console.example.test', portName: 'p9001' },
      { hostname: 's3.example.test', portName: 'p9000' },
    ])
    expect(out.body.env).toContainEqual({
      name: 'STORAGE_CONSOLE_URL',
      value: 'http://console.example.test',
    })
  })

  it('rejects direct overrides of hostname-backed settings', () => {
    expect(() =>
      expand({
        name: 'notes-app',
        template: { source: 'catalog', id: 'acme-notes' },
        templateInput: { values: { NOTES_HOST: 'custom.example.test' } },
      })
    ).toThrow(/follows the selected template domain/)
  })

  it('rejects contradictory automatic and custom domain modes', () => {
    expect(() =>
      expand({
        name: 'storage',
        template: { source: 'catalog', id: 'acme-storage' },
        templateInput: {
          autoDomain: true,
          domains: [{ hostname: 'console.example.test', portName: 'p9001' }],
        },
      })
    ).toThrow(/autoDomain cannot be combined/)
  })

  it('rejects duplicate custom template hostnames before creation', () => {
    expect(() =>
      expand({
        name: 'storage',
        template: { source: 'catalog', id: 'acme-storage' },
        templateInput: {
          domains: [
            { hostname: 'same.example.test', portName: 'p9001' },
            { hostname: 'same.example.test', portName: 'p9000' },
          ],
        },
      })
    ).toThrow(/distinct hostnames/)
  })

  it('generates sensitive helpers into write-only secrets and exposes them once', () => {
    const first = expand({ name: 'app-a', template: { source: 'catalog', id: 'acme-notes' } })
    const second = expand({ name: 'app-b', template: { source: 'catalog', id: 'acme-notes' } })
    expect(first.body.secrets).toHaveLength(1)
    expect(first.generatedSecrets).toEqual(first.body.secrets)
    expect(first.generatedSecrets[0]!.value).toMatch(/^[a-z0-9]{16}$/)
    expect(second.generatedSecrets[0]!.value).not.toBe(first.generatedSecrets[0]!.value)
  })

  it('rejects empty overrides for generated sensitive settings', () => {
    expect(() =>
      expand({
        name: 'pay',
        template: { source: 'catalog', id: 'acme-payments' },
        templateInput: { values: { APP_SECRET: '' } },
      })
    ).toThrow(/cannot be replaced with an empty value/)
  })

  it('does not echo a user-supplied secret back as a generated secret', () => {
    const out = expand({
      name: 'pay',
      template: { source: 'catalog', id: 'acme-payments' },
      templateInput: { values: { APP_SECRET: 'chosen-by-user', STRIPE_API_KEY: 'sk_test' } },
    })
    expect(out.body.secrets).toContainEqual({ name: 'APP_SECRET', value: 'chosen-by-user' })
    expect(out.generatedSecrets).toEqual([])
  })

  it('blanks optional operator-input sentinels by default but keeps them editable', () => {
    const out = expand({
      name: 'pay',
      template: { source: 'catalog', id: 'acme-payments' },
      templateInput: { values: { STRIPE_API_KEY: 'sk_test' } },
    })
    expect(out.body.env).toContainEqual({ name: 'SMTP_HOST', value: '' })
    expect(out.body.env).toContainEqual({ name: 'BILLING_MODE', value: '' })
    expect(out.body.secrets).toContainEqual({ name: 'STRIPE_API_KEY', value: 'sk_test' })
    expect((out.body.env ?? []).some((entry) => entry.name === 'STRIPE_API_KEY')).toBe(false)
    const overridden = expand({
      name: 'pay',
      template: { source: 'catalog', id: 'acme-payments' },
      templateInput: {
        values: {
          SMTP_HOST: 'smtp.example.test',
          STRIPE_API_KEY: 'sk_test_123',
        },
      },
    })
    expect(overridden.body.env).toContainEqual({ name: 'SMTP_HOST', value: 'smtp.example.test' })
    expect(overridden.body.secrets).toContainEqual({
      name: 'STRIPE_API_KEY',
      value: 'sk_test_123',
    })
  })

  it('rejects creation when a required operator input is missing or emptied', () => {
    expect(() =>
      expand({ name: 'pay', template: { source: 'catalog', id: 'acme-payments' } })
    ).toThrow(/template input 'STRIPE_API_KEY' is required/)
    expect(() =>
      expand({
        name: 'pay',
        template: { source: 'catalog', id: 'acme-payments' },
        templateInput: { values: { STRIPE_API_KEY: '' } },
      })
    ).toThrow(/template input 'STRIPE_API_KEY' is required/)
  })

  it('applies volume size overrides only to compiled volumes', () => {
    const out = expand({
      name: 'notes',
      template: { source: 'catalog', id: 'acme-notes' },
      templateInput: { volumes: { 'notes-data': 7 } },
    })
    expect(out.body.volumes).toEqual([
      { name: 'notes-data', mountPath: '/data', readOnly: false, sizeGb: 7 },
    ])
    expect(() =>
      expand({
        name: 'notes',
        template: { source: 'catalog', id: 'acme-notes' },
        templateInput: { volumes: { other: 7 } },
      })
    ).toThrow(/template volume 'other'/)
  })

  it('refuses unknown values and unsupported catalog entries with machine-readable errors', () => {
    expect(() =>
      expand({
        name: 'bad',
        template: { source: 'catalog', id: 'acme-notes' },
        templateInput: { values: { UNKNOWN: 'x' } },
      })
    ).toThrow(/template value 'UNKNOWN'/)
    try {
      expand({ name: 'stack', template: { source: 'catalog', id: 'acme-stack' } })
      expect.unreachable()
    } catch (error) {
      // ignore: the test intentionally captures the typed rejection for assertions
      expect(error).toBeInstanceOf(OfControlError)
      expect((error as OfControlError).status).toBe(422)
      expect((error as OfControlError).errorCode).toBe('OF_TEMPLATE_UNSUPPORTED')
    }
    expect(catalogTemplateById('acme-stack')?.recipe).toBeUndefined()
    try {
      expand({ name: 'ghost', template: { source: 'catalog', id: 'does-not-exist' } })
      expect.unreachable()
    } catch (error) {
      // ignore: the test intentionally captures the typed rejection for assertions
      expect((error as OfControlError).status).toBe(404)
      expect((error as OfControlError).errorCode).toBe('OF_TEMPLATE_NOT_FOUND')
    }
  })
})
