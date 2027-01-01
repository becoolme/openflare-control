export interface SafeHttpUrlOptions {
  /** URL schemes accepted, for example ['https:'] or ['https:', 'http:']. */
  allow?: readonly string[]
}

/**
 * Return a URL string only when it parses as an absolute URL whose scheme is
 * explicitly allowed. Relative and scheme-relative values, malformed input and
 * browser-executable schemes such as javascript:, data: or vbscript: come back
 * as null so callers can refuse to render or navigate instead of trusting the
 * plane's response.
 */
export function safeHttpUrl(
  value: string | null | undefined,
  { allow = ['https:'] }: SafeHttpUrlOptions = {}
): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  const allowed = allow.map((scheme) => scheme.toLowerCase())
  if (!allowed.includes(parsed.protocol)) return null
  return value
}
