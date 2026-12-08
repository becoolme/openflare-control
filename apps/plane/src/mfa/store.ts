import type { Pool, PoolClient } from 'pg'
import { clearAttempts } from './attempts.js'

/**
 * Second-factor rows, keyed by `(principal_kind, login)`; the operator is
 * `('admin', 'admin')`. `plane_mfa_totp` holds at most one TOTP factor per
 * principal: a row with `confirmed_at` null is a pending enrollment, valid
 * for {@link PENDING_ENROLLMENT_SECONDS}. `plane_mfa_passkeys` holds any
 * number of registered passkeys; each one is a factor.
 */
export type MfaPrincipalKind = 'admin' | 'member'
type Db = Pool | PoolClient

export const PENDING_ENROLLMENT_SECONDS = 600

/** SQL boolean expression: the principal named by the SQL expressions
 * `kind` and `login` holds a confirmed TOTP factor or at least one passkey.
 * {@link hasSecondFactor} and the session lookup (admin/authSessions.ts)
 * both use it, so every factor kind counts the same everywhere. */
export function secondFactorExistsSql(kind: string, login: string): string {
  return `(exists(select 1 from plane_mfa_totp f
                   where f.principal_kind = ${kind} and f.login = ${login}
                     and f.confirmed_at is not null)
           or exists(select 1 from plane_mfa_passkeys k
                      where k.principal_kind = ${kind} and k.login = ${login}))`
}

/** True when the principal holds a second factor: a confirmed TOTP factor or
 * a passkey. This is the one "has a confirmed factor" check: Basic refusal,
 * pending sessions, the member-credential refusal below and MCP grant
 * liveness all go through it (or {@link secondFactorExistsSql}). */
export async function hasSecondFactor(
  db: Db,
  kind: MfaPrincipalKind,
  login: string
): Promise<boolean> {
  const { rows } = await db.query(`select ${secondFactorExistsSql('$1', '$2')} as present`, [
    kind,
    login,
  ])
  return rows[0]?.present === true
}

export type SecondFactorMethod = 'passkey' | 'totp' | 'recovery'

/** The second-factor methods the principal can verify with right now, in
 * the order a sign-in screen should offer them: passkey first, then the
 * authenticator app, then an unused recovery code. Empty when the principal
 * holds no factor. */
export async function secondFactorMethods(
  db: Db,
  kind: MfaPrincipalKind,
  login: string
): Promise<SecondFactorMethod[]> {
  const { rows } = await db.query(
    `select exists(select 1 from plane_mfa_passkeys
                    where principal_kind=$1 and login=$2) as passkey,
            exists(select 1 from plane_mfa_totp
                    where principal_kind=$1 and login=$2 and confirmed_at is not null) as totp,
            exists(select 1 from plane_mfa_recovery_codes
                    where principal_kind=$1 and login=$2 and used_at is null) as recovery`,
    [kind, login]
  )
  const row = rows[0] ?? {}
  if (!row.passkey && !row.totp) return []
  return (['passkey', 'totp', 'recovery'] as const).filter((method) => row[method] === true)
}

/** Serialize factor changes of one principal (enroll, register, remove) for
 * the rest of the caller's transaction, so "was this the last factor?" is
 * answered against a stable set. */
export async function lockSecondFactors(
  db: Db,
  kind: MfaPrincipalKind,
  login: string
): Promise<void> {
  await db.query(`select pg_advisory_xact_lock(hashtext('plane_mfa:' || $1 || ':' || $2))`, [
    kind,
    login,
  ])
}

/** Refusal for a member `ofm_` credential presented as anything but the
 * console sign-in password once that member holds a confirmed factor. */
export const MEMBER_CREDENTIAL_REQUIRES_SESSION = {
  code: 'OF_MEMBER_CREDENTIAL_REQUIRES_SESSION',
  message:
    'Two-factor authentication is enabled for this member, so its ofm_ credential only signs in to the console. Sign in to the console, or ask an administrator for the narrowest credential that does the job: a worker token (ofw_) for one worker, or an API key (ofk_) limited to the scopes needed.',
} as const

/** Whether a member's `ofm_` credential may authenticate API calls on its
 * own (Bearer, MCP authorization). False once the member holds a confirmed
 * second factor; the console sign-in password step is not affected. */
export async function memberCredentialUsable(db: Db, login: string): Promise<boolean> {
  return !(await hasSecondFactor(db, 'member', login))
}

/** Delete every factor (confirmed or pending TOTP, every passkey), recovery
 * code and outstanding WebAuthn challenge of one principal. Returns what was
 * there. */
export async function clearSecondFactors(
  db: Db,
  kind: MfaPrincipalKind,
  login: string
): Promise<{ totp: boolean; passkeys: number; recoveryCodes: number }> {
  await lockSecondFactors(db, kind, login)
  const passkeys = await db.query(
    'delete from plane_mfa_passkeys where principal_kind=$1 and login=$2',
    [kind, login]
  )
  const totp = await db.query(
    `delete from plane_mfa_totp where principal_kind=$1 and login=$2
      returning confirmed_at`,
    [kind, login]
  )
  const codes = await db.query(
    `delete from plane_mfa_recovery_codes where principal_kind=$1 and login=$2
      returning used_at`,
    [kind, login]
  )
  await db.query('delete from plane_mfa_challenges where principal_kind=$1 and login=$2', [
    kind,
    login,
  ])
  // Attempt counters, locks and strikes go with the factor.
  await clearAttempts(db, kind, login)
  return {
    totp: totp.rows.some((row) => row.confirmed_at != null),
    passkeys: passkeys.rowCount ?? 0,
    recoveryCodes: codes.rows.filter((row) => row.used_at == null).length,
  }
}
