import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  AcmeImportError,
  certificateCoversHostname,
  parseAcmeJson,
  planAcmeImport,
  type AcmeImportIssueCode,
} from './acmeImport.js'

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/acme/${name}`, import.meta.url), 'utf8')

const now = new Date('2026-06-01T00:00:00Z')

describe('acme.json parsing', () => {
  it('reads Traefik v3 resolver sections and their declared names', () => {
    const parsed = parseAcmeJson(fixture('acme-v3.json'))
    expect(parsed.issues).toEqual([])
    expect(parsed.entries).toHaveLength(3)
    expect(parsed.entries.map((entry) => entry.resolver)).toEqual(['le', 'le', 'le-http'])
    expect(parsed.entries[0]?.declaredHostnames).toEqual(['example.com', 'www.example.com'])
    expect(parsed.entries[2]?.declaredHostnames).toEqual(['*.wild.test'])
  })

  it('reads the Traefik v1 top-level list and legacy Domains arrays', () => {
    const parsed = parseAcmeJson(fixture('acme-v2.json'))
    expect(parsed.issues).toEqual([])
    expect(parsed.entries).toHaveLength(2)
    expect(parsed.entries.map((entry) => entry.declaredHostnames)).toEqual([
      ['example.com', 'www.example.com'],
      ['*.wild.test'],
    ])
  })

  it('reports malformed sections instead of treating them as empty', () => {
    const parsed = parseAcmeJson(fixture('acme-malformed.json'))
    expect(parsed.entries).toEqual([])
    expect(parsed.issues.map((issue) => issue.code)).toEqual(['malformed-entry', 'malformed-entry'])
  })

  it('rejects a document that is not JSON or not an object', () => {
    expect(() => parseAcmeJson('{')).toThrow(AcmeImportError)
    expect(() => parseAcmeJson('[]')).toThrow(/must contain a JSON object/)
    try {
      parseAcmeJson('{')
    } catch (error) {
      expect((error as AcmeImportError).code).toBe('invalid-json')
    }
  })
})

describe('acme.json import planning', () => {
  it('imports certificates that cover configured hostnames and reports the rest', () => {
    const plan = planAcmeImport(parseAcmeJson(fixture('acme-v3.json')), {
      configuredHostnames: ['example.com', 'www.example.com', 'api.other.test'],
      now,
    })
    expect(plan.invalid).toEqual([])
    expect(plan.candidates).toHaveLength(2)
    expect(plan.candidates[0]).toMatchObject({
      resolver: 'le',
      hostnames: ['example.com', 'www.example.com'],
      matchedHostnames: ['example.com', 'www.example.com'],
    })
    expect(plan.candidates[1]?.matchedHostnames).toEqual(['api.other.test'])
    expect(plan.skipped.map((issue) => issue.code)).toEqual(['not-configured'])
    expect(plan.skipped[0]?.declaredHostnames).toEqual(['*.wild.test'])
  })

  it('matches wildcard certificates to single-label configured names', () => {
    const plan = planAcmeImport(parseAcmeJson(fixture('acme-v3.json')), {
      configuredHostnames: ['console.wild.test'],
      now,
    })
    expect(plan.candidates).toHaveLength(1)
    expect(plan.candidates[0]?.hostnames).toEqual(['*.wild.test'])
    expect(plan.candidates[0]?.matchedHostnames).toEqual(['console.wild.test'])
  })

  it('keeps overlapping wildcard and exact certificates for different configured names', () => {
    const plan = planAcmeImport(parseAcmeJson(fixture('acme-v3.json')), {
      configuredHostnames: ['example.com', 'console.wild.test'],
      now,
    })
    expect(plan.candidates.map((candidate) => candidate.hostnames)).toEqual([
      ['example.com', 'www.example.com'],
      ['*.wild.test'],
    ])
  })

  it('does not import a certificate for an apex name covered only by a wildcard', () => {
    const plan = planAcmeImport(parseAcmeJson(fixture('acme-v3.json')), {
      configuredHostnames: ['wild.test'],
      now,
    })
    expect(plan.candidates).toEqual([])
    expect(plan.skipped.map((issue) => issue.code)).toEqual([
      'not-configured',
      'not-configured',
      'not-configured',
    ])
  })

  it('rejects malformed, mismatched, incomplete and expired entries', () => {
    const parsed = parseAcmeJson(fixture('acme-invalid-entries.json'))
    expect(parsed.issues).toEqual([])
    const plan = planAcmeImport(parsed, {
      configuredHostnames: [
        'example.com',
        'www.example.com',
        'expired.example',
        'mismatch.example',
        'bad-base64.example',
      ],
      now,
    })
    expect(plan.candidates).toEqual([])
    const codes = new Set<AcmeImportIssueCode>(plan.invalid.map((issue) => issue.code))
    expect(codes).toEqual(
      new Set(['key-mismatch', 'expired', 'chain-incomplete', 'domain-mismatch', 'invalid-base64'])
    )
    const expired = plan.invalid.find((issue) => issue.code === 'expired')
    expect(expired?.message).toContain('2021-01-01')
    expect(expired?.message).not.toContain('BEGIN')
  })

  it('treats a single self-signed certificate as a complete chain', () => {
    const selfSigned = readFileSync(
      new URL('./fixtures/acme/self-signed.json', import.meta.url),
      'utf8'
    )
    const plan = planAcmeImport(parseAcmeJson(selfSigned), {
      configuredHostnames: ['self-signed.example'],
      now,
    })
    expect(plan.invalid).toEqual([])
    expect(plan.candidates).toHaveLength(1)
  })

  it('skips a duplicate certificate and imports overlapping wildcard and exact entries', () => {
    const document = JSON.parse(fixture('acme-v3.json')) as Record<string, unknown>
    const le = document.le as { Certificates: unknown[] }
    const first = le.Certificates[0]
    le.Certificates.push({ ...(first as object) })
    const plan = planAcmeImport(parseAcmeJson(JSON.stringify(document)), {
      configuredHostnames: ['example.com'],
      now,
    })
    expect(plan.candidates).toHaveLength(1)
    expect(plan.skipped.map((issue) => issue.code)).toEqual([
      'not-configured',
      'duplicate',
      'not-configured',
    ])
  })
})

describe('certificate name matching', () => {
  it('matches exact names and a single wildcard label only', () => {
    expect(certificateCoversHostname('example.com', 'example.com')).toBe(true)
    expect(certificateCoversHostname('*.example.com', 'www.example.com')).toBe(true)
    expect(certificateCoversHostname('*.example.com', 'example.com')).toBe(false)
    expect(certificateCoversHostname('*.example.com', 'a.b.example.com')).toBe(false)
    expect(certificateCoversHostname('example.com', 'www.example.com')).toBe(false)
  })
})
