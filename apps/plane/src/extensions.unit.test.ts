import { describe, expect, it } from 'vitest'
import { staticScopeRequirement } from './admin/apiKeys.js'
import {
  extensionManifestInput,
  extensionRegisterInput,
  validateExtensionManifestIds,
} from './admin/extensions.js'
import { stepUpAction } from './stepUp/catalog.js'

const manifest = {
  features: [{ id: 'usage-insights', label: 'Usage insights' }],
  navItems: [{ id: 'usage-nav', label: 'Usage', path: '/extensions/usage' }],
  ui: { basePath: '/extensions/usage' },
}

describe('extension manifest schema', () => {
  it('accepts a complete v1 manifest and fills empty collections', () => {
    const parsed = extensionManifestInput.parse({
      features: [{ id: 'usage-insights' }],
      navItems: [],
      ui: { basePath: '/extensions/usage' },
    })
    expect(parsed.features).toHaveLength(1)
    expect(parsed.navItems).toEqual([])
  })

  it('rejects unknown fields at the manifest root and in nested v1 objects', () => {
    expect(extensionManifestInput.safeParse({ ...manifest, webhookUrl: 'https://x' }).success).toBe(
      false
    )
    expect(
      extensionManifestInput.safeParse({
        ...manifest,
        features: [{ id: 'usage-insights', executable: 'node server.js' }],
      }).success
    ).toBe(false)
    expect(
      extensionRegisterInput.safeParse({
        id: 'usage',
        displayName: 'Usage',
        version: '1.0.0',
        extensionApi: 1,
        manifest,
        status: 'healthy',
      }).success
    ).toBe(false)
  })

  it('rejects core feature id collisions, including slug-normalized camel-case ids', () => {
    for (const id of ['analytics', 'worker-containers']) {
      expect(() =>
        validateExtensionManifestIds(
          'usage',
          extensionManifestInput.parse({ ...manifest, features: [{ id }] })
        )
      ).toThrowError(expect.objectContaining({ errorCode: 'OF_EXTENSION_MANIFEST_INVALID' }))
    }
  })

  it('rejects duplicate feature ids while allowing a matching nav item id', () => {
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        extensionManifestInput.parse({
          ...manifest,
          navItems: [{ id: 'usage-insights', label: 'Usage', path: '/extensions/usage' }],
        })
      )
    ).not.toThrow()
    expect(() =>
      validateExtensionManifestIds(
        'usage',
        extensionManifestInput.parse({
          ...manifest,
          features: [{ id: 'usage-insights' }, { id: 'usage-insights' }],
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
