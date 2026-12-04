import { describe, expect, it } from 'vitest'
import {
  HYPERDRIVE_SSLMODES,
  HYPERDRIVE_SSLROOTCERT_MAX_BYTES,
  parseHyperdriveTcpOrigin,
} from './hyperdriveTcpOrigin.js'

describe('parseHyperdriveTcpOrigin', () => {
  it('parses a plain postgres TCP origin without inventing TLS fields', () => {
    const parsed = parseHyperdriveTcpOrigin('postgres://db.internal/app')
    expect(parsed).toEqual({
      ok: true,
      tcp: { host: 'db.internal', port: 5432, database: 'app' },
    })
  })

  it('accepts every libpq sslmode value verbatim', () => {
    for (const sslmode of HYPERDRIVE_SSLMODES) {
      const parsed = parseHyperdriveTcpOrigin(
        `postgresql://db.internal:15432/app?sslmode=${sslmode}`
      )
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(parsed.tcp).toMatchObject({
          host: 'db.internal',
          port: 15432,
          database: 'app',
          sslmode,
        })
        expect(parsed.tcp.sslrootcert).toBeUndefined()
      }
    }
  })

  it('percent-decodes sslrootcert while preserving a raw plus as PEM base64', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB+/=\n-----END CERTIFICATE-----\n'
    // Leave + unescaped deliberately: PostgreSQL URIs use RFC 3986 percent
    // decoding, not application/x-www-form-urlencoded's plus-as-space rule.
    const encodedPem = encodeURIComponent(pem).replace('%2B', '+')
    const parsed = parseHyperdriveTcpOrigin(
      `postgres://db.internal/app?sslmode=verify-full&sslrootcert=${encodedPem}`
    )
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.tcp.sslmode).toBe('verify-full')
      expect(parsed.tcp.sslrootcert).toBe(pem)
    }
  })

  it('rejects invalid sslmode values loudly instead of normalizing them', () => {
    for (const sslmode of ['REQUIRE', 'Require', 'prefer%20', 'ssl', 'true', '0', '']) {
      const parsed = parseHyperdriveTcpOrigin(`postgres://db.internal/app?sslmode=${sslmode}`)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.error).toContain('sslmode must be one of')
    }
  })

  it('rejects query parameters the runtime cannot honor', () => {
    for (const query of [
      'connect_timeout=10',
      'application_name=worker',
      'channel_binding=require',
      'ssl=true',
      'sslmode=require&connect_timeout=10',
    ]) {
      const parsed = parseHyperdriveTcpOrigin(`postgres://db.internal/app?${query}`)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.error).toContain('not supported')
    }
  })

  it('rejects duplicate or malformed query parameters', () => {
    for (const query of [
      'sslmode=require&sslmode=disable',
      'sslmode',
      'sslmode==require',
      '=require',
      'sslmode=%ZZ',
    ]) {
      const parsed = parseHyperdriveTcpOrigin(`postgres://db.internal/app?${query}`)
      expect(parsed.ok).toBe(false)
    }
  })

  it('rejects an empty or oversized sslrootcert at the write boundary', () => {
    expect(parseHyperdriveTcpOrigin('postgres://db.internal/app?sslrootcert=').ok).toBe(false)
    const oversized = encodeURIComponent('x'.repeat(HYPERDRIVE_SSLROOTCERT_MAX_BYTES + 1))
    expect(parseHyperdriveTcpOrigin(`postgres://db.internal/app?sslrootcert=${oversized}`).ok).toBe(
      false
    )
  })

  it('continues to reject fragments and malformed database percent-encoding', () => {
    expect(parseHyperdriveTcpOrigin('postgres://db.internal/app?sslmode=require#frag').ok).toBe(
      false
    )
    expect(parseHyperdriveTcpOrigin('postgres://db.internal/%ZZ').ok).toBe(false)
  })
})
