/**
 * Route-param text for crumbs and derived labels. vue-router already decodes
 * params once during matching, so a second `decodeURIComponent` here is a
 * double decode: it throws `URIError` on crafted input such as `100%` —
 * aborting the whole page render through the layout's crumbs evaluation —
 * and silently corrupts legitimate names containing percent-encoded bytes.
 * Use the param exactly as the router hands it over.
 */
export function paramText(value: unknown): string {
  return String(value ?? '')
}

/** A single non-empty query value from `route.query`; repeated parameters
 *  are not a valid key and resolve to the first string when present. */
export function queryText(value: unknown): string | null {
  const raw = Array.isArray(value) ? value[0] : value
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}
