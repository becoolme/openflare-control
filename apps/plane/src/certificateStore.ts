/**
 * Persistence and selection for certificates imported from an existing
 * Traefik ACME store.
 *
 * Imported certificates are an accelerator, not a second certificate
 * authority: the normal ACME resolvers keep owning renewal. A certificate is
 * served only while it is comfortably before expiry; once it enters the
 * takeover window it is omitted from the Traefik file-provider render, so the
 * existing `le`/`le-http` resolver obtains a replacement before the imported
 * one expires.
 *
 * Private keys are sealed with the same at-rest cipher as worker secrets.
 * Nothing in this module logs key or certificate bytes.
 */
import type { Pool } from 'pg'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import {
  type AcmeCertificateCandidate,
  type AcmeImportIssue,
  type AcmeImportPlan,
  AcmeImportError,
  certificateCoversHostname,
  parseAcmeJson,
  planAcmeImport,
} from './acmeImport.js'

export const MAX_ACME_JSON_BYTES = 32 * 1024 * 1024
export const DEFAULT_CERT_RENEWAL_TAKEOVER_DAYS = 7

/** Validated `PLANE_CERT_RENEWAL_TAKEOVER_DAYS`. */
export function parseCertificateTakeoverDays(
  raw: string | undefined = process.env.PLANE_CERT_RENEWAL_TAKEOVER_DAYS
): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_CERT_RENEWAL_TAKEOVER_DAYS
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > 60) {
    throw new Error('PLANE_CERT_RENEWAL_TAKEOVER_DAYS must be an integer between 1 and 60')
  }
  return value
}

export interface ImportedCertificateSummary {
  fingerprint: string
  resolver: string
  hostnames: string[]
  matchedHostnames: string[]
  notBefore: string
  notAfter: string
  /** True when the certificate is already inside the takeover window, so it
   *  is stored but not served and the normal ACME resolver owns issuance. */
  renewalDue: boolean
}

export interface AcmeImportReport {
  dryRun: boolean
  renewalTakeoverDays: number
  configuredHostnames: string[]
  /** Actual imports, or the entries a dry run would import. */
  imported: ImportedCertificateSummary[]
  skipped: AcmeImportIssue[]
  invalid: AcmeImportIssue[]
}

export interface ImportAcmeJsonOptions {
  acmeJson: string
  /** Hostnames this installation is configuring, in addition to stored ones. */
  hostnames?: readonly string[]
  dryRun?: boolean
  now?: Date
  takeoverDays?: number
}

export interface StoredCertificateRow {
  fingerprint: string
  hostnames: string[]
  matched_hostnames: string[]
  certificate_pem: string
  private_key_enc: string
  source: string
  source_resolver: string | null
  not_before: Date
  not_after: Date
  imported_at: Date
  updated_at: Date
}

async function configuredHostnames(pool: Pool, extra: readonly string[]): Promise<string[]> {
  const stored = await pool.query<{ hostname: string }>(
    'select distinct hostname from plane_hostnames'
  )
  return [...new Set([...stored.rows.map((row) => row.hostname), ...extra])].sort()
}

function summarize(
  candidate: AcmeCertificateCandidate,
  now: Date,
  takeoverDays: number
): ImportedCertificateSummary {
  return {
    fingerprint: candidate.fingerprint,
    resolver: candidate.resolver,
    hostnames: [...candidate.hostnames],
    matchedHostnames: [...candidate.matchedHostnames],
    notBefore: candidate.notBefore.toISOString(),
    notAfter: candidate.notAfter.toISOString(),
    renewalDue: candidate.notAfter.getTime() <= now.getTime() + takeoverDays * 86_400_000,
  }
}

async function persistCandidates(
  pool: Pool,
  secrets: SecretsCipher,
  candidates: readonly AcmeCertificateCandidate[]
): Promise<void> {
  if (candidates.length === 0) return
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query("select pg_advisory_xact_lock(hashtextextended('plane-certificates', 0))")
    const existing = (
      await client.query<{ fingerprint: string; hostnames: string[] }>(
        'select fingerprint, hostnames from plane_certificates'
      )
    ).rows
    for (const candidate of candidates) {
      // Replace only certificates this one fully covers (or the same
      // fingerprint). A narrower exact certificate must not evict a wildcard
      // that also serves future worker names; both are valid and Traefik picks
      // the best SNI match.
      const replaced = existing
        .filter(
          (row) =>
            row.fingerprint === candidate.fingerprint ||
            row.hostnames.every((stored) =>
              candidate.hostnames.some((incoming) => certificateCoversHostname(incoming, stored))
            )
        )
        .map((row) => row.fingerprint)
      if (replaced.length > 0) {
        await client.query('delete from plane_certificates where fingerprint = any($1::text[])', [
          replaced,
        ])
        const replacedSet = new Set(replaced)
        for (let index = existing.length - 1; index >= 0; index--) {
          if (replacedSet.has(existing[index]!.fingerprint)) existing.splice(index, 1)
        }
      }
      await client.query(
        `insert into plane_certificates
           (fingerprint, hostnames, matched_hostnames, certificate_pem, private_key_enc, source,
            source_resolver, not_before, not_after)
         values ($1,$2,$3,$4,$5,'ACME_JSON',$6,$7,$8)`,
        [
          candidate.fingerprint,
          candidate.hostnames,
          candidate.matchedHostnames,
          candidate.certificatePem,
          secrets.encrypt(
            candidate.privateKeyPem,
            secretContexts.certificatePrivateKey(candidate.fingerprint)
          ),
          candidate.resolver,
          candidate.notBefore,
          candidate.notAfter,
        ]
      )
      existing.push({ fingerprint: candidate.fingerprint, hostnames: [...candidate.hostnames] })
    }
    await client.query('commit')
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/**
 * Parse, validate, select and (unless `dryRun`) store certificates from one
 * acme.json document. Parse-level failures throw `AcmeImportError`; individual
 * unusable entries are reported instead of aborting the whole migration.
 */
export async function importAcmeJson(
  deps: { pool: Pool; secrets: SecretsCipher },
  options: ImportAcmeJsonOptions
): Promise<AcmeImportReport> {
  const takeoverDays = options.takeoverDays ?? parseCertificateTakeoverDays()
  const configured = await configuredHostnames(deps.pool, options.hostnames ?? [])
  const parsed = parseAcmeJson(options.acmeJson)
  const plan: AcmeImportPlan = planAcmeImport(parsed, {
    configuredHostnames: configured,
    now: options.now,
  })
  const dryRun = options.dryRun === true
  if (!dryRun) await persistCandidates(deps.pool, deps.secrets, plan.candidates)
  const now = options.now ?? new Date()
  return {
    dryRun,
    renewalTakeoverDays: takeoverDays,
    configuredHostnames: configured,
    imported: plan.candidates.map((candidate) => summarize(candidate, now, takeoverDays)),
    skipped: [...parsed.issues, ...plan.skipped],
    invalid: [...plan.invalid],
  }
}

export interface ServedCertificate {
  fingerprint: string
  hostnames: string[]
  certificatePem: string
  privateKeyPem: string
  notBefore: Date
  notAfter: Date
}

/**
 * Certificates the edge should load right now. Rows inside the takeover
 * window are deliberately omitted: leaving them in the Traefik store would
 * stop the resolver from renewing until they actually expired.
 */
export async function servedCertificates(
  pool: Pool,
  secrets: SecretsCipher,
  options: { now?: Date; takeoverDays?: number } = {}
): Promise<ServedCertificate[]> {
  const now = options.now ?? new Date()
  const takeoverDays = options.takeoverDays ?? parseCertificateTakeoverDays()
  const cutoff = new Date(now.getTime() + takeoverDays * 86_400_000)
  const { rows } = await pool.query<StoredCertificateRow>(
    `select fingerprint, hostnames, matched_hostnames, certificate_pem, private_key_enc, source,
            source_resolver, not_before, not_after, imported_at, updated_at
       from plane_certificates
      where not_before <= $1 and not_after > $2
      order by fingerprint
      limit 500`,
    [now, cutoff]
  )
  return rows.map((row) => ({
    fingerprint: row.fingerprint,
    hostnames: row.hostnames,
    certificatePem: row.certificate_pem,
    privateKeyPem: secrets.decrypt(
      row.private_key_enc,
      secretContexts.certificatePrivateKey(row.fingerprint)
    ),
    notBefore: new Date(row.not_before),
    notAfter: new Date(row.not_after),
  }))
}

export interface ListedCertificate extends ImportedCertificateSummary {
  source: string
  importedAt: string
  updatedAt: string
  renewalDue: boolean
}

/** Metadata-only inventory for the management API; never returns key bytes. */
export async function listCertificates(
  pool: Pool,
  options: { now?: Date; takeoverDays?: number } = {}
): Promise<ListedCertificate[]> {
  const now = options.now ?? new Date()
  const takeoverDays = options.takeoverDays ?? parseCertificateTakeoverDays()
  const cutoff = new Date(now.getTime() + takeoverDays * 86_400_000)
  const { rows } = await pool.query<StoredCertificateRow>(
    `select fingerprint, hostnames, matched_hostnames, certificate_pem, private_key_enc, source,
            source_resolver, not_before, not_after, imported_at, updated_at
       from plane_certificates
      order by not_after, fingerprint
      limit 500`
  )
  return rows.map((row) => ({
    fingerprint: row.fingerprint,
    resolver: row.source_resolver ?? row.source,
    hostnames: row.hostnames,
    matchedHostnames: row.matched_hostnames.length > 0 ? row.matched_hostnames : row.hostnames,
    notBefore: new Date(row.not_before).toISOString(),
    notAfter: new Date(row.not_after).toISOString(),
    source: row.source,
    importedAt: new Date(row.imported_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    renewalDue: new Date(row.not_after).getTime() <= cutoff.getTime(),
  }))
}

export { AcmeImportError }
