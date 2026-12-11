import type { MetricsStore } from './metrics/store.js'
import type { LogStore, TailHub } from './logstore/index.js'
import { createPrometheusApp } from './metrics/prometheusRoute.js'
import { Hono, type Context } from 'hono'
import { createHash } from 'node:crypto'
import { OfControlError, type BundleStore, type OfControlStore } from 'openflare-control'
import type { Pool } from 'pg'
import type { SnapshotSigningContext } from 'openflare-control'
import { createAdminApp } from './admin/index.js'
import { createPreviewHandler, PREVIEW_LIVE_SQL, teardownPreviews } from './gitPreviews.js'
import { buildManagementCatalog } from './mcp/catalog.js'
import { createOAuthApp, type McpOauthConfig } from './mcp/oauth.js'
import { createMcpApp } from './mcp/server.js'
import { registerInternalBackupRoutes } from './internal/backupRoutes.js'
import { registerInternalCellRoutes } from './internal/cellRoutes.js'

import {
  registerGitConnectionWebhook,
  registerGitHubWebhook,
  resolveGitHubWebhookSecret,
} from './githubWebhook.js'
import { listGitProviders } from './gitProviders/index.js'
import { resolveGitRunnerToken } from './gitRunnerAuth.js'
import { resolveBuildRunnerToken } from './buildRunnerAuth.js'
import {
  errorIdentityMiddleware,
  reportError,
  requestContextFromHono,
  requestObservabilityMiddleware,
  type ErrorExportQueue,
} from './observability.js'
import { StepUpRequiredError } from './stepUp/enforce.js'
import { isDatabaseBusyError } from './dbPool.js'

export interface AppDeps {
  store: OfControlStore
  pool: Pool
  /** Bound on contended advisory-lock waits (PLANE_DB_ADVISORY_LOCK_TIMEOUT_MS). */
  advisoryLockTimeoutMs?: number
  /** Per-bucket SQLite metrics (cell reports, host and container samples). */
  metrics: MetricsStore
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
  /** Console session lifetimes (defaults: 12 h idle, 7 d absolute). */
  consoleSessions?: { idleTtlMs?: number; absoluteTtlMs?: number }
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
  /** Deployment retention policy (logs/ops/publications). */
  retention?: import('./retention.js').RetentionConfig
  /** At-rest cipher for `plane_secrets.value` — required, no plaintext fallback. */
  secrets: import('./secretsCipher.js').SecretsCipher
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
  /** Optional GitHub webhook secret. Undefined disables the fixed webhook path. */
  githubWebhookSecret?: string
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
  /** How long a deploy waits for its pre-deploy volume backups before
      failing (PLANE_PRE_DEPLOY_BACKUP_TIMEOUT_MS, default 15 minutes). */
  preDeployBackupTimeoutMs?: number
  /** Plane-private quick-action artifact bytes (large browser-run results). */
  browserRunArtifactStore?: import('./browserRunArtifacts.js').BrowserRunArtifactStore
  d1TransferArtifactStore?: import('./d1TransferArtifacts.js').D1TransferArtifactStore
  d1TransferArtifactMaxBytes?: number
  /** Short-lived compressed build-context object bytes. */
  containerUploadStore?: import('./containerUploadStore.js').ContainerUploadStore
  /** Image-build feature flag and upload-intake limits. Disabled when absent. */
  imageBuilds?: {
    enabled?: boolean
    uploadMaxBytes?: number
    uploadTtlMs?: number
    uploadStorageBytes?: number
    /** Runner lease in milliseconds (default 15 minutes, bounded). */
    leaseMs?: number
    /** Validated per-build sandbox limits sent to the runner in a claim. */
    limits?: import('./buildLimits.js').BuildLimits
    /** Registry push credential issuer. Absent: claims fail closed with no job. */
    pushCredentialProvider?: import('./imageBuilds.js').ImageBuildPushCredentialProvider
    /** Team-scoped registry read credential issuer used by completion verification. */
    readCredentialProvider?: import('./imageBuilds.js').ImageBuildReadCredentialProvider
    /** Completion manifest verifier. Tests and embedders can replace the default
        imageResolver+read-credential implementation. */
    manifestVerifier?: import('./imageBuildCompletion.js').ImageBuildManifestVerifier
  }
  /** Decoded-byte cap for one browser-run artifact. */
  browserRunArtifactMaxBytes?: number
  /** Signed release-advisory feed; undefined leaves the route with a neutral 503. */
  advisories?: import('./advisories.js').AdvisoryService
  /** Honor X-Forwarded-For for audit source addresses. */
  trustProxy?: boolean
  /** Tag → digest resolution for standalone container images. Defaults to
      an anonymous, SSRF-pinned OCI registry lookup. */
  resolveImageDigest?: import('./imageResolver.js').ResolveImageDigest
  /** TLS verification lifecycle for custom hostnames — probe binding,
      timing configuration and the sweep cadence read paths use for
      staleness derivation. */
  notifications?: import('./notifications/outbox.js').NotificationsConfig
  tlsVerification?: {
    probe: import('./tlsProbe.js').TlsProbeFn
    probeConfig: import('./tlsProbe.js').TlsProbeConfig
    pendingWindowMs: number
    intervalMs: number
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
  const adminApp = createAdminApp({ ...deps, gitRunnerToken, buildRunnerToken })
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

  registerInternalBackupRoutes(app, deps)

  // The route index the cell-router fleet polls: worker hostname → cell →
  // upstream endpoint. Rows are exactly the hostnames the owning cell's
  // signed snapshot routes (VERIFIED and route-enabled — a PENDING custom
  // claim or a disabled managed route must not steer edge traffic), joined
  // to the live placement of a cell that still exists. The version is a
  // content digest so a poller can skip re-applying an unchanged index.
  // Cells without registered endpoints stay visible — the router needs to
  // tell "worker exists but its cell is not wired into the edge" apart from
  // "no such worker".
  app.get('/api/internal/edge/route-index', async (c) => {
    const [cellsResult, routesResult] = await Promise.all([
      deps.pool.query(
        'select cell_id, endpoints, updated_at from plane_cell_endpoints order by cell_id'
      ),
      deps.pool.query(
        `select h.hostname, h.worker_id, h.container_id,
                coalesce(w.cluster_id, ct.cluster_id) as cell_id,
                pv.access_token_sha256 as preview_token_sha256
           from plane_hostnames h
           left join plane_workers w on w.id=h.worker_id
           left join plane_containers ct on ct.container_id=h.container_id and ct.deleted_at is null
           join plane_cells c on c.cell_id=coalesce(w.cluster_id, ct.cluster_id)
           left join plane_git_previews pv
             on pv.access_mode='TOKEN'
            and (pv.worker_id=h.worker_id or pv.preview_container_id=h.container_id)
            and pv.status in ${PREVIEW_LIVE_SQL}
          where (w.id is not null or ct.container_id is not null)
            and h.status='VERIFIED' and h.route_enabled
          order by h.hostname`
      ),
    ])
    const cells = cellsResult.rows.map((r) => ({
      cellId: r.cell_id as string,
      endpoints: (r.endpoints ?? []) as string[],
      updatedAt: new Date(String(r.updated_at)).toISOString(),
    }))
    const routes = routesResult.rows.map((r) => ({
      hostname: r.hostname as string,
      cellId: r.cell_id as string,
      ...(r.worker_id
        ? { workerId: r.worker_id as string }
        : { containerId: r.container_id as string }),
      // Protected previews: the edge serves the route only to a request that
      // presents the preview token (hash compared at the edge).
      ...(r.preview_token_sha256
        ? { access: { mode: 'token', tokenSha256: r.preview_token_sha256 as string } }
        : {}),
    }))
    const version = createHash('sha256')
      .update(JSON.stringify({ cells, routes }))
      .digest('hex')
      .slice(0, 32)
    return c.json({
      data: {
        version,
        generatedAt: new Date().toISOString(),
        cells,
        routes,
      },
    })
  })

  app.get('/healthz', (c) => c.json({ ok: true }))

  // Optional Prometheus exposition. The endpoint is not registered at all
  // without a token, so a stock installation cannot leak metrics by accident.
  // Scrape it over loopback or a private network; the bearer token is a
  // second gate, not a substitute for network placement.
  if (deps.prometheus) {
    app.route('/', createPrometheusApp(deps.metrics, deps.prometheus))
  }

  // Fixed-path GitHub webhook ingress. This is deliberately separate from the
  // bearer-authenticated management API; the edge proxy is expected to expose
  // only this exact path on hooks.<base-domain> when gitdeploy is enabled.
  const previewDomain = deps.previewDomain ?? deps.defaultWorkerDomain
  const previews = {
    handler: createPreviewHandler({
      ...(previewDomain ? { previewDomain } : {}),
      ...(deps.reservedWorkerLabels ? { reservedWorkerLabels: deps.reservedWorkerLabels } : {}),
      ...(deps.consolePublicOrigin ? { consoleBaseUrl: deps.consolePublicOrigin } : {}),
      secrets: deps.secrets,
    }),
    teardown: (ids: string[]) =>
      teardownPreviews({ pool: deps.pool, signing: deps.signing ?? null }, ids),
  }
  registerGitHubWebhook(app, {
    pool: deps.pool,
    webhookSecret: resolveGitHubWebhookSecret(deps.githubWebhookSecret),
    secrets: deps.secrets,
    previews,
    ...(deps.gitCompare ? { compare: { ...deps.gitCompare, secrets: deps.secrets } } : {}),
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
        ...(deps.gitCompare ? { compare: deps.gitCompare } : {}),
      })
    }
  }

  registerInternalCellRoutes(app, deps, (c, error) => respondError(c, error))

  // Management API (cells/workers/versions/vars/secrets/hostnames/bundles/publish/ops/logs).
  app.route('/', adminApp)

  if (deps.mcp?.enabled !== false) {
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
    app.route('/', createMcpApp(managementExecutor, catalog, principalDeps, mcpConfig))
  }

  return app
}
