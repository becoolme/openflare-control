import { registerRuntimeSettings } from './runtimeSettings.js'
import { registerFeatures } from './features.js'
import { authorizeMember, registerMembers } from './members.js'
import { registerUsers } from './users.js'
import { registerInvites } from './invites.js'
import { registerPasswordResets } from './passwordResets.js'
import { registerSetup } from './setup.js'
import { isPublicRoute } from './accountLinks.js'
import { authorizeApiKey, registerApiKeys } from './apiKeys.js'
import { registerExtensions } from './extensions.js'
import { authorizeMemberApiKey, registerMemberApiKeys } from './memberApiKeys.js'
import { CLI_AUTH_EXCHANGE_PATH, CLI_AUTH_REGISTER_PATH, registerCliAuth } from './cliAuth.js'
import {
  CONSOLE_REQUEST_HEADER,
  LEGACY_BASIC_HEADER,
  authorizeSession,
  legacyBasicPermitted,
  registerAuthSessions,
} from './authSessions.js'
import { registerMfa } from './mfa.js'
import {
  PASSKEY_SIGN_IN_OPTIONS_PATH,
  PASSKEY_SIGN_IN_PATH,
  registerPasskeySignIn,
} from './passkeySignIn.js'
import { authorizeWorkerToken, registerWorkerTokens } from './workerTokens.js'
import { registerEnvironments } from './environments.js'
import { isDeployHookTriggerRoute, registerWorkerDeployHook } from './deployHook.js'
import { registerProjects } from './projects.js'
import { registerStandaloneContainers } from './standaloneContainers.js'
import { registerContainerBuildLogs } from './containerBuildLogs.js'
import { registerContainerUploads } from './containerUploads.js'
import { registerContainerBuildEnvironment } from './containerBuildEnvironment.js'
import { registerImageBuilds } from './imageBuilds.js'
import { registerContainerMigrations } from './containerMigrations.js'
import { registerContainerMove } from './containerMove.js'
import { registerContainerRestoreElsewhere } from './containerRestoreElsewhere.js'
import { registerEdgeSecurity } from './edgeSecurity.js'
import { registerCloudflareDns } from './cloudflareDns.js'
import { registerRegistryCredentials } from './registryCredentials.js'
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import {
  DEFAULT_RESERVED_WORKER_LABELS,
  type AdminDeps,
  adminTokenValue,
  normalizeBaseDomain,
  normalizeReservedWorkerLabels,
  isAdminToken,
} from './context.js'
import { registerAssets } from './assets.js'
import { registerBindingSizes } from './bindingSizeRoutes.js'
import { registerBundles } from './bundles.js'
import { registerDoClasses } from './doClasses.js'
import { registerWorkerTcpRoutes } from './workerTcpRoutes.js'
import { registerDoPreDeployRoutes } from './doPreDeploy.js'
import { registerDoExportRoutes } from './doExport.js'
import { registerDoFailoverRoutes } from './doFailover.js'
import { registerD1TakeoverRoutes } from './d1Takeover.js'
import { registerFlagship } from './flagship.js'
import { registerSecretsStore } from './secretsStore.js'
import { registerCells } from './cells.js'
import { registerConfig } from './config.js'
import { registerCertificates } from './certificates.js'
import { registerMtlsCertificates } from './mtlsCertificates.js'
import { registerLogs } from './logs.js'
import { registerObservability } from './observability.js'
import { registerOps } from './ops.js'
import { registerPublications } from './publications.js'
import { registerServices } from './services/index.js'
import { registerR2S3Tokens } from './r2S3Tokens.js'
import { registerDoAlarmService } from './doAlarms.js'
import { registerContainers } from './containers.js'
import { registerCronRun } from './cronRun.js'
import { registerStats } from './stats.js'
import { registerMetricsRoutes } from './metrics.js'
import { registerTrafficRoutes } from '../traffic/routes.js'
import { registerTeamUsage } from './teamUsage.js'
import { registerTeams } from './teams.js'
import { registerWorkers } from './workers.js'
import { registerWorkerMoves } from './workerMoves.js'
import { registerGitDeployments } from './gitDeployments.js'
import { registerVersionPreviews } from './versionPreviews.js'
import { registerGitHubApps } from './githubApps.js'
import { registerGitDetectionPreview } from './gitDetectionPreview.js'
import { registerEdge } from './edge.js'
import { registerBackups } from './backups.js'
import { registerExtensionConfigs } from './extensionConfigs.js'
import { registerInternalExtensionConfigRoutes } from '../internal/extensionConfigRoutes.js'
import { registerVolumeBackups } from './volumeBackups.js'
import { registerNotifications } from './notifications.js'
import { registerLogExports } from './logExports.js'
import { registerBrowserRun } from './browserRun.js'
import { assertGitRunnerTokenIsDistinct } from '../gitRunnerAuth.js'
import { assertBuildRunnerTokenIsDistinct } from '../buildRunnerAuth.js'
import { normalizeGitDeploymentLeaseMs } from '../gitDeployments.js'
import { normalizeImageBuildLeaseMs } from '../imageBuilds.js'
import {
  createBuildRegistryPushCredentialProvider,
  createBuildRegistryReadCredentialProvider,
} from '../buildRegistryCredentialIssuer.js'
import { AUDITED_RUNNER_ROUTES, auditMiddleware } from '../audit.js'
import { registerAudit } from './audit.js'
import { registerStepUp } from './stepUp.js'
import { stepUpMiddleware } from '../stepUp/enforce.js'
import { featureMiddleware, featureRouteVisible, featureVisibilityKey } from '../featureGates.js'
import { registerSystemAdvisories } from './systemAdvisories.js'
import { registerInstallation } from './installation.js'
import { registerWatch } from './watch.js'
import { registerInstallationUpdate } from './installationUpdate.js'
import {
  OPENAPI_PATH,
  buildOpenApiDocument,
  serializeOpenApiDocument,
} from '../openapi/document.js'

export type { AdminDeps } from './context.js'

const SIGN_IN_PATH = '/api/v1/auth/sign-in'

/** True when a raw (still percent-encoded) path carries an escape for an
 * RFC 3986 unreserved character. Escapes for reserved or non-ASCII bytes
 * (`%2F`, `%20`, UTF-8) stay legitimate: object keys and names use them. */
export function encodesUnreservedCharacter(rawPath: string): boolean {
  for (const [, hex] of rawPath.matchAll(/%([0-9A-Fa-f]{2})/g)) {
    if (/^[A-Za-z0-9._~-]$/.test(String.fromCharCode(parseInt(hex!, 16)))) return true
  }
  return false
}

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
  assertBuildRunnerTokenIsDistinct(deps)
  const configuredImageBuilds = deps.imageBuilds
    ? {
        ...deps.imageBuilds,
        leaseMs: normalizeImageBuildLeaseMs(deps.imageBuilds.leaseMs),
      }
    : deps.imageBuilds
  const imageBuilds = configuredImageBuilds?.buildRegistry
    ? {
        ...configuredImageBuilds,
        pushCredentialProvider:
          configuredImageBuilds.pushCredentialProvider ??
          createBuildRegistryPushCredentialProvider(deps.pool, configuredImageBuilds.buildRegistry),
        readCredentialProvider:
          configuredImageBuilds.readCredentialProvider ??
          createBuildRegistryReadCredentialProvider(deps.pool, configuredImageBuilds.buildRegistry),
      }
    : configuredImageBuilds
  const normalizedDeps: AdminDeps = {
    ...deps,
    gitRunnerToken: deps.gitRunnerToken === '' ? undefined : deps.gitRunnerToken,
    buildRunnerToken: deps.buildRunnerToken === '' ? undefined : deps.buildRunnerToken,
    gitRunnerLeaseMs: normalizeGitDeploymentLeaseMs(deps.gitRunnerLeaseMs),
    imageBuilds,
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
  const expected = adminTokenValue(normalizedDeps)
  // Audit first, so it observes the authorizers' 401/403 verdicts too.
  app.use(
    '/api/v1/*',
    auditMiddleware({ pool: normalizedDeps.pool, trustProxy: normalizedDeps.trustProxy })
  )
  app.use(
    '/api/internal/git-deploy/*',
    auditMiddleware({
      pool: normalizedDeps.pool,
      trustProxy: normalizedDeps.trustProxy,
      actor: { kind: 'git_runner', id: 'runner' },
      only: AUDITED_RUNNER_ROUTES,
    })
  )
  app.use(
    '/api/internal/image-builds/*',
    auditMiddleware({
      pool: normalizedDeps.pool,
      trustProxy: normalizedDeps.trustProxy,
      actor: { kind: 'system', id: 'image-build-runner' },
      only: AUDITED_RUNNER_ROUTES,
    })
  )
  app.use(
    '/api/internal/extensions/*',
    auditMiddleware({ pool: normalizedDeps.pool, trustProxy: normalizedDeps.trustProxy })
  )
  app.use('/api/v1/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    // Clients never percent-encode unreserved characters; a path that does
    // would be decoded by the router, so it is refused instead of routed.
    if (encodesUnreservedCharacter(new URL(c.req.url).pathname))
      throw new OfControlError(400, 'Request path percent-encodes an unreserved character')
    // Login-code exchange is authenticated by the PKCE verifier, not a bearer.
    if (c.req.method === 'POST' && c.req.path === CLI_AUTH_EXCHANGE_PATH) return next()
    // The CLI has no credential before login; registration only records the
    // pending request that approval later names by id.
    if (c.req.method === 'POST' && c.req.path === CLI_AUTH_REGISTER_PATH) return next()
    // Console sign-in is authenticated by the login + password it carries.
    if (c.req.method === 'POST' && c.req.path === SIGN_IN_PATH) return next()
    // Passwordless passkey sign-in is authenticated by the assertion it
    // carries; its options only open a single-use challenge.
    if (
      c.req.method === 'POST' &&
      (c.req.path === PASSKEY_SIGN_IN_OPTIONS_PATH || c.req.path === PASSKEY_SIGN_IN_PATH)
    )
      return next()
    // Invitations and password reset links carry their own single-use token.
    if (isPublicRoute(c.req.method, c.req.path)) return next()
    // Deploy-hook secret URLs carry their credential in the path; the
    // handler verifies the stored hash (and rate-limits) before acting.
    if (isDeployHookTriggerRoute(c.req.method, c.req.path)) return next()
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (isAdminToken(token, expected)) {
      c.set('masterPrincipal', true)
      c.set('auditActor', { kind: 'admin', id: 'master' })
      // The console relays a legacy Basic browser login with the admin
      // token; that login cannot carry a second factor. Consoles predating
      // the marker still send the console-request header on mutations, so
      // treat that shape as the same legacy relay: otherwise a plane-first
      // upgrade would keep password-only Basic alive until the console
      // catches up.
      const legacyBasicRelay =
        c.req.header(LEGACY_BASIC_HEADER) === 'admin' ||
        c.req.header(CONSOLE_REQUEST_HEADER) === '1'
      if (
        legacyBasicRelay &&
        !(await legacyBasicPermitted(normalizedDeps, { kind: 'admin', login: 'admin' }))
      )
        throw new OfControlError(
          401,
          'Basic credentials are disabled for this login; sign in through the console',
          'OF_BASIC_AUTH_DISABLED'
        )
    } else {
      if (!expected) throw new OfControlError(401, 'Invalid management token')
      if (header.startsWith('Session '))
        await authorizeSession(c, normalizedDeps, header.slice(8).trim())
      else if (/^ofk_[0-9a-f]{48}$/.test(token)) await authorizeApiKey(c, normalizedDeps, token)
      else if (/^ofp_[0-9a-f]{48}$/.test(token))
        await authorizeMemberApiKey(c, normalizedDeps, token)
      else if (/^ofw_[0-9a-f]{64}$/.test(token))
        await authorizeWorkerToken(c, normalizedDeps, token)
      else await authorizeMember(c, normalizedDeps, header)
    }
    await next()
  })
  // Step-up: after authentication (the principal is known) and after route
  // matching (Hono resolves every handler up front, so the catalog action of
  // the matched route is known here), before any handler runs.
  app.use('/api/v1/*', stepUpMiddleware(normalizedDeps.pool))
  // Feature visibility: after authentication and step-up, before any resource
  // handler. The middleware resolves the same matched route template shape as
  // step-up, so a disabled feature answers before the handler can act.
  app.use('/api/v1/*', featureMiddleware(normalizedDeps.featureFlags, normalizedDeps.pool))

  registerCells(app, normalizedDeps)
  registerMembers(app, normalizedDeps)
  registerUsers(app, normalizedDeps)
  registerInvites(app, normalizedDeps)
  registerPasswordResets(app, normalizedDeps)
  registerSetup(app, normalizedDeps)
  registerTeams(app, normalizedDeps)
  registerTeamUsage(app, normalizedDeps)
  registerWorkers(app, normalizedDeps)
  registerWorkerMoves(app, normalizedDeps)
  registerDoFailoverRoutes(app, normalizedDeps)
  registerD1TakeoverRoutes(app, normalizedDeps)
  registerBindingSizes(app, normalizedDeps)
  registerBrowserRun(app, normalizedDeps)
  registerCronRun(app, normalizedDeps)
  registerWorkerTokens(app, normalizedDeps)
  registerEnvironments(app, normalizedDeps)
  registerProjects(app, normalizedDeps)
  registerConfig(app, normalizedDeps)
  registerCertificates(app, normalizedDeps)
  registerMtlsCertificates(app, normalizedDeps)
  registerAssets(app, normalizedDeps)
  registerBundles(app, normalizedDeps)
  registerDoClasses(app, normalizedDeps)
  registerWorkerTcpRoutes(app, normalizedDeps)
  registerDoPreDeployRoutes(app, normalizedDeps)
  registerDoExportRoutes(app, normalizedDeps)
  registerFlagship(app, normalizedDeps)
  registerSecretsStore(app, normalizedDeps)
  registerPublications(app, normalizedDeps)
  registerServices(app, normalizedDeps)
  registerR2S3Tokens(app, normalizedDeps)
  registerDoAlarmService(app, normalizedDeps)
  registerContainers(app, normalizedDeps)
  registerStandaloneContainers(app, normalizedDeps)
  registerContainerBuildLogs(app, normalizedDeps)
  registerContainerUploads(app, normalizedDeps)
  registerContainerBuildEnvironment(app, normalizedDeps)
  registerContainerMigrations(app, normalizedDeps)
  registerContainerMove(app, normalizedDeps)
  registerContainerRestoreElsewhere(app, normalizedDeps)
  registerEdgeSecurity(app, normalizedDeps)
  registerCloudflareDns(app, normalizedDeps)
  registerRegistryCredentials(app, normalizedDeps)
  registerStats(app, normalizedDeps)
  registerNotifications(app, normalizedDeps)
  registerLogExports(app, normalizedDeps)
  registerMetricsRoutes(app, normalizedDeps)
  registerTrafficRoutes(app, normalizedDeps)
  registerOps(app, normalizedDeps)
  registerLogs(app, normalizedDeps)
  registerObservability(app, normalizedDeps)
  registerGitDeployments(app, normalizedDeps)
  registerVersionPreviews(app, normalizedDeps)
  registerWorkerDeployHook(app, normalizedDeps)
  registerGitHubApps(app, normalizedDeps)
  registerImageBuilds(app, normalizedDeps)
  registerGitDetectionPreview(app, normalizedDeps)
  registerEdge(app, normalizedDeps)
  registerFeatures(app, normalizedDeps)
  // Before registerBackups: its /backups/:id would capture settings/volumes.
  registerRuntimeSettings(app, normalizedDeps)
  registerVolumeBackups(app, normalizedDeps)
  registerBackups(app, normalizedDeps)
  registerExtensionConfigs(app, normalizedDeps)
  registerApiKeys(app, normalizedDeps)
  registerMemberApiKeys(app, normalizedDeps)
  registerCliAuth(app, normalizedDeps)
  registerPasskeySignIn(app, normalizedDeps, registerAuthSessions(app, normalizedDeps))
  registerMfa(app, normalizedDeps)
  registerAudit(app, normalizedDeps)
  registerStepUp(app, normalizedDeps)
  registerSystemAdvisories(app, normalizedDeps)
  registerInstallation(app, normalizedDeps)
  registerWatch(app, normalizedDeps)
  registerInstallationUpdate(app)
  registerExtensions(app, normalizedDeps)
  // After registerExtensions: its /api/internal/extensions/* middleware is the
  // extension authentication these routes rely on.
  registerInternalExtensionConfigRoutes(app, normalizedDeps)
  // Machine-readable description of this surface, behind the same /api/v1
  // auth as everything it describes (any master, API-key or member
  // credential may read it). Built lazily from the final route table.
  const openApiCache = new Map<string, string>()
  app.get(OPENAPI_PATH, (c) => {
    const key = featureVisibilityKey(normalizedDeps.featureFlags)
    let openApi = openApiCache.get(key)
    if (!openApi) {
      openApi = serializeOpenApiDocument(
        buildOpenApiDocument(app, {
          visibleRoute: (method, path) =>
            featureRouteVisible(normalizedDeps.featureFlags, method, path),
        })
      )
      openApiCache.set(key, openApi)
    }
    return c.body(openApi, 200, { 'content-type': 'application/json; charset=utf-8' })
  })
  return app
}
