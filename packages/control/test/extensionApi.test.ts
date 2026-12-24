import { describe, expect, it } from 'vitest'
import {
  EXTENSION_API_SUPPORTED,
  EXTENSION_API_VERSION,
  EXTENSION_ID_PATTERN,
  EXTENSION_OFFLINE_AFTER_MS,
  ExtensionApiUnsupportedError,
  extensionApiSupported,
  extensionConfigInput,
  extensionHeartbeatBody,
  extensionManifestV1,
  extensionRegisterBody,
} from '../src/index.js'

describe('extension API v1 contract', () => {
  it('declares v1 as the supported API version', () => {
    expect(EXTENSION_API_VERSION).toBe('v1')
    expect(EXTENSION_API_SUPPORTED).toEqual(['v1'])
    expect(extensionApiSupported('v1')).toBe(true)
    expect(extensionApiSupported('v2')).toBe(false)
    expect(EXTENSION_OFFLINE_AFTER_MS).toBe(90_000)
  })

  it('accepts the reference manifest with defaults and rejects unknown fields', () => {
    const parsed = extensionManifestV1.parse({
      features: [{ id: 'hello-labs', displayName: 'Hello Labs', description: 'Example feature.' }],
      navItems: [{ label: 'Hello', path: '/ext/hello' }],
    })
    expect(parsed).toEqual({
      features: [
        {
          id: 'hello-labs',
          displayName: 'Hello Labs',
          description: 'Example feature.',
          stage: 'labs',
        },
      ],
      navItems: [{ label: 'Hello', path: '/ext/hello' }],
      uiBasePath: '/',
    })

    expect(
      extensionManifestV1.safeParse({
        features: [],
        navItems: [],
        uiBasePath: '/',
        unknown: true,
      }).success
    ).toBe(false)
    expect(
      extensionManifestV1.safeParse({
        features: [{ id: 'x', displayName: 'X', stage: 'stable' }],
      }).success
    ).toBe(false)
    expect(
      extensionManifestV1.safeParse({
        features: [{ id: 'Bad_Id', displayName: 'Bad' }],
      }).success
    ).toBe(false)
    expect(extensionManifestV1.safeParse({ uiBasePath: '//evil' }).success).toBe(false)
    expect(extensionManifestV1.safeParse({ uiBasePath: '/../evil' }).success).toBe(false)
    expect(
      extensionManifestV1.safeParse({ navItems: [{ label: 'x', path: '/ext/../api' }] }).success
    ).toBe(false)
  })

  it('validates register and heartbeat bodies strictly', () => {
    const register = extensionRegisterBody.parse({
      id: 'hello',
      displayName: 'Hello Extension',
      version: '0.1.0',
      extensionApi: 'v1',
      manifest: {},
    })
    expect(register.id).toBe('hello')
    expect(
      extensionRegisterBody.safeParse({
        id: 'hello',
        displayName: 'Hello',
        version: '0.1.0',
        extensionApi: 'v2',
        manifest: {},
        extra: true,
      }).success
    ).toBe(false)
    expect(extensionIdPatternOk('hello-1')).toBe(true)
    expect(extensionIdPatternOk('Hello')).toBe(false)

    expect(extensionHeartbeatBody.parse({})).toEqual({ status: 'healthy' })
    expect(
      extensionHeartbeatBody.parse({ status: 'degraded', statusReason: 'waiting for quorum' })
    ).toEqual({ status: 'degraded', statusReason: 'waiting for quorum' })
    expect(extensionHeartbeatBody.safeParse({ status: 'offline' }).success).toBe(false)
    expect(extensionHeartbeatBody.safeParse({ status: 'healthy', unknown: 1 }).success).toBe(false)
  })

  it('requires a JSON object for extension configuration', () => {
    expect(extensionConfigInput.parse({ config: { pollSeconds: 30 } })).toEqual({
      config: { pollSeconds: 30 },
    })
    expect(extensionConfigInput.safeParse({ config: [] }).success).toBe(false)
    expect(extensionConfigInput.safeParse({ config: {}, extra: true }).success).toBe(false)
  })

  it('reports unsupported versions with the supported range in error details', () => {
    const error = new ExtensionApiUnsupportedError('v2')
    expect(error.status).toBe(409)
    expect(error.errorCode).toBe('OF_EXTENSION_API_UNSUPPORTED')
    expect(error.responseFields).toEqual({
      details: { supported: ['v1'], extensionApi: 'v2' },
    })
  })
})

function extensionIdPatternOk(value: string): boolean {
  return EXTENSION_ID_PATTERN.test(value)
}
