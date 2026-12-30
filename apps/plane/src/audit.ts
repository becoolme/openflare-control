/**
 * Platform-wide audit log (docs/security/audit-log.md).
 *
 * One row per security-relevant event in `plane_audit_events`: who (principal
 * kind + non-secret id), what (dotted action, resource), where (team, source
 * IP), how it ended (success / denied / failed) and a small sanitized
 * `details` object. Two writers exist:
 *
 * - `recordAudit(c, event, db?)` — handlers call it, passing their
 *   transaction client so the event commits atomically with the mutation.
 * - `auditMiddleware` — records every management mutation, every 403, every
 *   credential-use failure and a few sensitive reads that the handler did not
 *   record itself. Its action names derive from the route template.
 *
 * Secret values never reach the table: request bodies are never read, and
 * every `details` object passes `sanitizeDetails`.
 */
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import type { Context, MiddlewareHandler } from 'hono'
import { matchedRoutes } from 'hono/route'
import type { Pool } from 'pg'
import { looksLikeCredential, REDACTED, sanitizeJson } from './redaction.js'
import {
  inboundParentRequestId,
  logPlaneEvent,
  mergeObservabilityContext,
  newRequestId,
} from './observability.js'

export const AUDIT_ACTOR_KINDS = [
  'admin',
  'api_key',
  'member_key',
  'mcp',
  'member',
  'worker_token',
  'cell',
  'git_runner',
  'system',
  'deploy_hook',
  'r2_token',
  'extension',
] as const
export type AuditActorKind = (typeof AUDIT_ACTOR_KINDS)[number]
export const AUDIT_OUTCOMES = ['success', 'denied', 'failed'] as const
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number]

export interface AuditActor {
  kind: AuditActorKind
  id: string
}

export interface AuditEvent {
  actorKind: AuditActorKind
  actorId: string
  teamId?: string | null
  action: string
  resourceKind?: string
  resourceId?: string
  outcome?: AuditOutcome
  requestId?: string | null
  sourceIp?: string | null
  details?: Record<string, unknown>
}

/** What a handler knows that the middleware cannot see (ids minted inside
 * the handler, names that arrive in the body). Merged into the middleware's
 * event; never used when the handler records the event itself. */
export interface AuditHint {
  action?: string
  teamId?: string | null
  resourceKind?: string
  resourceId?: string
  actor?: AuditActor
  details?: Record<string, unknown>
  /** Count a denied request against the credential-failure budget, like a
   * 401: for refusals any holder of a credential can trigger at will. */
  budgeted?: boolean
}

/** Set by MCP `execute` on its in-process management calls (`app.request`'s
 * env argument) so the event names the MCP client rather than only the
 * delegated credential, and carries the MCP caller's address. */
export interface AuditVia {
  kind: 'mcp'
  clientId: string
  principal: string
  ip?: string
}

declare module 'hono' {
  interface ContextVariableMap {
    auditActor?: AuditActor
    auditHint?: AuditHint
    auditRecorded?: boolean
    /** The handler wrote every audit row for this request itself (sign-in),
        including failures; the middleware records nothing. */
    auditHandled?: boolean
    auditPool?: Pool
    auditTrustProxy?: boolean
    requestId?: string
    parentRequestId?: string
  }
}

interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<unknown>
}

// ------------------------------------------------------------------ details

const AUDIT_LIMITS = { maxString: 256, maxDepth: 4, maxEntries: 50 }
const MAX_DETAILS_BYTES = 4096
export { REDACTED }

/** A credential-shaped string (any pattern of the shared redaction layer:
 * OpenFlare/GitHub tokens, JWTs, Bearer/Basic, URL userinfo, PEM keys, AWS
 * key ids, `password=` pairs) is dropped whole, not masked in place. */
const dropCredentialStrings = (text: string): string =>
  looksLikeCredential(text) ? REDACTED : text

/** Bounded, secret-free copy of `details`, built on the shared walker in
 * redaction.ts. Keys that name credentials and strings shaped like
 * credentials are replaced by `[redacted]`; strings are truncated, nesting
 * and fan-out are capped and the whole object is limited to 4 KiB (beyond
 * that only `{ truncated: true }` survives). */
export function sanitizeDetails(details: unknown): Record<string, unknown> {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {}
  const clean = sanitizeJson(details, {
    ...AUDIT_LIMITS,
    redactString: dropCredentialStrings,
  }) as Record<string, unknown>
  if (JSON.stringify(clean).length > MAX_DETAILS_BYTES) return { truncated: true }
  return clean
}

// ------------------------------------------------------------------- writer

const clip = (value: string | null | undefined, max = 200): string | null =>
  value === null || value === undefined ? null : value.slice(0, max)

/** Insert one event. Independent of Hono so non-request writers (retention,
 * schedulers) can use it too. */
export async function insertAuditEvent(db: Queryable, event: AuditEvent): Promise<void> {
  await db.query(
    `insert into plane_audit_events
       (actor_kind, actor_id, team_id, action, resource_kind, resource_id, outcome,
        request_id, source_ip, details)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      event.actorKind,
      clip(event.actorId) ?? '',
      clip(event.teamId ?? null, 64),
      clip(event.action, 120),
      clip(event.resourceKind ?? '', 120),
      clip(event.resourceId ?? '', 300),
      event.outcome ?? 'success',
      clip(event.requestId ?? null, 128),
      clip(event.sourceIp ?? null, 64),
      JSON.stringify(sanitizeDetails(event.details ?? {})),
    ]
  )
}

// ---------------------------------------------------------- request context

export function requestIdOf(c: Context): string {
  const existing = c.get('requestId')
  if (existing) return existing
  const id = newRequestId()
  const parentRequestId = inboundParentRequestId(c)
  c.set('requestId', id)
  if (parentRequestId) c.set('parentRequestId', parentRequestId)
  mergeObservabilityContext({ requestId: id, parentRequestId })
  return id
}

export function parentRequestIdOf(c: Context): string | undefined {
  return c.get('parentRequestId') ?? inboundParentRequestId(c)
}

function unbracket(ip: string): string {
  return ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip
}

/** Caller address. `X-Forwarded-For` (first hop) is honored only when the
 * operator declared a trusted proxy in front of the plane — otherwise any
 * client could forge it. */
export function requestIp(
  c: Context,
  trustProxy = c.get('auditTrustProxy') === true
): string | null {
  const via = auditViaOf(c)
  if (via?.ip && isIP(via.ip)) return via.ip
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',', 1)[0]?.trim()
    if (forwarded && isIP(unbracket(forwarded))) return unbracket(forwarded)
  }
  const environment = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
  return environment?.incoming?.socket?.remoteAddress ?? null
}

function auditViaOf(c: Context): AuditVia | undefined {
  const via = (c.env as { auditVia?: AuditVia } | undefined)?.auditVia
  return via && via.kind === 'mcp' ? via : undefined
}

/** Whether this is an MCP `execute` call into the management app. The marker
 * travels in the in-process env argument, which no HTTP client can set. */
export function viaMcp(c: Context): boolean {
  return auditViaOf(c) !== undefined
}

/** Who is acting: the authorizer's verdict, then the authenticated context
 * variables, then (for rejected credentials) the credential's shape. Never
 * the credential itself. */
export function resolveAuditActor(c: Context): AuditActor & { claimed?: boolean } {
  const via = auditViaOf(c)
  if (via) return { kind: 'mcp', id: via.clientId }
  const set = c.get('auditActor')
  if (set) return set
  const apiKey = c.get('apiKey')
  if (apiKey?.id) {
    return apiKey.extensionId
      ? { kind: 'extension', id: apiKey.extensionId }
      : { kind: 'api_key', id: apiKey.id }
  }
  const member = c.get('member') as { login?: string } | undefined
  if (member?.login) return { kind: 'member', id: member.login }
  const workerToken = c.get('workerToken') as { id?: string } | undefined
  if (workerToken?.id) return { kind: 'worker_token', id: String(workerToken.id) }
  return { ...claimedActor(c.req.header('authorization') ?? ''), claimed: true }
}

function claimedActor(header: string): AuditActor {
  if (header.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
    const login = decoded.match(/^([a-z][a-z0-9_-]{0,62}):/)?.[1]
    return { kind: 'member', id: login ?? '' }
  }
  if (header.startsWith('Session ')) return { kind: 'member', id: '' }
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (token.startsWith('ofk_')) return { kind: 'api_key', id: '' }
  if (token.startsWith('ofp_')) return { kind: 'member_key', id: '' }
  if (token.startsWith('ofm_')) return { kind: 'member', id: '' }
  if (token.startsWith('ofw_')) return { kind: 'worker_token', id: '' }
  if (token) return { kind: 'admin', id: '' }
  return { kind: 'system', id: 'anonymous' }
}

/** Attach handler-side knowledge to the middleware's event. */
export function auditHint(c: Context, hint: AuditHint): void {
  const prev = c.get('auditHint') ?? {}
  c.set('auditHint', { ...prev, ...hint, details: { ...prev.details, ...hint.details } })
}

/**
 * Record one event for this request. Pass the handler's transaction client as
 * `db` so the event commits (or rolls back) with the mutation; the middleware
 * then does not record a second event for the request.
 */
export async function recordAudit(
  c: Context,
  event: {
    action: string
    teamId?: string | null
    resourceKind?: string
    resourceId?: string
    outcome?: AuditOutcome
    details?: Record<string, unknown>
    actor?: AuditActor
  },
  db?: Queryable
): Promise<void> {
  const target = db ?? c.get('auditPool')
  if (!target) throw new Error('recordAudit: no database handle for this request')
  const actor = event.actor ?? resolveAuditActor(c)
  const via = auditViaOf(c)
  await insertAuditEvent(target, {
    actorKind: actor.kind,
    actorId: actor.id,
    teamId: event.teamId ?? null,
    action: event.action,
    resourceKind: event.resourceKind,
    resourceId: event.resourceId,
    outcome: event.outcome ?? 'success',
    requestId: requestIdOf(c),
    sourceIp: requestIp(c),
    details: via ? { ...event.details, via: via.principal } : event.details,
  })
  if ((event.outcome ?? 'success') === 'success') c.set('auditRecorded', true)
}

// ---------------------------------------------------------- action naming

/** Explicit names where the template-derived one would be vague. */
const ACTION_OVERRIDES: Record<string, string> = {
  'POST /api/v1/cells/:cellId/token': 'cell.token.rotate',
  'POST /api/v1/cells/:cellId/upgrade': 'cell.upgrade',
  'DELETE /api/v1/api-keys/:id': 'api_key.revoke',
  'POST /api/v1/cli-auth/requests/:id/approve': 'cli_auth.approve',
  'DELETE /api/v1/members/:login': 'member.revoke',
  'PUT /api/v1/teams/:teamId/members/:login': 'team.member.grant',
  'DELETE /api/v1/teams/:teamId/members/:login': 'team.member.revoke',
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames': 'worker.hostname.claim',
  'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames/:hostname':
    'worker.hostname.release',
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/activate':
    'worker.activate',
  'POST /api/v1/cells/:cellId/workers': 'worker.create',
  'PATCH /api/v1/workers/:workerId/labels': 'worker.labels.updated',
  'GET /api/v1/backups/:id/download': 'backup.download',
  'PUT /api/v1/system/settings': 'system.settings.update',
  'PUT /api/v1/backups/settings': 'backup.settings.set',
  'PUT /api/v1/backups/volumes/policies': 'backup.volume_policy.set',
  'DELETE /api/v1/backups/volumes/policies': 'backup.volume_policy.delete',
  'POST /api/v1/backups/volumes/:volumeId/run': 'backup.volume.run',
  'POST /api/v1/backups/volumes/:volumeId/backups/:backupId/restore':
    'backup.volume_restore.prepare',
  'POST /api/v1/backups/volumes/:volumeId/restores/:restoreId/apply': 'backup.volume_restore.apply',
  'GET /api/v1/backups/volumes/:volumeId/history': 'backup.volume.history',
  'GET /api/v1/identity': 'member.login',
  'PUT /api/v1/auth/step-up/policy': 'auth.policy.updated',
  'POST /api/v1/auth/mfa/totp': 'auth.mfa.enrollment_started',
  'POST /api/v1/auth/mfa/totp/confirm': 'auth.mfa.enrolled',
  'DELETE /api/v1/auth/mfa/totp': 'auth.mfa.removed',
  'POST /api/v1/auth/mfa/recovery-codes': 'auth.recovery_codes.regenerated',
  'POST /api/v1/auth/mfa/passkeys/options': 'auth.mfa.enrollment_started',
  'POST /api/v1/auth/mfa/passkeys': 'auth.mfa.enrolled',
  'PATCH /api/v1/auth/mfa/passkeys/:id': 'auth.mfa.renamed',
  'DELETE /api/v1/auth/mfa/passkeys/:id': 'auth.mfa.removed',
  'DELETE /api/v1/members/:login/mfa': 'auth.mfa.reset',
  'POST /api/v1/users': 'user.create',
  'PATCH /api/v1/users/:login': 'user.update',
  'POST /api/v1/users/:login/rename': 'user.rename',
  'POST /api/v1/users/:login/password-reset-link': 'user.password_reset_link',
  'POST /api/v1/invites': 'invite.create',
  'DELETE /api/v1/invites/:id': 'invite.revoke',
  'POST /api/v1/auth/invites/accept': 'invite.accept',
  'POST /api/v1/auth/password': 'auth.password.changed',
  'PATCH /api/v1/auth/profile': 'user.profile.update',
  'POST /api/v1/maintenance/prune': 'retention.prune',
  'POST /api/internal/git-deploy/jobs/:jobId/deploy': 'git_deploy.deploy',
  'POST /api/internal/git-deploy/jobs/:jobId/complete': 'git_deploy.complete',
  'POST /api/internal/git-deploy/jobs/:jobId/fail': 'git_deploy.fail',
  'POST /api/internal/git-deploy/installations/:installationId/token':
    'git_deploy.installation_token',
  'POST /api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments/:deploymentId/cancel':
    'container.build.cancel',
  'POST /api/internal/image-builds/jobs/:buildId/complete': 'container.build.complete',
  'POST /api/internal/image-builds/jobs/:buildId/fail': 'container.build.fail',
  'POST /api/internal/extensions/register': 'extension.register',
  'DELETE /api/v1/system/extensions/:id': 'extension.deregister',
  'POST /api/v1/system/extensions/:id/credentials': 'extension.credential.create',
  'DELETE /api/v1/system/extensions/:id/credentials/:credentialId': 'extension.credential.revoke',
  'PUT /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/binding':
    'container.git.bind',
  'DELETE /api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/binding':
    'git_deploy.unbind',
  'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/binding':
    'container.git.disable',
}

/** Mutating routes that are data-plane traffic or read-only POSTs. They are
 * still audited when denied (403) or on credential failure (401). */
const SKIPPED_MUTATIONS = new Set([
  'POST /api/v1/cron/preview',
  'POST /api/v1/cells/:cellId/analytics/query',
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-object-classes/migrations/preview',
  'PUT /api/v1/cells/:cellId/bundles/:digest',
  'PUT /api/v1/cells/:cellId/teams/:teamId/assets/manifests/:digest',
  'PUT /api/v1/cells/:cellId/teams/:teamId/assets/objects/:digest',
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/assets/manifests',
  'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/assets/objects',
  'POST /api/v1/cells/:cellId/queues/:queueId/messages',
  'POST /api/v1/cells/:cellId/queues/:queueId/messages/pull',
  'POST /api/v1/cells/:cellId/queues/:queueId/messages/ack',
  // The audit endpoints record their own events.
  'POST /api/v1/audit-events',
  // Heartbeats are high-volume health plumbing. Registration, credential
  // administration and denied heartbeat attempts remain audited.
  'POST /api/internal/extensions/heartbeat',
  // Unauthenticated CLI registration: anyone may record a pending request,
  // and it grants nothing. The approval that uses it is audited.
  'POST /api/v1/cli-auth/requests',
  // Issues a WebAuthn challenge; the verification that answers it is audited.
  'POST /api/v1/auth/verify/options',
  // Issues a usernameless WebAuthn challenge before any principal exists;
  // the passwordless sign-in that answers it is audited.
  'POST /api/v1/auth/passkey/options',
])

/** Reads that are themselves security-relevant. */
// Volume backup history hands out presigned download URLs.
const AUDITED_READS = new Set([
  'GET /api/v1/backups/:id/download',
  'GET /api/v1/backups/volumes/:volumeId/history',
])

/** Runner callbacks worth an event; the rest (heartbeat, logs, artifacts)
 * are high-volume plumbing. */
const AUDITED_RUNNER_ROUTES = new Set([
  'POST /api/internal/git-deploy/jobs/:jobId/deploy',
  'POST /api/internal/git-deploy/jobs/:jobId/complete',
  'POST /api/internal/git-deploy/jobs/:jobId/fail',
  'POST /api/internal/git-deploy/installations/:installationId/token',
  'POST /api/internal/image-builds/jobs/:buildId/complete',
  'POST /api/internal/image-builds/jobs/:buildId/fail',
])

const NO_SINGULAR = new Set(['kv', 'd1', 'r2', 'k2', 'pg', 'analytics', 'status', 'cache'])

function singular(segment: string): string {
  const name = segment.replaceAll('-', '_')
  if (NO_SINGULAR.has(name)) return name
  if (name.endsWith('ies')) return name.slice(0, -3) + 'y'
  if (name.endsWith('sses')) return name.slice(0, -2)
  if (name.endsWith('s') && !name.endsWith('ss')) return name.slice(0, -1)
  return name
}

const METHOD_VERB: Record<string, string> = {
  POST: 'create',
  PUT: 'set',
  PATCH: 'update',
  DELETE: 'delete',
  GET: 'read',
  HEAD: 'read',
}

export interface DerivedAction {
  action: string
  resourceKind: string
  /** Template parameter name → concrete value. */
  params: Record<string, string>
}

/**
 * `METHOD /template` → dotted action. Cell/team scaffolding is dropped
 * (`/cells/:c/teams/:t/workers/:n/secrets/:k` → `worker.secret`), a trailing
 * non-plural literal on a POST is the verb (`…/deploy` → `worker.deploy`),
 * otherwise the HTTP method names it (`create`/`set`/`update`/`delete`).
 */
export function deriveAuditAction(method: string, template: string, path: string): DerivedAction {
  const shape = template.split('/').filter(Boolean)
  const values = path.split('/').filter(Boolean)
  const params: Record<string, string> = {}
  shape.forEach((segment, i) => {
    if (segment.startsWith(':')) {
      const name = segment.slice(1).replace(/\{.*$/, '')
      try {
        params[name] = decodeURIComponent(values[i] ?? '')
      } catch {
        params[name] = values[i] ?? ''
      }
    }
  })
  let rest = shape
  if (rest[0] === 'api' && (rest[1] === 'v1' || rest[1] === 'internal')) rest = rest.slice(2)
  let scaffold = ''
  for (const kind of ['cells', 'teams']) {
    if (rest[0] === kind && rest[1]?.startsWith(':') && rest.length > 2) {
      scaffold = singular(kind)
      rest = rest.slice(2)
    }
  }
  const literals = rest.filter((s) => !s.startsWith(':'))
  const last = rest[rest.length - 1] ?? ''
  let verb = METHOD_VERB[method] ?? method.toLowerCase()
  let nouns = literals
  if (
    method === 'POST' &&
    last &&
    !last.startsWith(':') &&
    literals.length > 0 &&
    !(last.endsWith('s') && !last.endsWith('ss'))
  ) {
    verb = last.replaceAll('-', '_')
    nouns = literals.slice(0, -1)
  }
  const kind = nouns.map(singular).join('.') || scaffold || 'api'
  const override = ACTION_OVERRIDES[`${method} ${template}`]
  return { action: override ?? `${kind}.${verb}`, resourceKind: kind, params }
}

function resourceIdOf(params: Record<string, string>): string {
  return (
    Object.entries(params)
      // `secret` is a credential path segment (deploy-hook secret URLs), never
      // an identifier to persist into the audit log.
      .filter(([name]) => name !== 'teamId' && name !== 'secret')
      .map(([, value]) => value)
      .join('/')
  )
}

// --------------------------------------------------------------- middleware

/** Process-wide cap on credential-failure events so a brute-force or a
 * misconfigured client cannot flood the table. */
export class FailureBudget {
  private windowStart = 0
  private used = 0
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly label = 'credential-failure'
  ) {}
  take(now = Date.now()): boolean {
    if (now - this.windowStart >= this.windowMs) {
      if (this.used > this.limit)
        console.warn(
          `[openflare-plane] audit: ${this.used - this.limit} ${this.label} events suppressed`
        )
      this.windowStart = now
      this.used = 0
    }
    this.used += 1
    return this.used <= this.limit
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

/** Identify the rejected credential's owner by hash (a revoked key, an
 * expired worker token…) without ever storing the credential. */
async function failedCredentialActor(
  pool: Pool,
  header: string
): Promise<{ actor: AuditActor; reason: string }> {
  const claimed = claimedActor(header)
  const session = header.startsWith('Session ') ? header.slice(8).trim() : ''
  if (/^ofs_[0-9a-f]{64}$/.test(session)) {
    const {
      rows: [owner],
    } = await pool.query(
      'select principal_kind, login from plane_console_sessions where id_hash=$1',
      [sha256(session)]
    )
    if (owner)
      return {
        actor:
          owner.principal_kind === 'admin'
            ? { kind: 'admin', id: owner.login === 'admin' ? 'master' : String(owner.login) }
            : { kind: 'member', id: String(owner.login) },
        reason: 'session_expired_or_revoked',
      }
    return { actor: { kind: 'system', id: 'anonymous' }, reason: 'unknown_session' }
  }
  const token = header.startsWith('Bearer ')
    ? header.slice(7).trim()
    : header.startsWith('Basic ')
      ? (Buffer.from(header.slice(6), 'base64').toString('utf8').split(':')[1] ?? '')
      : ''
  let found: Record<string, unknown> | undefined
  if (/^ofk_[0-9a-f]{48}$/.test(token)) {
    ;({
      rows: [found],
    } = await pool.query('select id, extension_id from plane_api_keys where token_hash=$1', [
      sha256(token),
    ]))
    if (found) {
      const extensionId = found.extension_id == null ? null : String(found.extension_id)
      return {
        actor: extensionId
          ? { kind: 'extension', id: extensionId }
          : { kind: 'api_key', id: String(found.id) },
        reason: 'revoked_or_expired',
      }
    }
  } else if (/^ofp_[0-9a-f]{48}$/.test(token)) {
    ;({
      rows: [found],
    } = await pool.query('select id from plane_member_api_keys where token_hash=$1', [
      sha256(token),
    ]))
    if (found)
      return { actor: { kind: 'member_key', id: String(found.id) }, reason: 'revoked_or_expired' }
  } else if (/^ofm_[0-9a-f]{64}$/.test(token)) {
    ;({
      rows: [found],
    } = await pool.query('select login from plane_members where credential_hash=$1', [
      sha256(token),
    ]))
    if (found)
      return {
        actor: { kind: 'member', id: String(found.login) },
        reason: claimed.id && claimed.id !== found.login ? 'login_mismatch' : 'revoked',
      }
  } else if (/^ofw_[0-9a-f]{64}$/.test(token)) {
    ;({
      rows: [found],
    } = await pool.query('select id from plane_worker_tokens where token_hash=$1', [sha256(token)]))
    if (found)
      return {
        actor: { kind: 'worker_token', id: String(found.id) },
        reason: 'revoked_or_expired',
      }
  }
  return { actor: claimed, reason: token || header ? 'unknown_credential' : 'missing_credential' }
}

function statusOf(error: unknown): number {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && status >= 100 && status < 600 ? status : 500
}

function errorCodeOf(error: unknown, c: Context): string | undefined {
  const code = (error as { errorCode?: unknown } | null)?.errorCode
  if (typeof code === 'string') return code
  return c.error ? ((c.error as { errorCode?: string }).errorCode ?? undefined) : undefined
}

export interface AuditMiddlewareOptions {
  pool: Pool
  trustProxy?: boolean
  /** Actor for routes whose authentication is not a management principal
   * (the git runner's internal queue API). */
  actor?: AuditActor
  /** Restrict recording to these `METHOD /template` keys (plus 401/403). */
  only?: ReadonlySet<string>
  /** Events per minute for credential failures; default 300. */
  failureBudget?: number
}

/**
 * Records, after the request completes:
 * - 401: one `auth.failed` event (rate limited) naming the claimed principal;
 * - 403: the derived action with outcome `denied` (any method);
 * - every mutation the handler did not record itself (`failed` on 4xx/5xx);
 * - the few audited reads (artifact downloads).
 * Audit write failures are logged, never turned into request failures: the
 * mutation has already happened by the time this runs.
 */
export function auditMiddleware(options: AuditMiddlewareOptions): MiddlewareHandler {
  const budget = new FailureBudget(options.failureBudget ?? 300, 60_000)
  return async (c, next) => {
    c.set('auditPool', options.pool)
    c.set('auditTrustProxy', options.trustProxy === true)
    if (options.actor) c.set('auditActor', options.actor)
    c.header('x-request-id', requestIdOf(c))
    let thrown: unknown
    let failed = false
    try {
      await next()
    } catch (error) {
      thrown = error
      failed = true
    }
    const status = failed ? statusOf(thrown) : c.res.status
    if (!failed) {
      try {
        c.res.headers.set('x-request-id', requestIdOf(c))
      } catch {
        // Immutable upstream headers (a proxied Response): the id is still logged.
      }
    }
    try {
      await recordFromMiddleware(c, options, status, failed ? thrown : c.error, budget)
    } catch (error) {
      logPlaneEvent('error', 'audit write failed', {
        context: { requestId: requestIdOf(c), parentRequestId: parentRequestIdOf(c) },
        details: { error: error instanceof Error ? error.message : String(error) },
      })
    }
    if (failed) throw thrown
  }
}

async function recordFromMiddleware(
  c: Context,
  options: AuditMiddlewareOptions,
  status: number,
  error: unknown,
  budget: FailureBudget
): Promise<void> {
  if (c.get('auditHandled')) return
  const method = c.req.method
  const route = matchedRoutes(c).find((r) => r.method !== 'ALL')
  const template = route?.path ?? null
  const key = template ? `${method} ${template}` : null
  const path = new URL(c.req.url).pathname
  const derived = template ? deriveAuditAction(method, template, path) : null
  const hint = c.get('auditHint') ?? {}
  const base = {
    requestId: requestIdOf(c),
    sourceIp: requestIp(c, options.trustProxy === true),
  }
  const via = auditViaOf(c)
  const viaDetails = via ? { via: via.principal } : {}

  if (status === 401) {
    if (!budget.take()) return
    const header = c.req.header('authorization') ?? ''
    const { actor, reason } = options.actor
      ? { actor: options.actor, reason: header ? 'unknown_credential' : 'missing_credential' }
      : await failedCredentialActor(options.pool, header)
    await insertAuditEvent(options.pool, {
      actorKind: via ? 'mcp' : actor.kind,
      actorId: via ? via.clientId : actor.id,
      teamId: derived?.params.teamId ?? null,
      action: 'auth.failed',
      resourceKind: derived?.resourceKind ?? '',
      resourceId: derived ? resourceIdOf(derived.params) : '',
      outcome: 'failed',
      ...base,
      details: {
        reason,
        method,
        route: template ?? path,
        ...(parentRequestIdOf(c) ? { parentRequestId: parentRequestIdOf(c) } : {}),
        ...(via ? { via: via.principal, principal: `${actor.kind}:${actor.id}` } : {}),
      },
    })
    return
  }

  if (status === 403 && hint.budgeted && !budget.take()) return

  const mutation = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
  if (status !== 403) {
    if (!key || !derived) return
    if (options.only && !options.only.has(key)) return
    if (!mutation && !AUDITED_READS.has(key)) {
      // A console member login probe is a login, not a read.
      if (!(
        key === 'GET /api/v1/identity' &&
        c.req.header('x-openflare-audit-login') === '1' &&
        c.get('member') &&
        status < 400
      ))
        return
    }
    if (
      mutation &&
      SKIPPED_MUTATIONS.has(key) &&
      !(key === 'POST /api/internal/extensions/heartbeat' && status >= 400)
    )
      return
    if (c.get('auditRecorded') && status < 400) return
  }

  const actor = hint.actor ?? resolveAuditActor(c)
  const outcome: AuditOutcome = status === 403 ? 'denied' : status < 400 ? 'success' : 'failed'
  const errorCode = status >= 400 ? errorCodeOf(error, c) : undefined
  await insertAuditEvent(options.pool, {
    actorKind: actor.kind,
    actorId: actor.id,
    teamId: hint.teamId !== undefined ? hint.teamId : (derived?.params.teamId ?? null),
    action: hint.action ?? derived?.action ?? 'request.denied',
    resourceKind: hint.resourceKind ?? derived?.resourceKind ?? '',
    resourceId: hint.resourceId ?? (derived ? resourceIdOf(derived.params) : ''),
    outcome,
    ...base,
    details: {
      method,
      route: template ?? path,
      status,
      ...(parentRequestIdOf(c) ? { parentRequestId: parentRequestIdOf(c) } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...('claimed' in actor && actor.claimed ? { unverifiedActor: true } : {}),
      ...viaDetails,
      ...hint.details,
    },
  })
}

export { AUDITED_RUNNER_ROUTES }
