import { createHash, randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { matchedRoutes } from 'hono/route'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, requireMasterToken, rows, type Row } from './context.js'
import { auditHint } from '../audit.js'
import { sqlFragment } from '../sqlFragment.js'

declare module 'hono' {
  interface ContextVariableMap {
    /** The authenticated key row, minus the secret hash. `createdAt` /
     * `expiresAt` / `lastUsedAt` are the stored `timestamptz` values as the
     * pg driver returns them; `lastUsedAt` is the value at authentication
     * time, i.e. it predates the request currently being served. */
    apiKey?: {
      id: string
      scopes: string[]
      label: string
      createdAt: unknown
      expiresAt: unknown
      lastUsedAt: unknown
      /** Extension id when this row is an extension credential; operator keys carry null. */
      extensionId?: string | null
    }
  }
}

/**
 * Operator API keys — plural, scoped credentials for the management API.
 *
 * Scope model: `<resource>:read` / `<resource>:write` where the resource is
 * derived from the request path's resource segment. `*` is the full wildcard
 * for operators who want a secondary full-access credential that is still
 * revocable and expirable. The one hard exclusion is key management itself:
 * these endpoints require the master token, so a leaked key — even a `*` key —
 * can never mint new credentials or extend its own life. The same table also
 * stores extension credentials: they use this scope matrix unchanged, are
 * bound to one extension id for attribution, and are likewise excluded from
 * credential administration and other master-only families.
 *
 * Asynchronous resource operations are the exception to method-based
 * classification: their HTTP submission is always POST, while the operation
 * kind is the real read/write boundary. Submission routes therefore validate
 * the kind first and then call `requireApiKeyOp`. Unified polling has no
 * resource segment of its own, so authorization reads the stored op row and
 * applies the scope implied by that row's channel/kind (plus server-minted
 * lifecycle payload metadata for the few generic kinds). There is no implicit
 * `cells:read` fallback for resource data: `cells` remains a deliberate
 * control-plane scope, not a shortcut into KV/R2/D1/queue/workflow results.
 */

export const API_KEY_RESOURCES = [
  'workers',
  'kv',
  'd1',
  'r2',
  'queues',
  'k2',
  'hyperdrive',
  'pg',
  'workflows',
  'durable-objects',
  'domains',
  'cells',
  'teams',
  'backups',
  'edge',
  'git-deploy',
  'assets',
  'projects',
  'containers',
  'browser-run',
  'notifications',
  'log-exports',
  'observability',
  'vectorize',
  'flagship',
  'system',
  'features',
  'events',
] as const

export const apiKeyScopeShape = z
  .array(z.enum(['*', ...API_KEY_RESOURCES.flatMap((r) => [`${r}:read`, `${r}:write`] as const)]))
  .min(1)
  .max(64)

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

export const API_KEY_TOUCH_INTERVAL_MS = 60_000

/** Last-used timestamps are minute-precision observability. Avoid turning
 * every authenticated read into a write on the same hot row; the SQL guard
 * also collapses concurrent touches racing the JS-side check. */
export function shouldTouchApiKeyLastUsed(lastUsedAt: unknown, nowMs = Date.now()): boolean {
  if (lastUsedAt == null) return true
  const lastUsedMs =
    lastUsedAt instanceof Date ? lastUsedAt.getTime() : new Date(lastUsedAt as string).getTime()
  return Number.isNaN(lastUsedMs) || nowMs - lastUsedMs >= API_KEY_TOUCH_INTERVAL_MS
}

type OpChannel = 'cell' | 'd1'

interface OpAuthorizationInput {
  channel: OpChannel
  kind: string
  payload?: unknown
}

/**
 * The authorization meaning of a stored op. Read/write is deliberately not
 * inferred from the HTTP method that submitted or retrieved it.
 *
 * Conservative choices:
 * - D1 EXECUTE is write-scoped because SQL is not statically trusted as
 *   read-only (CTEs, volatile functions and DML/DDL make this unsafe), and all
 *   other current D1 op kinds mutate database lifecycle/state.
 * - QUEUE_PULL is write-scoped because it leases messages even though it also
 *   returns them; ACK/config/send are plainly mutations.
 * - R2 proxy probe/detach are lifecycle writes. R2_STATS is the read-kind
 *   sampling op minted by the GET stats endpoint.
 * - DROP/STORAGE_PURGE need their server-minted payload discriminator. Those
 *   kinds are not accepted by the client-facing generic op endpoint, so that
 *   discriminator is control-plane attestation rather than a client claim.
 * - K2 has its own first-class API-key resource, so a DROP with payload
 *   kind `k2` needs `k2:write`, matching the stream management routes.
 *   Vectorize has its own `vectorize` resource, so its purge is
 *   `vectorize:write` like its management routes. CACHE_PURGE is a
 *   team-level lifecycle mutation because its endpoint is team-scoped;
 *   AE_QUERY remains the cell-level read surface it had before resource
 *   scopes existed.
 */
export function opScope(input: OpAuthorizationInput): string | null {
  if (input.channel === 'd1') return 'd1:write'
  switch (input.kind) {
    case 'KV_GET':
    case 'KV_LIST':
      return 'kv:read'
    case 'KV_PUT':
    case 'KV_DELETE':
    case 'KV_BULK_PUT':
    case 'KV_BULK_DELETE':
      return 'kv:write'
    case 'R2_LIST':
    case 'R2_HEAD':
    case 'R2_GET':
    case 'R2_STATS':
      return 'r2:read'
    case 'R2_PUT':
    case 'R2_DELETE':
    case 'R2_PROXY_PROBE':
    case 'R2_PROXY_DETACH':
      return 'r2:write'
    case 'QUEUE_SEND':
    case 'QUEUE_PULL':
    case 'QUEUE_ACK':
    case 'QUEUE_HTTP_CONFIG':
    case 'QUEUE_CONFIG':
      return 'queues:write'
    case 'WF_GET':
      return 'workflows:read'
    case 'WF_CREATE':
    case 'WF_ACTION':
    case 'WF_EVENT':
    case 'WF_DELETE':
      return 'workflows:write'
    case 'CRON_RUN':
      return 'workers:write'
    case 'DO_PRE_DEPLOY_SNAPSHOT_LIST':
      return 'durable-objects:read'
    case 'DO_PRE_DEPLOY_RESTORE':
      return 'durable-objects:write'
    case 'DO_EXPORT':
      return 'durable-objects:write'
    case 'K2_OP': {
      // Payload `op` discriminates: listing subscriptions / reading stream
      // config are reads; subscribe/unsubscribe/configure and the lease
      // operations (consume/ack/nack/extend) mutate delivery state, like
      // QUEUE_PULL.
      const op =
        input.payload && typeof input.payload === 'object'
          ? (input.payload as Record<string, unknown>).op
          : undefined
      return op === 'subscriptions' || op === 'config' ? 'k2:read' : 'k2:write'
    }
    case 'BROWSER_RUN':
      return 'browser-run:write'
    // Node release-train upgrades are operator cell lifecycle mutations.
    case 'NODE_UPGRADE':
      return 'cells:write'
    // D1 bulk transfer rides the generic cell-ops channel. IMPORT obviously
    // rewrites the database; EXPORT reads every row in it, and the channel
    // cannot prove a narrower need before execution — the same reasoning
    // that puts read-only SQL under d1:write applies a fortiori here.
    case 'EXPORT':
    case 'IMPORT':
      return 'd1:write'
    // Server-minted by the Durable Object failover endpoint only.
    case 'DO_FAILOVER_FENCE':
      return 'workers:write'
    case 'CACHE_PURGE':
      return 'teams:write'
    case 'AE_QUERY':
      return 'cells:read'
    // Server-minted by the volume backup run/scheduler and staged-restore paths only.
    case 'CONTAINER_VOLUME_BACKUP':
    case 'CONTAINER_VOLUME_RESTORE':
      return 'backups:write'
    case 'DROP': {
      const kind =
        input.payload && typeof input.payload === 'object'
          ? (input.payload as Record<string, unknown>).kind
          : undefined
      if (kind === 'd1') return 'd1:write'
      if (kind === 'queue') return 'queues:write'
      if (kind === 'k2') return 'k2:write'
      return null
    }
    case 'STORAGE_PURGE': {
      const storage =
        input.payload && typeof input.payload === 'object'
          ? (input.payload as Record<string, unknown>).storage
          : undefined
      if (storage === 'vectorize') return 'vectorize:write'
      if (storage === 'kv') return 'kv:write'
      if (storage === 'r2') return 'r2:write'
      return null
    }
    default:
      return null
  }
}

// Every scope that can make at least one cell-op row visible. This is an
// admission check for the cross-resource op ledger; rows are then filtered
// individually to the exact originating-op scope.
const CELL_OP_LEDGER_SCOPES = [
  'kv:read',
  'kv:write',
  'r2:read',
  'r2:write',
  'd1:read',
  'd1:write',
  'queues:read',
  'queues:write',
  'k2:write',
  'workflows:read',
  'workflows:write',
  'workers:read',
  'workers:write',
  'durable-objects:read',
  'durable-objects:write',
  'browser-run:read',
  'browser-run:write',
  'teams:write',
  'cells:read',
  'cells:write',
  'backups:read',
  'backups:write',
  'vectorize:read',
  'vectorize:write',
] as const

// Kinds a client may mint through POST /cell-ops are limited to workflow and
// manual-cron operations. Lifecycle/purge rows can appear in the ledger but
// are minted only by dedicated resource endpoints.
const GENERIC_CELL_OP_SUBMISSION_SCOPES = [
  'workflows:read',
  'workflows:write',
  'workers:write',
] as const

function keyScopes(c: Context): string[] | null {
  const operator = c.get('apiKey')?.scopes
  if (operator) return operator
  // Member API keys share the operator-key scope vocabulary. They are still
  // bounded by the member allow-list first; this only makes asynchronous
  // operation checks use the same intersection for both credential kinds.
  const memberKey = c.get('memberApiKey') as { scopes?: unknown } | undefined
  return Array.isArray(memberKey?.scopes) ? (memberKey.scopes as string[]) : null
}

function hasScope(scopes: readonly string[], scope: string): boolean {
  return scopes.includes('*') || scopes.includes(scope)
}

function scopeError(scope: string | null): OfControlError {
  return new OfControlError(
    403,
    scope ? `API key lacks the required scope '${scope}'` : 'API keys may not use this operation',
    'OF_API_KEY_SCOPE'
  )
}

/** Authorize one asynchronous operation by its originating channel/kind.
 * Master-token and non-API-key callers do not carry `apiKey` and are outside
 * this matrix; their existing authentication path is unchanged. */
export function requireApiKeyOp(c: Context, input: OpAuthorizationInput): void {
  const scopes = keyScopes(c)
  if (!scopes) return
  if (scopes.includes('*')) return
  const scope = opScope(input)
  if (!scope || !scopes.includes(scope)) throw scopeError(scope)
}

/** Filter raw op rows for list/history endpoints. Wildcard keys retain the
 * operator-wide ledger view; unknown future kinds are visible only to that
 * wildcard (and master-token callers), never guessed into a narrower scope. */
export function filterOpsForApiKey<T extends Row>(c: Context, channel: OpChannel, list: T[]): T[] {
  const scopes = keyScopes(c)
  if (!scopes || scopes.includes('*')) return list
  return list.filter((op) => {
    if (typeof op.kind !== 'string') return false
    const scope = opScope({ channel, kind: op.kind, payload: op.payload })
    return scope !== null && scopes.includes(scope)
  })
}

/** Literal route-template segments that keep a route master-token-only even
 * though an earlier segment names an API-key resource: team membership grants
 * (`/teams/:t/members/:login`), the cell render inputs, which carry
 * decrypted tenant secrets, the audit log, and every credential-issuing
 * surface: the cell pull token (`/cells/:c/token`), edge-router tokens
 * (`/edge/tokens`) and worker `ofw_` tokens (`.../workers/:n/api-tokens`),
 * plus imported TLS certificates, whose cell endpoint returns decrypted
 * private keys to the materializer, team mTLS client certificates, whose
 * private keys are sealed for outbound use, and the team secrets store,
 * whose values are consumed by that team's workers.
 * Those handlers also re-check the master token themselves. */
const MASTER_ONLY_SEGMENTS: ReadonlySet<string> = new Set([
  'members',
  'users',
  'render-inputs',
  'audit-events',
  'token',
  'tokens',
  'api-tokens',
  // Deploy-hook tokens are durable credentials like Worker API tokens:
  // minting or revoking one must never be reachable by a scoped key.
  'deploy-hooks',
  'member-api-keys',
  'certificates',
  'mtls-certificates',
  'edge-security',
  'cloudflare-tokens',
  'secrets-store',
  // Extension inventory and credential administration are owner surfaces.
  // Extension credentials authenticate the internal registration channel
  // instead; even a wildcard key must not administer other extensions.
  'extensions',
])

/** A parameter or wildcard position in a route template. Never compared
 * against a resource name: tenants choose those values (`workers/kv`,
 * `teams/edge`, `members/assets`), so treating one as a resource segment
 * would let a narrow key reach an unrelated surface. */
const PARAM = ':'

/** Route template → resource. Nested resources hang under cells/teams
 * scaffolding (/cells/:c/teams/:t/kv/...), so the LAST matching literal
 * segment is the operative resource — the earlier ones are containment, not
 * the object of the operation. Unmatched templates are master-token-only
 * surface (key management, members, config ops) that no API key may touch. */
function pathScope(method: string, shape: readonly string[]): string | null {
  if (shape.some((s) => MASTER_ONLY_SEGMENTS.has(s))) return null
  // Stack operations mutate the member containers and are owned by the
  // containers resource even though `container-stacks` is a path prefix of
  // its own rather than a literal resource segment. Backup destinations
  // configure the same backup feature as `/backups*`; the hyphenated name is
  // not a second resource.
  const resource = shape.includes('container-stacks')
    ? 'containers'
    : shape.includes('backup-destinations')
      ? 'backups'
      : [...shape].reverse().find((s) => (API_KEY_RESOURCES as readonly string[]).includes(s))
  if (!resource) return null
  const action = method === 'GET' || method === 'HEAD' ? 'read' : 'write'
  return `${resource}:${action}`
}

/** The template of the handler that will serve this request, as segments with
 * every parameter/wildcard position replaced by PARAM. Middleware (registered
 * for ALL methods) is skipped; the first method-specific match is the route
 * Hono dispatches to. `null` when no handler matches — callers deny. */
export function routeShape(c: Context): string[] | null {
  const route = matchedRoutes(c).find((r) => r.method !== 'ALL')
  if (!route) return null
  return route.path
    .split('/')
    .filter(Boolean)
    .map((s) => (s.startsWith(':') || s.includes('*') ? PARAM : s))
}

export type ScopeRequirement =
  | { type: 'anyOf'; scopes: readonly string[] }
  | { type: 'deferred'; admission: readonly string[] }
  | { type: 'op-unknown' }
  | { type: 'open' }
  | { type: 'none' }

const anyOf = (scopes: readonly string[]): ScopeRequirement => ({ type: 'anyOf', scopes })
const none: ScopeRequirement = { type: 'none' }

function resourceOpEndpoint(segments: readonly string[]): { resource: 'kv' | 'r2' | 'd1' } | null {
  if (segments.length !== 8 || segments[0] !== 'api' || segments[1] !== 'v1') return null
  if (segments[2] !== 'cells' || segments[7] !== 'ops') return null
  if (segments[4] === 'kv' && segments[5] === 'namespaces') return { resource: 'kv' }
  if (segments[4] === 'r2' && segments[5] === 'buckets') return { resource: 'r2' }
  if (segments[4] === 'd1' && segments[5] === 'databases') return { resource: 'd1' }
  return null
}

function workflowOpEndpoint(segments: readonly string[]): boolean {
  return (
    segments.length === 11 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'cells' &&
    segments[4] === 'teams' &&
    segments[6] === 'workers' &&
    segments[8] === 'workflows' &&
    segments[10] === 'ops'
  )
}

async function unifiedOpScope(deps: AdminDeps, cell: string, id: string): Promise<string | null> {
  // Keep the lookup order identical to the unified route: the D1 channel wins
  // if an id collision ever occurs, because that is the row the caller will receive.
  const [d1] = await rows(deps, 'select kind from plane_d1_ops where cell_id=$1 and id=$2', [
    cell,
    id,
  ])
  if (d1) return opScope({ channel: 'd1', kind: String(d1.kind) })
  const [cellOp] = await rows(
    deps,
    'select kind,payload from plane_cell_ops where cell_id=$1 and id=$2',
    [cell, id]
  )
  if (!cellOp) return null
  return opScope({ channel: 'cell', kind: String(cellOp.kind), payload: cellOp.payload })
}

/** Static (DB-free) scope classification of one route template. The unified
 * `cells/:c/ops/:id` poll is the only route whose scope depends on stored
 * state; it is reported as `op-lookup` and resolved by `scopeRequirement`.
 * Exported so the OpenAPI generator documents exactly the rules enforced
 * here (`x-openflare-scope`). */
export function staticScopeRequirement(
  method: string,
  shape: readonly string[]
): ScopeRequirement | { type: 'op-lookup' } {
  // Literal comparisons below run on the route template (`shape`) so a
  // tenant-chosen name in a parameter position can never impersonate a
  // structural segment.
  const segments = shape
  // Master-only segments win over every special case below, so a future
  // route nested under one of them (containers, ops, …) cannot reopen a
  // credential or secret surface to keys.
  if (segments.some((s) => MASTER_ONLY_SEGMENTS.has(s))) return none
  // Deliberately master-only `/system` families stay denied before the
  // generic `system` resource lookup:
  // - `system/update/*` are step-up hooks for the console updater proxy,
  //   called for an interactive admin session; they are not management API
  //   operations for API keys, even with `system:write`.
  // - `system/advisories*` are per-actor console acknowledgements already
  //   open through the member allow-list; operator keys stay out.
  // - `system/installation` is owner/admin-only by contract: the handler
  //   re-checks the master principal, and scoped keys stay out here too so
  //   the published scope documentation never suggests otherwise.
  if (
    segments.length >= 4 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'system' &&
    (segments[3] === 'update' || segments[3] === 'advisories' || segments[3] === 'installation')
  ) {
    return none
  }
  // Feature writes are installation policy and master-only even when a key
  // carries `features:write` (or `*`); the handler checks the master
  // principal again. The public `GET /api/v1/features` read below is the
  // scoped-key surface.
  if (
    segments.length >= 4 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'system' &&
    segments[3] === 'features'
  ) {
    return none
  }
  // Team feature governance is master/admin or team-owner interactive
  // governance, never an API-key operation. The bare effective-state read
  // remains the scoped `features:read` surface through the generic mapping.
  if (
    segments.length > 5 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'teams' &&
    segments[3] === PARAM &&
    segments[4] === 'features'
  ) {
    return none
  }

  const cellPath =
    segments.length >= 4 && segments[0] === 'api' && segments[1] === 'v1' && segments[2] === 'cells'

  // Top-level worker move, Durable Object failover and D1 takeover status
  // routes. Nested worker move/transferability/do-failover routes derive
  // their `workers` resource from their path segment and D1 takeover derives
  // `d1`; these top-level route shapes do not contain the literal.
  if (
    segments.length === 4 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    (segments[2] === 'worker-moves' || segments[2] === 'do-failovers')
  ) {
    if (method === 'GET' || method === 'HEAD') return anyOf(['workers:read'])
    return none
  }
  if (
    segments.length === 4 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'd1-takeovers'
  ) {
    if (method === 'GET' || method === 'HEAD') return anyOf(['d1:read'])
    return none
  }

  // Read-only worker utilities carry no tenant state and follow the workers
  // resource: cron expression preview and the static compatibility policy.
  if (
    (method === 'GET' || method === 'HEAD') &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    ((segments.length === 4 && segments[2] === 'cron' && segments[3] === 'preview') ||
      (segments.length === 3 && segments[2] === 'worker-compatibility'))
  ) {
    return anyOf(['workers:read'])
  }

  // Host metrics are operator observability data, read-only for scoped keys.
  if (
    (method === 'GET' || method === 'HEAD') &&
    segments.length === 4 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'metrics' &&
    segments[3] === 'host'
  ) {
    return anyOf(['observability:read'])
  }

  // Cursor watch log. The route name is `watch`, not the `events` resource
  // segment, so the API-key resource is mapped explicitly.
  if (
    segments.length === 3 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'watch'
  ) {
    if (method === 'GET' || method === 'HEAD') return anyOf(['events:read'])
    return none
  }

  // Plane-wide system administration: runtime settings inherit the `system`
  // resource through pathScope; the on-demand retention prune and the
  // public node-enrollment verification key are explicit system mappings.
  if (
    segments.length === 4 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'maintenance' &&
    segments[3] === 'prune'
  ) {
    return anyOf([method === 'GET' || method === 'HEAD' ? 'system:read' : 'system:write'])
  }
  if (
    (method === 'GET' || method === 'HEAD') &&
    segments.length === 3 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'enrollment-info'
  ) {
    return anyOf(['system:read'])
  }

  if (
    cellPath &&
    segments.length === 6 &&
    segments[4] === 'ops' &&
    (method === 'GET' || method === 'HEAD')
  ) {
    return { type: 'op-lookup' }
  }

  const resourceOp = resourceOpEndpoint(segments)
  if (resourceOp) {
    const read = `${resourceOp.resource}:read`
    const write = `${resourceOp.resource}:write`
    if (method === 'POST' && resourceOp.resource !== 'd1') {
      return { type: 'deferred', admission: [read, write] }
    }
    if (method === 'GET' || method === 'HEAD') return anyOf([read, write])
  }

  if (workflowOpEndpoint(segments)) {
    if (method === 'POST') {
      return { type: 'deferred', admission: ['workflows:read', 'workflows:write'] }
    }
    if (method === 'GET' || method === 'HEAD') {
      return anyOf(['workflows:read', 'workflows:write'])
    }
  }

  // Durable Object pre-deploy snapshot operations are asynchronous POSTs
  // whose read/write boundary is the endpoint, not the HTTP method. They
  // belong to the durable-objects resource even though they are nested under
  // the declaring worker.
  if (
    cellPath &&
    method === 'POST' &&
    segments.length === 11 &&
    segments[4] === 'teams' &&
    segments[6] === 'workers' &&
    segments[8] === 'durable-object-classes'
  ) {
    if (segments[10] === 'pre-deploy-snapshots') return anyOf(['durable-objects:read'])
    if (segments[10] === 'pre-deploy-restore') return anyOf(['durable-objects:write'])
  }
  // Durable Object export reads object data out of the platform, so both
  // submission and download-URL minting need the write scope.
  if (
    cellPath &&
    method === 'POST' &&
    segments[4] === 'teams' &&
    segments[6] === 'workers' &&
    segments[8] === 'durable-objects' &&
    segments[10] === 'exports' &&
    (segments.length === 11 || (segments.length === 13 && segments[12] === 'download-url'))
  ) {
    return anyOf(['durable-objects:write'])
  }

  // Analytics SQL is a read-only operation even though submission is POST.
  // Classify the submission with the same cell-read scope as its stored
  // AE_QUERY op so submit/poll cannot diverge.
  if (
    cellPath &&
    segments.length === 6 &&
    segments[4] === 'analytics' &&
    segments[5] === 'query' &&
    method === 'POST'
  ) {
    return anyOf(['cells:read'])
  }

  if (cellPath && segments.length === 5 && segments[4] === 'cell-ops') {
    if (method === 'POST') {
      return { type: 'deferred', admission: GENERIC_CELL_OP_SUBMISSION_SCOPES }
    }
    if (method === 'GET' || method === 'HEAD') return anyOf(CELL_OP_LEDGER_SCOPES)
  }

  // The legacy cell log route serves the same tenant log data as the
  // observability API. Without this override the path fallback treats `cells`
  // as the operative resource because `logs` is not an API-key resource.
  if (
    cellPath &&
    (method === 'GET' || method === 'HEAD') &&
    segments.length === 5 &&
    segments[4] === 'logs'
  ) {
    return anyOf(['observability:read'])
  }

  // The per-worker log route serves the same store as the cell log route
  // above, pinned to one worker by its path. Without this override the path
  // fallback would classify it as a plain `workers` read, so the same log
  // data would need a different scope depending on which route shape was
  // used.
  if (
    cellPath &&
    (method === 'GET' || method === 'HEAD') &&
    segments.length === 9 &&
    segments[6] === 'workers' &&
    segments[8] === 'logs'
  ) {
    return anyOf(['observability:read'])
  }

  // The low-level D1 channel accepts only mutating kinds. Unlike `/d1-ops`'s
  // accidental path classification as `cells`, the object of the operation is
  // unambiguously the database identified in the validated request body.
  if (cellPath && segments.length === 5 && segments[4] === 'd1-ops') {
    if (method === 'POST') return anyOf(['d1:write'])
    if (method === 'GET' || method === 'HEAD') return anyOf(['d1:read', 'd1:write'])
  }

  // Credential introspection is read-only self-knowledge: the response
  // carries the caller's own key row minus the hash — never secret material,
  // never another key's metadata — so every authenticated key is admitted
  // regardless of how narrow its scopes are. Exact-path match only:
  // `/api/v1/identity/workers` stays member surface (keys hold no team
  // memberships), and non-GET methods have no route behind them.
  if (
    (method === 'GET' || method === 'HEAD') &&
    segments.length === 3 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'identity'
  ) {
    return { type: 'open' }
  }
  // Upload detection preview exposes source-derived build metadata, so it
  // keeps the upload's write requirement even though it is a GET.
  if (
    cellPath &&
    (method === 'GET' || method === 'HEAD') &&
    segments.length === 11 &&
    segments[4] === 'teams' &&
    segments[6] === 'containers' &&
    segments[8] === 'uploads' &&
    segments[10] === 'detection-preview'
  ) {
    return anyOf(['containers:write'])
  }
  // App GitHub source discovery (installations, repositories, branches, and
  // the detection preview of a selected source) keeps the binding write's
  // authorization even though it is a GET: the reads are derived through
  // the installation token while preparing a binding write, like the upload
  // detection preview above.
  if (
    cellPath &&
    (method === 'GET' || method === 'HEAD') &&
    segments[6] === 'containers' &&
    segments[7] === 'git-deploy' &&
    segments[8] === 'installations' &&
    (segments.length === 9 ||
      (segments.length === 11 &&
        (segments[10] === 'catalog' || segments[10] === 'detection-preview')))
  ) {
    return anyOf(['containers:write'])
  }
  // Standalone containers: everything under a team's containers path
  // (domains, secrets, vars, deployments …) is the container resource, not
  // the last matching segment (`domains` would otherwise win).
  if (cellPath && segments.length >= 7 && segments[4] === 'teams' && segments[6] === 'containers') {
    if (method === 'GET' || method === 'HEAD') return anyOf(['containers:read', 'containers:write'])
    return anyOf(['containers:write'])
  }
  // The application catalog is read-only container metadata; deployment
  // itself still goes through POST /containers and its containers:write scope.
  if (
    cellPath &&
    segments.length >= 7 &&
    segments[4] === 'teams' &&
    segments[6] === 'app-catalog'
  ) {
    if (method === 'GET' || method === 'HEAD') return anyOf(['containers:read', 'containers:write'])
    return anyOf(['containers:write'])
  }
  // Team registry credentials belong to the container resource.
  if (
    segments.length >= 5 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'teams' &&
    segments[4] === 'registry-credentials'
  ) {
    if (method === 'GET' || method === 'HEAD') return anyOf(['containers:read', 'containers:write'])
    return anyOf(['containers:write'])
  }
  // Unified cell container list/detail: `cells:read` keeps admitting keys
  // minted before the `containers` scope existed.
  if (cellPath && segments[4] === 'containers' && (method === 'GET' || method === 'HEAD'))
    return anyOf(['containers:read', 'containers:write', 'cells:read'])

  // Build availability and upload limits are part of the container resource
  // even though the route is plane-wide: the same keys that may upload read
  // the limits they must stay under.
  if (
    (method === 'GET' || method === 'HEAD') &&
    segments.length === 4 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'image-builds' &&
    segments[3] === 'settings'
  ) {
    return anyOf(['containers:read', 'containers:write'])
  }

  // The machine-readable API description is documentation of the surface,
  // not a resource: any authenticated key may read it. Exact path only.
  if (
    (method === 'GET' || method === 'HEAD') &&
    segments.length === 3 &&
    segments[0] === 'api' &&
    segments[1] === 'v1' &&
    segments[2] === 'openapi.json'
  ) {
    return { type: 'open' }
  }

  const scope = pathScope(method, segments)
  return scope ? anyOf([scope]) : none
}

export async function scopeRequirement(
  method: string,
  pathname: string,
  shape: readonly string[] | null,
  deps: AdminDeps
): Promise<ScopeRequirement> {
  // No handler serves this path: fail closed (master-only), exactly as an
  // unknown surface always has been for keys. Ids are read from the concrete path.
  if (!shape) return none
  const values = pathname.split('/').filter(Boolean)
  if (values.length !== shape.length) return none
  const requirement = staticScopeRequirement(method, shape)
  if (requirement.type !== 'op-lookup') return requirement
  const scope = await unifiedOpScope(deps, values[3]!, values[5]!)
  return scope ? anyOf([scope]) : { type: 'op-unknown' }
}

export function admittedByScopes(
  scopes: readonly string[],
  requirement: ScopeRequirement,
  wildcardAdmitsUnknown = false
): boolean {
  if (requirement.type === 'open') return true
  if (requirement.type === 'deferred')
    return requirement.admission.some((scope) => hasScope(scopes, scope))
  if (requirement.type === 'anyOf')
    return requirement.scopes.some((scope) => hasScope(scopes, scope))
  return requirement.type === 'op-unknown' && wildcardAdmitsUnknown && scopes.includes('*')
}

export async function authorizeApiKey(c: Context, deps: AdminDeps, token: string): Promise<void> {
  const {
    rows: [key],
  } = await deps.pool.query(
    `select id,label,scopes,created_at,expires_at,last_used_at,extension_id from plane_api_keys
      where token_hash=$1 and revoked_at is null and (expires_at is null or expires_at>now())`,
    [tokenHash(token)]
  )
  if (!key) throw new OfControlError(401, 'Invalid management token')
  const extensionId = key.extension_id == null ? null : String(key.extension_id)
  c.set(
    'auditActor',
    extensionId ? { kind: 'extension', id: extensionId } : { kind: 'api_key', id: String(key.id) }
  )
  const scopes = Array.isArray(key.scopes) ? (key.scopes as string[]) : []
  const url = new URL(c.req.url)
  const requirement = await scopeRequirement(c.req.method, url.pathname, routeShape(c), deps)
  const admitted = admittedByScopes(scopes, requirement, true)
  if (!admitted) {
    const needed = requirement.type === 'anyOf' ? requirement.scopes[0]! : null
    throw new OfControlError(
      403,
      needed
        ? `API key lacks the required scope '${needed}'`
        : requirement.type === 'deferred'
          ? 'API key lacks a resource scope required by this operation endpoint'
          : 'API keys may not use this part of the management surface',
      'OF_API_KEY_SCOPE'
    )
  }
  // Last-used bookkeeping is observability, not a gate — fire and forget,
  // and never let a write hiccup fail an otherwise authorized call.
  if (shouldTouchApiKeyLastUsed(key.last_used_at)) {
    deps.pool
      .query(
        `update plane_api_keys set last_used_at=now()
          where id=$1 and (last_used_at is null or last_used_at < now() - make_interval(secs => $2::double precision))`,
        [key.id, API_KEY_TOUCH_INTERVAL_MS / 1000]
      )
      .catch(() => {})
  }
  c.set('apiKey', {
    id: String(key.id),
    scopes,
    label: String(key.label),
    createdAt: key.created_at,
    expiresAt: key.expires_at,
    lastUsedAt: key.last_used_at,
    extensionId,
  })
}

/**
 * Re-verify a scoped key after a long-poll wait. The initial admission check
 * runs before the wait begins, so a key revoked, narrowed or expired while
 * the handler slept would otherwise still receive the terminal result. This
 * re-reads the row and re-evaluates the exact same scope requirement for the
 * original request; master/session/member/worker callers carry no `apiKey`
 * context and are outside this matrix exactly as at admission time.
 */
export async function reauthorizeApiKeyAfterWait(c: Context, deps: AdminDeps): Promise<void> {
  const context = c.get('apiKey') as { id?: unknown } | undefined
  if (!context || typeof context.id !== 'string') return
  const {
    rows: [key],
  } = await deps.pool.query(
    `select id,scopes from plane_api_keys
      where id=$1 and revoked_at is null and (expires_at is null or expires_at>now())`,
    [context.id]
  )
  if (!key) throw new OfControlError(401, 'Invalid management token')
  const scopes = Array.isArray(key.scopes) ? (key.scopes as string[]) : []
  const url = new URL(c.req.url)
  const requirement = await scopeRequirement(c.req.method, url.pathname, routeShape(c), deps)
  if (!admittedByScopes(scopes, requirement, true)) {
    const needed = requirement.type === 'anyOf' ? requirement.scopes[0]! : null
    throw new OfControlError(
      403,
      needed
        ? `API key lacks the required scope '${needed}'`
        : 'API keys may not use this part of the management surface',
      'OF_API_KEY_SCOPE'
    )
  }
}

export const createApiKeyInput = z
  .object({
    label: z.string().min(1).max(80),
    scopes: apiKeyScopeShape,
    expiresAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict()
export const patchApiKeyInput = z
  .object({
    label: z.string().min(1).max(80).optional(),
    scopes: apiKeyScopeShape.optional(),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict()

const mapKey = (r: Record<string, unknown>) => ({
  id: r.id,
  label: r.label,
  scopes: r.scopes,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
  lastUsedAt: r.last_used_at,
  // token plaintext never appears here — it is returned once at creation.
})

export function registerApiKeys(app: Hono, deps: AdminDeps): void {
  // Hard master-token gate for the whole key-management surface. This runs
  // after the /api/v1/* auth middleware, so a scoped key arrives here
  // authenticated — and is then refused, because key management may not be
  // exercised by anything but the master credential.
  app.use('/api/v1/api-keys*', async (c, next) => {
    requireMasterToken(
      c,
      deps,
      'OF_API_KEY_MASTER_ONLY',
      'API key management requires the master admin token'
    )
    await next()
  })

  app.get('/api/v1/api-keys', async (c) => {
    const list = await rows(
      deps,
      'select * from plane_api_keys where extension_id is null order by created_at desc limit 200'
    )
    return c.json({ data: { keys: list.map(mapKey) } })
  })

  app.post('/api/v1/api-keys', async (c) => {
    const body = parse(createApiKeyInput, await readJson(c))
    // A key created already expired is dead on arrival; member keys reject
    // this too. (PATCH keeps accepting a past date, which revokes by expiry.)
    if (body.expiresAt !== undefined && Date.parse(body.expiresAt) <= Date.now()) {
      throw new OfControlError(400, 'API key expiry must be in the future')
    }
    const id = randomBytes(8).toString('hex')
    // ofk_ prefix makes keys recognizable in logs and leak scans, same
    // convention as ofw_ worker tokens.
    const token = `ofk_${randomBytes(24).toString('hex')}`
    const session = c.get('consoleSession')
    await deps.pool.query(
      'insert into plane_api_keys (id,label,token_hash,scopes,expires_at,created_by) values ($1,$2,$3,$4,$5,$6)',
      [
        id,
        body.label,
        tokenHash(token),
        JSON.stringify(body.scopes),
        body.expiresAt ?? null,
        session?.kind === 'admin' ? session.login : null,
      ]
    )
    const [row] = await rows(deps, 'select * from plane_api_keys where id=$1', [id])
    auditHint(c, {
      resourceId: id,
      details: { label: body.label, scopes: body.scopes, expiresAt: body.expiresAt ?? null },
    })
    return c.json({ data: { key: { ...mapKey(row!), token } } }, 201)
  })

  app.patch('/api/v1/api-keys/:id', async (c) => {
    const id = c.req.param('id')
    const [existing] = await rows(
      deps,
      'select id from plane_api_keys where id=$1 and extension_id is null',
      [id]
    )
    if (!existing) throw new OfControlError(404, 'API key not found', 'OF_API_KEY_NOT_FOUND')
    const body = parse(patchApiKeyInput, await readJson(c))
    const sets: string[] = []
    const values: unknown[] = []
    const push = (column: string, value: unknown) => {
      values.push(value)
      sets.push(`${column}=$${values.length}`)
    }
    if (body.label !== undefined) push('label', body.label)
    if (body.scopes !== undefined) push('scopes', JSON.stringify(body.scopes))
    if (body.expiresAt !== undefined) push('expires_at', body.expiresAt)
    auditHint(c, { details: { changed: Object.keys(body), scopes: body.scopes } })
    if (sets.length > 0) {
      values.push(id)
      await deps.pool.query(
        `update plane_api_keys set ${sqlFragment(sets.join(', '))} where id=$${sqlFragment(values.length)}`,
        values
      )
    }
    const [row] = await rows(deps, 'select * from plane_api_keys where id=$1', [id])
    return c.json({ data: { key: mapKey(row!) } })
  })

  app.delete('/api/v1/api-keys/:id', async (c) => {
    const id = c.req.param('id')
    // Revoke, never delete: the audit value of a leaked key's row surviving
    // outweighs the tidiness of removal.
    const result = await deps.pool.query(
      'update plane_api_keys set revoked_at=now() where id=$1 and extension_id is null and revoked_at is null',
      [id]
    )
    if ((result.rowCount ?? 0) === 0) {
      throw new OfControlError(404, 'API key not found or already revoked', 'OF_API_KEY_NOT_FOUND')
    }
    return c.json({ data: { revoked: true } })
  })
}
