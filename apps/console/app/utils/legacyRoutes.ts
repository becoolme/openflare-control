import type { LocationQuery, RouteLocationRaw } from 'vue-router'

/**
 * Old `/containers/*` console URLs and where they live now. Deep links in
 * notifications, audit entries, bookmarks and docs keep working:
 *
 * - `/containers`                        → `/apps` (`?kind=worker` → `/workers`)
 * - `/containers/new`                    → `/apps/new?source=image`
 * - `/containers/registry-credentials`   → `/apps/registry-credentials`
 * - `/containers/s/:name[/:tab]`         → `/apps/:name[/:tab]`
 * - `/containers/:class`                 → the declaring worker's Containers tab.
 *   That needs a plane lookup, so this returns `null` and the page resolves it.
 *
 * The query (`?team=` and friends) and the hash carry over. Only the old list
 * filter `kind` is dropped: the new list shows apps only.
 */
export function legacyContainersRedirect(
  segments: readonly string[],
  query: LocationQuery,
  hash = ''
): RouteLocationRaw | null {
  const parts = segments.filter((s) => s !== '')
  const { kind, ...rest } = query
  const to = (path: string, q: LocationQuery = query): RouteLocationRaw => ({
    path,
    query: q,
    hash,
  })
  const [first, ...tail] = parts
  if (first === undefined) return kind === 'worker' ? to('/workers', {}) : to('/apps', rest)
  if (first === 'new' && tail.length === 0) return to('/apps/new', { ...query, source: 'image' })
  if (first === 'registry-credentials' && tail.length === 0) return to('/apps/registry-credentials')
  if (first === 's' && tail.length > 0)
    return to(`/apps/${tail.map((p) => encodeURIComponent(p)).join('/')}`)
  // `/containers/:class`: resolved by the page against the plane.
  if (tail.length === 0) return null
  return to('/apps', rest)
}

/** Old Usage entry. Query and hash are preserved because time-window links
 * remain meaningful on the moved Metrics page. */
export function legacyUsageRedirect(query: LocationQuery, hash = ''): RouteLocationRaw {
  return { path: '/observability/metrics', query, hash }
}
