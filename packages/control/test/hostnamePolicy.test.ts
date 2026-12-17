import { describe, expect, it } from 'vitest'
import {
  assertOfRouteHostnameAllowed,
  isLowerHex,
  validOfBucketName,
  validOfCompatFlag,
  validOfIdentifier,
  OfControlError,
} from '../src/index.js'

const bases = ['w.example.com', { domain: 'example.com', labelPrefix: 'of-' }]

function denied(hostname: string, routeBases = bases): OfControlError {
  try {
    assertOfRouteHostnameAllowed(hostname, routeBases)
    throw new Error(`${hostname} should have been rejected`)
  } catch (error) {
    if (!(error instanceof OfControlError)) throw error
    return error
  }
}

describe('assertOfRouteHostnameAllowed', () => {
  it('accepts a single label under a configured base', () => {
    expect(() => assertOfRouteHostnameAllowed('hello.w.example.com', bases)).not.toThrow()
    expect(() => assertOfRouteHostnameAllowed('of-hello.example.com', bases)).not.toThrow()
  })

  it('rejects the bare base domain and deeper subdomains', () => {
    expect(denied('w.example.com').status).toBe(403)
    expect(denied('a.b.w.example.com').errorCode).toBe('OF_HOSTNAME_NOT_ALLOWED')
  })

  it('rejects hostnames outside every configured base', () => {
    expect(denied('hello.other.com').status).toBe(403)
  })

  it('rejects reserved labels and empty configuration', () => {
    expect(denied('of.w.example.com').status).toBe(403)
    expect(denied('_dmarc.w.example.com').status).toBe(403)
    expect(denied('hello.w.example.com', []).status).toBe(403)
  })

  it('enforces the prefix namespace of a prefixed base', () => {
    expect(denied('plain.example.com').status).toBe(403)
    expect(denied('of-.example.com').status).toBe(403)
    expect(() => assertOfRouteHostnameAllowed('of-ok.example.com', bases)).not.toThrow()
  })

  it('picks the longest matching base', () => {
    // x.apps.example.com is covered by the longer base and judged there.
    expect(() =>
      assertOfRouteHostnameAllowed('x.apps.example.com', ['example.com', 'apps.example.com'])
    ).not.toThrow()
  })
})

describe('small validators', () => {
  it('validOfIdentifier bounds and character set', () => {
    expect(validOfIdentifier('abc-123_.:')).toBe(true)
    expect(validOfIdentifier('with space')).toBe(false)
    expect(validOfIdentifier('')).toBe(false)
    expect(validOfIdentifier('a'.repeat(129))).toBe(false)
    expect(validOfIdentifier('a'.repeat(129), 200)).toBe(true)
  })

  it('validOfBucketName', () => {
    expect(validOfBucketName('my-bucket')).toBe(true)
    expect(validOfBucketName('-bad')).toBe(false)
    expect(validOfBucketName('bad-')).toBe(false)
    expect(validOfBucketName('UPPER')).toBe(false)
    expect(validOfBucketName('ab')).toBe(false)
  })

  it('isLowerHex requires lowercase hex of the requested length', () => {
    expect(isLowerHex('a'.repeat(64))).toBe(true)
    expect(isLowerHex('A'.repeat(64))).toBe(false)
    expect(isLowerHex('a'.repeat(63))).toBe(false)
    expect(isLowerHex('a'.repeat(32), 32)).toBe(true)
    expect(isLowerHex('g'.repeat(32), 32)).toBe(false)
  })

  it('validOfCompatFlag matches the runtime flag shape', () => {
    expect(validOfCompatFlag('nodejs_compat')).toBe(true)
    expect(validOfCompatFlag('BAD FLAG')).toBe(false)
    expect(validOfCompatFlag('a'.repeat(65))).toBe(false)
  })
})
