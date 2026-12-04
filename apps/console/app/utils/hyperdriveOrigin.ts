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
  const user = decodeUserinfo(url.username)
  const password = decodeUserinfo(url.password)
  const paramIssues: string[] = []
  const seen = new Set<string>()
  for (const [key, value] of url.searchParams) {
    if (!SUPPORTED_PARAMS.has(key)) {
      paramIssues.push(
        `"${key}" is not supported — the runtime applies sslmode and sslrootcert only`
      )
      continue
    }
    if (seen.has(key)) {
      paramIssues.push(`"${key}" appears twice — a TLS posture must be unambiguous`)
      continue
    }
    seen.add(key)
    if (key === 'sslmode' && !SSLMODE_VALUES.has(value))
      paramIssues.push(
        `sslmode "${value}" is invalid — expected disable, allow, prefer, require, verify-ca or verify-full`
      )
    if (key === 'sslrootcert' && !value.includes('-----BEGIN CERTIFICATE-----'))
      paramIssues.push(
        'sslrootcert must be percent-encoded PEM certificate content, not a file path'
      )
  }
  if (!url.username && !url.password) return { origin: raw, user: '', password: '', paramIssues }
  url.username = ''
  url.password = ''
  return { origin: url.toString(), user, password, paramIssues }
}
