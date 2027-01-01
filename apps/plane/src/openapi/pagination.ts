/**
 * Pagination decision for every `GET /api/v1/...` operation.
 *
 * The management API contract (docs/management-api.md, "Pagination") requires
 * each read to declare one of:
 *
 * - `single`: returns one object, aggregate or fixed capability view, not a
 *   collection;
 * - `complete`: returns every matching row; the collection is inherently
 *   small or bounded by a resource quota, never silently truncated;
 * - `cursor`: keyset/time cursor continuation (`nextCursor` is null on the
 *   final page);
 * - `page`: page-number continuation (`nextPage` is null on the final page);
 * - `stream`: live stream or push channel;
 * - `capped`: returns at most `cap` rows and the response carries `signal`
 *   (`truncated: true` or a continuation cursor). `unreported` marks a
 *   pre-existing cap outside this issue's truncation-signal rollout; new
 *   endpoints must not use it.
 *
 * `paginationDecisionErrors` fails the surface audit when a GET route has no
 * decision or a decision no longer matches a registered route (the same
 * contract gate as the OpenAPI route/exclusion check).
 */

export type PaginationDecision =
  | { kind: 'single'; reason: string }
  | { kind: 'complete'; reason: string }
  | { kind: 'cursor'; reason: string }
  | { kind: 'page'; reason: string }
  | { kind: 'stream'; reason: string }
  | {
      kind: 'capped'
      cap: number | string
      signal: 'truncated' | 'nextCursor' | 'nextPage' | 'unreported'
      reason: string
    }

const decisions: Record<string, PaginationDecision> = {}

function add(decision: PaginationDecision, paths: readonly string[]): void {
  for (const path of paths) {
    const key = `GET ${path}`
    if (key in decisions) throw new Error(`duplicate pagination decision for ${key}`)
    decisions[key] = decision
  }
}

const SINGLE = {
  kind: 'single',
  reason:
    'Returns one resource, aggregate, opaque download or fixed capability view, not a collection.',
} as const

const SINGLE_EMBEDDED_LEGACY = {
  kind: 'single',
  reason:
    'Returns one resource with an embedded collection capped at a legacy fixed size documented in docs/management-api.md.',
} as const

const COMPLETE = {
  kind: 'complete',
  reason:
    'Returns every matching row; cardinality is bounded by resource quotas, team grants or plugin/configuration limits.',
} as const

const COMPLETE_SNAPSHOT = {
  kind: 'complete',
  reason:
    'Returns the runtime-reported inventory or aggregate, which carries its own truncation flag when the cell capped collection.',
} as const

const CURSOR = {
  kind: 'cursor',
  reason:
    'Keyset or timestamp cursor pagination; `nextCursor` is null on the last page and restricts the next query to rows after the cursor.',
} as const

const PAGE = {
  kind: 'page',
  reason: 'Page-number pagination with 100 rows per page; `nextPage` is null on the last page.',
} as const

const STREAM = {
  kind: 'stream',
  reason: 'Server-sent event stream, not a finite collection.',
} as const

// ------------------------------------------------------------------ single
add(SINGLE, [
  '/api/v1/auth/mfa',
  '/api/v1/auth/profile',
  '/api/v1/auth/session',
  '/api/v1/auth/step-up/actions',
  '/api/v1/auth/step-up/policy',
  '/api/v1/backups/:id',
  '/api/v1/backups/:id/download',
  '/api/v1/backups/settings',
  '/api/v1/backups/volumes/:volumeId/restores/:restoreId',
  '/api/v1/cells/:cellId',
  '/api/v1/cells/:cellId/analytics/ops/:opId',
  '/api/v1/cells/:cellId/browser-run',
  '/api/v1/cells/:cellId/bundles/:digest',
  '/api/v1/cells/:cellId/d1/databases/:databaseId',
  '/api/v1/cells/:cellId/d1/databases/:databaseId/stats',
  '/api/v1/cells/:cellId/do-alarms',
  '/api/v1/cells/:cellId/durable-objects/:className/stats',
  '/api/v1/cells/:cellId/hyperdrive/:hyperdriveId',
  '/api/v1/cells/:cellId/hyperdrive/:hyperdriveId/binding',
  '/api/v1/cells/:cellId/k2/streams/:streamId',
  '/api/v1/cells/:cellId/k2/streams/:streamId/binding',
  '/api/v1/cells/:cellId/k2/streams/:streamId/config',
  '/api/v1/cells/:cellId/k2/streams/:streamId/subscriptions/:subscriptionId',
  '/api/v1/cells/:cellId/metrics',
  '/api/v1/cells/:cellId/ops/:id',
  '/api/v1/cells/:cellId/pg/:pgId',
  '/api/v1/cells/:cellId/pg/:pgId/binding',
  '/api/v1/cells/:cellId/publications/:revision',
  '/api/v1/cells/:cellId/queues/:queueId/stats',
  '/api/v1/cells/:cellId/r2/buckets/:bucketName/stats',
  '/api/v1/cells/:cellId/render-inputs',
  '/api/v1/cells/:cellId/services',
  '/api/v1/cells/:cellId/teams/:teamId/app-catalog/:templateId',
  '/api/v1/cells/:cellId/teams/:teamId/browser-run/runs/:opId/artifact',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/build-environment',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/dockerfile',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/logs/:attempt/:stage',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/domains/:hostname/domain-connect',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/exec/:execId',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/binding',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/preview-settings',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/hostnames/:hostname/domain-connect',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/metrics',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/migrations/:migrationId',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/postgres-tls-ca',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/rollback/:deploymentId/plan',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/uploads/:uploadId/detection-preview',
  '/api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations/:installationId/detection-preview',
  '/api/v1/cells/:cellId/teams/:teamId/git-deploy/detection-preview',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/assets/manifests/:digest',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/bindings/sizes',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/deployment-state',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/environment',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/binding',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/build-environment',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/jobs/:jobId/logs/:attempt/:stage',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/preview-settings',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/previews/:previewId',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames/:hostname/domain-connect',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/limits',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/transferability',
  '/api/v1/worker-moves/:moveId',
  '/api/v1/do-failovers/:failoverId',
  '/api/v1/d1-takeovers/:takeoverId',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/metrics',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/usage/series',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews/:previewId',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/source',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows/:workflowName/stats',
  '/api/v1/cells/:cellId/usage',
  '/api/v1/cells/:cellId/vectorize/indexes/:indexId/binding',
  '/api/v1/cli-auth/requests/:id',
  '/api/v1/cron/preview',
  '/api/v1/enrollment-info',
  '/api/v1/git-deploy/connections/:connectionId',
  '/api/v1/git-deploy/github-app',
  '/api/v1/git-deploy/github-app/install/callback',
  '/api/v1/git-deploy/github-app/manifest/callback',
  '/api/v1/git-deploy/installations/:installationId',
  '/api/v1/identity',
  '/api/v1/image-builds/settings',
  '/api/v1/member-api-keys/policy',
  '/api/v1/metrics/host',
  '/api/v1/notifications/channels/:channelId',
  '/api/v1/notifications/event-types',
  '/api/v1/observability/logs/stats',
  '/api/v1/observability/settings',
  '/api/v1/openapi.json',
  '/api/v1/setup',
  '/api/v1/system/advisories',
  '/api/v1/system/features/:id/impact',
  '/api/v1/system/installation',
  '/api/v1/system/extensions/:id/config/:key',
  '/api/v1/teams/:teamId/features/:id/impact',
  '/api/v1/system/settings',
  '/api/v1/teams/:teamId',
  '/api/v1/teams/:teamId/analytics/settings',
  '/api/v1/teams/:teamId/notifications/channels/:channelId',
  '/api/v1/teams/:teamId/projects/:project',
  '/api/v1/teams/:teamId/projects/:project/environments/:env',
  '/api/v1/teams/:teamId/projects/:project/environments/:env/graph',
  '/api/v1/teams/:teamId/mtls-certificates/:certificateId',
  '/api/v1/teams/:teamId/registry-credentials/:ref',
  '/api/v1/teams/:teamId/log-exports/:exportId',
  '/api/v1/teams/:teamId/usage',
  '/api/v1/users/:login',
  '/api/v1/worker-compatibility',
])

add(SINGLE_EMBEDDED_LEGACY, [
  '/api/v1/cells/:cellId/containers/:className',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/jobs/:jobId',
  '/api/v1/observability/invocations/:id',
  '/api/v1/teams/:teamId/edge-security',
])

// ------------------------------------------------------------------ complete
add(COMPLETE, [
  '/api/v1/cells',
  '/api/v1/cells/:cellId/analytics/datasets',
  '/api/v1/cells/:cellId/certificates',
  '/api/v1/cells/:cellId/containers',
  '/api/v1/cells/:cellId/d1/databases',
  '/api/v1/cells/:cellId/d1/databases/:databaseId/workers',
  '/api/v1/cells/:cellId/durable-object-classes',
  '/api/v1/cells/:cellId/hyperdrive',
  '/api/v1/cells/:cellId/hyperdrive/:hyperdriveId/workers',
  '/api/v1/cells/:cellId/k2/streams',
  '/api/v1/cells/:cellId/k2/streams/:streamId/subscriptions',
  '/api/v1/cells/:cellId/kv/namespaces',
  '/api/v1/cells/:cellId/pg',
  '/api/v1/cells/:cellId/queues',
  '/api/v1/cells/:cellId/r2/buckets',
  '/api/v1/cells/:cellId/teams/:teamId/app-catalog',
  '/api/v1/cells/:cellId/teams/:teamId/container-templates',
  '/api/v1/features',
  '/api/v1/teams/:teamId/features',
  '/api/v1/cells/:cellId/teams/:teamId/containers',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/deploy-hooks',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/logs',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/domains',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/public-ports',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/vars',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/volumes',
  '/api/v1/cells/:cellId/teams/:teamId/flagship/apps',
  '/api/v1/cells/:cellId/teams/:teamId/secrets-store',
  '/api/v1/cells/:cellId/teams/:teamId/secrets-store/:storeId/:secretName/references',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/api-tokens',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/dependencies',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-hooks',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-objects',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/jobs/:jobId/logs',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/tcp-routes',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/vars',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows',
  '/api/v1/cells/:cellId/vectorize/indexes',
  '/api/v1/cells/:cellId/workers',
  '/api/v1/certificates',
  '/api/v1/edge/tokens',
  '/api/v1/git-deploy/connections',
  '/api/v1/git-deploy/installations',
  '/api/v1/identity/workers',
  '/api/v1/members',
  '/api/v1/teams/:teamId/members',
  '/api/v1/metrics/alert-rules',
  '/api/v1/metrics/alerts',
  '/api/v1/notifications/channels',
  '/api/v1/observability/fields',
  '/api/v1/teams',
  '/api/v1/teams/:teamId/cloudflare-tokens',
  '/api/v1/teams/:teamId/log-exports',
  '/api/v1/teams/:teamId/notifications/channels',
  '/api/v1/teams/:teamId/projects',
  '/api/v1/teams/:teamId/projects/:project/environments',
  '/api/v1/teams/:teamId/mtls-certificates',
  '/api/v1/teams/:teamId/registry-credentials',
  '/api/v1/users',
])

add(COMPLETE_SNAPSHOT, [
  '/api/v1/cells/:cellId/durable-objects/:className/instances',
  '/api/v1/cells/:cellId/workflows/:name/instances',
])

// ------------------------------------------------------------------ cursor
add(
  {
    kind: 'cursor',
    reason:
      'Long-poll watch cursor: returns events after `since` and the next `cursor`; there is no final page.',
  },
  ['/api/v1/watch']
)

add(CURSOR, [
  '/api/v1/audit-events',
  '/api/v1/backups/volumes/:volumeId/history',
  '/api/v1/cells/:cellId/hostnames/external',
  '/api/v1/cells/:cellId/logs',
  '/api/v1/cells/:cellId/publications',
  '/api/v1/cells/:cellId/git-deploy/bindings',
  '/api/v1/cells/:cellId/teams/:teamId/containers/:name/logs',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes/migrations',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/jobs',
  '/api/v1/cells/:cellId/teams/:teamId/workers/:name/logs',
  '/api/v1/observability/invocations',
  '/api/v1/observability/logs',
  '/api/v1/observability/operations',
  '/api/v1/system/extensions',
])

// ------------------------------------------------------------------ page
add(PAGE, [
  '/api/v1/git-deploy/available-installations',
  '/api/v1/git-deploy/installations/:installationId/catalog',
  '/api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations',
  '/api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations/:installationId/catalog',
])

// ------------------------------------------------------------------ stream
add(STREAM, ['/api/v1/observability/tail'])

// ------------------------------------------------------------------ capped
const capped = (
  cap: number | string,
  signal: 'truncated' | 'nextCursor' | 'nextPage' | 'unreported',
  reason: string,
  paths: readonly string[]
) => add({ kind: 'capped', cap, signal, reason }, paths)

capped(
  200,
  'truncated',
  'Oldest-first op ledger returns at most 200 rows; `truncated` is true when more match.',
  ['/api/v1/cells/:cellId/cell-ops', '/api/v1/cells/:cellId/d1-ops']
)
capped(
  200,
  'truncated',
  'Newest-first R2 S3 token inventory returns at most 200 rows; `truncated` is true when older tokens exist.',
  ['/api/v1/teams/:teamId/r2/tokens']
)
capped(
  100,
  'truncated',
  'Newest-first operation history returns at most 100 rows; `truncated` is true when older rows exist.',
  [
    '/api/v1/cells/:cellId/analytics/ops',
    '/api/v1/cells/:cellId/d1/databases/:databaseId/ops',
    '/api/v1/cells/:cellId/kv/namespaces/:namespaceId/ops',
    '/api/v1/cells/:cellId/r2/buckets/:bucketName/ops',
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows/:workflowName/ops',
  ]
)
capped(
  50,
  'truncated',
  'Newest-first operation/instance history returns at most 50 rows; `truncated` is true when older rows exist.',
  [
    '/api/v1/cells/:cellId/d1/databases/:databaseId/promotions',
    '/api/v1/cells/:cellId/teams/:teamId/browser-run/runs',
    '/api/v1/cells/:cellId/teams/:teamId/containers/:name/exec',
  ]
)
capped(
  20,
  'truncated',
  'Newest-first purge history returns at most 20 rows; `truncated` is true when older rows exist.',
  ['/api/v1/cells/:cellId/teams/:teamId/cache/purges']
)
capped(
  100,
  'truncated',
  'Newest-first instance history returns at most 100 rows; `truncated` is true when older rows exist.',
  ['/api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows/:workflowName/instances']
)
capped(
  100,
  'truncated',
  'Returns the 100 newest versions plus the active version when it falls outside that window; `truncated` is true when older versions exist.',
  ['/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions']
)
capped(
  100,
  'truncated',
  'Newest-first staged restore history returns at most 100 rows; `truncated` is true when older rows exist.',
  ['/api/v1/backups/volumes/:volumeId/restores']
)
capped(
  200,
  'truncated',
  'Newest-first extension credential inventory, revoked rows included, returns at most 200 rows; `truncated` is true when older credentials exist.',
  ['/api/v1/system/extensions/:id/credentials']
)
capped(
  200,
  'truncated',
  'Extension navigation derives entries from at most 200 live registrations by ascending extension id and reads up to one further row as the truncation probe.',
  ['/api/v1/extensions/nav']
)
capped(
  2000,
  'truncated',
  'Volume list and orphan-archive list are each capped at 2000 rows; `truncated` is true when either cap hid rows.',
  ['/api/v1/backups/volumes']
)
capped(
  200,
  'unreported',
  'Pre-existing fixed cap of 200 rows; this issue did not add a truncation marker.',
  ['/api/v1/api-keys', '/api/v1/auth/member-api-keys', '/api/v1/invites', '/api/v1/backups']
)
capped(
  500,
  'unreported',
  'Pre-existing fixed cap of 500 rows; this issue did not add a truncation marker.',
  ['/api/v1/member-api-keys']
)
capped(
  100,
  'unreported',
  'Pre-existing fixed cap of 100 rows; this issue did not add a truncation marker.',
  [
    '/api/v1/auth/sessions',
    '/api/v1/backup-destinations',
    '/api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments',
  ]
)
capped(
  200,
  'unreported',
  'Pre-existing fixed cap of 200 rows; this issue did not add a truncation marker.',
  [
    '/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews',
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/previews',
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews',
  ]
)
capped(
  50,
  'unreported',
  'Pre-existing fixed cap of 50 rows; this issue did not add a truncation marker.',
  [
    '/api/v1/notifications/channels/:channelId/deliveries',
    '/api/v1/teams/:teamId/notifications/channels/:channelId/deliveries',
  ]
)
capped(
  10000,
  'unreported',
  'Pre-existing fixed cap of 10000 applied migration rows; this issue did not add a truncation marker.',
  ['/api/v1/cells/:cellId/d1/databases/:databaseId/migrations']
)
capped(
  '10000 applied / 50 pending / 50 failed',
  'unreported',
  'Pre-existing fixed caps on the applied ledger and pending/failed migration arrays; this issue did not add a truncation marker.',
  ['/api/v1/cells/:cellId/d1/databases/:databaseId/migrations/status']
)
capped(
  100,
  'unreported',
  'Caller-selected `limit` defaults to 50 and is capped at 100 rows; the cap is explicit in the query, with no continuation cursor.',
  ['/api/v1/cells/:cellId/d1/databases/:databaseId/insights']
)
capped(
  50,
  'unreported',
  'Caller-selected `top` is capped at 50 entries; the cap is explicit in the query, with no continuation cursor.',
  ['/api/v1/teams/:teamId/analytics']
)

export const GET_PAGINATION_DECISIONS: Readonly<Record<string, PaginationDecision>> =
  Object.freeze(decisions)

/** Route/decision mismatches for the OpenAPI surface audit. */
export function paginationDecisionErrors(
  routes: ReadonlyArray<{ method: string; path: string }>
): string[] {
  const errors: string[] = []
  const expected = new Set(
    routes.filter((route) => route.method === 'GET').map((route) => `${route.method} ${route.path}`)
  )
  for (const key of [...expected].sort()) {
    if (!(key in GET_PAGINATION_DECISIONS))
      errors.push(`GET route has no pagination decision: ${key}`)
  }
  for (const key of Object.keys(GET_PAGINATION_DECISIONS).sort()) {
    if (!expected.has(key))
      errors.push(`pagination decision names an unregistered GET route: ${key}`)
  }
  return errors
}
