import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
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
} from './context.js'
import {
  type ConsoleSession,
  type SessionPrincipal,
  SignInLimiter,
  callerPrincipal,
  mapSession,
  publicId,
  revokePrincipalSessions,
  sessionTtls,
} from './authSessions.js'
import { insertAuditEvent, recordAudit, requestIdOf, requestIp } from '../audit.js'
import { enqueueNotification } from '../notifications/outbox.js'
import { PENDING_ENROLLMENT_SECONDS, clearSecondFactors } from '../mfa/store.js'
import { generateTotpSecret, otpauthUri, verifyTotp } from '../mfa/totp.js'
import {
  RECOVERY_CODE_HMAC_DOMAIN,
  generateRecoveryCodes,
  normalizeRecoveryCode,
  recoveryCodeMessage,
} from '../mfa/recoveryCodes.js'

/**
 * Second factor (TOTP) and recovery codes for console principals
 * (docs/security/authorization-inventory.md).
 *
 *  - `GET  /api/v1/auth/mfa`                 status of the caller's factors
 *  - `POST /api/v1/auth/mfa/totp`            start enrollment (pending secret)
 *  - `POST /api/v1/auth/mfa/totp/confirm`    confirm with a code; issues the
 *                                            recovery codes, raises the session
 *  - `DELETE /api/v1/auth/mfa/totp`          remove (needs a code)
 *  - `POST /api/v1/auth/mfa/recovery-codes`  regenerate (needs a code)
 *  - `POST /api/v1/auth/verify`              second sign-in step: replaces a
 *                                            pending aal=1 session with aal=2
 *  - `DELETE /api/v1/members/:login/mfa`     master: reset a member's factors
 *
 * Codes are never written to audit details or notifications. Failed code
 * checks share one limiter per principal (five failures in five minutes
 * lock it for a minute, doubling up to an hour).
 */

const TOTP_ISSUER = 'OpenFlare'

/** A TOTP code from the authenticator app, or one unused recovery code. */
export const secondFactorCodeInput = z
  .object({
    method: z.enum(['totp', 'recovery']),
    code: z.string().min(1).max(64),
  })
  .strict()
/** The first code from the authenticator app, proving it holds the secret. */
export const totpConfirmInput = z.object({ code: z.string().min(1).max(64) }).strict()
const codeInput = secondFactorCodeInput
const confirmInput = totpConfirmInput
const loginParam = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/)

type CodeMethod = z.infer<typeof codeInput>['method']

function requireConsoleSession(c: Context): ConsoleSession {
  const session = c.get('consoleSession')
  if (!session)
    throw new OfControlError(
      403,
      'Managing second factors needs a console session',
      'OF_CONSOLE_SESSION_REQUIRED'
    )
  return session
}

function auditActorOf(principal: SessionPrincipal) {
  return principal.kind === 'admin'
    ? { kind: 'admin' as const, id: 'master' }
    : { kind: 'member' as const, id: principal.login }
}

function principalLabel(principal: SessionPrincipal): string {
  return principal.kind === 'admin' ? 'the admin' : `member ${principal.login}`
}

function recoveryHash(deps: AdminDeps, principal: SessionPrincipal, normalized: string): string {
  return deps.secrets.hmacSha256Hex(
    RECOVERY_CODE_HMAC_DOMAIN,
    recoveryCodeMessage(principal.kind, principal.login, normalized)
  )
}

/** Replace the principal's recovery codes; returns the new plaintext codes. */
async function issueRecoveryCodes(
  deps: AdminDeps,
  db: PoolClient,
  principal: SessionPrincipal
): Promise<string[]> {
  const codes = generateRecoveryCodes()
  await db.query('delete from plane_mfa_recovery_codes where principal_kind=$1 and login=$2', [
    principal.kind,
    principal.login,
  ])
  await db.query(
    `insert into plane_mfa_recovery_codes (principal_kind, login, code_hash)
     select $1, $2, unnest($3::text[])`,
    [
      principal.kind,
      principal.login,
      codes.map((code) => recoveryHash(deps, principal, normalizeRecoveryCode(code)!)),
    ]
  )
  return codes
}

async function remainingRecoveryCodes(
  deps: AdminDeps,
  principal: SessionPrincipal
): Promise<number> {
  const [row] = await rows(
    deps,
    `select count(*)::int as n from plane_mfa_recovery_codes
      where principal_kind=$1 and login=$2 and used_at is null`,
    [principal.kind, principal.login]
  )
  return Number(row?.n ?? 0)
}

async function withTransaction<T>(
  deps: AdminDeps,
  work: (db: PoolClient) => Promise<T>
): Promise<T> {
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    const result = await work(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function notify(
  deps: AdminDeps,
  event: {
    type: 'auth.mfa.removed' | 'auth.recovery_code.used'
    principal: SessionPrincipal
    title: string
    summary: string
    data?: Record<string, unknown>
  }
): Promise<void> {
  await enqueueNotification(deps.pool, {
    type: event.type,
    teamId: null,
    title: event.title,
    summary: event.summary,
    data: { principal: event.principal.kind, login: event.principal.login, ...event.data },
  })
}

function rateLimited(c: Context, retryAfter: number): Response {
  return c.json(
    {
      data: null,
      error: {
        code: 'OF_SECOND_FACTOR_RATE_LIMITED',
        message: 'Too many failed second-factor attempts; try again later',
      },
    },
    429,
    { 'Retry-After': String(retryAfter) }
  )
}

export function registerMfa(app: Hono, deps: AdminDeps): void {
  const limiter = new SignInLimiter()

  /**
   * Count a wrong code toward the principal's limiter and audit it as
   * `auth.second_factor.failed`. Returns the lockout in seconds, or 0. The
   * request writes its own failure row, so the middleware must not add a
   * generic `auth.failed` for the 401 that follows.
   */
  async function recordFailure(
    c: Context,
    principal: SessionPrincipal,
    method: CodeMethod,
    purpose: 'sign_in' | 'enroll' | 'remove' | 'regenerate',
    key: string
  ): Promise<number> {
    const locked = limiter.fail([key])
    c.set('auditHandled', true)
    await insertAuditEvent(deps.pool, {
      actorKind: auditActorOf(principal).kind,
      actorId: auditActorOf(principal).id,
      action: 'auth.second_factor.failed',
      resourceKind: 'auth.mfa',
      resourceId: principal.login,
      outcome: 'failed',
      requestId: requestIdOf(c),
      sourceIp: requestIp(c),
      details: { method, purpose, ...(locked ? { lockedForSeconds: locked } : {}) },
    }).catch((error: unknown) =>
      console.error(
        '[openflare-plane] audit write failed:',
        error instanceof Error ? error.message : error
      )
    )
    return locked
  }

  type CheckResult =
    | { ok: true; method: CodeMethod; recoveryCodesRemaining?: number }
    | { ok: false; response: Response }

  /**
   * Check a TOTP or recovery code for `principal` and consume it: a TOTP
   * step is recorded as `last_step` (no replay), a recovery code is marked
   * used. Failures count toward the principal's limiter and are audited.
   */
  async function checkCode(
    c: Context,
    principal: SessionPrincipal,
    input: { method: CodeMethod; code: string },
    purpose: 'sign_in' | 'remove' | 'regenerate'
  ): Promise<CheckResult> {
    const key = `mfa:${principal.kind}:${principal.login}`
    const wait = limiter.retryAfter([key])
    if (wait > 0) return { ok: false, response: rateLimited(c, wait) }

    let accepted = false
    if (input.method === 'totp') {
      const [factor] = await rows(
        deps,
        `select secret_sealed, last_step from plane_mfa_totp
          where principal_kind=$1 and login=$2 and confirmed_at is not null`,
        [principal.kind, principal.login]
      )
      if (factor) {
        const step = verifyTotp(deps.secrets.decrypt(String(factor.secret_sealed)), input.code, {
          lastStep: factor.last_step == null ? null : Number(factor.last_step),
        })
        if (step !== null) {
          // Atomic: of two concurrent requests with the same code, one wins.
          const [won] = await rows(
            deps,
            `update plane_mfa_totp set last_step=$3
              where principal_kind=$1 and login=$2 and confirmed_at is not null
                and (last_step is null or last_step < $3)
              returning 1`,
            [principal.kind, principal.login, step]
          )
          accepted = Boolean(won)
        }
      }
    } else {
      const normalized = normalizeRecoveryCode(input.code)
      if (normalized) {
        const [used] = await rows(
          deps,
          `update plane_mfa_recovery_codes set used_at=now()
            where principal_kind=$1 and login=$2 and code_hash=$3 and used_at is null
            returning 1`,
          [principal.kind, principal.login, recoveryHash(deps, principal, normalized)]
        )
        accepted = Boolean(used)
      }
    }

    if (accepted) {
      limiter.succeed(key)
      if (input.method === 'recovery') {
        const remaining = await remainingRecoveryCodes(deps, principal)
        await insertAuditEvent(deps.pool, {
          actorKind: auditActorOf(principal).kind,
          actorId: auditActorOf(principal).id,
          action: 'auth.recovery_code.used',
          resourceKind: 'auth.mfa',
          resourceId: principal.login,
          outcome: 'success',
          requestId: requestIdOf(c),
          sourceIp: requestIp(c),
          details: { purpose, remaining },
        })
        await notify(deps, {
          type: 'auth.recovery_code.used',
          principal,
          title: 'Recovery code used',
          summary: `A recovery code was used for ${principalLabel(principal)}; ${remaining} remain.`,
          data: { purpose, remaining },
        })
        return { ok: true, method: input.method, recoveryCodesRemaining: remaining }
      }
      return { ok: true, method: input.method }
    }

    const locked = await recordFailure(c, principal, input.method, purpose, key)
    if (locked) return { ok: false, response: rateLimited(c, locked) }
    throw new OfControlError(401, 'Invalid second-factor code', 'OF_SECOND_FACTOR_INVALID')
  }

  async function confirmedFactor(principal: SessionPrincipal): Promise<boolean> {
    const [row] = await rows(
      deps,
      `select 1 from plane_mfa_totp
        where principal_kind=$1 and login=$2 and confirmed_at is not null`,
      [principal.kind, principal.login]
    )
    return Boolean(row)
  }

  app.get('/api/v1/auth/mfa', async (c) => {
    const principal = callerPrincipal(c)
    const [totp] = await rows(
      deps,
      `select confirmed_at, created_at,
              created_at + make_interval(secs => $3::double precision) as pending_expires_at,
              created_at + make_interval(secs => $3::double precision) > now() as pending_live
         from plane_mfa_totp where principal_kind=$1 and login=$2`,
      [principal.kind, principal.login, PENDING_ENROLLMENT_SECONDS]
    )
    const enrolled = Boolean(totp?.confirmed_at)
    return c.json({
      data: {
        totp: {
          enrolled,
          confirmedAt: enrolled ? iso(totp!.confirmed_at) : null,
          pendingExpiresAt:
            totp && !enrolled && totp.pending_live ? iso(totp.pending_expires_at) : null,
        },
        recoveryCodes: { remaining: enrolled ? await remainingRecoveryCodes(deps, principal) : 0 },
      },
    })
  })

  app.post('/api/v1/auth/mfa/totp', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const secret = generateTotpSecret()
    // One factor per principal: a confirmed row is never replaced here; a
    // pending one is (starting over issues a fresh secret).
    const [row] = await rows(
      deps,
      `insert into plane_mfa_totp (principal_kind, login, secret_sealed)
       values ($1, $2, $3)
       on conflict (principal_kind, login) do update
         set secret_sealed=excluded.secret_sealed, created_at=now(), last_step=null
         where plane_mfa_totp.confirmed_at is null
       returning created_at + make_interval(secs => $4::double precision) as expires_at`,
      [principal.kind, principal.login, deps.secrets.encrypt(secret), PENDING_ENROLLMENT_SECONDS]
    )
    if (!row)
      throw new OfControlError(
        409,
        'An authenticator app is already enrolled; remove it first',
        'OF_MFA_ALREADY_ENROLLED'
      )
    await recordAudit(c, {
      action: 'auth.mfa.enrollment_started',
      resourceKind: 'auth.mfa',
      resourceId: principal.login,
      details: { method: 'totp' },
    })
    return c.json(
      {
        data: {
          secret,
          otpauthUri: otpauthUri({ issuer: TOTP_ISSUER, account: principal.login, secret }),
          expiresAt: iso(row.expires_at),
        },
      },
      201
    )
  })

  app.post('/api/v1/auth/mfa/totp/confirm', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const body = parse(confirmInput, await readJson(c, 4 * 1024))
    const key = `mfa:${principal.kind}:${principal.login}`
    const wait = limiter.retryAfter([key])
    if (wait > 0) return rateLimited(c, wait)
    const [pending] = await rows(
      deps,
      `select secret_sealed from plane_mfa_totp
        where principal_kind=$1 and login=$2 and confirmed_at is null
          and created_at > now() - make_interval(secs => $3::double precision)`,
      [principal.kind, principal.login, PENDING_ENROLLMENT_SECONDS]
    )
    if (!pending)
      throw new OfControlError(
        409,
        'No pending enrollment; start again',
        'OF_MFA_ENROLLMENT_NOT_PENDING'
      )
    const sealed = String(pending.secret_sealed)
    const step = verifyTotp(deps.secrets.decrypt(sealed), body.code)
    if (step === null) {
      const locked = await recordFailure(c, principal, 'totp', 'enroll', key)
      if (locked) return rateLimited(c, locked)
      throw new OfControlError(401, 'Invalid authenticator code', 'OF_SECOND_FACTOR_INVALID')
    }
    limiter.succeed(key)
    const codes = await withTransaction(deps, async (db) => {
      // The sealed secret pins the row we checked: a concurrent restart of
      // the enrollment (new secret) makes this update miss.
      const confirmed = await db.query(
        `update plane_mfa_totp set confirmed_at=now(), last_step=$3
          where principal_kind=$1 and login=$2 and confirmed_at is null and secret_sealed=$4
          returning 1`,
        [principal.kind, principal.login, step, sealed]
      )
      if (!confirmed.rowCount)
        throw new OfControlError(
          409,
          'No pending enrollment; start again',
          'OF_MFA_ENROLLMENT_NOT_PENDING'
        )
      const issued = await issueRecoveryCodes(deps, db, principal)
      // The session that just proved the factor counts as verified.
      await db.query('update plane_console_sessions set aal=2, step_up_at=now() where id_hash=$1', [
        session.idHash,
      ])
      await recordAudit(
        c,
        {
          action: 'auth.mfa.enrolled',
          resourceKind: 'auth.mfa',
          resourceId: principal.login,
          details: { method: 'totp', recoveryCodes: issued.length },
        },
        db
      )
      return issued
    })
    return c.json({ data: { enrolled: true, aal: 2, recoveryCodes: codes } })
  })

  app.delete('/api/v1/auth/mfa/totp', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const body = parse(codeInput, await readJson(c, 4 * 1024))
    if (!(await confirmedFactor(principal)))
      throw new OfControlError(404, 'No authenticator app is enrolled', 'OF_MFA_NOT_ENROLLED')
    const check = await checkCode(c, principal, body, 'remove')
    if (!check.ok) return check.response
    const cleared = await clearSecondFactors(deps.pool, principal.kind, principal.login)
    await recordAudit(c, {
      action: 'auth.mfa.removed',
      resourceKind: 'auth.mfa',
      resourceId: principal.login,
      details: { method: 'totp', verifiedWith: check.method },
    })
    await notify(deps, {
      type: 'auth.mfa.removed',
      principal,
      title: 'Second factor removed',
      summary: `The authenticator app of ${principalLabel(principal)} was removed.`,
      data: { reason: 'removed_by_owner' },
    })
    return c.json({ data: { removed: true, recoveryCodesDeleted: cleared.recoveryCodes } })
  })

  app.post('/api/v1/auth/mfa/recovery-codes', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const body = parse(codeInput, await readJson(c, 4 * 1024))
    if (!(await confirmedFactor(principal)))
      throw new OfControlError(404, 'No authenticator app is enrolled', 'OF_MFA_NOT_ENROLLED')
    const check = await checkCode(c, principal, body, 'regenerate')
    if (!check.ok) return check.response
    const codes = await withTransaction(deps, async (db) => {
      const issued = await issueRecoveryCodes(deps, db, principal)
      await recordAudit(
        c,
        {
          action: 'auth.recovery_codes.regenerated',
          resourceKind: 'auth.mfa',
          resourceId: principal.login,
          details: { recoveryCodes: issued.length, verifiedWith: check.method },
        },
        db
      )
      return issued
    })
    return c.json({ data: { recoveryCodes: codes } })
  })

  app.post('/api/v1/auth/verify', async (c) => {
    // Writes its own success/failure rows (like sign-in).
    c.set('auditHandled', true)
    const session = c.get('consoleSession')
    if (!session)
      throw new OfControlError(400, 'Verification needs a console session', 'OF_SESSION_REQUIRED')
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const body = parse(codeInput, await readJson(c, 4 * 1024))
    if (!session.pending)
      throw new OfControlError(
        409,
        'This session needs no second-factor verification',
        'OF_SECOND_FACTOR_NOT_PENDING'
      )
    const check = await checkCode(c, principal, body, 'sign_in')
    if (!check.ok) return check.response

    // Rotate: the verified session gets a new token; the password-only one
    // is revoked, so a token observed before verification is worthless.
    const token = 'ofs_' + randomBytes(32).toString('hex')
    const idHash = sha256(token)
    const { idleMs } = sessionTtls(deps)
    const row = await withTransaction(deps, async (db) => {
      const old = await db.query(
        `update plane_console_sessions set revoked_at=now()
          where id_hash=$1 and revoked_at is null
            and expires_at > now() and idle_expires_at > now()
          returning *`,
        [session.idHash]
      )
      const previous = old.rows[0]
      if (!previous)
        throw new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')
      const inserted = await db.query(
        `insert into plane_console_sessions
           (id_hash, principal_kind, login, aal, step_up_at, expires_at, idle_expires_at,
            ip, user_agent, credential_fingerprint)
         values ($1, $2, $3, 2, now(), $4,
                 least($4::timestamptz, now() + make_interval(secs => $5::double precision)),
                 $6, $7, $8)
         returning *`,
        [
          idHash,
          principal.kind,
          principal.login,
          previous.expires_at,
          idleMs / 1000,
          previous.ip,
          previous.user_agent,
          previous.credential_fingerprint,
        ]
      )
      await insertAuditEvent(db, {
        actorKind: auditActorOf(principal).kind,
        actorId: auditActorOf(principal).id,
        action: 'auth.second_factor.succeeded',
        resourceKind: 'auth.session',
        resourceId: publicId(idHash),
        outcome: 'success',
        requestId: requestIdOf(c),
        sourceIp: requestIp(c),
        details: {
          method: check.method,
          aal: 2,
          session: publicId(idHash),
          replaced: publicId(session.idHash),
        },
      })
      return inserted.rows[0]!
    })
    return c.json({
      data: {
        token,
        principal,
        aal: 2,
        session: mapSession(row, idHash),
        ...(check.recoveryCodesRemaining !== undefined
          ? { recoveryCodesRemaining: check.recoveryCodesRemaining }
          : {}),
      },
    })
  })

  app.delete('/api/v1/members/:login/mfa', async (c) => {
    requireMasterToken(c, deps)
    const login = parse(loginParam, c.req.param('login'))
    const [member] = await rows(deps, 'select login from plane_members where login=$1', [login])
    if (!member) throw new OfControlError(404, 'Member not found')
    const cleared = await clearSecondFactors(deps.pool, 'member', login)
    const sessionsRevoked = await revokePrincipalSessions(deps, 'member', login)
    await recordAudit(c, {
      action: 'auth.mfa.reset',
      resourceKind: 'member',
      resourceId: login,
      details: {
        totp: cleared.totp,
        recoveryCodes: cleared.recoveryCodes,
        sessionsRevoked,
      },
    })
    if (cleared.totp)
      await notify(deps, {
        type: 'auth.mfa.removed',
        principal: { kind: 'member', login },
        title: 'Second factor reset',
        summary: `The admin reset the second factor of member ${login}.`,
        data: { reason: 'reset_by_admin' },
      })
    return c.json({
      data: {
        login,
        totpRemoved: cleared.totp,
        recoveryCodesDeleted: cleared.recoveryCodes,
        sessionsRevoked,
      },
    })
  })
}
