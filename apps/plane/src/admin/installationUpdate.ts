/**
 * Step-up hooks for the console's in-panel installation updater.
 *
 * `/api/update/start`, `/api/update/channel`, `/api/update/edge-mode` and
 * `/api/update/scale-zero` are served by the console server and proxied to
 * the privileged updater sidecar with the updater token; they are not plane
 * routes. The console calls one of these hooks first, with the caller's
 * console session and (for an `always` action) the `x-openflare-step-up`
 * token the browser obtained from `POST /api/v1/auth/verify`, so the plane
 * resolves and enforces the matching policy before the console takes a
 * pre-upgrade backup or asks the updater to run the mutation. A refusal is
 * the usual 403 `OF_STEP_UP_REQUIRED` envelope, which the console relays
 * unchanged.
 */
import type { Context, Hono } from 'hono'

export function registerInstallationUpdate(app: Hono): void {
  // The step-up middleware runs before these handlers. Reaching one means the
  // session satisfied the action's policy; the console still performs the
  // actual mutation through the updater.
  const authorized = (c: Context) => c.json({ data: { authorized: true as const } })
  app.post('/api/v1/system/update/start', authorized)
  app.post('/api/v1/system/update/channel', authorized)
  app.post('/api/v1/system/update/edge-mode', authorized)
  app.post('/api/v1/system/update/scale-zero', authorized)
  app.post('/api/v1/system/update/extensions/install', authorized)
  app.post('/api/v1/system/update/extensions/upgrade', authorized)
  app.post('/api/v1/system/update/extensions/remove', authorized)
}
