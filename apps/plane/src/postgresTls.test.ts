import { describe, expect, it } from 'vitest'
import {
  POSTGRES_SERVER_CERTIFICATE_ROTATE_BEFORE_MS,
  certificateCoversNames,
  generatePostgresTlsCa,
  inspectPostgresServerCertificate,
  issuePostgresServerCertificate,
  postgresCertificateMatchesPrivateKey,
  postgresCertificateNames,
  postgresCommandUsesTlsSecretFiles,
} from './postgresTls.js'
import { postgresServerCertificateRotationReason } from './postgresTlsRotation.js'

describe('postgres template TLS certificates', () => {
  it('issues a CA-signed server chain with canonical DNS and IP SANs', async () => {
    const ca = await generatePostgresTlsCa(new Date('2026-01-01T00:00:00.000Z'))
    const issued = await issuePostgresServerCertificate(
      ca,
      ['db.internal', '203.0.113.10', '2001:DB8:0:0::1'],
      new Date('2026-01-02T00:00:00.000Z')
    )

    expect(issued.certificateChainPem.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(2)
    // PostgreSQL refuses a chain whose leaf END line fuses with the CA BEGIN line.
    expect(issued.certificateChainPem).toContain(
      '-----END CERTIFICATE-----\n-----BEGIN CERTIFICATE-----'
    )
    expect(issued.certificateChainPem.endsWith('-----END CERTIFICATE-----\n')).toBe(true)
    expect(issued.names).toEqual(['db.internal', '203.0.113.10', '2001:db8::1'])
    const inspected = await inspectPostgresServerCertificate(
      issued.certificateChainPem,
      ca.certificatePem
    )
    expect(inspected).not.toBeNull()
    expect(inspected!.issuedByCa).toBe(true)
    expect(inspected!.names).toEqual(issued.names)
    expect(certificateCoversNames(inspected!, ['db.internal', '203.0.113.10', '2001:db8::1'])).toBe(
      true
    )
    expect(
      postgresCertificateMatchesPrivateKey(issued.certificateChainPem, issued.privateKeyPem)
    ).toBe(true)
  })

  it('issues a certificate after loading simplewebauthn in the same process', async () => {
    // Passkeys load @simplewebauthn/server, which carries its own
    // @peculiar/x509 provider chain. Mixing x509 majors in one process breaks
    // issuance with `Cannot get schema for 'AlgorithmIdentifier'` (#2113).
    await import('@simplewebauthn/server/helpers')
    const ca = await generatePostgresTlsCa(new Date('2026-01-01T00:00:00.000Z'))
    const issued = await issuePostgresServerCertificate(
      ca,
      ['db.internal', '203.0.113.10'],
      new Date('2026-01-02T00:00:00.000Z')
    )

    const inspected = await inspectPostgresServerCertificate(
      issued.certificateChainPem,
      ca.certificatePem
    )
    expect(inspected?.issuedByCa).toBe(true)
  })

  it('detects a private key that does not belong to the certificate', async () => {
    const ca = await generatePostgresTlsCa()
    const first = await issuePostgresServerCertificate(ca, ['db.internal'])
    const second = await issuePostgresServerCertificate(ca, ['db.internal'])

    expect(
      postgresCertificateMatchesPrivateKey(first.certificateChainPem, second.privateKeyPem)
    ).toBe(false)
  })

  it('deduplicates certificate names and canonicalises IPv6 literals', () => {
    expect(
      postgresCertificateNames('db.internal', '203.0.113.10', '2001:DB8:0:0::1', '2001:db8::1')
    ).toEqual(['db.internal', '203.0.113.10', '2001:db8::1'])
  })

  it('requires rotation for expiry, issuer, key mismatch and missing SANs', async () => {
    const ca = await generatePostgresTlsCa(new Date('2026-01-01T00:00:00.000Z'))
    const issued = await issuePostgresServerCertificate(
      ca,
      ['db.internal', '203.0.113.10'],
      new Date('2026-01-02T00:00:00.000Z')
    )
    const info = await inspectPostgresServerCertificate(
      issued.certificateChainPem,
      ca.certificatePem
    )
    const required = ['db.internal', '203.0.113.10']
    const now = new Date('2026-02-01T00:00:00.000Z')

    expect(postgresServerCertificateRotationReason(info, true, required, now)).toBeNull()
    expect(postgresServerCertificateRotationReason(info, false, required, now)).toBe('key-mismatch')
    expect(
      postgresServerCertificateRotationReason(info, true, ['db.internal', '192.0.2.1'], now)
    ).toBe('names')
    expect(postgresServerCertificateRotationReason(null, true, required, now)).toBe('invalid')
    expect(
      postgresServerCertificateRotationReason(
        info,
        true,
        required,
        new Date(info!.notAfter.getTime() - POSTGRES_SERVER_CERTIFICATE_ROTATE_BEFORE_MS)
      )
    ).toBe('expiry')
    expect(
      postgresServerCertificateRotationReason({ ...info!, issuedByCa: false }, true, required, now)
    ).toBe('issuer')
  })

  it('recognises only commands that consume both TLS secret files', () => {
    expect(
      postgresCommandUsesTlsSecretFiles([
        'sh',
        '-c',
        'cp /run/secrets/OPENFLARE_POSTGRES_SERVER_CERT crt; cp /run/secrets/OPENFLARE_POSTGRES_SERVER_KEY key',
      ])
    ).toBe(true)
    expect(
      postgresCommandUsesTlsSecretFiles([
        'sh',
        '-c',
        'cp /run/secrets/OPENFLARE_POSTGRES_SERVER_CERT crt',
      ])
    ).toBe(false)
    expect(postgresCommandUsesTlsSecretFiles(undefined)).toBe(false)
  })
})
