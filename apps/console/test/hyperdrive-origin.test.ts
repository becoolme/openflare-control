import { describe, it, expect } from 'vitest'
import {
  buildHyperdriveOrigin,
  parseHyperdriveOrigin,
  summarizeHyperdriveOrigin,
  userinfoEncodingProblem,
} from '../app/utils/hyperdriveOrigin'

describe('parseHyperdriveOrigin', () => {
  it('splits embedded credentials out of a provider connection string', () => {
    expect(parseHyperdriveOrigin('postgresql://alice:s3cret@db.example.com:5432/app')).toEqual({
      origin: 'postgresql://db.example.com:5432/app',
      user: 'alice',
      password: 's3cret',
      paramIssues: [],
      paramIssueDetails: [],
    })
  })

  it('percent-decodes reserved characters in the userinfo', () => {
    const parsed = parseHyperdriveOrigin('postgres://user%40corp:p%40ss%3Aword@host/db')
    expect(parsed?.user).toBe('user@corp')
    expect(parsed?.password).toBe('p@ss:word')
    expect(parsed?.origin).toBe('postgres://host/db')
  })

  it('keeps a raw `@` in the password — the userinfo ends at the last one', () => {
    const parsed = parseHyperdriveOrigin('postgres://u:p@ss@host/db')
    expect(parsed?.user).toBe('u')
    expect(parsed?.password).toBe('p@ss')
    expect(parsed?.origin).toBe('postgres://host/db')
  })

  it('survives unencoded percent signs in a pasted password', () => {
    expect(parseHyperdriveOrigin('postgres://u:100%@host/db')?.password).toBe('100%')
  })

  it('passes a credential-less origin through untouched', () => {
    expect(parseHyperdriveOrigin('postgres://host:5432/db')).toEqual({
      origin: 'postgres://host:5432/db',
      user: '',
      password: '',
      paramIssues: [],
      paramIssueDetails: [],
    })
  })

  it('extracts a lone username and leaves the password empty', () => {
    const parsed = parseHyperdriveOrigin('postgres://alice@host/db')
    expect(parsed?.user).toBe('alice')
    expect(parsed?.password).toBe('')
    expect(parsed?.origin).toBe('postgres://host/db')
  })

  it('keeps a provider sslmode query on the origin — the runtime applies it', () => {
    const parsed = parseHyperdriveOrigin(
      'postgresql://u:p@ep-x.tcp.pgcheap.app:15435/tenant_db?sslmode=verify-full'
    )
    expect(parsed?.origin).toBe(
      'postgresql://ep-x.tcp.pgcheap.app:15435/tenant_db?sslmode=verify-full'
    )
    expect(parsed?.paramIssues).toEqual([])
    expect(parsed?.user).toBe('u')
  })

  it('flags query parameters the runtime does not understand', () => {
    const parsed = parseHyperdriveOrigin(
      'postgres://host/db?sslmode=require&connect_timeout=10#frag'
    )
    expect(parsed?.paramIssues).toHaveLength(1)
    expect(parsed?.paramIssues[0]).toContain('connect_timeout')
    expect(parsed?.paramIssueDetails).toEqual([
      { kind: 'unsupportedParam', key: 'connect_timeout' },
    ])
  })

  it('flags an invalid sslmode value rather than letting it reach the runtime', () => {
    const parsed = parseHyperdriveOrigin('postgres://host/db?sslmode=VERIFY-FULL')
    expect(parsed?.paramIssues).toHaveLength(1)
    expect(parsed?.paramIssues[0]).toContain('sslmode')
    expect(parsed?.paramIssueDetails).toEqual([{ kind: 'invalidSslmode', value: 'VERIFY-FULL' }])
  })

  it('flags duplicated parameters as ambiguous', () => {
    const parsed = parseHyperdriveOrigin('postgres://host/db?sslmode=disable&sslmode=require')
    expect(parsed?.paramIssues).toHaveLength(1)
    expect(parsed?.paramIssues[0]).toContain('twice')
    expect(parsed?.paramIssueDetails).toEqual([{ kind: 'duplicateParam', key: 'sslmode' }])
  })

  it('flags an sslrootcert that is a file path rather than PEM content', () => {
    expect(
      parseHyperdriveOrigin('postgres://host/db?sslrootcert=/etc/ssl/ca.crt')?.paramIssues
    ).toHaveLength(1)
    const pem = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'
    expect(
      parseHyperdriveOrigin(`postgres://host/db?sslrootcert=${encodeURIComponent(pem)}`)
        ?.paramIssues
    ).toEqual([])
  })

  it('rejects port 0, which is never a connectable port', () => {
    expect(parseHyperdriveOrigin('postgres://db.example.com:0/app')).toBeNull()
    expect(parseHyperdriveOrigin('postgres://u:p@db.example.com:0/app')).toBeNull()
    expect(parseHyperdriveOrigin('postgres://db.example.com:1/app')).not.toBeNull()
    expect(parseHyperdriveOrigin('postgres://db.example.com:65535/app')).not.toBeNull()
  })

  it('rejects non-postgres input instead of guessing', () => {
    expect(parseHyperdriveOrigin('not a url')).toBeNull()
    expect(parseHyperdriveOrigin('https://u:p@host/db')).toBeNull()
    expect(parseHyperdriveOrigin('')).toBeNull()
  })
})

describe('userinfoEncodingProblem', () => {
  it('explains an unencoded # / ? in the password', () => {
    expect(userinfoEncodingProblem('postgres://u:pa#ss@host/db')).toContain('#')
    expect(userinfoEncodingProblem('postgres://u:pa/ss@host/db')).toContain('%2F')
    expect(userinfoEncodingProblem('postgres://u:p?w@host:5432/db')).toContain('%3F')
  })

  it('stays quiet for well-formed URLs', () => {
    expect(userinfoEncodingProblem('postgres://u:pa%23ss@host/db')).toBeNull()
    expect(userinfoEncodingProblem('postgres://host:5432/db')).toBeNull()
    expect(userinfoEncodingProblem('postgres://u:p@ss@host/db')).toBeNull()
    expect(userinfoEncodingProblem('not a url')).toBeNull()
  })
})

describe('summarizeHyperdriveOrigin', () => {
  it('marks a port the origin does not name as the default', () => {
    const s = summarizeHyperdriveOrigin('postgres://***@db.internal/shop')!
    expect(s).toMatchObject({
      host: 'db.internal',
      port: '',
      effectivePort: '5432',
      portIsDefault: true,
      database: 'shop',
    })
  })

  it('surfaces sslmode and a pinned CA without dumping the PEM', () => {
    const pem = encodeURIComponent(
      '-----BEGIN CERTIFICATE-----\nMIIB' + 'A'.repeat(2000) + '\n-----END CERTIFICATE-----'
    )
    const s = summarizeHyperdriveOrigin(
      `postgres://db:6543/app?sslmode=verify-full&sslrootcert=${pem}`
    )!
    expect(s.sslmode).toBe('verify-full')
    expect(s.caConfigured).toBe(true)
    expect(s.port).toBe('6543')
    expect(s.portIsDefault).toBe(false)
    expect(s.display).toBe(
      'postgres://db:6543/app?sslmode=verify-full&sslrootcert=<CA certificate>'
    )
    expect(s.sslrootcertRaw).toBe(pem)
  })

  it('returns null for unparseable origins', () => {
    expect(summarizeHyperdriveOrigin('***')).toBeNull()
  })
})

describe('buildHyperdriveOrigin', () => {
  it('assembles a credential-less origin and keeps the CA verbatim', () => {
    expect(
      buildHyperdriveOrigin({
        host: 'db',
        port: '',
        database: 'my db',
        sslmode: 'require',
        sslrootcertRaw: '-----BEGIN%20X',
      })
    ).toBe('postgres://db/my%20db?sslmode=require&sslrootcert=-----BEGIN%20X')
    expect(
      buildHyperdriveOrigin({ scheme: 'postgresql', host: '::1', port: '6543', database: 'app' })
    ).toBe('postgresql://[::1]:6543/app')
  })

  it('round-trips through the summary', () => {
    const origin = 'postgres://db.internal:6543/shop?sslmode=verify-ca&sslrootcert=abc%2B'
    const s = summarizeHyperdriveOrigin(origin)!
    expect(buildHyperdriveOrigin({ ...s, port: s.port })).toBe(origin)
  })
})
