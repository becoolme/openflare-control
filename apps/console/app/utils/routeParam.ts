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
