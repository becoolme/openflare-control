import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  iso,
  parse,
  readJson,
  requireMasterToken,
  rows,
  sha256,
  teamId,
  withAdvisoryLocks,
} from './context.js'
import { type ConsoleSession, limiterAddress, publicId, verifyCredentials } from './authSessions.js'
import { authorizeMemberRoute } from './members.js'
import {
  admittedByScopes,
  API_KEY_TOUCH_INTERVAL_MS,
  routeShape,
  scopeRequirement,
  shouldTouchApiKeyLastUsed,
  type ScopeRequirement,
} from './apiKeys.js'
import { auditHint, insertAuditEvent, requestIdOf, requestIp } from '../audit.js'
import {
  recordAttemptFailure,
  releaseAttempt,
  reserveAttempt,
  type AttemptKey,
} from '../mfa/attempts.js'
import { enqueueNotification } from '../notifications/outbox.js'

/**
 * Member API keys (`ofp_`): personal, revocable credentials owned by one
 * member. They never widen the member model: every request first passes the
 * same member allow-list as an `ofm_`/member session, then intersects the
 * key's team and scope subsets. Both are evaluated from current database
 * state, so team removal, member revocation, key revocation and expiry apply
 * on the next request.
 *
 * Team narrowing for a key has two layers. `authorizeMemberApiKey` checks
 * teams extracted from the path by `requestTeams` (including the `workerId`
 * query on cell logs) against the key's team subset. Handlers whose team is
 * only known from a query filter, request body, stored row or returned
 * inventory — such as observability fan-out and metrics alerts/alert rules —
 * enforce the key's subset themselves with inline
 * `c.get('memberApiKey')?.teams` filters; there is no shared handler-level
 * team filter. New routes that read or return a team outside the path must add
 * their own check.
 */

export interface MemberApiKeyPrincipal {
  id: string
  login: string
  label: string
  prefix: string
  scopes: string[]
  /** null: every team the member currently belongs to. */
  teams: string[] | null
  createdAt: unknown
  expiresAt: unknown
  lastUsedAt: unknown
}

declare module 'hono' {
  interface ContextVariableMap {
    memberApiKey?: MemberApiKeyPrincipal
  }
}

export interface MemberApiKeyPolicy {
  enabled: boolean
  maxExpiryDays: number
  maxKeysPerMember: number
  updatedAt: unknown
  updatedBy: string | null
}

const DEFAULT_POLICY = {
  enabled: true,
  maxExpiryDays: 90,
  maxKeysPerMember: 10,
} as const

/** Serializes read-modify-write on the single policy row across replicas. */
const POLICY_LOCK_KEY = 'member-api-key-policy'

/**
 * The resource scopes a member API key (`ofp_`) can actually exercise. A
 * member key is confined first by `authorizeMemberRoute`'s allow-list, then
 * by its own scopes; a scope that does not appear on any member-reachable
 * route is dead weight and misleading. Keep this list in sync with that
 * allow-list (and the console's scope picker):
 *
 * - `workers` read/write: worker metrics, usage, deployment state, limits,
 *   version source and the identity worker list; deploy-source, cron run,
 *   deploy-hook.
 * - `containers` read/write: team containers and registry credentials
 *   (writes additionally require a deployer grant and the team's
 *   `allow_member_container_deploy`).
 * - `teams` read/write: team usage, traffic analytics and analytics settings.
 * - `projects` read/write: team projects and their environments.
 * - `notifications` read/write: metric alerts, alert rules, event types and
 *   team notification channels.
 * - `log-exports` read/write: team log export configuration and delivery state.
 * - `observability` read: logs, invocations, fields and tail (no member
 *   route writes observability settings).
 *
 * The wildcard `*` is accepted separately and means every scope in this list.
 */
export const MEMBER_API_KEY_SCOPES = [
  'workers:read',
  'workers:write',
  'containers:read',
  'containers:write',
  'teams:read',
  'teams:write',
  'projects:read',
  'projects:write',
  'notifications:read',
  'notifications:write',
  'log-exports:read',
  'log-exports:write',
  'observability:read',
] as const

const memberApiKeyScopeSet: ReadonlySet<string> = new Set(MEMBER_API_KEY_SCOPES)

/** Return the requested scope strings that a member API key cannot use. */
export function unsupportedMemberApiKeyScopes(scopes: readonly unknown[]): string[] {
  return scopes.filter(
    (scope): scope is string =>
      typeof scope === 'string' && scope !== '*' && !memberApiKeyScopeSet.has(scope)
  )
}

/** Request scope list for a member API key: `*` or the usable subset above. */
export const memberApiKeyScopeShape = z
  .array(z.enum(['*', ...MEMBER_API_KEY_SCOPES]))
  .min(1)
  .max(64)

export const createMemberApiKeyInput = z
  .object({
    label: z.string().trim().min(1).max(80),
    /** Expiry is deliberate: personal automation keys never default to eternal. */
    expiresAt: z.string().datetime({ offset: true }),
    /** Omitted: all teams the member belongs to. Present: an explicit subset. */
    teamIds: z.array(teamId).max(32).optional(),
    /** Omitted: `*`, meaning every member-usable scope; still inside member permissions. */
    scopes: memberApiKeyScopeShape.optional(),
    /** Current member credential, required while the member has no second factor. */
    password: z.string().min(1).max(256).optional(),
  })
  .strict()

export const memberApiKeyPolicyInput = z
  .object({
    enabled: z.boolean().optional(),
    maxExpiryDays: z.number().int().min(1).max(3650).optional(),
    maxKeysPerMember: z.number().int().min(1).max(100).optional(),
  })
  .strict()

const memberLoginSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/)
const tokenHash = (token: string) => sha256(token)
const newToken = () => `ofp_${randomBytes(24).toString('hex')}`
const displayPrefix = (token: string) => token.slice(0, 12)

const stringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []

const mapPolicy = (row?: Record<string, unknown>): MemberApiKeyPolicy => ({
  enabled: row?.enabled !== false,
  maxExpiryDays: Number(row?.max_expiry_days ?? DEFAULT_POLICY.maxExpiryDays),
  maxKeysPerMember: Number(row?.max_keys_per_member ?? DEFAULT_POLICY.maxKeysPerMember),
  updatedAt: row?.updated_at ?? null,
  updatedBy: row?.updated_by == null ? null : String(row.updated_by),
})

const mapPolicyBody = (policy: MemberApiKeyPolicy) => ({
  enabled: policy.enabled,
  maxExpiryDays: policy.maxExpiryDays,
  maxKeysPerMember: policy.maxKeysPerMember,
  updatedAt: iso(policy.updatedAt),
  updatedBy: policy.updatedBy,
})

const mapKey = (r: Record<string, unknown>) => ({
  id: r.id,
  login: r.login,
  label: r.label,
  prefix: r.token_prefix,
  scopes: stringArray(r.scopes),
  teams: r.team_ids == null ? null : stringArray(r.team_ids),
  createdAt: iso(r.created_at),
  expiresAt: iso(r.expires_at),
  revokedAt: iso(r.revoked_at),
  lastUsedAt: iso(r.last_used_at),
})

async function loadPolicy(deps: AdminDeps): Promise<MemberApiKeyPolicy> {
  const [row] = await rows(deps, 'select * from plane_member_api_key_policy where id=1')
  return mapPolicy(row)
}

function keyAuditDetails(key: MemberApiKeyPrincipal): Record<string, unknown> {
  return { keyId: key.id, keyPrefix: key.prefix, memberLogin: key.login }
}

function denyUse(c: Context, key: MemberApiKeyPrincipal, reason: string, message: string): never {
  auditHint(c, {
    action: 'auth.member_api_key.use_denied',
    details: { ...keyAuditDetails(key), reason },
    budgeted: true,
  })
  throw new OfControlError(403, message, 'OF_MEMBER_API_KEY_SCOPE')
}

/** Teams named by the request path (or the `workerId` query on cell logs).
 * `authorizeMemberApiKey` checks them against the key's team subset; handlers
 * whose team is only known from a query filter, body or row enforce the subset
 * themselves. */
function requestTeams(c: Context): string[] {
  const url = new URL(c.req.url)
  const path = url.pathname
  const direct =
    path.match(/^\/api\/v1\/teams\/([a-z0-9][a-z0-9-]{0,62})(?:\/|$)/) ??
    path.match(
      /^\/api\/v1\/cells\/[a-z0-9][a-z0-9-]{0,62}\/teams\/([a-z0-9][a-z0-9-]{0,62})(?:\/|$)/
    )
  if (direct) return [direct[1]!]
  if (/^\/api\/v1\/cells\/[a-z0-9][a-z0-9-]{0,62}\/logs$/.test(path)) {
    const workerId = url.searchParams.get('workerId') ?? ''
    const team = workerId.split(':', 1)[0]
    if (team && /^[a-z0-9][a-z0-9-]{0,62}$/.test(team)) return [team]
  }
  return []
}

function memberScopeRequirement(
  method: string,
  shape: readonly string[] | null
): ScopeRequirement | null {
  if (!shape) return null
  const segments = shape
  const api = segments[0] === 'api' && segments[1] === 'v1'
  const read = method === 'GET' || method === 'HEAD'
  // Self-knowledge and the machine-readable API description carry no tenant
  // data. `identity/workers` is narrower because it reveals team/worker names.
  if (
    api &&
    read &&
    segments.length === 3 &&
    (segments[2] === 'identity' || segments[2] === 'openapi.json')
  )
    return { type: 'open' }
  if (
    api &&
    read &&
    segments.length === 4 &&
    segments[2] === 'identity' &&
    segments[3] === 'workers'
  )
    return { type: 'anyOf', scopes: ['teams:read', 'workers:read'] }
  // Team monthly usage is a read of team metering, not master-only teams
  // administration. Metric alerts/alert rules feed team notifications.
  if (api && read && segments.length === 5 && segments[2] === 'teams' && segments[4] === 'usage')
    return { type: 'anyOf', scopes: ['teams:read'] }
  if (api && segments.length >= 5 && segments[2] === 'teams' && segments[4] === 'log-exports') {
    return read
      ? { type: 'anyOf', scopes: ['log-exports:read', 'log-exports:write'] }
      : { type: 'anyOf', scopes: ['log-exports:write'] }
  }
  if (api && segments.length >= 3 && segments[2] === 'metrics') {
    if (segments[3] === 'alerts' && read) return { type: 'anyOf', scopes: ['notifications:read'] }
    if (segments[3] === 'alert-rules') {
      return read
        ? { type: 'anyOf', scopes: ['notifications:read', 'notifications:write'] }
        : { type: 'anyOf', scopes: ['notifications:write'] }
    }
  }
  return null
}

/** `Authorization: Bearer ofp_…` branch of the management middleware. */
export async function authorizeMemberApiKey(
  c: Context,
  deps: AdminDeps,
  token: string
): Promise<void> {
  const {
    rows: [row],
  } = await deps.pool.query(
    `select k.id,k.login,k.label,k.token_prefix,k.scopes,k.team_ids,k.created_at,k.expires_at,k.last_used_at,
            m.credential_hash
       from plane_member_api_keys k
       join plane_members m on m.login=k.login and m.revoked_at is null
      where k.token_hash=$1 and k.revoked_at is null and k.expires_at>now()`,
    [tokenHash(token)]
  )
  if (!row) throw new OfControlError(401, 'Invalid management token')
  const key: MemberApiKeyPrincipal = {
    id: String(row.id),
    login: String(row.login),
    label: String(row.label),
    prefix: String(row.token_prefix),
    scopes: stringArray(row.scopes),
    teams: row.team_ids == null ? null : stringArray(row.team_ids),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
  }
  c.set('memberApiKey', key)
  c.set('auditActor', { kind: 'member_key', id: key.id })
  auditHint(c, { details: keyAuditDetails(key) })

  const path = new URL(c.req.url).pathname
  if (!(await loadPolicy(deps)).enabled) {
    denyUse(c, key, 'policy_disabled', 'Member API keys are disabled by the operator policy')
  }
  // A member key is an API credential only. In particular it cannot mint,
  // rotate or verify console/session/MFA material — including other member keys.
  if (path.startsWith('/api/v1/auth/')) {
    denyUse(c, key, 'auth_surface', 'Member API keys cannot use console authentication routes')
  }

  // Current membership and role first. This is exactly the member boundary;
  // the key can only narrow it.
  await authorizeMemberRoute(c, deps, {
    login: key.login,
    credentialHash: String(row.credential_hash),
  })

  if (key.teams !== null) {
    for (const team of requestTeams(c)) {
      if (!key.teams.includes(team)) {
        denyUse(c, key, 'team_not_in_key', 'Member API key does not include this team')
      }
    }
  }

  const shape = routeShape(c)
  const requirement =
    memberScopeRequirement(c.req.method, shape) ??
    (shape
      ? await scopeRequirement(c.req.method, path, shape, deps)
      : ({ type: 'none' } as ScopeRequirement))
  if (!admittedByScopes(key.scopes, requirement, false)) {
    denyUse(c, key, 'scope_not_in_key', 'Member API key does not include the required scope')
  }

  if (shouldTouchApiKeyLastUsed(key.lastUsedAt)) {
    deps.pool
      .query(
        `update plane_member_api_keys set last_used_at=now()
          where id=$1 and (last_used_at is null or last_used_at < now() - make_interval(secs => $2::double precision))`,
        [key.id, API_KEY_TOUCH_INTERVAL_MS / 1000]
      )
      .catch(() => {})
  }
}

function requireMemberSession(c: Context): ConsoleSession {
  const session = c.get('consoleSession')
  if (!session || session.kind !== 'member') {
    throw new OfControlError(
      403,
      'Member API keys are managed from a member console session',
      'OF_MEMBER_API_KEY_SESSION_REQUIRED'
    )
  }
  return session
}

function rateLimited(c: Context, retryAfter: number): Response {
  return c.json(
    {
      data: null,
      error: {
        code: 'OF_SECOND_FACTOR_RATE_LIMITED',
        message: 'Too many failed re-authentication attempts; try again later',
      },
    },
    429,
    { 'Retry-After': String(retryAfter) }
  )
}

function attemptKey(session: ConsoleSession): AttemptKey {
  return {
    kind: session.kind,
    login: session.login,
    address: session.ip ? limiterAddress(session.ip) : null,
    sessionId: publicId(session.idHash),
  }
}

/** Password re-auth required for members who do not hold a second factor.
 * Uses the same persisted attempt buckets as MFA enrollment. */
async function reauthenticateMember(
  c: Context,
  deps: AdminDeps,
  session: ConsoleSession,
  password: string | undefined
): Promise<Response | null> {
  if (session.hasFactor) return null
  if (!password) {
    throw new OfControlError(401, 'The current password is required', 'OF_REAUTH_FAILED')
  }
  const key = attemptKey(session)
  const wait = await reserveAttempt(deps.pool, key)
  if (wait > 0) return rateLimited(c, wait)
  const proved = await verifyCredentials(deps, session.login, password)
  if (!proved || proved.principal.kind !== 'member' || proved.principal.login !== session.login) {
    const { lockedForSeconds: locked } = await recordAttemptFailure(deps.pool, key)
    await insertAuditEvent(deps.pool, {
      actorKind: 'member',
      actorId: session.login,
      action: 'auth.reauth.failed',
      resourceKind: 'auth.member_api_key',
      resourceId: session.login,
      outcome: 'failed',
      requestId: requestIdOf(c),
      sourceIp: requestIp(c),
      details: {
        method: 'password',
        purpose: 'member_api_key',
        ...(locked ? { lockedForSeconds: locked } : {}),
      },
    }).catch(() => {})
    if (locked) return rateLimited(c, locked)
    throw new OfControlError(401, 'The current password is incorrect', 'OF_REAUTH_FAILED')
  }
  await releaseAttempt(deps.pool, key)
  return null
}

/** Minting needs a verified member session: aal 2 when the member holds a
 * factor, otherwise password re-auth in the create body. */
function requireMintingSession(c: Context): ConsoleSession {
  const session = requireMemberSession(c)
  if (session.hasFactor && session.aal < 2) {
    throw new OfControlError(
      403,
      'Verify the second factor before creating a member API key',
      'OF_MEMBER_API_KEY_VERIFIED_SESSION_REQUIRED'
    )
  }
  return session
}

export function registerMemberApiKeys(app: Hono, deps: AdminDeps): void {
  // Operator surface: list/revoke any member's keys and set the policy.
  app.use('/api/v1/member-api-keys*', async (c, next) => {
    requireMasterToken(
      c,
      deps,
      'OF_MEMBER_API_KEY_MASTER_ONLY',
      'Member API key administration requires the master admin token'
    )
    await next()
  })

  app.get('/api/v1/member-api-keys/policy', async (c) => {
    return c.json({ data: { policy: mapPolicyBody(await loadPolicy(deps)) } })
  })

  app.put('/api/v1/member-api-keys/policy', async (c) => {
    const body = parse(memberApiKeyPolicyInput, await readJson(c, 8 * 1024))
    // Read-modify-write on one row: two operators editing different fields at
    // the same time must merge, not overwrite each other from a stale
    // snapshot. The advisory lock serializes the load and the upsert, so the
    // second writer reads what the first committed.
    const { before, after } = await withAdvisoryLocks(deps, [POLICY_LOCK_KEY], async (client) => {
      const [row] = await rows(client, 'select * from plane_member_api_key_policy where id=1')
      const current = mapPolicy(row)
      const next = {
        enabled: body.enabled ?? current.enabled,
        maxExpiryDays: body.maxExpiryDays ?? current.maxExpiryDays,
        maxKeysPerMember: body.maxKeysPerMember ?? current.maxKeysPerMember,
      }
      await client.query(
        `insert into plane_member_api_key_policy
           (id, enabled, max_expiry_days, max_keys_per_member, updated_at, updated_by)
         values (1,$1,$2,$3,now(),'admin')
         on conflict (id) do update set enabled=excluded.enabled,
           max_expiry_days=excluded.max_expiry_days,
           max_keys_per_member=excluded.max_keys_per_member,
           updated_at=now(), updated_by='admin'`,
        [next.enabled, next.maxExpiryDays, next.maxKeysPerMember]
      )
      return {
        before: {
          enabled: current.enabled,
          maxExpiryDays: current.maxExpiryDays,
          maxKeysPerMember: current.maxKeysPerMember,
        },
        after: next,
      }
    })
    auditHint(c, {
      action: 'member_api_key.policy_update',
      details: { before, after },
    })
    return c.json({ data: { policy: mapPolicyBody(await loadPolicy(deps)) } })
  })

  app.get('/api/v1/member-api-keys', async (c) => {
    const login = c.req.query('login')
    if (login !== undefined) memberLoginSchema.parse(login)
    const list = login
      ? await rows(
          deps,
          'select * from plane_member_api_keys where login=$1 order by created_at desc limit 500',
          [login]
        )
      : await rows(deps, 'select * from plane_member_api_keys order by created_at desc limit 500')
    return c.json({ data: { keys: list.map(mapKey) } })
  })

  app.delete('/api/v1/member-api-keys/:id', async (c) => {
    const id = c.req.param('id')
    const [revoked] = await rows(
      deps,
      `update plane_member_api_keys set revoked_at=now()
        where id=$1 and revoked_at is null returning *`,
      [id]
    )
    if (!revoked) {
      throw new OfControlError(
        404,
        'Member API key not found or already revoked',
        'OF_MEMBER_API_KEY_NOT_FOUND'
      )
    }
    auditHint(c, {
      action: 'member_api_key.revoke',
      details: {
        keyId: id,
        keyPrefix: String(revoked.token_prefix),
        memberLogin: String(revoked.login),
        by: 'master',
      },
    })
    return c.json({ data: { revoked: true } })
  })

  // Member self-service surface (console session only; enforced in handlers).
  app.get('/api/v1/auth/member-api-keys', async (c) => {
    const session = requireMemberSession(c)
    const [keys, policy] = await Promise.all([
      rows(
        deps,
        'select * from plane_member_api_keys where login=$1 order by created_at desc limit 200',
        [session.login]
      ),
      loadPolicy(deps),
    ])
    return c.json({
      data: {
        keys: keys.map(mapKey),
        policy: mapPolicyBody(policy),
        requiresPassword: !session.hasFactor,
        availableScopes: [...MEMBER_API_KEY_SCOPES],
      },
    })
  })

  app.post('/api/v1/auth/member-api-keys', async (c) => {
    const session = requireMintingSession(c)
    const raw = await readJson(c, 16 * 1024)
    // Name every rejected scope before Zod's enum error (which reports only
    // the array index) can hide them. Invalid shapes still fall through to
    // the schema's ordinary 400.
    const requestedScopes =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as { scopes?: unknown }).scopes
        : undefined
    if (Array.isArray(requestedScopes)) {
      const unsupported = [...new Set(unsupportedMemberApiKeyScopes(requestedScopes))]
      if (unsupported.length > 0) {
        throw new OfControlError(
          400,
          `Member API keys cannot use unsupported scopes: ${unsupported
            .map((scope) => JSON.stringify(scope))
            .join(', ')}`,
          'OF_MEMBER_API_KEY_SCOPE_UNSUPPORTED'
        )
      }
    }
    const body = parse(createMemberApiKeyInput, raw)
    const policy = await loadPolicy(deps)
    if (!policy.enabled) {
      throw new OfControlError(
        403,
        'Member API keys are disabled by the operator policy',
        'OF_MEMBER_API_KEYS_DISABLED'
      )
    }
    const limited = await reauthenticateMember(c, deps, session, body.password)
    if (limited) return limited

    const expiresAt = new Date(body.expiresAt)
    const now = Date.now()
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= now) {
      throw new OfControlError(400, 'Member API key expiry must be in the future')
    }
    if (expiresAt.getTime() > now + policy.maxExpiryDays * 86_400_000) {
      throw new OfControlError(
        400,
        `Member API key expiry must be within ${policy.maxExpiryDays} days`,
        'OF_MEMBER_API_KEY_EXPIRY_TOO_LONG'
      )
    }
    const teams = body.teamIds === undefined ? null : [...new Set(body.teamIds)]
    if (teams) {
      const grants = await rows(deps, 'select team_id from plane_team_members where login=$1', [
        session.login,
      ])
      const owned = new Set(grants.map((grant) => String(grant.team_id)))
      if (teams.some((team) => !owned.has(team))) {
        throw new OfControlError(
          403,
          'Member API keys cannot include a team the member does not belong to',
          'OF_MEMBER_API_KEY_TEAM_FORBIDDEN'
        )
      }
    }
    const scopes = body.scopes ?? ['*']
    const id = randomBytes(8).toString('hex')
    const token = newToken()
    const prefix = displayPrefix(token)

    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [
        `member-api-keys:${session.login}`,
      ])
      const {
        rows: [count],
      } = await client.query(
        `select count(*)::int as n from plane_member_api_keys
          where login=$1 and revoked_at is null and expires_at>now()`,
        [session.login]
      )
      if (Number(count?.n ?? 0) >= policy.maxKeysPerMember) {
        throw new OfControlError(
          409,
          `At most ${policy.maxKeysPerMember} active member API keys are allowed`,
          'OF_MEMBER_API_KEY_LIMIT'
        )
      }
      await client.query(
        `insert into plane_member_api_keys
           (id,login,label,token_hash,token_prefix,scopes,team_ids,expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          session.login,
          body.label,
          tokenHash(token),
          prefix,
          JSON.stringify(scopes),
          teams === null ? null : JSON.stringify(teams),
          body.expiresAt,
        ]
      )
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }

    const [created] = await rows(deps, 'select * from plane_member_api_keys where id=$1', [id])
    auditHint(c, {
      action: 'member_api_key.create',
      details: {
        keyId: id,
        keyPrefix: prefix,
        memberLogin: session.login,
        label: body.label,
        scopes,
        teams,
        expiresAt: body.expiresAt,
      },
    })
    await enqueueNotification(deps.pool, {
      type: 'auth.member_api_key.created',
      teamId: null,
      title: 'Member API key created',
      summary: `Member ${session.login} created API key "${body.label}" (${prefix}…).`,
      data: { login: session.login, keyId: id, keyPrefix: prefix, label: body.label },
    })
    return c.json({ data: { key: { ...mapKey(created!), token } } }, 201)
  })

  app.delete('/api/v1/auth/member-api-keys/:id', async (c) => {
    const session = requireMemberSession(c)
    const id = c.req.param('id')
    const [revoked] = await rows(
      deps,
      `update plane_member_api_keys set revoked_at=now()
        where id=$1 and login=$2 and revoked_at is null returning *`,
      [id, session.login]
    )
    if (!revoked) {
      throw new OfControlError(
        404,
        'Member API key not found or already revoked',
        'OF_MEMBER_API_KEY_NOT_FOUND'
      )
    }
    auditHint(c, {
      action: 'member_api_key.revoke',
      details: {
        keyId: id,
        keyPrefix: String(revoked.token_prefix),
        memberLogin: session.login,
        by: 'member',
      },
    })
    return c.json({ data: { revoked: true } })
  })
}
