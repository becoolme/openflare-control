import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  OF_EXTENSION_API_V1,
  OF_EXTENSION_OFFLINE_AFTER_MS,
  ofExtensionHeartbeatInput,
  ofExtensionManifestInput,
  ofExtensionRegisterInput,
  ofExtensionRegisterV1JsonSchema,
  type OfExtensionRegisterV1Request,
} from '../src/index.js'

const request: OfExtensionRegisterV1Request = {
  id: 'hello',
  displayName: 'Hello',
  version: '1.0.0',
  extensionApi: OF_EXTENSION_API_V1,
  manifest: {
    features: [
      {
        id: 'greeting',
        stage: 'labs',
        name: { en: 'Greeting', 'zh-CN': '问候' },
        description: { en: 'Shows a greeting page.' },
        navItems: ['hello'],
        consoleRoutes: ['/ext/hello/'],
      },
    ],
    navItems: [{ id: 'hello', label: 'Hello', path: '/ext/hello' }],
    ui: { basePath: '/ext/hello' },
  },
}

describe('extension API v1 schemas', () => {
  it('pins the protocol major and offline window', () => {
    expect(OF_EXTENSION_API_V1).toBe(1)
    expect(OF_EXTENSION_OFFLINE_AFTER_MS).toBe(90_000)
  })

  it('accepts a complete register body and fills manifest defaults', () => {
    expect(ofExtensionRegisterInput.parse(request)).toEqual(request)
    expect(ofExtensionManifestInput.parse({})).toEqual({ features: [], navItems: [] })
    expect(
      ofExtensionManifestInput.parse({
        features: [{ id: 'x', stage: 'beta', name: { en: 'X' }, description: { en: 'X' } }],
      }).features[0]
    ).toMatchObject({ navItems: [], consoleRoutes: [] })
  })

  it('rejects unknown fields at every manifest level', () => {
    const feature = request.manifest.features![0]!
    const navItem = request.manifest.navItems![0]!
    const variants = [
      { ...request, extra: true },
      { ...request, manifest: { ...request.manifest, webhookUrl: 'https://x' } },
      { ...request, manifest: { features: [{ ...feature, owner: 'x' }] } },
      { ...request, manifest: { navItems: [{ ...navItem, badge: 1 }] } },
      { ...request, manifest: { ui: { basePath: '/ext/hello', entry: 'x' } } },
    ]
    for (const variant of variants) {
      expect(ofExtensionRegisterInput.safeParse(variant).success).toBe(false)
    }
  })

  it('rejects malformed ids, paths, stages and localized text', () => {
    const bad = [
      { ...request, id: 'Hello' },
      { ...request, extensionApi: 1.5 },
      { ...request, manifest: { ui: { basePath: 'ext/hello' } } },
      { ...request, manifest: { ui: { basePath: '/ext/../admin' } } },
      {
        ...request,
        manifest: {
          features: [{ id: 'x', stage: 'stable', name: { en: 'X' }, description: { en: 'X' } }],
        },
      },
      {
        ...request,
        manifest: { features: [{ id: 'x', stage: 'labs', name: {}, description: { en: 'X' } }] },
      },
      {
        ...request,
        manifest: {
          features: [{ id: 'x', stage: 'labs', name: { en_US: 'X' }, description: { en: 'X' } }],
        },
      },
    ]
    for (const variant of bad) {
      expect(ofExtensionRegisterInput.safeParse(variant).success).toBe(false)
    }
  })

  it('accepts an optional http(s) UI base URL and rejects other shapes', () => {
    const withBase = (baseUrl: string) => ({
      ...request,
      manifest: { ...request.manifest, ui: { basePath: '/ext/hello', baseUrl } },
    })
    for (const ok of ['http://hello:8080/', 'https://hello.internal/ui/', 'http://10.0.0.5:9000']) {
      expect(ofExtensionRegisterInput.safeParse(withBase(ok)).success).toBe(true)
    }
    for (const bad of [
      'ftp://hello/',
      'hello:8080',
      'http://hello/?x=1',
      'http://hello/#top',
      'http://hel lo/',
      `http://hello/${'a'.repeat(2048)}`,
    ]) {
      expect(ofExtensionRegisterInput.safeParse(withBase(bad)).success).toBe(false)
    }
  })

  it('accepts exactly the v1 heartbeat statuses', () => {
    for (const status of ['healthy', 'degraded', 'unhealthy', 'offline']) {
      expect(ofExtensionHeartbeatInput.safeParse({ status }).success).toBe(true)
    }
    expect(ofExtensionHeartbeatInput.safeParse({ status: 'starting' }).success).toBe(false)
    expect(
      ofExtensionHeartbeatInput.safeParse({ status: 'healthy', statusReason: null }).success
    ).toBe(true)
    expect(ofExtensionHeartbeatInput.safeParse({ status: 'healthy', uptime: 1 }).success).toBe(
      false
    )
  })

  // The committed JSON Schema is the reviewed v1 wire shape. A diff here is a
  // protocol change: additive changes update the file, anything that rejects
  // a body v1 accepted needs a new extensionApi major.
  it('matches the reviewed v1 JSON Schema', () => {
    const pinned = JSON.parse(
      readFileSync(new URL('./extensionApi.v1.schema.json', import.meta.url), 'utf8')
    )
    expect(ofExtensionRegisterV1JsonSchema()).toEqual(pinned)
  })
})
