import type { RouteLocationNormalizedLoaded } from 'vue-router'
import type { OfFeatureId } from 'openflare-control/features'
import type { Crumb, NavKey } from '../utils/nav'

/**
 * vue-router v5 types the non-generic route's params as a union of every
 * route's param shape, so property access requires presence on all members.
 * A crumbs callback only ever observes its own page's route — loose params
 * match that runtime reality, and each page still wraps access in String().
 */
type CrumbRoute = Omit<RouteLocationNormalizedLoaded, 'params'> & {
  params: Record<string, string | string[] | undefined>
}

declare module '#app' {
  interface PageMeta {
    /** Side navigation entry highlighted for this page. */
    nav?: NavKey
    /** Top bar crumbs after the team and environment switchers. */
    crumbs?: (route: CrumbRoute) => Crumb[]
    /** Optional feature owning this page when the registry path templates
     *  cannot express the ownership. */
    feature?: OfFeatureId
  }
}

export {}
