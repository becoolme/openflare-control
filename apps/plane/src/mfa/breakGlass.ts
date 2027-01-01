import type { Pool } from 'pg'
import { insertAuditEvent } from '../audit.js'
import { enqueueNotification } from '../notifications/outbox.js'
import { clearSecondFactors } from './store.js'

export interface BreakGlassResult {
  totpRemoved: boolean
  passkeysRemoved: number
  recoveryCodesDeleted: number
  sessionsRevoked: number
}

/**
 * Clear the admin's second factor for an operator locked out of it. Runs
 * only from a shell inside the plane container (`node dist/mfaBreakGlass.js`):
 * whoever can run it already holds the database credential. It ends every
 * admin console session, writes a high-severity audit event and queues the
 * `auth.mfa.break_glass` notification so other operators learn about it.
 */
export async function breakGlassResetAdmin(pool: Pool): Promise<BreakGlassResult> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const cleared = await clearSecondFactors(client, 'admin', 'admin')
    const revoked = await client.query(
      `update plane_console_sessions set revoked_at=now()
        where principal_kind='admin' and login='admin' and revoked_at is null
        returning 1`
    )
    const result: BreakGlassResult = {
      totpRemoved: cleared.totp,
      passkeysRemoved: cleared.passkeys,
      recoveryCodesDeleted: cleared.recoveryCodes,
      sessionsRevoked: revoked.rowCount ?? 0,
    }
    await insertAuditEvent(client, {
      actorKind: 'system',
      actorId: 'break-glass',
      action: 'auth.mfa.reset',
      resourceKind: 'auth.mfa',
      resourceId: 'admin',
      outcome: 'success',
      details: { severity: 'high', via: 'break_glass', ...result },
    })
    await enqueueNotification(
      client,
      {
        type: 'auth.mfa.break_glass',
        teamId: null,
        title: 'Admin second factor cleared (break-glass)',
        summary:
          "The admin's second factor was cleared from inside the plane container and every admin console session was ended.",
        data: { principal: 'admin', login: 'admin', ...result },
      },
      { inTransaction: true }
    )
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
