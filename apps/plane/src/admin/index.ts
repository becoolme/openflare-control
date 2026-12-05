import { authorizeMember, registerMembers } from './members.js'
import { authorizeApiKey, registerApiKeys } from './apiKeys.js'
import { CLI_AUTH_EXCHANGE_PATH, registerCliAuth } from './cliAuth.js'
import { authorizeWorkerToken, registerWorkerTokens } from './workerTokens.js'
import { registerEnvironments } from './environments.js'
import { registerProjects } from './projects.js'
import { registerStandaloneContainers } from './standaloneContainers.js'
import { registerRegistryCredentials } from './registryCredentials.js'
import { Hono } from 'hono'
import { VrtControlError } from 'openflare-control'
import {
  DEFAULT_RESERVED_WORKER_LABELS,
  type AdminDeps,
  normalizeBaseDomain,
  normalizeReservedWorkerLabels,
  isAdminToken,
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
import { registerContainers } from './containers.js'
import { registerCronRun } from './cronRun.js'
import { registerStats } from './stats.js'
import { registerMetricsRoutes } from './metrics.js'
import { registerTeamUsage } from './teamUsage.js'
import { registerTeams } from './teams.js'
import { registerWorkers } from './workers.js'
import { registerGitDeployments } from './gitDeployments.js'
import { registerEdge } from './edge.js'
import { registerBackups } from './backups.js'
import { registerBrowserRun } from './browserRun.js'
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
    // Login-code exchange is authenticated by the PKCE verifier, not a bearer.
    if (c.req.method === 'POST' && c.req.path === CLI_AUTH_EXCHANGE_PATH) return next()
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!isAdminToken(token, expected)) {
      if (!expected) throw new VrtControlError(401, 'Invalid management token')
      if (/^ofk_[0-9a-f]{48}$/.test(token)) await authorizeApiKey(c, normalizedDeps, token)
      else if (/^ofw_[0-9a-f]{64}$/.test(token))
        await authorizeWorkerToken(c, normalizedDeps, token)
      else await authorizeMember(c, normalizedDeps, header)
    }
    await next()
  })

  registerCells(app, normalizedDeps)
  registerMembers(app, normalizedDeps)
  registerTeams(app, normalizedDeps)
  registerTeamUsage(app, normalizedDeps)
  registerWorkers(app, normalizedDeps)
  registerBrowserRun(app, normalizedDeps)
  registerCronRun(app, normalizedDeps)
  registerWorkerTokens(app, normalizedDeps)
  registerEnvironments(app, normalizedDeps)
  registerProjects(app, normalizedDeps)
  registerConfig(app, normalizedDeps)
  registerAssets(app, normalizedDeps)
  registerBundles(app, normalizedDeps)
  registerDoClasses(app, normalizedDeps)
  registerFlagship(app, normalizedDeps)
  registerSecretsStore(app, normalizedDeps)
  registerPublications(app, normalizedDeps)
  registerServices(app, normalizedDeps)
  registerDoAlarmService(app, normalizedDeps)
  registerContainers(app, normalizedDeps)
  registerStandaloneContainers(app, normalizedDeps)
  registerRegistryCredentials(app, normalizedDeps)
  registerStats(app, normalizedDeps)
  registerMetricsRoutes(app, normalizedDeps)
  registerOps(app, normalizedDeps)
  registerLogs(app, normalizedDeps)
  registerGitDeployments(app, normalizedDeps)
  registerEdge(app, normalizedDeps)
  registerBackups(app, normalizedDeps)
  registerApiKeys(app, normalizedDeps)
  registerCliAuth(app, normalizedDeps)
  return app
}
