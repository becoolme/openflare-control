/**
 * Active TLS probe for custom hostnames.
 *
 * Truth model: the only thing a hostname's TLS state can honestly mean is
 * what a TLS client observes when it connects — never what the platform
 * believes should be configured. This probe therefore performs a real TCP
 * connect and TLS handshake against the addresses public (or operator-
 * configured) DNS returns for the hostname, with the hostname as SNI, and
 * classifies the outcome:
 *
 * - success requires the full browser contract: a chain that validates
 *   against the probe's trust roots, a certificate inside its validity
 *   window, and a certificate whose SANs cover the hostname;
 * - failures are classified coarsely (dns/connect/timeout/tls/cert-*)
 *   without copying syscall detail, matching the git-runner reachability
 *   probe's vocabulary;
 * - the Traefik fallback certificate (CN "TRAEFIK DEFAULT CERT") is detected
 *   explicitly: it is the platform's tell that no ACME certificate has been
 *   issued for the hostname yet, which is what distinguishes "issuance
 *   pending/failed" from a mispointed hostname.
 *
 * Vantage-point honesty: the probe runs wherever the plane runs. On the
 * single-node all-in-one deployment that is the same host as the edge, so a
 * successful probe proves the edge serves a valid certificate but inherits
 * the host's NAT/hairpin behavior — an operator whose edge is not
 * self-reachable can disable the sweep (PLANE_TLS_PROBE_INTERVAL_MS=0) and
 * the state honestly stays "untested" instead of manufacturing failures.
 * The probe never claims public-internet reachability it cannot see.
 *
 * One permissive handshake is enough: node's TLS stack always verifies the
 * peer chain and surfaces the verdict through socket.authorized /
 * authorizationError even with rejectUnauthorized=false, so the probe reads
 * the certificate, the chain verdict and the hostname verdict from a single
 * connection instead of paying for two.
 *
 * Egress guard: a verified hostname's DNS answers are tenant-controlled, so
 * every resolved address is vetted before it is dialed. By default only
 * globally routable addresses are probed (`globallyRoutableIp`, the shared
 * `public` egress policy); a hostname that resolves only to private,
 * loopback, link-local or metadata addresses is refused without any
 * connection attempt instead of completing a handshake with an internal
 * service. Hermetic and split-horizon test lanes whose edge legitimately
 * lives on a private network opt out explicitly (see TlsProbeConfig).
 */
import { lookup, Resolver } from 'node:dns/promises'
import { connect, checkServerIdentity, rootCertificates } from 'node:tls'
import type { ConnectionOptions, TLSSocket } from 'node:tls'
import { globallyRoutableIp, type AddressGuard } from './outboundUrl.js'

export type TlsProbeErrorKind =
  | 'dns'
  | 'connect'
  | 'timeout'
  | 'tls'
  | 'cert-expired'
  | 'cert-mismatch'
  | 'cert-untrusted'
  | 'no-cert'
  | 'blocked'
  | 'other'

export interface TlsProbeSuccess {
  ok: true
  certExpiresAt: Date
}

export interface TlsProbeFailure {
  ok: false
  kind: TlsProbeErrorKind
  /** Concise operator-safe message; never carries syscall dumps or secrets. */
  error: string
  /** Expiry of the presented certificate, when one was presented at all. */
  certExpiresAt: Date | null
  /** The failure is local or transient (the plane's resolver or network), so
   * it says nothing about the hostname. Persistence treats it as `unknown`
   * and leaves the stored verdict untouched. */
  inconclusive?: true
}

export type TlsProbeResult = TlsProbeSuccess | TlsProbeFailure

export interface TlsProbeConfig {
  /** Per-address total connect+handshake budget. */
  timeoutMs: number
  /** TLS port — 443 in production; the override exists for hermetic tests. */
  port: number
  /** Replacement resolver servers. Empty/undefined uses the system resolver
   * (hosts-file aware). Production deployments never need this; split-horizon
   * operators and hermetic test lanes pin a DNS server that answers for the
   * probed zones. */
  dnsServers?: readonly string[] | undefined
  /** Additional PEM trust roots (private/staging ACME CA). The system roots
   * always apply; these are appended, matching the way Traefik's own
   * caCertificates extend rather than replace verification. */
  ca?: string | undefined
  /** Decides whether a resolved address may be dialed. Production composition
   * leaves this unset, so only globally routable addresses are probed.
   * Hermetic test lanes inject a permissive guard for their loopback servers;
   * the plane composition widens it to private-network addresses only when
   * the operator sets PLANE_TLS_PROBE_ALLOW_PRIVATE_ADDRESSES=1 for a
   * private test or split-horizon lane. Never widen this for a deployment
   * where tenants control the probed DNS answers. */
  addressGuard?: AddressGuard | undefined
}

/**
 * Keep only the resolved addresses the guard allows. The probe dials the
 * vetted address directly (with the hostname as SNI), so filtering here —
 * between resolution and connect — leaves no second lookup for a rebinding
 * answer to slip through.
 */
export function filterProbeAddresses(
  addresses: readonly string[],
  addressGuard: AddressGuard = globallyRoutableIp
): string[] {
  return addresses.filter((address) => addressGuard(address))
}

export const DEFAULT_TLS_PROBE_TIMEOUT_MS = 8000
export const DEFAULT_TLS_PROBE_PORT = 443

/** Connect-failure codes sharing one operator meaning: nothing TLS-speaking
 * answered at the resolved address. */
const CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
  'EADDRNOTAVAIL',
])

/** Connect-failure codes raised by the plane's own network stack before any
 * packet reaches the hostname's address: no local route, no usable source
 * address, interface down or local resource exhaustion. They describe the
 * probe's vantage point, not the hostname, so they are inconclusive. */
const LOCAL_CONNECT_CODES = new Set([
  'ENETUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'ENOBUFS',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
])

/** Resolver codes that are definitive answers about the name: NXDOMAIN
 * (ENOTFOUND) or an authoritative "no records of this type" (ENODATA). */
const DEFINITIVE_DNS_CODES = new Set(['ENOTFOUND', 'ENODATA'])

/** Resolver codes describing a transient or local resolution failure — the
 * resolver timed out, refused, could not reach upstream or answered SERVFAIL.
 * None of them says the hostname is broken. */
const INCONCLUSIVE_DNS_CODES = new Set([
  'EAI_AGAIN',
  'EAI_FAIL',
  'EAI_MEMORY',
  'EAI_SYSTEM',
  'ETIMEOUT',
  'ETIMEDOUT',
  'ESERVFAIL',
  'EREFUSED',
  'ECONNREFUSED',
  'ECANCELLED',
  'EDESTRUCTION',
  'EFORMERR',
  'EBADRESP',
  'ENOMEM',
  'ECONNRESET',
  'ENETUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
])

/** Cap the per-probe address attempts: a round-robin answer must not turn one
 * probe into an unbounded series of handshakes. */
const MAX_ADDRESSES = 4

export interface PeerCertShape {
  subject?: { CN?: string }
  issuer?: { CN?: string }
  valid_from?: string
  valid_to?: string
  subjectaltname?: string
}

const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
}

/**
 * Parse OpenSSL's certificate time rendering (`Nov 11 14:47:51 2126 GMT`).
 * The format is fixed — one or two day digits, always GMT — but Date.parse
 * implementations are not required to accept it, so the parse is explicit.
 * Returns null on any deviation rather than guessing.
 */
export function parseCertTime(value: string | undefined): Date | null {
  if (!value) return null
  const match = /^(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+GMT$/.exec(value)
  if (!match) return null
  const month = MONTHS[match[1]!]
  if (month === undefined) return null
  const ms = Date.UTC(
    Number(match[6]),
    month,
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5])
  )
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? null : date
}

function isTraefikDefaultCert(cert: PeerCertShape): boolean {
  const cn = (cert.subject?.CN ?? '').toUpperCase()
  const issuer = (cert.issuer?.CN ?? '').toUpperCase()
  return cn.includes('TRAEFIK DEFAULT CERT') || issuer.includes('TRAEFIK DEFAULT CERT')
}

function concise(value: string, max = 160): string {
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? collapsed.slice(0, max - 1) + '…' : collapsed
}

function sansOf(cert: PeerCertShape): string[] {
  const alt = cert.subjectaltname ?? ''
  return alt
    .split(',')
    .map((entry) => entry.trim().replace(/^DNS:/, ''))
    .filter(Boolean)
}

export interface TransportClassification {
  kind: TlsProbeErrorKind
  /** True when the error came from the plane's own resolver or network stack
   * rather than from the hostname's address. */
  inconclusive: boolean
}

/** Classify a transport-layer error thrown before or during the handshake.
 * Certificate problems never arrive here — the handshake is permissive and
 * they surface through authorizationError instead. A refused or reset
 * connection is the remote's answer and stays a verdict; a missing local
 * route or address is the probe's own problem and is inconclusive. */
export function classifyTransportError(error: unknown): TransportClassification {
  const queue: unknown[] = [error]
  for (let scanned = 0; scanned < 16 && queue.length > 0; scanned += 1) {
    const current = queue.shift()
    if (!current || typeof current !== 'object') continue
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string') {
      if (DEFINITIVE_DNS_CODES.has(code)) return { kind: 'dns', inconclusive: false }
      if (code.startsWith('EAI_')) return { kind: 'dns', inconclusive: true }
      if (LOCAL_CONNECT_CODES.has(code)) return { kind: 'connect', inconclusive: true }
      if (CONNECT_CODES.has(code)) return { kind: 'connect', inconclusive: false }
      if (
        code === 'EPROTO' ||
        code.startsWith('ERR_SSL') ||
        code.startsWith('ERR_TLS') ||
        code.includes('SSL3_') ||
        code.includes('TLS1_')
      ) {
        return { kind: 'tls', inconclusive: false }
      }
    }
    const cause = (current as { cause?: unknown }).cause
    if (cause) queue.push(cause)
    const errors = (current as { errors?: unknown }).errors
    if (Array.isArray(errors)) queue.push(...errors)
  }
  return { kind: 'other', inconclusive: false }
}

function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' ? code : null
}

export interface ResolutionFailureClassification {
  /** The resolver code reported to the operator, when one is known. */
  code: string | null
  inconclusive: boolean
}

/**
 * Classify failed address resolution. Each element is the rejection of one
 * lookup (the system resolver issues one; a pinned resolver issues A and
 * AAAA separately). The name is definitively broken only when every lookup
 * returned a definitive answer — NXDOMAIN or an empty record set. A single
 * timeout, SERVFAIL, refusal or unclassifiable error means the plane could
 * not observe the name, so the outcome is inconclusive.
 */
export function classifyResolutionFailure(
  errors: readonly unknown[]
): ResolutionFailureClassification {
  const codes = errors.map(errorCode)
  const definitive =
    codes.length > 0 && codes.every((code) => code && DEFINITIVE_DNS_CODES.has(code))
  if (definitive) {
    return { code: codes.includes('ENOTFOUND') ? 'ENOTFOUND' : 'ENODATA', inconclusive: false }
  }
  const transient = codes.find((code) => code && INCONCLUSIVE_DNS_CODES.has(code))
  return {
    code: transient ?? codes.find((code) => code && !DEFINITIVE_DNS_CODES.has(code)) ?? null,
    inconclusive: true,
  }
}

class ResolutionError extends Error {
  constructor(readonly errors: readonly unknown[]) {
    super('DNS resolution failed')
  }
}

export interface AttemptOutcome {
  ok: boolean
  kind: TlsProbeErrorKind
  error: string
  certExpiresAt: Date | null
  inconclusive?: boolean
}

export interface PeerCertVerdict {
  authorized: boolean
  authorizationError: unknown
}

/**
 * Pure certificate classification — separated from the socket so tests drive
 * every branch with fabricated inputs. Precedence is deliberate:
 *
 * 1. expiry first, against the probe's own clock: an expired leaf is expired
 *    no matter which chain link the validator tripped over first;
 * 2. the platform edge fallback certificate next: it also fails chain and
 *    hostname checks, but its meaning — no ACME certificate issued yet — is
 *    the operationally decisive one;
 * 3. chain verdict, with the altname-invalid special case meaning "trusted
 *    certificate, wrong names" (typically DNS pointing elsewhere);
 * 4. hostname coverage as an explicit final gate, so a runtime behavior
 *    change can never silently drop coverage validation.
 */
export function classifyPeerCert(
  hostname: string,
  cert: PeerCertShape | null,
  verdict: PeerCertVerdict,
  now: Date = new Date()
): AttemptOutcome {
  if (!cert || typeof cert !== 'object' || !cert.valid_to) {
    // A TLS server that completes a handshake without any certificate is not
    // a certificate problem — it is not meaningfully serving TLS at all.
    return {
      ok: false,
      kind: 'tls',
      error: 'TLS handshake completed without a certificate',
      certExpiresAt: null,
    }
  }
  const expiresAt = parseCertTime(cert.valid_to)
  if (expiresAt && expiresAt.getTime() <= now.getTime()) {
    return {
      ok: false,
      kind: 'cert-expired',
      error: `certificate expired ${expiresAt.toISOString().slice(0, 10)}`,
      certExpiresAt: expiresAt,
    }
  }
  if (isTraefikDefaultCert(cert)) {
    return {
      ok: false,
      kind: 'no-cert',
      error: 'no certificate issued for this hostname — the edge serves its fallback certificate',
      certExpiresAt: expiresAt,
    }
  }
  const chainError = verdict.authorized ? null : verdict.authorizationError
  if (chainError) {
    const code = typeof chainError === 'string' ? chainError : String(chainError)
    if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
      // Chain-valid but for different names: typically the platform wildcard
      // (route missing) or another server entirely (mispointed DNS).
      const covers = sansOf(cert).slice(0, 4).join(', ')
      return {
        ok: false,
        kind: 'cert-mismatch',
        error: concise(
          `certificate does not cover this hostname${covers ? ` (covers ${covers})` : ''}`
        ),
        certExpiresAt: expiresAt,
      }
    }
    if (code === 'CERT_HAS_EXPIRED') {
      // The leaf is inside its window but a certificate up the chain is not.
      return {
        ok: false,
        kind: 'cert-expired',
        error: 'a certificate in the chain has expired',
        certExpiresAt: expiresAt,
      }
    }
    const friendly =
      code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN'
        ? 'certificate is self-signed and not publicly trusted'
        : 'certificate chain is not publicly trusted'
    return { ok: false, kind: 'cert-untrusted', error: friendly, certExpiresAt: expiresAt }
  }
  // Belt and braces: authorized=true already implies the altname check passed
  // inside the TLS stack, but verify explicitly so a future node behavior
  // change can never silently downgrade coverage validation.
  const identityError = checkServerIdentity(
    hostname,
    cert as Parameters<typeof checkServerIdentity>[1]
  )
  if (identityError) {
    const covers = sansOf(cert).slice(0, 4).join(', ')
    return {
      ok: false,
      kind: 'cert-mismatch',
      error: concise(
        `certificate does not cover this hostname${covers ? ` (covers ${covers})` : ''}`
      ),
      certExpiresAt: expiresAt,
    }
  }
  if (!expiresAt) {
    return {
      ok: false,
      kind: 'other',
      error: 'certificate validity time is unreadable',
      certExpiresAt: null,
    }
  }
  return { ok: true, kind: 'other', error: '', certExpiresAt: expiresAt }
}

function verifyPeerCert(hostname: string, socket: TLSSocket): AttemptOutcome {
  const cert = socket.getPeerCertificate() as PeerCertShape & { raw?: Buffer }
  const hasCert = cert && typeof cert === 'object' && Object.keys(cert).length > 0
  return classifyPeerCert(
    hostname,
    hasCert ? cert : null,
    { authorized: socket.authorized, authorizationError: socket.authorizationError },
    new Date()
  )
}

function attemptOnce(
  hostname: string,
  address: string,
  config: TlsProbeConfig
): Promise<AttemptOutcome> {
  return new Promise((resolve) => {
    const options: ConnectionOptions = {
      host: address,
      port: config.port,
      servername: hostname,
      // Permissive on purpose: verification still runs and is read back from
      // socket.authorized/authorizationError, but the handshake completes so
      // the presented certificate is available for classification either way.
      rejectUnauthorized: false,
      // node's `ca` option REPLACES the default trust store rather than
      // extending it, so the configured extra roots are appended to the
      // bundled public roots explicitly — an operator with a private ACME CA
      // must not silently lose trust in publicly-issued certificates.
      ca: config.ca ? [...rootCertificates, config.ca] : undefined,
    }
    let settled = false
    const finish = (outcome: AttemptOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(outcome)
    }
    const socket = connect(options)
    const timer = setTimeout(() => {
      finish({
        ok: false,
        kind: 'timeout',
        error: `no response within ${Math.round(config.timeoutMs / 1000)}s (${address}:${config.port})`,
        certExpiresAt: null,
      })
    }, config.timeoutMs)
    timer.unref?.()
    socket.once('secureConnect', () => {
      const verdict = verifyPeerCert(hostname, socket)
      finish({
        ok: verdict.ok,
        kind: verdict.kind,
        error: verdict.error,
        certExpiresAt: verdict.certExpiresAt,
      })
    })
    socket.once('error', (error) => {
      const { kind, inconclusive } = classifyTransportError(error)
      const conciseMessage =
        error instanceof Error && error.message ? concise(error.message, 120) : 'transport failure'
      finish({
        ok: false,
        kind,
        inconclusive,
        error:
          kind === 'connect'
            ? `connection failed (${address}:${config.port}): ${conciseMessage}`
            : kind === 'tls'
              ? `TLS handshake failed: ${conciseMessage}`
              : conciseMessage,
        certExpiresAt: null,
      })
    })
  })
}

async function resolveAddresses(hostname: string, config: TlsProbeConfig): Promise<string[]> {
  if (config.dnsServers && config.dnsServers.length > 0) {
    const resolver = new Resolver({ timeout: 4000, tries: 1 })
    resolver.setServers([...config.dnsServers])
    const settled = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ])
    const addresses: string[] = []
    const errors: unknown[] = []
    for (const result of settled) {
      if (result.status === 'fulfilled') addresses.push(...result.value)
      else errors.push(result.reason)
    }
    if (addresses.length > 0) return [...new Set(addresses)]
    // Both families answered with no addresses at all: definitively empty.
    if (errors.length === 0) {
      throw new ResolutionError([Object.assign(new Error('no records'), { code: 'ENODATA' })])
    }
    throw new ResolutionError(errors)
  }
  try {
    const found = await lookup(hostname, { all: true, verbatim: true })
    return [...new Set(found.map((entry) => entry.address))]
  } catch (error) {
    throw new ResolutionError([error])
  }
}

/**
 * Diagnostic rank of a failure kind. When every resolved address fails, the
 * probe reports the most advanced failure: a completed handshake that
 * presented a bad certificate is strictly more diagnostic than a refused
 * connection on a parallel address family, which in turn outranks a stack
 * failure the probe could not classify at all.
 */
function failureRank(kind: TlsProbeErrorKind): number {
  switch (kind) {
    case 'cert-expired':
    case 'cert-mismatch':
    case 'cert-untrusted':
    case 'no-cert':
      return 5
    case 'tls':
      return 4
    case 'timeout':
      return 3
    case 'connect':
      return 2
    case 'dns':
    case 'blocked':
      return 1
    default:
      return 0
  }
}

/**
 * Probe one hostname. Resolves the name, then attempts addresses in resolver
 * order — first success wins, mirroring what a client without happy-eyeballs
 * would experience; when every address fails, the most diagnostic failure is
 * reported (see failureRank). Never throws: a probe IS the observation of an
 * outcome, so every failure mode is a classified result instead of an
 * exception. Failures of the plane's own resolver or network stack carry
 * `inconclusive: true` so persistence can keep the previous verdict.
 */
export async function probeHostnameTls(
  hostname: string,
  config: TlsProbeConfig
): Promise<TlsProbeResult> {
  let addresses: string[]
  try {
    addresses = await resolveAddresses(hostname, config)
  } catch (error) {
    const { code, inconclusive } = classifyResolutionFailure(
      error instanceof ResolutionError ? error.errors : [error]
    )
    const suffix = code ? ` (${code})` : ''
    if (inconclusive) {
      // The resolver could not answer — timeout, SERVFAIL, refusal or a local
      // network fault. That is not evidence about the hostname.
      return {
        ok: false,
        kind: 'dns',
        inconclusive: true,
        error: concise(`DNS lookup inconclusive${suffix}: the resolver did not answer`),
        certExpiresAt: null,
      }
    }
    return {
      ok: false,
      kind: 'dns',
      error: concise(`DNS resolution failed${suffix}: the hostname does not resolve`),
      certExpiresAt: null,
    }
  }
  if (addresses.length === 0) {
    return {
      ok: false,
      kind: 'dns',
      error: 'DNS resolution returned no addresses',
      certExpiresAt: null,
    }
  }
  // The hostname's owner controls these DNS answers, so an address is dialed
  // only when the egress guard allows it. When no answer is allowed the
  // probe refuses before any handshake: completing one against a private,
  // loopback, link-local or metadata address would leak that service's
  // certificate to the hostname owner.
  const allowedAddresses = filterProbeAddresses(
    addresses,
    config.addressGuard ?? globallyRoutableIp
  )
  if (allowedAddresses.length === 0) {
    return {
      ok: false,
      kind: 'blocked',
      // Deliberately no addresses in the message: with a pinned
      // split-horizon resolver the answers may be operator-internal.
      error: 'DNS resolution returned only non-public addresses — refusing to probe',
      certExpiresAt: null,
    }
  }
  const outcomes: AttemptOutcome[] = []
  for (const address of allowedAddresses.slice(0, MAX_ADDRESSES)) {
    const outcome = await attemptOnce(hostname, address, config)
    if (outcome.ok) {
      // verifyPeerCert only passes when a readable, in-window certificate was
      // presented, so the expiry is known here.
      return { ok: true, certExpiresAt: outcome.certExpiresAt as Date }
    }
    outcomes.push(outcome)
  }
  return summarizeAttemptFailures(outcomes)
}

/**
 * Reduce the failed per-address attempts to one result. Any conclusive
 * failure is a verdict about the hostname, and the most diagnostic one wins
 * (see failureRank). Only when every address failed for local reasons — no
 * route, no source address — is the whole probe inconclusive.
 */
export function summarizeAttemptFailures(outcomes: readonly AttemptOutcome[]): TlsProbeFailure {
  let best: AttemptOutcome | null = null
  for (const outcome of outcomes) {
    if (outcome.inconclusive) continue
    if (!best || failureRank(outcome.kind) > failureRank(best.kind)) best = outcome
  }
  if (best) {
    return { ok: false, kind: best.kind, error: best.error, certExpiresAt: best.certExpiresAt }
  }
  const local = outcomes[0]
  return {
    ok: false,
    kind: local?.kind ?? 'other',
    error: local?.error ?? 'probe failed',
    certExpiresAt: null,
    inconclusive: true,
  }
}

/** Shape of the injectable probe used by the verification sweep and the
 * on-demand endpoint. Tests substitute a scripted implementation; production
 * wires probeHostnameTls. */
export type TlsProbeFn = (hostname: string, config: TlsProbeConfig) => Promise<TlsProbeResult>

/** Composition-level TLS verification settings shared by the sweep, the
 * management endpoints and (for staleness derivation) read paths. */
export interface TlsVerificationSettings {
  /** Sweep cadence; 0 disables the background sweep (probes then only run
   * on demand). */
  intervalMs: number
  /** Grace window after DNS ownership verification during which infrastructure-
   * consistent failures report as PENDING rather than FAILED. */
  pendingWindowMs: number
  probe: TlsProbeFn
  probeConfig: TlsProbeConfig
}

export const DEFAULT_TLS_PROBE_INTERVAL_MS = 10 * 60_000
export const DEFAULT_TLS_PROBE_PENDING_MS = 30 * 60_000

/** A stored verdict is fresh enough to serve as the answer to an on-demand
 * check request without re-probing. */
export const TLS_CHECK_FRESH_MS = 15_000

/** Per-host floor between two handshakes, whatever the stored verdict. Every
 * handshake against an exact-host route can trigger an edge ACME issuance
 * attempt, so even an actionable (FAILED or renewal-overdue) hostname is
 * re-probed at most this often by retry-now, the sweep or post-deploy
 * audits combined. */
export const TLS_PROBE_MIN_INTERVAL_MS = 30_000
