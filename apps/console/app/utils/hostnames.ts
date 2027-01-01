/** Worker hostname presentation rules shared by the worker pages. */
import { translate } from '~/composables/useI18n'

/** Localizes the sentences this module builds. Callers pass their reactive
 *  `t()`; the English catalog is the default so existing callers and tests
 *  keep their exact wording. */
export type HostnameTranslate = (key: string, params?: Record<string, string | number>) => string

const english: HostnameTranslate = (key, params) => translate('en', key, params)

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

/** Resource-agnostic row rendered by the shared domain table. Worker hostnames
 *  and standalone app domains map onto this shape. */
export interface DomainRow extends WorkerHostname {
  portName?: string
  /** TXT record name; defaults to `_openflare.<hostname>`. */
  verificationName?: string | null
  /** Whether the table should render the TLS lifecycle line for this row. */
  showTls?: boolean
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
 * Muted fallback text for a definitive "not available" answer. Transient
 * failures and disabled configurations stay silent so the universal manual
 * instructions are not framed as an error the operator caused.
 */
export function domainConnectFallback(
  state: DomainConnectState,
  t: HostnameTranslate = english
): string | null {
  if (!state || state === 'loading' || state.supported || !state.reason) return null
  switch (state.reason) {
    case 'no_domain_connect':
    case 'template_not_supported':
    case 'no_synchronous_flow':
    case 'apex_not_supported':
    case 'unavailable':
      return t(`worker.hostnames.dcFallback.${state.reason}`)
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

/** Compact relative age for probe freshness display. */
export function relativeAge(iso: string, nowMs: number = Date.now()): string {
  const ms = nowMs - new Date(iso).getTime()
  if (!Number.isFinite(ms) || ms < 0) return 'just now'
  if (ms < 45_000) return 'just now'
  if (ms < 90_000) return '1m ago'
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
  if (ms < 90_000 * 60 * 24) return `${Math.round(ms / 3_600_000)}h ago`
  return `${Math.round(ms / 86_400_000)}d ago`
}

/** Compact future deadline for the automatic retry. Past timestamps mean the
 * sweep is already due — do not render a negative duration as reassurance. */
export function relativeDeadline(iso: string, nowMs: number = Date.now()): string {
  const ms = new Date(iso).getTime() - nowMs
  if (!Number.isFinite(ms) || ms <= 0) return 'retry due now'
  if (ms < 90_000) return 'retry in 1m'
  if (ms < 3_600_000) return `retry in ${Math.round(ms / 60_000)}m`
  if (ms < 90_000 * 60 * 24) return `retry in ${Math.round(ms / 3_600_000)}h`
  return `retry in ${Math.round(ms / 86_400_000)}d`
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
  edgeTarget: string | null | undefined,
  t: HostnameTranslate
): string | undefined {
  const target = edgeTarget ? `\`${edgeTarget}\`` : t('worker.hostnames.tls.edgeTargetGeneric')
  const pending = state === 'pending'
  switch (kind) {
    case 'dns':
      return pending
        ? t('worker.hostnames.tls.hint.dnsPending', { target })
        : t('worker.hostnames.tls.hint.dnsFailed', { target })
    case 'connect':
    case 'timeout':
      return t(
        pending
          ? 'worker.hostnames.tls.hint.connectPending'
          : 'worker.hostnames.tls.hint.connectFailed'
      )
    case 'no-cert':
      return t(
        pending
          ? 'worker.hostnames.tls.hint.noCertPending'
          : 'worker.hostnames.tls.hint.noCertFailed'
      )
    case 'cert-expired':
      return t('worker.hostnames.tls.hint.certExpired')
    case 'cert-mismatch':
      return t('worker.hostnames.tls.hint.certMismatch')
    case 'cert-untrusted':
      return t('worker.hostnames.tls.hint.certUntrusted')
    case 'tls':
      return t('worker.hostnames.tls.hint.tlsHandshake')
    case 'blocked':
      return t('worker.hostnames.tls.hint.blocked')
    default:
      return undefined
  }
}

/** Localized twin of `relativeAge` with the same thresholds. */
function ageLabel(iso: string, nowMs: number, t: HostnameTranslate): string {
  const ms = nowMs - new Date(iso).getTime()
  if (!Number.isFinite(ms) || ms < 45_000) return t('worker.hostnames.tls.ageJustNow')
  if (ms < 90_000) return t('worker.hostnames.tls.ageMinutes', { count: 1 })
  if (ms < 3_600_000)
    return t('worker.hostnames.tls.ageMinutes', { count: Math.round(ms / 60_000) })
  if (ms < 90_000 * 60 * 24)
    return t('worker.hostnames.tls.ageHours', { count: Math.round(ms / 3_600_000) })
  return t('worker.hostnames.tls.ageDays', { count: Math.round(ms / 86_400_000) })
}

/** Localized twin of `relativeDeadline` with the same thresholds. */
function deadlineLabel(iso: string, nowMs: number, t: HostnameTranslate): string {
  const ms = new Date(iso).getTime() - nowMs
  if (!Number.isFinite(ms) || ms <= 0) return t('worker.hostnames.tls.retryDueNow')
  if (ms < 90_000) return t('worker.hostnames.tls.retryInMinutes', { count: 1 })
  if (ms < 3_600_000)
    return t('worker.hostnames.tls.retryInMinutes', { count: Math.round(ms / 60_000) })
  if (ms < 90_000 * 60 * 24)
    return t('worker.hostnames.tls.retryInHours', { count: Math.round(ms / 3_600_000) })
  return t('worker.hostnames.tls.retryInDays', { count: Math.round(ms / 86_400_000) })
}

/**
 * Presentational state machine for a custom hostname's TLS verdict. Renders
 * exactly what the plane persisted — never upgrades a stale or missing
 * verdict into something more reassuring.
 */
export function tlsStateView(
  host: WorkerHostname,
  opts: { nowMs?: number; edgeTarget?: string | null; t?: HostnameTranslate } = {}
): TlsStateView {
  const t = opts.t ?? english
  const nowMs = opts.nowMs ?? Date.now()
  const checkedAgo = host.tlsCheckedAt ? ageLabel(host.tlsCheckedAt, nowMs, t) : undefined
  const stale = host.tlsStale === true
  const marker = {
    ...(host.tlsActionRequired === true ? { actionRequired: true } : {}),
    ...(host.tlsNextRetryAt
      ? { nextRetryLabel: deadlineLabel(host.tlsNextRetryAt, nowMs, t) }
      : {}),
  }
  if (!host.tlsStatus) {
    return {
      state: 'untested',
      tone: 'neu',
      label: t('worker.hostnames.tls.untested'),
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
      label: t('worker.hostnames.tls.active'),
      detail: host.certExpiresAt
        ? t(
            expiringSoon
              ? 'worker.hostnames.tls.certExpiresOverdue'
              : 'worker.hostnames.tls.certExpires',
            { date: formatExpiry(host.certExpiresAt) }
          )
        : undefined,
      hint: expiringSoon ? t('worker.hostnames.tls.hint.renewalOverdue') : undefined,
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
      label: t('worker.hostnames.tls.pending'),
      detail: host.tlsError ?? undefined,
      hint: tlsHint(host.tlsErrorKind, 'pending', opts.edgeTarget, t),
      ...(stale ? { stale: true } : {}),
      ...(checkedAgo ? { checkedAgo } : {}),
      ...marker,
    }
  }
  return {
    state: 'failed',
    tone: 'err',
    label: t('worker.hostnames.tls.failed'),
    detail: host.tlsError ?? undefined,
    hint: tlsHint(host.tlsErrorKind, 'failed', opts.edgeTarget, t),
    ...(stale ? { stale: true } : {}),
    ...(checkedAgo ? { checkedAgo } : {}),
    ...marker,
  }
}
