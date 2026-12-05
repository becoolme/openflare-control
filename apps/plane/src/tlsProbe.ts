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
 */
import { lookup, Resolver } from 'node:dns/promises'
import { connect, checkServerIdentity, rootCertificates } from 'node:tls'
import type { ConnectionOptions, TLSSocket } from 'node:tls'

export type TlsProbeErrorKind =
  | 'dns'
  | 'connect'
  | 'timeout'
  | 'tls'
  | 'cert-expired'
  | 'cert-mismatch'
  | 'cert-untrusted'
  | 'no-cert'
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

/** Classify a transport-layer error thrown before or during the handshake.
 * Certificate problems never arrive here — the handshake is permissive and
 * they surface through authorizationError instead. */
function classifyTransportError(error: unknown): TlsProbeErrorKind {
  const queue: unknown[] = [error]
  for (let scanned = 0; scanned < 16 && queue.length > 0; scanned += 1) {
    const current = queue.shift()
    if (!current || typeof current !== 'object') continue
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string') {
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENODATA') return 'dns'
      if (CONNECT_CODES.has(code)) return 'connect'
      if (
        code === 'EPROTO' ||
        code.startsWith('ERR_SSL') ||
        code.startsWith('ERR_TLS') ||
        code.includes('SSL3_') ||
        code.includes('TLS1_')
      ) {
        return 'tls'
      }
    }
    const cause = (current as { cause?: unknown }).cause
    if (cause) queue.push(cause)
    const errors = (current as { errors?: unknown }).errors
    if (Array.isArray(errors)) queue.push(...errors)
  }
  return 'other'
}

export interface AttemptOutcome {
  ok: boolean
  kind: TlsProbeErrorKind
  error: string
  certExpiresAt: Date | null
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
      const kind = classifyTransportError(error)
      const conciseMessage =
        error instanceof Error && error.message ? concise(error.message, 120) : 'transport failure'
      finish({
        ok: false,
        kind,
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
    for (const result of settled) {
      if (result.status === 'fulfilled') addresses.push(...result.value)
    }
    if (addresses.length > 0) return [...new Set(addresses)]
    throw Object.assign(new Error('DNS resolution failed: no A or AAAA records'), {
      code: 'ENOTFOUND',
    })
  }
  const found = await lookup(hostname, { all: true, verbatim: true })
  return [...new Set(found.map((entry) => entry.address))]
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
 * exception.
 */
export async function probeHostnameTls(
  hostname: string,
  config: TlsProbeConfig
): Promise<TlsProbeResult> {
  let addresses: string[]
  try {
    addresses = await resolveAddresses(hostname, config)
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    return {
      ok: false,
      kind: 'dns',
      error: concise(
        `DNS resolution failed${typeof code === 'string' ? ` (${code})` : ''}: the hostname does not resolve`
      ),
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
  let best: AttemptOutcome | null = null
  for (const address of addresses.slice(0, MAX_ADDRESSES)) {
    const outcome = await attemptOnce(hostname, address, config)
    if (outcome.ok) {
      // verifyPeerCert only passes when a readable, in-window certificate was
      // presented, so the expiry is known here.
      return { ok: true, certExpiresAt: outcome.certExpiresAt as Date }
    }
    if (!best || failureRank(outcome.kind) > failureRank(best.kind)) best = outcome
  }
  return {
    ok: false,
    kind: best?.kind ?? 'other',
    error: best?.error ?? 'probe failed',
    certExpiresAt: best?.certExpiresAt ?? null,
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
