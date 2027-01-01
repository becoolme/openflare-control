import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  isMaster,
  parse,
  readJson,
  rows,
  sha256,
  withTransaction,
} from './context.js'
import { auditHint, insertAuditEvent, requestIdOf, requestIp } from '../audit.js'
import {
  type ConsoleSession,
  type SessionPrincipal,
  callerPrincipal,
  limiterAddress,
  platformKind,
  principalActor,
  publicId,
  revokePrincipalSessions,
  userSessionFingerprint,
  verifyCredentials,
} from './authSessions.js'
import {
  type AttemptKey,
  recordAttemptFailure,
  releaseAttempt,
  reserveAttempt,
} from '../mfa/attempts.js'
import { hashPassword, passwordProblem, PASSWORD_MAX_LENGTH } from '../auth/password.js'
import { secondFactorExistsSql } from '../mfa/store.js'
import { revokeMemberCredentialGrants } from '../mcp/principal.js'
import { rekeySecondFactors } from '../mfa/rekey.js'
import { emailDeliveryAvailable, sendAccountEmail } from './accountLinks.js'
import { loadStepUpPolicy } from '../stepUp/enforce.js'
import { sqlFragment } from '../sqlFragment.js'

/**
 * Console users (multi-user sign-in, phase 1): `plane_users` rows, their
 * passwords and profiles. See the table comment in schema.sql.
 *
 *  - `GET/POST /api/v1/users`, `GET/PATCH /api/v1/users/:login`: managed by
 *    an owner or admin (the master principal). Only an owner — or the master
 *    token — may create, change or grant the owner and admin roles, and the
 *    last enabled owner can be neither demoted nor disabled.
 *  - `POST /api/v1/auth/password`: any signed-in user sets or changes its own
 *    password, proving the current credential (the legacy console password
 *    or `ofm_` credential while it has none). Every other session of the
 *    user ends; the current one is carried over to the new credential.
 *  - `GET/PATCH /api/v1/auth/profile`: the caller's own display name and
 *    email. Email is the channel self-service password reset sends links
 *    to, so changing it proves the current password (or, while the user has
 *    none, its legacy credential or a fresh second-factor confirmation),
 *    spends the user's open self-service reset links and, when email can go
 *    out, tells the old address.
 *
 *  - `POST /api/v1/users/:login/rename`: a user renames itself, or an owner
 *    or admin renames another user. The old login is retired for good.
 *
 * Second factors, sessions and attempt counters are keyed by
 * `(principal kind, login)`. Moving a user between the member role and
 * owner/admin, or renaming it, moves its second factors to the new key
 * (mfa/rekey.ts) and ends its sessions; a self-rename carries the current
 * session over.
 */

export const PLATFORM_ROLES = ['owner', 'admin', 'member'] as const
export type PlatformRole = (typeof PLATFORM_ROLES)[number]

export const userLoginSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/)
const roleSchema = z.enum(PLATFORM_ROLES)
export const emailSchema = z.string().trim().toLowerCase().email().max(254)
export const displayNameSchema = z.string().trim().min(1).max(100)
export const passwordSchema = z.string().min(1).max(PASSWORD_MAX_LENGTH)

export const createUserInput = z
  .object({
    login: userLoginSchema,
    role: roleSchema,
    password: passwordSchema,
    email: emailSchema.nullable().optional(),
    displayName: displayNameSchema.nullable().optional(),
  })
  .strict()

/** Logins nobody may take: `admin` is the installation's first owner (the
 * master token and legacy console password act as it) and `master` is how
 * the audit log names that identity. */
export const RESERVED_LOGINS = new Set(['admin', 'master'])

export const renameUserInput = z.object({ login: userLoginSchema }).strict()

export const updateUserInput = z
  .object({
    role: roleSchema.optional(),
    disabled: z.boolean().optional(),
    email: emailSchema.nullable().optional(),
    displayName: displayNameSchema.nullable().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Nothing to change')

export const changePasswordInput = z
  .object({
    currentPassword: passwordSchema,
    newPassword: passwordSchema,
  })
  .strict()

export const updateProfileInput = z
  .object({
    email: emailSchema.nullable().optional(),
    displayName: displayNameSchema.nullable().optional(),
    /** Needed to change `email`: the current password, or while the user has
     *  none the legacy credential it signed in with. */
    currentPassword: passwordSchema.optional(),
  })
  .strict()
  .refine((body) => body.email !== undefined || body.displayName !== undefined, 'Nothing to change')

const iso = (value: unknown): string | null =>
  value == null ? null : new Date(value as string | Date).toISOString()

const USER_COLUMNS = `u.login, u.email, u.display_name, u.platform_role, u.disabled_at,
  u.created_at, u.created_by, u.last_sign_in_at, u.password_updated_at,
  (u.password_hash is not null) as has_password,
  ${secondFactorExistsSql(`case when u.platform_role = 'member' then 'member' else 'admin' end`, 'u.login')} as has_factor`

export function mapUser(row: Record<string, unknown>) {
  return {
    login: String(row.login),
    email: row.email == null ? null : String(row.email),
    displayName: row.display_name == null ? null : String(row.display_name),
    role: String(row.platform_role) as PlatformRole,
    disabled: row.disabled_at != null,
    disabledAt: iso(row.disabled_at),
    hasPassword: row.has_password === true,
    hasSecondFactor: row.has_factor === true,
    createdAt: iso(row.created_at),
    createdBy: row.created_by == null ? null : String(row.created_by),
    lastSignInAt: iso(row.last_sign_in_at),
    passwordUpdatedAt: iso(row.password_updated_at),
  }
}

export async function loadUser(db: AdminDeps | PoolClient, login: string, lock = false) {
  const [row] = await rows(
    db,
    `select ${USER_COLUMNS} from plane_users u where u.login=$1${lock ? ' for update' : ''}`,
    [login]
  )
  return row
}

/** Role of the caller managing users: the master token acts as an owner. */
export async function managerRole(c: Context, deps: AdminDeps): Promise<PlatformRole> {
  if (!isMaster(c))
    throw new OfControlError(
      403,
      'Managing users requires an owner or admin',
      'OF_USERS_ADMIN_ONLY'
    )
  const session = c.get('consoleSession')
  if (!session) return 'owner'
  const [row] = await rows(deps, 'select platform_role from plane_users where login=$1', [
    session.login,
  ])
  // Sessions only stay alive while their user row is an enabled owner/admin;
  // a missing row fails closed rather than defaulting to a role.
  if (!row)
    throw new OfControlError(
      403,
      'Managing users requires an owner or admin',
      'OF_USERS_ADMIN_ONLY'
    )
  return row.platform_role as PlatformRole
}

const privileged = (role: string) => role === 'owner' || role === 'admin'

/**
 * Re-read the acting manager's role inside the mutation transaction, under
 * a share lock on its `plane_users` row. `managerRole` snapshots the role
 * at admission; a manager demoted (or disabled) after that snapshot but
 * before the transaction commits must fail here instead of completing one
 * privileged action on the stale decision. The share lock linearizes
 * against a concurrent demotion: either the demotion commits first and
 * the fresh row is read, or it waits for this transaction to commit. The
 * master token has no session row and acts as owner, as in `managerRole`.
 */
export async function lockedManagerRole(c: Context, db: PoolClient): Promise<PlatformRole> {
  if (!isMaster(c))
    throw new OfControlError(
      403,
      'Managing users requires an owner or admin',
      'OF_USERS_ADMIN_ONLY'
    )
  const session = c.get('consoleSession')
  if (!session) return 'owner'
  const [row] = await rows(
    db,
    'select platform_role, disabled_at from plane_users where login=$1 for share',
    [session.login]
  )
  if (!row || row.disabled_at != null || !privileged(String(row.platform_role)))
    throw new OfControlError(
      403,
      'Managing users requires an owner or admin',
      'OF_USERS_ADMIN_ONLY'
    )
  return row.platform_role as PlatformRole
}

export function requireOwnerFor(manager: PlatformRole, ...roles: Array<string | undefined>): void {
  if (manager !== 'owner' && roles.some((role) => role !== undefined && privileged(role)))
    throw new OfControlError(
      403,
      'Only an owner can manage owners and admins',
      'OF_USERS_OWNER_REQUIRED'
    )
}

function emailConflict(error: unknown): never {
  if ((error as { code?: string }).code === '23505')
    throw new OfControlError(409, 'That email belongs to another user', 'OF_USER_EMAIL_TAKEN')
  throw error
}

/** Insert a console user with a password, inside a transaction. A login is
 * never reused, not even one a member principal held or a renamed user gave
 * up (409 OF_USER_EXISTS); emails are unique (409 OF_USER_EMAIL_TAKEN). A
 * member user also gets its member principal, whose credential is random and
 * never revealed: the user signs in with the password. */
export async function insertUser(
  db: PoolClient,
  user: {
    login: string
    email: string | null
    displayName: string | null
    role: PlatformRole
    passwordHash: string
    createdBy: string
  }
): Promise<void> {
  if (RESERVED_LOGINS.has(user.login))
    throw new OfControlError(409, `The login \`${user.login}\` is reserved`, 'OF_USER_EXISTS')
  const [inserted] = await rows(
    db,
    `insert into plane_users
       (login, email, display_name, platform_role, password_hash, password_updated_at, created_by)
     values ($1, $2, $3, $4, $5, now(), $6)
     on conflict (login) do nothing returning login`,
    [user.login, user.email, user.displayName, user.role, user.passwordHash, user.createdBy]
  ).catch(emailConflict)
  const [taken] = inserted
    ? await rows(
        db,
        `select 1 from plane_members where login=$1
         union all select 1 from plane_retired_logins where login=$1 limit 1`,
        [user.login]
      )
    : [true]
  if (taken) throw new OfControlError(409, 'Login already exists', 'OF_USER_EXISTS')
  if (user.role === 'member')
    await db.query('insert into plane_members (login, credential_hash) values ($1, $2)', [
      user.login,
      sha256('ofm_' + randomBytes(32).toString('hex')),
    ])
}

/** True when `login` is or was held by a user or member principal, or is
 * reserved. */
async function loginUnavailable(db: PoolClient, login: string): Promise<boolean> {
  if (RESERVED_LOGINS.has(login)) return true
  const [row] = await rows(
    db,
    `select 1 from plane_users where login=$1
     union all select 1 from plane_members where login=$1
     union all select 1 from plane_retired_logins where login=$1
     limit 1`,
    [login]
  )
  return Boolean(row)
}

function loginConflict(error: unknown): never {
  if ((error as { code?: string; constraint?: string }).code === '23505')
    throw new OfControlError(409, 'Login already exists', 'OF_USER_EXISTS')
  throw error
}

/** Move a user between the member role and owner/admin. Inside the
 * transaction, with the user row locked. */
async function changeRoleKind(
  deps: AdminDeps,
  db: PoolClient,
  login: string,
  fromRole: string,
  toRole: string,
  current: Record<string, unknown>
) {
  const hasPassword = current.has_password === true
  if (login === 'admin')
    throw new OfControlError(
      409,
      'The `admin` user cannot become a member',
      'OF_USER_LOGIN_RESERVED'
    )
  if (!hasPassword)
    // Its only sign-in is the legacy credential of the old kind.
    throw new OfControlError(
      409,
      'The user must set a password before moving between member and owner/admin',
      'OF_PASSWORD_REQUIRED'
    )
  const fromKind = platformKind(fromRole)
  const toKind = platformKind(toRole)
  const revoked = await revokeUserAccess(db, login, fromRole)
  if (toKind === 'admin') {
    // Admins hold every permission; stale team grants would come back if
    // the user were later made a member again.
    await db.query('delete from plane_team_members where login=$1', [login])
  } else {
    await db.query(
      `update plane_users set session_epoch=replace(gen_random_uuid()::text, '-', '') where login=$1`,
      [login]
    )
    // A random, never-revealed credential: the user signs in with its
    // password. A disabled user's principal stays revoked.
    await db.query(
      `insert into plane_members (login, credential_hash, revoked_at) values ($1, $2, $3)
       on conflict (login) do update
         set revoked_at=excluded.revoked_at, credential_hash=excluded.credential_hash`,
      [login, sha256('ofm_' + randomBytes(32).toString('hex')), current.disabled_at ?? null]
    )
  }
  const moved = await rekeySecondFactors(
    db,
    deps.secrets.hmacSha256Hex,
    deps.secrets,
    { kind: fromKind, login },
    { kind: toKind, login }
  )
  return { revoked, moved }
}

/** Refuse leaving the installation without an enabled owner. Runs inside
 * the transaction, after the target row is locked. */
async function assertAnotherOwner(db: PoolClient, login: string): Promise<void> {
  // Serialize concurrent demotions of the last two owners.
  await db.query(`select pg_advisory_xact_lock(hashtext('openflare-plane-owners'))`)
  const [other] = await rows(
    db,
    `select 1 from plane_users
      where platform_role='owner' and disabled_at is null and login <> $1 limit 1`,
    [login]
  )
  if (!other)
    throw new OfControlError(409, 'The installation needs at least one owner', 'OF_LAST_OWNER')
}

interface RevokedAccess {
  sessionsRevoked: number
  memberApiKeysRevoked: number
  apiKeysRevoked: number
}

/** End every live credential of a user: sessions; for an owner or admin the
 * `ofk_` API keys its sessions minted (`of login` included); for a member
 * user its credential (so the legacy `ofm_` stops), member API keys and MCP
 * grants made from the bare credential. */
async function revokeUserAccess(
  db: PoolClient,
  login: string,
  role: string
): Promise<RevokedAccess> {
  const kind = platformKind(role)
  if (kind === 'admin') {
    await db.query(
      `update plane_users set session_epoch=replace(gen_random_uuid()::text, '-', '') where login=$1`,
      [login]
    )
    const { rowCount } = await db.query(
      'update plane_api_keys set revoked_at=now() where created_by=$1 and revoked_at is null',
      [login]
    )
    return {
      sessionsRevoked: await revokePrincipalSessions(db, 'admin', login),
      memberApiKeysRevoked: 0,
      apiKeysRevoked: rowCount ?? 0,
    }
  }
  await db.query('update plane_members set revoked_at=coalesce(revoked_at, now()) where login=$1', [
    login,
  ])
  const { rowCount } = await db.query(
    'update plane_member_api_keys set revoked_at=now() where login=$1 and revoked_at is null',
    [login]
  )
  await revokeMemberCredentialGrants(db, login)
  return {
    sessionsRevoked: await revokePrincipalSessions(db, 'member', login),
    memberApiKeysRevoked: rowCount ?? 0,
    apiKeysRevoked: 0,
  }
}

/** Re-auth attempts share the persisted buckets of MFA enrollment and member
 * API key minting, so a session token alone cannot guess the password at
 * speed through any of them. */
function reauthAttemptKey(session: ConsoleSession): AttemptKey {
  return {
    kind: session.kind,
    login: session.login,
    address: session.ip ? limiterAddress(session.ip) : null,
    sessionId: publicId(session.idHash),
  }
}

function reauthRateLimited(c: Context, retryAfter: number): Response {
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

/**
 * Prove the caller's current credential for a sensitive change of its own
 * account (`purpose` names it in the audit row). Wrong answers count against
 * the shared re-auth buckets; past them the result is a 429 response to
 * return as is. A wrong answer throws 401 OF_REAUTH_FAILED.
 */
async function proveCurrentPassword(
  c: Context,
  deps: AdminDeps,
  session: ConsoleSession,
  password: string,
  purpose: 'password_change' | 'email_change'
): Promise<{ legacy: boolean } | Response> {
  const principal: SessionPrincipal = { kind: session.kind, login: session.login }
  const attempt = reauthAttemptKey(session)
  const wait = await reserveAttempt(deps.pool, attempt)
  if (wait > 0) return reauthRateLimited(c, wait)
  const proved = await verifyCredentials(deps, principal.login, password).catch(
    async (error: unknown) => {
      // Busy, not a wrong password: give the attempt back.
      await releaseAttempt(deps.pool, attempt)
      throw error
    }
  )
  if (
    !proved ||
    proved.principal.kind !== principal.kind ||
    proved.principal.login !== principal.login
  ) {
    const { lockedForSeconds: locked } = await recordAttemptFailure(deps.pool, attempt)
    await insertAuditEvent(deps.pool, {
      actorKind: principal.kind,
      actorId: principalActor(principal).id,
      action: 'auth.reauth.failed',
      resourceKind: 'user',
      resourceId: principal.login,
      outcome: 'failed',
      requestId: requestIdOf(c),
      sourceIp: requestIp(c),
      details: {
        method: 'password',
        purpose,
        ...(locked ? { lockedForSeconds: locked } : {}),
      },
    }).catch(() => {})
    if (locked) return reauthRateLimited(c, locked)
    throw new OfControlError(401, 'The current password is incorrect', 'OF_REAUTH_FAILED')
  }
  await releaseAttempt(deps.pool, attempt)
  return { legacy: proved.legacy }
}

/** Tell the old address that the account's email changed. Runs after the
 * response; a failure is logged only, the change is committed. */
function notifyEmailChanged(deps: AdminDeps, login: string, oldEmail: string): void {
  if (!emailDeliveryAvailable(deps)) return
  void sendAccountEmail(
    deps,
    oldEmail,
    'Your OpenFlare console email address was changed',
    [
      `The email address of the OpenFlare console user "${login}" at ${deps.consolePublicOrigin} was changed on ${new Date().toUTCString()}.`,
      '',
      'This address no longer receives password reset links for that user.',
      'If you did not make this change, contact an owner or admin of the installation: they can disable the user, set its email back and issue a password reset link.',
    ].join('\n')
  ).catch((error: unknown) => {
    // ignore: the change is committed and the response already sent; the operator sees the log.
    console.error(
      '[openflare-plane] email change notice failed:',
      error instanceof Error ? error.message : error
    )
  })
}

/** The console session proved a second factor within the step-up policy's
 * grace minutes. */
async function freshStepUp(c: Context, deps: AdminDeps, session: ConsoleSession) {
  if (!session.hasFactor || session.stepUpAgeSeconds === null) return false
  const policy = c.get('stepUpPolicy') ?? (await loadStepUpPolicy(deps.pool))
  return session.stepUpAgeSeconds < policy.graceMinutes * 60
}

export function registerUsers(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/users', async (c) => {
    await managerRole(c, deps)
    const list = await rows(
      deps,
      `select ${USER_COLUMNS} from plane_users u
        order by case u.platform_role when 'owner' then 0 when 'admin' then 1 else 2 end, u.login`
    )
    return c.json({ data: { users: list.map(mapUser) } })
  })

  app.get('/api/v1/users/:login', async (c) => {
    await managerRole(c, deps)
    const row = await loadUser(deps, parse(userLoginSchema, c.req.param('login')))
    if (!row) throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
    return c.json({ data: mapUser(row) })
  })

  app.post('/api/v1/users', async (c) => {
    const manager = await managerRole(c, deps)
    const body = parse(createUserInput, await readJson(c))
    requireOwnerFor(manager, body.role)
    if (RESERVED_LOGINS.has(body.login))
      throw new OfControlError(409, `The login \`${body.login}\` is reserved`, 'OF_USER_EXISTS')
    const problem = passwordProblem(body.password, body.login, body.email ?? undefined)
    if (problem) throw new OfControlError(400, problem, 'OF_PASSWORD_WEAK')
    const passwordHash = await hashPassword(body.password)
    const actor = c.get('consoleSession')?.login ?? 'master'
    auditHint(c, {
      resourceKind: 'user',
      resourceId: body.login,
      details: { role: body.role, email: body.email ?? null },
    })
    const created = await withTransaction(deps, async (db) => {
      // Password hashing ran between the admission snapshot and here; the
      // manager's grant is re-proved under its row lock before acting.
      requireOwnerFor(await lockedManagerRole(c, db), body.role)
      await insertUser(db, {
        login: body.login,
        email: body.email ?? null,
        displayName: body.displayName ?? null,
        role: body.role,
        passwordHash,
        createdBy: actor,
      })
      return loadUser(db, body.login)
    })
    return c.json({ data: mapUser(created!) }, 201)
  })

  app.patch('/api/v1/users/:login', async (c) => {
    await managerRole(c, deps)
    const login = parse(userLoginSchema, c.req.param('login'))
    const body = parse(updateUserInput, await readJson(c))
    const self = c.get('consoleSession')?.login === login
    const result = await withTransaction(deps, async (db) => {
      // Lock the manager and target rows in login order: two managers
      // patching each other concurrently must not deadlock on the pair.
      const managerLogin = c.get('consoleSession')?.login
      let managerNow: PlatformRole | undefined
      if (managerLogin && managerLogin !== login && managerLogin < login)
        managerNow = await lockedManagerRole(c, db)
      const current = await loadUser(db, login, true)
      if (!current) throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
      const fromRole = String(current.platform_role)
      requireOwnerFor(managerNow ?? (await lockedManagerRole(c, db)), fromRole, body.role)
      const changes: Record<string, unknown> = {}
      let revoked: RevokedAccess = {
        sessionsRevoked: 0,
        memberApiKeysRevoked: 0,
        apiKeysRevoked: 0,
      }
      if (body.role !== undefined && body.role !== fromRole) {
        if (fromRole === 'owner') await assertAnotherOwner(db, login)
        if (platformKind(body.role) !== platformKind(fromRole)) {
          const kindChange = await changeRoleKind(deps, db, login, fromRole, body.role, current)
          revoked = kindChange.revoked
          changes.secondFactorsMoved = kindChange.moved
        }
        await db.query('update plane_users set platform_role=$2 where login=$1', [login, body.role])
        changes.role = { from: fromRole, to: body.role }
      }
      if (body.disabled !== undefined && body.disabled !== (current.disabled_at != null)) {
        if (body.disabled) {
          if (self)
            throw new OfControlError(409, 'You cannot disable yourself', 'OF_USER_SELF_DISABLE')
          if (fromRole === 'owner') await assertAnotherOwner(db, login)
          await db.query('update plane_users set disabled_at=now() where login=$1', [login])
          const disabled = await revokeUserAccess(db, login, body.role ?? fromRole)
          revoked = {
            sessionsRevoked: revoked.sessionsRevoked + disabled.sessionsRevoked,
            memberApiKeysRevoked: revoked.memberApiKeysRevoked + disabled.memberApiKeysRevoked,
            apiKeysRevoked: revoked.apiKeysRevoked + disabled.apiKeysRevoked,
          }
        } else {
          await db.query('update plane_users set disabled_at=null where login=$1', [login])
          if (platformKind(body.role ?? fromRole) === 'member') {
            // Re-enabled members get a fresh random credential: a legacy
            // `ofm_` that was valid before the disable stays dead.
            await db.query(
              `insert into plane_members (login, credential_hash) values ($1, $2)
               on conflict (login) do update set revoked_at=null, credential_hash=excluded.credential_hash`,
              [login, sha256('ofm_' + randomBytes(32).toString('hex'))]
            )
          }
        }
        changes.disabled = body.disabled
      }
      if (body.email !== undefined || body.displayName !== undefined) {
        await db
          .query(
            `update plane_users
                set email = case when $2 then $3 else email end,
                    display_name = case when $4 then $5 else display_name end
              where login=$1`,
            [
              login,
              body.email !== undefined,
              body.email ?? null,
              body.displayName !== undefined,
              body.displayName ?? null,
            ]
          )
          .catch(emailConflict)
        if (body.email !== undefined) changes.email = body.email
        if (body.displayName !== undefined) changes.displayName = body.displayName
      }
      return { user: await loadUser(db, login), changes, revoked }
    })
    auditHint(c, {
      resourceKind: 'user',
      resourceId: login,
      details: {
        ...result.changes,
        ...(result.revoked.sessionsRevoked
          ? { sessionsRevoked: result.revoked.sessionsRevoked }
          : {}),
        // `…Count` names: the audit redactor drops values of `apiKey`-like keys.
        ...(result.revoked.memberApiKeysRevoked
          ? { revokedMemberApiKeyCount: result.revoked.memberApiKeysRevoked }
          : {}),
        ...(result.revoked.apiKeysRevoked
          ? { revokedApiKeyCount: result.revoked.apiKeysRevoked }
          : {}),
      },
    })
    return c.json({ data: mapUser(result.user!) })
  })

  app.post('/api/v1/users/:login/rename', async (c) => {
    const login = parse(userLoginSchema, c.req.param('login'))
    const body = parse(renameUserInput, await readJson(c))
    const session = c.get('consoleSession')
    const self = session?.login === login
    // Anyone renames itself; renaming someone else is user management.
    const manager = self ? null : await managerRole(c, deps)
    if (login === 'admin')
      throw new OfControlError(409, 'The `admin` user cannot be renamed', 'OF_USER_LOGIN_RESERVED')
    const to = body.login
    if (to === login) throw new OfControlError(400, 'That is already the login', 'OF_BAD_REQUEST')
    const result = await withTransaction(deps, async (db) => {
      // Same login-ordered manager/target locking as the patch route.
      let managerNow: PlatformRole | undefined
      if (manager && session && session.login !== login && session.login < login)
        managerNow = await lockedManagerRole(c, db)
      const current = await loadUser(db, login, true)
      if (!current) throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
      const role = String(current.platform_role)
      if (manager) requireOwnerFor(managerNow ?? (await lockedManagerRole(c, db)), role)
      if (self && current.disabled_at != null)
        throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
      if (await loginUnavailable(db, to))
        throw new OfControlError(409, 'Login already exists', 'OF_USER_EXISTS')
      const kind = platformKind(role)
      await db.query('savepoint user_rename')
      try {
        // plane_members first: its team grants and member API keys follow
        // through `on update cascade`.
        await db.query('update plane_members set login=$2 where login=$1', [login, to])
        await db.query('update plane_users set login=$2 where login=$1', [login, to])
      } catch (error) {
        await db.query('rollback to savepoint user_rename').catch(() => {
          // ignore: loginConflict below rethrows the original error, and the
          // caller's transaction rolls back if the savepoint is gone.
        })
        loginConflict(error)
      }
      await db.query('insert into plane_retired_logins (login, renamed_to) values ($1, $2)', [
        login,
        to,
      ])
      // MCP grants a member made keep working (they follow its credential);
      // keep their principal id in step so revocation by login finds them.
      for (const table of ['plane_oauth_tokens', 'plane_oauth_authorization_codes'])
        await db.query(
          `update ${sqlFragment(table)} set principal_id=$2 where principal_type='member' and principal_id=$1`,
          [login, to]
        )
      // `ofk_` keys an owner or admin minted stay theirs, so disabling the
      // renamed user still revokes them.
      await db.query('update plane_api_keys set created_by=$2 where created_by=$1', [login, to])
      await db.query('update plane_invites set created_by=$2 where created_by=$1', [login, to])
      const moved = await rekeySecondFactors(
        db,
        deps.secrets.hmacSha256Hex,
        deps.secrets,
        { kind, login },
        { kind, login: to }
      )
      // Sessions stay keyed by the old login, so they end; a self-rename
      // carries the current one over. An admin's session fingerprint binds
      // the login, a member's is its (unchanged) credential hash.
      let carried = false
      if (self && session) {
        const [epoch] = await rows(
          db,
          `select u.session_epoch, m.credential_hash from plane_users u
             left join plane_members m on m.login = u.login
            where u.login=$1`,
          [to]
        )
        const fingerprint =
          kind === 'admin'
            ? userSessionFingerprint(deps, to, String(epoch!.session_epoch))
            : String(epoch!.credential_hash)
        const { rowCount } = await db.query(
          `update plane_console_sessions set login=$2, credential_fingerprint=$3
            where id_hash=$1 and revoked_at is null`,
          [session.idHash, to, fingerprint]
        )
        carried = Boolean(rowCount)
      }
      const sessionsRevoked = await revokePrincipalSessions(db, kind, login)
      return { user: await loadUser(db, to), moved, sessionsRevoked, carried }
    })
    auditHint(c, {
      resourceKind: 'user',
      resourceId: login,
      details: {
        from: login,
        to,
        self,
        secondFactorsMoved: result.moved,
        ...(result.sessionsRevoked ? { sessionsRevoked: result.sessionsRevoked } : {}),
      },
    })
    return c.json({
      data: {
        user: mapUser(result.user!),
        sessionsRevoked: result.sessionsRevoked,
        sessionContinues: result.carried,
      },
    })
  })

  app.post('/api/v1/auth/password', async (c) => {
    const session = c.get('consoleSession')
    if (!session)
      throw new OfControlError(
        403,
        'Changing a password needs a console session',
        'OF_CONSOLE_SESSION_REQUIRED'
      )
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const body = parse(changePasswordInput, await readJson(c, 8 * 1024))
    const problem = passwordProblem(body.newPassword, principal.login)
    if (problem) throw new OfControlError(400, problem, 'OF_PASSWORD_WEAK')
    const proved = await proveCurrentPassword(
      c,
      deps,
      session,
      body.currentPassword,
      'password_change'
    )
    if (proved instanceof Response) return proved
    const passwordHash = await hashPassword(body.newPassword)
    const result = await withTransaction(deps, async (db) => {
      const [user] = await rows(
        db,
        `update plane_users
            set password_hash=$2, password_updated_at=now(),
                session_epoch=replace(gen_random_uuid()::text, '-', '')
          where login=$1 and disabled_at is null
          returning session_epoch`,
        [principal.login, passwordHash]
      )
      if (!user) throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
      let fingerprint: string
      let apiKeysRevoked = 0
      if (principal.kind === 'member') {
        // The new random credential is the member's session epoch; the old
        // `ofm_` (legacy sign-in, Basic, credential-derived MCP grants) ends.
        fingerprint = sha256('ofm_' + randomBytes(32).toString('hex'))
        const { rowCount } = await db.query(
          'update plane_members set credential_hash=$2 where login=$1 and revoked_at is null',
          [principal.login, fingerprint]
        )
        if (!rowCount) throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
        await revokeMemberCredentialGrants(db, principal.login)
      } else {
        fingerprint = userSessionFingerprint(deps, principal.login, String(user.session_epoch))
        // `ofk_` keys its console sessions minted (`of login` included) end
        // with the old password, like every other session: rotating a
        // leaked password must not leave the leaker a `*` key.
        const { rowCount } = await db.query(
          'update plane_api_keys set revoked_at=now() where created_by=$1 and revoked_at is null',
          [principal.login]
        )
        apiKeysRevoked = rowCount ?? 0
      }
      // Keep the current session on the new credential; end every other.
      await db.query(
        'update plane_console_sessions set credential_fingerprint=$2 where id_hash=$1',
        [session.idHash, fingerprint]
      )
      const sessionsRevoked = await revokePrincipalSessions(
        db,
        principal.kind,
        principal.login,
        session.idHash
      )
      return { sessionsRevoked, apiKeysRevoked }
    })
    auditHint(c, {
      resourceKind: 'user',
      resourceId: principal.login,
      details: {
        first: proved.legacy,
        ...(result.sessionsRevoked ? { sessionsRevoked: result.sessionsRevoked } : {}),
        ...(result.apiKeysRevoked ? { revokedApiKeyCount: result.apiKeysRevoked } : {}),
      },
    })
    return c.json({ data: { changed: true, sessionsRevoked: result.sessionsRevoked } })
  })

  app.get('/api/v1/auth/profile', async (c) => {
    const principal = callerPrincipal(c)
    const row = await loadUser(deps, principal.login)
    if (!row) throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
    return c.json({ data: mapUser(row) })
  })

  app.patch('/api/v1/auth/profile', async (c) => {
    const session = c.get('consoleSession')
    if (!session)
      throw new OfControlError(
        403,
        'Changing the profile needs a console session',
        'OF_CONSOLE_SESSION_REQUIRED'
      )
    const body = parse(updateProfileInput, await readJson(c, 8 * 1024))
    const [current] = await rows(
      deps,
      `select email, (password_hash is not null) as has_password
         from plane_users where login=$1 and disabled_at is null`,
      [session.login]
    )
    if (!current) throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
    const oldEmail = current.email == null ? null : String(current.email)
    const emailChanges = body.email !== undefined && body.email !== oldEmail
    // How the change of the recovery address was confirmed (audit detail).
    let emailProof: 'password' | 'legacy_credential' | 'step_up' | undefined
    if (emailChanges) {
      if (body.currentPassword !== undefined) {
        const proved = await proveCurrentPassword(
          c,
          deps,
          session,
          body.currentPassword,
          'email_change'
        )
        if (proved instanceof Response) return proved
        emailProof = proved.legacy ? 'legacy_credential' : 'password'
      } else if (current.has_password !== true && (await freshStepUp(c, deps, session))) {
        emailProof = 'step_up'
      } else {
        throw new OfControlError(
          403,
          current.has_password === true
            ? 'Changing your email needs your current password (`currentPassword`)'
            : 'Changing your email needs the credential you signed in with (`currentPassword`) or a fresh second-factor confirmation',
          'OF_REAUTH_REQUIRED'
        )
      }
    }
    const resetLinksSpent = await withTransaction(deps, async (db) => {
      const [updated] = await rows(
        db,
        `update plane_users
            set email = case when $2 then $3 else email end,
                display_name = case when $4 then $5 else display_name end
          where login=$1 and disabled_at is null returning login`,
        [
          session.login,
          emailChanges,
          body.email ?? null,
          body.displayName !== undefined,
          body.displayName ?? null,
        ]
      ).catch(emailConflict)
      if (!updated) throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
      if (!emailChanges) return 0
      // Self-service links went to the old address; links an owner or admin
      // generated were handed over directly and stay.
      const { rowCount } = await db.query(
        `update plane_password_resets set used_at=now()
          where login=$1 and used_at is null and created_by is null`,
        [session.login]
      )
      return rowCount ?? 0
    })
    auditHint(c, {
      resourceKind: 'user',
      resourceId: session.login,
      details: {
        ...(emailChanges ? { email: body.email, previousEmail: oldEmail, emailProof } : {}),
        ...(resetLinksSpent ? { resetLinksSpent: resetLinksSpent } : {}),
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
      },
    })
    if (emailChanges && oldEmail) notifyEmailChanged(deps, session.login, oldEmail)
    return c.json({ data: mapUser((await loadUser(deps, session.login))!) })
  })
}
