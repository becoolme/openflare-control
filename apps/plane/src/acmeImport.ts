/**
 * Read-only importer for an existing Traefik `acme.json` store.
 *
 * Operators moving a Traefik deployment onto this platform already hold valid
 * certificates in Traefik's ACME storage. Re-issuing every name on migration
 * day burns CA rate budget and can cause avoidable downtime, so this module
 * extracts those certificates, proves they are usable (the key matches, the
 * chain links, the leaf is inside its validity window) and returns the subset
 * that covers hostnames configured on this installation.
 *
 * The source document is pure input: nothing here writes to it. Private keys
 * are only returned in memory to the caller that stores them sealed; every
 * diagnostic message is safe to log and never includes key material.
 */
import { X509Certificate, createPrivateKey } from 'node:crypto'
import { normalizeHostname } from './hostnames.js'

/** Upper bound on certificates accepted from one document. */
export const MAX_ACME_JSON_CERTIFICATES = 500

export type AcmeImportIssueCode =
  | 'malformed-entry'
  | 'invalid-base64'
  | 'invalid-certificate'
  | 'invalid-key'
  | 'key-mismatch'
  | 'expired'
  | 'not-yet-valid'
  | 'chain-incomplete'
  | 'chain-mismatch'
  | 'domain-mismatch'
  | 'no-hostnames'
  | 'not-configured'
  | 'duplicate'

export interface AcmeImportIssue {
  readonly code: AcmeImportIssueCode
  /** Safe operator-facing description; never contains key material. */
  readonly message: string
  readonly resolver: string | null
  readonly declaredHostnames: readonly string[]
}

export interface RawAcmeEntry {
  readonly resolver: string
  readonly declaredHostnames: readonly string[]
  readonly certificate: string
  readonly privateKey: string
}

export interface ParsedAcmeJson {
  readonly entries: readonly RawAcmeEntry[]
  readonly issues: readonly AcmeImportIssue[]
}

export interface AcmeCertificateCandidate {
  readonly fingerprint: string
  readonly resolver: string
  /** Every DNS name the leaf certificate covers, canonicalized and sorted. */
  readonly hostnames: readonly string[]
  /** Configured hostnames this certificate covers. */
  readonly matchedHostnames: readonly string[]
  readonly certificatePem: string
  readonly privateKeyPem: string
  readonly notBefore: Date
  readonly notAfter: Date
}

export interface AcmeImportPlan {
  readonly candidates: readonly AcmeCertificateCandidate[]
  readonly skipped: readonly AcmeImportIssue[]
  readonly invalid: readonly AcmeImportIssue[]
}

export interface PlanAcmeImportOptions {
  /** Hostnames this installation serves or is about to serve. */
  readonly configuredHostnames: Iterable<string>
  readonly now?: Date
}

export class AcmeImportError extends Error {
  constructor(
    readonly code: 'invalid-json' | 'invalid-document' | 'too-many-certificates',
    message: string
  ) {
    super(message)
    this.name = 'AcmeImportError'
  }
}

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStrings(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value] : []
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
}

/**
 * Names declared by the store entry. Traefik v3 nests `domain.main`/`sans`,
 * older resolver entries use a `Domains` list, and Traefik v1 entries keep the
 * names on `Certificate.Domain`/`Certificate.Domains`. The certificate SANs
 * remain authoritative; these names are only a consistency check.
 */
function declaredNames(entry: JsonObject): string[] {
  const names: string[] = []
  const domain = entry.domain
  if (isObject(domain)) {
    names.push(...readStrings(domain.main))
    names.push(...readStrings(domain.sans))
  }
  if (isObject(entry.Domains)) {
    names.push(...readStrings(entry.Domains.Main))
    names.push(...readStrings(entry.Domains.SANs))
  } else {
    names.push(...readStrings(entry.Domains))
  }
  const certificate = isObject(entry.Certificate) ? entry.Certificate : null
  if (certificate) {
    names.push(...readStrings(certificate.Domain))
    names.push(...readStrings(certificate.Domains))
  }
  // The same name legitimately appears on the envelope and the nested
  // certificate object. Keep the declared order but not duplicates.
  return [...new Set(names)]
}

function certificateMaterial(entry: JsonObject): { certificate: unknown; privateKey: unknown } {
  const nested = isObject(entry.Certificate) ? entry.Certificate : null
  return {
    certificate:
      entry.certificate ?? entry.Cert ?? nested?.certificate ?? nested?.Cert ?? nested?.Certificate,
    privateKey: entry.key ?? entry.PrivateKey ?? nested?.key ?? nested?.PrivateKey,
  }
}

function collectEntries(
  resolver: string,
  list: readonly unknown[],
  entries: RawAcmeEntry[],
  issues: AcmeImportIssue[]
): void {
  list.forEach((item, index) => {
    if (!isObject(item)) {
      issues.push({
        code: 'malformed-entry',
        message: `${resolver} certificate entry ${index} is not an object`,
        resolver,
        declaredHostnames: [],
      })
      return
    }
    const names = declaredNames(item)
    const { certificate, privateKey } = certificateMaterial(item)
    if (typeof certificate !== 'string' || typeof privateKey !== 'string') {
      issues.push({
        code: 'malformed-entry',
        message: `${resolver} certificate entry ${index} has no certificate/key strings`,
        resolver,
        declaredHostnames: names,
      })
      return
    }
    entries.push({ resolver, declaredHostnames: names, certificate, privateKey })
  })
}

/**
 * Parse the JSON document into raw entries without validating certificate
 * material yet. Unknown top-level keys (ACME accounts, HTTP store metadata)
 * are ignored on purpose.
 */
export function parseAcmeJson(raw: string): ParsedAcmeJson {
  let document: unknown
  try {
    document = JSON.parse(raw)
  } catch {
    throw new AcmeImportError('invalid-json', 'acme.json is not valid JSON')
  }
  if (!isObject(document)) {
    throw new AcmeImportError('invalid-document', 'acme.json must contain a JSON object')
  }

  const entries: RawAcmeEntry[] = []
  const issues: AcmeImportIssue[] = []

  // Traefik v1 kept a single top-level certificate list.
  const legacy = document.DomainsCertificate
  if (Array.isArray(legacy)) collectEntries('legacy', legacy, entries, issues)
  else if (legacy !== undefined) {
    issues.push({
      code: 'malformed-entry',
      message: 'DomainsCertificate is not an array',
      resolver: 'legacy',
      declaredHostnames: [],
    })
  }

  for (const [resolver, value] of Object.entries(document)) {
    if (!isObject(value)) continue
    const certificates = value.Certificates
    if (Array.isArray(certificates)) {
      collectEntries(resolver, certificates, entries, issues)
    } else if (certificates !== undefined) {
      issues.push({
        code: 'malformed-entry',
        message: `${resolver}.Certificates is not an array`,
        resolver,
        declaredHostnames: [],
      })
    }
    const resolverLegacy = value.DomainsCertificate
    if (Array.isArray(resolverLegacy)) {
      collectEntries(resolver, resolverLegacy, entries, issues)
    }
  }

  if (entries.length > MAX_ACME_JSON_CERTIFICATES) {
    throw new AcmeImportError(
      'too-many-certificates',
      `acme.json contains more than ${MAX_ACME_JSON_CERTIFICATES} certificates`
    )
  }
  return { entries, issues }
}

function decodePem(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.includes('-----BEGIN')) return trimmed
  const compact = trimmed.replace(/\s+/g, '')
  if (compact.length === 0 || compact.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null
  const decoded = Buffer.from(compact, 'base64').toString('utf8')
  return decoded.includes('-----BEGIN') ? decoded : null
}

const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

function certificateChain(pem: string): X509Certificate[] {
  const blocks = pem.match(CERTIFICATE_BLOCK) ?? []
  return blocks.map((block) => new X509Certificate(block))
}

function certificateNames(leaf: X509Certificate): string[] {
  const names: string[] = []
  for (const raw of (leaf.subjectAltName ?? '').split(',')) {
    const value = raw.trim()
    if (!value.toLowerCase().startsWith('dns:')) continue
    names.push(value.slice(4))
  }
  if (names.length > 0) return names
  // Legacy certificates may carry only a subject CN. A modern certificate's
  // SANs are authoritative; the CN is not an extra DNS claim.
  const commonName = leaf.subject
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('CN='))
  if (commonName) names.push(commonName.slice(3))
  return names
}

/** Canonical form of a DNS name in a certificate, wildcard allowed. */
export function normalizeCertificateName(value: string): string | null {
  let name = value.trim().toLowerCase()
  if (name.endsWith('.')) name = name.slice(0, -1)
  if (name.startsWith('*.')) {
    try {
      return `*.${normalizeHostname(name.slice(2))}`
    } catch {
      return null
    }
  }
  try {
    return normalizeHostname(name)
  } catch {
    return null
  }
}

/**
 * RFC 6125 single-label wildcard matching. `*.example.com` covers
 * `www.example.com` but never `example.com` or `a.b.example.com`.
 */
export function certificateCoversHostname(certificateName: string, hostname: string): boolean {
  if (certificateName === hostname) return true
  if (!certificateName.startsWith('*.')) return false
  const suffix = certificateName.slice(1)
  if (!hostname.endsWith(suffix)) return false
  const label = hostname.slice(0, -suffix.length)
  return label.length > 0 && !label.includes('.')
}

function canonicalConfiguredHostnames(values: Iterable<string>): string[] {
  const out = new Set<string>()
  for (const value of values) {
    const normalized = normalizeCertificateName(value)
    if (normalized && !normalized.startsWith('*.')) out.add(normalized)
  }
  return [...out].sort()
}

function issue(code: AcmeImportIssueCode, message: string, entry: RawAcmeEntry): AcmeImportIssue {
  return { code, message, resolver: entry.resolver, declaredHostnames: entry.declaredHostnames }
}

function fingerprintOf(leaf: X509Certificate): string {
  return leaf.fingerprint256.replace(/:/g, '').toLowerCase()
}

/**
 * Validate raw entries and select those that cover at least one configured
 * hostname. Certificates that cannot be proven usable are returned as
 * `invalid`; valid but irrelevant certificates are returned as `skipped`, so
 * the operator sees the complete report instead of a silent partial import.
 */
export function planAcmeImport(
  parsed: ParsedAcmeJson,
  options: PlanAcmeImportOptions
): AcmeImportPlan {
  const now = options.now ?? new Date()
  const configured = canonicalConfiguredHostnames(options.configuredHostnames)
  const invalid: AcmeImportIssue[] = []
  const skipped: AcmeImportIssue[] = []
  const candidates: AcmeCertificateCandidate[] = []
  const seen = new Set<string>()

  for (const entry of parsed.entries) {
    const certificatePem = decodePem(entry.certificate)
    if (!certificatePem) {
      invalid.push(issue('invalid-base64', 'certificate is not valid PEM or base64 PEM', entry))
      continue
    }
    const privateKeyPem = decodePem(entry.privateKey)
    if (!privateKeyPem) {
      invalid.push(issue('invalid-base64', 'private key is not valid PEM or base64 PEM', entry))
      continue
    }

    let chain: X509Certificate[]
    try {
      chain = certificateChain(certificatePem)
    } catch {
      invalid.push(issue('invalid-certificate', 'certificate chain cannot be parsed', entry))
      continue
    }
    const leaf = chain[0]
    if (!leaf) {
      invalid.push(issue('invalid-certificate', 'certificate chain is empty', entry))
      continue
    }

    let key
    try {
      key = createPrivateKey(privateKeyPem)
    } catch {
      invalid.push(issue('invalid-key', 'private key cannot be parsed', entry))
      continue
    }
    if (!leaf.checkPrivateKey(key)) {
      invalid.push(issue('key-mismatch', 'private key does not match the certificate', entry))
      continue
    }

    const notBefore = new Date(leaf.validFrom)
    const notAfter = new Date(leaf.validTo)
    if (Number.isNaN(notBefore.getTime()) || Number.isNaN(notAfter.getTime())) {
      invalid.push(
        issue('invalid-certificate', 'certificate validity dates cannot be parsed', entry)
      )
      continue
    }
    if (now.getTime() >= notAfter.getTime()) {
      invalid.push(issue('expired', `certificate expired at ${notAfter.toISOString()}`, entry))
      continue
    }
    if (now.getTime() < notBefore.getTime()) {
      invalid.push(
        issue('not-yet-valid', `certificate is not valid before ${notBefore.toISOString()}`, entry)
      )
      continue
    }

    if (chain.length === 1 && leaf.issuer !== leaf.subject) {
      invalid.push(
        issue('chain-incomplete', 'certificate chain contains only a non-self-signed leaf', entry)
      )
      continue
    }
    let chainBroken = false
    for (let index = 0; index < chain.length - 1; index++) {
      if (!chain[index]!.checkIssued(chain[index + 1]!)) {
        chainBroken = true
        break
      }
    }
    if (chainBroken) {
      invalid.push(issue('chain-mismatch', 'certificate chain issuers do not link', entry))
      continue
    }

    const names = new Set<string>()
    for (const raw of certificateNames(leaf)) {
      const normalized = normalizeCertificateName(raw)
      if (normalized) names.add(normalized)
    }
    if (names.size === 0) {
      invalid.push(issue('no-hostnames', 'certificate covers no usable DNS names', entry))
      continue
    }

    const declared = entry.declaredHostnames
      .map((name) => normalizeCertificateName(name))
      .filter((name): name is string => name !== null)
    const declaredMismatch = declared.some(
      (name) => ![...names].some((covered) => certificateCoversHostname(covered, name))
    )
    if (declaredMismatch) {
      invalid.push(
        issue('domain-mismatch', 'declared domain is not covered by the certificate', entry)
      )
      continue
    }

    const matchedHostnames = configured.filter((hostname) =>
      [...names].some((name) => certificateCoversHostname(name, hostname))
    )
    if (matchedHostnames.length === 0) {
      skipped.push(issue('not-configured', 'certificate covers no configured hostname', entry))
      continue
    }

    const fingerprint = fingerprintOf(leaf)
    if (seen.has(fingerprint)) {
      skipped.push(issue('duplicate', 'duplicate certificate in the source document', entry))
      continue
    }
    seen.add(fingerprint)

    candidates.push({
      fingerprint,
      resolver: entry.resolver,
      hostnames: [...names].sort(),
      matchedHostnames,
      certificatePem,
      privateKeyPem,
      notBefore,
      notAfter,
    })
  }

  return { candidates, skipped, invalid }
}
