/** Worker hostname presentation rules shared by the worker pages. */

export interface WorkerHostname {
  hostname: string
  status: string
  routeEnabled?: boolean
  routeRevision?: number
  verifiedAt?: string | null
  verificationToken?: string | null
  verificationExpiresAt?: string | null
  preemption?: boolean
  /** TLS verification lifecycle — absent entirely when never probed
   * (untested), otherwise the plane's latest verdict. */
  tlsStatus?: 'ACTIVE' | 'PENDING' | 'FAILED' | null
  tlsError?: string | null
  tlsErrorKind?: string | null
  tlsCheckedAt?: string | null
  certExpiresAt?: string | null
  /** Persisted operator-attention marker and the sweep's next automatic retry. */
  tlsActionRequired?: boolean
  tlsNextRetryAt?: string | null
  tlsStale?: boolean
  kind: string
}

type Tone = 'ok' | 'warn' | 'err' | 'info' | 'neu'

/**
 * Badge tone for the plane hostname lifecycle. Only VERIFIED rows route
 * (RV-R61); PENDING is pre-verification, everything unknown stays neutral.
 */
export function hostnameTone(status: string): Tone {
  if (status === 'VERIFIED') return 'ok'
  if (status === 'FAILED') return 'err'
  if (status === 'PENDING') return 'warn'
  return 'neu'
}

/**
 * Canonical worker URL. The one-click edge terminates TLS and redirects
 * http to https permanently, so https is the only scheme the console shows.
 */
export function workerUrl(hostname: string): string {
  return `https://${hostname}`
}

/**
 * Client-side input validation deliberately stops at obviously non-hostname
 * input. IDN, trailing-dot, label-length and canonicalization rules belong to
 * the plane, which returns typed errors the form displays unchanged.
 */
export function hasObviousHostnameInputError(value: string): boolean {
  const host = value.trim()
  return (
    host.length === 0 ||
    /\s/.test(host) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(host) ||
    host.includes('/')
  )
}

/**
 * The canonical hostname of a worker: a routed custom domain when one is
 * attached, otherwise the platform-managed hostname, otherwise the first
 * routed entry. Operators attach a custom domain precisely because it is the
 * public name; the platform-managed hostname is only the fallback. The detail
 * API does not order hostnames, so callers must never index [0] directly.
 */
export function canonicalHostname(hostnames: readonly WorkerHostname[]): WorkerHostname | null {
  const routed = hostnames.filter(isRoutedHostname)
  return (
    routed.find((h) => h.kind === 'CUSTOM') ??
    routed.find((h) => h.kind === 'MANAGED') ??
    routed[0] ??
    null
  )
}

export function isRoutedHostname(host: WorkerHostname) {
  return host.status === 'VERIFIED' && host.routeEnabled !== false
}

/* ------------------------------------------------------------------ */
/* Domain Connect one-click DNS setup                                   */
/* ------------------------------------------------------------------ */

/** Plane answer for `GET .../hostnames/:hostname/domain-connect`. */
export interface DomainConnectOffer {
  supported: boolean
  applyUrl?: string
  providerName?: string
  reason?: string
}

/** Per-hostname detection state: still loading, or the plane's answer. */
export type DomainConnectState = DomainConnectOffer | 'loading' | undefined

/** A link is rendered only when the plane produced both a verdict and a URL. */
export function domainConnectApplyUrl(state: DomainConnectState): string | null {
  if (!state || state === 'loading' || !state.supported || !state.applyUrl) return null
  // The provider host comes from tenant DNS via the plane; only ever render an
  // https link so a plane regression cannot surface another scheme.
  return state.applyUrl.startsWith('https://') ? state.applyUrl : null
}

/**
 * Reason for a definitive "not available" answer. Transient failures and
 * disabled configurations stay silent so the universal manual instructions
 * are not framed as an error the operator caused. The console translates the
 * returned reason in its locale catalog.
 */
export function domainConnectFallbackReason(state: DomainConnectState): string | null {
  if (!state || state === 'loading' || state.supported || !state.reason) return null
  switch (state.reason) {
    case 'no_domain_connect':
    case 'template_not_supported':
    case 'no_synchronous_flow':
    case 'apex_not_supported':
    case 'unavailable':
      return state.reason
    default:
      return null
  }
}

export function domainConnectFallback(state: DomainConnectState): string | null {
  switch (domainConnectFallbackReason(state)) {
    case 'no_domain_connect':
      return 'This domain’s DNS provider does not offer one-click setup. Add the records below manually.'
    case 'template_not_supported':
      return 'Your DNS provider has not enabled automatic setup for this service yet. Add the records below manually.'
    case 'no_synchronous_flow':
      return 'Your DNS provider does not support the synchronous Domain Connect flow. Add the records below manually.'
    case 'apex_not_supported':
      return 'One-click setup needs a subdomain such as www; apex domains need the manual records below.'
    case 'unavailable':
      return 'The DNS provider could not be reached just now. Retry later or add the records below manually.'
    default:
      return null
  }
}

/* ------------------------------------------------------------------ */
/* TLS verification lifecycle presentation                              */
/* ------------------------------------------------------------------ */

export type TlsState = 'untested' | 'pending' | 'active' | 'failed'

export interface TlsStateView {
  state: TlsState
  tone: Tone
  /** Short state label, e.g. "TLS active". */
  label: string
  /** Factual one-line detail: certificate expiry or the probe's own error. */
  detail?: string
  /** Structured certificate expiry detail, when `detail` describes expiry. */
  certExpiry?: { date: string; renewalOverdue: boolean }
  /** Remediation guidance keyed to the failure kind — never claims the
   * platform knows more than the probe observed. */
  hint?: string
  /** ACTIVE with expiry inside the renewal window: renewal is behind. */
  expiringSoon?: boolean
  /** The sweep should have refreshed this verdict by now. */
  stale?: boolean
  /** Compact age of the last check, e.g. "5m ago". */
  checkedAgo?: string
  /** Persisted plane verdict needs operator remediation. */
  actionRequired?: boolean
  /** Compact automatic retry deadline, e.g. "retry in 8m". */
  nextRetryLabel?: string
}

/** Certificates this close to expiry should already have renewed — the
 * edge's ACME renewal runs well ahead of it, so observing one means the
 * renewal pipeline is behind or broken. */
export const TLS_EXPIRING_SOON_MS = 14 * 86_400_000

export type RelativeAgePart =
  { kind: 'justNow' } | { kind: 'ago'; count: number; unit: 'm' | 'h' | 'd' }

export function relativeAgeParts(iso: string, nowMs: number = Date.now()): RelativeAgePart {
  const ms = nowMs - new Date(iso).getTime()
  if (!Number.isFinite(ms) || ms < 0 || ms < 45_000) return { kind: 'justNow' }
  if (ms < 90_000) return { kind: 'ago', count: 1, unit: 'm' }
  if (ms < 3_600_000) return { kind: 'ago', count: Math.round(ms / 60_000), unit: 'm' }
  if (ms < 90_000 * 60 * 24) return { kind: 'ago', count: Math.round(ms / 3_600_000), unit: 'h' }
  return { kind: 'ago', count: Math.round(ms / 86_400_000), unit: 'd' }
}

/** Compact relative age for probe freshness display. */
export function relativeAge(iso: string, nowMs: number = Date.now()): string {
  const part = relativeAgeParts(iso, nowMs)
  return part.kind === 'justNow' ? 'just now' : `${part.count}${part.unit} ago`
}

export type RelativeDeadlinePart =
  { kind: 'dueNow' } | { kind: 'in'; count: number; unit: 'm' | 'h' | 'd' }

export function relativeDeadlineParts(
  iso: string,
  nowMs: number = Date.now()
): RelativeDeadlinePart {
  const ms = new Date(iso).getTime() - nowMs
  if (!Number.isFinite(ms) || ms <= 0) return { kind: 'dueNow' }
  if (ms < 90_000) return { kind: 'in', count: 1, unit: 'm' }
  if (ms < 3_600_000) return { kind: 'in', count: Math.round(ms / 60_000), unit: 'm' }
  if (ms < 90_000 * 60 * 24) return { kind: 'in', count: Math.round(ms / 3_600_000), unit: 'h' }
  return { kind: 'in', count: Math.round(ms / 86_400_000), unit: 'd' }
}

/** Compact future deadline for the automatic retry. Past timestamps mean the
 * sweep is already due — do not render a negative duration as reassurance. */
export function relativeDeadline(iso: string, nowMs: number = Date.now()): string {
  const part = relativeDeadlineParts(iso, nowMs)
  return part.kind === 'dueNow' ? 'retry due now' : `retry in ${part.count}${part.unit}`
}

/** UTC-pinned: certificate instants render as their UTC date — a
 * local-timezone rendering would shift the day and misstate the deadline. */
const dateFmt = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
})

function formatExpiry(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : dateFmt.format(date)
}

/**
 * Remediation hint per failure kind. `edgeTarget` is the platform hostname
 * the CNAME should point at (the worker's managed hostname); without it the
 * guidance stays generic rather than inventing a target.
 */
function tlsHint(
  kind: string | null | undefined,
  state: TlsState,
  edgeTarget?: string | null
): string | undefined {
  const target = edgeTarget ? `\`${edgeTarget}\`` : 'this platform’s edge'
  const pending = state === 'pending'
  switch (kind) {
    case 'dns':
      return pending
        ? `Waiting for DNS — create the CNAME record pointing this hostname at ${target} if you have not yet.`
        : `The hostname does not resolve — create or fix the CNAME record pointing it at ${target}.`
    case 'connect':
    case 'timeout':
      return pending
        ? 'The edge is not answering yet at the resolved address — DNS may still be propagating.'
        : 'Nothing answers on port 443 at the resolved address — check the CNAME target and that the edge is publicly reachable.'
    case 'no-cert':
      return pending
        ? 'Certificate issuance is in progress — this typically completes within a few minutes of DNS propagating.'
        : 'No certificate has been issued — ACME issuance is failing. Check the CNAME target and that port 80 is publicly reachable for the HTTP-01 challenge.'
    case 'cert-expired':
      return 'The served certificate has expired — automatic renewal is failing. Check the edge’s ACME state and logs.'
    case 'cert-mismatch':
      return 'The served certificate covers different names — the hostname probably does not point at this edge.'
    case 'cert-untrusted':
      return 'The served certificate is not publicly trusted — the hostname may not point at this edge.'
    case 'tls':
      return 'The resolved address does not complete a TLS handshake — the hostname may not point at this edge.'
    case 'blocked':
      return 'The hostname resolves only to non-public addresses — point its DNS at a public address so the edge can be reached and checked.'
    default:
      return undefined
  }
}

/**
 * Presentational state machine for a custom hostname's TLS verdict. Renders
 * exactly what the plane persisted — never upgrades a stale or missing
 * verdict into something more reassuring.
 */
export function tlsStateView(
  host: WorkerHostname,
  opts: { nowMs?: number; edgeTarget?: string | null } = {}
): TlsStateView {
  const nowMs = opts.nowMs ?? Date.now()
  const checkedAgo = host.tlsCheckedAt ? relativeAge(host.tlsCheckedAt, nowMs) : undefined
  const stale = host.tlsStale === true
  const marker = {
    ...(host.tlsActionRequired === true ? { actionRequired: true } : {}),
    ...(host.tlsNextRetryAt
      ? { nextRetryLabel: relativeDeadline(host.tlsNextRetryAt, nowMs) }
      : {}),
  }
  if (!host.tlsStatus) {
    return {
      state: 'untested',
      tone: 'neu',
      label: 'TLS not yet checked',
      ...(checkedAgo ? { checkedAgo } : {}),
      ...marker,
    }
  }
  if (host.tlsStatus === 'ACTIVE') {
    const expiresMs = host.certExpiresAt ? new Date(host.certExpiresAt).getTime() : null
    const expiringSoon = expiresMs !== null && expiresMs - nowMs < TLS_EXPIRING_SOON_MS
    return {
      state: 'active',
      tone: expiringSoon ? 'warn' : 'ok',
      label: 'TLS active',
      detail: host.certExpiresAt
        ? `cert expires ${formatExpiry(host.certExpiresAt)}${
            expiringSoon ? ' — renewal appears overdue' : ''
          }`
        : undefined,
      ...(host.certExpiresAt
        ? { certExpiry: { date: formatExpiry(host.certExpiresAt), renewalOverdue: expiringSoon } }
        : {}),
      hint: expiringSoon
        ? 'Automatic renewal should have completed by now — check the edge’s ACME state and logs.'
        : undefined,
      ...(expiringSoon ? { expiringSoon: true } : {}),
      ...(stale ? { stale: true } : {}),
      ...(checkedAgo ? { checkedAgo } : {}),
      ...marker,
    }
  }
  if (host.tlsStatus === 'PENDING') {
    return {
      state: 'pending',
      tone: 'warn',
      label: 'TLS pending',
      detail: host.tlsError ?? undefined,
      hint: tlsHint(host.tlsErrorKind, 'pending', opts.edgeTarget),
      ...(stale ? { stale: true } : {}),
      ...(checkedAgo ? { checkedAgo } : {}),
      ...marker,
    }
  }
  return {
    state: 'failed',
    tone: 'err',
    label: 'TLS failed',
    detail: host.tlsError ?? undefined,
    hint: tlsHint(host.tlsErrorKind, 'failed', opts.edgeTarget),
    ...(stale ? { stale: true } : {}),
    ...(checkedAgo ? { checkedAgo } : {}),
    ...marker,
  }
}
