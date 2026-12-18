import { legacyContainersRedirect } from '~/utils/legacyRoutes'

/** Sends old `/containers/*` URLs to their new pages before anything renders.
 *  `/containers/:class` falls through to the page, which looks up the
 *  declaring worker first. */
export default defineNuxtRouteMiddleware((to) => {
  const raw = (to.params as { path?: string | string[] }).path
  const segments = Array.isArray(raw) ? raw : raw ? [raw] : []
  const target = legacyContainersRedirect(segments, to.query, to.hash)
  if (target) return navigateTo(target, { replace: true })
})
