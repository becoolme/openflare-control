import { createPublicKey, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  EXTENSION_IDENTITY_TTL_SECONDS,
  extensionIdentityKeys,
  signExtensionIdentity,
} from './extensionIdentity.js'
import {
  consoleRouteCovers,
  extensionNavPathAllowed,
  featuresCoveringConsolePath,
  normalizeExtensionUiBaseUrl,
  storedExtensionUiBaseUrl,
  withoutExtensionUiBaseUrl,
} from './extensionUi.js'
import { blockedInternalNetworkHost, internalNetworkOnlyIp } from './outboundUrl.js'
import { resolvePlaneSigningKey } from './signing.js'

const signing = resolvePlaneSigningKey('extension-unit-signing-secret-0123456789')
const claims = {
  userId: 'alice',
  platformRole: 'member' as const,
  teamRoles: { teama: 'deployer' as const },
  requestId: '0123456789abcdef01234567',
}

function payload(token: string) {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >
}

describe('extension identity tokens', () => {
  it('mints a 60 second EdDSA JWT with the required identity claims', () => {
    const now = Date.parse('2026-01-02T03:04:05Z')
    const token = signExtensionIdentity(signing, 'example', claims, now)
    const [header, body, signature] = token.split('.')
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString('utf8'))).toEqual({
      alg: 'EdDSA',
      typ: 'JWT',
      kid: signing.keyId,
    })
    const seconds = Math.floor(now / 1000)
    expect(payload(token)).toEqual({
      iss: 'openflare-plane',
      sub: 'alice',
      user_id: 'alice',
      aud: 'example',
      iat: seconds,
      nbf: seconds - 1,
      exp: seconds + EXTENSION_IDENTITY_TTL_SECONDS,
      jti: claims.requestId,
      request_id: claims.requestId,
      platform_role: 'member',
      team_roles: { teama: 'deployer' },
    })
    const key = createPublicKey({
      key: Buffer.from(signing.publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    })
    expect(
      verify(null, Buffer.from(`${header}.${body}`), key, Buffer.from(signature!, 'base64url'))
    ).toBe(true)
    expect(
      verify(null, Buffer.from(`${header}.${body}x`), key, Buffer.from(signature!, 'base64url'))
    ).toBe(false)
  })

  it('publishes the same Ed25519 key in JWK and SPKI forms', () => {
    const document = extensionIdentityKeys(signing)
    expect(document.keys).toHaveLength(1)
    const key = document.keys[0]!
    expect(key).toMatchObject({
      keyId: signing.keyId,
      alg: 'EdDSA',
      kty: 'OKP',
      crv: 'Ed25519',
      use: 'sig',
      publicKey: signing.publicKey,
    })
    const spki = Buffer.from(signing.publicKey, 'base64')
    expect(Buffer.from(key.x, 'base64url').equals(spki.subarray(spki.length - 32))).toBe(true)
  })
})

describe('internal extension network classification', () => {
  it('handles IPv4-mapped IPv6 addresses by their IPv4 network class', () => {
    for (const [address, allowed] of [
      ['::ffff:127.0.0.1', true],
      ['::ffff:10.0.0.8', true],
      ['::ffff:8.8.8.8', false],
      ['::ffff:169.254.169.254', false],
      ['::ffff:100.100.100.200', false],
    ] as const) {
      expect(internalNetworkOnlyIp(address), address).toBe(allowed)
      expect(blockedInternalNetworkHost(address), address).toBe(!allowed)
    }
  })
})

describe('extension UI base URLs', () => {
  it('normalizes the base URL as a directory', () => {
    expect(normalizeExtensionUiBaseUrl('http://hello.internal:8080/ext/hello')).toBe(
      'http://hello.internal:8080/ext/hello/'
    )
    expect(normalizeExtensionUiBaseUrl('https://hello.internal')).toBe('https://hello.internal/')
  })

  it('accepts loopback, private and internal-name targets', () => {
    for (const baseUrl of [
      'http://127.0.0.1:8080/',
      'http://10.0.0.8/',
      'http://[fd00::8]/',
      'http://extension.internal/',
      'http://hello/',
    ]) {
      expect(normalizeExtensionUiBaseUrl(baseUrl), baseUrl).toBe(baseUrl)
    }
  })

  it('rejects public literals, metadata names, credentials, queries and non-http schemes', () => {
    for (const baseUrl of [
      'http://8.8.8.8/',
      'http://[2001:4860:4860::8888]/',
      'http://169.254.169.254/',
      'http://[::ffff:169.254.169.254]/',
      'http://metadata.google.internal/',
      'http://user:pass@extension.internal/',
      'ftp://extension.internal/',
      'http://extension.internal/?x=1',
      'http://extension.internal/?',
      'http://extension.internal/#x',
      'not a url',
    ]) {
      expect(() => normalizeExtensionUiBaseUrl(baseUrl), baseUrl).toThrow(/ui\.baseUrl/)
    }
  })

  it('revalidates stored values and strips them from shared views', () => {
    expect(storedExtensionUiBaseUrl({ ui: { basePath: '/x', baseUrl: 'http://8.8.8.8/' } })).toBe(
      null
    )
    expect(storedExtensionUiBaseUrl({ ui: { basePath: '/x' } })).toBe(null)
    expect(storedExtensionUiBaseUrl({ ui: { basePath: '/x', baseUrl: 'http://hello:1/a' } })).toBe(
      'http://hello:1/a/'
    )
    const manifest = { id: 'hello', ui: { basePath: '/ext/hello', baseUrl: 'http://hello/' } }
    expect(withoutExtensionUiBaseUrl(manifest)).toEqual({
      id: 'hello',
      ui: { basePath: '/ext/hello' },
    })
    expect(manifest.ui.baseUrl).toBe('http://hello/')
    expect(withoutExtensionUiBaseUrl({ id: 'plain' })).toEqual({ id: 'plain' })
  })
})

describe('extension console routes', () => {
  it('treats templates as prefixes with parameter and rest segments', () => {
    expect(consoleRouteCovers('/ext/hello/', '/ext/hello')).toBe(true)
    expect(consoleRouteCovers('/ext/hello/reports', '/ext/hello/reports/2024')).toBe(true)
    expect(consoleRouteCovers('/ext/hello/reports', '/ext/hello/settings')).toBe(false)
    expect(consoleRouteCovers('/ext/hello/:team/usage', '/ext/hello/a/usage/x')).toBe(true)
    expect(consoleRouteCovers('/ext/hello/:team/usage', '/ext/hello/a')).toBe(false)
    expect(consoleRouteCovers('/ext/hello/files*', '/ext/hello/files/a/b')).toBe(true)
  })

  it('compares percent-decoded segments and gates undecodable paths', () => {
    expect(consoleRouteCovers('/ext/hello/reports', '/ext/hello/%72eports')).toBe(true)
    expect(consoleRouteCovers('/ext/hello/reports', '/ext/hello/%E0%A4%A')).toBe(true)
  })

  it('maps covering manifest features to registry ids', () => {
    const features = [
      { id: 'greeting', consoleRoutes: ['/ext/hello/'] },
      { id: 'ext.hello.reports', consoleRoutes: ['/ext/hello/reports'] },
      { id: 'other', consoleRoutes: [] },
    ]
    expect(
      featuresCoveringConsolePath('hello', { features } as never, '/ext/hello/reports/1')
    ).toEqual(['ext.hello.greeting', 'ext.hello.reports'])
  })

  it('keeps navigation inside the extension slot', () => {
    expect(extensionNavPathAllowed('hello', '/ext/hello')).toBe(true)
    expect(extensionNavPathAllowed('hello', '/ext/hello/a')).toBe(true)
    expect(extensionNavPathAllowed('hello', '/ext/helloworld')).toBe(false)
    expect(extensionNavPathAllowed('hello', '/settings')).toBe(false)
  })
})
