import type { Hono } from 'hono'
import { staticScopeRequirement } from '../admin/apiKeys.js'
import type { OpenApiDocument } from '../openapi/document.js'
import type { CatalogOperation, ManagementCatalog } from './catalog.js'
import { canDeployWithTeamRole } from '../teamRoles.js'

/** Exact operation decision. Sensitive operations must carry an explicit one:
 * `available: false` is a hard MCP refusal; `available: true` records that a
 * sensitive-looking (credential, master-only or excluded) operation was
 * reviewed and is safe to expose. */
export interface McpOperationDecision {
  available: boolean
  reason: string
}

const documentTemplate = (openApiPath: string): string =>
  openApiPath.replace(/\{([^{}]+)\}/g, ':$1')

export const mcpOperationKey = (method: string, template: string): string => `${method} ${template}`

/** Marks an operation the public document deliberately omits; set only when
 * building the runtime (`includeExcluded`) document. */
export const OPENAPI_EXCLUDED_EXTENSION = 'x-openflare-excluded'

const authUnavailable: McpOperationDecision = {
  available: false,
  reason: 'control-plane credential and authentication operations are not available via MCP',
}
const secretUnavailable: McpOperationDecision = {
  available: false,
  reason: 'operations whose response can carry a persistent secret are not available via MCP',
}
const authzUnavailable: McpOperationDecision = {
  available: false,
  reason:
    'operations that change authorization settings or audit history are not available via MCP',
}
const exportUnavailable: McpOperationDecision = {
  available: false,
  reason:
    'operations that create, return or link to data archives, or change where backup data or exported worker logs are sent, are not available via MCP',
}
const reviewedAllowed: McpOperationDecision = {
  available: true,
  reason:
    'reviewed: ordinary management operation; neither mints, reveals nor exports credentials or data archives',
}
const writeOnlySecretAllowed: McpOperationDecision = {
  available: true,
  reason: 'reviewed: secret material is write-only and is never returned by this operation',
}

/**
 * Declarative MCP availability decisions keyed by `METHOD route-template`.
 * OpenAPI generation copies these decisions into `x-mcp`; runtime enforcement
 * reads them back out of that generated document. Keep entries exact — never
 * prefix matches — so a tenant-controlled path parameter cannot widen or
 * narrow the decision.
 */
export const MCP_OPERATION_DECISIONS: Readonly<Record<string, McpOperationDecision>> = {
  // Operator API keys and the browser-login flow that mints them.
  'GET /api/v1/api-keys': authUnavailable,
  'POST /api/v1/api-keys': authUnavailable,
  'PATCH /api/v1/api-keys/:id': authUnavailable,
  'DELETE /api/v1/api-keys/:id': authUnavailable,
  'GET /api/v1/member-api-keys': authUnavailable,
  'DELETE /api/v1/member-api-keys/:id': authUnavailable,
  'GET /api/v1/member-api-keys/policy': authUnavailable,
  'PUT /api/v1/member-api-keys/policy': authUnavailable,
  'GET /api/v1/auth/member-api-keys': authUnavailable,
  'POST /api/v1/auth/member-api-keys': authUnavailable,
  'DELETE /api/v1/auth/member-api-keys/:id': authUnavailable,
  'POST /api/v1/cli-auth/approve': authUnavailable,
  'POST /api/v1/cli-auth/exchange': authUnavailable,
  'POST /api/v1/cli-auth/requests': authUnavailable,
  'GET /api/v1/cli-auth/requests/:id': authUnavailable,
  'POST /api/v1/cli-auth/requests/:id/approve': authUnavailable,
  'DELETE /api/v1/cli-auth/pending': authUnavailable,

  // Extension inventory and extension-bound operator credentials.
  'GET /api/v1/system/extensions': authUnavailable,
  'DELETE /api/v1/system/extensions/:id': authUnavailable,
  'GET /api/v1/system/extensions/:id/credentials': authUnavailable,
  'POST /api/v1/system/extensions/:id/credentials': authUnavailable,
  'DELETE /api/v1/system/extensions/:id/credentials/:credentialId': authUnavailable,

  // Cell, edge-router and per-worker control-plane credentials.
  'POST /api/v1/cells/:cellId/token': authUnavailable,
  'GET /api/v1/edge/tokens': authUnavailable,
  'POST /api/v1/edge/tokens': authUnavailable,
  'DELETE /api/v1/edge/tokens/:tokenHash': authUnavailable,
  'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/api-tokens': authUnavailable,
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/api-tokens': authUnavailable,
  'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/api-tokens/:tokenId': authUnavailable,
  // S3-compatible R2 API token inventory and minting are durable credentials;
  // agents must not mint or enumerate them through MCP.
  'GET /api/v1/teams/:teamId/r2/tokens': authUnavailable,
  'POST /api/v1/teams/:teamId/r2/tokens': authUnavailable,
  'DELETE /api/v1/teams/:teamId/r2/tokens/:tokenId': authUnavailable,
  // Deploy-hook secret tokens and the secret-URL trigger itself: minting or
  // invoking a durable URL credential is never an MCP operation.
  'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-hooks': authUnavailable,
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-hooks': authUnavailable,
  'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-hooks/:hookId': authUnavailable,
  'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/deploy-hooks': authUnavailable,
  'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deploy-hooks': authUnavailable,
  'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/deploy-hooks/:hookId':
    authUnavailable,
  'POST /api/v1/deploy-hooks/workers/:hookId/:secret/trigger': authUnavailable,
  'POST /api/v1/deploy-hooks/containers/:hookId/:secret/trigger': authUnavailable,

  // Member credentials, team authorization grants and authentication/session
  // configuration. Reads are included as well as mutations: an agent must not
  // use MCP as a credential-inventory or session-management surface.
  'GET /api/v1/members': authUnavailable,
  'POST /api/v1/members': authUnavailable,
  'POST /api/v1/members/:login/rotate': authUnavailable,
  'DELETE /api/v1/members/:login': authUnavailable,
  'DELETE /api/v1/members/:login/mfa': authUnavailable,
  'GET /api/v1/users': authUnavailable,
  'POST /api/v1/users': authUnavailable,
  'GET /api/v1/users/:login': authUnavailable,
  'PATCH /api/v1/users/:login': authUnavailable,
  'POST /api/v1/users/:login/rename': authUnavailable,
  'POST /api/v1/auth/password': authUnavailable,
  'GET /api/v1/auth/profile': authUnavailable,
  'PATCH /api/v1/auth/profile': authUnavailable,
  'POST /api/v1/users/:login/password-reset-link': authUnavailable,
  'GET /api/v1/invites': authUnavailable,
  'POST /api/v1/invites': authUnavailable,
  'DELETE /api/v1/invites/:id': authUnavailable,
  'POST /api/v1/invites/inspect': authUnavailable,
  'POST /api/v1/invites/accept': authUnavailable,
  'POST /api/v1/auth/invites/accept': authUnavailable,
  'POST /api/v1/auth/password-reset': authUnavailable,
  'POST /api/v1/auth/password-reset/complete': authUnavailable,
  'GET /api/v1/setup': authUnavailable,
  'POST /api/v1/setup/verify': authUnavailable,
  'POST /api/v1/setup/complete': authUnavailable,
  'GET /api/v1/teams/:teamId/members': authUnavailable,
  'PUT /api/v1/teams/:teamId/members/:login': authUnavailable,
  'DELETE /api/v1/teams/:teamId/members/:login': authUnavailable,
  'POST /api/v1/auth/sign-in': authUnavailable,
  'POST /api/v1/auth/passkey/options': authUnavailable,
  'POST /api/v1/auth/passkey/sign-in': authUnavailable,
  'POST /api/v1/auth/sign-out': authUnavailable,
  'GET /api/v1/auth/session': authUnavailable,
  'GET /api/v1/auth/sessions': authUnavailable,
  'DELETE /api/v1/auth/sessions/:id': authUnavailable,
  'POST /api/v1/auth/sessions/revoke-others': authUnavailable,
  'GET /api/v1/auth/mfa': authUnavailable,
  'POST /api/v1/auth/mfa/totp': authUnavailable,
  'POST /api/v1/auth/mfa/totp/confirm': authUnavailable,
  'DELETE /api/v1/auth/mfa/totp': authUnavailable,
  'POST /api/v1/auth/mfa/recovery-codes': authUnavailable,
  'POST /api/v1/auth/mfa/passkeys/options': authUnavailable,
  'POST /api/v1/auth/mfa/passkeys': authUnavailable,
  'PATCH /api/v1/auth/mfa/passkeys/:id': authUnavailable,
  'DELETE /api/v1/auth/mfa/passkeys/:id': authUnavailable,
  'POST /api/v1/auth/verify/options': authUnavailable,
  'POST /api/v1/auth/verify': authUnavailable,
  'GET /api/v1/auth/step-up/actions': authUnavailable,
  'GET /api/v1/auth/step-up/policy': authUnavailable,
  'PUT /api/v1/auth/step-up/policy': authUnavailable,

  // The render-inputs pull carries decrypted tenant secrets and is deliberately
  // absent from the public OpenAPI document. It remains in the private routing
  // surface, so the virtual document used by MCP must deny it explicitly.
  'GET /api/v1/cells/:cellId/render-inputs': secretUnavailable,

  // Imported certificate material: the cell endpoint returns private keys to
  // the trusted materializer, and the import route accepts key material in the
  // request but never returns it. The metadata listing is ordinary management.
  'GET /api/v1/cells/:cellId/certificates': secretUnavailable,
  'POST /api/v1/certificates/import': writeOnlySecretAllowed,
  'GET /api/v1/certificates': reviewedAllowed,

  // Operations whose successful response can contain a persistent generated or
  // previously sealed integration/application secret. They remain available
  // through the management API, but not through an agent-facing tool bridge.
  'POST /api/v1/notifications/channels': secretUnavailable,
  'POST /api/v1/teams/:teamId/notifications/channels': secretUnavailable,
  'POST /api/v1/notifications/channels/:channelId/rotate-secret': secretUnavailable,
  'POST /api/v1/teams/:teamId/notifications/channels/:channelId/rotate-secret': secretUnavailable,
  'POST /api/v1/notifications/channels/:channelId/reveal-secret': secretUnavailable,
  'POST /api/v1/teams/:teamId/notifications/channels/:channelId/reveal-secret': secretUnavailable,
  'POST /api/v1/git-deploy/connections': secretUnavailable,
  'PATCH /api/v1/git-deploy/connections/:connectionId': secretUnavailable,
  'POST /api/v1/git-deploy/github-app/connect': writeOnlySecretAllowed,
  'PUT /api/v1/git-deploy/github-app/:appId/key': writeOnlySecretAllowed,
  'POST /api/v1/cells/:cellId/teams/:teamId/containers': secretUnavailable,
  'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets/:key/reveal':
    secretUnavailable,
  'POST /api/v1/cells/:cellId/teams/:teamId/container-stacks/:stackId/shared-values/:valueId/rotate':
    secretUnavailable,
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/previews/:previewId/link':
    secretUnavailable,
  'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId/link':
    secretUnavailable,

  // Team authorization settings (member container-deploy permission) and the
  // audit log. The audit list endpoint also serves the full CSV/NDJSON export
  // on the same route template, so it is refused as a data export.
  'PATCH /api/v1/teams/:teamId': authzUnavailable,
  'POST /api/v1/audit-events': authzUnavailable,
  'GET /api/v1/audit-events': exportUnavailable,

  // Data archives and backup data flow. A backup archive is a full plane dump;
  // a D1 export produces a whole-database archive and its download link is a
  // bearer capability (the signature is the credential) usable outside the MCP
  // session; destinations and volume
  // policies decide where backup data is copied; triggering a backup produces
  // an archive that leaves the plane through those destinations.
  'POST /api/v1/backups': exportUnavailable,
  'GET /api/v1/backups/:id/download': exportUnavailable,
  'POST /api/v1/backup-destinations': exportUnavailable,
  'PATCH /api/v1/backup-destinations/:id': exportUnavailable,
  'DELETE /api/v1/backup-destinations/:id': exportUnavailable,
  'PUT /api/v1/backups/volumes/policies': exportUnavailable,
  'POST /api/v1/backups/volumes/:volumeId/run': exportUnavailable,
  'POST /api/v1/backups/volumes/:volumeId/backups/:backupId/restore': exportUnavailable,
  'POST /api/v1/backups/volumes/:volumeId/restores/:restoreId/apply': exportUnavailable,
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/export': exportUnavailable,
  'POST /api/v1/cells/:cellId/d1/databases/:databaseId/exports/:opId/download-url':
    exportUnavailable,
  // A Durable Object export packages one object's storage into a zip archive,
  // and its download link is a bearer URL for that archive, same as D1.
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-objects/:className/exports':
    exportUnavailable,
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-objects/:className/exports/:opId/download-url':
    exportUnavailable,
  // The volume backup history presigns a bearer downloadUrl for every DONE
  // row, so the read is an export surface even though no archive bytes cross.
  'GET /api/v1/backups/volumes/:volumeId/history': exportUnavailable,
  // Worker-log export mutations decide where copies of team logs leave the
  // plane; create/patch can also return a generated webhook signing secret
  // once. Destination metadata and delivery-state reads carry no secret and
  // are reviewed below.
  'POST /api/v1/teams/:teamId/log-exports': exportUnavailable,
  'PATCH /api/v1/teams/:teamId/log-exports/:exportId': exportUnavailable,
  'DELETE /api/v1/teams/:teamId/log-exports/:exportId': exportUnavailable,

  // Reviewed backup bookkeeping: history/status reads, schedule/retention
  // settings and removal of history rows or volume policies. None returns
  // archive bytes or secret material (destination secret keys are write-only).
  'GET /api/v1/backups': reviewedAllowed,
  'GET /api/v1/backups/:id': reviewedAllowed,
  'DELETE /api/v1/backups/:id': reviewedAllowed,
  'GET /api/v1/system/settings': authzUnavailable,
  'PUT /api/v1/system/settings': authzUnavailable,
  'GET /api/v1/features': reviewedAllowed,
  'GET /api/v1/extensions/nav': reviewedAllowed,
  'GET /api/v1/teams/:teamId/features': reviewedAllowed,
  'GET /api/v1/teams/:teamId/features/:id/impact': {
    available: false,
    reason:
      'team feature impact previews are part of feature switching, which changes authorization-relevant platform capabilities, so they are not available via MCP',
  },
  'PUT /api/v1/teams/:teamId/features/:id': {
    available: false,
    reason:
      'team feature switches change authorization-relevant platform capabilities and require interactive team-owner governance, so they are not available via MCP',
  },
  'GET /api/v1/system/features/:id/impact': {
    available: false,
    reason:
      'installation feature impact previews are part of feature switching, which can disable MCP itself, so they are not available via MCP',
  },
  'PUT /api/v1/system/features/:id': {
    available: false,
    reason:
      'installation feature switches can disable MCP itself and change authorization-relevant platform capabilities, so they are not available via MCP',
  },
  'GET /api/v1/backups/settings': reviewedAllowed,
  'PUT /api/v1/backups/settings': reviewedAllowed,
  'GET /api/v1/backups/volumes': reviewedAllowed,
  'PUT /api/v1/backups/volumes/:volumeId/backups/:backupId/protection': reviewedAllowed,
  'DELETE /api/v1/backups/volumes/policies': reviewedAllowed,
  'GET /api/v1/backups/volumes/:volumeId/restores': reviewedAllowed,
  'GET /api/v1/backups/volumes/:volumeId/restores/:restoreId': reviewedAllowed,
  'GET /api/v1/backup-destinations': reviewedAllowed,
  'GET /api/v1/teams/:teamId/log-exports': reviewedAllowed,
  'GET /api/v1/teams/:teamId/log-exports/:exportId': reviewedAllowed,

  // Reviewed operations that are ordinary reads or maintenance (including
  // former master-only fallout now covered by resource scopes).
  // `enrollment-info` returns the plane's public verification key only.
  'GET /api/v1/enrollment-info': reviewedAllowed,
  'GET /api/v1/worker-compatibility': reviewedAllowed,
  'GET /api/v1/observability/settings': reviewedAllowed,
  'GET /api/v1/cron/preview': reviewedAllowed,
  'GET /api/v1/metrics/host': reviewedAllowed,
  'GET /api/v1/metrics/alerts': reviewedAllowed,
  // Alert rules are team-scoped thresholds; they hold no secrets and export no data.
  'GET /api/v1/metrics/alert-rules': reviewedAllowed,
  'POST /api/v1/metrics/alert-rules': reviewedAllowed,
  'PATCH /api/v1/metrics/alert-rules/:ruleId': reviewedAllowed,
  'DELETE /api/v1/metrics/alert-rules/:ruleId': reviewedAllowed,
  'POST /api/v1/maintenance/prune': reviewedAllowed,
  // The installation identity is a stable opaque identifier and release
  // version; it carries no credential, secret or tenant data. The handler
  // still gates it to owner/admin principals.
  'GET /api/v1/system/installation': reviewedAllowed,
  // Release advisories are public signed metadata; dismissal is per-actor UI state.
  'GET /api/v1/system/advisories': reviewedAllowed,
  'POST /api/v1/system/advisories/:id/dismiss': reviewedAllowed,
  'DELETE /api/v1/system/advisories/:id/dismiss': reviewedAllowed,
  // The console's updater proxy is not a management operation; these hooks
  // only enforce the installation.* step-up policies before the console calls
  // the privileged updater sidecar.
  'POST /api/v1/system/update/start': {
    available: false,
    reason: 'installation updates run outside the management API through the console updater proxy',
  },
  'POST /api/v1/system/update/channel': {
    available: false,
    reason: 'installation updates run outside the management API through the console updater proxy',
  },
  'POST /api/v1/system/update/edge-mode': {
    available: false,
    reason: 'installation updates run outside the management API through the console updater proxy',
  },
  'POST /api/v1/system/update/scale-zero': {
    available: false,
    reason: 'installation updates run outside the management API through the console updater proxy',
  },
  'POST /api/v1/system/update/extensions/install': {
    available: false,
    reason: 'extension installs run outside the management API through the console updater proxy',
  },
  'POST /api/v1/system/update/extensions/upgrade': {
    available: false,
    reason: 'extension upgrades run outside the management API through the console updater proxy',
  },
  'POST /api/v1/system/update/extensions/remove': {
    available: false,
    reason: 'extension removals run outside the management API through the console updater proxy',
  },

  // Extension configuration is opaque secret material. Writes are write-only
  // and metadata reads never decrypt or return the value.
  'GET /api/v1/system/extensions/:id/config/:key': writeOnlySecretAllowed,
  'PUT /api/v1/system/extensions/:id/config/:key': writeOnlySecretAllowed,
  'DELETE /api/v1/system/extensions/:id/config/:key': writeOnlySecretAllowed,

  // Credential-looking operations reviewed as write-only secret configuration.
  // They neither mint a control-plane credential nor return secret material.
  'GET /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets': writeOnlySecretAllowed,
  'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets': writeOnlySecretAllowed,
  'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets/:key': writeOnlySecretAllowed,
  'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/secrets/:key':
    writeOnlySecretAllowed,
  'GET /api/v1/cells/:cellId/teams/:teamId/secrets-store': writeOnlySecretAllowed,
  'GET /api/v1/cells/:cellId/teams/:teamId/secrets-store/:storeId/:secretName/references':
    writeOnlySecretAllowed,
  'PUT /api/v1/cells/:cellId/teams/:teamId/secrets-store/:storeId/:secretName':
    writeOnlySecretAllowed,
  'DELETE /api/v1/cells/:cellId/teams/:teamId/secrets-store/:storeId/:secretName':
    writeOnlySecretAllowed,
  'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets': writeOnlySecretAllowed,
  'PUT /api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets': writeOnlySecretAllowed,
  'PUT /api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets/:key': writeOnlySecretAllowed,
  'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets/:key': writeOnlySecretAllowed,
  'GET /api/v1/teams/:teamId/edge-security': authUnavailable,
  'PUT /api/v1/teams/:teamId/edge-security': authUnavailable,
  'GET /api/v1/teams/:teamId/cloudflare-tokens': authUnavailable,
  'POST /api/v1/teams/:teamId/cloudflare-tokens': authUnavailable,
  'DELETE /api/v1/teams/:teamId/cloudflare-tokens/:id': authUnavailable,
  'GET /api/v1/teams/:teamId/registry-credentials': writeOnlySecretAllowed,
  'GET /api/v1/teams/:teamId/registry-credentials/:ref': writeOnlySecretAllowed,
  'POST /api/v1/teams/:teamId/registry-credentials': writeOnlySecretAllowed,
  'PATCH /api/v1/teams/:teamId/registry-credentials/:ref': writeOnlySecretAllowed,
  'DELETE /api/v1/teams/:teamId/registry-credentials/:ref': writeOnlySecretAllowed,
  'GET /api/v1/teams/:teamId/mtls-certificates': writeOnlySecretAllowed,
  'GET /api/v1/teams/:teamId/mtls-certificates/:certificateId': writeOnlySecretAllowed,
  'POST /api/v1/teams/:teamId/mtls-certificates': writeOnlySecretAllowed,
  'PUT /api/v1/teams/:teamId/mtls-certificates/:certificateId': writeOnlySecretAllowed,
  'DELETE /api/v1/teams/:teamId/mtls-certificates/:certificateId': writeOnlySecretAllowed,
  'PUT /api/v1/cells/:cellId/hyperdrive/:hyperdriveId/credential': writeOnlySecretAllowed,
  'PUT /api/v1/cells/:cellId/pg/:pgId/credential': writeOnlySecretAllowed,
}

/** Substrings that mark a credential, authentication, authorization or data
 * export-looking route family. Matched against every segment (path parameter
 * names included) so a new route under such a family cannot ship without a
 * reviewed decision. */
const SENSITIVE_SEGMENT_SUBSTRINGS = [
  'auth',
  'api-keys',
  'members',
  'oauth',
  'mcp',
  'session',
  'login',
  'mfa',
  'passkey',
  'sso',
  'saml',
  'oidc',
  'grant',
  'rotate',
  'reveal',
  'enroll',
  'bootstrap',
  'backup',
  'download',
  'export',
  'token',
  'secret',
  'credential',
  'password',
  'invit', // invite, invitation
] as const

/** A conservative path heuristic used by the OpenAPI unit test. It cannot know
 * what a future response contains; its job is to force an explicit review
 * decision whenever a credential/auth-looking route family changes. The test
 * additionally requires a decision for every master-only and every
 * OpenAPI-excluded route (see `requiresExplicitMcpDecisionForOperation`). */
export function requiresExplicitMcpDecision(path: string): boolean {
  if (path === '/api/v1/cells/:cellId/render-inputs') return true
  return path
    .split('/')
    .filter(Boolean)
    .some((raw) => {
      const isParam = raw.startsWith(':')
      const segment = (isParam ? raw.slice(1) : raw).toLowerCase()
      if (SENSITIVE_SEGMENT_SUBSTRINGS.some((needle) => segment.includes(needle))) return true
      // Static segments naming key material (`api-keys`, `signing-key`, ...).
      // Parameter names such as `:key` (an env var name) are not key material.
      return !isParam && /keys?$/.test(segment)
    })
}

/** Default-on guard: an operation needs an explicit decision when it is
 * master-only, deliberately excluded from the public OpenAPI document, or its
 * path matches the sensitive-segment heuristic. */
export function requiresExplicitMcpDecisionForOperation(operation: {
  path: string
  scopeCheck?: unknown
  excluded?: boolean
}): boolean {
  return (
    operation.excluded === true ||
    operation.scopeCheck === 'master-only' ||
    requiresExplicitMcpDecision(operation.path)
  )
}

/** Operations in a runtime (`includeExcluded`) OpenAPI document that need an
 * explicit `x-mcp` decision but carry none. The OpenAPI unit test requires this
 * to be empty, so a new master-only, excluded or sensitive-looking route
 * cannot ship without a reviewed MCP decision. */
export function missingMcpDecisions(document: OpenApiDocument): string[] {
  const missing: string[] = []
  for (const [openApiPath, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      const op = operation as Record<string, unknown>
      const template = documentTemplate(openApiPath)
      const needsDecision = requiresExplicitMcpDecisionForOperation({
        path: template,
        scopeCheck: op['x-openflare-scope-check'],
        excluded: op[OPENAPI_EXCLUDED_EXTENSION] === true,
      })
      if (needsDecision && typeof op['x-mcp'] !== 'boolean')
        missing.push(mcpOperationKey(method.toUpperCase(), template))
    }
  }
  return missing.sort()
}

export function mcpOperationDecision(
  method: string,
  path: string
): McpOperationDecision | undefined {
  return MCP_OPERATION_DECISIONS[`${method} ${path}`]
}

interface HonoRouteRecord {
  method: string
  path: string
}

export interface ResolvedManagementRoute {
  method: string
  path: string
}

function decodedSegments(path: string): string[] | null {
  if (!path.startsWith('/')) return null
  const raw = path.slice(1).split('/')
  if (raw.some((segment) => segment.length === 0)) return null
  const decoded: string[] = []
  for (const segment of raw) {
    try {
      decoded.push(decodeURIComponent(segment))
    } catch {
      // ignore: a malformed percent-encoding makes the path unmatched
      return null
    }
  }
  return decoded
}

/**
 * Resolve a concrete canonical path to the Hono route template that will serve
 * it. Segments are percent-decoded individually because Hono does the same
 * before matching; `%2F` therefore remains inside one parameter instead of
 * becoming a path separator. Registration order is significant in Hono and is
 * preserved here (for example static backups routes registered before `/:id`).
 */
export function resolveManagementRoute(
  routes: readonly HonoRouteRecord[],
  method: string,
  path: string
): ResolvedManagementRoute | null {
  const concrete = decodedSegments(path)
  if (!concrete) return null
  for (const route of routes) {
    if (route.method !== method || !route.path.startsWith('/api/v1/')) continue
    if (route.path.includes('*')) continue
    const template = route.path.slice(1).split('/')
    if (template.length !== concrete.length) continue
    let matches = true
    for (let index = 0; index < template.length; index += 1) {
      const part = template[index]!
      if (part.startsWith(':')) continue
      if (part !== concrete[index]) {
        matches = false
        break
      }
    }
    if (matches) return { method, path: route.path }
  }
  return null
}

export interface McpAccessPolicy {
  routes: ResolvedManagementRoute[]
  /** Every operation present in the runtime document. A dispatchable route
   * missing from it is refused (fail closed). */
  knownOperations: ReadonlySet<string>
  deniedOperations: ReadonlySet<string>
}

/** Whether a generated operation object is refused via MCP: an explicit
 * `x-mcp: false`, or an OpenAPI-excluded operation lacking an explicit
 * `x-mcp: true` (excluded routes are internal surfaces; fail closed). */
export function isOpenApiOperationMcpDenied(operation: Record<string, unknown>): boolean {
  if (operation['x-mcp'] === false) return true
  return operation[OPENAPI_EXCLUDED_EXTENSION] === true && operation['x-mcp'] !== true
}

/** Build runtime MCP access state from a generated OpenAPI document. The
 * server passes a virtual document that includes deliberately undocumented
 * internal `/api/v1` routes; the public committed document omits those. */
export function mcpAccessPolicyFromOpenApi(
  adminApp: Hono,
  document: OpenApiDocument
): McpAccessPolicy {
  const routes = ((adminApp as unknown as { routes?: HonoRouteRecord[] }).routes ?? [])
    .filter(
      (route) =>
        ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(route.method) &&
        route.path.startsWith('/api/v1/') &&
        !route.path.includes('*')
    )
    .map((route) => ({ method: route.method, path: route.path }))
  const known = new Set<string>()
  const denied = new Set<string>()
  for (const [openApiPath, item] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      const key = mcpOperationKey(method.toUpperCase(), documentTemplate(openApiPath))
      known.add(key)
      if (isOpenApiOperationMcpDenied(operation as Record<string, unknown>)) denied.add(key)
    }
  }
  return { routes, knownOperations: known, deniedOperations: denied }
}

export function isMcpOperationDenied(
  policy: McpAccessPolicy,
  method: string,
  template: string
): boolean {
  const key = mcpOperationKey(method, template)
  return policy.deniedOperations.has(key) || !policy.knownOperations.has(key)
}

const withOperations = (
  catalog: ManagementCatalog,
  operations: CatalogOperation[]
): ManagementCatalog => {
  const paths: ManagementCatalog['paths'] = {}
  for (const operation of operations) {
    ;(paths[operation.path] ??= {})[operation.method.toLowerCase()] = operation
  }
  return { ...catalog, operations, paths }
}

const templateShape = (template: string): string[] =>
  template
    .split('/')
    .filter(Boolean)
    .map((segment) => (segment.startsWith(':') ? ':' : segment))

const hasApiKeyScope = (scopes: readonly string[], scope: string): boolean =>
  scopes.includes('*') || scopes.includes(scope)

/** Scopes whose stored asynchronous operations can be polled through the
 * unified op endpoint. This intentionally stays conservative for unknown
 * future kinds; the endpoint itself remains authoritative per row. */
const OP_LOOKUP_SCOPES = new Set([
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
  'workers:write',
  'browser-run:write',
  'teams:write',
  'cells:read',
  'cells:write',
  'backups:write',
  'vectorize:write',
])

function apiKeyCanUse(operation: CatalogOperation, scopes: readonly string[]): boolean {
  const requirement = staticScopeRequirement(operation.method, templateShape(operation.path))
  switch (requirement.type) {
    case 'open':
      return true
    case 'anyOf':
      return requirement.scopes.some((scope) => hasApiKeyScope(scopes, scope))
    case 'deferred':
      return requirement.admission.some((scope) => hasApiKeyScope(scopes, scope))
    case 'op-lookup':
      return scopes.includes('*') || scopes.some((scope) => OP_LOOKUP_SCOPES.has(scope))
    default:
      return false
  }
}

interface MemberGrant {
  team_id: string
  role: string
  allow_member_container_deploy: boolean
}

function memberCanUse(operation: CatalogOperation, grants: readonly MemberGrant[]): boolean {
  const read = operation.method === 'GET'
  const path = operation.path
  const anyGrant = grants.length > 0
  const deployer = grants.some((grant) => canDeployWithTeamRole(grant.role))
  const containerDeployer = grants.some(
    (grant) => canDeployWithTeamRole(grant.role) && grant.allow_member_container_deploy === true
  )

  if (
    read &&
    [
      '/api/v1/identity',
      '/api/v1/identity/workers',
      '/api/v1/openapi.json',
      '/api/v1/metrics/alerts',
      '/api/v1/notifications/event-types',
    ].includes(path)
  )
    return true
  if (read && path === '/api/v1/teams/:teamId/usage') return anyGrant
  if (path.startsWith('/api/v1/teams/:teamId/projects')) return read ? anyGrant : deployer
  if (path.startsWith('/api/v1/teams/:teamId/notifications')) return read ? anyGrant : deployer
  // App GitHub source discovery is a write-authorized GET (see members.ts).
  if (path.startsWith('/api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations'))
    return containerDeployer
  if (
    path.startsWith('/api/v1/cells/:cellId/teams/:teamId/containers') ||
    path.startsWith('/api/v1/teams/:teamId/registry-credentials')
  )
    return read ? anyGrant : containerDeployer
  if (read && path === '/api/v1/cells/:cellId/logs') return anyGrant

  const workerPrefix = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/'
  if (!path.startsWith(workerPrefix)) return false
  const action = path.slice(workerPrefix.length)
  if (
    read &&
    [
      'metrics',
      'usage/series',
      'deployment-state',
      'limits',
      'versions/:versionId/source',
    ].includes(action)
  )
    return anyGrant
  if (operation.method === 'POST' && ['deploy-source', 'cron/run'].includes(action)) return deployer
  return false
}

const workerTokenOperation = (operation: CatalogOperation, scopes: readonly string[]): boolean => {
  const path = operation.path
  const workerBase = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
  if (operation.method === 'GET' && path === '/api/v1/cells/:cellId/logs')
    return scopes.includes('logs:read')
  if (
    operation.method === 'GET' &&
    [`${workerBase}/metrics`, `${workerBase}/usage/series`].includes(path)
  )
    return scopes.includes('metrics:read')
  if (operation.method === 'GET' && path === `${workerBase}/deployment-state`)
    return scopes.includes('code:deploy')
  if (operation.method === 'POST' && path === `${workerBase}/deploy-source`)
    return scopes.includes('code:deploy')
  return false
}

export interface CatalogPrincipal {
  type: 'admin' | 'api-key' | 'member' | 'worker-token'
  id: string
  credentialFingerprint: string
}

interface CatalogFilterDeps {
  pool: {
    query: (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
  }
}

/**
 * Reduce the catalog to operations this delegated principal class may use.
 * The management API remains the authoritative enforcer; this filter is a
 * prompt-injection and confusion reduction layer. Team/resource-specific
 * member grants cannot be represented exactly in a template catalog, so those
 * entries are included only when the member holds a grant that could satisfy
 * the route class for at least one team.
 */
export async function filterManagementCatalogForPrincipal(
  catalog: ManagementCatalog,
  principal: CatalogPrincipal,
  deps: CatalogFilterDeps,
  policy: McpAccessPolicy
): Promise<ManagementCatalog> {
  const available = catalog.operations.filter(
    (operation) => !isMcpOperationDenied(policy, operation.method, operation.path)
  )
  if (principal.type === 'admin') return withOperations(catalog, available)

  if (principal.type === 'api-key') {
    const result = await deps.pool.query(
      `select scopes from plane_api_keys
       where token_hash=$1 and revoked_at is null and (expires_at is null or expires_at>now())`,
      [principal.credentialFingerprint]
    )
    const scopes = Array.isArray(result.rows[0]?.scopes) ? (result.rows[0]!.scopes as string[]) : []
    return withOperations(
      catalog,
      available.filter((operation) => apiKeyCanUse(operation, scopes))
    )
  }

  if (principal.type === 'member') {
    const result = await deps.pool.query(
      `select m.team_id,m.role,t.allow_member_container_deploy
         from plane_team_members m join plane_teams t using(team_id)
        where m.login=$1`,
      [principal.id]
    )
    const grants = result.rows.map((row) => ({
      team_id: String(row.team_id),
      role: String(row.role),
      allow_member_container_deploy: row.allow_member_container_deploy === true,
    }))
    return withOperations(
      catalog,
      available.filter((operation) => memberCanUse(operation, grants))
    )
  }

  const result = await deps.pool.query(
    `select scopes from plane_worker_tokens
      where token_hash=$1 and revoked_at is null and expires_at>now()`,
    [principal.credentialFingerprint]
  )
  const scopes = Array.isArray(result.rows[0]?.scopes) ? (result.rows[0]!.scopes as string[]) : []
  return withOperations(
    catalog,
    available.filter((operation) => workerTokenOperation(operation, scopes))
  )
}
