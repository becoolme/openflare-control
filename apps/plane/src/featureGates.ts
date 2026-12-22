import type { Context, MiddlewareHandler } from 'hono'
import { matchedRoutes } from 'hono/route'
import { OF_FEATURE_DEFINITIONS, OfControlError, type OfFeatureWhenOff } from 'openflare-control'
import { FEATURE_CORE_API_ROUTES } from './featureCoreRoutes.js'
import type { FeatureFlags } from './featureFlags.js'
import type { ManagementCatalog } from './mcp/catalog.js'

/** The feature-state subset the gates need. Tests can substitute a narrow
 * fake; production passes the database-backed FeatureFlags instance. */
export type FeatureGateState = Pick<FeatureFlags, 'isOn' | 'isOff'>

const routeKey = (method: string, template: string): string =>
  `${method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase()} ${template}`

const apiRouteOwners = new Map<string, string>()
for (const feature of OF_FEATURE_DEFINITIONS) {
  for (const route of feature.owns.apiRoutes) {
    const existing = apiRouteOwners.get(route)
    if (existing) {
      throw new Error(`API route ${route} is owned by both ${existing} and ${feature.id}`)
    }
    apiRouteOwners.set(route, feature.id)
  }
}

const coreApiRoutes = new Set<string>(FEATURE_CORE_API_ROUTES)

/** The feature API is the control surface that re-enables a feature, so it
 * must remain reachable even when every optional feature is off. */
const FEATURE_API_ROUTES = new Set([
  'GET /api/v1/features',
  'GET /api/v1/system/features/:id/impact',
  'PUT /api/v1/system/features/:id',
])

/** Owning feature for an exact `METHOD /route-template` pair, or undefined
 * for a core/shared route. The registry keys are already in step-up catalog
 * form; HEAD follows the GET handler exactly like the step-up lookup. */
export function featureForRoute(method: string, template: string): string | undefined {
  return apiRouteOwners.get(routeKey(method, template))
}

export function isCoreApiRoute(method: string, template: string): boolean {
  return coreApiRoutes.has(routeKey(method, template))
}

/** `/api/v1` operations in the live route table that are neither feature-owned
 * nor deliberately core. The unit test feeds the real table here and also
 * proves that an unowned synthetic route is reported. */
export function featureApiCoverageGaps(
  routes: readonly { method: string; path: string }[]
): string[] {
  const missing: string[] = []
  for (const route of routes) {
    if (!route.path.startsWith('/api/v1/')) continue
    const key = routeKey(route.method, route.path)
    if (!apiRouteOwners.has(key) && !coreApiRoutes.has(key)) missing.push(key)
  }
  return missing
}

/** 404 `OF_FEATURE_DISABLED`; `responseFields` are merged into the error
 * envelope by the application error boundary. */
export class FeatureDisabledError extends OfControlError {
  constructor(readonly featureId: string) {
    super(404, `Feature ${featureId} is disabled`, 'OF_FEATURE_DISABLED')
    this.name = 'FeatureDisabledError'
  }

  get responseFields(): { feature: string } {
    return { feature: this.featureId }
  }
}

function matchedRouteTemplate(c: Context): string | undefined {
  return matchedRoutes(c).find((route) => route.method !== 'ALL')?.path
}

/** Whether the feature owning this exact operation leaves its surface visible. A
 * missing state service only occurs in legacy embedded/test wiring; production
 * always passes FeatureFlags. Only the explicit `off` state hides the surface:
 * `unavailable` may still own existing resources and its handlers retain their
 * own narrower admission errors. */
export function featureRouteVisible(
  featureFlags: FeatureGateState | undefined,
  method: string,
  template: string
): boolean {
  const feature = featureForRoute(method, template)
  if (!feature || !featureFlags) return true
  return !featureFlags.isOff(feature)
}

/** Gate the matched route template after Hono route resolution. Unowned
 * routes are core by definition at runtime; `featureApiCoverageGaps` is the
 * test fence that makes a missing core/owner classification visible before
 * merge. */
export function featureMiddleware(featureFlags: FeatureGateState | undefined): MiddlewareHandler {
  return async (c, next) => {
    const template = matchedRouteTemplate(c)
    if (!template || !featureFlags) return next()
    const key = routeKey(c.req.method, template)
    if (FEATURE_API_ROUTES.has(key)) return next()
    const feature = apiRouteOwners.get(key)
    if (feature && featureFlags.isOff(feature)) throw new FeatureDisabledError(feature)
    return next()
  }
}

/** Plane jobs that are platform infrastructure rather than optional-feature
 * producers. Feature-owned jobs live in `owns.backgroundJobs` in the registry;
 * cleanup and reconciliation entries there use `whenOff: 'continue'`. */
export const FEATURE_CORE_BACKGROUND_JOBS = [
  // Core resource maintenance and statistics.
  'r2-public-domain-verification-sweep',
  'r2-stats-observation',
  // Retention and backup bookkeeping must continue so state created while a
  // feature was on is reclaimed and existing workloads keep their platform
  // invariants.
  'retention-sweep',
  'job-sweeper',
  // Certificate renewal and signed desired-state renewal keep existing
  // Workers, containers and hostnames serving traffic while features are off.
  'tls-verification-sweep',
  'publication-renewal',
  // Core observability/notification delivery.
  'log-export-delivery',
  'notification-state-checks',
] as const

interface FeatureJobGate {
  feature: string
  whenOff: OfFeatureWhenOff
}

const backgroundJobOwners = new Map<string, FeatureJobGate>()
for (const feature of OF_FEATURE_DEFINITIONS) {
  for (const job of feature.owns.backgroundJobs) {
    const existing = backgroundJobOwners.get(job.id)
    if (existing) {
      throw new Error(
        `background job ${job.id} is owned by both ${existing.feature} and ${feature.id}`
      )
    }
    backgroundJobOwners.set(job.id, { feature: feature.id, whenOff: job.whenOff })
  }
}

const coreBackgroundJobs = new Set<string>(FEATURE_CORE_BACKGROUND_JOBS)

export function featureJobGate(jobName: string): FeatureJobGate | undefined {
  return backgroundJobOwners.get(jobName)
}

export function isCoreBackgroundJob(jobName: string): boolean {
  return coreBackgroundJobs.has(jobName)
}

/** Resolve one job's gate on every tick. The FeatureFlags object itself is
 * refreshed from database state in the background, while same-replica writes
 * apply immediately; either way no process restart is involved. */
export function planeJobMayRun(
  featureFlags: FeatureGateState | undefined,
  jobName: string
): boolean {
  const gate = backgroundJobOwners.get(jobName)
  if (!gate) {
    if (coreBackgroundJobs.has(jobName)) return true
    throw new Error(`plane job ${jobName} is neither feature-owned nor listed as core`)
  }
  if (gate.whenOff === 'continue') return true
  if (!featureFlags) return true
  return !featureFlags.isOff(gate.feature)
}

/** Stable cache key for documents/catalogs whose visible operation set is
 * derived from feature state. The boolean space is bounded by the registry. */
export function featureVisibilityKey(featureFlags: FeatureGateState | undefined): string {
  if (!featureFlags) return 'unmanaged'
  return OF_FEATURE_DEFINITIONS.map(
    (feature) => `${feature.id}:${featureFlags.isOff(feature.id) ? 'off' : 'visible'}`
  ).join('|')
}

/** Remove operations owned by off features from the machine catalog MCP
 * exposes. Principal filtering still runs afterwards; this layer is dynamic
 * feature visibility, not authorization. */
export function filterManagementCatalogForFeatures(
  catalog: ManagementCatalog,
  featureFlags: FeatureGateState | undefined
): ManagementCatalog {
  const operations = catalog.operations.filter((operation) =>
    featureRouteVisible(featureFlags, operation.method, operation.path)
  )
  const paths: ManagementCatalog['paths'] = {}
  for (const operation of operations) {
    ;(paths[operation.path] ??= {})[operation.method.toLowerCase()] = operation
  }
  return { ...catalog, operations, paths }
}

const mcpToolOwners = new Map<string, string>()
for (const feature of OF_FEATURE_DEFINITIONS) {
  for (const tool of feature.owns.mcpTools) {
    const existing = mcpToolOwners.get(tool)
    if (existing) throw new Error(`MCP tool ${tool} is owned by both ${existing} and ${feature.id}`)
    mcpToolOwners.set(tool, feature.id)
  }
}

export function mcpToolVisible(featureFlags: FeatureGateState | undefined, tool: string): boolean {
  const feature = mcpToolOwners.get(tool)
  if (!feature || !featureFlags) return true
  return !featureFlags.isOff(feature)
}

/** Dynamic feature state for image-build admission. Embedded legacy tests
 * that predate the feature service keep their explicit boot configuration as
 * a fallback; production always passes FeatureFlags, whose provisioning check
 * still requires the pipeline to be installed. */
export function imageBuildsFeatureEnabled(deps: {
  featureFlags?: FeatureGateState
  imageBuilds?: { enabled?: boolean }
}): boolean {
  if (deps.featureFlags) return deps.featureFlags.isOn('imageBuilds')
  return deps.imageBuilds?.enabled === true
}
