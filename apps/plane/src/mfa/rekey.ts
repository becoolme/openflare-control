import type { PoolClient } from 'pg'
import { userHandle } from './passkeys.js'
import { lockSecondFactors, type MfaPrincipalKind } from './store.js'
import type { SecretsCipher } from '../secretsCipher.js'
import { secretContexts } from '../secretContexts.js'
import { sqlFragment } from '../sqlFragment.js'

/**
 * Moving a principal's second factors to a new `(kind, login)` key: a user
 * renamed, or moved between the member role and owner/admin.
 *
 * Two bindings are derived from the principal and must survive the move:
 *  - a passkey's WebAuthn user handle lives on the authenticator, so it is
 *    stored on the row (`plane_mfa_passkeys.user_handle`) and verified
 *    against the stored value, never re-derived from the new key;
 *  - a recovery code's hash input includes kind and login, so the pair it
 *    was hashed for is recorded (`hash_kind`/`hash_login`) and verification
 *    hashes the typed code for every pair the principal's codes carry.
 */

type Hmac = (domain: string, message: string) => string

export interface PrincipalKey {
  kind: MfaPrincipalKind
  login: string
}

/** base64url of the handle a principal's passkeys were created with when
 * the row predates the stored column. */
export function derivedUserHandle(hmac: Hmac, key: PrincipalKey): string {
  return Buffer.from(userHandle(hmac, key.kind, key.login)).toString('base64url')
}

/** The handle a stored passkey row was created with (base64url). */
export function passkeyUserHandle(
  hmac: Hmac,
  row: Record<string, unknown>,
  key: PrincipalKey
): string {
  return row.user_handle == null ? derivedUserHandle(hmac, key) : String(row.user_handle)
}

/** The handle new passkeys of this principal get: the one its existing
 * passkeys carry (a rekeyed principal keeps its old handle), else the one
 * derived from its current key. */
export async function principalUserHandle(
  db: Pick<PoolClient, 'query'>,
  hmac: Hmac,
  key: PrincipalKey
): Promise<string> {
  const { rows } = await db.query(
    `select user_handle from plane_mfa_passkeys
      where principal_kind=$1 and login=$2 and user_handle is not null
      order by created_at limit 1`,
    [key.kind, key.login]
  )
  return rows[0]?.user_handle == null ? derivedUserHandle(hmac, key) : String(rows[0].user_handle)
}

/** The distinct `(kind, login)` pairs a principal's unused recovery codes
 * were hashed for. */
export async function recoveryHashKeys(
  db: Pick<PoolClient, 'query'>,
  key: PrincipalKey
): Promise<PrincipalKey[]> {
  const { rows } = await db.query(
    `select distinct coalesce(hash_kind, principal_kind) as kind, coalesce(hash_login, login) as login
       from plane_mfa_recovery_codes
      where principal_kind=$1 and login=$2 and used_at is null`,
    [key.kind, key.login]
  )
  return rows.map((row) => ({ kind: row.kind as MfaPrincipalKind, login: String(row.login) }))
}

export interface RekeyResult {
  passkeys: number
  recoveryCodes: number
  totp: number
}

/**
 * Move every second factor and attempt counter of `from` to `to`, inside
 * the caller's transaction. Pending challenges are dropped (they belong to
 * sessions the caller ends). Sessions are not moved: the caller revokes
 * them, because their credential fingerprint is bound to the old key.
 * Anything already stored under `to` is removed first; the caller has
 * checked `to` belongs to no live principal.
 */
export async function rekeySecondFactors(
  db: PoolClient,
  hmac: Hmac,
  secrets: SecretsCipher,
  from: PrincipalKey,
  to: PrincipalKey
): Promise<RekeyResult> {
  if (from.kind === to.kind && from.login === to.login)
    return { passkeys: 0, recoveryCodes: 0, totp: 0 }
  // Enrollment and recovery-code regeneration hold this lock, so nothing is
  // added under `from` mid-move and stranded there. Taken in a fixed order
  // so two moves never wait on each other.
  for (const key of [from, to].sort((a, b) =>
    `${a.kind}:${a.login}`.localeCompare(`${b.kind}:${b.login}`)
  ))
    await lockSecondFactors(db, key.kind, key.login)
  for (const table of [
    'plane_mfa_totp',
    'plane_mfa_recovery_codes',
    'plane_mfa_passkeys',
    'plane_mfa_challenges',
    'plane_mfa_attempts',
  ])
    await db.query(`delete from ${sqlFragment(table)} where principal_kind=$1 and login=$2`, [
      to.kind,
      to.login,
    ])
  // Pin the handle of rows that still derive it before the key moves.
  await db.query(
    `update plane_mfa_passkeys set user_handle=$3
      where principal_kind=$1 and login=$2 and user_handle is null`,
    [from.kind, from.login, derivedUserHandle(hmac, from)]
  )
  const passkeys = await db.query(
    `update plane_mfa_passkeys set principal_kind=$3, login=$4
      where principal_kind=$1 and login=$2`,
    [from.kind, from.login, to.kind, to.login]
  )
  const recoveryCodes = await db.query(
    `update plane_mfa_recovery_codes
        set hash_kind=coalesce(hash_kind, principal_kind),
            hash_login=coalesce(hash_login, login),
            principal_kind=$3, login=$4
      where principal_kind=$1 and login=$2`,
    [from.kind, from.login, to.kind, to.login]
  )
  const {
    rows: [totpRow],
  } = await db.query(
    `select secret_sealed from plane_mfa_totp
      where principal_kind=$1 and login=$2 for update`,
    [from.kind, from.login]
  )
  const resealedTotp = totpRow
    ? secrets.encrypt(
        secrets.decrypt(
          String(totpRow.secret_sealed),
          secretContexts.mfaTotpSecret(from.kind, from.login)
        ),
        secretContexts.mfaTotpSecret(to.kind, to.login)
      )
    : null
  const totp = await db.query(
    `update plane_mfa_totp set principal_kind=$3, login=$4, secret_sealed=$5
      where principal_kind=$1 and login=$2`,
    [from.kind, from.login, to.kind, to.login, resealedTotp]
  )
  await db.query(
    `update plane_mfa_attempts set principal_kind=$3, login=$4
      where principal_kind=$1 and login=$2`,
    [from.kind, from.login, to.kind, to.login]
  )
  await db.query('delete from plane_mfa_challenges where principal_kind=$1 and login=$2', [
    from.kind,
    from.login,
  ])
  return {
    passkeys: passkeys.rowCount ?? 0,
    recoveryCodes: recoveryCodes.rowCount ?? 0,
    totp: totp.rowCount ?? 0,
  }
}
