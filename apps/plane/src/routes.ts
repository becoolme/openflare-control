import type { MetricsStore } from './metrics/store.js'
import { checkDatabaseReadiness } from './dbFailover.js'
import type { LogStore, TailHub } from './logstore/index.js'
import { createPrometheusApp } from './metrics/prometheusRoute.js'
import { DEFAULT_ALERT_CONFIG } from './metrics/alerts.js'
import { readDiskUsage } from './metrics/hostDisk.js'
import { nodeProcReader, type ProcReader } from './metrics/hostSampler.js'
import { Hono, type Context } from 'hono'
import { createHash } from 'node:crypto'
import { OfControlError, type BundleStore, type OfControlStore } from 'openflare-control'
import type { Pool } from 'pg'
import type { SnapshotSigningContext } from 'openflare-control'
import { createAdminApp } from './admin/index.js'
import { ExtensionApiUnsupportedError } from './admin/extensions.js'
import { D1TransferQuota } from './d1TransferArtifacts.js'
import {
  createRouteIndexCache,
  loadRouteIndexSnapshot,
  readRouteIndexVersion,
  routeIndexEtag,
} from './edgeRouteIndex.js'
import { createPreviewHandler, teardownPreviews, wakeAppPreviews } from './gitPreviews.js'
import { authorizePreviewLabelActor } from './gitProviders/previewApproval.js'
import type { GitWebhookEvent } from './gitProviders/types.js'
import { ifNoneMatchMatches } from './httpCache.js'
import { buildManagementCatalog } from './mcp/catalog.js'
import { createOAuthApp, type McpOauthConfig } from './mcp/oauth.js'
import { createMcpApp } from './mcp/server.js'
import { registerInternalBackupRoutes } from './internal/backupRoutes.js'
import { registerConsoleExtensionRoutes } from './internal/consoleExtensionRoutes.js'
import { registerR2S3 } from './r2S3.js'
import { registerInternalCellRoutes } from './internal/cellRoutes.js'
import { registerInternalBuildRegistryRevisionRoutes } from './internal/buildRegistryRevisionRoutes.js'

import {
  registerGitConnectionWebhook,
  registerGitHubWebhook,
  resolveGitHubWebhookSecret,
} from './githubWebhook.js'
import { listGitProviders } from './gitProviders/index.js'
import {
  createIngressLimit,
  WEBHOOK_GLOBAL_RATE_LIMIT,
  WEBHOOK_RATE_LIMIT,
} from './ingressRateLimit.js'
import { gitRunnerAuthDiagnostics, resolveGitRunnerToken } from './gitRunnerAuth.js'
import { resolveBuildRunnerToken } from './buildRunnerAuth.js'
import {
  errorIdentityMiddleware,
  reportError,
  requestContextFromHono,
  requestObservabilityMiddleware,
  type ErrorExportQueue,
} from './observability.js'
import { StepUpRequiredError } from './stepUp/enforce.js'
import { FeatureUnavailableError } from './featureFlags.js'
import { CellCapabilityMissingError } from './capabilityMissing.js'
import { FeatureDisabledError, featureMiddleware } from './featureGates.js'
import { isDatabaseBusyError } from './dbPool.js'
import { WatchCursorExpiredError } from './admin/watch.js'
import { WorkerMoveBlockedError } from './workerMoves.js'
import { CellDrainBlockedError } from './d1Takeover.js'

export interface AppDeps {
  runtimeSettings?: import('./runtimeSettings.js').RuntimeSettings
  /** Database-backed feature override resolver used by the management API. */
  featureFlags?: import('./featureFlags.js').FeatureFlags
  store: OfControlStore
  pool: Pool
  /** Bound on contended advisory-lock waits (PLANE_DB_ADVISORY_LOCK_TIMEOUT_MS). */
  advisoryLockTimeoutMs?: number
  /** Per-bucket SQLite metrics (cell reports, host and container samples). */
  metrics: MetricsStore
  /** Mutable built-in alert thresholds: the cell API reads the shared
      missed-report count so its health state agrees with `cell_silent`, and
      `/healthz` reports disk usage against the same warning/critical ratios. */
  alertConfig?: Pick<import('./metrics/alerts.js').AlertConfig, 'cellSilentPeriods'> &
    Partial<Pick<import('./metrics/alerts.js').AlertConfig, 'diskRatio' | 'diskCriticalRatio'>>
  /** Test seam for live host disk usage on `/healthz`; defaults to Linux statfs. */
  diskReader?: Pick<ProcReader, 'platform' | 'statfs'>
  /** Plane-local observability log store. Undefined only in legacy tests. */
  logstore?: LogStore
  /** In-process live-log fanout fed by successful ingest. */
  tailHub?: TailHub
  /** Optional Prometheus exporter. Absent: /metrics is not registered. */
  prometheus?: { token: string; windowMs?: number; maxSeries?: number }
  errorExporter?: ErrorExportQueue
  bundleStore: BundleStore
  /** Management API token — required, distinct from every cell token. */
  adminToken?: string
  /** Console admin password for session sign-in (CONSOLE_AUTH_PASSWORD[_FILE]). */
  consolePassword?: string
  /** One-time first-run setup token (OF_SETUP_TOKEN[_FILE]). */
  setupToken?: string
  /** Console session lifetimes (defaults: 12 h idle, 7 d absolute). */
  consoleSessions?: { idleTtlMs?: number; absoluteTtlMs?: number }
  /** Test override for the unauthenticated CLI login exchange limiter. */
  cliAuthExchangeLimit?: import('./ingressRateLimit.js').IngressLimit
  /** Test override for the unauthenticated CLI login registration limiter. */
  cliAuthRegisterLimit?: import('./ingressRateLimit.js').IngressLimit
  /** The console's public origin (CONSOLE_PUBLIC_ORIGIN): the only origin
      passkeys are accepted from; its host is the WebAuthn RP ID. Absent:
      passkeys are unavailable. */
  consolePublicOrigin?: string
  /** Scoped trusted git-runner credential. Undefined uses the explicit admin-token transition fallback. */
  gitRunnerToken?: string
  /** Dedicated credential for /api/internal/image-builds; no admin or git-runner fallback. */
  buildRunnerToken?: string
  /** Private URL of the trusted runner's read-only GitHub catalog. */
  gitCatalogUrl?: string
  /** GitHub API overrides for the clone-free detection preview. */
  gitDetection?: import('./gitDetectionPreview.js').GitDetectionPreviewDeps
  /** GitHub API overrides and credential hook for bind-time repository checks. */
  gitBinding?: import('./gitProviders/githubBinding.js').GitHubBindingDeps
  /** Runner execution lease in milliseconds. */
  gitRunnerLeaseMs?: number
  /** Needed by the management publish endpoint. */
  signing?: SnapshotSigningContext
  /** Refuse to buffer a bundle larger than this (default 128 MiB). */
  maxBundleBytes?: number
  /** Per-team distinct bundle byte quota; undefined uses the platform
      default, 0 disables the check (PLANE_TEAM_BUNDLE_QUOTA_BYTES). */
  teamBundleQuotaBytes?: number
  /** Plane-wide cap on staged bundle bytes no version references yet, which
      bounds direct bundle PUTs; undefined uses the platform default, 0
      disables the check (PLANE_STAGED_BUNDLE_QUOTA_BYTES). */
  stagedBundleQuotaBytes?: number
  /** Deployment retention policy (logs/ops/publications). */
  retention?: import('./retention.js').RetentionConfig
  /** At-rest cipher for `plane_secrets.value` — required, no plaintext fallback. */
  secrets: import('./secretsCipher.js').SecretsCipher
  /** Test DNS override for tenant-controlled PostgreSQL egress endpoints. */
  hyperdriveDnsLookup?: import('./outboundUrl.js').OutboundDnsLookup
  /** When set, worker creation auto-attaches `<name>.<domain>` as a MANAGED
      hostname — a fresh worker is browsable with zero extra steps. */
  resolveHostnameTxt?: (name: string) => Promise<string[][]>
  defaultWorkerDomain?: string
  /** Domain Connect signing identity. Absent: one-click DNS setup is not
      offered and the console keeps the manual TXT/CNAME guidance. */
  domainConnect?: {
    config: import('./domainConnect.js').DomainConnectConfig
    /** Test-only transport override. Production uses a pinned HTTPS GET. */
    http?: import('./domainConnect.js').DomainConnectHttp
  }
  /** Zone pull request previews are served under (`pr-<n>--<worker>.<zone>`).
      Defaults to `defaultWorkerDomain`; undefined disables preview creation. */
  previewDomain?: string
  /** Replacement reserved-label set. Undefined uses the secure default set. */
  reservedWorkerLabels?: readonly string[]
  /** Optional content-addressed asset store (shared with the cell provider). */
  assetStore?: import('./assetStore.js').AssetStore
  /** Optional legacy GitHub webhook secret. Undefined disables that fallback. */
  githubWebhookSecret?: string
  /** Installer-configured App id paired with the legacy webhook secret. */
  githubAppId?: string
  /** Public GitHub webhook URL registered in a created App's manifest. */
  githubWebhookUrl?: string
  /** GitHub API overrides for the App manifest/connect/install flow. */
  githubAppApi?: import('./gitProviders/githubAppApi.js').GitHubAppApiDeps
  /** Compare-API fallback settings for changed-file routing (tests inject fetch). */
  gitCompare?: import('./gitPushChangedFiles.js').PushCompareDeps
  /** Scoped backup-runner credential for /api/internal/backup. */
  backupToken?: string
  /** Read-only mount of the shared backup directory (artifact downloads). */
  backupDir?: string
  /** age recipients container volume archives are sealed to. */
  backupAgeRecipients?: readonly string[]
  /** Test-only S3 transport override for plane-dialed backup requests.
      Production uses the pinned `private-network` lookup at connect time. */
  backupS3Transport?: import('./s3Client.js').S3TransportOptions
  /** How long a deploy waits for its pre-deploy volume backups before
      failing (PLANE_PRE_DEPLOY_BACKUP_TIMEOUT_MS, default 15 minutes). */
  preDeployBackupTimeoutMs?: number
  /** Bounded wait for the cell controller's publication ACK after version
      activation (PLANE_ACTIVATION_ACK_TIMEOUT_MS, default 10 seconds). */
  activationAckTimeoutMs?: number
  /** Plane-private quick-action artifact bytes (large browser-run results). */
  browserRunArtifactStore?: import('./browserRunArtifacts.js').BrowserRunArtifactStore
  d1TransferArtifactStore?: import('./d1TransferArtifacts.js').D1TransferArtifactStore
  d1TransferArtifactMaxBytes?: number
  d1TransferTeamQuotaBytes?: number
  d1TransferTeamMaxArtifacts?: number
  /** Composition-internal reservation ledger shared by every transfer-byte
   * ingest path. Normally constructed by createApp. */
  d1TransferQuota?: import('./d1TransferArtifacts.js').D1TransferQuota
  /** Short-lived compressed build-context object bytes. */
  containerUploadStore?: import('./containerUploadStore.js').ContainerUploadStore
  /** Image-build feature flag and upload-intake limits. Disabled when absent. */
  imageBuilds?: {
    enabled?: boolean
    uploadMaxBytes?: number
    uploadTtlMs?: number
    uploadStorageBytes?: number
    /** Platform default for team `imageStorageBytes`; null in the quota row uses this. */
    imageStorageBytes?: number
    /** Runner lease in milliseconds (default 15 minutes, bounded). */
    leaseMs?: number
    /** Deadline for one build-context read from the upload store (default 2
     * minutes); a stalled store is aborted instead of hanging the fetch. */
    contextFetchTimeoutMs?: number
    /** Validated per-build sandbox limits sent to the runner in a claim. */
    limits?: import('./buildLimits.js').BuildLimits
    /** First-party build registry settings. Present: the plane mints the
        hidden per-team read credential and derives per-team push credentials
        for claims. Absent: both providers stay fail-closed. */
    buildRegistry?: import('./buildRegistryCredentialIssuer.js').BuildRegistrySettings
    /** Registry push credential issuer. Absent: claims fail closed with no job. */
    pushCredentialProvider?: import('./imageBuilds.js').ImageBuildPushCredentialProvider
    /** Team-scoped registry read credential issuer used by completion verification. */
    readCredentialProvider?: import('./imageBuilds.js').ImageBuildReadCredentialProvider
    /** Completion manifest verifier. Tests and embedders can replace the default
        imageResolver+read-credential implementation. */
    manifestVerifier?: import('./imageBuildCompletion.js').ImageBuildManifestVerifier
    /** Deletes a pushed manifest whose completion the storage quota refused.
        Absent: completion derives one from the push credential provider. */
    manifestDeleter?: import('./imageBuildCompletion.js').ImageBuildManifestDeleter
  }
  /** Decoded-byte cap for one browser-run artifact. */
  browserRunArtifactMaxBytes?: number
  /** Test DNS override for Browser Run admission egress checks. Production
      uses the system resolver; the runner/browser egress revalidates at use time. */
  browserRunDnsLookup?: import('./outboundUrl.js').OutboundDnsLookup
  /** Signed release-advisory feed; undefined leaves the route with a neutral 503. */
  advisories?: import('./advisories.js').AdvisoryService
  /** Running plane release reported by the installation identity endpoint. */
  installationVersion?: string | null
  /** Honor X-Forwarded-For for audit source addresses. */
  trustProxy?: boolean
  /** Tag → digest resolution for standalone container images. Defaults to
      an anonymous, SSRF-pinned OCI registry lookup. */
  resolveImageDigest?: import('./imageResolver.js').ResolveImageDigest
  /** TLS verification lifecycle for custom hostnames — probe binding,
      timing configuration and the sweep cadence read paths use for
      staleness derivation. */
  notifications?: import('./notifications/outbox.js').NotificationsConfig
  /** Network/test transport for batched worker-log export destinations. */
  logExports?: import('./logExport/config.js').LogExportTransportConfig
  tlsVerification?: {
    probe: import('./tlsProbe.js').TlsProbeFn
    probeConfig: import('./tlsProbe.js').TlsProbeConfig
    pendingWindowMs: number
    intervalMs: number
    /** Process-wide probe concurrency gate. Absent: the module default shared
     * by every probe path in this process. */
    limiter?: import('./tlsProbeLimiter.js').TlsProbeLimiter
  }
  /** Imported-certificate takeover window, in days. Defaults to 7. */
  certificateTakeoverDays?: number
  /** MCP/OAuth endpoint settings. Enabled by default in main.ts. */
  mcp?: Partial<McpOauthConfig>
}

function isForeignKeyViolation(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23503'
  )
}

export function errorResponse(c: Context, error: unknown, exporter?: ErrorExportQueue): Response {
  const report = reportError(error, { exporter, context: requestContextFromHono(c) })
  if (error instanceof OfControlError) {
    if (error.status === 503 && error.errorCode === 'OF_RESOURCE_BUSY') c.header('Retry-After', '1')
    return c.json(
      {
        data: null,
        error: {
          code: error.errorCode ?? 'REQUEST_REJECTED',
          message: error.message,
          ...(error instanceof StepUpRequiredError ? error.responseFields : {}),
          ...(error instanceof FeatureUnavailableError ? error.responseFields : {}),
          ...(error instanceof CellCapabilityMissingError ? error.responseFields : {}),
          ...(error instanceof FeatureDisabledError ? error.responseFields : {}),
          ...(error instanceof ExtensionApiUnsupportedError ? error.responseFields : {}),
          ...(error instanceof WatchCursorExpiredError ? error.responseFields : {}),
          ...(error instanceof WorkerMoveBlockedError ? error.responseFields : {}),
          ...(error instanceof CellDrainBlockedError ? error.responseFields : {}),
        },
        errorId: report.errorId,
      },
      error.status as 400
    )
  }
  if (isDatabaseBusyError(error)) {
    // A pool, lock or statement wait bound was reached. That is transient
    // load, not a fault in the request, so answer with a retryable 503.
    c.header('Retry-After', '1')
    return c.json(
      {
        data: null,
        error: { code: 'OF_DATABASE_BUSY', message: 'Database is busy; retry shortly' },
        errorId: report.errorId,
      },
      503
    )
  }
  if (isForeignKeyViolation(error)) {
    const pg = error as { constraint?: unknown; table?: unknown }
    console.warn('[openflare-plane] foreign key conflict:', {
      constraint: typeof pg.constraint === 'string' ? pg.constraint : null,
      table: typeof pg.table === 'string' ? pg.table : null,
    })
    return c.json(
      {
        data: null,
        error: {
          code: 'OF_RESOURCE_REFERENCED',
          message: 'Resource is still referenced; delete dependent resources first or retry',
        },
        errorId: report.errorId,
      },
      409
    )
  }
  return c.json(
    {
      data: null,
      error: { code: 'INTERNAL_ERROR', message: 'internal error' },
      errorId: report.errorId,
    },
    500
  )
}

export function createApp(deps: AppDeps): Hono {
  const gitRunnerToken = resolveGitRunnerToken(deps.gitRunnerToken)
  const buildRunnerToken = resolveBuildRunnerToken(deps.buildRunnerToken)
  // Import uploads and export ingest are separate routers, but they write the
  // same artifact store. Compose one reservation ledger so their in-flight
  // byte budgets are enforced against each other as well as durable rows.
  const d1TransferQuota =
    deps.d1TransferQuota ??
    new D1TransferQuota(deps.d1TransferTeamQuotaBytes, deps.d1TransferTeamMaxArtifacts)
  const sharedDeps = { ...deps, d1TransferQuota }
  const adminApp = createAdminApp({ ...sharedDeps, gitRunnerToken, buildRunnerToken })
  const respondError = (c: Context, error: unknown): Response =>
    errorResponse(c, error, deps.errorExporter)
  // The public application has the typed-error boundary. MCP execute gets its
  // own tiny boundary because it calls the management app in-process instead
  // of passing through the public router first.
  const managementExecutor = new Hono()
  managementExecutor.use('*', requestObservabilityMiddleware())
  managementExecutor.use('*', errorIdentityMiddleware({ exporter: deps.errorExporter }))
  managementExecutor.onError((error, c) => respondError(c, error))
  managementExecutor.notFound((c) => respondError(c, new OfControlError(404, 'Not found')))
  managementExecutor.route('/', adminApp)
  const app = new Hono()
  app.use('*', requestObservabilityMiddleware())
  app.use('*', errorIdentityMiddleware({ exporter: deps.errorExporter }))
  // Every typed rejection (auth, schema, store) keeps its status instead of
  app.onError((error, c) => respondError(c, error))
  app.notFound((c) => respondError(c, new OfControlError(404, 'Not found')))
  // Edge-router channel. Unlike the cell pull API there is no per-cell scope:
  // the route index is edge-global by construction, so auth is a scoped edge
  // token (sha256 lookup — the hash itself is the primary key, so a missing
  // row is indistinguishable from a bad token and no comparison oracle exists).
  app.use('/api/internal/edge/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const header = c.req.header('authorization') ?? ''
    const got = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!got) throw new OfControlError(401, 'Invalid edge token', 'OF_EDGE_UNAUTHORIZED')
    const hash = createHash('sha256').update(got).digest('hex')
    const { rows: found } = await deps.pool.query(
      'select 1 from plane_edge_tokens where token_hash=$1',
      [hash]
    )
    if (found.length === 0) {
      throw new OfControlError(401, 'Invalid edge token', 'OF_EDGE_UNAUTHORIZED')
    }
    await next()
  })

  registerInternalBackupRoutes(app, { ...deps, gitRunnerToken, buildRunnerToken })
  registerConsoleExtensionRoutes(app, sharedDeps)
  registerR2S3(app, sharedDeps)

  // The route index the cell-router fleet polls: worker hostname → cell →
  // upstream endpoint. Rows are exactly the hostnames the owning cell's
  // signed snapshot routes (VERIFIED and route-enabled — a PENDING custom
  // claim or a disabled managed route must not steer edge traffic), joined
  // to the live placement of a cell that still exists. The wire version is a
  // content digest so a poller can skip re-applying an unchanged index; the
  // ETag is the database-maintained route-input revision, so an unchanged
  // conditional poll is answered before the hostname join runs. Cells without
  // registered endpoints stay visible — the router needs to tell "worker
  // exists but its cell is not wired into the edge" apart from "no such worker".
  const routeIndexCache = createRouteIndexCache()
  app.get('/api/internal/edge/route-index', async (c) => {
    const probedVersion = await readRouteIndexVersion(deps.pool)
    const probedEtag = routeIndexEtag(probedVersion)
    if (ifNoneMatchMatches(c.req.header('if-none-match'), probedEtag)) {
      return c.body(null, 304, { ETag: probedEtag })
    }
    const snapshot = await loadRouteIndexSnapshot(deps.pool, routeIndexCache, probedVersion)
    return c.body(snapshot.body, 200, {
      'Content-Type': 'application/json',
      ETag: routeIndexEtag(snapshot.stateVersion),
    })
  })

  if (deps.imageBuilds?.buildRegistry) {
    registerInternalBuildRegistryRevisionRoutes(app, {
      pool: deps.pool,
      credentialSecret: deps.imageBuilds.buildRegistry.credentialSecret,
    })
  }

  // Readiness, unlike `/healthz` (liveness): 200 only while the database is
  // a writable primary that answers within the probe timeout. A load
  // balancer in front of several plane replicas, or a supervisor after a
  // Postgres primary switch, can take a replica out until it reconnects.
  app.get('/readyz', async (c) => {
    const readiness = await checkDatabaseReadiness(deps.pool)
    c.header('Cache-Control', 'no-store')
    return readiness.ready
      ? c.json({ ok: true })
      : c.json({ ok: false, reason: readiness.reason }, 503)
  })

  app.get('/healthz', (c) => {
    const warningRatio = deps.alertConfig?.diskRatio ?? DEFAULT_ALERT_CONFIG.diskRatio
    const criticalRatio =
      deps.alertConfig?.diskCriticalRatio ?? DEFAULT_ALERT_CONFIG.diskCriticalRatio
    return c.json({
      ok: true,
      ingestWriters: {
        metrics: deps.metrics.ingestWriterStatus(),
        logs: deps.logstore?.ingestWriterStatus() ?? null,
      },
      ingestReaders: {
        logs: deps.logstore?.readerStatus() ?? null,
      },
      disk: readDiskUsage(deps.diskReader ?? nodeProcReader, undefined, {
        warningRatio,
        criticalRatio,
      }),
      diagnostics: {
        gitRunnerAuth: gitRunnerAuthDiagnostics({
          adminToken: deps.adminToken,
          gitRunnerToken,
        }),
      },
    })
  })

  // Optional Prometheus exposition. The endpoint is not registered at all
  // without a token, so a stock installation cannot leak metrics by accident.
  // Scrape it over loopback or a private network; the bearer token is a
  // second gate, not a substitute for network placement.
  if (deps.prometheus) {
    app.route(
      '/',
      createPrometheusApp(
        deps.metrics,
        deps.prometheus,
        () => [
          { writer: 'metrics', ...deps.metrics.ingestWriterStatus() },
          ...(deps.logstore ? [{ writer: 'logs', ...deps.logstore.ingestWriterStatus() }] : []),
        ],
        () => (deps.logstore ? [{ reader: 'logs', ...deps.logstore.readerStatus() }] : [])
      )
    )
  }

  // Git webhooks are product ingress owned by gitDeploy. Unlike user traffic,
  // a disabled deployment feature must stop accepting new work here as well;
  // cleanup jobs and already-deployed Workers continue independently.
  app.use('/api/integrations/*', featureMiddleware(deps.featureFlags))

  // Fixed-path GitHub webhook ingress. This is deliberately separate from the
  // bearer-authenticated management API; the edge proxy is expected to expose
  // only this exact path on hooks.<base-domain> when gitdeploy is enabled.
  const previewDomain = deps.previewDomain ?? deps.defaultWorkerDomain
  const authorizePreviewLabel = (event: GitWebhookEvent) =>
    authorizePreviewLabelActor(event, {
      pool: deps.pool,
      secrets: deps.secrets,
      ...(deps.gitBinding ?? {}),
    })
  const previews = {
    handler: createPreviewHandler({
      ...(previewDomain ? { previewDomain } : {}),
      ...(deps.reservedWorkerLabels ? { reservedWorkerLabels: deps.reservedWorkerLabels } : {}),
      ...(deps.consolePublicOrigin ? { consoleBaseUrl: deps.consolePublicOrigin } : {}),
      secrets: deps.secrets,
    }),
    teardown: (ids: string[]) =>
      teardownPreviews(
        {
          pool: deps.pool,
          signing: deps.signing ?? null,
          metrics: deps.metrics,
          ...(deps.logstore ? { logstore: deps.logstore } : {}),
        },
        ids
      ),
    wake: (ids: string[]) =>
      wakeAppPreviews(
        { pool: deps.pool, signing: deps.signing ?? null, secrets: deps.secrets },
        ids
      ),
  }
  // One limiter for every provider route: a flood spread across GitHub,
  // GitLab and Gitea still answers to the same process-wide cap.
  const webhookLimit = createIngressLimit(WEBHOOK_RATE_LIMIT, WEBHOOK_GLOBAL_RATE_LIMIT)
  const webhookTrustProxy = deps.trustProxy === true
  registerGitHubWebhook(app, {
    pool: deps.pool,
    webhookSecret: resolveGitHubWebhookSecret(deps.githubWebhookSecret),
    legacyAppId: deps.githubAppId,
    secrets: deps.secrets,
    previews,
    authorizePreviewLabel,
    ...(deps.gitCompare ? { compare: { ...deps.gitCompare, secrets: deps.secrets } } : {}),
    trustProxy: webhookTrustProxy,
    limit: webhookLimit,
  })
  // Self-hosted forges: one route per provider, keyed by connection id. The
  // all-in-one Traefik template exposes these exact POST paths on the same
  // hooks.<base-domain> host as the GitHub webhook.
  for (const provider of listGitProviders()) {
    if (provider.connectionBased) {
      registerGitConnectionWebhook(app, provider, {
        pool: deps.pool,
        secrets: deps.secrets,
        previews,
        authorizePreviewLabel,
        ...(deps.gitCompare ? { compare: deps.gitCompare } : {}),
      })
    }
  }

  registerInternalCellRoutes(app, sharedDeps, (c, error) => respondError(c, error))

  // Management API (cells/workers/versions/vars/secrets/hostnames/bundles/publish/ops/logs).
  app.route('/', adminApp)

  if (deps.mcp?.enabled !== false) {
    // The MCP feature is dynamic database state even though endpoint wiring is
    // static. These exact public surfaces are owned by `mcp` in the registry;
    // the middleware resolves the matched template and answers 404 while off.
    app.use('/mcp', featureMiddleware(deps.featureFlags))
    app.use('/oauth/*', featureMiddleware(deps.featureFlags))
    app.use('/.well-known/*', featureMiddleware(deps.featureFlags))
    const mcpConfig: McpOauthConfig = {
      enabled: true,
      allowedOrigins: [],
      accessTokenTtlS: 3600,
      refreshTokenTtlS: 30 * 24 * 3600,
      ...deps.mcp,
    }
    const catalog = buildManagementCatalog(adminApp)
    const principalDeps = { pool: deps.pool, adminToken: deps.adminToken, secrets: deps.secrets }
    app.route('/', createOAuthApp(principalDeps, mcpConfig))
    app.route(
      '/',
      createMcpApp(managementExecutor, catalog, principalDeps, mcpConfig, deps.featureFlags)
    )
  }

  return app
}
