import {
  OF_FEATURE_DEFINITIONS,
  type OfFeatureId,
  type OfFeatureState,
} from 'openflare-control/features'

export type ConsoleFeatureStatus = OfFeatureState['status']

export function isKnownFeatureId(id: string): id is OfFeatureId {
  return OF_FEATURE_DEFINITIONS.some((definition) => definition.id === id)
}

// Vue Router treats one trailing slash as optional but does not collapse
// empty interior or repeated trailing segments. Mirror that exactly so
// ownership cannot be bypassed (or over-applied to the catch-all) by spelling.
const segments = (path: string) => {
  const normalized = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
  return normalized.split('/').filter((_, index) => index > 0)
}

/** Match the registry's console-route templates (`/apps/:name/deployments`,
 *  `/containers/:path*`) against a concrete vue-router path. */
export function consoleRouteTemplateMatches(template: string, path: string): boolean {
  const wanted = segments(template)
  const actual = segments(path)
  for (const [index, part] of wanted.entries()) {
    if (part.startsWith(':')) {
      if (part.endsWith('*')) {
        if (index !== wanted.length - 1) return false
        // A catch-all may be empty, but the segments it does consume cannot:
        // vue-router does not collapse repeated slashes inside a path.
        return actual.slice(index).every((segment) => segment.length > 0)
      }
      if (index >= actual.length || actual[index] === '') return false
      continue
    }
    // Nuxt/Vue Router matching is case-insensitive by default; ownership must
    // be too, otherwise `/APPS` would render the same page without its gate.
    if (part.toLowerCase() !== actual[index]?.toLowerCase()) return false
  }
  return wanted.length === actual.length
}

/** Every optional feature whose registry ownership covers this console path.
 *  Usually zero or one; matching them all avoids making overlapping registry
 *  entries order-sensitive. */
export function consoleRouteFeatureIds(path: string): OfFeatureId[] {
  return OF_FEATURE_DEFINITIONS.filter((definition) =>
    definition.owns.consoleRoutes.some((template) => consoleRouteTemplateMatches(template, path))
  ).map((definition) => definition.id)
}

/** Feature ownership for a concrete route. Registry path templates are the
 *  canonical inventory; page metadata covers ownership a path cannot express. */
export function ownedConsoleFeatures(to: { path: string; meta?: unknown }): OfFeatureId[] {
  const ids = consoleRouteFeatureIds(to.path)
  const metaFeature = (to.meta as { feature?: unknown } | undefined)?.feature
  if (
    typeof metaFeature === 'string' &&
    isKnownFeatureId(metaFeature) &&
    !ids.includes(metaFeature)
  )
    ids.push(metaFeature)
  return ids
}
