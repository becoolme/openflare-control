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
  withTransaction,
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
  principalActor,
} from './authSessions.js'
import { insertAuditEvent, recordAudit, requestIdOf, requestIp } from '../audit.js'
import { enqueueNotification } from '../notifications/outbox.js'
import {
  PENDING_ENROLLMENT_SECONDS,
  clearSecondFactors,
  hasSecondFactor,
  lockSecondFactors,
} from '../mfa/store.js'
import {
  MAX_PASSKEYS_PER_PRINCIPAL,
  PASSKEY_NICKNAME_MAX,
  type ChallengeBinding,
  type ChallengePurpose,
  type RelyingParty,
  authenticationOptions,
  claimedChallenge,
  consumeChallenge,
  mapStoredPasskey,
  newPasskeyId,
  registrationOptions,
  relyingParty,
  storeChallenge,
  verifyAssertion,
  verifyRegistration,
} from '../mfa/passkeys.js'
import {
  type AttemptKey,
  recordAttemptFailure,
  recordAttemptSuccess,
  releaseAttempt,
  reserveAttempt,
} from '../mfa/attempts.js'
import { generateTotpSecret, otpauthUri, verifyTotp } from '../mfa/totp.js'
import { passkeyUserHandle, principalUserHandle, recoveryHashKeys } from '../mfa/rekey.js'
import { stepUpAction } from '../stepUp/catalog.js'
import {
  INLINE_PROOF_ACTIONS,
  loadStepUpPolicy,
  mintStepUpToken,
  stepUpResourceMatches,
} from '../stepUp/enforce.js'
import { requiredStepUp } from '../stepUp/policy.js'
import { revokeMemberCredentialGrants } from '../mcp/principal.js'
import { secretContexts } from '../secretContexts.js'
import {
  RECOVERY_CODE_HMAC_DOMAIN,
  generateRecoveryCodes,
  normalizeRecoveryCode,
  recoveryCodeMessage,
} from '../mfa/recoveryCodes.js'

/**
 * Second factors (TOTP, passkeys) and recovery codes for console principals
 * (docs/security/authorization-inventory.md).
 *
 *  - `GET  /api/v1/auth/mfa`                   status of the caller's factors
 *  - `POST /api/v1/auth/mfa/totp`              start enrollment (needs the
 *                                              current password; pending secret)
 *  - `POST /api/v1/auth/mfa/totp/confirm`      confirm with a code; rotates the
 *                                              session to a new aal=2 token
 *  - `DELETE /api/v1/auth/mfa/totp`            remove (needs a factor proof)
 *  - `POST /api/v1/auth/mfa/passkeys/options`  start registering a passkey
 *                                              (needs the current password)
 *  - `POST /api/v1/auth/mfa/passkeys`          finish it; rotates the session
 *  - `PATCH /api/v1/auth/mfa/passkeys/:id`     rename
 *  - `DELETE /api/v1/auth/mfa/passkeys/:id`    remove (needs a factor proof)
 *  - `POST /api/v1/auth/mfa/recovery-codes`    regenerate (needs a factor proof)
 *  - `POST /api/v1/auth/verify/options`        WebAuthn challenge for a passkey
 *                                              proof (`sign_in` or `step_up`)
 *  - `POST /api/v1/auth/verify`                second sign-in step: replaces a
 *                                              pending aal=1 session with aal=2
 *  - `DELETE /api/v1/members/:login/mfa`       master: reset a member's factors
 *
 * The first factor of any kind issues recovery codes when the principal has
 * no unused ones. Removing the principal's last factor also deletes its
 * recovery codes, ends its other sessions and (for a member) revokes MCP
 * grants made from its bare credential; removing one of several does not.
 *
 * Codes, challenges and key material are never written to audit details or
 * notifications; a passkey appears by its id and name. Every code, password
 * or passkey check is counted in Postgres before it is evaluated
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
const base64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+={0,2}$/)
const clientExtensionResults = z.record(z.string(), z.unknown()).optional()
/** `navigator.credentials.get()` result, as @simplewebauthn/browser
 * `startAuthentication()` returns it (base64url fields). */
export const passkeyAssertionInput = z.object({
  id: base64url(1366),
  rawId: base64url(1366),
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: base64url(4096),
    authenticatorData: base64url(4096),
    signature: base64url(2048),
    userHandle: base64url(512).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: clientExtensionResults,
})
/** `navigator.credentials.create()` result, as @simplewebauthn/browser
 * `startRegistration()` returns it (base64url fields). */
export const passkeyAttestationInput = z.object({
  id: base64url(1366),
  rawId: base64url(1366),
  type: z.literal('public-key'),
  response: z.object({
    clientDataJSON: base64url(4096),
    attestationObject: base64url(8192),
    authenticatorData: base64url(4096).optional(),
    transports: z.array(z.string().max(32)).max(8).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
    publicKey: base64url(4096).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: clientExtensionResults,
})
/** A passkey assertion answering a challenge from `POST /api/v1/auth/verify/options`. */
export const secondFactorPasskeyInput = z
  .object({ method: z.literal('passkey'), response: passkeyAssertionInput })
  .strict()
/** Proof of a second factor: a TOTP code, an unused recovery code, or a
 * passkey assertion. */
export const secondFactorInput = z.union([secondFactorCodeInput, secondFactorPasskeyInput])
const passkeyNickname = z
  .string()
  .trim()
  .min(1)
  .max(PASSKEY_NICKNAME_MAX)
  .regex(/^[^\p{Cc}]+$/u, 'must not contain control characters')
/** Starting a passkey registration re-proves the sign-in credential, like
 * starting a TOTP enrollment. */
export const passkeyRegistrationOptionsInput = totpEnrollInput
/** The authenticator's registration response and the name to show for it. */
export const passkeyRegisterInput = z
  .object({ response: passkeyAttestationInput, nickname: passkeyNickname })
  .strict()
export const passkeyRenameInput = z.object({ nickname: passkeyNickname }).strict()
/** A step-up names the catalog action it confirms and the resource path of
 * the request it is for (`OF_STEP_UP_REQUIRED` returns both). */
const stepUpActionId = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9_]+(\.[a-z0-9_]+)+$/)
const stepUpResource = z
  .string()
  .min(1)
  .max(2048)
  // A request path: printable ASCII without query or fragment, as the
  // middleware compares it with the URL path byte for byte.
  .regex(/^\/[\x21\x22\x24-\x3e\x40-\x7e]*$/)
/** `sign_in`: the pending session's second step. `step_up`: a factor proof
 * from a verified session: with `action` and `resource`, confirming one
 * protected action; without, the inline proof of removing a factor or
 * regenerating recovery codes. */
export const verifyOptionsInput = z
  .object({
    purpose: z.enum(['sign_in', 'step_up']),
    action: stepUpActionId.optional(),
    resource: stepUpResource.optional(),
  })
  .strict()
const verifyFields = {
  /** Absent: `sign_in`. */
  purpose: z.enum(['sign_in', 'step_up']).optional(),
  action: stepUpActionId.optional(),
  resource: stepUpResource.optional(),
}
/** `POST /api/v1/auth/verify`: a second-factor proof, and for a step-up the
 * action and resource it confirms. */
export const verifyInput = z.union([
  secondFactorCodeInput.extend(verifyFields),
  secondFactorPasskeyInput.extend(verifyFields),
])
const confirmInput = totpConfirmInput
const enrollInput = totpEnrollInput
const loginParam = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/)
const passkeyIdParam = z.string().regex(/^[0-9a-f]{16}$/)
/** Bodies carrying a WebAuthn response. */
const WEBAUTHN_BODY_LIMIT = 16 * 1024

type ProofInput = z.infer<typeof secondFactorInput>
type ProofMethod = ProofInput['method']
type AttemptPurpose = 'sign_in' | 'enroll' | 'remove' | 'regenerate' | 'step_up'

/** The step-up binding of a verify or verify/options body: null for
 * `sign_in` and for an unbound (inline-proof) `step_up`. `action` and
 * `resource` come together, and the resource must be a path the action's
 * routes serve. */
function stepUpBinding(body: {
  purpose?: 'sign_in' | 'step_up'
  action?: string
  resource?: string
}): ChallengeBinding | null {
  if (body.purpose !== 'step_up') {
    if (body.action !== undefined || body.resource !== undefined)
      throw new OfControlError(
        400,
        'Invalid request: action and resource apply to purpose step_up only',
        'OF_STEP_UP_ACTION_INVALID'
      )
    return null
  }
  if (body.action === undefined && body.resource === undefined) return null
  if (body.action === undefined || body.resource === undefined)
    throw new OfControlError(
      400,
      'Invalid request: a step-up names both action and resource',
      'OF_STEP_UP_ACTION_INVALID'
    )
  const action = stepUpAction(body.action)
  if (!action || action.routes.length === 0 || INLINE_PROOF_ACTIONS.has(action.id))
    throw new OfControlError(
      400,
      `Invalid request: unknown step-up action ${body.action}`,
      'OF_STEP_UP_ACTION_INVALID'
    )
  if (!stepUpResourceMatches(action.id, body.resource))
    throw new OfControlError(
      400,
      `Invalid request: ${body.resource} is not a resource of ${action.id}`,
      'OF_STEP_UP_ACTION_INVALID'
    )
  return { action: action.id, resource: body.resource }
}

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

const auditActorOf = principalActor

function principalLabel(principal: SessionPrincipal): string {
  if (principal.kind === 'member') return `member ${principal.login}`
  return principal.login === 'admin' ? 'the admin' : `admin ${principal.login}`
}

function recoveryHash(
  deps: AdminDeps,
  principal: { kind: string; login: string },
  normalized: string
): string {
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

/** Issue recovery codes for a principal that just gained a factor, unless
 * it still holds unused ones (they stay valid; nothing is returned). */
async function issueRecoveryCodesIfNone(
  deps: AdminDeps,
  db: PoolClient,
  principal: SessionPrincipal
): Promise<string[]> {
  const { rows: unused } = await db.query(
    `select 1 from plane_mfa_recovery_codes
      where principal_kind=$1 and login=$2 and used_at is null limit 1`,
    [principal.kind, principal.login]
  )
  return unused.length ? [] : issueRecoveryCodes(deps, db, principal)
}

/** The relying party for passkeys, or a 409 explaining why passkeys are off. */
function requireRelyingParty(deps: AdminDeps): Extract<RelyingParty, { available: true }> {
  const rp = relyingParty(deps.consolePublicOrigin)
  if (!rp.available) throw new OfControlError(409, rp.message, 'OF_PASSKEYS_UNAVAILABLE')
  return rp
}

function mapPasskey(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    nickname: String(row.nickname),
    createdAt: iso(row.created_at),
    lastUsedAt: row.last_used_at == null ? null : iso(row.last_used_at),
    transports: (row.transports as string[] | null) ?? [],
    backupEligible: row.backup_eligible === true,
    backedUp: row.backed_up === true,
  }
}

async function principalPasskeys(
  deps: AdminDeps,
  principal: SessionPrincipal
): Promise<Record<string, unknown>[]> {
  return rows(
    deps,
    `select * from plane_mfa_passkeys where principal_kind=$1 and login=$2
      order by created_at, id`,
    [principal.kind, principal.login]
  )
}

/** Postgres unique violation on the named constraint or index. */
function uniqueViolation(error: unknown, name: string): boolean {
  const e = error as { code?: string; constraint?: string } | null
  return e?.code === '23505' && e.constraint === name
}

async function notify(
  deps: AdminDeps,
  event: {
    type:
      | 'auth.mfa.enrolled'
      | 'auth.mfa.removed'
      | 'auth.recovery_code.used'
      | 'auth.second_factor.locked'
      | 'auth.second_factor.repeated_failures'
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
    action: 'auth.second_factor.failed' | 'auth.reauth.failed' | 'auth.step_up.failed',
    details: {
      method: ProofMethod | 'password'
      purpose: AttemptPurpose
      reason?: string
      passkeyId?: string
      nickname?: string
      stepUpAction?: string
    }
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
    } else if (locked) {
      // The fast per-address lock: repeated failures from one place. Each
      // lock starts from exactly one failure, so this fires once per lock.
      await notify(deps, {
        type: 'auth.second_factor.repeated_failures',
        principal,
        title: 'Repeated failed second-factor attempts',
        summary:
          `Several second-factor checks failed in a row for ${principalLabel(principal)}; ` +
          `checks from that address are locked for ${locked} seconds. ` +
          'If this was not you, someone may hold the password: rotate it.',
        data: { purpose: details.purpose, lockedForSeconds: locked },
      }).catch(logAuditError)
    }
    return locked
  }

  type CheckResult =
    | {
        ok: true
        method: ProofMethod
        recoveryCodesRemaining?: number
        passkey?: { id: string; nickname: string }
      }
    | { ok: false; response: Response }

  /**
   * Check a second-factor proof for the session's principal and consume it:
   * a TOTP step is recorded as `last_step` (no replay), a recovery code is
   * marked used, a passkey's challenge is deleted and its signature counter
   * advanced. The attempt is counted before the proof is looked at; failures
   * are audited (for a passkey with the reason, never the response).
   */
  async function checkCode(
    c: Context,
    session: ConsoleSession,
    input: ProofInput,
    purpose: 'sign_in' | 'remove' | 'regenerate' | 'step_up',
    binding: ChallengeBinding | null = null
  ): Promise<CheckResult> {
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    // A passkey proof needs the relying party before anything is counted.
    const rp = input.method === 'passkey' ? requireRelyingParty(deps) : null
    const key = attemptKey(session)
    const wait = await reserveAttempt(deps.pool, key)
    if (wait > 0) return { ok: false, response: rateLimited(c, wait) }

    let accepted = false
    let failure: { reason: string; passkeyId?: string; nickname?: string } | undefined
    let passkey: { id: string; nickname: string } | undefined
    // The attempt was reserved before the proof was looked at. An unexpected
    // throw (a transient DB error, an undecryptable secret, malformed
    // authenticator data) proves nothing about the code, so give the reserved
    // attempt back instead of letting server errors consume the user's
    // failure budget and eventually lock out a legitimate sign-in.
    try {
      if (input.method === 'passkey') {
        const challengePurpose: ChallengePurpose = purpose === 'sign_in' ? 'sign_in' : 'step_up'
        const challenge = claimedChallenge(input.response)
        const live = await consumeChallenge(
          deps.pool,
          challenge,
          session.idHash,
          challengePurpose,
          binding
        )
        const [row] = live
          ? await rows(
              deps,
              `select * from plane_mfa_passkeys
              where principal_kind=$1 and login=$2 and credential_id=$3`,
              [principal.kind, principal.login, input.response.id]
            )
          : []
        if (!live) failure = { reason: 'unknown_challenge' }
        else if (!row) failure = { reason: 'unknown_credential' }
        else {
          const stored = mapStoredPasskey(row)
          const named = { passkeyId: stored.id, nickname: stored.nickname }
          // The user handle, when the authenticator returns one, must be the
          // one this principal's passkeys were created with.
          const handle = input.response.response.userHandle
          const expectedHandle = passkeyUserHandle(deps.secrets.hmacSha256Hex, row, principal)
          if (handle !== undefined && handle.replace(/=+$/, '') !== expectedHandle)
            failure = { reason: 'user_handle_mismatch', ...named }
          else {
            const result = await verifyAssertion({
              rp: rp!,
              response: input.response,
              challenge: challenge!,
              passkey: stored,
            })
            if (!result.ok) failure = { reason: result.reason, ...named }
            else {
              // Atomic: the counter must still be below the new value (or
              // zero on both sides) when we write it.
              const [won] = await rows(
                deps,
                `update plane_mfa_passkeys
                  set sign_count=$2, backed_up=$3, last_used_at=now()
                where id=$1 and ((sign_count=0 and $2::bigint=0) or sign_count < $2::bigint)
                returning id`,
                [stored.id, result.newCounter, result.backedUp]
              )
              if (won) {
                accepted = true
                passkey = { id: stored.id, nickname: stored.nickname }
              } else failure = { reason: 'sign_count_regression', ...named }
            }
          }
        }
      } else if (input.method === 'totp') {
        const [factor] = await rows(
          deps,
          `select secret_sealed, last_step from plane_mfa_totp
          where principal_kind=$1 and login=$2 and confirmed_at is not null`,
          [principal.kind, principal.login]
        )
        if (factor) {
          const step = verifyTotp(
            deps.secrets.decrypt(
              String(factor.secret_sealed),
              secretContexts.mfaTotpSecret(principal.kind, principal.login)
            ),
            input.code,
            {
              lastStep: factor.last_step == null ? null : Number(factor.last_step),
            }
          )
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
          // A renamed or re-roled user's codes keep the key they were
          // hashed for; try each one the principal's codes carry.
          const hashKeys = await recoveryHashKeys(deps.pool, principal)
          const [used] = await rows(
            deps,
            `update plane_mfa_recovery_codes set used_at=now()
            where principal_kind=$1 and login=$2 and code_hash=any($3::text[]) and used_at is null
            returning 1`,
            [
              principal.kind,
              principal.login,
              hashKeys.map((hashKey) => recoveryHash(deps, hashKey, normalized)),
            ]
          )
          accepted = Boolean(used)
        }
      }
    } catch (error) {
      await releaseAttempt(deps.pool, key).catch(() => {})
      throw error
    }

    if (accepted) {
      // The proof was valid and the credential/challenge is already consumed:
      // resetting the counters is bookkeeping. Failing it must not deny the
      // sign-in (the counters only ever make later checks stricter).
      await recordAttemptSuccess(deps.pool, key).catch((error) => {
        console.error(
          '[openflare-plane] second-factor attempt reset failed:',
          error instanceof Error ? error.message : error
        )
      })
      if (input.method === 'recovery') {
        // The code is already consumed and the proof was valid: the remaining
        // count, the audit row and the notification are bookkeeping. A
        // transient failure in any of them must not turn a valid sign-in into
        // a 500, because the retry would present a dead code and count as a
        // failure against the address lock.
        const remaining = await remainingRecoveryCodes(deps, principal).catch((error) => {
          console.error(
            '[openflare-plane] recovery-code count failed:',
            error instanceof Error ? error.message : error
          )
          return 0
        })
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
        }).catch(logAuditError)
        await notify(deps, {
          type: 'auth.recovery_code.used',
          principal,
          title: 'Recovery code used',
          summary: `A recovery code was used for ${principalLabel(principal)}; ${remaining} remain.`,
          data: { purpose, remaining },
        }).catch(logAuditError)
        return { ok: true, method: input.method, recoveryCodesRemaining: remaining }
      }
      return { ok: true, method: input.method, ...(passkey ? { passkey } : {}) }
    }

    const locked = await recordFailure(
      c,
      principal,
      key,
      binding ? 'auth.step_up.failed' : 'auth.second_factor.failed',
      {
        method: input.method,
        purpose,
        ...failure,
        ...(binding ? { stepUpAction: binding.action } : {}),
      }
    )
    if (locked) return { ok: false, response: rateLimited(c, locked) }
    if (input.method === 'passkey')
      throw new OfControlError(
        401,
        failure?.reason === 'unknown_challenge'
          ? 'The passkey request expired or was already used; try again'
          : 'Passkey verification failed',
        'OF_SECOND_FACTOR_INVALID'
      )
    throw new OfControlError(401, 'Invalid second-factor code', 'OF_SECOND_FACTOR_INVALID')
  }

  /**
   * After one factor of `principal` was deleted inside `db` (which holds the
   * factor lock): when none is left, delete the recovery codes, attempts and
   * challenges, end the principal's other sessions and revoke MCP grants
   * made from a member's bare credential, all in the same transaction.
   * Whether a session is pending follows from a factor existing, so removing
   * the last one would otherwise silently raise every password-only
   * session; and the credential works again, so a grant made from it while
   * the factor existed must not revive. With factors left, nothing changes.
   */
  async function afterFactorRemoved(
    db: PoolClient,
    principal: SessionPrincipal,
    keepSession: string
  ): Promise<{
    lastFactor: boolean
    recoveryCodesDeleted: number
    sessionsRevoked: number
    mcpGrantsRevoked: number
  }> {
    if (await hasSecondFactor(db, principal.kind, principal.login))
      return { lastFactor: false, recoveryCodesDeleted: 0, sessionsRevoked: 0, mcpGrantsRevoked: 0 }
    const revoked = await db.query(
      `update plane_console_sessions set revoked_at=now()
        where principal_kind=$1 and login=$2 and id_hash<>$3 and revoked_at is null
          and expires_at > now() and idle_expires_at > now()`,
      [principal.kind, principal.login, keepSession]
    )
    const cleared = await clearSecondFactors(db, principal.kind, principal.login)
    return {
      lastFactor: true,
      recoveryCodesDeleted: cleared.recoveryCodes,
      sessionsRevoked: revoked.rowCount ?? 0,
      mcpGrantsRevoked:
        principal.kind === 'member' ? await revokeMemberCredentialGrants(db, principal.login) : 0,
    }
  }

  /**
   * Replace `session` with a new aal 2 session (new token, same absolute
   * expiry, same client details); the old token stops working. Runs inside
   * the caller's transaction.
   *
   * `stepUp: 'verified'` is for a proof of an existing factor (sign-in
   * verify): the new session's step-up time is now, opening the grace
   * window. `'carry'` is for enrolling a factor (app confirm, passkey
   * registration): adding a factor proves nothing about the existing ones,
   * so the step-up time carries over unchanged.
   */
  async function rotateToVerified(
    db: PoolClient,
    session: ConsoleSession,
    stepUp: 'verified' | 'carry'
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
       values ($1, $2, $3, 2, case when $9::boolean then now() else $10::timestamptz end, $4,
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
        stepUp === 'verified',
        previous.step_up_at ?? null,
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
    const passkeys = await principalPasskeys(deps, principal)
    const rp = relyingParty(deps.consolePublicOrigin)
    const anyFactor = enrolled || passkeys.length > 0
    return c.json({
      data: {
        totp: {
          enrolled,
          confirmedAt: enrolled ? iso(totp!.confirmed_at) : null,
          pendingExpiresAt:
            totp && !enrolled && totp.pending_live ? iso(totp.pending_expires_at) : null,
        },
        passkeys: {
          available: rp.available,
          ...(rp.available
            ? { rpId: rp.rpId, origin: rp.origin }
            : { unavailableReason: rp.reason, unavailableMessage: rp.message }),
          max: MAX_PASSKEYS_PER_PRINCIPAL,
          items: passkeys.map(mapPasskey),
        },
        recoveryCodes: {
          remaining: anyFactor ? await remainingRecoveryCodes(deps, principal) : 0,
        },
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
      [
        principal.kind,
        principal.login,
        deps.secrets.encrypt(secret, secretContexts.mfaTotpSecret(principal.kind, principal.login)),
        PENDING_ENROLLMENT_SECONDS,
      ]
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
    const step = verifyTotp(
      deps.secrets.decrypt(sealed, secretContexts.mfaTotpSecret(principal.kind, principal.login)),
      body.code
    )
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
      await lockSecondFactors(db, principal.kind, principal.login)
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
      const issued = await issueRecoveryCodesIfNone(deps, db, principal)
      // The session that just proved the factor is replaced by a verified
      // one under a new token, like the sign-in verify step.
      const rotated = await rotateToVerified(db, session, 'carry')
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
    const body = parse(secondFactorInput, await readJson(c, WEBAUTHN_BODY_LIMIT))
    if (!(await confirmedFactor(principal)))
      throw new OfControlError(404, 'No authenticator app is enrolled', 'OF_MFA_NOT_ENROLLED')
    const check = await checkCode(c, session, body, 'remove')
    if (!check.ok) return check.response
    const outcome = await withTransaction(deps, async (db) => {
      await lockSecondFactors(db, principal.kind, principal.login)
      const deleted = await db.query(
        `delete from plane_mfa_totp where principal_kind=$1 and login=$2
          and confirmed_at is not null`,
        [principal.kind, principal.login]
      )
      if (!deleted.rowCount)
        throw new OfControlError(404, 'No authenticator app is enrolled', 'OF_MFA_NOT_ENROLLED')
      return afterFactorRemoved(db, principal, session.idHash)
    })
    await recordAudit(c, {
      action: 'auth.mfa.removed',
      resourceKind: 'auth.mfa',
      resourceId: principal.login,
      details: {
        method: 'totp',
        verifiedWith: check.method,
        ...(check.passkey ? { verifiedWithPasskey: check.passkey.id } : {}),
        lastFactor: outcome.lastFactor,
        sessionsRevoked: outcome.sessionsRevoked,
        ...(principal.kind === 'member' && outcome.lastFactor
          ? { mcpGrantsRevoked: outcome.mcpGrantsRevoked }
          : {}),
      },
    })
    await notify(deps, {
      type: 'auth.mfa.removed',
      principal,
      title: outcome.lastFactor ? 'Second factor removed' : 'Authenticator app removed',
      summary: `The authenticator app of ${principalLabel(principal)} was removed.`,
      data: { reason: 'removed_by_owner', method: 'totp', lastFactor: outcome.lastFactor },
    })
    return c.json({
      data: {
        removed: true,
        lastFactor: outcome.lastFactor,
        recoveryCodesDeleted: outcome.recoveryCodesDeleted,
        sessionsRevoked: outcome.sessionsRevoked,
      },
    })
  })

  app.post('/api/v1/auth/mfa/recovery-codes', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const body = parse(secondFactorInput, await readJson(c, WEBAUTHN_BODY_LIMIT))
    if (!(await hasSecondFactor(deps.pool, principal.kind, principal.login)))
      throw new OfControlError(404, 'No second factor is enrolled', 'OF_MFA_NOT_ENROLLED')
    const check = await checkCode(c, session, body, 'regenerate')
    if (!check.ok) return check.response
    const codes = await withTransaction(deps, async (db) => {
      // Serialize against last-factor removal, admin reset and the other
      // factor mutations: they all take this lock, so once it is held the
      // factor set the pre-transaction checks saw cannot have changed
      // underneath. The rechecks matter exactly then — removal deletes the
      // recovery codes this regeneration would otherwise resurrect (and a
      // later re-enrollment would keep, because issueRecoveryCodesIfNone
      // preserves unused codes) and revokes the other sessions, this one
      // included.
      await lockSecondFactors(db, principal.kind, principal.login)
      if (!(await hasSecondFactor(db, principal.kind, principal.login)))
        throw new OfControlError(404, 'No second factor is enrolled', 'OF_MFA_NOT_ENROLLED')
      const live = await db.query(
        `select 1 from plane_console_sessions
          where id_hash=$1 and revoked_at is null
            and expires_at > now() and idle_expires_at > now()`,
        [session.idHash]
      )
      if (!live.rowCount)
        throw new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')
      const issued = await issueRecoveryCodes(deps, db, principal)
      await recordAudit(
        c,
        {
          action: 'auth.recovery_codes.regenerated',
          resourceKind: 'auth.mfa',
          resourceId: principal.login,
          details: {
            recoveryCodes: issued.length,
            verifiedWith: check.method,
            ...(check.passkey ? { verifiedWithPasskey: check.passkey.id } : {}),
          },
        },
        db
      )
      return issued
    })
    return c.json({ data: { recoveryCodes: codes } })
  })

  app.post('/api/v1/auth/mfa/passkeys/options', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const rp = requireRelyingParty(deps)
    const body = parse(passkeyRegistrationOptionsInput, await readJson(c, 4 * 1024))
    // Re-prove the sign-in credential, as for an authenticator app: a session
    // token alone cannot add a factor. Counted like a code check.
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
    const existing = (await principalPasskeys(deps, principal)).map(mapStoredPasskey)
    if (existing.length >= MAX_PASSKEYS_PER_PRINCIPAL)
      throw new OfControlError(
        409,
        `At most ${MAX_PASSKEYS_PER_PRINCIPAL} passkeys can be registered; remove one first`,
        'OF_PASSKEY_LIMIT'
      )
    const options = await registrationOptions({
      rp,
      userId: new Uint8Array(
        Buffer.from(
          await principalUserHandle(deps.pool, deps.secrets.hmacSha256Hex, principal),
          'base64url'
        )
      ),
      userName: principal.login,
      userDisplayName:
        principal.kind === 'admin' && principal.login === 'admin'
          ? 'OpenFlare admin'
          : principal.login,
      exclude: existing,
    })
    const expiresAt = await storeChallenge(deps.pool, {
      challenge: options.challenge,
      sessionIdHash: session.idHash,
      kind: principal.kind,
      login: principal.login,
      purpose: 'register',
    })
    await recordAudit(c, {
      action: 'auth.mfa.enrollment_started',
      resourceKind: 'auth.mfa',
      resourceId: principal.login,
      details: { method: 'passkey' },
    })
    return c.json({ data: { options, expiresAt: iso(expiresAt) } }, 201)
  })

  app.post('/api/v1/auth/mfa/passkeys', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const rp = requireRelyingParty(deps)
    const body = parse(passkeyRegisterInput, await readJson(c, WEBAUTHN_BODY_LIMIT))
    // The challenge goes first, and whatever follows, it is gone.
    const challenge = claimedChallenge(body.response)
    if (!(await consumeChallenge(deps.pool, challenge, session.idHash, 'register')))
      throw new OfControlError(
        409,
        'The passkey registration expired or was already used; start again',
        'OF_PASSKEY_CHALLENGE_INVALID'
      )
    const verified = await verifyRegistration({
      rp,
      response: body.response,
      challenge: challenge!,
    })
    if (!verified)
      throw new OfControlError(
        400,
        'The passkey could not be verified (it must come from this console and verify the user)',
        'OF_PASSKEY_REGISTRATION_FAILED'
      )
    const id = newPasskeyId()
    const result = await withTransaction(deps, async (db) => {
      await lockSecondFactors(db, principal.kind, principal.login)
      const { rows: counted } = await db.query(
        'select count(*)::int as n from plane_mfa_passkeys where principal_kind=$1 and login=$2',
        [principal.kind, principal.login]
      )
      if (Number(counted[0]?.n ?? 0) >= MAX_PASSKEYS_PER_PRINCIPAL)
        throw new OfControlError(
          409,
          `At most ${MAX_PASSKEYS_PER_PRINCIPAL} passkeys can be registered; remove one first`,
          'OF_PASSKEY_LIMIT'
        )
      let inserted
      try {
        await db.query('savepoint passkey_insert')
        const handle = await principalUserHandle(db, deps.secrets.hmacSha256Hex, principal)
        inserted = await db.query(
          `insert into plane_mfa_passkeys
             (id, principal_kind, login, credential_id, public_key, sign_count, transports,
              aaguid, backup_eligible, backed_up, nickname, user_handle)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           returning *`,
          [
            id,
            principal.kind,
            principal.login,
            verified.credentialId,
            Buffer.from(verified.publicKey),
            verified.signCount,
            verified.transports,
            verified.aaguid,
            verified.backupEligible,
            verified.backedUp,
            body.nickname,
            handle,
          ]
        )
      } catch (error) {
        await db.query('rollback to savepoint passkey_insert').catch(() => {})
        if (uniqueViolation(error, 'plane_mfa_passkeys_credential_id_key'))
          throw new OfControlError(
            409,
            'This passkey is already registered',
            'OF_PASSKEY_ALREADY_REGISTERED'
          )
        if (uniqueViolation(error, 'plane_mfa_passkeys_nickname'))
          throw new OfControlError(
            409,
            'Another passkey already has this name',
            'OF_PASSKEY_NICKNAME_TAKEN'
          )
        throw error
      }
      const issued = await issueRecoveryCodesIfNone(deps, db, principal)
      // The session that just registered the factor is replaced by a
      // verified one under a new token, as after confirming TOTP.
      const rotated = await rotateToVerified(db, session, 'carry')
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
            method: 'passkey',
            passkeyId: id,
            nickname: body.nickname,
            recoveryCodes: issued.length,
            session: publicId(rotated.idHash),
            replaced: publicId(session.idHash),
            ...(principal.kind === 'member' ? { mcpGrantsRevoked } : {}),
          },
        },
        db
      )
      return { codes: issued, passkey: inserted.rows[0]!, ...rotated }
    })
    await notify(deps, {
      type: 'auth.mfa.enrolled',
      principal,
      title: 'Passkey registered',
      summary: `A passkey named "${body.nickname}" was registered for ${principalLabel(principal)}.`,
      data: { method: 'passkey', passkeyId: id, nickname: body.nickname },
    })
    return c.json({
      data: {
        enrolled: true,
        passkey: mapPasskey(result.passkey),
        aal: 2,
        recoveryCodes: result.codes,
        token: result.token,
        session: mapSession(result.row, result.idHash),
      },
    })
  })

  app.patch('/api/v1/auth/mfa/passkeys/:id', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const id = parse(passkeyIdParam, c.req.param('id'))
    const body = parse(passkeyRenameInput, await readJson(c, 4 * 1024))
    let renamed: Record<string, unknown> | undefined
    try {
      ;[renamed] = await rows(
        deps,
        `with previous as (
           select nickname from plane_mfa_passkeys
            where id=$1 and principal_kind=$2 and login=$3
         )
         update plane_mfa_passkeys k set nickname=$4
           from previous
          where k.id=$1 and k.principal_kind=$2 and k.login=$3
          returning k.*, previous.nickname as previous_nickname`,
        [id, principal.kind, principal.login, body.nickname]
      )
    } catch (error) {
      if (uniqueViolation(error, 'plane_mfa_passkeys_nickname'))
        throw new OfControlError(
          409,
          'Another passkey already has this name',
          'OF_PASSKEY_NICKNAME_TAKEN'
        )
      throw error
    }
    if (!renamed) throw new OfControlError(404, 'Passkey not found', 'OF_PASSKEY_NOT_FOUND')
    await recordAudit(c, {
      action: 'auth.mfa.renamed',
      resourceKind: 'auth.mfa',
      resourceId: principal.login,
      details: {
        method: 'passkey',
        passkeyId: id,
        nickname: body.nickname,
        previousNickname: String(renamed.previous_nickname),
      },
    })
    return c.json({ data: mapPasskey(renamed) })
  })

  app.delete('/api/v1/auth/mfa/passkeys/:id', async (c) => {
    const session = requireConsoleSession(c)
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const id = parse(passkeyIdParam, c.req.param('id'))
    const body = parse(secondFactorInput, await readJson(c, WEBAUTHN_BODY_LIMIT))
    const [target] = await rows(
      deps,
      'select nickname from plane_mfa_passkeys where id=$1 and principal_kind=$2 and login=$3',
      [id, principal.kind, principal.login]
    )
    if (!target) throw new OfControlError(404, 'Passkey not found', 'OF_PASSKEY_NOT_FOUND')
    const check = await checkCode(c, session, body, 'remove')
    if (!check.ok) return check.response
    const nickname = String(target.nickname)
    const outcome = await withTransaction(deps, async (db) => {
      await lockSecondFactors(db, principal.kind, principal.login)
      const deleted = await db.query(
        'delete from plane_mfa_passkeys where id=$1 and principal_kind=$2 and login=$3',
        [id, principal.kind, principal.login]
      )
      if (!deleted.rowCount)
        throw new OfControlError(404, 'Passkey not found', 'OF_PASSKEY_NOT_FOUND')
      return afterFactorRemoved(db, principal, session.idHash)
    })
    await recordAudit(c, {
      action: 'auth.mfa.removed',
      resourceKind: 'auth.mfa',
      resourceId: principal.login,
      details: {
        method: 'passkey',
        passkeyId: id,
        nickname,
        verifiedWith: check.method,
        ...(check.passkey ? { verifiedWithPasskey: check.passkey.id } : {}),
        lastFactor: outcome.lastFactor,
        sessionsRevoked: outcome.sessionsRevoked,
        ...(principal.kind === 'member' && outcome.lastFactor
          ? { mcpGrantsRevoked: outcome.mcpGrantsRevoked }
          : {}),
      },
    })
    await notify(deps, {
      type: 'auth.mfa.removed',
      principal,
      title: outcome.lastFactor ? 'Second factor removed' : 'Passkey removed',
      summary: `The passkey named "${nickname}" of ${principalLabel(principal)} was removed.`,
      data: {
        reason: 'removed_by_owner',
        method: 'passkey',
        passkeyId: id,
        nickname,
        lastFactor: outcome.lastFactor,
      },
    })
    return c.json({
      data: {
        removed: true,
        lastFactor: outcome.lastFactor,
        recoveryCodesDeleted: outcome.recoveryCodesDeleted,
        sessionsRevoked: outcome.sessionsRevoked,
      },
    })
  })

  /**
   * `POST /api/v1/auth/verify` with `purpose: "step_up"`: a fresh factor proof
   * from a verified session. It renews `step_up_at` (what `grace` actions
   * check) without rotating the session; for an action in `always` mode it
   * also returns a single-use token bound to this session, action and
   * resource. Without a binding it only renews `step_up_at`.
   */
  async function stepUp(
    c: Context,
    session: ConsoleSession,
    proof: ProofInput,
    binding: ChallengeBinding | null
  ): Promise<Response> {
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    if (session.pending)
      throw new OfControlError(
        403,
        'Verify the second factor to continue',
        'OF_SECOND_FACTOR_REQUIRED'
      )
    if (!session.hasFactor)
      throw new OfControlError(
        409,
        'No second factor is enrolled to confirm with',
        'OF_SECOND_FACTOR_NOT_ENROLLED'
      )
    const check = await checkCode(c, session, proof, 'step_up', binding)
    if (!check.ok) return check.response
    const policy = c.get('stepUpPolicy') ?? (await loadStepUpPolicy(deps.pool))
    const mode = binding ? (requiredStepUp(binding.action, policy)?.mode ?? null) : null
    const result = await withTransaction(deps, async (db) => {
      const [row] = (
        await db.query(
          `update plane_console_sessions set step_up_at=now()
            where id_hash=$1 and revoked_at is null
              and expires_at > now() and idle_expires_at > now()
            returning step_up_at`,
          [session.idHash]
        )
      ).rows
      if (!row) throw new OfControlError(401, 'Session expired or revoked', 'OF_SESSION_INVALID')
      const minted =
        binding && mode === 'always'
          ? await mintStepUpToken(db, { sessionIdHash: session.idHash, ...binding })
          : null
      await insertAuditEvent(db, {
        actorKind: auditActorOf(principal).kind,
        actorId: auditActorOf(principal).id,
        action: 'auth.step_up.succeeded',
        resourceKind: 'auth.session',
        resourceId: publicId(session.idHash),
        outcome: 'success',
        requestId: requestIdOf(c),
        sourceIp: requestIp(c),
        details: {
          method: check.method,
          ...(check.passkey
            ? { passkeyId: check.passkey.id, nickname: check.passkey.nickname }
            : {}),
          ...(binding
            ? { stepUpAction: binding.action, resource: binding.resource, mode: mode ?? 'off' }
            : {}),
          session: publicId(session.idHash),
        },
      })
      return { stepUpAt: iso(row.step_up_at), minted }
    })
    return c.json({
      data: {
        purpose: 'step_up' as const,
        aal: session.aal,
        action: binding?.action ?? null,
        resource: binding?.resource ?? null,
        stepUpAt: result.stepUpAt,
        ...(result.minted
          ? {
              stepUpToken: result.minted.token,
              stepUpTokenExpiresAt: result.minted.expiresAt,
            }
          : {}),
        ...(check.recoveryCodesRemaining !== undefined
          ? { recoveryCodesRemaining: check.recoveryCodesRemaining }
          : {}),
      },
    })
  }

  app.post('/api/v1/auth/verify/options', async (c) => {
    const session = c.get('consoleSession')
    if (!session)
      throw new OfControlError(400, 'Verification needs a console session', 'OF_SESSION_REQUIRED')
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const body = parse(verifyOptionsInput, await readJson(c, 4 * 1024))
    const binding = stepUpBinding(body)
    if (body.purpose === 'sign_in' && !session.pending)
      throw new OfControlError(
        409,
        'This session needs no second-factor verification',
        'OF_SECOND_FACTOR_NOT_PENDING'
      )
    if (body.purpose === 'step_up' && session.pending)
      throw new OfControlError(
        403,
        'Verify the second factor to continue',
        'OF_SECOND_FACTOR_REQUIRED'
      )
    const rp = requireRelyingParty(deps)
    const passkeys = (await principalPasskeys(deps, principal)).map(mapStoredPasskey)
    if (!passkeys.length)
      throw new OfControlError(404, 'No passkey is registered', 'OF_PASSKEY_NOT_REGISTERED')
    const options = await authenticationOptions({ rp, allow: passkeys })
    const expiresAt = await storeChallenge(deps.pool, {
      challenge: options.challenge,
      sessionIdHash: session.idHash,
      kind: principal.kind,
      login: principal.login,
      purpose: body.purpose,
      binding,
    })
    return c.json({ data: { options, expiresAt: iso(expiresAt) } })
  })

  app.post('/api/v1/auth/verify', async (c) => {
    // Writes its own success/failure rows (like sign-in).
    c.set('auditHandled', true)
    const session = c.get('consoleSession')
    if (!session)
      throw new OfControlError(400, 'Verification needs a console session', 'OF_SESSION_REQUIRED')
    const principal: SessionPrincipal = { kind: session.kind, login: session.login }
    const {
      purpose = 'sign_in',
      action,
      resource,
      ...proof
    } = parse(verifyInput, await readJson(c, WEBAUTHN_BODY_LIMIT))
    const binding = stepUpBinding({ purpose, action, resource })
    if (purpose === 'step_up') return stepUp(c, session, proof as ProofInput, binding)
    if (!session.pending)
      throw new OfControlError(
        409,
        'This session needs no second-factor verification',
        'OF_SECOND_FACTOR_NOT_PENDING'
      )
    const check = await checkCode(c, session, proof as ProofInput, 'sign_in')
    if (!check.ok) return check.response

    // Rotate: the verified session gets a new token; the password-only one
    // is revoked, so a token observed before verification is worthless.
    const { token, idHash, row } = await withTransaction(deps, async (db) => {
      const rotated = await rotateToVerified(db, session, 'verified')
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
          ...(check.passkey
            ? { passkeyId: check.passkey.id, nickname: check.passkey.nickname }
            : {}),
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
    // Factor clearing, session revocation and key revocation must commit
    // atomically: committing the clear alone would instantly upgrade the
    // member's pending sessions to non-pending (authorizeSession recomputes
    // has_factor=false) for the whole window before the revocations land —
    // the exact gap a reset is meant to close. Inside one transaction the
    // pending sessions stay restricted until every revocation is durable,
    // and any failure rolls the factor deletion back with them.
    const { cleared, mcpGrantsRevoked, sessionsRevoked, memberApiKeysRevoked } =
      await withTransaction(deps, async (db) => {
        const cleared = await clearSecondFactors(db, 'member', login)
        const mcpGrantsRevoked = await revokeMemberCredentialGrants(db, login)
        const sessionsRevoked = await revokePrincipalSessions(db, 'member', login)
        const { rowCount } = await db.query(
          'update plane_member_api_keys set revoked_at=now() where login=$1 and revoked_at is null',
          [login]
        )
        return {
          cleared,
          mcpGrantsRevoked,
          sessionsRevoked,
          memberApiKeysRevoked: rowCount ?? 0,
        }
      })
    await recordAudit(c, {
      action: 'auth.mfa.reset',
      resourceKind: 'member',
      resourceId: login,
      details: {
        totp: cleared.totp,
        passkeys: cleared.passkeys,
        recoveryCodes: cleared.recoveryCodes,
        sessionsRevoked,
        mcpGrantsRevoked,
        memberApiKeysRevoked,
      },
    })
    if (cleared.totp || cleared.passkeys > 0)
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
        passkeysRemoved: cleared.passkeys,
        recoveryCodesDeleted: cleared.recoveryCodes,
        sessionsRevoked,
        memberApiKeysRevoked,
      },
    })
  })
}
