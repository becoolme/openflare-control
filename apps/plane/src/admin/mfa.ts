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
  callerPrincipal,
  limiterAddress,
  mapSession,
  publicId,
  revokePrincipalSessions,
  sessionTtls,
  verifyCredentials,
} from './authSessions.js'
import { insertAuditEvent, recordAudit, requestIdOf, requestIp } from '../audit.js'
import { enqueueNotification } from '../notifications/outbox.js'
import { PENDING_ENROLLMENT_SECONDS, clearSecondFactors } from '../mfa/store.js'
import {
  type AttemptKey,
  recordAttemptFailure,
  recordAttemptSuccess,
  releaseAttempt,
  reserveAttempt,
} from '../mfa/attempts.js'
import { generateTotpSecret, otpauthUri, verifyTotp } from '../mfa/totp.js'
import { revokeMemberCredentialGrants } from '../mcp/principal.js'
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
 *  - `POST /api/v1/auth/mfa/totp`            start enrollment (needs the current
 *                                            password; pending secret)
 *  - `POST /api/v1/auth/mfa/totp/confirm`    confirm with a code; issues the
 *                                            recovery codes, rotates the session
 *                                            to a new aal=2 token
 *  - `DELETE /api/v1/auth/mfa/totp`          remove (needs a code); ends the
 *                                            principal's other sessions
 *  - `POST /api/v1/auth/mfa/recovery-codes`  regenerate (needs a code)
 *  - `POST /api/v1/auth/verify`              second sign-in step: replaces a
 *                                            pending aal=1 session with aal=2
 *  - `DELETE /api/v1/members/:login/mfa`     master: reset a member's factors
 *
 * Codes are never written to audit details or notifications. Every code or
 * password check is counted in Postgres before it is evaluated
 * (mfa/attempts.ts): per principal and client address, with a higher
 * ceiling per principal.
 */

const TOTP_ISSUER = 'OpenFlare'

/** A TOTP code from the authenticator app, or one unused recovery code. */
export const secondFactorCodeInput = z
  .object({
    method: z.enum(['totp', 'recovery']),
    code: z.string().min(1).max(64),
  })
  .strict()
/** Starting enrollment re-proves the sign-in credential: the console password
 * for the admin, the member credential for a member. */
export const totpEnrollInput = z.object({ password: z.string().min(1).max(256) }).strict()
/** The first code from the authenticator app, proving it holds the secret. */
export const totpConfirmInput = z.object({ code: z.string().min(1).max(64) }).strict()
const codeInput = secondFactorCodeInput
const confirmInput = totpConfirmInput
const enrollInput = totpEnrollInput
const loginParam = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/)

type CodeMethod = z.infer<typeof codeInput>['method']
type AttemptPurpose = 'sign_in' | 'enroll' | 'remove' | 'regenerate'

/** Attempt-limiter key: the principal and the client address its session
 * was opened from (recorded at sign-in from the trusted relay); a session
 * with no recorded address is keyed by its own public id. */
function attemptKey(session: ConsoleSession): AttemptKey {
  return {
    kind: session.kind,
    login: session.login,
    address: session.ip ? limiterAddress(session.ip) : null,
    sessionId: publicId(session.idHash),
  }
}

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
    type:
      | 'auth.mfa.enrolled'
      | 'auth.mfa.removed'
      | 'auth.recovery_code.used'
      | 'auth.second_factor.locked'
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
  function logAuditError(error: unknown): void {
    console.error(
      '[openflare-plane] audit write failed:',
      error instanceof Error ? error.message : error
    )
  }

  /**
   * A reserved attempt was wrong: lock the buckets that reached their
   * maximum and audit it (`auth.second_factor.failed`, or
   * `auth.reauth.failed` for a password). Returns the lockout in seconds, or
   * 0. The request writes its own failure row, so the middleware must not add
   * a generic `auth.failed` for the 401 that follows.
   */
  async function recordFailure(
    c: Context,
    principal: SessionPrincipal,
    key: AttemptKey,
    action: 'auth.second_factor.failed' | 'auth.reauth.failed',
    details: { method: CodeMethod | 'password'; purpose: AttemptPurpose }
  ): Promise<number> {
    const { lockedForSeconds: locked, principalLock } = await recordAttemptFailure(deps.pool, key)
    c.set('auditHandled', true)
    await insertAuditEvent(deps.pool, {
      actorKind: auditActorOf(principal).kind,
      actorId: auditActorOf(principal).id,
      action,
      resourceKind: 'auth.mfa',
      resourceId: principal.login,
      outcome: 'failed',
      requestId: requestIdOf(c),
      sourceIp: requestIp(c),
      details: { ...details, ...(locked ? { lockedForSeconds: locked } : {}) },
    }).catch(logAuditError)
    if (principalLock) {
      // The account-wide ceiling locked every address, the owner's too.
      // Exactly one failure starts each lock, so this fires once per lock.
      await insertAuditEvent(deps.pool, {
        actorKind: auditActorOf(principal).kind,
        actorId: auditActorOf(principal).id,
        action: 'auth.second_factor.locked',
        resourceKind: 'auth.mfa',
        resourceId: principal.login,
        outcome: 'failed',
        requestId: requestIdOf(c),
        sourceIp: requestIp(c),
        details: {
          purpose: details.purpose,
          lockedForSeconds: principalLock.seconds,
          strikes: principalLock.strikes,
        },
      }).catch(logAuditError)
      await notify(deps, {
        type: 'auth.second_factor.locked',
        principal,
        title: 'Second-factor attempts locked',
        summary:
          `Too many failed second-factor attempts for ${principalLabel(principal)} ` +
          `across all addresses; checks are locked for ${principalLock.seconds} seconds. ` +
          'Someone may hold the password: rotate it.',
        data: { lockedForSeconds: principalLock.seconds, strikes: principalLock.strikes },
      }).catch(logAuditError)
    }
    return locked
  }

  type CheckResult =
    | { ok: true; method: CodeMethod; recoveryCodesRemaining?: number }
    | { ok: false; response: Response }

  /**
   * Check a TOTP or recovery code for the session's principal and consume
   * it: a TOTP step is recorded as `last_step` (no replay), a recovery code
   * is marked used. The attempt is counted before the code is looked at;
   * failures are audited.
   */
  async function checkCode(
    c: Context,
    session: ConsoleSession,
    input: { method: CodeMethod; code: string },
    purpose: 'sign_in' | 'remove' | 'regenerate'
  ): Promise<CheckResult> {
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const key = attemptKey(session)
    const wait = await reserveAttempt(deps.pool, key)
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
      await recordAttemptSuccess(deps.pool, key)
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

    const locked = await recordFailure(c, principal, key, 'auth.second_factor.failed', {
      method: input.method,
      purpose,
    })
    if (locked) return { ok: false, response: rateLimited(c, locked) }
    throw new OfControlError(401, 'Invalid second-factor code', 'OF_SECOND_FACTOR_INVALID')
  }

  /**
   * Replace `session` with a new aal 2 session (new token, same absolute
   * expiry, same client details); the old token stops working. Runs inside
   * the caller's transaction.
   */
  async function rotateToVerified(
    db: PoolClient,
    session: ConsoleSession
  ): Promise<{ token: string; idHash: string; row: Record<string, unknown> }> {
    const token = 'ofs_' + randomBytes(32).toString('hex')
    const idHash = sha256(token)
    const { idleMs } = sessionTtls(deps)
    const old = await db.query(
      `update plane_console_sessions set revoked_at=now()
        where id_hash=$1 and revoked_at is null
          and expires_at > now() and idle_expires_at > now()
        returning *`,
      [session.idHash]
    )
    const previous = old.rows[0]
    if (!previous) throw new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')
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
        session.kind,
        session.login,
        previous.expires_at,
        idleMs / 1000,
        previous.ip,
        previous.user_agent,
        previous.credential_fingerprint,
      ]
    )
    return { token, idHash, row: inserted.rows[0]! }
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
    const body = parse(enrollInput, await readJson(c, 4 * 1024))
    // Re-prove the sign-in credential, so a session token alone cannot bind
    // an authenticator app. Counted like a code check.
    const key = attemptKey(session)
    const wait = await reserveAttempt(deps.pool, key)
    if (wait > 0) return rateLimited(c, wait)
    const proved = await verifyCredentials(deps, session.login, body.password)
    if (
      !proved ||
      proved.principal.kind !== principal.kind ||
      proved.principal.login !== principal.login
    ) {
      const locked = await recordFailure(c, principal, key, 'auth.reauth.failed', {
        method: 'password',
        purpose: 'enroll',
      })
      if (locked) return rateLimited(c, locked)
      throw new OfControlError(401, 'The current password is incorrect', 'OF_REAUTH_FAILED')
    }
    await releaseAttempt(deps.pool, key)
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
    const key = attemptKey(session)
    const wait = await reserveAttempt(deps.pool, key)
    if (wait > 0) return rateLimited(c, wait)
    const sealed = String(pending.secret_sealed)
    const step = verifyTotp(deps.secrets.decrypt(sealed), body.code)
    if (step === null) {
      const locked = await recordFailure(c, principal, key, 'auth.second_factor.failed', {
        method: 'totp',
        purpose: 'enroll',
      })
      if (locked) return rateLimited(c, locked)
      throw new OfControlError(401, 'Invalid authenticator code', 'OF_SECOND_FACTOR_INVALID')
    }
    await recordAttemptSuccess(deps.pool, key)
    const result = await withTransaction(deps, async (db) => {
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
      // The session that just proved the factor is replaced by a verified
      // one under a new token, like the sign-in verify step.
      const rotated = await rotateToVerified(db, session)
      // The bare member credential stops authenticating API calls once a
      // factor exists; MCP grants made from it end with it.
      const mcpGrantsRevoked =
        principal.kind === 'member' ? await revokeMemberCredentialGrants(db, principal.login) : 0
      await recordAudit(
        c,
        {
          action: 'auth.mfa.enrolled',
          resourceKind: 'auth.mfa',
          resourceId: principal.login,
          details: {
            method: 'totp',
            recoveryCodes: issued.length,
            session: publicId(rotated.idHash),
            replaced: publicId(session.idHash),
            ...(principal.kind === 'member' ? { mcpGrantsRevoked } : {}),
          },
        },
        db
      )
      return { codes: issued, ...rotated }
    })
    await notify(deps, {
      type: 'auth.mfa.enrolled',
      principal,
      title: 'Second factor enabled',
      summary: `An authenticator app was enrolled for ${principalLabel(principal)}.`,
      data: { method: 'totp' },
    })
    return c.json({
      data: {
        enrolled: true,
        aal: 2,
        recoveryCodes: result.codes,
        token: result.token,
        session: mapSession(result.row, result.idHash),
      },
    })
  })

  app.delete('/api/v1/auth/mfa/totp', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const body = parse(codeInput, await readJson(c, 4 * 1024))
    if (!(await confirmedFactor(principal)))
      throw new OfControlError(404, 'No authenticator app is enrolled', 'OF_MFA_NOT_ENROLLED')
    const check = await checkCode(c, session, body, 'remove')
    if (!check.ok) return check.response
    // Whether a session is pending follows from the factor existing, so
    // removing it would silently raise every other password-only session.
    // End the principal's other sessions in the same transaction.
    const { cleared, sessionsRevoked, mcpGrantsRevoked } = await withTransaction(
      deps,
      async (db) => {
        const revoked = await db.query(
          `update plane_console_sessions set revoked_at=now()
            where principal_kind=$1 and login=$2 and id_hash<>$3 and revoked_at is null
              and expires_at > now() and idle_expires_at > now()`,
          [principal.kind, principal.login, session.idHash]
        )
        return {
          cleared: await clearSecondFactors(db, principal.kind, principal.login),
          sessionsRevoked: revoked.rowCount ?? 0,
          // The credential works again from here on; a grant made from it
          // while the factor existed (racing enrollment) must not revive.
          mcpGrantsRevoked:
            principal.kind === 'member'
              ? await revokeMemberCredentialGrants(db, principal.login)
              : 0,
        }
      }
    )
    await recordAudit(c, {
      action: 'auth.mfa.removed',
      resourceKind: 'auth.mfa',
      resourceId: principal.login,
      details: {
        method: 'totp',
        verifiedWith: check.method,
        sessionsRevoked,
        ...(principal.kind === 'member' ? { mcpGrantsRevoked } : {}),
      },
    })
    await notify(deps, {
      type: 'auth.mfa.removed',
      principal,
      title: 'Second factor removed',
      summary: `The authenticator app of ${principalLabel(principal)} was removed.`,
      data: { reason: 'removed_by_owner' },
    })
    return c.json({
      data: { removed: true, recoveryCodesDeleted: cleared.recoveryCodes, sessionsRevoked },
    })
  })

  app.post('/api/v1/auth/mfa/recovery-codes', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const body = parse(codeInput, await readJson(c, 4 * 1024))
    if (!(await confirmedFactor(principal)))
      throw new OfControlError(404, 'No authenticator app is enrolled', 'OF_MFA_NOT_ENROLLED')
    const check = await checkCode(c, session, body, 'regenerate')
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
    const check = await checkCode(c, session, body, 'sign_in')
    if (!check.ok) return check.response

    // Rotate: the verified session gets a new token; the password-only one
    // is revoked, so a token observed before verification is worthless.
    const { token, idHash, row } = await withTransaction(deps, async (db) => {
      const rotated = await rotateToVerified(db, session)
      await insertAuditEvent(db, {
        actorKind: auditActorOf(principal).kind,
        actorId: auditActorOf(principal).id,
        action: 'auth.second_factor.succeeded',
        resourceKind: 'auth.session',
        resourceId: publicId(rotated.idHash),
        outcome: 'success',
        requestId: requestIdOf(c),
        sourceIp: requestIp(c),
        details: {
          method: check.method,
          aal: 2,
          session: publicId(rotated.idHash),
          replaced: publicId(session.idHash),
        },
      })
      return rotated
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
    // As on removal by the member: the credential works again, so grants
    // made from it while the factor existed are revoked with the factor.
    const { cleared, mcpGrantsRevoked } = await withTransaction(deps, async (db) => ({
      cleared: await clearSecondFactors(db, 'member', login),
      mcpGrantsRevoked: await revokeMemberCredentialGrants(db, login),
    }))
    const sessionsRevoked = await revokePrincipalSessions(deps, 'member', login)
    await recordAudit(c, {
      action: 'auth.mfa.reset',
      resourceKind: 'member',
      resourceId: login,
      details: {
        totp: cleared.totp,
        recoveryCodes: cleared.recoveryCodes,
        sessionsRevoked,
        mcpGrantsRevoked,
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
