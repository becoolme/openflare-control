import type { Pool, PoolClient } from 'pg'
import { clearAttempts } from './attempts.js'

/**
 * Second-factor rows, keyed by `(principal_kind, login)`; the operator is
 * `('admin', 'admin')`. `plane_mfa_totp` holds at most one TOTP factor per
 * principal: a row with `confirmed_at` null is a pending enrollment, valid
 * for {@link PENDING_ENROLLMENT_SECONDS}.
 */
export type MfaPrincipalKind = 'admin' | 'member'
type Db = Pool | PoolClient

export const PENDING_ENROLLMENT_SECONDS = 600

/** True when the principal holds a confirmed second factor. This is the one
 * "has a confirmed factor" check: Basic refusal, the member-credential
 * refusal below and MCP grant liveness all go through it, so another factor
 * kind (passkeys) only has to be added here. */
export async function hasSecondFactor(
  db: Db,
  kind: MfaPrincipalKind,
  login: string
): Promise<boolean> {
  const { rows } = await db.query(
    `select 1 from plane_mfa_totp
      where principal_kind=$1 and login=$2 and confirmed_at is not null`,
    [kind, login]
  )
  return rows.length > 0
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

/** Delete every factor (confirmed or pending) and recovery code of one
 * principal. Returns what was there. */
export async function clearSecondFactors(
  db: Db,
  kind: MfaPrincipalKind,
  login: string
): Promise<{ totp: boolean; recoveryCodes: number }> {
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
  // Attempt counters, locks and strikes go with the factor.
  await clearAttempts(db, kind, login)
  return {
    totp: totp.rows.some((row) => row.confirmed_at != null),
    recoveryCodes: codes.rows.filter((row) => row.used_at == null).length,
  }
}
