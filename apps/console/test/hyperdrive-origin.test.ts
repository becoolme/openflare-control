import { describe, it, expect } from 'vitest'
import { parseHyperdriveOrigin } from '../app/utils/hyperdriveOrigin'

describe('parseHyperdriveOrigin', () => {
  it('splits embedded credentials out of a provider connection string', () => {
    expect(parseHyperdriveOrigin('postgresql://alice:s3cret@db.example.com:5432/app')).toEqual({
      origin: 'postgresql://db.example.com:5432/app',
      user: 'alice',
      password: 's3cret',
      paramIssues: [],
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
  })

  it('flags an invalid sslmode value rather than letting it reach the runtime', () => {
    const parsed = parseHyperdriveOrigin('postgres://host/db?sslmode=VERIFY-FULL')
    expect(parsed?.paramIssues).toHaveLength(1)
    expect(parsed?.paramIssues[0]).toContain('sslmode')
  })

  it('flags duplicated parameters as ambiguous', () => {
    const parsed = parseHyperdriveOrigin('postgres://host/db?sslmode=disable&sslmode=require')
    expect(parsed?.paramIssues).toHaveLength(1)
    expect(parsed?.paramIssues[0]).toContain('twice')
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

  it('rejects non-postgres input instead of guessing', () => {
    expect(parseHyperdriveOrigin('not a url')).toBeNull()
    expect(parseHyperdriveOrigin('https://u:p@host/db')).toBeNull()
    expect(parseHyperdriveOrigin('')).toBeNull()
  })
})
