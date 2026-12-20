import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, rows, sha256, withTransaction } from './context.js'
import { auditHint } from '../audit.js'
import { hashPassword, passwordProblem } from '../auth/password.js'
import { revokeMemberCredentialGrants } from '../mcp/principal.js'
import {
  SignInLimiter,
  limiterAddress,
  platformKind,
  principalActor,
  revokePrincipalSessions,
  signInClientIp,
} from './authSessions.js'
import {
  LinkLimiter,
  RESET_TOKEN,
  auditPublic,
  consoleLink,
  emailDeliveryAvailable,
  linkRateLimited,
  newLinkToken,
  sendAccountEmail,
} from './accountLinks.js'
import {
  emailSchema,
  lockedManagerRole,
  managerRole,
  passwordSchema,
  requireOwnerFor,
  userLoginSchema,
} from './users.js'

/**
 * Password reset links (multi-user sign-in, phase 1).
 *
 *  - `POST /api/v1/auth/password-reset` (public): with SMTP configured, email
 *    a one-hour link to the enabled user that owns the address. Always 202,
 *    so the response never says whether the address has a user.
 *  - `POST /api/v1/users/:login/password-reset-link`: an owner or admin
 *    generates a 24-hour link to hand over (the way without SMTP).
 *  - `POST /api/v1/auth/password-reset/complete` (public): set the password.
 *    Every session of the user ends — for an owner or admin also the `ofk_`
 *    keys its sessions minted, for a member its credential-derived grants —
 *    and the user's other open links are spent. Second factors stay: a
 *    password reset never bypasses one.
 */

export const SELF_SERVICE_RESET_TTL_MS = 3600_000
export const ADMIN_RESET_TTL_MS = 24 * 3600_000
const resetToken = z.string().regex(RESET_TOKEN)

export const requestPasswordResetInput = z.object({ email: emailSchema }).strict()
export const completePasswordResetInput = z
  .object({ token: resetToken, password: passwordSchema })
  .strict()

async function createReset(
  db: AdminDeps | PoolClient,
  login: string,
  createdBy: string | null,
  ttlMs: number
): Promise<{ token: string; expiresAt: Date }> {
  const token = newLinkToken('ofr_')
  const [row] = await rows(
    db,
    `insert into plane_password_resets (token_hash, login, created_by, expires_at)
     values ($1, $2, $3, now() + make_interval(secs => $4::double precision))
     returning expires_at`,
    [sha256(token), login, createdBy, ttlMs / 1000]
  )
  return { token, expiresAt: new Date(row!.expires_at as string | Date) }
}

export function registerPasswordResets(app: Hono, deps: AdminDeps): void {
  const limiter = new LinkLimiter()
  // Requests per client address and per email address: bounds mail sent to
  // one inbox and the rows one client can create.
  const requests = new SignInLimiter({
    maxFailures: 5,
    windowMs: 3600_000,
    baseLockMs: 3600_000,
  })

  app.post('/api/v1/auth/password-reset', async (c) => {
    c.set('auditHandled', true)
    const body = parse(requestPasswordResetInput, await readJson(c, 4 * 1024))
    const ip = signInClientIp(c, deps)
    const addressKey = ip ? [`ip:${limiterAddress(ip)}`] : []
    const wait = requests.retryAfter(addressKey)
    if (wait > 0) return linkRateLimited(c, wait)
    const emailKey = `email:${body.email}`
    const emailOpen = requests.retryAfter([emailKey]) === 0
    requests.fail([...addressKey, emailKey])
    const delivery = emailDeliveryAvailable(deps)
    // Lookup, link and email all run after the response: neither its
    // duration nor its outcome may tell whether the address has a user.
    const deliver = async () => {
      const [user] = await rows(
        deps,
        `select login, platform_role, email from plane_users
          where lower(email)=$1 and disabled_at is null`,
        [body.email]
      )
      if (!user) return
      const login = String(user.login)
      const { token, expiresAt } = await createReset(deps, login, null, SELF_SERVICE_RESET_TTL_MS)
      const link = consoleLink(deps, 'reset-password', token)
      const actor = principalActor({ kind: platformKind(String(user.platform_role)), login })
      await sendAccountEmail(
        deps,
        String(user.email),
        'Reset your OpenFlare console password',
        [
          `Someone asked to reset the password of the OpenFlare console user "${login}" at ${deps.consolePublicOrigin}.`,
          '',
          `Choose a new password: ${link.url}`,
          '',
          `The link works once and expires ${expiresAt.toUTCString()}. Resetting the password signs the user out everywhere; second factors stay.`,
          'If you did not ask for this, ignore this email: the password stays as it is.',
        ].join('\n')
      )
      await auditPublic(c, deps, {
        action: 'auth.password_reset.requested',
        actorKind: actor.kind,
        actorId: actor.id,
        resourceKind: 'user',
        resourceId: login,
        details: { method: 'email' },
      })
    }
    if (delivery && emailOpen) {
      void deliver().catch((error: unknown) => {
        // ignore: the response is already sent; the operator sees the log.
        console.error(
          '[openflare-plane] password reset email failed:',
          error instanceof Error ? error.message : error
        )
      })
    }
    return c.json({ data: { accepted: true, emailDelivery: delivery } }, 202)
  })

  app.post('/api/v1/users/:login/password-reset-link', async (c) => {
    await managerRole(c, deps)
    const login = parse(userLoginSchema, c.req.param('login'))
    const actor = c.get('consoleSession')?.login ?? 'master'
    // Manager grant and target role are re-proved under row locks in the
    // same transaction that mints the link.
    const { token, expiresAt } = await withTransaction(deps, async (db) => {
      const manager = await lockedManagerRole(c, db)
      const [user] = await rows(
        db,
        'select platform_role, disabled_at from plane_users where login=$1 for share',
        [login]
      )
      if (!user) throw new OfControlError(404, 'User not found', 'OF_USER_NOT_FOUND')
      requireOwnerFor(manager, String(user.platform_role))
      if (user.disabled_at != null)
        throw new OfControlError(409, 'The user is disabled', 'OF_USER_DISABLED')
      return createReset(db, login, actor, ADMIN_RESET_TTL_MS)
    })
    const link = consoleLink(deps, 'reset-password', token)
    auditHint(c, { resourceKind: 'user', resourceId: login, details: {} })
    return c.json(
      {
        data: { login, token, url: link.url, path: link.path, expiresAt: expiresAt.toISOString() },
      },
      201
    )
  })

  app.post('/api/v1/auth/password-reset/complete', async (c) => {
    c.set('auditHandled', true)
    const body = parse(completePasswordResetInput, await readJson(c, 8 * 1024))
    const keys = limiter.keys(c, deps)
    const wait = limiter.retryAfter(keys)
    if (wait > 0) return linkRateLimited(c, wait)
    const invalid = () => {
      limiter.fail(keys)
      return new OfControlError(
        404,
        'This reset link is invalid, used or expired',
        'OF_PASSWORD_RESET_INVALID'
      )
    }
    const [found] = await rows(
      deps,
      `select r.login, u.email from plane_password_resets r join plane_users u on u.login = r.login
        where r.token_hash=$1 and r.used_at is null and r.expires_at > now()
          and u.disabled_at is null`,
      [sha256(body.token)]
    )
    if (!found) throw invalid()
    const problem = passwordProblem(
      body.password,
      String(found.login),
      found.email == null ? undefined : String(found.email)
    )
    if (problem) throw new OfControlError(400, problem, 'OF_PASSWORD_WEAK')
    const passwordHash = await hashPassword(body.password)
    const result = await withTransaction(deps, async (db) => {
      const [reset] = await rows(
        db,
        `select login, created_by from plane_password_resets
          where token_hash=$1 and used_at is null and expires_at > now() for update`,
        [sha256(body.token)]
      )
      if (!reset) throw invalid()
      const login = String(reset.login)
      const [user] = await rows(
        db,
        `update plane_users
            set password_hash=$2, password_updated_at=now(),
                session_epoch=replace(gen_random_uuid()::text, '-', '')
          where login=$1 and disabled_at is null
          returning platform_role`,
        [login, passwordHash]
      )
      if (!user) throw invalid()
      const kind = platformKind(String(user.platform_role))
      let apiKeysRevoked: number
      if (kind === 'member') {
        // A new random credential: the old `ofm_` and every session it
        // opened end, and so do grants derived from it.
        await db.query(
          'update plane_members set credential_hash=$2 where login=$1 and revoked_at is null',
          [login, sha256('ofm_' + randomBytes(32).toString('hex'))]
        )
        await revokeMemberCredentialGrants(db, login)
        // `ofp_` keys do not derive from the credential: end them too, or a
        // key minted by whoever had the account outlives the recovery.
        const { rowCount } = await db.query(
          'update plane_member_api_keys set revoked_at=now() where login=$1 and revoked_at is null',
          [login]
        )
        apiKeysRevoked = rowCount ?? 0
      } else {
        const { rowCount } = await db.query(
          'update plane_api_keys set revoked_at=now() where created_by=$1 and revoked_at is null',
          [login]
        )
        apiKeysRevoked = rowCount ?? 0
      }
      const sessionsRevoked = await revokePrincipalSessions(db, kind, login)
      // This link and every other open one of the user.
      await db.query(
        'update plane_password_resets set used_at=now() where login=$1 and used_at is null',
        [login]
      )
      return { login, kind, createdBy: reset.created_by, sessionsRevoked, apiKeysRevoked }
    })
    const actor = principalActor({ kind: result.kind, login: result.login })
    await auditPublic(c, deps, {
      action: 'auth.password_reset.completed',
      actorKind: actor.kind,
      actorId: actor.id,
      resourceKind: 'user',
      resourceId: result.login,
      details: {
        linkCreatedBy: result.createdBy ?? null,
        sessionsRevoked: result.sessionsRevoked,
        apiKeysRevokedCount: result.apiKeysRevoked,
      },
    })
    return c.json({
      data: { login: result.login, sessionsRevoked: result.sessionsRevoked },
    })
  })
}
