import { describe, expect, it } from 'vitest'
import { parseTcpOrigin } from './hyperdriveOrigin.js'

describe('parseTcpOrigin', () => {
  it('parses a bare postgres URL with the default port', () => {
    const parsed = parseTcpOrigin('postgres://db.internal/app')
    expect(parsed).toEqual({
      ok: true,
      parts: { host: 'db.internal', port: 5432, database: 'app' },
    })
  })

  it('parses an explicit port and percent-decoded database', () => {
    const parsed = parseTcpOrigin('postgresql://db.internal:6543/tenant%2Fdb')
    expect(parsed).toEqual({
      ok: true,
      parts: { host: 'db.internal', port: 6543, database: 'tenant/db' },
    })
  })

  it('threads every libpq sslmode value verbatim', () => {
    for (const sslmode of ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full']) {
      const parsed = parseTcpOrigin(`postgres://db.internal/app?sslmode=${sslmode}`)
      expect(parsed).toEqual({
        ok: true,
        parts: { host: 'db.internal', port: 5432, database: 'app', sslmode },
      })
    }
  })

  it('threads percent-encoded PEM sslrootcert content verbatim', () => {
    const pem =
      '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUEND2+8B8aEU+0OiLHlPK7b3ZQEwwCgYIKoZIzj0EAwIw\n-----END CERTIFICATE-----\n'
    const parsed = parseTcpOrigin(
      `postgres://db.internal/app?sslmode=verify-ca&sslrootcert=${encodeURIComponent(pem)}`
    )
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.parts.sslrootcert).toBe(pem)
      expect(parsed.parts.sslmode).toBe('verify-ca')
    }
  })

  it('rejects an unknown sslmode value instead of guessing at the posture', () => {
    for (const bad of ['required', 'VERIFY-FULL', 'true', '', 'verify']) {
      const parsed = parseTcpOrigin(`postgres://db.internal/app?sslmode=${bad}`)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.error).toContain('sslmode')
    }
  })

  it('rejects query parameters the runtime does not understand, naming the parameter', () => {
    for (const query of ['connect_timeout=10', 'application_name=x', 'sslcert=/path']) {
      const parsed = parseTcpOrigin(`postgres://db.internal/app?${query}`)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) expect(parsed.error).toContain(query.split('=')[0])
    }
  })

  it('rejects even a supported parameter when an unsupported one rides along', () => {
    const parsed = parseTcpOrigin('postgres://db.internal/app?sslmode=require&connect_timeout=10')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.error).toContain('connect_timeout')
  })

  it('rejects duplicated parameters as ambiguous', () => {
    const parsed = parseTcpOrigin('postgres://db.internal/app?sslmode=disable&sslmode=verify-full')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.error).toContain('twice')
  })

  it('rejects an sslrootcert that is a file path rather than PEM content', () => {
    const parsed = parseTcpOrigin('postgres://db.internal/app?sslrootcert=/etc/ssl/ca.crt')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.error).toContain('PEM')
  })

  it('rejects fragments, non-postgres schemes and missing hosts or databases', () => {
    for (const origin of [
      'postgres://db.internal/app#frag',
      'https://db.internal/app',
      'postgres:///app',
      'postgres://db.internal',
      'postgres://db.internal/',
      'not a url',
      '',
    ]) {
      expect(parseTcpOrigin(origin).ok).toBe(false)
    }
  })

  it('rejects port 0 but accepts the boundary ports 1 and 65535', () => {
    const zero = parseTcpOrigin('postgres://db.example.com:0/app')
    expect(zero.ok).toBe(false)
    if (!zero.ok) expect(zero.error).toContain('port')
    for (const port of [1, 65535]) {
      const parsed = parseTcpOrigin(`postgres://db.example.com:${port}/app`)
      expect(parsed.ok).toBe(true)
      if (parsed.ok) expect(parsed.parts.port).toBe(port)
    }
  })

  it('rejects a database path that is not valid percent-encoding', () => {
    expect(parseTcpOrigin('postgres://db.internal/%zz').ok).toBe(false)
  })
})
