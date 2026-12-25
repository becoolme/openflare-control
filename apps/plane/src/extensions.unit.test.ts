import { describe, expect, it } from 'vitest'
import { staticScopeRequirement } from './admin/apiKeys.js'
import { ofExtensionManifestInput, ofExtensionRegisterInput } from 'openflare-control'
import { validateExtensionManifestIds } from './admin/extensions.js'
import { stepUpAction } from './stepUp/catalog.js'

const manifest = {
  features: [
    {
      id: 'usage-insights',
      stage: 'beta' as const,
      name: { en: 'Usage insights', 'zh-CN': '使用洞察' },
      description: { en: 'Usage analytics for the extension.', 'zh-CN': '扩展的使用分析。' },
      navItems: ['usage-insights'],
      consoleRoutes: ['/ext/usage/insights'],
    },
  ],
  navItems: [{ id: 'usage-insights', label: 'Usage', path: '/ext/usage' }],
  ui: { basePath: '/ext/usage' },
}

describe('extension manifest schema', () => {
  it('accepts a complete v1 manifest and fills empty collections', () => {
    const parsed = ofExtensionManifestInput.parse({
      features: [
        {
          id: 'usage-insights',
          stage: 'labs',
          name: { en: 'Usage insights' },
          description: { en: 'Usage analytics for the extension.' },
        },
      ],
      navItems: [],
      ui: { basePath: '/ext/usage' },
    })
    expect(parsed.features).toHaveLength(1)
    expect(parsed.features[0]).toMatchObject({
      id: 'usage-insights',
      stage: 'labs',
      navItems: [],
      consoleRoutes: [],
    })
    expect(parsed.navItems).toEqual([])
  })

  it('rejects unknown fields at the manifest root and in nested v1 objects', () => {
    expect(
      ofExtensionManifestInput.safeParse({ ...manifest, webhookUrl: 'https://x' }).success
    ).toBe(false)
    expect(
      ofExtensionManifestInput.safeParse({
        ...manifest,
        features: [{ ...manifest.features[0], executable: 'node server.js' }],
      }).success
    ).toBe(false)
    expect(
      ofExtensionRegisterInput.safeParse({
        id: 'usage',
        displayName: 'Usage',
        version: '1.0.0',
        extensionApi: 1,
        manifest,
        status: 'healthy',
      }).success
    ).toBe(false)
  })

  it('accepts only beta or labs extension feature stages and per-locale text maps', () => {
    for (const stage of ['beta', 'labs'] as const) {
      expect(
        ofExtensionManifestInput.parse({
          ...manifest,
          features: [{ ...manifest.features[0], stage }],
        }).features[0]?.stage
      ).toBe(stage)
    }
    expect(
      ofExtensionManifestInput.safeParse({
        ...manifest,
        features: [{ ...manifest.features[0], stage: 'stable' }],
      }).success
    ).toBe(false)
    expect(
      ofExtensionManifestInput.safeParse({
        ...manifest,
        features: [{ ...manifest.features[0], name: 'Usage insights' }],
      }).success
    ).toBe(false)
    expect(
      ofExtensionManifestInput.safeParse({
        ...manifest,
        features: [{ ...manifest.features[0], name: {} }],
      }).success
    ).toBe(false)
  })

  it('accepts a fully namespaced feature id for the declaring extension only', () => {
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        ofExtensionManifestInput.parse({
          ...manifest,
          features: [{ ...manifest.features[0], id: 'ext.usage.usage-insights' }],
        })
      )
    ).not.toThrow()
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        ofExtensionManifestInput.parse({
          ...manifest,
          features: [{ ...manifest.features[0], id: 'ext.other.usage-insights' }],
        })
      )
    ).toThrowError(/must be namespaced under ext\.usage\./)
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        ofExtensionManifestInput.parse({
          ...manifest,
          features: [
            manifest.features[0],
            { ...manifest.features[0], id: 'ext.usage.usage-insights' },
          ],
        })
      )
    ).toThrowError(expect.objectContaining({ errorCode: 'OF_EXTENSION_MANIFEST_INVALID' }))
  })

  it('rejects core feature id collisions, including slug-normalized camel-case ids', () => {
    for (const id of ['analytics', 'worker-containers']) {
      expect(() =>
        validateExtensionManifestIds(
          'usage',
          ofExtensionManifestInput.parse({
            ...manifest,
            features: [{ ...manifest.features[0], id }],
          })
        )
      ).toThrowError(expect.objectContaining({ errorCode: 'OF_EXTENSION_MANIFEST_INVALID' }))
    }
  })

  it('accepts parameterized console route templates under the extension prefix', () => {
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        ofExtensionManifestInput.parse({
          ...manifest,
          features: [
            {
              ...manifest.features[0],
              consoleRoutes: ['/ext/usage/insights/:id', '/ext/usage/*'],
            },
          ],
        })
      )
    ).not.toThrow()
  })

  it('requires console routes to live under the extension prefix and nav refs to resolve', () => {
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        ofExtensionManifestInput.parse({
          ...manifest,
          features: [{ ...manifest.features[0], consoleRoutes: ['/apps/usage'] }],
        })
      )
    ).toThrowError(/must live under \/ext\/usage\//)
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        ofExtensionManifestInput.parse({
          ...manifest,
          features: [{ ...manifest.features[0], consoleRoutes: ['/ext/other/usage'] }],
        })
      )
    ).toThrowError(expect.objectContaining({ errorCode: 'OF_EXTENSION_MANIFEST_INVALID' }))
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        ofExtensionManifestInput.parse({
          ...manifest,
          features: [{ ...manifest.features[0], navItems: ['missing-nav'] }],
        })
      )
    ).toThrowError(/unknown nav item 'missing-nav'/)
    expect(() =>
      validateExtensionManifestIds('usage', ofExtensionManifestInput.parse(manifest))
    ).not.toThrow()
  })

  it('rejects duplicate feature ids while allowing a matching nav item id', () => {
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        ofExtensionManifestInput.parse({
          ...manifest,
          navItems: [{ id: 'usage-insights', label: 'Usage', path: '/ext/usage' }],
        })
      )
    ).not.toThrow()
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        ofExtensionManifestInput.parse({
          ...manifest,
          features: [manifest.features[0], manifest.features[0]],
        })
      )
    ).toThrowError(expect.objectContaining({ errorCode: 'OF_EXTENSION_MANIFEST_INVALID' }))
  })
})

describe('extension credential authorization boundaries', () => {
  it('keeps the extension inventory and credential routes master-only for API keys', () => {
    for (const [method, shape] of [
      ['GET', ['api', 'v1', 'system', 'extensions']],
      ['DELETE', ['api', 'v1', 'system', 'extensions', ':']],
      ['POST', ['api', 'v1', 'system', 'extensions', ':', 'credentials']],
      ['DELETE', ['api', 'v1', 'system', 'extensions', ':', 'credentials', ':']],
    ] as const) {
      expect(staticScopeRequirement(method, shape)).toEqual({ type: 'none' })
    }
  })

  it('binds credential administration and deregistration to high-risk step-up actions', () => {
    expect(stepUpAction('system.extensions.credentials')).toMatchObject({
      risk: 'high',
      routes: [
        'POST /api/v1/system/extensions/:id/credentials',
        'DELETE /api/v1/system/extensions/:id/credentials/:credentialId',
      ],
    })
    expect(stepUpAction('system.extensions.deregister')).toMatchObject({
      risk: 'high',
      routes: ['DELETE /api/v1/system/extensions/:id'],
    })
  })
})
