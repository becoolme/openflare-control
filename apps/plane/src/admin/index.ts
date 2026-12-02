import { Hono } from 'hono'
import {
  DEFAULT_RESERVED_WORKER_LABELS,
  type AdminDeps,
  normalizeBaseDomain,
  normalizeReservedWorkerLabels,
  requireAdmin,
} from './context.js'
import { registerAssets } from './assets.js'
import { registerBundles } from './bundles.js'
import { registerDoClasses } from './doClasses.js'
import { registerFlagship } from './flagship.js'
import { registerSecretsStore } from './secretsStore.js'
import { registerCells } from './cells.js'
import { registerConfig } from './config.js'
import { registerLogs } from './logs.js'
import { registerOps } from './ops.js'
import { registerPublications } from './publications.js'
import { registerServices } from './services/index.js'
import { registerDoAlarmService } from './doAlarms.js'
import { registerStats } from './stats.js'
import { registerTeams } from './teams.js'
import { registerWorkers } from './workers.js'
import { registerGitDeployments } from './gitDeployments.js'
import { registerEdge } from './edge.js'
import { registerBackups } from './backups.js'
import { assertGitRunnerTokenIsDistinct } from '../gitRunnerAuth.js'
import { normalizeGitDeploymentLeaseMs } from '../gitDeployments.js'

export type { AdminDeps } from './context.js'

/**
 * Management API router. Each resource module registers its own routes on the
 * shared `/api/v1` app; auth/parsing/mappers live in `context.ts`.
 */
export function createAdminApp(deps: AdminDeps): Hono {
  const app = new Hono()
  // Normalize operator configuration once at composition time. Invalid base
  // domains/labels fail process startup instead of surfacing later as a
  // per-request 500 or as inconsistently interpreted hostnames.
  assertGitRunnerTokenIsDistinct(deps)
  const normalizedDeps: AdminDeps = {
    ...deps,
    gitRunnerToken: deps.gitRunnerToken === '' ? undefined : deps.gitRunnerToken,
    gitRunnerLeaseMs: normalizeGitDeploymentLeaseMs(deps.gitRunnerLeaseMs),
    defaultWorkerDomain:
      deps.defaultWorkerDomain === undefined
        ? undefined
        : normalizeBaseDomain(deps.defaultWorkerDomain),
    reservedWorkerLabels: normalizeReservedWorkerLabels(
      deps.reservedWorkerLabels ?? DEFAULT_RESERVED_WORKER_LABELS
    ),
  }
  // No cell-token fallback: main.ts refuses to boot without a distinct
  // PLANE_ADMIN_TOKEN, so an absent adminToken means a test wired the app
  // directly — fail closed rather than widen the management surface.
  const expected = normalizedDeps.adminToken ?? ''
  app.use('/api/v1/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    requireAdmin(c, expected)
    await next()
  })

  registerCells(app, normalizedDeps)
  registerTeams(app, normalizedDeps)
  registerWorkers(app, normalizedDeps)
  registerConfig(app, normalizedDeps)
  registerAssets(app, normalizedDeps)
  registerBundles(app, normalizedDeps)
  registerDoClasses(app, normalizedDeps)
  registerFlagship(app, normalizedDeps)
  registerSecretsStore(app, normalizedDeps)
  registerPublications(app, normalizedDeps)
  registerServices(app, normalizedDeps)
  registerDoAlarmService(app, normalizedDeps)
  registerStats(app, normalizedDeps)
  registerOps(app, normalizedDeps)
  registerLogs(app, normalizedDeps)
  registerGitDeployments(app, normalizedDeps)
  registerEdge(app, normalizedDeps)
  registerBackups(app, normalizedDeps)
  return app
}
