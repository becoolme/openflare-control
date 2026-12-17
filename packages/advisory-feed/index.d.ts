export type AdvisorySeverity = 'info' | 'low' | 'medium' | 'high' | 'critical'
export type AdvisoryAnnounce = 'none' | 'banner' | 'modal'

export interface Advisory {
  id: string
  title: string
  summary: string
  severity: AdvisorySeverity
  announce: AdvisoryAnnounce
  /** Semver range the advisory applies to; `*` means every version. */
  affects: string
  /** Optional sha256 image digests. When present, a digest must also match. */
  digests: string[]
  fixedIn: string | null
  remediation: string | null
  url: string | null
  publishedAt: string | null
}

export interface AdvisoryFeedPayload {
  schemaVersion: 1
  revision: number
  issuedAt: string
  expiresAt: string
  advisories: Advisory[]
  issuedAtMs: number
  expiresAtMs: number
}

export interface VerifiedAdvisoryFeed {
  feed: AdvisoryFeedPayload
  /** SHA-256 (hex) of the canonical payload JSON. */
  payloadDigest: string
  keyId: string
  revision: number
  issuedAt: string
  expiresAt: string
}

export interface EvaluatedAdvisory extends Advisory {
  matchedBy: 'version' | 'digest' | 'version+digest'
}

export interface SignedAdvisoryEnvelope {
  schemaVersion: 1
  algorithm: 'ed25519'
  keyId: string
  payload: unknown
  signature: string
}

export interface VerifyAdvisoryFeedOptions {
  trustedKeys?: Record<string, string>
  now?: number
  revisionFloor?: number
  /** Digest of the payload accepted at `revisionFloor`; required to accept that revision again. */
  acceptedPayloadDigest?: string | null
  maxLifetimeMs?: number
  maxAgeMs?: number
}

export const ADVISORY_SEVERITIES: readonly AdvisorySeverity[]
export const ADVISORY_ANNOUNCE: readonly AdvisoryAnnounce[]
export const MAX_FEED_LIFETIME_MS: number
export const MAX_FEED_AGE_MS: number
export const FEED_CLOCK_SKEW_MS: number
export const MAX_ADVISORIES: number
export const OFFICIAL_ADVISORY_FEED_URL: string
export const BUNDLED_ADVISORY_KEYS: Readonly<Record<string, string>>

export class AdvisoryFeedError extends Error {
  readonly code: string
  constructor(code: string, message: string)
}

export function canonicalJson(value: unknown): string
export function validateAdvisoryAdvisory(raw: unknown, index?: number): Advisory
export function validateAdvisoryFeedPayload(raw: unknown): AdvisoryFeedPayload
export function advisoryFeedSigningBytes(envelope: unknown): Buffer
export function advisoryPayloadDigest(payload: unknown): string
export function verifySignedAdvisoryFeed(
  raw: unknown,
  options?: VerifyAdvisoryFeedOptions
): VerifiedAdvisoryFeed
export function parseAndVerifyAdvisoryFeed(
  text: string,
  options?: VerifyAdvisoryFeedOptions
): VerifiedAdvisoryFeed
export function parseSemver(
  value: string
): { major: number; minor: number; patch: number; prerelease: string[] } | null
export function compareSemver(
  left: string | { major: number; minor: number; patch: number; prerelease: string[] },
  right: string | { major: number; minor: number; patch: number; prerelease: string[] }
): number
export function compileSemverRange(range: string): (version: string | unknown) => boolean
export function semverSatisfies(candidate: string, range: string): boolean
export function evaluateAdvisories(
  feed: AdvisoryFeedPayload,
  input?: { version?: string | null; digests?: readonly string[] | string | Record<string, string> }
): EvaluatedAdvisory[]
export function normalizeAdvisoryDigests(
  input?: readonly string[] | string | Record<string, string> | null
): string[]

export interface ValidatedHttpsRedirectOptions {
  maxRedirects?: number
  /** Exact lowercase URL hostnames permitted for the initial URL and every redirect hop. */
  allowedHosts?: readonly string[]
  /** Permit loopback HTTP for the initial drill URL only; redirect hops remain HTTPS-only. */
  allowLoopbackHttp?: boolean
  /** Resource name used in validation errors. Defaults to `advisory feed`. */
  label?: string
}

export function fetchWithValidatedHttpsRedirects(
  fetchImpl: typeof fetch,
  feedUrl: string,
  init?: RequestInit,
  options?: ValidatedHttpsRedirectOptions
): Promise<Response>
