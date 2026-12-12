/**
 * Step-up hook for the console's in-panel installation updater.
 *
 * `POST /api/update/start` is served by the console server and proxied to the
 * privileged updater sidecar with the updater token; it is not a plane route.
 * The console calls this hook first, with the caller's console session and
 * (for an `always` action) the `x-openflare-step-up` token the browser
 * obtained from `POST /api/v1/auth/verify`, so the plane resolves and
 * enforces the `installation.update.start` policy before the console takes a
 * pre-upgrade backup and asks the updater to start. A refusal is the usual
 * 403 `OF_STEP_UP_REQUIRED` envelope, which the console relays unchanged.
 */
import type { Hono } from 'hono'

export function registerInstallationUpdate(app: Hono): void {
  // The step-up middleware runs before this handler. Reaching it means the
  // session satisfied the action's policy; the console still performs the
  // actual update through the updater.
  app.post('/api/v1/system/update/start', (c) => c.json({ data: { authorized: true as const } }))
}
