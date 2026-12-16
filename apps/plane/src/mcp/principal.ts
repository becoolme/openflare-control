import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { isAdminToken } from '../admin/context.js'
import { memberCredentialUsable } from '../mfa/store.js'
import type { SecretEncryptionContext, SecretsCipher } from '../secretsCipher.js'
import { secretContexts } from '../secretContexts.js'

export type McpPrincipalType = 'admin' | 'api-key' | 'member' | 'worker-token'

/** The management identity an OAuth grant delegates to the MCP executor. */
export interface McpPrincipal {
  type: McpPrincipalType
  id: string
  /** sha256 of the bearer credential this grant was created from. */
  credentialFingerprint: string
  /** Bearer credential sealed for in-memory handoff only; it is resealed under
   * the owning OAuth row before being stored. Absent for the master admin token. */
  encryptedCredential?: string
}

export interface McpPrincipalDeps {
  pool: Pool
  adminToken?: string
  secrets: SecretsCipher
}

export const credentialFingerprint = (credential: string): string =>
  createHash('sha256').update(credential).digest('hex')

/**
 * Classify an existing management credential without weakening its existing
 * authorization checks. MCP does not invent a parallel permission model: the
 * executor presents this credential to `/api/v1`, so revocation, expiry and
 * route-level restrictions continue to apply exactly as they do today.
 */
export async function classifyManagementCredential(
  deps: McpPrincipalDeps,
  credential: string
): Promise<McpPrincipal | null> {
  if (!credential || credential.length > 256 || /\s/.test(credential)) return null
  const fingerprint = credentialFingerprint(credential)
  if (deps.adminToken && isAdminToken(credential, deps.adminToken)) {
    return { type: 'admin', id: 'admin', credentialFingerprint: fingerprint }
  }

  if (/^ofk_[0-9a-f]{48}$/.test(credential)) {
    const {
      rows: [row],
    } = await deps.pool.query(
      `select id from plane_api_keys
       where token_hash=$1 and revoked_at is null and (expires_at is null or expires_at>now())`,
      [fingerprint]
    )
    if (!row) return null
    return {
      type: 'api-key',
      id: String(row.id),
      credentialFingerprint: fingerprint,
      encryptedCredential: deps.secrets.encrypt(
        credential,
        secretContexts.mcpDelegatedCredentialTransient(fingerprint)
      ),
    }
  }

  if (/^ofm_[0-9a-f]{64}$/.test(credential)) {
    const {
      rows: [row],
    } = await deps.pool.query(
      'select login from plane_members where credential_hash=$1 and revoked_at is null',
      [fingerprint]
    )
    if (!row) return null
    return {
      type: 'member',
      id: String(row.login),
      credentialFingerprint: fingerprint,
      encryptedCredential: deps.secrets.encrypt(
        credential,
        secretContexts.mcpDelegatedCredentialTransient(fingerprint)
      ),
    }
  }

  if (/^ofw_[0-9a-f]{64}$/.test(credential)) {
    const {
      rows: [row],
    } = await deps.pool.query(
      `select id, worker_id from plane_worker_tokens
       where token_hash=$1 and revoked_at is null and expires_at>now()`,
      [fingerprint]
    )
    if (!row) return null
    return {
      type: 'worker-token',
      id: String(row.id),
      credentialFingerprint: fingerprint,
      encryptedCredential: deps.secrets.encrypt(
        credential,
        secretContexts.mcpDelegatedCredentialTransient(fingerprint)
      ),
    }
  }

  return null
}

/** Cheap liveness check used when an OAuth access or refresh token is used. */
export async function principalIsLive(
  deps: McpPrincipalDeps,
  principal: Pick<McpPrincipal, 'type' | 'credentialFingerprint'>
): Promise<boolean> {
  const fingerprint = principal.credentialFingerprint
  if (principal.type === 'admin') {
    return !!deps.adminToken && credentialFingerprint(deps.adminToken) === fingerprint
  }
  if (principal.type === 'api-key') {
    const result = await deps.pool.query(
      `select 1 from plane_api_keys
       where token_hash=$1 and revoked_at is null and (expires_at is null or expires_at>now())`,
      [fingerprint]
    )
    return result.rows.length > 0
  }
  if (principal.type === 'member') {
    const {
      rows: [row],
    } = await deps.pool.query(
      'select login from plane_members where credential_hash=$1 and revoked_at is null',
      [fingerprint]
    )
    // A grant made from the bare credential ends once the member enrolls a
    // second factor (enrollment also revokes it; this covers a race).
    return !!row && (await memberCredentialUsable(deps.pool, String(row.login)))
  }
  const result = await deps.pool.query(
    `select 1 from plane_worker_tokens
     where token_hash=$1 and revoked_at is null and expires_at>now()`,
    [fingerprint]
  )
  return result.rows.length > 0
}

/**
 * Revoke the MCP grants a member authorized with its bare `ofm_` credential,
 * and drop unredeemed authorization codes. Run when the member enrolls a
 * second factor. Returns how many tokens were revoked.
 */
export async function revokeMemberCredentialGrants(
  db: Pick<Pool, 'query'>,
  login: string
): Promise<number> {
  await db.query(
    `update plane_oauth_authorization_codes
        set used_at=now(), principal_credential=null
      where principal_type='member' and principal_id=$1 and used_at is null`,
    [login]
  )
  const result = await db.query(
    `update plane_oauth_tokens set revoked_at=now(), principal_credential=null
      where principal_type='member' and principal_id=$1 and revoked_at is null`,
    [login]
  )
  return result.rowCount ?? 0
}

/** Recover the delegated management bearer for an in-process API call. */
export function credentialForPrincipal(
  deps: McpPrincipalDeps,
  principal: Pick<McpPrincipal, 'type' | 'encryptedCredential'>,
  context: SecretEncryptionContext
): string {
  if (principal.type === 'admin') {
    if (!deps.adminToken) throw new Error('management token is unavailable')
    return deps.adminToken
  }
  if (!principal.encryptedCredential) throw new Error('OAuth grant has no delegated credential')
  return deps.secrets.decrypt(principal.encryptedCredential, context)
}
