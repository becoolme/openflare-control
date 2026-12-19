/**
 * Platform-CA certificates for public PostgreSQL template endpoints.
 *
 * The CA is a control-plane secret. Every managed PostgreSQL container gets a
 * short-lived server certificate whose SANs name its internal hostname and
 * the cell public TCP address, so libpq can use `sslmode=verify-full` with
 * the downloadable CA bundle.
 */
import 'reflect-metadata'
import {
  createPrivateKey,
  createPublicKey,
  timingSafeEqual,
  X509Certificate as NodeX509Certificate,
} from 'node:crypto'
import { isIP } from 'node:net'
import {
  AuthorityKeyIdentifierExtension,
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  PemConverter,
  SubjectAlternativeNameExtension,
  SubjectKeyIdentifierExtension,
  X509Certificate,
  X509CertificateGenerator,
  type JsonGeneralName,
} from '@peculiar/x509'

export const POSTGRES_SERVER_CERT_SECRET = 'OPENFLARE_POSTGRES_SERVER_CERT'
export const POSTGRES_SERVER_KEY_SECRET = 'OPENFLARE_POSTGRES_SERVER_KEY'
export const POSTGRES_TLS_CA_FILENAME = 'openflare-postgres-ca.pem'

const DAY_MS = 24 * 60 * 60 * 1000
/** Leaf lifetime. Rotation starts 30 days before expiry. */
export const POSTGRES_SERVER_CERTIFICATE_LIFETIME_MS = 180 * DAY_MS
export const POSTGRES_SERVER_CERTIFICATE_ROTATE_BEFORE_MS = 30 * DAY_MS
const POSTGRES_CA_LIFETIME_MS = 20 * 365 * DAY_MS
const CLOCK_SKEW_MS = 5 * 60 * 1000

const ECDSA_P256_SHA256 = {
  name: 'ECDSA',
  namedCurve: 'P-256',
  hash: 'SHA-256',
} as const

export interface PostgresTlsCaMaterial {
  readonly certificatePem: string
  readonly privateKeyPem: string
  readonly notBefore: Date
  readonly notAfter: Date
}

export interface PostgresServerCertificateMaterial {
  /** Server certificate followed by the issuing CA certificate. */
  readonly certificateChainPem: string
  readonly privateKeyPem: string
  readonly notBefore: Date
  readonly notAfter: Date
  readonly names: readonly string[]
}

export interface PostgresServerCertificateInfo {
  readonly notBefore: Date
  readonly notAfter: Date
  readonly names: readonly string[]
  /** The certificate chains to the current platform CA. */
  readonly issuedByCa: boolean
}

function webCrypto(): Crypto {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is unavailable')
  return globalThis.crypto
}

async function generateEcKeyPair(): Promise<CryptoKeyPair> {
  return webCrypto().subtle.generateKey(ECDSA_P256_SHA256, true, ['sign', 'verify'])
}

async function exportPrivateKeyPem(key: CryptoKey): Promise<string> {
  const pkcs8 = await webCrypto().subtle.exportKey('pkcs8', key)
  return PemConverter.encode(pkcs8, PemConverter.PrivateKeyTag)
}

async function importPrivateKeyPem(pem: string): Promise<CryptoKey> {
  return webCrypto().subtle.importKey(
    'pkcs8',
    PemConverter.decodeFirst(pem),
    ECDSA_P256_SHA256,
    false,
    ['sign']
  )
}

/** Whether a stored command actually consumes the platform TLS secret files. */
export function postgresCommandUsesTlsSecretFiles(command: readonly string[] | undefined): boolean {
  const parts = command ?? []
  return (
    parts.some((part) => part.includes(`/run/secrets/${POSTGRES_SERVER_CERT_SECRET}`)) &&
    parts.some((part) => part.includes(`/run/secrets/${POSTGRES_SERVER_KEY_SECRET}`))
  )
}

/** Whether the secret inventory belongs to a platform-CA PostgreSQL container. */
export function hasPostgresTlsSecretFiles(secretNames: readonly string[]): boolean {
  return (
    secretNames.includes(POSTGRES_SERVER_CERT_SECRET) &&
    secretNames.includes(POSTGRES_SERVER_KEY_SECRET)
  )
}

/** Lower-case DNS names and canonicalise IP literals the way the SAN encoder does. */
function canonicalSanValue(type: 'dns' | 'ip', value: string): string {
  const trimmed = value.trim()
  if (type === 'dns') return trimmed.replace(/\.$/, '').toLowerCase()
  try {
    const encoded = new SubjectAlternativeNameExtension([{ type: 'ip', value: trimmed }])
    const first = encoded.names.toJSON()[0]
    if (first?.value) return first.value.toLowerCase()
  } catch {
    // ignore: invalid capability addresses are left to certificate generation to reject
  }
  return trimmed.toLowerCase()
}

function sanEntry(name: string): JsonGeneralName {
  const trimmed = name.trim()
  if (isIP(trimmed) !== 0) return { type: 'ip', value: canonicalSanValue('ip', trimmed) }
  return { type: 'dns', value: canonicalSanValue('dns', trimmed) }
}

function sanEntries(names: readonly string[]): JsonGeneralName[] {
  const entries: JsonGeneralName[] = []
  const seen = new Set<string>()
  for (const name of names) {
    const trimmed = name.trim()
    if (!trimmed) continue
    const entry = sanEntry(trimmed)
    const key = `${entry.type}:${entry.value}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
  }
  return entries
}

/** Stable, de-duplicated SAN names. The first entry is also the leaf CN. */
export function postgresCertificateNames(
  internalHost: string,
  ...publicAddresses: (string | null | undefined)[]
): string[] {
  return sanEntries([internalHost, ...publicAddresses.map((address) => address ?? '')]).map(
    (entry) => entry.value
  )
}

/** Generate the installation-wide PostgreSQL template CA. */
export async function generatePostgresTlsCa(now = new Date()): Promise<PostgresTlsCaMaterial> {
  const keys = await generateEcKeyPair()
  const certificate = await X509CertificateGenerator.createSelfSigned({
    name: 'CN=OpenFlare PostgreSQL Template CA',
    notBefore: new Date(now.getTime() - CLOCK_SKEW_MS),
    notAfter: new Date(now.getTime() + POSTGRES_CA_LIFETIME_MS),
    signingAlgorithm: ECDSA_P256_SHA256,
    keys,
    extensions: [
      new BasicConstraintsExtension(true, 0, true),
      new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true),
      await SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  })
  return {
    certificatePem: certificate.toString('pem'),
    privateKeyPem: await exportPrivateKeyPem(keys.privateKey),
    notBefore: certificate.notBefore,
    notAfter: certificate.notAfter,
  }
}

/** Issue a server certificate and return the chain PostgreSQL should serve. */
export async function issuePostgresServerCertificate(
  ca: Pick<PostgresTlsCaMaterial, 'certificatePem' | 'privateKeyPem'>,
  names: readonly string[],
  now = new Date()
): Promise<PostgresServerCertificateMaterial> {
  const entries = sanEntries(names)
  if (entries.length === 0) throw new Error('PostgreSQL server certificate requires a SAN')
  const caCertificate = new X509Certificate(ca.certificatePem)
  const caKey = await importPrivateKeyPem(ca.privateKeyPem)
  const keys = await generateEcKeyPair()
  const notBefore = new Date(now.getTime() - CLOCK_SKEW_MS)
  const requestedNotAfter = new Date(now.getTime() + POSTGRES_SERVER_CERTIFICATE_LIFETIME_MS)
  const notAfter =
    requestedNotAfter.getTime() < caCertificate.notAfter.getTime()
      ? requestedNotAfter
      : caCertificate.notAfter
  const first = entries[0]!
  const certificate = await X509CertificateGenerator.create({
    issuer: caCertificate.subjectName,
    subject: `CN=${first.value}`,
    notBefore,
    notAfter,
    publicKey: keys.publicKey,
    signingKey: caKey,
    signingAlgorithm: ECDSA_P256_SHA256,
    extensions: [
      new BasicConstraintsExtension(false, undefined, true),
      new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
      new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth]),
      new SubjectAlternativeNameExtension(entries),
      await SubjectKeyIdentifierExtension.create(keys.publicKey),
      await AuthorityKeyIdentifierExtension.create(caCertificate.publicKey),
    ],
  })
  return {
    // PemConverter output does not end with a newline; concatenating the raw
    // blocks would fuse the leaf's END line with the CA's BEGIN line, which
    // PostgreSQL refuses to load ("bad end line").
    certificateChainPem:
      [certificate, caCertificate].map((cert) => cert.toString('pem').trimEnd()).join('\n') + '\n',
    privateKeyPem: await exportPrivateKeyPem(keys.privateKey),
    notBefore: certificate.notBefore,
    notAfter: certificate.notAfter,
    names: entries.map((entry) => entry.value),
  }
}

function firstPemBlock(pem: string): string {
  const match = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\s*/)
  if (!match) throw new Error('certificate chain carries no PEM certificate')
  return match[0]
}

/** Whether the leaf certificate public key belongs to the stored private key. */
export function postgresCertificateMatchesPrivateKey(
  certificateChainPem: string,
  privateKeyPem: string
): boolean {
  try {
    const leaf = new NodeX509Certificate(firstPemBlock(certificateChainPem))
    const certKey = leaf.publicKey.export({ format: 'der', type: 'spki' })
    const privateKey = createPrivateKey(privateKeyPem)
    const derived = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
    return certKey.length === derived.length && timingSafeEqual(certKey, derived)
  } catch {
    // ignore: an unparsable chain or key cannot match, and a mismatch triggers reissue
    return false
  }
}

function firstCertificate(chainPem: string): X509Certificate {
  return new X509Certificate(PemConverter.decodeFirst(chainPem))
}

/** Inspect the leaf of a stored chain; invalid or mismatched material returns null. */
export async function inspectPostgresServerCertificate(
  certificateChainPem: string,
  caCertificatePem: string
): Promise<PostgresServerCertificateInfo | null> {
  try {
    const leaf = firstCertificate(certificateChainPem)
    const ca = new X509Certificate(caCertificatePem)
    const san = leaf.getExtension(SubjectAlternativeNameExtension)
    const names = (san?.names.toJSON() ?? []).map((entry) =>
      canonicalSanValue(entry.type === 'ip' ? 'ip' : 'dns', entry.value)
    )
    return {
      notBefore: leaf.notBefore,
      notAfter: leaf.notAfter,
      names,
      issuedByCa: await leaf.verify({ publicKey: ca.publicKey, signatureOnly: true }),
    }
  } catch {
    // ignore: an unparsable certificate is reported as invalid (null) and reissued
    return null
  }
}

/** Whether the stored leaf covers every required SAN exactly as written. */
export function certificateCoversNames(
  info: Pick<PostgresServerCertificateInfo, 'names'>,
  required: readonly string[]
): boolean {
  const actual = new Set(
    info.names.map((name) => canonicalSanValue(isIP(name) ? 'ip' : 'dns', name))
  )
  return required.every((name) => {
    const type = isIP(name) !== 0 ? 'ip' : 'dns'
    return actual.has(canonicalSanValue(type, name))
  })
}
