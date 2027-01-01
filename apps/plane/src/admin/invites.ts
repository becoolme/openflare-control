import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, rows, sha256, withTransaction } from './context.js'
import { auditHint } from '../audit.js'
import { hashPassword, passwordProblem } from '../auth/password.js'
import { principalActor } from './authSessions.js'
import {
  INVITE_TOKEN,
  LinkLimiter,
  auditPublic,
  consoleLink,
  emailDeliveryAvailable,
  linkRateLimited,
  newLinkToken,
  sendAccountEmail,
} from './accountLinks.js'
import {
  RESERVED_LOGINS,
  displayNameSchema,
  emailSchema,
  insertUser,
  loadUser,
  lockedManagerRole,
  managerRole,
  mapUser,
  passwordSchema,
  requireOwnerFor,
  userLoginSchema,
} from './users.js'
import { TEAM_ROLES } from '../teamRoles.js'

/**
 * Invitations (multi-user sign-in, phase 1).
 *
 *  - `POST/GET /api/v1/invites`, `DELETE /api/v1/invites/:id`: an owner or
 *    admin invites an email address as an admin (owners only) or a member,
 *    optionally into one team as viewer, deployer or owner. The link is returned
 *    once and, with SMTP configured, emailed.
 *  - `POST /api/v1/invites/inspect` (public): what an invite offers.
 *  - `POST /api/v1/invites/accept` (public): create the user with the
 *    invite's email and role and a password; the console then signs in.
 *  - `POST /api/v1/auth/invites/accept`: a signed-in member user whose email
 *    is the invite's takes its team grant instead.
 */

export const INVITE_TTL_MS = 7 * 24 * 3600_000
const inviteToken = z.string().regex(INVITE_TOKEN)

export const createInviteInput = z
  .object({
    email: emailSchema,
    platformRole: z.enum(['admin', 'member']).optional(),
    teamId: z.string().min(1).max(64).optional(),
    teamRole: z.enum(TEAM_ROLES).optional(),
  })
  .strict()

export const inspectInviteInput = z.object({ token: inviteToken }).strict()

export const acceptInviteInput = z
  .object({
    token: inviteToken,
    login: userLoginSchema,
    password: passwordSchema,
    displayName: displayNameSchema.nullable().optional(),
  })
  .strict()

export const acceptInviteAsUserInput = z.object({ token: inviteToken }).strict()

const iso = (value: unknown): string | null =>
  value == null ? null : new Date(value as string | Date).toISOString()

function inviteStatus(row: Record<string, unknown>): string {
  if (row.accepted_at != null) return 'accepted'
  if (row.revoked_at != null) return 'revoked'
  return new Date(row.expires_at as string | Date).getTime() <= Date.now() ? 'expired' : 'pending'
}

export function mapInvite(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    email: String(row.email),
    platformRole: String(row.platform_role),
    teamId: row.team_id == null ? null : String(row.team_id),
    teamRole: row.team_role == null ? null : String(row.team_role),
    status: inviteStatus(row),
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    acceptedBy: row.accepted_by == null ? null : String(row.accepted_by),
    acceptedAt: iso(row.accepted_at),
    revokedAt: iso(row.revoked_at),
  }
}

const invalidInvite = () =>
  new OfControlError(
    404,
    'This invitation is invalid, used, revoked or expired',
    'OF_INVITE_INVALID'
  )

const LIVE = 'accepted_at is null and revoked_at is null and expires_at > now()'
/** An invitation only works while its creator could still issue it: an
 * inviter who is disabled, demoted or gone takes its pending invitations
 * along. `master` is the installation owner's token. */
const CREATOR_CAN_ISSUE = `(i.created_by = 'master' or exists (
  select 1 from plane_users u
   where u.login = i.created_by and u.disabled_at is null
     and (u.platform_role = 'owner' or (u.platform_role = 'admin' and i.platform_role = 'member'))))`

function inviteEmail(
  deps: AdminDeps,
  invite: { platformRole: string; teamName: string | null; teamRole: string | null },
  inviter: string,
  url: string,
  expiresAt: Date
): { subject: string; text: string } {
  const what =
    invite.platformRole === 'admin'
      ? 'as an admin'
      : invite.teamName
        ? `to the team "${invite.teamName}" as ${invite.teamRole}`
        : 'as a member'
  return {
    subject: 'You are invited to an OpenFlare console',
    text: [
      `${inviter} invited you to the OpenFlare console at ${deps.consolePublicOrigin} ${what}.`,
      '',
      `Accept the invitation and choose a login and password: ${url}`,
      '',
      `The link works once and expires ${expiresAt.toUTCString()}.`,
      'If you did not expect this invitation, ignore this email.',
    ].join('\n'),
  }
}

export function registerInvites(app: Hono, deps: AdminDeps): void {
  const limiter = new LinkLimiter()

  app.post('/api/v1/invites', async (c) => {
    const manager = await managerRole(c, deps)
    const body = parse(createInviteInput, await readJson(c))
    const platformRole = body.platformRole ?? 'member'
    requireOwnerFor(manager, platformRole)
    if (body.teamRole && !body.teamId)
      throw new OfControlError(400, '`teamRole` needs `teamId`', 'OF_INVALID_REQUEST')
    if (body.teamId && platformRole !== 'member')
      throw new OfControlError(
        400,
        'Only a member invitation names a team: admins reach every team',
        'OF_INVALID_REQUEST'
      )
    const teamRole = body.teamId ? (body.teamRole ?? 'viewer') : null
    let teamName: string | null = null
    if (body.teamId) {
      const [team] = await rows(deps, 'select name from plane_teams where team_id=$1', [
        body.teamId,
      ])
      if (!team) throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
      teamName = String(team.name)
    }
    // An existing user can only take a team grant from an invitation, and
    // only as a member.
    const [existing] = await rows(
      deps,
      'select login, platform_role from plane_users where lower(email)=$1',
      [body.email]
    )
    if (existing && (!body.teamId || existing.platform_role !== 'member'))
      throw new OfControlError(409, 'That email belongs to another user', 'OF_USER_EMAIL_TAKEN')

    const actor = c.get('consoleSession')?.login ?? 'master'
    const id = 'inv_' + randomBytes(12).toString('hex')
    const token = newLinkToken('ofi_')
    // The manager's grant is re-proved under its row lock in the insert
    // transaction, and the existing-user check is repeated there: both ran
    // as unlocked reads after the admission snapshot above.
    const [row] = await withTransaction(deps, async (db) => {
      requireOwnerFor(await lockedManagerRole(c, db), platformRole)
      if (body.teamId) {
        const [team] = await rows(db, 'select 1 from plane_teams where team_id=$1', [body.teamId])
        if (!team) throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
      }
      const [currentExisting] = await rows(
        db,
        'select platform_role from plane_users where lower(email)=$1',
        [body.email]
      )
      if (currentExisting && (!body.teamId || currentExisting.platform_role !== 'member'))
        throw new OfControlError(409, 'That email belongs to another user', 'OF_USER_EMAIL_TAKEN')
      return rows(
        db,
        `insert into plane_invites
           (id, token_hash, email, platform_role, team_id, team_role, created_by, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7,
                 now() + make_interval(secs => $8::double precision))
         returning *`,
        [
          id,
          sha256(token),
          body.email,
          platformRole,
          body.teamId ?? null,
          teamRole,
          actor,
          INVITE_TTL_MS / 1000,
        ]
      )
    })
    const link = consoleLink(deps, 'invite', token)
    let emailSent = false
    if (emailDeliveryAvailable(deps) && link.url) {
      const message = inviteEmail(
        deps,
        { platformRole, teamName, teamRole },
        actor === 'master' ? 'The installation owner' : actor,
        link.url,
        new Date(row!.expires_at as string | Date)
      )
      try {
        await sendAccountEmail(deps, body.email, message.subject, message.text)
        emailSent = true
      } catch (error) {
        // ignore: the caller still gets the link to hand over; emailSent says so.
        console.error(
          '[openflare-plane] invite email failed:',
          error instanceof Error ? error.message : error
        )
      }
    }
    auditHint(c, {
      resourceKind: 'invite',
      resourceId: id,
      details: {
        email: body.email,
        platformRole,
        teamId: body.teamId ?? null,
        teamRole,
        emailSent,
      },
    })
    return c.json(
      { data: { invite: mapInvite(row!), token, url: link.url, path: link.path, emailSent } },
      201
    )
  })

  app.get('/api/v1/invites', async (c) => {
    await managerRole(c, deps)
    const list = await rows(
      deps,
      'select * from plane_invites order by created_at desc, id limit 200'
    )
    return c.json({ data: { invites: list.map(mapInvite) } })
  })

  app.delete('/api/v1/invites/:id', async (c) => {
    await managerRole(c, deps)
    const id = parse(z.string().regex(/^inv_[0-9a-f]{24}$/), c.req.param('id'))
    const row = await withTransaction(deps, async (db) => {
      const [current] = await rows(
        db,
        'select platform_role from plane_invites where id=$1 for share',
        [id]
      )
      if (!current) throw new OfControlError(404, 'Invitation not found', 'OF_INVITE_NOT_FOUND')
      requireOwnerFor(await lockedManagerRole(c, db), String(current.platform_role))
      const [updated] = await rows(
        db,
        `update plane_invites set revoked_at=now() where id=$1 and ${LIVE} returning *`,
        [id]
      )
      if (!updated)
        throw new OfControlError(
          409,
          'The invitation is already used, revoked or expired',
          'OF_INVITE_NOT_PENDING'
        )
      return updated
    })
    auditHint(c, { resourceKind: 'invite', resourceId: id, details: { email: row.email } })
    return c.json({ data: { invite: mapInvite(row) } })
  })

  /** A live invite by token, or null after counting the failure. */
  async function liveInvite(c: Context, keys: string[], token: string) {
    const [row] = await rows(
      deps,
      `select i.*, t.name as team_name from plane_invites i
         left join plane_teams t on t.team_id = i.team_id
        where i.token_hash=$1 and i.accepted_at is null and i.revoked_at is null
          and i.expires_at > now() and ${CREATOR_CAN_ISSUE}`,
      [sha256(token)]
    )
    if (!row) limiter.fail(keys)
    return row ?? null
  }

  app.post('/api/v1/invites/inspect', async (c) => {
    c.set('auditHandled', true)
    const body = parse(inspectInviteInput, await readJson(c, 4 * 1024))
    const keys = limiter.keys(c, deps)
    const wait = limiter.retryAfter(keys)
    if (wait > 0) return linkRateLimited(c, wait)
    const row = await liveInvite(c, keys, body.token)
    if (!row) throw invalidInvite()
    const [existing] = await rows(deps, 'select login from plane_users where lower(email)=$1', [
      row.email,
    ])
    return c.json({
      data: {
        email: String(row.email),
        platformRole: String(row.platform_role),
        teamId: row.team_id == null ? null : String(row.team_id),
        teamName: row.team_name == null ? null : String(row.team_name),
        teamRole: row.team_role == null ? null : String(row.team_role),
        invitedBy: String(row.created_by),
        expiresAt: iso(row.expires_at),
        // The email already has a user: sign in and accept as that user.
        existingUser: Boolean(existing),
      },
    })
  })

  app.post('/api/v1/invites/accept', async (c) => {
    c.set('auditHandled', true)
    const body = parse(acceptInviteInput, await readJson(c, 8 * 1024))
    const keys = limiter.keys(c, deps)
    const wait = limiter.retryAfter(keys)
    if (wait > 0) return linkRateLimited(c, wait)
    if (!(await liveInvite(c, keys, body.token))) throw invalidInvite()
    if (RESERVED_LOGINS.has(body.login))
      throw new OfControlError(409, `The login \`${body.login}\` is reserved`, 'OF_USER_EXISTS')
    const problem = passwordProblem(body.password, body.login)
    if (problem) throw new OfControlError(400, problem, 'OF_PASSWORD_WEAK')
    const passwordHash = await hashPassword(body.password)
    const result = await withTransaction(deps, async (db) => {
      const [invite] = await rows(
        db,
        `select * from plane_invites i where token_hash=$1 and ${LIVE} and ${CREATOR_CAN_ISSUE}
          for update of i`,
        [sha256(body.token)]
      )
      if (!invite) throw invalidInvite()
      const role = String(invite.platform_role) as 'admin' | 'member'
      await insertUser(db, {
        login: body.login,
        email: String(invite.email),
        displayName: body.displayName ?? null,
        role,
        passwordHash,
        createdBy: String(invite.created_by),
      })
      if (invite.team_id != null)
        await db.query('insert into plane_team_members (login, team_id, role) values ($1,$2,$3)', [
          body.login,
          invite.team_id,
          invite.team_role,
        ])
      await db.query('update plane_invites set accepted_by=$2, accepted_at=now() where id=$1', [
        invite.id,
        body.login,
      ])
      return { invite, user: await loadUser(db, body.login) }
    })
    const role = String(result.invite.platform_role)
    const actor = principalActor({ kind: role === 'admin' ? 'admin' : 'member', login: body.login })
    await auditPublic(c, deps, {
      action: 'invite.accept',
      actorKind: actor.kind,
      actorId: actor.id,
      resourceKind: 'invite',
      resourceId: String(result.invite.id),
      details: {
        login: body.login,
        platformRole: role,
        teamId: result.invite.team_id ?? null,
        teamRole: result.invite.team_role ?? null,
        invitedBy: result.invite.created_by,
      },
    })
    return c.json({ data: { user: mapUser(result.user!) } }, 201)
  })

  app.post('/api/v1/auth/invites/accept', async (c) => {
    const session = c.get('consoleSession')
    if (!session)
      throw new OfControlError(
        403,
        'Accepting an invitation as an existing user needs a console session',
        'OF_SESSION_REQUIRED'
      )
    const body = parse(acceptInviteAsUserInput, await readJson(c, 4 * 1024))
    const keys = limiter.keys(c, deps)
    const wait = limiter.retryAfter(keys)
    if (wait > 0) return linkRateLimited(c, wait)
    const result = await withTransaction(deps, async (db) => {
      const [invite] = await rows(
        db,
        `select * from plane_invites i where token_hash=$1 and ${LIVE} and ${CREATOR_CAN_ISSUE}
          for update of i`,
        [sha256(body.token)]
      )
      if (!invite) {
        limiter.fail(keys)
        throw invalidInvite()
      }
      const [user] = await rows(
        db,
        'select email, platform_role from plane_users where login=$1 and disabled_at is null',
        [session.login]
      )
      if (
        !user ||
        user.email == null ||
        String(user.email).toLowerCase() !== String(invite.email).toLowerCase()
      )
        throw new OfControlError(
          403,
          'This invitation was sent to another email address',
          'OF_INVITE_EMAIL_MISMATCH'
        )
      if (invite.team_id == null || user.platform_role !== 'member' || session.kind !== 'member')
        throw new OfControlError(
          409,
          'You already have a console user; this invitation adds nothing to it',
          'OF_INVITE_NOTHING_TO_ADD'
        )
      // Never lower an existing grant: owner stays owner, and deployer is
      // not lowered by a viewer invitation. A higher invitation can upgrade.
      await db.query(
        `insert into plane_team_members (login, team_id, role) values ($1,$2,$3)
         on conflict (login, team_id) do update
           set role = case when plane_team_members.role = 'owner' then 'owner'
                           when plane_team_members.role = 'deployer' and excluded.role = 'viewer' then 'deployer'
                           else excluded.role end`,
        [session.login, invite.team_id, invite.team_role]
      )
      await db.query('update plane_invites set accepted_by=$2, accepted_at=now() where id=$1', [
        invite.id,
        session.login,
      ])
      return invite
    })
    auditHint(c, {
      resourceKind: 'invite',
      resourceId: String(result.id),
      details: { teamId: result.team_id, teamRole: result.team_role },
    })
    return c.json({
      data: { teamId: String(result.team_id), teamRole: String(result.team_role) },
    })
  })
}
