/**
 * Stable control-plane installation identity.
 *
 * The singleton row is initialized by `schema.sql` when a database is first
 * provisioned or upgraded. It deliberately survives ordinary backup/restore
 * cycles unchanged: extension registration and support tooling need one value
 * that names the same installation even when every plane replica is replaced.
 */
import type { Hono } from 'hono'
import { rows, s, type AdminDeps } from './context.js'

export function registerInstallationIdentity(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/system/installation', async (c) => {
    const [row] = await rows(
      deps,
      'select installation_id, created_at from plane_installation_identity where id=1'
    )
    if (!row) {
      // Boot schema application creates the row and the table trigger keeps it
      // singleton/immutable. Reaching this means manual database damage rather
      // than a client-visible state the API can repair honestly.
      throw new Error('plane installation identity row is missing')
    }
    const createdAt =
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(String(row.created_at)).toISOString()
    return c.json({
      data: {
        installationId: s(row.installation_id),
        createdAt,
      },
    })
  })
}
