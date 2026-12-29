import { RuntimeSettings } from './runtimeSettings.js'
import { FeatureFlags } from './featureFlags.js'
import { planeJobMayRun } from './featureGates.js'
import { settingGroups } from './settingGroups.js'
import { logStoreConfigFromEnv } from './logstore/config.js'
import { DEFAULT_JOB_SWEEP_MS, startJobSweeper } from './jobSweeper.js'
import { createPostgresContainerMigrationStore } from './containerMigrationStore.js'
import { createContainerMigrationPrepareExecutors } from './containerMigrationPrepare.js'
import { createContainerMigrationTargetExecutors } from './containerMigrationTarget.js'
import { createContainerMigrationCutoverExecutors } from './containerMigrationCutover.js'
import { createContainerMigrationQuiesceExecutors } from './containerMigrationQuiesce.js'
import { createContainerMigrationDataMoveExecutors } from './containerMigrationDataMove.js'
import { reconcileContainerMigrationsOnce } from './containerMigrationReconciler.js'
import { parseAgeRecipients } from './volumeBackups.js'
import { serve } from '@hono/node-server'
import { Pool } from 'pg'
import { createPlaneStore } from './store.js'
import { createApp } from './routes.js'
import { resolvePlaneSigningKey } from './signing.js'
import { resolveSnapshotTiming } from './snapshotTiming.js'
import { attachDbFailoverHandling } from './dbFailover.js'
import { createSecretsCipher } from './secretsCipher.js'
import { migrateSecretsCipherToV2 } from './secretCipherMigration.js'
import { parseCertificateTakeoverDays } from './certificateStore.js'
import { createObjectStores, objectStoreConfigFromEnv } from './objectStore.js'
import { DirBrowserRunArtifactStore } from './browserRunArtifacts.js'
import { DirD1TransferArtifactStore } from './d1TransferArtifacts.js'
import { DirContainerUploadStore } from './containerUploadStore.js'
import { parseBuildLimits } from './buildLimits.js'
import { DEFAULT_IMAGE_STORAGE_BYTES } from './imageBuildQuotas.js'
import { PLANE_STAGED_BUNDLE_QUOTA, PLANE_TEAM_BUNDLE_QUOTA } from './teamBundleQuotas.js'
import { cancelQueuedImageBuilds } from './imageBuilds.js'
import { reconcileInterruptedComposeDeploys } from './admin/standaloneContainers.js'
import {
  createBuildRegistryPushCredentialProvider,
  normalizeBuildRegistrySettings,
} from './buildRegistryCredentialIssuer.js'
import { createBuildRegistryTagDeleter } from './imageResolver.js'
import {
  DEFAULT_RETENTION_BOOT_DELAY_MS,
  DEFAULT_RETENTION_BUDGET_MS,
  emptyRetentionReport,
  pruneRetention,
  retentionFromEnv,
  startRetentionSweeper,
} from './retention.js'
import { createPlaneJobRunner } from './planeJobs.js'
import {
  DEFAULT_PUBLICATION_RENEWAL_CONCURRENCY,
  MAX_PUBLICATION_RENEWAL_CONCURRENCY,
  renewAllCellPublicationsIfDue,
} from './publicationRenewal.js'
import { mcpConfigFromEnv } from './mcp/config.js'
import { applySchema } from './applySchema.js'
import { rotateRouteIndexEpoch } from './edgeRouteIndex.js'
import { importLegacyGitHubApp } from './githubAppImport.js'
import { AdvisoryService, advisoryConfigFromEnv, installedVersionFromEnv } from './advisories.js'
import { attachPoolErrorHandler, dbPoolConfigFromEnv, dbPoolOptions } from './dbPool.js'
import { envSecret, requireEnvSecret } from './envSecret.js'
import { warnIfGitRunnerAdminFallbackActive } from './gitRunnerAuth.js'
import { relyingParty } from './mfa/passkeys.js'
import { parseReservedWorkerLabels } from './hostnames.js'
import { parseDomainConnectConfig } from './domainConnect.js'
import { consolePasswordBootProblem } from './auth/consolePasswordBoot.js'
import { sweepPreviews } from './gitPreviews.js'
import { sweepVersionPreviews } from './versionPreviews.js'
import { metricsDir, openMetrics } from './metrics/index.js'
import { openLogStore, TailHub } from './logstore/index.js'
import { startMetricsRunner } from './metrics/runner.js'
import { startHostSampler } from './metrics/hostSampler.js'
import { startImageBuildQueueSampler } from './metrics/imageBuilds.js'
import { observeR2StatsOnce } from './r2Observation.js'
import {
  jobRunPoints,
  MIN_TABLE_GROWTH_INTERVAL_MS,
  startTableGrowthSampler,
} from './metrics/growth.js'
import {
  alertConfigFromEnv,
  evaluateAlerts,
  logNotify,
  pgAlertStateStore,
} from './metrics/alerts.js'
import { evaluateUserRules } from './metrics/userRules.js'
import {
  DEFAULT_TLS_PROBE_INTERVAL_MS,
  DEFAULT_TLS_PROBE_PENDING_MS,
  DEFAULT_TLS_PROBE_PORT,
  DEFAULT_TLS_PROBE_TIMEOUT_MS,
  probeHostnameTls,
  type TlsProbeConfig,
} from './tlsProbe.js'
import { addressGuardFor } from './outboundUrl.js'
import { runTlsVerificationSweep } from './tlsVerification.js'
import { rotatePostgresTemplateCertificatesOnce } from './postgresTlsRotation.js'
import { sweepLegacyR2PublicDomainClaims } from './admin/r2Public.js'
import { SETUP_TOKEN_MIN_LENGTH } from './admin/setup.js'
import { createTlsProbeLimiter } from './tlsProbeLimiter.js'
import {
  DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT,
  DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_PRINCIPAL,
  DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_TEAM,
  DEFAULT_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS,
  MAX_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS,
} from './containerUploadDetectionLimiter.js'
import { smtpConfigFromEnv } from './notifications/email.js'
import {
  alertNotifier,
  checkCertificateExpiry,
  checkQuotaThresholds,
  DEFAULT_CERT_EXPIRY_WARN_DAYS,
} from './notifications/evaluators.js'
import { startNotificationLoop, type NotificationsConfig } from './notifications/outbox.js'
import { runLogExportSweep } from './logExport/exporter.js'
import { createErrorExporter } from './errorExporter.js'
import { logPlaneEvent, reportError } from './observability.js'
import { isIP } from 'node:net'
import { readFileSync } from 'node:fs'

/**
 * TLS verification lifecycle composition. The probe itself always exists —
 * the on-demand endpoint uses it even when the sweep is disabled — but the
 * periodic sweep only runs when intervalMs > 0. Operators behind NAT/hairpin
 * that makes the edge unreachable from the plane host disable the sweep
 * (PLANE_TLS_PROBE_INTERVAL_MS=0); the console then honestly shows hostnames
 * as untested instead of manufacturing vantage-point failures.
 */
function parseTlsProbeConfig(): {
  intervalMs: number
  pendingWindowMs: number
  probeConfig: TlsProbeConfig
} {
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const value = Number(process.env[name] ?? fallback)
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${name} must be an integer between ${min} and ${max}`)
    }
    return value
  }
  const intervalMs = int(
    'PLANE_TLS_PROBE_INTERVAL_MS',
    DEFAULT_TLS_PROBE_INTERVAL_MS,
    0,
    86_400_000
  )
  const pendingWindowMs = int(
    'PLANE_TLS_PROBE_PENDING_MS',
    DEFAULT_TLS_PROBE_PENDING_MS,
    60_000,
    7 * 86_400_000
  )
  const timeoutMs = int('PLANE_TLS_PROBE_TIMEOUT_MS', DEFAULT_TLS_PROBE_TIMEOUT_MS, 1_000, 30_000)
  const dnsServers = (process.env.PLANE_TLS_PROBE_DNS_SERVERS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  for (const server of dnsServers) {
    if (isIP(server) === 0) {
      throw new Error('PLANE_TLS_PROBE_DNS_SERVERS must be a comma-separated list of IP addresses')
    }
  }
  // Private/staging ACME CAs (the same operators who render caCertificates
  // into Traefik) need the probe to trust that CA too, or every issued
  // certificate would misreport as untrusted. The file is read once at boot
  // like every other plane configuration input. A missing file degrades to
  // system roots with a warning rather than crash-looping the plane: private
  // CA material is often rendered by a sidecar or operator step that can lag
  // the first boot, and the probe's honest interim verdict (untrusted) is
  // strictly better than no control plane at all. Malformed content still
  // fails fast — that is a real misconfiguration, not a timing artifact.
  const caFile = process.env.PLANE_TLS_PROBE_CA_FILE
  let ca: string | undefined
  if (caFile) {
    try {
      ca = readFileSync(caFile, 'utf8')
    } catch {
      console.warn(
        `openflare-plane: PLANE_TLS_PROBE_CA_FILE ${caFile} is not readable yet — probing with system trust roots until restart`
      )
    }
    if (ca !== undefined && !ca.includes('-----BEGIN CERTIFICATE-----')) {
      throw new Error('PLANE_TLS_PROBE_CA_FILE must point at a PEM certificate bundle')
    }
  }
  // Resolved addresses are tenant-controlled DNS answers, so the probe dials
  // only globally routable ones by default. PLANE_TLS_PROBE_ALLOW_PRIVATE_ADDRESSES=1
  // is the explicit operator opt-out for hermetic test lanes and split-horizon
  // deployments whose edge legitimately answers on a private network: it
  // widens the guard to private-network addresses while loopback, link-local
  // and cloud-metadata addresses stay blocked. Never set it where tenants
  // control the probed DNS answers.
  const allowPrivateAddresses = process.env.PLANE_TLS_PROBE_ALLOW_PRIVATE_ADDRESSES?.trim() === '1'
  return {
    intervalMs,
    pendingWindowMs,
    probeConfig: {
      timeoutMs,
      port: DEFAULT_TLS_PROBE_PORT,
      ...(dnsServers.length > 0 ? { dnsServers } : {}),
      ...(ca ? { ca } : {}),
      ...(allowPrivateAddresses ? { addressGuard: addressGuardFor('private-network') } : {}),
    },
  }
}

const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback
  if (!value) throw new Error(`${name} is required`)
  return value
}

const port = Number(process.env.PORT ?? 8787)
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT must be 1..65535')
const maxBundleBytes = Number(process.env.PLANE_MAX_BUNDLE_BYTES ?? 128 * 1024 * 1024)
if (!Number.isSafeInteger(maxBundleBytes) || maxBundleBytes < 1) {
  throw new Error('PLANE_MAX_BUNDLE_BYTES must be a positive integer')
}

// M9: DATABASE_URL carries the postgres password, so it resolves through the
// file-first secret mechanism (DATABASE_URL_FILE as a compose secret mount)
// instead of sitting plaintext in the container environment. The plain env
// form stays accepted for non-compose runtimes.
// Pool size and wait bounds come from PLANE_DB_* (see dbPool.ts): callers
// fail fast with a retryable error instead of queueing forever.
const dbPoolConfig = dbPoolConfigFromEnv()
const pool = new Pool(dbPoolOptions(requireEnvSecret('DATABASE_URL'), dbPoolConfig))
// Idle pooled clients surface connection drops as a pool-level `error`
// event; without a listener Node throws and the plane exits (issue #805).
// Log it and let the pool open fresh connections — a still-down database
// fails the next query with its own reportable error.
attachPoolErrorHandler(pool, (error) => {
  logPlaneEvent('error', 'postgres pool idle client error', {
    details: { error: error instanceof Error ? error.message : String(error) },
  })
})
// After a Postgres primary switch, discard connections opened to the old
// server (it may still answer, read-only) so new ones reach the new primary.
attachDbFailoverHandling(pool, (error) => {
  logPlaneEvent('warn', 'postgres primary switch detected; discarding pooled connections', {
    details: { error: error instanceof Error ? error.message : String(error) },
  })
})
// Schema is fully idempotent (`create table if not exists`), so the plane
// applies it at boot instead of dying with relation errors on first
// request. Operators running a least-privilege DB role opt out with
// PLANE_MIGRATE_ON_BOOT=0 and apply `dist/migrate.js` out-of-band.
if ((process.env.PLANE_MIGRATE_ON_BOOT ?? '1') !== '0') {
  await applySchema(pool)
  console.log('openflare-plane schema applied at boot')
}
// Every boot starts a fresh route-index epoch. A restore rewinds the persisted
// counters (and epoch) to the dump values, so a unique epoch is the only way
// to keep the route-index ETag from repeating a value that routers saw before
// the restore. Existing routers refetch once after each plane start.
await rotateRouteIndexEpoch(pool)
const snapshotTiming = resolveSnapshotTiming()
const signing = resolvePlaneSigningKey(undefined, snapshotTiming.ttlMs)
// Bound once the feature resolver exists (below); a capability report that
// lands before then is picked up by the resolver's initial refresh.
let onCellCapabilitiesChanged = (): void => {}
const store = createPlaneStore(pool, {
  onCellCapabilitiesChanged: () => onCellCapabilitiesChanged(),
})
const retention = retentionFromEnv()
// The admin API can publish arbitrary code to every cell, so its credential
// must exist and carry real entropy. Cell-channel auth is per-cell
// (plane_cell_tokens) — there is no shared cell token to compromise.
const adminToken = requireEnvSecret('PLANE_ADMIN_TOKEN')
if (adminToken.length < 32) {
  throw new Error('PLANE_ADMIN_TOKEN must be at least 32 characters')
}
// PLANE_GIT_RUNNER_TOKEN_FILE is preferred by envSecret(). The scoped token is
// optional only for the deprecated pre-split runner transition (removal target
// v0.22.0); once present it must be strong and distinct because the plane
// refuses admin-bearer fallback.
const gitRunnerToken = envSecret('PLANE_GIT_RUNNER_TOKEN')
if (gitRunnerToken) {
  if (gitRunnerToken.length < 32) {
    throw new Error('PLANE_GIT_RUNNER_TOKEN must be at least 32 characters')
  }
  if (gitRunnerToken === adminToken) {
    throw new Error('PLANE_GIT_RUNNER_TOKEN must be distinct from PLANE_ADMIN_TOKEN')
  }
}
warnIfGitRunnerAdminFallbackActive({ adminToken, gitRunnerToken }, (message) =>
  console.warn(message)
)
// Image builds use a third, dedicated credential scope. It is optional while
// the feature is disabled or no runner is installed, but once configured it
// must never collapse into either adjacent trust domain.
const buildRunnerToken = envSecret('PLANE_BUILD_RUNNER_TOKEN')
if (buildRunnerToken) {
  if (buildRunnerToken.length < 32) {
    throw new Error('PLANE_BUILD_RUNNER_TOKEN must be at least 32 characters')
  }
  if (buildRunnerToken === adminToken) {
    throw new Error('PLANE_BUILD_RUNNER_TOKEN must be distinct from PLANE_ADMIN_TOKEN')
  }
  if (buildRunnerToken === gitRunnerToken) {
    throw new Error('PLANE_BUILD_RUNNER_TOKEN must be distinct from PLANE_GIT_RUNNER_TOKEN')
  }
}
// Backup integration: the runner authenticates with a scoped shared secret
// (same provisioning model as the git-runner token), and artifact downloads
// stream from a directory the plane mounts read-only. Both are optional so
// non-compose/test planes boot unchanged — backup APIs fail closed with 401
// (no token) or 503 (no directory) instead of silently working half-way.
const backupToken = envSecret('PLANE_BACKUP_TOKEN')
if (backupToken) {
  if (backupToken.length < 32) {
    throw new Error('PLANE_BACKUP_TOKEN must be at least 32 characters')
  }
  if (backupToken === adminToken) {
    throw new Error('PLANE_BACKUP_TOKEN must be distinct from PLANE_ADMIN_TOKEN')
  }
  // The backup queue hands out plaintext offsite-destination credentials and
  // full-plane backup artifacts — a different trust domain from the runner
  // hosts executing untrusted tenant builds, so the tokens must never collapse.
  if (backupToken === gitRunnerToken) {
    throw new Error('PLANE_BACKUP_TOKEN must be distinct from PLANE_GIT_RUNNER_TOKEN')
  }
  if (backupToken === buildRunnerToken) {
    throw new Error('PLANE_BACKUP_TOKEN must be distinct from PLANE_BUILD_RUNNER_TOKEN')
  }
}
const backupDir = process.env.PLANE_BACKUP_DIR
// Container volume archives are sealed on the cell to these age recipients;
// an identity (private key) here is refused at startup.
const backupAgeRecipients = parseAgeRecipients(
  process.env.OPENFLARE_BACKUP_AGE_RECIPIENTS,
  (recipient) =>
    console.warn(
      `[plane] OPENFLARE_BACKUP_AGE_RECIPIENTS: ${recipient}… is not an X25519 age1 recipient; ` +
        'container volume backups skip it (system backups still use it)'
    )
)
if (backupAgeRecipients.length === 0) {
  console.warn(
    '[plane] container volume backups disabled: OPENFLARE_BACKUP_AGE_RECIPIENTS has no age1… recipient'
  )
}
// Console sign-in (POST /api/v1/auth/sign-in). The admin signs in as `admin`
// with the console password; without one, only members can sign in.
const consolePassword = envSecret('CONSOLE_AUTH_PASSWORD') || undefined
if (consolePassword) {
  const problem = consolePasswordBootProblem(consolePassword)
  if (problem) throw new Error(`CONSOLE_AUTH_PASSWORD ${problem}`)
}
if (consolePassword && consolePassword === adminToken) {
  throw new Error('CONSOLE_AUTH_PASSWORD must be distinct from PLANE_ADMIN_TOKEN')
}
// First-run setup (admin/setup.ts): a new installation gets a one-time setup
// token instead of a console password. Whoever holds it sets the owner's
// password; setup then closes for good.
const setupToken = envSecret('OF_SETUP_TOKEN') || undefined
if (setupToken && setupToken.length < SETUP_TOKEN_MIN_LENGTH) {
  throw new Error(`OF_SETUP_TOKEN must be at least ${SETUP_TOKEN_MIN_LENGTH} characters`)
}
if (setupToken && setupToken === adminToken) {
  throw new Error('OF_SETUP_TOKEN must be distinct from PLANE_ADMIN_TOKEN')
}
if (setupToken && consolePassword) {
  console.warn(
    '[plane] OF_SETUP_TOKEN is ignored: CONSOLE_AUTH_PASSWORD is set, so the owner signs in with it'
  )
}
// Passkeys (WebAuthn) are bound to the console's public origin; its host is
// the RP ID. Unset: passkeys are unavailable. Set but unusable: refuse to
// start rather than run with a silently disabled factor.
const consolePublicOrigin = process.env.CONSOLE_PUBLIC_ORIGIN?.trim() || undefined
if (consolePublicOrigin) {
  const rp = relyingParty(consolePublicOrigin)
  if (!rp.available) throw new Error(rp.message)
}
function sessionTtlSeconds(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  return value
}
const consoleSessions = {
  idleTtlMs:
    sessionTtlSeconds('PLANE_CONSOLE_SESSION_IDLE_TTL_S', 12 * 3600, 300, 30 * 24 * 3600) * 1000,
  absoluteTtlMs:
    sessionTtlSeconds('PLANE_CONSOLE_SESSION_TTL_S', 7 * 24 * 3600, 300, 90 * 24 * 3600) * 1000,
}
const gitRunnerLeaseMs = Number(process.env.PLANE_GIT_RUNNER_LEASE_MS ?? 15 * 60_000)
if (
  !Number.isSafeInteger(gitRunnerLeaseMs) ||
  gitRunnerLeaseMs < 30_000 ||
  gitRunnerLeaseMs > 6 * 60 * 60_000
) {
  throw new Error('PLANE_GIT_RUNNER_LEASE_MS must be an integer between 30000 and 21600000')
}
const buildRunnerLeaseMs = Number(process.env.PLANE_BUILD_RUNNER_LEASE_MS ?? 15 * 60_000)
if (
  !Number.isSafeInteger(buildRunnerLeaseMs) ||
  buildRunnerLeaseMs < 30_000 ||
  buildRunnerLeaseMs > 6 * 60 * 60_000
) {
  throw new Error('PLANE_BUILD_RUNNER_LEASE_MS must be an integer between 30000 and 21600000')
}
const buildContextFetchTimeoutMs = Number(
  process.env.PLANE_BUILD_CONTEXT_FETCH_TIMEOUT_MS ?? 2 * 60_000
)
if (
  !Number.isSafeInteger(buildContextFetchTimeoutMs) ||
  buildContextFetchTimeoutMs < 1_000 ||
  buildContextFetchTimeoutMs > 30 * 60_000
) {
  throw new Error(
    'PLANE_BUILD_CONTEXT_FETCH_TIMEOUT_MS must be an integer between 1000 and 1800000'
  )
}
// Bundles and assets: local directories by default, or one S3-compatible
// bucket shared by every plane replica (PLANE_OBJECT_STORE=s3, #2540).
const objectStoreConfig = objectStoreConfigFromEnv()
const { assetStore, bundleStore } = createObjectStores(objectStoreConfig)
if (objectStoreConfig.kind === 's3') {
  logPlaneEvent('info', 'bundles and assets use the S3 object store', {
    details: {
      endpoint: objectStoreConfig.destination.endpoint,
      bucket: objectStoreConfig.destination.bucket,
      prefix: objectStoreConfig.destination.prefix,
    },
  })
}
const browserRunArtifactStore = new DirBrowserRunArtifactStore(
  env('PLANE_BROWSER_ARTIFACT_DIR', './data/browser-artifacts')
)
const d1TransferArtifactStore = new DirD1TransferArtifactStore(
  env('PLANE_D1_TRANSFER_ARTIFACT_DIR', './data/d1-transfer-artifacts')
)
const containerUploadStore = new DirContainerUploadStore(
  env('PLANE_CONTAINER_UPLOAD_DIR', './data/container-uploads')
)
// Detection-preview bounds are hard safety limits on plane CPU (one preview
// can inflate up to the detector's decompressed cap), so they stay in
// deployment configuration and apply on restart like the upload caps below.
const containerUploadDetectionMaxConcurrent = intEnv(
  'PLANE_CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT',
  DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT,
  1,
  128
)
const containerUploadDetectionMaxPerPrincipal = intEnv(
  'PLANE_CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT_PER_PRINCIPAL',
  // Clamp the fallback so lowering only the global cap does not make the
  // unset per-principal default suddenly out of range at startup.
  Math.min(
    DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_PRINCIPAL,
    containerUploadDetectionMaxConcurrent
  ),
  1,
  containerUploadDetectionMaxConcurrent
)
const containerUploadDetectionMaxPerTeam = intEnv(
  'PLANE_CONTAINER_UPLOAD_DETECTION_MAX_CONCURRENT_PER_TEAM',
  Math.min(DEFAULT_CONTAINER_UPLOAD_DETECTION_MAX_PER_TEAM, containerUploadDetectionMaxConcurrent),
  1,
  containerUploadDetectionMaxConcurrent
)
const containerUploadDetectionTimeoutMs = intEnv(
  'PLANE_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS',
  DEFAULT_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS,
  1_000,
  MAX_CONTAINER_UPLOAD_DETECTION_TIMEOUT_MS
)
const imageBuilds = {
  enabled: process.env.PLANE_IMAGE_BUILDS === '1',
  uploadMaxBytes: intEnv(
    'PLANE_CONTAINER_UPLOAD_MAX_BYTES',
    100 * 1024 * 1024,
    1024 * 1024,
    1024 * 1024 * 1024
  ),
  uploadTtlMs: intEnv(
    'PLANE_CONTAINER_UPLOAD_TTL_MS',
    24 * 60 * 60 * 1000,
    60_000,
    30 * 24 * 60 * 60 * 1000
  ),
  uploadStorageBytes: intEnv(
    'PLANE_CONTAINER_UPLOAD_STORAGE_BYTES',
    5 * 1024 * 1024 * 1024,
    1024 * 1024,
    1024 * 1024 * 1024 * 1024
  ),
  // Platform default for the per-team image storage quota (§13.1). Zero
  // disables the plane-side completion check for teams on the default.
  imageStorageBytes: intEnv(
    'PLANE_IMAGE_STORAGE_BYTES',
    DEFAULT_IMAGE_STORAGE_BYTES,
    0,
    1024 * 1024 * 1024 * 1024
  ),
  leaseMs: buildRunnerLeaseMs,
  contextFetchTimeoutMs: buildContextFetchTimeoutMs,
  detectionPreviewMaxConcurrent: containerUploadDetectionMaxConcurrent,
  detectionPreviewMaxPerPrincipal: containerUploadDetectionMaxPerPrincipal,
  detectionPreviewMaxPerTeam: containerUploadDetectionMaxPerTeam,
  detectionPreviewTimeoutMs: containerUploadDetectionTimeoutMs,
  // Validated unconditionally: a bad limit must fail startup even while the
  // image-build flag is off, before an operator can flip it on.
  limits: parseBuildLimits(process.env),
  buildRegistry: undefined as
    import('./buildRegistryCredentialIssuer.js').BuildRegistrySettings | undefined,
}
if (imageBuilds.enabled) {
  const registry = process.env.PLANE_BUILD_REGISTRY_HOST?.trim()
  if (!registry) throw new Error('PLANE_BUILD_REGISTRY_HOST is required when PLANE_IMAGE_BUILDS=1')
  imageBuilds.buildRegistry = normalizeBuildRegistrySettings({
    registry,
    credentialSecret: requireEnvSecret('PLANE_BUILD_REGISTRY_CREDENTIAL_SECRET'),
  })
}
const d1TransferArtifactMaxBytes = Number(
  process.env.PLANE_D1_TRANSFER_MAX_BYTES ?? 256 * 1024 * 1024
)
if (
  !Number.isSafeInteger(d1TransferArtifactMaxBytes) ||
  d1TransferArtifactMaxBytes < 1024 * 1024 ||
  d1TransferArtifactMaxBytes > 1024 * 1024 * 1024
) {
  throw new Error('PLANE_D1_TRANSFER_MAX_BYTES must be an integer between 1048576 and 1073741824')
}
// Per-team distinct bundle byte quota (see teamBundleQuotas.ts). Zero
// disables the check; the default bounds how much of the shared bundle
// store one team's deploys can occupy.
const teamBundleQuotaBytes = intEnv(
  'PLANE_TEAM_BUNDLE_QUOTA_BYTES',
  PLANE_TEAM_BUNDLE_QUOTA,
  0,
  1024 * 1024 * 1024 * 1024
)
// Plane-wide cap on staged bundle bytes no version references yet; bounds
// direct bundle PUTs, which have no owning team until a version admits them.
// Independent of the per-team quota above. Zero disables the check.
const stagedBundleQuotaBytes = intEnv(
  'PLANE_STAGED_BUNDLE_QUOTA_BYTES',
  PLANE_STAGED_BUNDLE_QUOTA,
  0,
  1024 * 1024 * 1024 * 1024
)
const d1TransferTeamQuotaBytes = Number(
  process.env.PLANE_D1_TRANSFER_TEAM_QUOTA_BYTES ?? 4 * 256 * 1024 * 1024
)
if (!Number.isSafeInteger(d1TransferTeamQuotaBytes) || d1TransferTeamQuotaBytes < 1) {
  throw new Error('PLANE_D1_TRANSFER_TEAM_QUOTA_BYTES must be a positive integer')
}
const d1TransferTeamMaxArtifacts = Number(process.env.PLANE_D1_TRANSFER_TEAM_MAX_ARTIFACTS ?? 64)
if (
  !Number.isSafeInteger(d1TransferTeamMaxArtifacts) ||
  d1TransferTeamMaxArtifacts < 1 ||
  d1TransferTeamMaxArtifacts > 4096
) {
  throw new Error('PLANE_D1_TRANSFER_TEAM_MAX_ARTIFACTS must be an integer between 1 and 4096')
}
const browserRunArtifactMaxBytes = Number(
  process.env.PLANE_BROWSER_ARTIFACT_MAX_BYTES ?? 8 * 1024 * 1024
)
if (
  !Number.isSafeInteger(browserRunArtifactMaxBytes) ||
  browserRunArtifactMaxBytes < 1024 * 1024 ||
  browserRunArtifactMaxBytes > 16 * 1024 * 1024
) {
  throw new Error(
    'PLANE_BROWSER_ARTIFACT_MAX_BYTES must be an integer between 1048576 and 16777216'
  )
}
const secretsKey = requireEnvSecret('PLANE_SECRETS_KEY')
if (secretsKey.length < 32) {
  throw new Error('PLANE_SECRETS_KEY must be at least 32 characters')
}
const metrics = openMetrics(process.env)
const logstore = openLogStore(process.env)
const tailHub = new TailHub()
// Optional Prometheus exporter. Off unless a token is configured; the token
// must carry real entropy because it is the only gate on a endpoint that can
// reveal tenant labels.
const prometheusToken = envSecret('PLANE_PROMETHEUS_TOKEN')
if (prometheusToken && prometheusToken.length < 32) {
  throw new Error('PLANE_PROMETHEUS_TOKEN must be at least 32 characters when set')
}
const prometheusWindowMs = intEnv(
  'PLANE_PROMETHEUS_WINDOW_MS',
  15 * 60_000,
  60_000,
  24 * 60 * 60_000
)
const prometheusMaxSeries = intEnv('PLANE_PROMETHEUS_MAX_SERIES', 5000, 100, 100_000)
const tlsProbeSettings = parseTlsProbeConfig()
// One probe limiter per process: on-demand checks, the sweep and post-deploy
// audits must share the same cap, otherwise each path could independently fill
// the request pool with probe sessions.
const tlsProbeLimiter = createTlsProbeLimiter()
const secrets = createSecretsCipher(secretsKey)
const secretsCipherMigration = await migrateSecretsCipherToV2(pool, secrets)
if (!secretsCipherMigration.alreadyCompleted) {
  console.log(
    `openflare-plane secrets cipher migration complete: resealed ${secretsCipherMigration.resealed} values, validated ${secretsCipherMigration.validated}`
  )
}
await importLegacyGitHubApp(pool, {
  secrets,
  log: (message) => console.log(message),
})
// The legacy webhook fallback is useless without the App id it authenticates.
// Keep an unreadable optional id from crash-looping the plane; the delivery
// path fails closed instead.
let githubAppId: string | undefined
try {
  githubAppId = envSecret('GITHUB_APP_ID')
} catch {
  console.log(
    '[openflare-plane] GITHUB_APP_ID is unreadable; legacy GitHub webhook fallback disabled'
  )
}
const certificateTakeoverDays = parseCertificateTakeoverDays()
// Domain Connect stays disabled unless a signing key is configured; a partial
// configuration fails at boot rather than emitting URLs providers reject.
const domainConnectConfig = parseDomainConnectConfig({
  privateKey: envSecret('PLANE_DOMAIN_CONNECT_PRIVATE_KEY'),
  providerId: process.env.PLANE_DOMAIN_CONNECT_PROVIDER_ID,
  serviceId: process.env.PLANE_DOMAIN_CONNECT_SERVICE_ID,
  syncPubKeyDomain: process.env.PLANE_DOMAIN_CONNECT_SYNC_PUB_KEY_DOMAIN,
  keyName: process.env.PLANE_DOMAIN_CONNECT_KEY_NAME,
  redirectUri: process.env.PLANE_DOMAIN_CONNECT_REDIRECT_URI,
})

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]
  const value = raw === undefined || raw.trim() === '' ? fallback : Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

const recordErrorExportOverflow = (total: number): void => {
  try {
    metrics.write('host', [
      {
        metric: 'plane_error_export_overflow_total',
        kind: 'gauge',
        labels: { cell: 'plane', node: 'plane' },
        ts: Date.now(),
        value: total,
      },
    ])
  } catch (error) {
    logPlaneEvent('warn', 'error export overflow metric write failed', {
      details: { error: error instanceof Error ? error.message : String(error) },
    })
  }
}
const errorExporter = createErrorExporter({
  sinkUrl: process.env.PLANE_ERROR_EXPORT_URL,
  maxQueue: intEnv('PLANE_ERROR_EXPORT_QUEUE_MAX', 100, 1, 10_000),
  timeoutMs: intEnv('PLANE_ERROR_EXPORT_TIMEOUT_MS', 5_000, 100, 30_000),
  onOverflow: recordErrorExportOverflow,
})
const structuredLog = (msg: string, extra?: object): void => {
  logPlaneEvent('info', msg, extra ? { details: extra as Record<string, unknown> } : {})
}

// Periodic jobs run through one runner (issue #679): per-job in-process
// single-flight plus a cross-replica session advisory leader lock, with
// duration-vs-interval metrics. A skipped tick (previous pass still
// running, or another replica holds leadership) resolves undefined.
const planeJobRunner = createPlaneJobRunner({
  pool,
  metrics,
  reportError: (error) => reportError(error, { exporter: errorExporter }),
})
const runPlaneJob = <T>(
  jobName: string,
  work: () => Promise<T>,
  opts?: { intervalMs?: number }
): Promise<T | undefined> => {
  // Feature ownership is registry data, but the decision is evaluated at
  // every tick rather than captured at boot. `pause` jobs do not even compete
  // for leadership while off; `continue` jobs deliberately reach the runner so
  // renewal, retention, backup and migration cleanup can finish existing work.
  if (!planeJobMayRun(featureFlags, jobName)) return Promise.resolve(undefined)
  return planeJobRunner.run(
    jobName,
    async () => {
      // Duration histogram for passes that actually ran. Overlapping ticks
      // never reach here (the runner skips them and counts
      // plane_job_skipped_total), so overlapped is always false.
      const started = Date.now()
      try {
        return await work()
      } finally {
        try {
          metrics.write(
            'host',
            jobRunPoints({ job: jobName, durationMs: Date.now() - started, overlapped: false })
          )
        } catch {
          // ignore: job metrics are best-effort observability and must not fail the job
        }
      }
    },
    opts
  )
}

// Notifications: SMTP is optional (email channels are refused without it);
// plain-http webhook targets are a test/dev escape hatch only.
const notificationsConfig: NotificationsConfig = {
  smtp: smtpConfigFromEnv(process.env),
  network: { allowHttp: process.env.PLANE_NOTIFICATIONS_ALLOW_HTTP?.trim() === '1' },
}
// Log-export webhooks are HTTPS in production. Plain HTTP is a hermetic
// test/dev escape hatch only, deliberately separate from the notification
// override. S3-compatible endpoints keep the existing private-network
// object-store policy because self-hosted stores commonly live there.
const logExportsConfig = {
  network: { allowHttp: process.env.PLANE_LOG_EXPORT_ALLOW_HTTP?.trim() === '1' },
}
const logExportSweepMs = intEnv('PLANE_LOG_EXPORT_SWEEP_INTERVAL_MS', 5_000, 0, 60_000)
const notificationsIntervalMs = intEnv('PLANE_NOTIFICATIONS_INTERVAL_MS', 10_000, 0, 3_600_000)
const notificationsCheckMs = intEnv('PLANE_NOTIFICATIONS_CHECK_MS', 15 * 60_000, 0, 86_400_000)
const certExpiryWarnDays = intEnv(
  'PLANE_CERT_EXPIRY_WARN_DAYS',
  DEFAULT_CERT_EXPIRY_WARN_DAYS,
  1,
  90
)
const advisories = new AdvisoryService(pool, advisoryConfigFromEnv())
const alerts = { ...alertConfigFromEnv(process.env), certExpiryWarnDays }
const runtimeSettings = new RuntimeSettings(
  pool,
  secrets,
  settingGroups({
    metrics,
    logs: logstore,
    logDefaults: logStoreConfigFromEnv(),
    retention,
    alerts,
    sessions: consoleSessions,
    notifications: notificationsConfig,
  })
)
await runtimeSettings.refresh()
const featureFlags = new FeatureFlags(pool, {
  provisioning: {
    // PLANE_IMAGE_BUILDS is deployment provisioning, not imported operator
    // state: it says whether this installation has the build pipeline at all.
    imageBuildPipeline: imageBuilds.enabled,
    gitDeploymentPipeline: Boolean(gitRunnerToken),
  },
})
await featureFlags.refresh()
// Upgrade import: legacy PLANE_MCP_ENABLED=0 becomes database state exactly
// once, with the audit actor `system`; after that the database row wins even
// if the deployment environment changes.
await featureFlags.importEnvironment({ mcpEnabled: process.env.PLANE_MCP_ENABLED !== '0' })
let refreshingFeatures = false
let featureRefreshQueued = false
// One reload at a time; a request that arrives mid-reload queues exactly one
// more, because the in-flight read may predate the change that asked for it.
async function refreshFeatureFlags(): Promise<void> {
  if (refreshingFeatures) {
    featureRefreshQueued = true
    return
  }
  refreshingFeatures = true
  try {
    do {
      featureRefreshQueued = false
      try {
        await featureFlags.refresh()
      } catch {
        console.error('Failed to refresh feature overrides')
      }
    } while (featureRefreshQueued)
  } finally {
    refreshingFeatures = false
  }
}
// Capability-gated features (Apps needs standaloneContainers, Image builds
// depends on Apps) must follow a cell report immediately, not up to one timer
// period later.
onCellCapabilitiesChanged = () => void refreshFeatureFlags()
const featuresTimer = setInterval(() => void refreshFeatureFlags(), 5000)
featuresTimer.unref()
let refreshingSettings = false
const settingsTimer = setInterval(async () => {
  if (refreshingSettings) return
  refreshingSettings = true
  try {
    await runtimeSettings.refresh()
  } catch {
    console.error('Failed to refresh system settings')
  } finally {
    refreshingSettings = false
  }
}, 5000)
settingsTimer.unref()
const defaultWorkerDomain = process.env.PLANE_DEFAULT_WORKER_DOMAIN
const previewDomain = process.env.PLANE_PREVIEW_DOMAIN?.trim().toLowerCase()
const reservedWorkerLabels = parseReservedWorkerLabels(process.env.PLANE_RESERVED_WORKER_LABELS)
const app = createApp({
  runtimeSettings,
  featureFlags,
  metrics,
  alertConfig: alerts,
  logstore,
  tailHub,
  ...(prometheusToken
    ? {
        prometheus: {
          token: prometheusToken,
          windowMs: prometheusWindowMs,
          maxSeries: prometheusMaxSeries,
        },
      }
    : {}),
  errorExporter,
  // Preserve an explicit empty string as invalid input instead of silently
  // disabling managed ingress; composition-time validation rejects it.
  defaultWorkerDomain,
  // Zone for pull request previews (`pr-<n>--<worker>.<zone>`); defaults to
  // the worker domain. Previews also need per-project opt-in.
  ...(previewDomain ? { previewDomain } : {}),
  reservedWorkerLabels,
  store,
  pool,
  advisoryLockTimeoutMs: dbPoolConfig.advisoryLockTimeoutMs,
  bundleStore,
  adminToken,
  consolePassword,
  setupToken,
  consoleSessions,
  consolePublicOrigin,
  gitRunnerToken,
  buildRunnerToken,
  gitCatalogUrl: process.env.PLANE_GIT_CATALOG_URL,
  githubWebhookUrl: process.env.PLANE_GITHUB_WEBHOOK_URL,
  gitRunnerLeaseMs,
  signing,
  // Worker secrets get an independent at-rest key: rotating
  // PLANE_SIGNING_SECRET must never make stored secrets unreadable.
  secrets,
  certificateTakeoverDays,
  ...(domainConnectConfig ? { domainConnect: { config: domainConnectConfig } } : {}),
  notifications: notificationsConfig,
  logExports: logExportsConfig,
  assetStore,
  browserRunArtifactStore,
  browserRunArtifactMaxBytes,
  d1TransferArtifactStore,
  d1TransferArtifactMaxBytes,
  d1TransferTeamQuotaBytes,
  teamBundleQuotaBytes,
  stagedBundleQuotaBytes,
  d1TransferTeamMaxArtifacts,
  containerUploadStore,
  imageBuilds,
  maxBundleBytes,
  retention,
  // Optional integration: GITHUB_WEBHOOK_SECRET_FILE is preferred by
  // envSecret(); when neither file nor env exists the fixed webhook path stays
  // disabled instead of failing closed for non-gitdeploy installations.
  githubWebhookSecret: envSecret('GITHUB_WEBHOOK_SECRET'),
  githubAppId,
  backupToken: backupToken || undefined,
  backupDir,
  backupAgeRecipients,
  preDeployBackupTimeoutMs: process.env.PLANE_PRE_DEPLOY_BACKUP_TIMEOUT_MS
    ? Number(process.env.PLANE_PRE_DEPLOY_BACKUP_TIMEOUT_MS)
    : undefined,
  trustProxy: process.env.PLANE_TRUST_PROXY === '1' || process.env.PLANE_MCP_TRUST_PROXY === '1',
  tlsVerification: {
    probe: probeHostnameTls,
    probeConfig: tlsProbeSettings.probeConfig,
    pendingWindowMs: tlsProbeSettings.pendingWindowMs,
    intervalMs: tlsProbeSettings.intervalMs,
    limiter: tlsProbeLimiter,
  },
  mcp: mcpConfigFromEnv(),
  advisories,
  installationVersion: installedVersionFromEnv(),
})

const sweepR2PublicDomains = async (): Promise<void> => {
  const report = await sweepLegacyR2PublicDomainClaims({
    pool,
    signing,
    featureFlags,
    defaultWorkerDomain,
    reservedWorkerLabels,
    onError: (error, cellId) => {
      reportError(error, {
        exporter: errorExporter,
        context: { principalType: 'cell', principalId: cellId },
      })
    },
  })
  if (report.candidates > 0 || report.failed > 0) {
    logPlaneEvent(report.failed > 0 ? 'warn' : 'info', 'R2 public domain verification sweep', {
      details: { ...report },
    })
  }
}
await runPlaneJob('r2-public-domain-verification-sweep', sweepR2PublicDomains, {
  intervalMs: DEFAULT_JOB_SWEEP_MS,
})
const r2PublicDomainSweepTimer = setInterval(() => {
  void runPlaneJob('r2-public-domain-verification-sweep', sweepR2PublicDomains, {
    intervalMs: DEFAULT_JOB_SWEEP_MS,
  })
}, DEFAULT_JOB_SWEEP_MS)
r2PublicDomainSweepTimer.unref()

if (!imageBuilds.enabled) {
  // Best-effort housekeeping: a row this sweep cannot make terminal must not
  // keep the whole control plane from booting. The builds stay queued (and
  // unclaimable while builds are disabled) until the next boot retries them.
  try {
    const canceled = await cancelQueuedImageBuilds(pool, { metrics })
    if (canceled.canceledBuildIds.length > 0) {
      structuredLog('image builds disabled; canceled queued builds', {
        canceled: canceled.canceledBuildIds.length,
      })
    }
  } catch (err) {
    logPlaneEvent('error', 'image builds disabled; canceling queued builds failed', {
      details: { error: err instanceof Error ? err.message : String(err) },
    })
  }
}

console.log(`openflare-plane listening on :${port}`)
console.log(
  prometheusToken
    ? `prometheus: enabled at /metrics (window=${prometheusWindowMs}ms cap=${prometheusMaxSeries})`
    : 'prometheus: disabled (PLANE_PROMETHEUS_TOKEN unset)'
)
console.log(`trustedKeys: keyId=${signing.keyId} publicKey=${signing.publicKey}`)
console.log(
  `retention: logs=${retention.logRetentionDays}d ops=${retention.opsRetentionDays}d ` +
    `publications=${retention.keepPerCell}/cell versions=${retention.versionKeep}/worker ` +
    `bundles=${retention.bundleRetentionDays}d ` +
    `git=${retention.gitDeploymentKeep}/target+${retention.gitDeploymentRetentionDays}d ` +
    `webhooks=${retention.gitWebhookIgnoredRetentionDays}d/${retention.gitWebhookRetentionDays}d ` +
    `buildImages=${retention.buildImageKeep} buildRows=${retention.buildRetentionDays}d ` +
    `audit=${retention.auditRetentionDays}d ` +
    `traffic=${retention.trafficMinuteHours}h/${retention.trafficDayDays}d ` +
    `sweep=${retention.sweepMs}ms budget=${retention.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS}ms`
)
const server = serve({ fetch: app.fetch, port })
advisories.start()

// Rollup and retention for the sqlite metrics store. The first round runs from
// a timer after boot, and every round yields to the event loop between steps.
const metricsMaintainMs = Number(process.env.PLANE_METRICS_MAINTAIN_MS ?? 300_000)
if (!Number.isSafeInteger(metricsMaintainMs) || metricsMaintainMs < 1000) {
  throw new Error('PLANE_METRICS_MAINTAIN_MS must be an integer >= 1000')
}
const notifyAlert = alertNotifier(pool)
const metricsRunner = startMetricsRunner({
  store: metrics,
  pool,
  intervalMs: metricsMaintainMs,
  onRound: async () => {
    await evaluateAlerts(
      metrics,
      pgAlertStateStore(pool),
      async () =>
        (await pool.query('select cell_id from plane_cells')).rows.map((r) => r.cell_id as string),
      Date.now(),
      async (event) => {
        logNotify(event)
        await notifyAlert(event)
      },
      alerts,
      () => evaluateUserRules(metrics, pool, Date.now())
    )
  },
  log: structuredLog,
  reportError: (error) => reportError(error, { exporter: errorExporter }),
})

// Plane's own machine, written to the host bucket as node=plane. Off by
// default: in all-in-one compose the cell on the same host already reports.
const hostSampler =
  process.env.PLANE_HOST_METRICS?.trim().toLowerCase() === 'on'
    ? startHostSampler(metrics, {
        mounts: ['/', metricsDir(process.env)],
        log: (msg, extra) =>
          logPlaneEvent('error', msg, extra ? { details: extra as Record<string, unknown> } : {}),
        reportError: (error) => reportError(error, { exporter: errorExporter }),
      })
    : undefined

// Per-table growth gauges. The row count is the stats collector's estimate;
// relation bytes are exact. A bounded table allowlist keeps label cardinality
// tied to this code rather than to the catalog.
const tableGrowthMs = intEnv('PLANE_TABLE_GROWTH_MS', 300_000, 0, 86_400_000)
if (tableGrowthMs > 0 && tableGrowthMs < MIN_TABLE_GROWTH_INTERVAL_MS) {
  throw new Error(
    `PLANE_TABLE_GROWTH_MS must be 0 (disabled) or at least ${MIN_TABLE_GROWTH_INTERVAL_MS}`
  )
}
const tableGrowthSampler =
  tableGrowthMs > 0
    ? startTableGrowthSampler(pool, metrics, {
        intervalMs: tableGrowthMs,
        log: (msg, extra) =>
          logPlaneEvent('error', msg, extra ? { details: extra as Record<string, unknown> } : {}),
        reportError: (error) => reportError(error, { exporter: errorExporter }),
      })
    : undefined

// Image-build queue gauges (depth and oldest-queued age per cell), sampled
// from the queue table into the cell metrics bucket.
const imageBuildQueueSampler = startImageBuildQueueSampler(pool, metrics, {
  runJob: (work, intervalMs) => runPlaneJob('image-build-queue-metrics', work, { intervalMs }),
  log: (msg, extra) =>
    logPlaneEvent('error', msg, extra ? { details: extra as Record<string, unknown> } : {}),
  reportError: (error) => reportError(error, { exporter: errorExporter }),
})

// R2 storage observations for the Bindings tab. The existing bounded
// R2_STATS cell op is periodically enqueued only for buckets whose last
// completed observation is stale, so opening a Worker never scans a bucket
// and concurrent viewers share one result. 0 disables the loop.
const r2ObservationMs = intEnv('PLANE_R2_STATS_INTERVAL_MS', 15 * 60_000, 0, 86_400_000)
if (r2ObservationMs > 0) {
  const observe = () =>
    void runPlaneJob(
      'r2-stats-observation',
      async () => {
        const report = await observeR2StatsOnce(pool, { staleMs: r2ObservationMs })
        if (report.enqueued > 0)
          logPlaneEvent('info', 'R2 stats observation enqueued', {
            details: { enqueued: report.enqueued, scanned: report.scanned },
          })
        return report
      },
      { intervalMs: r2ObservationMs }
    )
  observe()
  const timer = setInterval(observe, r2ObservationMs)
  timer.unref()
}

// Retention sweep: one pass shortly after boot (a plane restarting more
// often than the interval must still prune and roll up traffic days), then
// one per sweepMs. Passes never overlap in-process, and the plane job
// runner additionally elects one replica across the fleet: a replica that
// loses leadership substitutes an empty report so the sweeper logs a quiet
// no-op instead of redoing every batched delete. A pass that hits a
// per-table budget logs the backlog at warn (see startRetentionSweeper).
const retentionSweeper = startRetentionSweeper({
  run: async () =>
    (await runPlaneJob(
      'retention-sweep',
      () =>
        pruneRetention(
          pool,
          store,
          retention,
          assetStore,
          browserRunArtifactStore,
          d1TransferArtifactStore,
          containerUploadStore,
          {
            metrics,
            bundleStore,
            logstore,
            // Periodic build-image GC (§12.2): tag deletion runs only
            // against the configured first-party registry, using the same
            // per-team credentials and manifest resolver private-host allowlist.
            ...(imageBuilds.buildRegistry
              ? {
                  buildImages: {
                    registry: imageBuilds.buildRegistry.registry,
                    pushCredentialProvider: createBuildRegistryPushCredentialProvider(
                      pool,
                      imageBuilds.buildRegistry
                    ),
                    deleteTag: createBuildRegistryTagDeleter({
                      allowedPrivateRegistryHosts: [imageBuilds.buildRegistry.registry],
                    }),
                  },
                }
              : {}),
          }
        ),
      { intervalMs: retention.sweepMs }
    )) ?? emptyRetentionReport(),
  intervalMs: retention.sweepMs,
  bootDelayMs: DEFAULT_RETENTION_BOOT_DELAY_MS,
  log: (level, msg, details) =>
    logPlaneEvent(level, msg, { details: details as Record<string, unknown> }),
  reportError: (error) => reportError(error, { exporter: errorExporter }),
})

// UTC-day log-store retention and size-cap maintenance. Deleting whole day
// files is cheap and independent of the PostgreSQL deployment-retention sweep.
const logsMaintainMs = Number(process.env.PLANE_LOGS_MAINTAIN_MS ?? 300_000)
if (!Number.isSafeInteger(logsMaintainMs) || logsMaintainMs < 1000) {
  throw new Error('PLANE_LOGS_MAINTAIN_MS must be an integer >= 1000')
}
let logsMaintaining = false
const logsMaintainTimer = setInterval(() => {
  if (logsMaintaining) return
  logsMaintaining = true
  void logstore
    .maintain()
    .then((report) => {
      if (report.currentDayOverCap) {
        console.warn(
          `[openflare-plane] current log day exceeds PLANE_LOGS_MAX_BYTES and is kept: ${JSON.stringify(report)}`
        )
      } else if (report.deletedFiles) {
        console.log(`[openflare-plane] logstore maintenance ${JSON.stringify(report)}`)
      }
    })
    .catch((error) => {
      console.error('[openflare-plane] logstore maintenance failed:', error)
    })
    .finally(() => {
      logsMaintaining = false
    })
}, logsMaintainMs)
logsMaintainTimer.unref()

// Pull request previews: expire past-TTL previews, remove previews of
// projects that disabled them or were unbound, and retry failed teardowns.
// Terminal rows stay for history.
const previewSweepMs = Number(process.env.PLANE_PREVIEW_SWEEP_INTERVAL_MS ?? 5 * 60_000)
if (Number.isFinite(previewSweepMs) && previewSweepMs > 0) {
  const previewIntervalMs = Math.max(previewSweepMs, 10_000)
  const timer = setInterval(() => {
    void runPlaneJob(
      'preview-sweep',
      async () => {
        // Each sweep runs on its own so a pull request preview sweep failure
        // never stops saved-version preview expiry, and vice versa.
        try {
          const report = await sweepPreviews({ pool, signing, metrics, logstore })
          if (report.marked || report.idleStopped || report.tornDown || report.failed) {
            logPlaneEvent('info', 'preview sweep', {
              details: {
                marked: report.marked,
                idleStopped: report.idleStopped,
                tornDown: report.tornDown,
                failed: report.failed,
              },
            })
          }
        } catch (error) {
          reportError(error, { exporter: errorExporter })
        }
        try {
          const report = await sweepVersionPreviews({ pool, signing, metrics, logstore })
          if (report.marked || report.tornDown || report.failed) {
            logPlaneEvent('info', 'version preview sweep', {
              details: {
                marked: report.marked,
                tornDown: report.tornDown,
                failed: report.failed,
              },
            })
          }
        } catch (error) {
          reportError(error, { exporter: errorExporter })
        }
      },
      { intervalMs: previewIntervalMs }
    )
  }, previewIntervalMs)
  timer.unref()
}

// TLS verification sweep: re-probe verified custom hostnames on a fixed
// cadence so issuance failures, broken renewals and mispointed DNS surface
// in the console instead of silently becoming browser certificate errors.
// The first pass runs shortly after boot rather than immediately — boot-time
// DNS/edge warmup makes an instant probe noisier than one cadence behind.
if (tlsProbeSettings.intervalMs > 0) {
  const sweepDeps = {
    pool,
    probe: probeHostnameTls,
    probeConfig: tlsProbeSettings.probeConfig,
    pendingWindowMs: tlsProbeSettings.pendingWindowMs,
    intervalMs: tlsProbeSettings.intervalMs,
    limiter: tlsProbeLimiter,
  }
  const sweep = () =>
    runPlaneJob(
      'tls-verification-sweep',
      async () => {
        const report = await runTlsVerificationSweep(sweepDeps)
        if (report.scanned > 0 || report.truncated) {
          logPlaneEvent(report.truncated ? 'warn' : 'info', 'tls verification sweep', {
            details: {
              probed: report.scanned,
              candidates: report.candidates,
              deferred: report.candidates - report.scanned,
              truncated: report.truncated,
              active: report.active,
              pending: report.pending,
              failed: report.failed,
              unknown: report.unknown,
              skipped: report.skipped,
              throttled: report.throttled,
            },
          })
        }
      },
      { intervalMs: tlsProbeSettings.intervalMs }
    )
  const warmup = setTimeout(() => void sweep(), 30_000)
  warmup.unref()
  const timer = setInterval(() => void sweep(), tlsProbeSettings.intervalMs)
  timer.unref()
  console.log(
    `tls verification: sweep=${tlsProbeSettings.intervalMs}ms pendingWindow=${tlsProbeSettings.pendingWindowMs}ms`
  )
} else {
  console.log('tls verification: sweep disabled — hostnames only probe on demand')
}

// Snapshot publications embed their expiry in the signature and cells
// reject expired desired state, so a control plane that only publishes on
// mutations takes the edge down after one quiet TTL. T9 renewal: sweep the
// cells and re-sign any publication inside its renewal window (the final
// third of its TTL). Renewal allocates a fresh revision even when the
// payload is unchanged — the cell-side revision fence forbids re-signing
// at the same revision — and is marked SYSTEM_RENEWAL so user-facing
// publication history can filter it out. The sweep orders cells by latest
// expiry and renews with bounded concurrency (publicationRenewal.ts), and
// the job runner elects one replica to run it (issue #679).
// PLANE_SNAPSHOT_TTL_MS / PLANE_PUBLISH_HEARTBEAT_MS: snapshotTiming.ts.
const heartbeatMs = snapshotTiming.heartbeatMs
console.log(`snapshots: ttl=${snapshotTiming.ttlMs}ms renewalSweep=${heartbeatMs}ms`)
const publicationRenewalConcurrency = intEnv(
  'PLANE_PUBLISH_RENEWAL_CONCURRENCY',
  DEFAULT_PUBLICATION_RENEWAL_CONCURRENCY,
  1,
  MAX_PUBLICATION_RENEWAL_CONCURRENCY
)
if (heartbeatMs > 0) {
  const republish = async (): Promise<void> => {
    const report = await renewAllCellPublicationsIfDue({
      pool,
      store,
      signing,
      concurrency: publicationRenewalConcurrency,
      onError: (error, clusterId) => {
        reportError(error, {
          exporter: errorExporter,
          context: { principalType: 'cell', principalId: clusterId },
        })
      },
    })
    if (report.renewed > 0 || report.failed > 0) {
      logPlaneEvent('info', 'publication renewal sweep', { details: { ...report } })
    }
  }
  void runPlaneJob('publication-renewal', republish, { intervalMs: heartbeatMs })
  const beat = setInterval(() => {
    void runPlaneJob('publication-renewal', republish, { intervalMs: heartbeatMs })
  }, heartbeatMs)
  beat.unref()
}

// Container migration target preparation, source quiesce, target-volume probe
// and staged data move, target deployment/verification, placement cutover and
// pre-cutover rollback. Only states with real executors are scanned; a no-op
// executor never advances a migration. The job runner's
// single-flight and leader lock keep one scan at a time here and across
// replicas; the per-migration advisory and row locks remain the correctness
// fence inside the scan.
const containerMigrationReconcileMs = intEnv(
  'PLANE_CONTAINER_MIGRATION_RECONCILE_MS',
  5_000,
  0,
  60_000
)
if (containerMigrationReconcileMs > 0) {
  const migrationStore = createPostgresContainerMigrationStore(pool)
  const migrationExecutorDeps = {
    pool,
    store,
    secrets,
    signing,
    backupAgeRecipients,
  }
  const migrationExecutors = {
    ...createContainerMigrationPrepareExecutors(migrationExecutorDeps),
    ...createContainerMigrationQuiesceExecutors(migrationExecutorDeps),
    ...createContainerMigrationDataMoveExecutors(migrationExecutorDeps),
    ...createContainerMigrationTargetExecutors(migrationExecutorDeps),
    ...createContainerMigrationCutoverExecutors(migrationExecutorDeps),
  }
  const scan = (): Promise<void> =>
    runPlaneJob(
      'container-migration-reconcile',
      async () => {
        const report = await reconcileContainerMigrationsOnce({
          pool,
          migrationStore,
          executors: migrationExecutors,
        })
        if (report.scanned > 0 || report.errors.length > 0) {
          logPlaneEvent(report.errors.length ? 'warn' : 'info', 'container migration reconcile', {
            details: {
              scanned: report.scanned,
              outcomes: report.outcomes.map((outcome) => outcome.kind),
              errors: report.errors,
            },
          })
        }
      },
      { intervalMs: containerMigrationReconcileMs }
    ).then(() => undefined)
  void scan()
  const timer = setInterval(() => void scan(), containerMigrationReconcileMs)
  timer.unref()
}

// PostgreSQL template server certificates rotate in bounded batches. The
// minute scan itself is cheap; issuance only happens for certificates inside
// their renewal window or whose SAN inventory no longer matches the cell.
// PLANE_POSTGRES_TLS_ROTATION_SCAN_MS=0 disables the scan (certificates then
// expire without replacement, so disabling is a deliberate operator choice).
const postgresTlsRotationScanMs = intEnv(
  'PLANE_POSTGRES_TLS_ROTATION_SCAN_MS',
  60_000,
  0,
  86_400_000
)
let postgresTlsRotationWarmup: ReturnType<typeof setTimeout> | undefined
let postgresTlsRotationTimer: ReturnType<typeof setInterval> | undefined
if (postgresTlsRotationScanMs > 0) {
  const scanPostgresTlsRotations = (): Promise<void> =>
    runPlaneJob(
      'postgres-tls-rotation',
      async () => {
        const report = await rotatePostgresTemplateCertificatesOnce({ pool, signing, secrets })
        if (report.rotated > 0 || report.errors.length > 0) {
          logPlaneEvent(report.errors.length ? 'warn' : 'info', 'postgres tls rotation', {
            details: { ...report },
          })
        }
      },
      { intervalMs: postgresTlsRotationScanMs }
    ).then(() => undefined)
  postgresTlsRotationWarmup = setTimeout(() => void scanPostgresTlsRotations(), 30_000)
  postgresTlsRotationWarmup.unref()
  postgresTlsRotationTimer = setInterval(
    () => void scanPostgresTlsRotations(),
    postgresTlsRotationScanMs
  )
  postgresTlsRotationTimer.unref()
}

// B5 job sweeper: resolve jobs whose owner disappeared — expired git runner
// leases, backup jobs whose runner stopped heartbeating, publications a cell
// never acknowledged. The first pass runs immediately so jobs orphaned by a
// plane restart are recovered on startup, not only when the next runner
// happens to poll. PLANE_JOB_SWEEP_MS=0 keeps only the startup pass.
const jobSweepMs = Number(process.env.PLANE_JOB_SWEEP_MS ?? DEFAULT_JOB_SWEEP_MS)
const jobSweeper = startJobSweeper({
  pool,
  imageBuildsEnabled: imageBuilds.enabled,
  workerMoveSigning: signing,
  metrics,
  composeDeployRecovery: () => reconcileInterruptedComposeDeploys({ pool, signing, metrics }),
  intervalMs: Number.isFinite(jobSweepMs) && jobSweepMs > 0 ? jobSweepMs : 0,
  runGuard: (name, work, opts) => runPlaneJob(name, work, opts),
  log: (msg) => logPlaneEvent('info', msg),
  reportError: (error) => reportError(error, { exporter: errorExporter }),
  volumeBackups: { pool, secrets, backupAgeRecipients },
})
// Batched worker-log export. The plane job runner supplies overlap and
// cross-replica leadership; row leases inside the sweep protect crash windows
// and make a later replica able to resume delivery. 0 disables the periodic
// loop for tests/development, but API configuration remains available.
let logExportTimer: NodeJS.Timeout | undefined
if (logExportSweepMs > 0) {
  const sweep = (): Promise<unknown> =>
    runPlaneJob(
      'log-export-delivery',
      async () => {
        const result = await runLogExportSweep({
          pool,
          logstore,
          secrets,
          transport: logExportsConfig,
        })
        if (result.claimed > 0) {
          logPlaneEvent('info', 'log export sweep', { details: result })
        }
      },
      { intervalMs: logExportSweepMs }
    )
  const warmup = setTimeout(() => void sweep(), 1_000)
  warmup.unref()
  logExportTimer = setInterval(() => void sweep(), logExportSweepMs)
  logExportTimer.unref()
}

// Notification outbox delivery plus the periodic state checks (certificate
// expiry, monthly quota thresholds). 0 disables either loop.
const notificationLoop =
  notificationsIntervalMs > 0
    ? startNotificationLoop(
        { pool, secrets, notifications: notificationsConfig },
        notificationsIntervalMs,
        undefined,
        (error) => reportError(error, { exporter: errorExporter })
      )
    : null
if (notificationsCheckMs > 0) {
  const check = (): Promise<void> =>
    runPlaneJob(
      'notification-state-checks',
      async () => {
        try {
          await checkCertificateExpiry(pool, alerts.certExpiryWarnDays)
        } catch (error) {
          reportError(error, { exporter: errorExporter })
        }
        try {
          await checkQuotaThresholds(pool)
        } catch (error) {
          reportError(error, { exporter: errorExporter })
        }
      },
      { intervalMs: notificationsCheckMs }
    ).then(() => undefined)
  const warmup = setTimeout(() => void check(), 60_000)
  warmup.unref()
  const timer = setInterval(() => void check(), notificationsCheckMs)
  timer.unref()
}
console.log(
  `notifications: delivery=${notificationsIntervalMs}ms checks=${notificationsCheckMs}ms ` +
    `smtp=${notificationsConfig.smtp ? 'configured' : 'off'}`
)
logPlaneEvent('info', 'error export configuration', {
  details: { configured: Boolean(process.env.PLANE_ERROR_EXPORT_URL?.trim()), queue: 'bounded' },
})

let shuttingDown = false
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`openflare-plane received ${signal}, draining`)
  // server.close() only *starts* the drain. Wait for it to finish before
  // ending the pool: ending the pool first turns in-flight queries into
  // opaque 500s. A bounded force-exit covers a wedged connection instead of
  // hanging the rollout.
  const force = setTimeout(() => process.exit(1), 10_000)
  force.unref()
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
    // Release keep-alive idles immediately or they pin the drain open.
    // Present on the plain HTTP server; absent on the HTTP/2 variant.
    if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections()
    }
  })
  // Both use the pool or the store; stop them before the pool goes away.
  hostSampler?.stop()
  tableGrowthSampler?.stop()
  imageBuildQueueSampler.stop()
  clearInterval(settingsTimer)
  clearInterval(r2PublicDomainSweepTimer)
  clearTimeout(postgresTlsRotationWarmup)
  clearInterval(postgresTlsRotationTimer)
  retentionSweeper.stop()
  jobSweeper.stop()
  advisories.stop()
  await metricsRunner.stop()
  await notificationLoop?.stop()
  if (logExportTimer) clearInterval(logExportTimer)
  clearInterval(logsMaintainTimer)
  await errorExporter.stop()
  await pool.end()
  await metrics.closeAsync()
  await logstore.closeAsync()
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
