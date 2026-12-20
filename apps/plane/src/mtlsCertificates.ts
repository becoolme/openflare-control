/**
 * Validation for uploaded client certificates used by mTLS bindings.
 *
 * The private key is write-only operational material. Validation errors are
 * deliberately fixed operator-facing strings and never quote the key or
 * certificate bytes back to the caller.
 */
import { createPrivateKey, X509Certificate } from 'node:crypto'

export const MTLS_CERTIFICATE_MAX_CHAIN_BYTES = 64 * 1024
export const MTLS_CERTIFICATE_MAX_KEY_BYTES = 32 * 1024
export const MTLS_CERTIFICATE_MAX_CHAIN_CERTIFICATES = 10

export type MtlsCertificateValidationCode =
  | 'certificate-missing'
  | 'certificate-trailing-data'
  | 'certificate-invalid'
  | 'certificate-chain-too-long'
  | 'certificate-chain-mismatch'
  | 'certificate-expired'
  | 'private-key-invalid'
  | 'private-key-mismatch'

export class MtlsCertificateValidationError extends Error {
  constructor(
    readonly code: MtlsCertificateValidationCode,
    message: string
  ) {
    super(message)
    this.name = 'MtlsCertificateValidationError'
  }
}

export interface ValidatedMtlsCertificateMaterial {
  /** Canonical PEM chain, leaf first, one trailing newline. */
  certificatePem: string
  /** Caller-supplied PEM private key with surrounding whitespace removed. */
  privateKeyPem: string
  /** Lowercase SHA-256 fingerprint of the leaf certificate, no separators. */
  fingerprint: string
  subject: string
  issuer: string
  serialNumber: string
  notBefore: Date
  notAfter: Date
  chainCertificates: number
}

const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

const invalid = (code: MtlsCertificateValidationCode, message: string) =>
  new MtlsCertificateValidationError(code, message)

function certificateBlocks(pem: string): string[] {
  const blocks = pem.match(CERTIFICATE_BLOCK) ?? []
  if (blocks.length === 0) {
    throw invalid(
      'certificate-missing',
      'certificatePem must contain at least one PEM certificate block'
    )
  }
  if (blocks.length > MTLS_CERTIFICATE_MAX_CHAIN_CERTIFICATES) {
    throw invalid(
      'certificate-chain-too-long',
      `certificate chain may contain at most ${MTLS_CERTIFICATE_MAX_CHAIN_CERTIFICATES} certificates`
    )
  }
  if (pem.replace(CERTIFICATE_BLOCK, '').trim() !== '') {
    throw invalid(
      'certificate-trailing-data',
      'certificatePem must contain only PEM certificate blocks'
    )
  }
  return blocks
}

function parseChain(blocks: string[]): X509Certificate[] {
  return blocks.map((block) => {
    try {
      return new X509Certificate(block)
    } catch {
      throw invalid('certificate-invalid', 'certificatePem contains an invalid X.509 certificate')
    }
  })
}

function validateChainOrder(chain: readonly X509Certificate[]): void {
  for (let index = 0; index + 1 < chain.length; index += 1) {
    const certificate = chain[index]!
    const issuer = chain[index + 1]!
    let signed: boolean
    try {
      signed = certificate.checkIssued(issuer) && certificate.verify(issuer.publicKey)
    } catch {
      // ignore: an unparsable or unsupported issuer key cannot establish chain order, so the upload is rejected below
      signed = false
    }
    if (!signed) {
      throw invalid(
        'certificate-chain-mismatch',
        'certificate chain must be ordered leaf first, with each certificate signed by the next'
      )
    }
  }
}

/** Parse and validate one upload. The chain must be leaf-first; a leaf alone
 * is valid because many enterprise issuers distribute intermediates through
 * their own trust infrastructure. Expired material is rejected at admission:
 * expiry after upload remains a normal lifecycle state surfaced by the API. */
export function validateMtlsCertificateMaterial(
  input: { certificatePem: string; privateKeyPem: string },
  now = new Date()
): ValidatedMtlsCertificateMaterial {
  const chain = parseChain(certificateBlocks(input.certificatePem))
  validateChainOrder(chain)
  const leaf = chain[0]!
  const notBefore = new Date(leaf.validFrom)
  const notAfter = new Date(leaf.validTo)
  if (Number.isNaN(notBefore.getTime()) || Number.isNaN(notAfter.getTime())) {
    throw invalid('certificate-invalid', 'certificate validity timestamps are invalid')
  }
  if (notAfter.getTime() <= now.getTime()) {
    throw invalid('certificate-expired', 'leaf certificate is expired')
  }

  const privateKeyPem = input.privateKeyPem.trim()
  let key
  try {
    key = createPrivateKey(privateKeyPem)
  } catch {
    throw invalid('private-key-invalid', 'privateKeyPem is not a parseable PEM private key')
  }
  let matches: boolean
  try {
    matches = leaf.checkPrivateKey(key)
  } catch {
    // ignore: an unsupported or malformed key cannot match the leaf key, so the upload is rejected below
    matches = false
  }
  if (!matches) {
    throw invalid(
      'private-key-mismatch',
      'privateKeyPem does not match the leaf certificate public key'
    )
  }

  return {
    certificatePem: chain.map((certificate) => certificate.toString().trim()).join('\n') + '\n',
    privateKeyPem,
    fingerprint: leaf.fingerprint256.replaceAll(':', '').toLowerCase(),
    subject: leaf.subject,
    issuer: leaf.issuer,
    serialNumber: leaf.serialNumber,
    notBefore,
    notAfter,
    chainCertificates: chain.length,
  }
}
