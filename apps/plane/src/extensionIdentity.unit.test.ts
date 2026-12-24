import { createPublicKey, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  EXTENSION_IDENTITY_TTL_SECONDS,
  extensionIdentityKeys,
  signExtensionIdentity,
} from './extensionIdentity.js'
import { parseExtensionManifest } from './extensionManifest.js'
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

describe('extension manifests', () => {
  const base = {
    schemaVersion: 1,
    id: 'example',
    name: 'Example',
    ui: { baseUrl: 'http://extension.internal/ui' },
    navItems: [{ key: 'home', label: 'Home' }],
  }

  it('normalizes the base URL as a directory and fills navigation defaults', () => {
    expect(parseExtensionManifest(base)).toMatchObject({
      feature: 'extensions',
      ui: { baseUrl: 'http://extension.internal/ui/' },
      navItems: [{ key: 'home', label: 'Home', path: '/' }],
    })
  })

  it('accepts loopback, private and internal-name targets', () => {
    for (const baseUrl of [
      'http://127.0.0.1:8080/',
      'http://10.0.0.8/',
      'http://[fd00::8]/',
      'http://extension.internal/',
    ]) {
      expect(parseExtensionManifest({ ...base, ui: { baseUrl } }).ui.baseUrl).toBe(baseUrl)
    }
  })

  it('rejects public literals, metadata names, credentials and non-http schemes', () => {
    for (const baseUrl of [
      'http://8.8.8.8/',
      'http://169.254.169.254/',
      'http://metadata.google.internal/',
      'http://user:pass@extension.internal/',
      'ftp://extension.internal/',
      'http://extension.internal/?x=1',
    ]) {
      expect(() => parseExtensionManifest({ ...base, ui: { baseUrl } }), baseUrl).toThrow(
        /Invalid extension manifest/
      )
    }
  })

  it('rejects navigation paths that can escape the extension slot', () => {
    for (const path of [
      '/../admin',
      '/%2e%2e/admin',
      '/%25252e%25252e/admin',
      '/a%5cb',
      '/settings?x=1',
      '/settings#x',
    ]) {
      expect(() =>
        parseExtensionManifest({ ...base, navItems: [{ key: 'home', label: 'Home', path }] })
      ).toThrow(/navItems\.0\.path/)
    }
  })

  it('rejects duplicate navigation keys and unknown feature gates', () => {
    expect(() =>
      parseExtensionManifest({
        ...base,
        navItems: [
          { key: 'home', label: 'Home' },
          { key: 'home', label: 'Again' },
        ],
      })
    ).toThrow(/duplicate navigation key/)
    expect(() => parseExtensionManifest({ ...base, feature: 'not-a-feature' })).toThrow(
      /unknown feature/
    )
    expect(() =>
      parseExtensionManifest({
        ...base,
        navItems: [{ key: 'home', label: 'Home', feature: 'not-a-feature' }],
      })
    ).toThrow(/unknown feature/)
  })
})
