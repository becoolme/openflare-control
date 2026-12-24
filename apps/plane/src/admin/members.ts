import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { z } from 'zod'
import {
  type AdminDeps,
  isMaster,
  parse,
  readJson,
  rows,
  sha256,
  teamId,
  withTransaction,
} from './context.js'
import { auditHint } from '../audit.js'
import { MAX_WORKER_LABELS, parseWorkerLabelFilter, parseWorkerLabels } from '../workerLabels.js'
import { legacyBasicPermitted, revokePrincipalSessions } from './authSessions.js'
import { MEMBER_CREDENTIAL_REQUIRES_SESSION, memberCredentialUsable } from '../mfa/store.js'
import {
  canDeployWithTeamRole,
  canManageTeamWithRole,
  lockedActiveTeamRole,
  teamRoleSchema,
  type TeamRole,
} from '../teamRoles.js'

interface Member {
  login: string
  credentialHash: string
  workerId?: string
}

declare module 'hono' {
  interface ContextVariableMap {
    member?: Member
  }
}

const loginSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,62}$/)
  .refine((value) => value !== 'admin')
const roleSchema = teamRoleSchema

/** Body of `POST /api/v1/members`. The issued credential is returned once. */
export const createMemberInput = z.object({ login: loginSchema, teamId, role: roleSchema }).strict()

/** Body of `PUT /api/v1/teams/{teamId}/members/{login}`. */
export const grantMemberRoleInput = z.object({ role: roleSchema }).strict()
const newCredential = () => 'ofm_' + randomBytes(32).toString('hex')

export async function authorizeMember(c: Context, deps: AdminDeps, header: string) {
  const basic = header.startsWith('Basic ')
  const credentials = basic
    ? Buffer.from(header.slice(6), 'base64')
        .toString('utf8')
        .match(/^(?<login>[a-z][a-z0-9_-]{0,62}):(?<token>ofm_[0-9a-f]{64})$/)?.groups
    : header.match(/^Bearer (?<token>ofm_[0-9a-f]{64})$/)?.groups
  if (!credentials) throw new OfControlError(401, 'Invalid management token')
  // Basic is also accepted directly by the plane. Protect the ambient credential here.
  if (
    basic &&
    !['GET', 'HEAD'].includes(c.req.method) &&
    c.req.header('x-openflare-console-request') !== '1'
  )
    throw new OfControlError(403, 'Missing console request header')
  const credentialHash = sha256(credentials.token!)
  const [account] = await rows(
    deps,
    'select login from plane_members where credential_hash=$1 and revoked_at is null',
    [credentialHash]
  )
  if (!account || (basic && credentials.login !== account.login))
    throw new OfControlError(401, 'Invalid management token')
  // A member who holds a second factor cannot use the ambient Basic
  // credential: a browser prompt cannot carry the factor.
  if (
    basic &&
    !(await legacyBasicPermitted(deps, { kind: 'member', login: String(account.login) }))
  )
    throw new OfControlError(
      401,
      'Basic credentials are disabled for this login; sign in through the console',
      'OF_BASIC_AUTH_DISABLED'
    )
  // Likewise the Bearer form: once the member holds a second factor, the
  // credential only signs in to the console (which then asks for the factor).
  if (!basic && !(await memberCredentialUsable(deps.pool, String(account.login)))) {
    c.set('auditActor', { kind: 'member', id: String(account.login) })
    auditHint(c, {
      action: 'auth.member_credential.refused',
      resourceKind: 'auth',
      resourceId: String(account.login),
      details: { reason: 'second_factor_enrolled' },
      budgeted: true,
    })
    throw new OfControlError(
      403,
      MEMBER_CREDENTIAL_REQUIRES_SESSION.message,
      MEMBER_CREDENTIAL_REQUIRES_SESSION.code
    )
  }
  await authorizeMemberRoute(c, deps, { login: String(account.login), credentialHash })
}

/** The `/api/v1/auth/` routes a member may call (all scoped to the caller). */
const MEMBER_AUTH_ROUTES: ReadonlyArray<readonly [method: string, path: RegExp]> = [
  ['GET', /^\/api\/v1\/auth\/session$/],
  ['GET', /^\/api\/v1\/auth\/sessions$/],
  ['DELETE', /^\/api\/v1\/auth\/sessions\/[^/]+$/],
  ['POST', /^\/api\/v1\/auth\/sessions\/revoke-others$/],
  ['POST', /^\/api\/v1\/auth\/sign-out$/],
  ['GET', /^\/api\/v1\/auth\/member-api-keys$/],
  ['POST', /^\/api\/v1\/auth\/member-api-keys$/],
  ['DELETE', /^\/api\/v1\/auth\/member-api-keys\/[0-9a-f]{16}$/],
  ['POST', /^\/api\/v1\/auth\/verify$/],
  ['POST', /^\/api\/v1\/auth\/verify\/options$/],
  ['GET', /^\/api\/v1\/auth\/mfa$/],
  ['POST', /^\/api\/v1\/auth\/mfa\/totp$/],
  ['POST', /^\/api\/v1\/auth\/mfa\/totp\/confirm$/],
  ['DELETE', /^\/api\/v1\/auth\/mfa\/totp$/],
  ['POST', /^\/api\/v1\/auth\/mfa\/recovery-codes$/],
  ['POST', /^\/api\/v1\/auth\/mfa\/passkeys\/options$/],
  ['POST', /^\/api\/v1\/auth\/mfa\/passkeys$/],
  ['PATCH', /^\/api\/v1\/auth\/mfa\/passkeys\/[0-9a-f]{16}$/],
  ['DELETE', /^\/api\/v1\/auth\/mfa\/passkeys\/[0-9a-f]{16}$/],
  ['POST', /^\/api\/v1\/auth\/password$/],
  ['GET', /^\/api\/v1\/auth\/profile$/],
  ['PATCH', /^\/api\/v1\/auth\/profile$/],
  // Take the team grant of an invitation sent to the member's own email.
  ['POST', /^\/api\/v1\/auth\/invites\/accept$/],
  // Self-rename only: the handler refuses anyone else's login to a member.
  ['POST', /^\/api\/v1\/users\/[a-z][a-z0-9_-]{0,62}\/rename$/],
]

export function memberAuthRoute(method: string, pathname: string): boolean {
  return MEMBER_AUTH_ROUTES.some(([m, path]) => m === method && path.test(pathname))
}

/**
 * Route rules for an authenticated member principal, shared by the `ofm_`
 * credential paths above and by member console sessions. Sets `member` on
 * the context and returns when the route is within the member's grants;
 * throws 403 otherwise. `credentialHash` is the member's CURRENT credential
 * hash (deploy handlers re-check it inside their transaction).
 */
export async function authorizeMemberRoute(
  c: Context,
  deps: AdminDeps,
  identity: { login: string; credentialHash: string }
): Promise<void> {
  const member: Member = { login: identity.login, credentialHash: identity.credentialHash }
  c.set('member', member)
  // Every route rule matches the path Hono dispatches on (`c.req.path`,
  // percent-decoded the same way the router decodes it), never the raw
  // request URL: a rule must see exactly the route the handler serves.
  const pathname = c.req.path
  const query = new URL(c.req.url).searchParams
  const read = c.req.method === 'GET'
  // The member's own console sessions; the handlers scope to the caller.
  // An explicit list: a new `/api/v1/auth/` route stays admin-only until it
  // is added here on purpose.
  if (memberAuthRoute(c.req.method, pathname)) return
  if (
    read &&
    [
      '/api/v1/identity',
      '/api/v1/identity/workers',
      '/api/v1/openapi.json',
      '/api/v1/features',
    ].includes(pathname)
  )
    return
  // Cursor watch: the handler filters to the member's current team grants
  // (and member API key team subset) and excludes platform-wide events.
  if (read && pathname === '/api/v1/watch') return
  // The report query checks the current team grant in its own snapshot.
  if (read && /^\/api\/v1\/teams\/[a-z0-9-]+\/usage$/.test(pathname)) return
  // Team-owner governance reaches only the narrow team-policy patch. The
  // teams handler rejects every other field for a member principal.
  const teamPatchPath = pathname.match(/^\/api\/v1\/teams\/([a-z0-9-]+)$/)
  if (teamPatchPath && c.req.method === 'PATCH') {
    const role = await teamRole(deps, member.login, teamPatchPath[1]!)
    if (role && canManageTeamWithRole(role) && !c.get('memberApiKey')) return
    throw new OfControlError(
      403,
      'Changing team policy requires the team owner role with the member credential or a console session',
      'OF_TEAM_OWNER_REQUIRED'
    )
  }
  // Team feature state is readable by every grant so the console can hide
  // that team's disabled surfaces. Changing it is owner-only governance and,
  // like membership governance, cannot be delegated to a personal member API key.
  const teamFeaturesPath = pathname.match(
    /^\/api\/v1\/teams\/([a-z0-9-]+)\/features(?:\/[A-Za-z][A-Za-z0-9]*(?:\/impact)?)?$/
  )
  if (teamFeaturesPath) {
    const role = await teamRole(deps, member.login, teamFeaturesPath[1]!)
    const bareList = read && /^\/api\/v1\/teams\/[a-z0-9-]+\/features$/.test(pathname)
    if (role && bareList) return
    if (role && canManageTeamWithRole(role) && !c.get('memberApiKey')) return
    throw new OfControlError(
      403,
      'Team feature governance requires the team owner role with the member credential or a console session',
      'OF_TEAM_OWNER_REQUIRED'
    )
  }
  // Team membership governance is owner-only inside the team. Instance
  // administrators enter the same handlers as the master principal; viewers
  // and deployers never read the membership list or change a grant.
  const teamMembersPath = pathname.match(
    /^\/api\/v1\/teams\/([a-z0-9-]+)\/members(?:\/[a-z][a-z0-9_-]{0,62})?$/
  )
  if (teamMembersPath && ['GET', 'PUT', 'DELETE'].includes(c.req.method)) {
    const role = await teamRole(deps, member.login, teamMembersPath[1]!)
    // A personal `ofp_` key can carry team deployment scopes, but it must not
    // become an authorization-management credential when its owner later
    // becomes a team owner. Governance needs the member credential/session.
    if (role && canManageTeamWithRole(role) && !c.get('memberApiKey')) return
    throw new OfControlError(
      403,
      'Membership governance requires the team owner role with the member credential or a console session',
      'OF_TEAM_OWNER_REQUIRED'
    )
  }
  // Traffic analytics: any grant reads; only deployers may change the Top
  // Paths opt-in.
  const analyticsPath = pathname.match(/^\/api\/v1\/teams\/([a-z0-9-]+)\/analytics(?:\/settings)?$/)
  if (analyticsPath) {
    const role = await teamRole(deps, member.login, analyticsPath[1]!)
    if (role && (read || canDeployWithTeamRole(role))) return
    throw new OfControlError(403, 'Membership does not grant this operation')
  }
  // Alert list: the route filters to the member's own teams.
  if (read && pathname === '/api/v1/metrics/alerts') return
  // Observability reads fan out over the member's team grants in the handler.
  if (read && pathname.startsWith('/api/v1/observability/')) return
  // User-defined alert rules: the routes authorize with full context — the
  // target team is in the body on create and in the row on mutation, so a
  // path-level check here could not see it. Members may attempt, the route
  // decides (viewer reads own teams, deployer writes own teams).
  if (/^\/api\/v1\/metrics\/alert-rules(?:\/[^/]+)?$/.test(pathname)) return
  // Team-scoped project surface: any grant reads, deployers write.
  const projectPath = pathname.match(/^\/api\/v1\/teams\/([a-z0-9-]+)\/projects(?:\/[^]*)?$/)
  if (projectPath) {
    const role = await teamRole(deps, member.login, projectPath[1]!)
    if (role && (read || canDeployWithTeamRole(role))) return
    throw new OfControlError(403, 'Membership does not grant this operation')
  }
  // Event catalog is static and secret-free.
  if (read && pathname === '/api/v1/notifications/event-types') return
  // Release advisories are platform-wide and carry no tenant data. Every
  // authenticated member may read them and record their own acknowledgement.
  if (
    /^\/api\/v1\/system\/advisories(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/dismiss)?$/.test(pathname)
  )
    return
  // Team notification channels: any grant reads (masked URLs only), deployers
  // write. Global channels (/api/v1/notifications/channels) stay master/key only.
  const notificationPath = pathname.match(
    /^\/api\/v1\/teams\/([a-z0-9-]+)\/notifications(?:\/[^]*)?$/
  )
  if (notificationPath) {
    const role = await teamRole(deps, member.login, notificationPath[1]!)
    if (role && (read || canDeployWithTeamRole(role))) return
    throw new OfControlError(403, 'Membership does not grant this operation')
  }
  // Team log exports: any grant reads destination metadata and delivery state
  // (never secret credential material); deployers write because a destination controls
  // where copies of team Worker logs are sent.
  const logExportPath = pathname.match(/^\/api\/v1\/teams\/([a-z0-9-]+)\/log-exports(?:\/[^]*)?$/)
  if (logExportPath) {
    const role = await teamRole(deps, member.login, logExportPath[1]!)
    if (role && (read || canDeployWithTeamRole(role))) return
    throw new OfControlError(403, 'Membership does not grant this operation')
  }
  // Standalone containers and their team registry credentials: viewers read
  // (never the password); deployers write only when the team owner enabled
  // `allow_member_container_deploy`.
  const containerPath =
    pathname.match(/^\/api\/v1\/cells\/[a-z0-9-]+\/teams\/([a-z0-9-]+)\/containers(?:\/[^]*)?$/) ??
    pathname.match(/^\/api\/v1\/teams\/([a-z0-9-]+)\/registry-credentials(?:\/[^]*)?$/)
  if (containerPath) {
    // Upload detection preview has the upload's write authorization even
    // though it is a GET: it exposes source-derived build metadata. App
    // GitHub source discovery (installations, repositories, branches, and
    // the selected source's detection preview) is the same kind of read: it
    // is derived through the installation token while preparing a binding
    // write, so it needs the deploy authorization too.
    const uploadDetection =
      /^\/api\/v1\/cells\/[a-z0-9-]+\/teams\/[a-z0-9-]+\/containers\/[^/]+\/uploads\/[^/]+\/detection-preview$/.test(
        pathname
      )
    const sourceDiscovery =
      /^\/api\/v1\/cells\/[a-z0-9-]+\/teams\/[a-z0-9-]+\/containers\/git-deploy\/installations(?:\/[0-9]+\/(?:catalog|detection-preview))?$/.test(
        pathname
      )
    const writeLikeRead = uploadDetection || sourceDiscovery
    const [grant] = await rows(
      deps,
      `select m.role, t.allow_member_container_deploy as allowed
         from plane_team_members m join plane_teams t using (team_id)
        where m.login=$1 and m.team_id=$2`,
      [member.login, containerPath[1]!]
    )
    if (
      grant &&
      ((read && !writeLikeRead) ||
        (canDeployWithTeamRole(String(grant.role)) && grant.allowed === true))
    )
      return
    throw new OfControlError(403, 'Membership does not grant this operation')
  }
  let cell: string | undefined
  let worker: string | undefined
  let deployer = false
  const logPath = pathname.match(/^\/api\/v1\/cells\/([a-z0-9-]+)\/logs$/)
  const route = pathname.match(
    /^\/api\/v1\/cells\/([a-z0-9-]+)\/teams\/([a-z0-9-]+)\/workers\/([a-z0-9-]+)\/(.+)$/
  )
  if (read && logPath && query.getAll('workerId').length === 1) {
    cell = logPath[1]
    worker = query.get('workerId')!
  } else if (route) {
    const action = route[4]!
    deployer =
      (c.req.method === 'POST' &&
        (action === 'deploy-source' || action === 'cron/run' || action === 'deploy-hook')) ||
      (read && /^versions\/[^/]+\/source$/.test(action))
    if (
      deployer ||
      (read && ['metrics', 'usage/series', 'deployment-state', 'limits', 'logs'].includes(action))
    ) {
      cell = route[1]
      worker = route[2] + ':' + route[3]
    }
  }
  if (cell && worker) {
    const [grant] = await rows(
      deps,
      `select t.role from plane_team_members t join plane_workers w using (team_id)
      where t.login=$1 and w.cluster_id=$2 and w.id=$3`,
      [member.login, cell, worker]
    )
    if (grant && (!deployer || canDeployWithTeamRole(String(grant.role)))) {
      member.workerId = worker
      return
    }
  }
  throw new OfControlError(403, 'Membership does not grant this operation')
}

export async function teamRole(
  deps: AdminDeps,
  login: string,
  team: string
): Promise<TeamRole | null> {
  const [grant] = await rows(
    deps,
    'select role from plane_team_members where login=$1 and team_id=$2',
    [login, team]
  )
  return grant ? (String(grant.role) as TeamRole) : null
}

export function registerMembers(app: Hono, deps: AdminDeps) {
  const base = '/api/v1/members'
  const grantPath = '/api/v1/teams/:teamId/members/:login'
  // Credential introspection. `login` is the principal's display identity in
  // every case — the master token renders as `admin` although it is not a
  // member either — and `authType` discriminates the credential kind for
  // consumers that need more than a display string. Scoped API keys carry
  // their own row minus the hash: the composite `api-key:<label>` cannot
  // collide with `admin` or a member login (neither may contain `:`), so
  // older clients that only read `login` still report a truthful identity
  // and never mistake a key for the master token.
  app.get('/api/v1/identity', (c) => {
    const key = c.get('apiKey')
    if (key) {
      const extension = key.extensionId
      return c.json({
        data: {
          login: extension ? `extension:${extension}` : `api-key:${key.label}`,
          authType: extension ? 'extension' : 'api-key',
          ...(extension ? { extension: { id: extension } } : {}),
          key: {
            id: key.id,
            label: key.label,
            scopes: key.scopes,
            createdAt: key.createdAt,
            expiresAt: key.expiresAt,
            lastUsedAt: key.lastUsedAt,
          },
        },
      })
    }
    const memberKey = c.get('memberApiKey')
    if (memberKey) {
      return c.json({
        data: {
          login: `member-key:${memberKey.login}`,
          authType: 'member-key',
          key: {
            id: memberKey.id,
            label: memberKey.label,
            prefix: memberKey.prefix,
            scopes: memberKey.scopes,
            teams: memberKey.teams,
            createdAt: memberKey.createdAt,
            expiresAt: memberKey.expiresAt,
            lastUsedAt: memberKey.lastUsedAt,
          },
        },
      })
    }
    const member = c.get('member')
    if (member) return c.json({ data: { login: member.login, authType: 'member' } })
    return c.json({ data: { login: 'admin', authType: 'master' } })
  })
  app.get('/api/v1/identity/workers', async (c) => {
    const rawFilters = c.req.queries('label') ?? []
    if (rawFilters.length > MAX_WORKER_LABELS)
      throw new OfControlError(400, `At most ${MAX_WORKER_LABELS} label filters are allowed`)
    const filters = rawFilters.map(parseWorkerLabelFilter)
    const params: unknown[] = [c.get('member')?.login ?? null]
    let labelSql = ''
    for (const filter of filters) {
      const keyParam = params.push(filter.key)
      const valueParam = params.push(filter.value)
      labelSql += ` and w.labels->>$${keyParam} = $${valueParam}`
    }
    const workerRows = await rows(
      deps,
      `select w.id as "workerId",w.name,w.cluster_id as "cellId",w.team_id as "teamId",t.role,w.labels
      from plane_team_members t join plane_workers w using (team_id)
      where t.login=$1${labelSql} order by w.team_id,w.name`,
      params
    )
    const workers = workerRows.map((worker) => ({
      workerId: worker.workerId,
      name: worker.name,
      cellId: worker.cellId,
      teamId: worker.teamId,
      role: worker.role,
      labels: parseWorkerLabels(worker.labels),
    }))
    const teams = await rows(
      deps,
      'select team_id as "teamId",role from plane_team_members where login=$1 order by team_id',
      [c.get('member')?.login ?? null]
    )
    const memberKey = c.get('memberApiKey')
    if (memberKey?.teams) {
      const included = new Set(memberKey.teams)
      return c.json({
        data: {
          workers: workers.filter((worker) => included.has(String(worker.teamId))),
          teams: teams.filter((team) => included.has(String(team.teamId))),
        },
      })
    }
    return c.json({ data: { workers, teams } })
  })
  app.get(base, async (c) => {
    const members = await rows(
      deps,
      `select m.login,m.revoked_at as "revokedAt",coalesce(
      jsonb_object_agg(t.team_id,t.role) filter(where t.team_id is not null),'{}'::jsonb) grants
      from plane_members m left join plane_team_members t using(login) group by m.login order by m.login`
    )
    return c.json({ data: { members } })
  })
  app.get('/api/v1/teams/:teamId/members', async (c) => {
    const id = c.req.param('teamId')
    const [team] = await rows(deps, 'select team_id from plane_teams where team_id=$1', [id])
    if (!team) throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
    const members = await rows(
      deps,
      `select tm.login,tm.role,m.revoked_at as "revokedAt"
         from plane_team_members tm join plane_members m using(login)
        where tm.team_id=$1 order by tm.login`,
      [id]
    )
    return c.json({ data: { teamId: id, members } })
  })
  app.post(base, async (c) => {
    const body = parse(createMemberInput, await readJson(c))
    auditHint(c, {
      teamId: body.teamId,
      resourceKind: 'member',
      resourceId: body.login,
      details: { role: body.role },
    })
    const credential = newCredential()
    // The login is shared with console users: an owner or admin user of the
    // same name blocks it, so does a login a renamed user gave up, and a new
    // member is a member user too.
    const [created] = await rows(
      deps,
      `with account as (
      insert into plane_members(login,credential_hash)
      select $1,$2 from plane_teams
       where team_id=$3 and not exists (select 1 from plane_users where login=$1)
         and not exists (select 1 from plane_retired_logins where login=$1)
         and $1 <> 'master'
      on conflict(login) do nothing returning login),
      grant_row as (
      insert into plane_team_members(login,team_id,role) select login,$3,$4 from account returning login)
      insert into plane_users(login,platform_role,created_by)
      select login,'member',$5 from grant_row returning login`,
      [
        body.login,
        sha256(credential),
        body.teamId,
        body.role,
        c.get('consoleSession')?.login ?? 'master',
      ]
    )
    if (!created) throw new OfControlError(409, 'Login already exists or team no longer exists')
    return c.json({ data: { login: body.login, credential } }, 201)
  })
  app.post(base + '/:login/rotate', async (c) => {
    const credential = newCredential()
    // Rotation is the compromise response: everything minted under the old
    // credential must end with it. Console sessions already die here; the
    // member's ofp_ API keys were created with no credential fingerprint to
    // rebind, so they are revoked the way member deletion revokes them.
    // All of it commits together: a crash between the credential write and
    // the revocations would otherwise leave sessions or keys alive under a
    // credential the operator was told is dead, or return a 500 after killing
    // the old credential while the new one was never handed out.
    const rotated = await withTransaction(deps, async (db) => {
      const [account] = await rows(
        db,
        'update plane_members set credential_hash=$2 where login=$1 and revoked_at is null returning login',
        [c.req.param('login'), sha256(credential)]
      )
      if (!account) throw new OfControlError(404, 'Active member not found')
      const { rowCount: memberApiKeysRevoked } = await db.query(
        'update plane_member_api_keys set revoked_at=now() where login=$1 and revoked_at is null',
        [account.login]
      )
      // A rotated credential ends every console session it opened.
      const sessionsRevoked = await revokePrincipalSessions(db, 'member', String(account.login))
      return { login: String(account.login), memberApiKeysRevoked, sessionsRevoked }
    })
    if (rotated.sessionsRevoked || rotated.memberApiKeysRevoked)
      auditHint(c, {
        details: {
          sessionsRevoked: rotated.sessionsRevoked,
          memberApiKeysRevoked: rotated.memberApiKeysRevoked,
        },
      })
    return c.json({ data: { login: rotated.login, credential } })
  })
  app.delete(base + '/:login', async (c) => {
    const deleted = await withTransaction(deps, async (db) => {
      const [account] = await rows(
        db,
        'update plane_members set revoked_at=coalesce(revoked_at,now()) where login=$1 returning login',
        [c.req.param('login')]
      )
      if (!account) throw new OfControlError(404, 'Member not found')
      await db.query(
        'update plane_users set disabled_at=coalesce(disabled_at,now()) where login=$1',
        [account.login]
      )
      const { rowCount: memberApiKeysRevoked } = await db.query(
        'update plane_member_api_keys set revoked_at=now() where login=$1 and revoked_at is null',
        [account.login]
      )
      const sessionsRevoked = await revokePrincipalSessions(db, 'member', String(account.login))
      return { login: String(account.login), memberApiKeysRevoked, sessionsRevoked }
    })
    if (deleted.sessionsRevoked || deleted.memberApiKeysRevoked)
      auditHint(c, {
        details: {
          ...(deleted.sessionsRevoked ? { sessionsRevoked: deleted.sessionsRevoked } : {}),
          ...(deleted.memberApiKeysRevoked
            ? { memberApiKeysRevoked: deleted.memberApiKeysRevoked }
            : {}),
        },
      })
    return c.json({
      data: { login: deleted.login, memberApiKeysRevoked: deleted.memberApiKeysRevoked ?? 0 },
    })
  })
  app.put(grantPath, async (c) => {
    const body = parse(grantMemberRoleInput, await readJson(c))
    const result = await withTransaction(deps, async (db) => {
      const id = c.req.param('teamId')
      const login = c.req.param('login')
      const [team] = await rows(db, 'select team_id from plane_teams where team_id=$1 for update', [
        id,
      ])
      if (!team) throw new OfControlError(404, 'Team or active member not found')
      if (!isMaster(c)) {
        const callerRole = await lockedActiveTeamRole(db, id, c.get('member')?.login ?? '')
        if (!callerRole || !canManageTeamWithRole(callerRole))
          throw new OfControlError(
            403,
            'Membership governance requires the team owner role with the member credential or a console session',
            'OF_TEAM_OWNER_REQUIRED'
          )
      }
      const [account] = await rows(
        db,
        'select login from plane_members where login=$1 and revoked_at is null for share',
        [login]
      )
      if (!account) throw new OfControlError(404, 'Team or active member not found')
      const [existing] = await rows(
        db,
        'select role from plane_team_members where team_id=$1 and login=$2 for update',
        [id, login]
      )
      if (existing?.role === 'owner' && body.role !== 'owner' && !isMaster(c)) {
        const [owners] = await rows(
          db,
          `select count(*)::int as count
             from plane_team_members tm join plane_members m on m.login=tm.login and m.revoked_at is null
            where tm.team_id=$1 and tm.role='owner'`,
          [id]
        )
        if (Number(owners?.count ?? 0) === 1) {
          throw new OfControlError(
            409,
            'The last team owner cannot be demoted by a team owner; an instance owner or admin can do it',
            'OF_TEAM_LAST_OWNER'
          )
        }
      }
      const [grant] = await rows(
        db,
        `insert into plane_team_members(team_id,login,role) values ($1,$2,$3)
         on conflict(login,team_id) do update set role=excluded.role returning role`,
        [id, login, body.role]
      )
      return { grant, previousRole: existing?.role == null ? null : String(existing.role) }
    })
    auditHint(c, {
      teamId: c.req.param('teamId'),
      resourceKind: 'member',
      resourceId: c.req.param('login'),
      details: { role: body.role, previousRole: result.previousRole },
    })
    return c.json({ data: result.grant })
  })
  app.delete(grantPath, async (c) => {
    const result = await withTransaction(deps, async (db) => {
      const id = c.req.param('teamId')
      const login = c.req.param('login')
      const [team] = await rows(db, 'select team_id from plane_teams where team_id=$1 for update', [
        id,
      ])
      if (!team) throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
      if (!isMaster(c)) {
        const callerRole = await lockedActiveTeamRole(db, id, c.get('member')?.login ?? '')
        if (!callerRole || !canManageTeamWithRole(callerRole))
          throw new OfControlError(
            403,
            'Membership governance requires the team owner role with the member credential or a console session',
            'OF_TEAM_OWNER_REQUIRED'
          )
      }
      const [existing] = await rows(
        db,
        'select role from plane_team_members where team_id=$1 and login=$2 for update',
        [id, login]
      )
      if (existing?.role === 'owner' && !isMaster(c)) {
        const [owners] = await rows(
          db,
          `select count(*)::int as count
             from plane_team_members tm join plane_members m on m.login=tm.login and m.revoked_at is null
            where tm.team_id=$1 and tm.role='owner'`,
          [id]
        )
        if (Number(owners?.count ?? 0) === 1) {
          throw new OfControlError(
            409,
            'The last team owner cannot be removed by a team owner; an instance owner or admin can do it',
            'OF_TEAM_LAST_OWNER'
          )
        }
      }
      if (existing)
        await db.query('delete from plane_team_members where team_id=$1 and login=$2', [id, login])
      return { previousRole: existing?.role == null ? null : String(existing.role) }
    })
    auditHint(c, {
      teamId: c.req.param('teamId'),
      resourceKind: 'member',
      resourceId: c.req.param('login'),
      details: { previousRole: result.previousRole },
    })
    return c.json({ data: { removed: true } })
  })
}
