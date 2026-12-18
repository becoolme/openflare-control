import { crumbDisplayLabel, type Crumb } from './nav'

/**
 * Document titles for browser tabs and history entries.
 *
 * The title is derived from the same crumbs the top bar renders, so every
 * page that declares crumbs gets a localized, page-specific title (including
 * the dynamic resource name on detail pages) without repeating title copy in
 * each page's metadata. Pages without the shared layout declare no crumbs;
 * their titles come from the catalog keys mapped here by path.
 */
export const APP_NAME = 'OpenFlare'

/** Catalog keys for the layout-free pages, keyed by exact path. */
const FALLBACK_TITLE_KEYS: Record<string, string> = {
  '/sign-in': 'signIn.title',
  '/setup': 'setup.title',
  '/forgot-password': 'forgot.title',
  '/workspace': 'workspace.title',
}

/** Catalog keys for layout-free pages under a prefix (the token is not a title). */
const FALLBACK_TITLE_PREFIXES: readonly (readonly [string, string])[] = [
  ['/invite/', 'invite.title'],
  ['/reset-password/', 'reset.title'],
]

export function fallbackTitleKey(path: string): string | null {
  const exact = FALLBACK_TITLE_KEYS[path]
  if (exact) return exact
  for (const [prefix, key] of FALLBACK_TITLE_PREFIXES) {
    if (path.startsWith(prefix)) return key
  }
  return null
}

/**
 * Build the document title from crumbs (in breadcrumb order) and an optional
 * already-translated fallback label for crumb-free pages. Empty crumb labels
 * (for example a missing route param) are dropped instead of leaving
 * dangling separators.
 */
export function documentTitle(
  translate: (key: string) => string,
  crumbs: readonly Crumb[] | undefined,
  fallbackLabel: string | null | undefined
): string {
  const labels = (crumbs ?? [])
    .map((crumb) => crumbDisplayLabel(crumb, translate).trim())
    .filter((label) => label !== '')
  if (labels.length > 0) return `${labels.join(' · ')} · ${APP_NAME}`
  const fallback = fallbackLabel?.trim() ?? ''
  if (fallback === '') return APP_NAME
  // A fallback such as the setup heading already names the product.
  if (fallback === APP_NAME || fallback.endsWith(` ${APP_NAME}`)) return fallback
  return `${fallback} · ${APP_NAME}`
}
