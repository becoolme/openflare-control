import type { Context, MiddlewareHandler } from 'hono'
import { matchedRoutes } from 'hono/route'
import { OF_FEATURE_DEFINITIONS, OfControlError, type OfFeatureWhenOff } from 'openflare-control'
import { FEATURE_CORE_API_ROUTES } from './featureCoreRoutes.js'
import type { FeatureFlags } from './featureFlags.js'
import type { ManagementCatalog } from './mcp/catalog.js'
import type { Pool } from 'pg'

/** The feature-state subset the gates need. Tests can substitute a narrow
 * fake; production passes the database-backed FeatureFlags instance. */
export type FeatureGateState = Pick<FeatureFlags, 'isOn' | 'isOff'> &
  Partial<Pick<FeatureFlags, 'isTeamOff'>>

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
  'GET /api/v1/teams/:teamId/features',
  'GET /api/v1/teams/:teamId/features/:id/impact',
  'PUT /api/v1/teams/:teamId/features/:id',
])

const teamScopedFeatures = new Set<string>(
  OF_FEATURE_DEFINITIONS.filter((feature) =>
    (feature.scopes as readonly string[]).includes('team')
  ).map((feature) => feature.id)
)

/** Owning feature for an exact `METHOD /route-template` pair, or undefined
 * for a core/shared route. The registry keys are already in step-up catalog
 * form; HEAD follows the GET handler exactly like the step-up lookup. */
export function featureForRoute(method: string, template: string): string | undefined {
  return apiRouteOwners.get(routeKey(method, template))
}

export function isCoreApiRoute(method: string, template: string): boolean {
  return coreApiRoutes.has(routeKey(method, template))
}

/** Drop rows owned by teams where a team-scoped feature is off. Resource-id
 * operations already 404 through the middleware; cell-wide aggregate reads
 * use this so one team's override does not hide every other team's rows (and
 * does not leak the off team's rows back into the aggregate). Verdicts are
 * memoized per team because resolver state is fixed for the request. */
export function filterRowsForTeamFeature<T>(
  featureFlags: FeatureGateState | undefined,
  featureId: string,
  rows: readonly T[],
  teamOf: (row: T) => string | null | undefined
): T[] {
  if (!featureFlags?.isTeamOff) return [...rows]
  const verdicts = new Map<string, boolean>()
  return rows.filter((row) => {
    const team = teamOf(row)
    if (!team) return true
    let off = verdicts.get(team)
    if (off === undefined) {
      off = featureFlags.isTeamOff!(featureId, team)
      verdicts.set(team, off)
    }
    return !off
  })
}

/** Team prefix of a worker id (`team:name`), or null for a malformed/system
 * id. Shared by feature admission and aggregate filtering. */
export function teamIdFromWorkerId(workerId: string | null | undefined): string | null {
  if (!workerId) return null
  const colon = workerId.indexOf(':')
  return colon > 0 ? workerId.slice(0, colon) : null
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

// Match the management API's ordinary 1 MiB JSON cap exactly. A smaller
// scanner cap would not fail closed: whitespace padding could push a valid
// create body past the scan while the handler still accepted it, bypassing
// team admission. Bodies beyond 1 MiB are rejected by the resource handlers.
const FEATURE_TEAM_BODY_SCAN_BYTES = 1024 * 1024

async function bodyTeamId(c: Context): Promise<string | null> {
  if (!['POST', 'PUT', 'PATCH'].includes(c.req.method)) return null
  try {
    // The clone is only a second view of the stream: reading it without a
    // bound would let an oversized create body bypass the handler's memory
    // cap before validation even starts. Anything larger is left to the
    // handler's own body-cap error.
    const bodyStream = c.req.raw.clone().body
    if (!bodyStream) return null
    const reader = bodyStream.getReader()
    const chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > FEATURE_TEAM_BODY_SCAN_BYTES) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
    const merged = new Uint8Array(bytes)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    const body: unknown = JSON.parse(new TextDecoder().decode(merged))
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const team = (body as { teamId?: unknown }).teamId
      return typeof team === 'string' && team.length > 0 ? team : null
    }
  } catch {
    // ignore: the resource handler owns body validation; a non-JSON or oversized
    // body must not turn feature admission into a different error here.
  }
  return null
}

const workerIdTeam = teamIdFromWorkerId

async function lookupTeam(pool: Pool, sql: string, params: unknown[]): Promise<string | null> {
  const { rows } = await pool.query(sql, params)
  const team = (rows[0] as { team_id?: unknown } | undefined)?.team_id
  return typeof team === 'string' ? team : null
}

/** Resolve the team whose catalog row a feature-owned operation targets.
 * Most product routes carry `:teamId`; cell-level resource routes instead
 * carry the random resource id, so the gate resolves that id back to its
 * owning team before admission. List/create bodies and query filters use
 * their explicit teamId. Cell-wide aggregate reads return null here and stay
 * governed at instance scope plus their own result filtering. */
function matchedTemplateParams(template: string, path: string): Readonly<Record<string, string>> {
  const wanted = template.split('/').filter(Boolean)
  const actual = path.split('/').filter(Boolean)
  const params: Record<string, string> = {}
  for (const [index, part] of wanted.entries()) {
    if (!part.startsWith(':')) continue
    const value = actual[index]
    if (value !== undefined) params[part.slice(1)] = value
  }
  return params
}

async function featureRequestTeamId(
  c: Context,
  pool: Pool,
  featureId: string,
  params: Readonly<Record<string, string>>
): Promise<string | null> {
  // Precedence is path over body over query. A resource id in the path is
  // authoritative because the operation targets exactly that row: a body or
  // query teamId the handler ignores must not become a decoy that admits an
  // off-team resource behind an on-team name. When the path carries no
  // resource id (creates), the write body's teamId is authoritative over a
  // query parameter because the handler writes the body value. Reads have no
  // body and use their filter query.
  if (params.teamId) return params.teamId
  const cell = params.cellId
  if (cell) {
    const resourceLookup = async (
      id: string | undefined,
      sql: string
    ): Promise<string | null | undefined> => (id ? lookupTeam(pool, sql, [id, cell]) : undefined)
    const resourceTeam =
      featureId === 'queues'
        ? await resourceLookup(
            params.queueId,
            'select team_id from plane_queues where queue_id=$1 and cluster_id=$2'
          )
        : featureId === 'hyperdrive'
          ? await resourceLookup(
              params.hyperdriveId,
              'select team_id from plane_hyperdrives where hyperdrive_id=$1 and cluster_id=$2'
            )
          : featureId === 'r2PublicAccess'
            ? await resourceLookup(
                params.bucketName,
                'select team_id from plane_r2_buckets where bucket_name=$1 and cluster_id=$2'
              )
            : featureId === 'd1TimeTravel'
              ? await resourceLookup(
                  params.databaseId,
                  'select team_id from plane_d1_databases where database_id=$1 and cluster_id=$2'
                )
              : undefined
    // undefined means the template carries no resource id for this feature;
    // null means the row does not exist on this cell and the handler answers
    // its own not-found, so no team admission applies either way.
    if (resourceTeam !== undefined) return resourceTeam
  }
  if (['POST', 'PUT', 'PATCH'].includes(c.req.method)) {
    const bodyTeam = await bodyTeamId(c)
    if (bodyTeam) return bodyTeam
  }
  const queryTeam = c.req.query('teamId')
  if (queryTeam) return queryTeam
  if (featureId === 'workflows' || featureId === 'durableObjects') {
    return workerIdTeam(c.req.query('workerId'))
  }
  return null
}

/** Gate the matched route template after Hono route resolution. Unowned
 * routes are core by definition at runtime; `featureApiCoverageGaps` is the
 * test fence that makes a missing core/owner classification visible before
 * merge. */
export function featureMiddleware(
  featureFlags: FeatureGateState | undefined,
  pool?: Pool
): MiddlewareHandler {
  return async (c, next) => {
    const template = matchedRouteTemplate(c)
    if (!template || !featureFlags) return next()
    const key = routeKey(c.req.method, template)
    if (FEATURE_API_ROUTES.has(key)) return next()
    const feature = apiRouteOwners.get(key)
    if (!feature) return next()
    if (featureFlags.isOff(feature)) throw new FeatureDisabledError(feature)
    if (pool && featureFlags.isTeamOff && teamScopedFeatures.has(feature)) {
      const teamId = await featureRequestTeamId(
        c,
        pool,
        feature,
        matchedTemplateParams(template, c.req.path)
      )
      if (teamId && featureFlags.isTeamOff(feature, teamId)) throw new FeatureDisabledError(feature)
    }
    return next()
  }
}

/** Plane jobs that are platform infrastructure rather than optional-feature
 * producers. Feature-owned jobs live in `owns.backgroundJobs` in the registry;
 * cleanup and reconciliation entries there use `whenOff: 'continue'`. */
export const FEATURE_CORE_BACKGROUND_JOBS = [
  // Core resource maintenance and statistics.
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
