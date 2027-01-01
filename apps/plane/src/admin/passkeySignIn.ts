import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, readJsonOrEmpty, rows, sha256 } from './context.js'
import {
  type SessionPrincipal,
  type SignInLimits,
  adminCredentialFingerprint,
  assertSignInAuthorization,
  limiterAddress,
  mapSession,
  platformKind,
  principalActor,
  publicId,
  sessionTtls,
  signInClientIp,
  signInLimiterKeys,
  signInRateLimited,
  userSessionFingerprint,
} from './authSessions.js'
import { passkeyAssertionInput } from './mfa.js'
import { insertAuditEvent, requestIdOf } from '../audit.js'
import {
  CHALLENGE_TTL_SECONDS,
  authenticationOptions,
  claimedChallenge,
  mapStoredPasskey,
  relyingParty,
  verifyAssertion,
} from '../mfa/passkeys.js'
import { passkeyUserHandle } from '../mfa/rekey.js'
import {
  type AttemptKey,
  recordAttemptFailure,
  recordAttemptSuccess,
  releaseAttempt,
  reserveAttempt,
} from '../mfa/attempts.js'

/**
 * Passwordless, usernameless console sign-in with a passkey
 * (docs/security/authorization-inventory.md).
 *
 *  - `POST /api/v1/auth/passkey/options`  WebAuthn request options with an
 *    empty `allowCredentials` (the browser offers the discoverable passkeys
 *    it holds for this RP) and a single-use challenge bound to a new pending
 *    sign-in id (`ofpp_` + 32 random bytes; only its SHA-256 is stored).
 *  - `POST /api/v1/auth/passkey/sign-in`  the assertion and the pending id.
 *    The passkey is found by its credential id; the user handle it returns
 *    must be the one its principal's passkeys were created with; signature,
 *    origin, RP ID, user verification and the signature counter are checked
 *    exactly as for the second factor. Success opens the same session the
 *    password + second-factor path ends with: aal=2 and a fresh step-up
 *    time, under the principal's normal credential fingerprint.
 *
 * Both are unauthenticated like `POST /api/v1/auth/sign-in` and accept no
 * credential header but the console's admin bearer (which carries the
 * browser address). A passkey is possession plus user verification, so it
 * stands for both factors; the password path is unchanged.
 *
 * Limits: the password sign-in limiters are shared (a locked address, login
 * or address+login pair is locked here too, and failures here count there),
 * and once the principal is known the check is counted in the persistent
 * second-factor attempt buckets before it is evaluated. Issuing options is
 * capped per address and by the number of live challenges.
 */

export const PASSKEY_SIGN_IN_OPTIONS_PATH = '/api/v1/auth/passkey/options'
export const PASSKEY_SIGN_IN_PATH = '/api/v1/auth/passkey/sign-in'
export const PENDING_SIGN_IN_ID = /^ofpp_[0-9a-f]{64}$/

/** Options requests per client address and minute. */
const OPTIONS_PER_ADDRESS_PER_MINUTE = 30
/** Live (unexpired) passwordless challenges across the installation. */
const MAX_LIVE_CHALLENGES = 10_000
const WEBAUTHN_BODY_LIMIT = 16 * 1024

export const passkeySignInOptionsInput = z.object({}).strict()
export const passkeySignInInput = z
  .object({
    pendingId: z.string().regex(PENDING_SIGN_IN_ID),
    response: passkeyAssertionInput,
  })
  .strict()

/** A fixed one-minute window per key, bounded in size. */
class MinuteBudget {
  private readonly entries = new Map<string, { start: number; used: number }>()
  constructor(
    private readonly max: number,
    private readonly maxKeys = 10_000
  ) {}

  /** Seconds to wait, or 0 after counting this request. */
  take(key: string, now = Date.now()): number {
    let entry = this.entries.get(key)
    if (!entry || now - entry.start >= 60_000) {
      this.entries.delete(key)
      if (this.entries.size >= this.maxKeys) {
        for (const [old, value] of this.entries) {
          if (now - value.start >= 60_000 || this.entries.size >= this.maxKeys)
            this.entries.delete(old)
          if (this.entries.size < this.maxKeys) break
        }
      }
      entry = { start: now, used: 0 }
      this.entries.set(key, entry)
    }
    if (entry.used >= this.max) return Math.max(1, Math.ceil((entry.start + 60_000 - now) / 1000))
    entry.used += 1
    return 0
  }
}

type Failure = {
  reason: string
  principal: SessionPrincipal | null
  passkeyId?: string
  nickname?: string
}

export function registerPasskeySignIn(app: Hono, deps: AdminDeps, shared: SignInLimits): void {
  const { limiter, loginLimiter, failureEvents } = shared
  const optionsBudget = new MinuteBudget(OPTIONS_PER_ADDRESS_PER_MINUTE)

  function requireRelyingParty() {
    const rp = relyingParty(deps.consolePublicOrigin)
    if (!rp.available) throw new OfControlError(409, rp.message, 'OF_PASSKEYS_UNAVAILABLE')
    return rp
  }

  async function audit(
    c: Context,
    ip: string | null,
    event: {
      action: 'auth.sign_in' | 'auth.sign_in_failed'
      outcome: 'success' | 'failed'
      actor: SessionPrincipal | null
      details: Record<string, unknown>
    }
  ): Promise<void> {
    try {
      await insertAuditEvent(deps.pool, {
        actorKind: event.actor?.kind ?? 'member',
        actorId: event.actor ? principalActor(event.actor).id : '',
        action: event.action,
        resourceKind: 'auth.session',
        resourceId: '',
        outcome: event.outcome,
        requestId: requestIdOf(c),
        sourceIp: ip,
        details: event.details,
      })
    } catch (error) {
      console.error(
        '[openflare-plane] audit write failed:',
        error instanceof Error ? error.message : error
      )
    }
  }

  app.post('/api/v1/auth/passkey/options', async (c) => {
    c.set('auditHandled', true)
    assertSignInAuthorization(c, deps)
    const rp = requireRelyingParty()
    parse(passkeySignInOptionsInput, await readJsonOrEmpty(c, 1024))
    const ip = signInClientIp(c, deps)
    const address = ip ? limiterAddress(ip) : ''
    const wait = optionsBudget.take(`ip:${address}`)
    if (wait > 0) return signInRateLimited(c, wait)
    const [live] = await rows(
      deps,
      `select count(*)::int as n from plane_passkey_sign_in_challenges where expires_at > now()`
    )
    if (Number(live?.n ?? 0) >= MAX_LIVE_CHALLENGES) return signInRateLimited(c, 60)

    const options = await authenticationOptions({ rp, allow: [] })
    const pendingId = 'ofpp_' + randomBytes(32).toString('hex')
    const [stored] = await rows(
      deps,
      `insert into plane_passkey_sign_in_challenges (challenge, pending_hash, expires_at)
       values ($1, $2, now() + make_interval(secs => $3::double precision))
       returning expires_at`,
      [options.challenge, sha256(pendingId), CHALLENGE_TTL_SECONDS]
    )
    return c.json({
      data: {
        options,
        pendingId,
        expiresAt: new Date(stored!.expires_at as string).toISOString(),
      },
    })
  })

  app.post('/api/v1/auth/passkey/sign-in', async (c) => {
    // This handler writes its own audit rows, like password sign-in.
    c.set('auditHandled', true)
    assertSignInAuthorization(c, deps)
    const rp = requireRelyingParty()
    const body = parse(passkeySignInInput, await readJson(c, WEBAUTHN_BODY_LIMIT))
    const ip = signInClientIp(c, deps)
    const addressKey = signInLimiterKeys('', ip).address
    const addressKeys = addressKey ? [addressKey] : []
    const addressWait = limiter.retryAfter(addressKeys)
    if (addressWait > 0) return signInRateLimited(c, addressWait)

    const pendingHash = sha256(body.pendingId)
    const fail = async (failure: Failure, limiterKeys: string[], loginKey: string | null) => {
      const locked = Math.max(
        limiter.fail(limiterKeys),
        loginKey ? loginLimiter.fail([loginKey]) : 0
      )
      if (failureEvents.take() || locked) {
        await audit(c, ip, {
          action: 'auth.sign_in_failed',
          outcome: 'failed',
          actor: failure.principal,
          details: {
            method: 'passkey',
            reason: failure.reason,
            ...(failure.passkeyId
              ? { passkeyId: failure.passkeyId, nickname: failure.nickname }
              : {}),
            ...(locked ? { lockedForSeconds: locked } : {}),
          },
        })
      }
      if (locked) return signInRateLimited(c, locked)
      if (failure.reason === 'unknown_challenge')
        throw new OfControlError(
          401,
          'The passkey sign-in expired or was already used; start again',
          'OF_PASSKEY_SIGN_IN_EXPIRED'
        )
      throw new OfControlError(401, 'Passkey sign-in failed', 'OF_PASSKEY_SIGN_IN_FAILED')
    }

    // The challenge goes first: whatever the response proves, it is gone.
    const challenge = claimedChallenge(body.response)
    const [consumed] = challenge
      ? await rows(
          deps,
          `delete from plane_passkey_sign_in_challenges
            where challenge=$1 and pending_hash=$2
            returning expires_at > now() as live`,
          [challenge, pendingHash]
        )
      : []
    if (consumed?.live !== true)
      return fail({ reason: 'unknown_challenge', principal: null }, addressKeys, null)

    const [row] = await rows(deps, 'select * from plane_mfa_passkeys where credential_id=$1', [
      body.response.id,
    ])
    // An unknown credential names nobody: only the address pays for it.
    if (!row) return fail({ reason: 'unknown_credential', principal: null }, addressKeys, null)

    const principal: SessionPrincipal = {
      kind: row.principal_kind === 'admin' ? 'admin' : 'member',
      login: String(row.login),
    }
    const keys = signInLimiterKeys(principal.login, ip)
    const principalKeys = [keys.pair, ...addressKeys]
    const wait = Math.max(limiter.retryAfter(principalKeys), loginLimiter.retryAfter([keys.login]))
    if (wait > 0) return signInRateLimited(c, wait)

    const attempt: AttemptKey = {
      kind: principal.kind,
      login: principal.login,
      address: ip ? limiterAddress(ip) : null,
      sessionId: publicId(pendingHash),
    }
    const attemptWait = await reserveAttempt(deps.pool, attempt)
    if (attemptWait > 0) return signInRateLimited(c, attemptWait)

    const stored = mapStoredPasskey(row)
    const named = { passkeyId: stored.id, nickname: stored.nickname }
    let failure: Failure | null = null
    let fingerprint: string | null = null
    let user: Record<string, unknown> | undefined
    try {
      ;[user] = await rows(
        deps,
        `select u.login, u.platform_role, u.password_hash, u.session_epoch,
                u.disabled_at is not null as disabled, m.credential_hash
           from plane_users u
           left join plane_members m on m.login = u.login and m.revoked_at is null
          where u.login=$1`,
        [principal.login]
      )
      // A usernameless assertion must carry the user handle: it ties the
      // credential to the principal its passkeys were created for.
      const handle = body.response.response.userHandle?.replace(/=+$/, '')
      const expectedHandle = passkeyUserHandle(deps.secrets.hmacSha256Hex, row, principal)
      if (!user || platformKind(String(user.platform_role)) !== principal.kind)
        failure = { reason: 'unknown_principal', principal: null, ...named }
      else if (handle === undefined)
        failure = { reason: 'user_handle_missing', principal, ...named }
      else if (handle !== expectedHandle)
        failure = { reason: 'user_handle_mismatch', principal, ...named }
      else {
        const result = await verifyAssertion({
          rp,
          response: body.response,
          challenge: challenge!,
          passkey: stored,
        })
        if (!result.ok) failure = { reason: result.reason, principal, ...named }
        else if (user.disabled === true) failure = { reason: 'user_disabled', principal, ...named }
        else {
          if (principal.kind === 'member') {
            fingerprint = user.credential_hash == null ? null : String(user.credential_hash)
          } else if (['owner', 'admin'].includes(String(user.platform_role))) {
            fingerprint = user.password_hash
              ? userSessionFingerprint(deps, principal.login, String(user.session_epoch))
              : principal.login === 'admin'
                ? adminCredentialFingerprint(deps)
                : null
          }
          if (!fingerprint) failure = { reason: 'no_session_credential', principal, ...named }
          else {
            // Atomic: the counter must still be below the new value (or
            // zero on both sides) when it is written.
            const [won] = await rows(
              deps,
              `update plane_mfa_passkeys
                  set sign_count=$2, backed_up=$3, last_used_at=now()
                where id=$1 and ((sign_count=0 and $2::bigint=0) or sign_count < $2::bigint)
                returning id`,
              [stored.id, result.newCounter, result.backedUp]
            )
            if (!won) failure = { reason: 'sign_count_regression', principal, ...named }
          }
        }
      }
    } catch (error) {
      // A server error proves nothing about the passkey: give the attempt back.
      await releaseAttempt(deps.pool, attempt).catch(() => {})
      throw error
    }

    if (failure || !fingerprint || !user) {
      await recordAttemptFailure(deps.pool, attempt).catch((error) => {
        console.error(
          '[openflare-plane] second-factor attempt count failed:',
          error instanceof Error ? error.message : error
        )
      })
      return fail(
        failure ?? { reason: 'verification_failed', principal, ...named },
        principalKeys,
        keys.login
      )
    }

    limiter.succeed(keys.pair)
    await recordAttemptSuccess(deps.pool, attempt).catch((error) => {
      console.error(
        '[openflare-plane] second-factor attempt reset failed:',
        error instanceof Error ? error.message : error
      )
    })
    const token = 'ofs_' + randomBytes(32).toString('hex')
    const idHash = sha256(token)
    const { idleMs, absoluteMs } = sessionTtls(deps)
    const userAgent = c.req.header('user-agent')?.slice(0, 256) ?? null
    const [session] = await rows(
      deps,
      `insert into plane_console_sessions
         (id_hash, principal_kind, login, aal, step_up_at, expires_at, idle_expires_at, ip,
          user_agent, credential_fingerprint)
       values ($1, $2, $3, 2, now(),
               now() + make_interval(secs => $4::double precision),
               now() + make_interval(secs => $5::double precision), $6, $7, $8)
       returning *`,
      [
        idHash,
        principal.kind,
        principal.login,
        absoluteMs / 1000,
        idleMs / 1000,
        ip,
        userAgent,
        fingerprint,
      ]
    )
    await rows(deps, 'update plane_users set last_sign_in_at=now() where login=$1', [
      principal.login,
    ])
    await audit(c, ip, {
      action: 'auth.sign_in',
      outcome: 'success',
      actor: principal,
      details: {
        session: publicId(idHash),
        aal: 2,
        secondFactorRequired: false,
        method: 'passkey',
        ...named,
      },
    })
    return c.json(
      {
        data: {
          token,
          principal,
          session: mapSession(session!, idHash),
          secondFactorRequired: false,
          secondFactorMethods: [],
          enrollmentRequired: false,
          passwordSetupRequired: user.password_hash == null,
        },
      },
      201
    )
  })
}
