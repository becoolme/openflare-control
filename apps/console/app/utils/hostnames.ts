/** Worker hostname presentation rules shared by the worker pages. */

export interface WorkerHostname {
  hostname: string
  status: string
  routeEnabled?: boolean
  routeRevision?: number
  verifiedAt?: string | null
  verificationToken?: string | null
  verificationExpiresAt?: string | null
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
 * The canonical hostname of a worker: the platform-managed one when present,
 * otherwise the first attached. The detail API does not order hostnames, so
 * callers must never index [0] directly.
 */
export function canonicalHostname(hostnames: readonly WorkerHostname[]): WorkerHostname | null {
  const routed = hostnames.filter(isRoutedHostname)
  return routed.find((h) => h.kind === 'MANAGED') ?? routed[0] ?? null
}

export function isRoutedHostname(host: WorkerHostname) {
  return host.status === 'VERIFIED' && host.routeEnabled !== false
}
