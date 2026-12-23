export type HyperdriveParamIssue =
  | { kind: 'unsupportedParam'; key: string }
  | { kind: 'duplicateParam'; key: string }
  | { kind: 'invalidSslmode'; value: string }
  | { kind: 'invalidSslrootcert' }

export interface ParsedHyperdriveOrigin {
  /**
   * Postgres URL with any embedded userinfo removed — the shape the plane
   * stores. Connection parameters (?sslmode=…) stay on the origin: the plane
   * validates them at creation and the runtime applies them, so dropping them
   * here would silently weaken the TLS posture the user asked for.
   */
  origin: string
  /** Percent-decoded credentials embedded in the input; empty strings when absent. */
  user: string
  password: string
  /**
   * Problems with the connection-string query parameters, phrased for the
   * form — empty when every parameter is one the runtime applies. Mirrors the
   * plane's creation-time validation (which stays authoritative) so a fatal
   * paste mistake is visible before submitting rather than after a round trip.
   */
  paramIssues: string[]
  /** Machine-readable form of `paramIssues`, for localized presentation. */
  paramIssueDetails: HyperdriveParamIssue[]
}

/** libpq `sslmode` wire vocabulary — exactly what the runtime accepts. */
const SSLMODE_VALUES = new Set([
  'disable',
  'allow',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
])

const SUPPORTED_PARAMS = new Set(['sslmode', 'sslrootcert'])

/** Percent-decoding that tolerates literal `%` characters: a password pasted
 *  into a URI unencoded must survive the round trip unchanged. */
function decodeUserinfo(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** Split a postgres connection URI into the credential-less origin the plane
 *  accepts and any credentials embedded in the userinfo — connection strings
 *  handed out by database providers almost always carry them, and re-typing
 *  them into separate inputs is redundant. Returns null when the input is not
 *  a postgres URL at all. Without userinfo the origin passes through untouched
 *  so the user's input is never rewritten for no reason. */
export function parseHyperdriveOrigin(raw: string): ParsedHyperdriveOrigin | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return null
  // Port 0 is never connectable (and the plane rejects it); refuse it here so
  // the paste path fails in the form instead of at submission. Ports above
  // 65535 already fail URL parsing above.
  if (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) return null
  const user = decodeUserinfo(url.username)
  const password = decodeUserinfo(url.password)
  const paramIssues: string[] = []
  const paramIssueDetails: HyperdriveParamIssue[] = []
  const issue = (detail: HyperdriveParamIssue) => {
    paramIssueDetails.push(detail)
    paramIssues.push(hyperdriveParamIssueText(detail))
  }
  const seen = new Set<string>()
  for (const [key, value] of url.searchParams) {
    if (!SUPPORTED_PARAMS.has(key)) {
      issue({ kind: 'unsupportedParam', key })
      continue
    }
    if (seen.has(key)) {
      issue({ kind: 'duplicateParam', key })
      continue
    }
    seen.add(key)
    if (key === 'sslmode' && !SSLMODE_VALUES.has(value)) issue({ kind: 'invalidSslmode', value })
    if (key === 'sslrootcert' && !value.includes('-----BEGIN CERTIFICATE-----'))
      issue({ kind: 'invalidSslrootcert' })
  }
  if (!url.username && !url.password)
    return { origin: raw, user: '', password: '', paramIssues, paramIssueDetails }
  url.username = ''
  url.password = ''
  return { origin: url.toString(), user, password, paramIssues, paramIssueDetails }
}

/** Port postgres listens on when the origin names none. */
export const DEFAULT_POSTGRES_PORT = '5432'

const USERINFO_ESCAPES: Record<string, string> = { '#': '%23', '/': '%2F', '?': '%3F' }

export interface HyperdriveUserinfoEncodingProblem {
  characters: string[]
  fixes: string
}

/**
 * A password (or username) pasted into a connection URL unencoded breaks the
 * URL in confusing ways: `#`, `/` and `?` end the authority early, so the
 * parser either fails outright or silently reads part of the password as the
 * host. Detect that shape — `scheme://user:pa#ss@host…` where an `@` follows
 * the first authority terminator — and explain the fix instead of a generic
 * "not a postgres URL". Returns null when the userinfo looks fine.
 */
export function userinfoEncodingProblemDetails(
  raw: string
): HyperdriveUserinfoEncodingProblem | null {
  const m = /^postgres(?:ql)?:\/\/(.*)$/i.exec(raw.trim())
  if (!m) return null
  const rest = m[1]!
  const at = rest.lastIndexOf('@')
  if (at < 0) return null
  const firstStop = rest.search(/[/?#]/)
  if (firstStop < 0 || firstStop > at) return null
  // `host:5432/db?x=a@b` is not userinfo — only flag when the text before the
  // first terminator looks like the start of `user:password`.
  const head = rest.slice(0, firstStop)
  if (head.includes('@')) return null
  const userinfo = rest.slice(0, at)
  const bad = [...new Set(userinfo.match(/[#/?]/g) ?? [])]
  if (bad.length === 0) return null
  const fixes = bad.map((c) => `${c} → ${USERINFO_ESCAPES[c]}`).join(', ')
  return { characters: bad, fixes }
}

/** Optional console translator; without one the English messages are kept. */
export type HyperdriveMessageTranslator = (
  key: string,
  params?: Record<string, string | number>
) => string

/** Localized text of one connection-parameter issue. */
export function hyperdriveParamIssueText(
  issue: HyperdriveParamIssue,
  t?: HyperdriveMessageTranslator
): string {
  if (issue.kind === 'unsupportedParam')
    return t
      ? t('hyperdriveConnection.paramIssue.unsupported', { key: issue.key })
      : `"${issue.key}" is not supported — the runtime applies sslmode and sslrootcert only`
  if (issue.kind === 'duplicateParam')
    return t
      ? t('hyperdriveConnection.paramIssue.duplicate', { key: issue.key })
      : `"${issue.key}" appears twice — a TLS posture must be unambiguous`
  if (issue.kind === 'invalidSslmode')
    return t
      ? t('hyperdriveConnection.paramIssue.invalidSslmode', { value: issue.value })
      : `sslmode "${issue.value}" is invalid — expected disable, allow, prefer, require, verify-ca or verify-full`
  return t
    ? t('hyperdriveConnection.paramIssue.invalidSslrootcert')
    : 'sslrootcert must be percent-encoded PEM certificate content, not a file path'
}

export function userinfoEncodingProblem(
  raw: string,
  t?: HyperdriveMessageTranslator
): string | null {
  const problem = userinfoEncodingProblemDetails(raw)
  if (!problem) return null
  if (t)
    return t('hyperdriveConnection.error.userinfoEncoding', {
      chars: problem.characters.join(' '),
      fixes: problem.fixes,
    })
  return `The username or password contains ${problem.characters.join(' ')} unencoded — percent-encode it in the URL (${problem.fixes}), or leave the credentials out of the URL and use the Username/Password fields`
}

export interface HyperdriveOriginSummary {
  scheme: string
  host: string
  /** The port written in the origin; empty when the origin names none. */
  port: string
  /** Port the runtime connects to — the stored one, or postgres' default. */
  effectivePort: string
  portIsDefault: boolean
  database: string
  /** libpq sslmode from the origin query; null when the origin sets none. */
  sslmode: string | null
  /** Whether a CA certificate (sslrootcert) is pinned on the origin. */
  caConfigured: boolean
  /** Raw (still percent-encoded) sslrootcert value, kept verbatim for re-saving. */
  sslrootcertRaw: string | null
  /** The origin with the bulky sslrootcert PEM elided, for display. */
  display: string
}

/** Split a stored (masked) origin into the parts the detail page shows.
 *  Returns null when the origin is not a parseable URL. */
export function summarizeHyperdriveOrigin(origin: string): HyperdriveOriginSummary | null {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return null
  }
  let database = url.pathname.replace(/^\//, '')
  try {
    database = decodeURIComponent(database)
  } catch {
    /* keep the raw path */
  }
  const rawCert = /[?&]sslrootcert=([^&#]*)/.exec(origin)?.[1] ?? null
  return {
    scheme: url.protocol.replace(/:$/, ''),
    host: url.hostname,
    port: url.port,
    effectivePort: url.port || DEFAULT_POSTGRES_PORT,
    portIsDefault: !url.port,
    database,
    sslmode: url.searchParams.get('sslmode'),
    caConfigured: rawCert !== null && rawCert.length > 0,
    sslrootcertRaw: rawCert,
    display: elideSslRootCert(origin),
  }
}

/** Replace any sslrootcert value with a short marker — a percent-encoded PEM
 *  chain is kilobytes of noise in a table cell or key/value row. */
export function elideSslRootCert(origin: string): string {
  return origin.replace(/([?&]sslrootcert=)[^&#]*/g, '$1<CA certificate>')
}

/** Assemble a credential-less postgres origin from its parts. `sslrootcertRaw`
 *  is appended verbatim (already percent-encoded) so a pinned CA survives an
 *  edit byte-for-byte. */
export function buildHyperdriveOrigin(parts: {
  scheme?: string
  host: string
  port?: string
  database: string
  sslmode?: string | null
  sslrootcertRaw?: string | null
}): string {
  const host = parts.host.trim()
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const port = parts.port?.trim()
  const scheme = parts.scheme === 'postgresql' ? 'postgresql' : 'postgres'
  let out = `${scheme}://${h}${port ? `:${port}` : ''}/${encodeURIComponent(parts.database.trim())}`
  const query: string[] = []
  if (parts.sslmode) query.push(`sslmode=${encodeURIComponent(parts.sslmode)}`)
  if (parts.sslrootcertRaw) query.push(`sslrootcert=${parts.sslrootcertRaw}`)
  if (query.length) out += `?${query.join('&')}`
  return out
}

export const SSLMODE_OPTIONS = [...SSLMODE_VALUES]
