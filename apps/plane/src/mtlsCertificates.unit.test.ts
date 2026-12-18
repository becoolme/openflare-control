import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  MtlsCertificateValidationError,
  validateMtlsCertificateMaterial,
} from './mtlsCertificates.js'

const acme = JSON.parse(
  readFileSync(new URL('./fixtures/acme/acme-v3.json', import.meta.url), 'utf8')
) as {
  le: { Certificates: { certificate: string; key: string }[] }
}
const invalidAcme = JSON.parse(
  readFileSync(new URL('./fixtures/acme/acme-invalid-entries.json', import.meta.url), 'utf8')
) as {
  le: { Certificates: { certificate?: string; key?: string }[] }
}

const fixture = (index = 0, source: typeof invalidAcme = acme) => ({
  certificatePem: Buffer.from(source.le.Certificates[index]!.certificate!, 'base64').toString(
    'utf8'
  ),
  privateKeyPem: Buffer.from(source.le.Certificates[index]!.key!, 'base64').toString('utf8'),
})

const codeOf = (input: { certificatePem: string; privateKeyPem: string }) => {
  try {
    validateMtlsCertificateMaterial(input)
    return null
  } catch (error) {
    if (error instanceof MtlsCertificateValidationError) return error.code
    throw error
  }
}

describe('validateMtlsCertificateMaterial', () => {
  it('accepts a leaf-first chain and returns public metadata only', () => {
    const input = fixture()
    const validated = validateMtlsCertificateMaterial(input, new Date('2026-01-01T00:00:00Z'))
    expect(validated.certificatePem).toContain('BEGIN CERTIFICATE')
    expect(validated.certificatePem.match(/BEGIN CERTIFICATE/g)).toHaveLength(2)
    expect(validated.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(validated.subject).toContain('example.com')
    expect(validated.issuer).toContain('Intermediate')
    expect(validated.chainCertificates).toBe(2)
    expect(validated.notBefore.toISOString()).toBe('2020-01-01T00:00:00.000Z')
    expect(validated.notAfter.toISOString()).toBe('2120-01-01T00:00:00.000Z')
  })

  it('accepts whitespace around PEM blocks and canonicalizes the chain', () => {
    const input = fixture()
    const validated = validateMtlsCertificateMaterial(
      {
        certificatePem: '\n  ' + input.certificatePem.replaceAll('\n\n', '\n') + '\n\t',
        privateKeyPem: '\n' + input.privateKeyPem + '\n',
      },
      new Date('2026-01-01T00:00:00Z')
    )
    expect(validated.certificatePem.startsWith('-----BEGIN CERTIFICATE-----')).toBe(true)
    expect(validated.certificatePem.endsWith('-----END CERTIFICATE-----\n')).toBe(true)
    expect(validated.privateKeyPem.startsWith('-----BEGIN PRIVATE KEY-----')).toBe(true)
  })

  it('rejects a mismatched private key', () => {
    const certificate = fixture(0)
    const other = fixture(1)
    expect(
      codeOf({ certificatePem: certificate.certificatePem, privateKeyPem: other.privateKeyPem })
    ).toBe('private-key-mismatch')
  })

  it('rejects malformed certificates, trailing data and malformed keys', () => {
    const input = fixture()
    expect(
      codeOf({ certificatePem: 'not a certificate', privateKeyPem: input.privateKeyPem })
    ).toBe('certificate-missing')
    expect(
      codeOf({
        certificatePem: input.certificatePem + 'unexpected',
        privateKeyPem: input.privateKeyPem,
      })
    ).toBe('certificate-trailing-data')
    expect(
      codeOf({
        certificatePem: input.certificatePem.replace('MII', '!!!'),
        privateKeyPem: input.privateKeyPem,
      })
    ).toBe('certificate-invalid')
    expect(
      codeOf({ certificatePem: input.certificatePem, privateKeyPem: 'not a private key' })
    ).toBe('private-key-invalid')
  })

  it('rejects a chain whose certificates are not ordered leaf first', () => {
    const input = fixture()
    const blocks = input.certificatePem.match(
      /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g
    )!
    expect(
      codeOf({
        certificatePem: [blocks[1], blocks[0]].join('\n'),
        privateKeyPem: input.privateKeyPem,
      })
    ).toBe('certificate-chain-mismatch')
  })

  it('rejects an already expired leaf certificate', () => {
    expect(codeOf(fixture(1, invalidAcme))).toBe('certificate-expired')
  })
})
