export interface ParsedHyperdriveOrigin {
  /** Postgres URL with embedded userinfo removed. Query parameters are preserved:
   *  the plane validates and applies the runtime-supported TLS parameters rather
   *  than silently dropping them. */
  origin: string
  /** Percent-decoded credentials embedded in the input; empty strings when absent. */
  user: string
  password: string
}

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
 *  so the user's input is never rewritten for no reason. Query parameters and
 *  fragments are deliberately preserved: the plane, not this parser, decides
 *  whether they are valid; dropping them here would silently change the TLS
 *  posture the user asked for. */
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
  if (!url.username && !url.password) return { origin: raw, user: '', password: '' }
  url.username = ''
  url.password = ''
  return { origin: url.toString(), user, password }
}
