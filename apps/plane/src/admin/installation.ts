/**
 * Stable installation identity. The row is minted by the schema migration,
 * never by this read path, so a missing or malformed row is an invariant
 * failure rather than something the endpoint repairs.
 */
import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, isMaster, rows, s } from './context.js'

// The shared `iso` helper truncates milliseconds because it round-trips Date
// instances through their seconds-precision string form. `createdAt` is a
// wire contract field, so keep the full precision the driver decoded.
const isoPrecise = (value: unknown): string | null =>
  value instanceof Date
    ? value.toISOString()
    : value == null
      ? null
      : new Date(String(value)).toISOString()

export function registerInstallation(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/system/installation', async (c) => {
    if (!isMaster(c)) {
      throw new OfControlError(
        403,
        'Reading the installation identity requires an owner or admin',
        'OF_INSTALLATION_ADMIN_ONLY'
      )
    }
    const [row] = await rows(deps, 'select id, created_at from plane_installation limit 1')
    if (!row) throw new Error('plane_installation has no identity row')
    return c.json({
      data: {
        id: s(row.id),
        createdAt: isoPrecise(row.created_at),
        version: deps.installationVersion ?? null,
      },
    })
  })
}
