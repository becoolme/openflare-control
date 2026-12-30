/**
 * Shared management-API context: deps, auth, body parsing, SQL helpers and
 * wire mappers. Route modules under `admin/` stay small and focused.
 */
import { validateManagedHostname as managedHostname } from '../hostnames.js'
import type { Context } from 'hono'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { DEFAULT_ADVISORY_LOCK_TIMEOUT_MS } from '../dbPool.js'
import { parseWorkerLabels } from '../workerLabels.js'
import {
  OfControlError,
  doPlacementStoreOf,
  parseStoredTrafficSplit,
  type BundleStore,
  type SnapshotSigningContext,
  type OfControlStore,
} from 'openflare-control'

export interface AdminDeps {
  runtimeSettings?: import('../runtimeSettings.js').RuntimeSettings
  /** Database-backed feature override resolver. Absent only in focused unit
      tests; the feature routes then fail closed with 503. */
  featureFlags?: import('../featureFlags.js').FeatureFlags
  pool: Pool
  /** Bound on contended `withAdvisoryLocks` waits in milliseconds
      (PLANE_DB_ADVISORY_LOCK_TIMEOUT_MS). Defaults to 30 seconds; 0 waits
      without a bound. */
  advisoryLockTimeoutMs?: number
  store: OfControlStore
  metrics: import('../metrics/store.js').MetricsStore
  /** Mutable built-in alert thresholds; cell health uses the same
      missed-report count as the `cell_silent` alert. */
  alertConfig?: Pick<import('../metrics/alerts.js').AlertConfig, 'cellSilentPeriods'>
  /** Plane-local observability log store. */
  logstore?: import('../logstore/index.js').LogStore
  /** In-process live-log fanout fed by successful ingest. */
  tailHub?: import('../logstore/index.js').TailHub
  bundleStore: BundleStore
  adminToken?: string
  /** Console admin password (CONSOLE_AUTH_PASSWORD[_FILE]). Absent: admin
      sign-in through `POST /api/v1/auth/sign-in` is disabled. */
  consolePassword?: string
  /** One-time first-run setup token (OF_SETUP_TOKEN[_FILE]); see
      admin/setup.ts. Ignored while a console password is configured. */
  setupToken?: string
  /** Console session lifetimes; defaults in admin/authSessions.ts. */
  consoleSessions?: { idleTtlMs?: number; absoluteTtlMs?: number }
  /** Test override for the unauthenticated CLI login exchange limiter. */
  cliAuthExchangeLimit?: import('../ingressRateLimit.js').IngressLimit
  /** Test override for the unauthenticated CLI login registration limiter. */
  cliAuthRegisterLimit?: import('../ingressRateLimit.js').IngressLimit
  /** The console's public origin (CONSOLE_PUBLIC_ORIGIN): the only origin
      passkeys are accepted from; its host is the WebAuthn RP ID. Absent:
      passkeys are unavailable. */
  consolePublicOrigin?: string
  /** Scoped credential for /api/internal/git-deploy; when absent every runner request is refused. */
  gitRunnerToken?: string
  /** Dedicated credential for /api/internal/image-builds; no admin or git-runner fallback. */
  buildRunnerToken?: string
  /** Private URL of the trusted runner's read-only GitHub catalog. */
  gitCatalogUrl?: string
  /** Public webhook URL the App manifest registers (`hook_attributes.url`). */
  githubWebhookUrl?: string
  /** GitHub API overrides for App manifest, connect and install flows. */
  githubAppApi?: import('../gitProviders/githubAppApi.js').GitHubAppApiDeps
  /** GitHub API overrides for the clone-free detection preview. */
  gitDetection?: import('../gitDetectionPreview.js').GitDetectionPreviewDeps
  /** GitHub API overrides and credential hook for bind-time repository checks. */
  gitBinding?: import('../gitProviders/githubBinding.js').GitHubBindingDeps
  /** Runner execution lease in milliseconds. */
  gitRunnerLeaseMs?: number
  signing?: SnapshotSigningContext
  maxBundleBytes?: number
  /** Per-team distinct bundle byte quota; undefined uses the platform
      default, 0 disables the check (PLANE_TEAM_BUNDLE_QUOTA_BYTES). */
  teamBundleQuotaBytes?: number
  /** Plane-wide cap on staged bundle bytes no version references yet, which
      bounds direct bundle PUTs; undefined uses the platform default, 0
      disables the check (PLANE_STAGED_BUNDLE_QUOTA_BYTES). */
  stagedBundleQuotaBytes?: number
  retention?: import('../retention.js').RetentionConfig
  /** At-rest cipher for `plane_secrets.value` — required, no plaintext fallback. */
  secrets: import('../secretsCipher.js').SecretsCipher
  /** Test DNS override for tenant-controlled PostgreSQL egress endpoints
      (Hyperdrive TCP origins and PG HTTP endpoints). Production uses the
      system resolver; the cell provider revalidates at connect time. */
  hyperdriveDnsLookup?: import('../outboundUrl.js').OutboundDnsLookup
  /** When set, worker creation auto-attaches `<name>.<domain>` as a MANAGED
      hostname — a fresh worker is browsable with zero extra steps. */
  resolveHostnameTxt?: (name: string) => Promise<string[][]>
  defaultWorkerDomain?: string
  /** Domain Connect signing identity. Absent: one-click DNS setup is not
      offered and the console keeps the manual TXT/CNAME guidance. */
  domainConnect?: {
    config: import('../domainConnect.js').DomainConnectConfig
    /** Test-only transport override. Production uses a pinned HTTPS GET. */
    http?: import('../domainConnect.js').DomainConnectHttp
  }
  /** Zone pull request previews are served under (`pr-<n>--<worker>.<zone>`).
      Defaults to `defaultWorkerDomain`; undefined disables preview creation. */
  previewDomain?: string
  /** Replacement reserved-label set. Undefined uses the secure default set. */
  reservedWorkerLabels?: readonly string[]
  assetStore?: import('../assetStore.js').AssetStore
  /** Read-only mount of the shared backup directory (artifact downloads). */
  backupDir?: string
  /** age X25519 recipients container volume archives are sealed to
      (OPENFLARE_BACKUP_AGE_RECIPIENTS). Empty: volume backups are refused. */
  backupAgeRecipients?: readonly string[]
  /** Test-only S3 transport override for plane-dialed backup requests.
      Production uses the pinned `private-network` lookup at connect time. */
  backupS3Transport?: import('../s3Client.js').S3TransportOptions
  /** Network/test transport for batched worker-log export destinations. */
  logExports?: import('../logExport/config.js').LogExportTransportConfig
  /** How long a deploy waits for its pre-deploy volume backups before
      failing (PLANE_PRE_DEPLOY_BACKUP_TIMEOUT_MS, default 15 minutes). */
  preDeployBackupTimeoutMs?: number
  /** Bounded wait for the cell controller's publication ACK after version
      activation (PLANE_ACTIVATION_ACK_TIMEOUT_MS, default 10 seconds). */
  activationAckTimeoutMs?: number
  /** Plane-private quick-action artifact bytes (large browser-run results). */
  browserRunArtifactStore?: import('../browserRunArtifacts.js').BrowserRunArtifactStore
  /** Plane-private D1 transfer artifact bytes (export dumps / import scripts). */
  d1TransferArtifactStore?: import('../d1TransferArtifacts.js').D1TransferArtifactStore
  d1TransferArtifactMaxBytes?: number
  /** Per-team aggregate byte ceiling across live transfer artifacts plus
   * in-flight upload reservations (PLANE_D1_TRANSFER_TEAM_QUOTA_BYTES). */
  d1TransferTeamQuotaBytes?: number
  /** Per-team live transfer artifact count ceiling. */
  d1TransferTeamMaxArtifacts?: number
  /** Composition-internal reservation ledger shared by every transfer-byte
   * ingest path. Undefined constructs one scoped to the service registration. */
  d1TransferQuota?: import('../d1TransferArtifacts.js').D1TransferQuota
  /** Short-lived compressed build-context object bytes. */
  containerUploadStore?: import('../containerUploadStore.js').ContainerUploadStore
  /** Image-build feature flag and upload-intake limits. Disabled when absent. */
  imageBuilds?: {
    enabled?: boolean
    uploadMaxBytes?: number
    uploadTtlMs?: number
    /** Platform default for team `uploadStorageBytes`; null in the quota row uses this. */
    uploadStorageBytes?: number
    /** Platform default for team `imageStorageBytes`; null in the quota row uses this. */
    imageStorageBytes?: number
    /** Runner lease in milliseconds (default 15 minutes, bounded). */
    leaseMs?: number
    /** Deadline for one build-context read from the upload store (default 2
     * minutes); a stalled store is aborted instead of hanging the fetch. */
    contextFetchTimeoutMs?: number
    /** Process-wide bound on concurrent detection previews (default 4);
     * excess previews are refused with 429 instead of inflating in parallel. */
    detectionPreviewMaxConcurrent?: number
    /** Concurrent detection previews per authenticated principal (default 2). */
    detectionPreviewMaxPerPrincipal?: number
    /** Concurrent detection previews per team (default 2). */
    detectionPreviewMaxPerTeam?: number
    /** Deadline for one detection preview in milliseconds (default 30
     * seconds); a preview that overruns it — or whose client disconnects —
     * is cancelled instead of inflating to the decompressed cap. */
    detectionPreviewTimeoutMs?: number
    /** Shared detection-preview limiter. Absent: one limiter is built per
     * route registration from the caps above, which is process-wide for the
     * single plane app. */
    detectionPreviewLimiter?: import('../containerUploadDetectionLimiter.js').ContainerUploadDetectionLimiter
    /** Validated per-build sandbox limits sent to the runner in a claim. */
    limits?: import('../buildLimits.js').BuildLimits
    /** First-party build registry settings. Present: the plane mints the
        hidden per-team read credential and derives per-team push credentials
        for claims. Absent: both providers stay fail-closed. */
    buildRegistry?: import('../buildRegistryCredentialIssuer.js').BuildRegistrySettings
    /** Registry push credential issuer. Absent: claims fail closed with no job. */
    pushCredentialProvider?: import('../imageBuilds.js').ImageBuildPushCredentialProvider
    /** Team-scoped registry read credential issuer used by completion verification. */
    readCredentialProvider?: import('../imageBuilds.js').ImageBuildReadCredentialProvider
    /** Completion manifest verifier. Tests and embedders can replace the default
        imageResolver+read-credential implementation. */
    manifestVerifier?: import('../imageBuildCompletion.js').ImageBuildManifestVerifier
    /** Deletes a pushed manifest whose completion the storage quota refused.
        Absent: completion derives one from the push credential provider. */
    manifestDeleter?: import('../imageBuildCompletion.js').ImageBuildManifestDeleter
  }
  /** Decoded-byte cap for one browser-run artifact. */
  browserRunArtifactMaxBytes?: number
  /** Test DNS override for Browser Run admission egress checks. Production
      uses the system resolver; the runner/browser egress revalidates at use time. */
  browserRunDnsLookup?: import('../outboundUrl.js').OutboundDnsLookup
  /** Signed release-advisory feed. Absent in tests that do not exercise it;
      the route then reports a neutral 503 instead of inventing advisories. */
  advisories?: import('../advisories.js').AdvisoryService
  /** Running plane release reported by the installation identity endpoint.
      Null in source-tree development when no release version was injected. */
  installationVersion?: string | null
  /** Honor X-Forwarded-For for audit source addresses (PLANE_TRUST_PROXY=1).
      Only safe when every request reaches the plane through a proxy that
      overwrites the header. */
  trustProxy?: boolean
  /** Tag → digest resolution for standalone container images. Defaults to
      an anonymous, SSRF-pinned OCI registry lookup. */
  resolveImageDigest?: import('../imageResolver.js').ResolveImageDigest
  /** Notification transports (SMTP, webhook egress policy). Absent: email
      channels are rejected and webhooks use the production policy. */
  notifications?: import('../notifications/outbox.js').NotificationsConfig
  /** TLS verification lifecycle for custom hostnames. Absent in tests that
      do not exercise it: the on-demand endpoint then fails closed with 503
      and hostnames simply expose no TLS state. */
  tlsVerification?: {
    probe: import('../tlsProbe.js').TlsProbeFn
    probeConfig: import('../tlsProbe.js').TlsProbeConfig
    pendingWindowMs: number
    /** Sweep cadence — read paths derive verdict staleness from it. */
    intervalMs: number
    /** Process-wide probe concurrency gate, shared by on-demand checks and
     * post-deploy audits. Absent: the module default. */
    limiter?: import('../tlsProbeLimiter.js').TlsProbeLimiter
  }
  /** Imported-certificate takeover window, in days. Defaults to 7. */
  certificateTakeoverDays?: number
}

export {
  DEFAULT_RESERVED_WORKER_LABELS,
  assertNotReservedLabel,
  claimHostname,
  isUniqueViolation,
  normalizeBaseDomain,
  normalizeHostname,
  normalizeReservedWorkerLabels,
  parseReservedWorkerLabels,
  validateCustomHostname,
  validateManagedHostname,
} from '../hostnames.js'
export type {
  ClaimHostnameInput,
  CustomHostnameValidationOptions,
  HostnameClaim,
  ValidatedManagedHostname,
} from '../hostnames.js'

export const MAX_JSON = 1024 * 1024

export const cellId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
export const teamId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
/**
 * Canonical worker name (mirrors `validOfWorkerName` in openflare-control and
 * the runtime's `valid_worker_name`): lowercase alphanumerics joined by single
 * hyphens, at most 63 characters. The looser DNS-label shape admitted `--`
 * (the `<worker>--<team>` hostname separator) and trailing hyphens, and such
 * workers were silently excluded from every snapshot.
 */
export const workerName = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
export const key = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/)
export const digest = z.string().regex(/^[0-9a-f]{64}$/)
export const databaseId = z.string().regex(/^[a-z0-9]{26}$/)
/** Every server-minted resource id — generatedId() emits 26 lowercase hex. */
export const resourceId = z.string().regex(/^[a-z0-9]{26}$/)
/** Service-resource names share the DNS-safe shape (r2 buckets, queues, …). */
export const serviceName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
// Op expiry as epoch seconds. `to_timestamp()` throws out of range on
// absurd integers — bound at the boundary so bad input is a 400, not a 500.
export const opExpiresAt = z.number().int().min(0).max(4_102_444_800).optional()
// Shape-only precheck: canonicalization and DNS validation are centralized in
// hostnames.ts so every route applies identical rules. The raw input cap is
// deliberately larger than 253 because a valid FQDN may carry one extra root
// dot and because Unicode input expands when converted to punycode.
export const hostname = z.string().min(1).max(1024)
export { ofQuotaSchema as quotas } from 'openflare-control'

declare module 'hono' {
  interface ContextVariableMap {
    /** Set by the /api/v1/* auth middleware for the master principal: the
        master bearer token or an admin console session. */
    masterPrincipal?: boolean
  }
}

/** Whether the authenticated caller is the master principal. Master-only
 * gates use this instead of re-reading the Authorization header, so an
 * admin console session (`Authorization: Session …`) and the master token
 * are interchangeable. */
export function isMaster(c: Context): boolean {
  return c.get('masterPrincipal') === true
}

export function isAdminToken(got: string, expected: string | undefined): boolean {
  if (!got || !expected) return false
  const a = createHash('sha256').update(got).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

/** The configured master token as a string. Comparisons still go through
 * {@link isAdminToken}; this is only for derivations such as the console
 * credential fingerprint key. */
export function adminTokenValue(deps: Pick<AdminDeps, 'adminToken'>): string {
  return deps.adminToken ?? ''
}

/**
 * Hard master-token gate for routes that issue, list or revoke credentials
 * (cell pull tokens, edge tokens, worker `ofw_` tokens), the audit log,
 * key management, CLI approval and the step-up policy. It runs inside the
 * handler, independent of the API-key scope matrix, so no API key (even
 * `*`), member or worker token can pass if that matrix changes. The master
 * token and an admin console session both qualify.
 */
export function requireMasterToken(
  c: Context,
  deps: Pick<AdminDeps, 'adminToken'>,
  code = 'OF_CREDENTIAL_MASTER_ONLY',
  message = 'Issuing or managing credentials requires the master admin token'
): void {
  // An admin console session resolves to the master principal; it carries no
  // Bearer header, so honour the resolved principal before the header check.
  if (isMaster(c)) return
  requireBearerMasterToken(c, deps, code, message)
}

/**
 * Bearer-only variant of {@link requireMasterToken}: an admin console
 * session (the master principal) never satisfies it. Reserved for the
 * audit-report route, whose only legitimate caller is the console server
 * reporting its own events with the master token, while the handler trusts
 * caller-supplied actor identity — a session principal must not be able to
 * plant rows attributed to another operator.
 */
export function requireBearerMasterToken(
  c: Context,
  deps: Pick<AdminDeps, 'adminToken'>,
  code = 'OF_CREDENTIAL_MASTER_ONLY',
  message = 'Issuing or managing credentials requires the master admin token'
): void {
  const header = c.req.header('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!isAdminToken(token, deps.adminToken)) {
    throw new OfControlError(403, message, code)
  }
}

/**
 * Read the request body with the byte cap enforced WHILE streaming — a
 * chunked body without an honest content-length cannot force the whole
 * payload into memory before the size check runs.
 */
export async function readBody(c: Context, max: number): Promise<Buffer> {
  const declared = Number(c.req.header('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > max) {
    throw new OfControlError(413, 'Payload too large')
  }
  const body = c.req.raw.body
  if (!body) return Buffer.alloc(0)
  return readBoundedStream(body, max, new OfControlError(413, 'Payload too large'))
}

export async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  max: number,
  onOverflow: OfControlError
): Promise<Buffer> {
  const reader = stream.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > max) {
        await reader.cancel().catch(() => {})
        throw onOverflow
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

export async function readJson(c: Context, max = MAX_JSON): Promise<unknown> {
  const raw = await readBody(c, max)
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw new OfControlError(400, 'Invalid JSON')
  }
}

/** Capped body read for endpoints where an empty body is valid input. */
export async function readJsonOrEmpty(c: Context, max = MAX_JSON): Promise<unknown> {
  const raw = (await readBody(c, max)).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new OfControlError(400, 'Invalid JSON')
  }
}

/** Relative URL a client polls to read an accepted op's terminal result.
 *  Op-acceptance responses carry it so the submit -> poll -> result path is
 *  self-describing without reading console source. */
export function opStatusUrl(cell: string, opId: string): string {
  return `/api/v1/cells/${encodeURIComponent(cell)}/ops/${encodeURIComponent(opId)}`
}

/**
 * Detail segment for a validation failure: the field path for ordinary
 * field-level issues. An unrecognized-keys issue names the offending
 * key(s) instead — at the object root its path is empty, so rendering the
 * path alone produced `Invalid request: ` with nothing after the colon.
 * Key names only, never values. A root refinement has no path either;
 * its authored message is the useful detail, so it is used as-is. Any
 * other issue without a path (a non-object body) falls back to `body`,
 * so the rendered message never ends with an empty detail segment.
 */
export function validationIssueDetail(issue: z.core.$ZodIssue | undefined): string {
  if (!issue) return 'body'
  const path = issue.path.map((segment) => String(segment)).join('.')
  if (issue.code === 'unrecognized_keys' && issue.keys.length > 0) {
    const keys = issue.keys.map((key) => JSON.stringify(key)).join(', ')
    const detail = `unrecognized key(s) ${keys}`
    return path ? `${path} — ${detail}` : detail
  }
  if (path) return path
  if (issue.code === 'custom' && issue.message.trim()) return issue.message.trim()
  return 'body'
}

export function parse<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value)
  if (!result.success) {
    throw new OfControlError(
      400,
      `Invalid request: ${validationIssueDetail(result.error.issues[0])}`
    )
  }
  return result.data
}

export const sha256 = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex')

export const workerId = (team: string, name: string): string => `${team}:${name}`

/** Advisory-lock key for the mutable class row addressed by a DO binding
 * resourceId (`<declaringWorkerId>:<className>`). */
export const doClassLockKey = (resourceId: string): string => `do-class:${resourceId}`
export const doWorkerLockKey = (id: string): string => `do-worker:${id}`
/** Advisory-lock key for one team's Flagship app set. App create/delete hold
 * it across their capacity/reference check and write, and version admission
 * and activation hold it across the app existence recheck and publication. */
export const flagshipLockKey = (teamId: string): string => `flagship:${teamId}`

export const rows = async (
  deps: AdminDeps | PoolClient | { pool: Pool },
  sql: string,
  params: unknown[] = []
): Promise<Row[]> => {
  const runner = ('pool' in deps ? deps.pool : deps) as {
    query(text: string, values: unknown[]): Promise<{ rows: unknown[] }>
  }
  return (await runner.query(sql, params)).rows as Row[]
}

export type Row = Record<string, unknown>

/**
 * Serialize a control-plane critical section across otherwise independent
 * pool transactions. `pg_advisory_lock` is session-scoped, so the lock client
 * is held for the whole callback; sorted keys make multi-resource deploys
 * deadlock-free. The same client is passed to the callback: critical-section
 * queries and transactions must never ask the pool for a second connection
 * while every pool connection may already be held by a lock waiter.
 *
 * A waiter holds a pooled connection, so contended waits are bounded by
 * `deps.advisoryLockTimeoutMs`: past it the call fails with a retryable 503
 * (`OF_RESOURCE_BUSY`) instead of queueing forever and starving the pool.
 */
export async function withAdvisoryLocks<T>(
  deps: Pick<AdminDeps, 'pool' | 'advisoryLockTimeoutMs'>,
  keys: readonly string[],
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const unique = [...new Set(keys)].sort()
  const client = await deps.pool.connect()
  const held: string[] = []
  let broken: Error | undefined
  try {
    const timeoutMs = deps.advisoryLockTimeoutMs ?? DEFAULT_ADVISORY_LOCK_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    for (const value of unique) {
      try {
        await acquireAdvisoryLock(client, value, timeoutMs > 0 ? deadline : undefined)
      } catch (error) {
        if (!(error instanceof OfControlError)) broken = error as Error
        throw error
      }
      held.push(value)
    }
    return await fn(client)
  } finally {
    if (!broken) {
      for (const value of [...held].reverse()) {
        try {
          const unlocked = await client.query<{ unlocked: boolean }>(
            'select pg_advisory_unlock(hashtextextended($1, 0)) as unlocked',
            [value]
          )
          // false means this session no longer held the lock (for example a
          // callback left an aborted transaction that swallowed an unlock).
          if (unlocked.rows[0]?.unlocked !== true) {
            broken = new Error(`advisory lock ${value} was not held at unlock time`)
          }
        } catch (error) {
          // ignore: a failed unlock marks the session broken; the client is then discarded via release(broken)
          broken = error as Error
        }
      }
    }
    // An acquisition failure or a failed unlock leaves the session's lock and
    // transaction state unknown; discarding the connection releases whatever
    // it holds instead of handing it to the next borrower.
    client.release(broken)
  }
}

/**
 * Run `work` in one transaction: every statement either commits together or
 * rolls back together. Use it when a handler writes more than one row and a
 * partial commit would leave a credential or its revocations half-applied.
 */
export async function withTransaction<T>(
  deps: AdminDeps,
  work: (db: PoolClient) => Promise<T>
): Promise<T> {
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    const result = await work(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

const advisoryLockBusy = () =>
  new OfControlError(
    503,
    'Another request is changing this resource; retry shortly',
    'OF_RESOURCE_BUSY'
  )

/**
 * Take one session-level advisory lock. The uncontended case is a single
 * `pg_try_advisory_lock`; a contended lock waits in a short transaction whose
 * `SET LOCAL lock_timeout` caps the wait at the deadline. A session lock taken
 * inside a transaction stays held after it ends, and the timeout setting does
 * not leak into the callback or back into the pool.
 */
async function acquireAdvisoryLock(
  client: PoolClient,
  key: string,
  deadline: number | undefined
): Promise<void> {
  const tried = await client.query<{ locked: boolean }>(
    'select pg_try_advisory_lock(hashtextextended($1, 0)) as locked',
    [key]
  )
  if (tried.rows[0]?.locked === true) return
  if (deadline === undefined) {
    // Unbounded here, but a pool-wide PLANE_DB_LOCK_TIMEOUT_MS still applies.
    await client
      .query('select pg_advisory_lock(hashtextextended($1, 0))', [key])
      .catch((error: unknown) => {
        throw lockWaitError(error)
      })
    return
  }
  const remainingMs = Math.ceil(deadline - Date.now())
  if (remainingMs <= 0) throw advisoryLockBusy()
  await client.query('begin')
  try {
    await client.query("select set_config('lock_timeout', $1, true)", [`${remainingMs}ms`])
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [key])
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw lockWaitError(error)
  }
}

function lockWaitError(error: unknown): unknown {
  // 55P03 lock_not_available: the wait hit lock_timeout; nothing was acquired.
  if ((error as { code?: unknown } | null)?.code === '55P03') return advisoryLockBusy()
  return error
}

/** Resource creates must not accept a team that doesn't exist — orphan rows
 * would outlive the typo. */
export async function requireTeam(deps: AdminDeps, id: string): Promise<void> {
  const [row] = await rows(deps, 'select 1 from plane_teams where team_id=$1 limit 1', [id])
  if (!row) throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
}

export const s = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v))
export const n = (v: unknown): number => Number(v)
export const nullableString = (v: unknown): string | null => (v == null ? null : String(v))
export const iso = (v: unknown): string | null =>
  v == null ? null : new Date(String(v)).toISOString()

export const mapCell = (r: Row) => ({
  cellId: s(r.cell_id),
  clusterId: s(r.cluster_id),
  revision: n(r.revision),
  capabilities: r.capabilities ?? null,
  doPlacementStore: doPlacementStoreOf(r.capabilities),
  // Keep sub-second precision: iso() formats dates through String() at
  // whole-second resolution, which cannot order cells that enrolled together.
  enrolledAt: r.created_at instanceof Date ? r.created_at.toISOString() : iso(r.created_at),
  // pg returns timestamptz as a Date, and `iso` stringifies Date values
  // through their second-precision string form; keep the stored sub-second
  // precision for this liveness timestamp.
  lastPollAt: r.last_poll_at instanceof Date ? r.last_poll_at.toISOString() : iso(r.last_poll_at),
  ...(r.status === undefined ? {} : { status: s(r.status) }),
  ...(r.status_generation == null ? {} : { statusGeneration: n(r.status_generation) }),
  ...(r.lost_reason === undefined
    ? {}
    : {
        lostReason: r.lost_reason == null ? null : s(r.lost_reason),
        lostDeclaredBy: r.lost_declared_by == null ? null : s(r.lost_declared_by),
        lostDeclaredAt: iso(r.lost_declared_at),
      }),
  ...(r.endpoints === undefined
    ? {}
    : {
        endpoints: r.endpoints ?? null,
        endpointsUpdatedAt: iso(r.endpoints_updated_at),
      }),
  ...(r.workers === undefined
    ? {}
    : {
        workerCount: n(r.workers),
        publicationCount: n(r.publications ?? 0),
        d1Ops: n(r.d1_ops ?? 0),
        cellOps: n(r.cell_ops ?? 0),
        latestRevision: r.latest_revision == null ? null : n(r.latest_revision),
      }),
})

export const mapTeam = (r: Row) => ({
  teamId: s(r.team_id),
  name: s(r.name),
  plan: nullableString(r.plan),
  createdAt: iso(r.created_at),
  allowMemberContainerDeploy: r.allow_member_container_deploy === true,
  ...(r.workers === undefined ? {} : { workers: n(r.workers) }),
  ...(r.requests_month === undefined &&
  r.cpu_ms_month === undefined &&
  r.workers_max === undefined &&
  r.app_previews_max === undefined &&
  r.build_concurrency === undefined &&
  r.builds_month === undefined &&
  r.build_minutes_month === undefined &&
  r.image_storage_bytes === undefined
    ? {}
    : {
        quotas: {
          requestsMonth: r.requests_month == null ? null : n(r.requests_month),
          cpuMsMonth: r.cpu_ms_month == null ? null : n(r.cpu_ms_month),
          workersMax: r.workers_max == null ? null : n(r.workers_max),
          ...(r.previews_max === undefined
            ? {}
            : { previewsMax: r.previews_max == null ? null : n(r.previews_max) }),
          ...(r.app_previews_max === undefined
            ? {}
            : { appPreviewsMax: r.app_previews_max == null ? null : n(r.app_previews_max) }),
          ...(r.upload_storage_bytes === undefined
            ? {}
            : {
                uploadStorageBytes:
                  r.upload_storage_bytes == null ? null : n(r.upload_storage_bytes),
              }),
          ...(r.build_concurrency === undefined
            ? {}
            : {
                buildConcurrency: r.build_concurrency == null ? null : n(r.build_concurrency),
              }),
          ...(r.builds_month === undefined
            ? {}
            : { buildsMonth: r.builds_month == null ? null : n(r.builds_month) }),
          ...(r.build_minutes_month === undefined
            ? {}
            : {
                buildMinutesMonth: r.build_minutes_month == null ? null : n(r.build_minutes_month),
              }),
          ...(r.image_storage_bytes === undefined
            ? {}
            : {
                imageStorageBytes: r.image_storage_bytes == null ? null : n(r.image_storage_bytes),
              }),
        },
      }),
})

/** Existing Workers may predate the configured suffix or have a reserved label. */
export function defaultHostnameFor(deps: AdminDeps, name: string) {
  if (!deps.defaultWorkerDomain) return null
  try {
    return managedHostname(
      name + '.' + deps.defaultWorkerDomain,
      deps.defaultWorkerDomain,
      deps.reservedWorkerLabels
    ).hostname
  } catch (error) {
    if (error instanceof OfControlError && error.status === 400) return null
    throw error
  }
}

export function workerApiPath(cell: string, team: string, name: string): string {
  return `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(team)}/workers/${encodeURIComponent(name)}`
}

export function workerDeploymentStatePointer(
  cell: string,
  team: string,
  name: string,
  revision: number
): { revision: number; path: string } {
  return {
    revision,
    path: `${workerApiPath(cell, team, name)}/deployment-state?revision=${revision}`,
  }
}

export const mapWorker = (r: Row) => {
  const template = r.creation_template as {
    name: string
    attemptId: string
    receipt?: unknown
  } | null
  const pendingTemplate =
    template && !template.receipt && r.active_version_id == null && r.status === 'ACTIVE'
      ? {
          name: template.name,
          attemptId: template.attemptId,
          deploy: {
            method: 'POST',
            path: workerApiPath(s(r.cluster_id), s(r.team_id), s(r.name)) + '/template-deployment',
            body: { attemptId: template.attemptId },
          },
        }
      : null
  return {
    workerId: s(r.id),
    teamId: s(r.team_id),
    clusterId: s(r.cluster_id),
    name: s(r.name),
    runtime: s(r.runtime),
    status: pendingTemplate ? 'PENDING_TEMPLATE' : s(r.status),
    activeVersionId: nullableString(r.active_version_id),
    projectName: nullableString(r.project_name),
    environmentName: nullableString(r.environment_name),
    entrypoint: s(r.entrypoint),
    compatibilityDate: s(r.compatibility_date),
    statusReason: nullableString(r.status_reason),
    deployedAt: iso(r.deployed_at),
    labels: parseWorkerLabels(r.labels),
    // Gradual deployment: the weighted versions sharing this worker's
    // traffic; null in the single-active-version model. Write paths
    // validate the shape inside the activation transaction, so an
    // unparsable row means manual database damage and is not trusted.
    trafficSplit: parseStoredTrafficSplit(r.traffic_split),
    ...(pendingTemplate ? { pendingTemplate } : {}),
  }
}

/** Durable attribution recorded when a management operation is minted. The
 * label is informational display metadata; the kind/id pair is the audit
 * identity. `system` covers internally minted maintenance work. */
export interface OpSubmitter {
  kind: 'admin' | 'api_key' | 'extension' | 'member_api_key' | 'member' | 'worker_token' | 'system'
  id: string | null
  label: string | null
}

/** Resolve the authenticated request principal for op provenance. Specific
 * personal credentials win over the member identity they delegate; operator
 * API keys and worker tokens similarly win over broader ambient context. */
export function opSubmitter(c: Context): OpSubmitter {
  const memberKey = c.get('memberApiKey')
  if (memberKey) return { kind: 'member_api_key', id: memberKey.id, label: memberKey.label }
  const apiKey = c.get('apiKey')
  if (apiKey) {
    return apiKey.extensionId
      ? { kind: 'extension', id: apiKey.extensionId, label: apiKey.label }
      : { kind: 'api_key', id: apiKey.id, label: apiKey.label }
  }
  const workerToken = c.get('workerToken')
  if (workerToken) return { kind: 'worker_token', id: workerToken.id, label: null }
  const member = c.get('member') as { login?: unknown } | undefined
  if (member?.login) return { kind: 'member', id: String(member.login), label: null }
  if (c.get('masterPrincipal') === true) {
    // An admin user other than the installation owner is named by login.
    const session = c.get('consoleSession')
    const id = session?.kind === 'admin' && session.login !== 'admin' ? session.login : 'master'
    return { kind: 'admin', id, label: null }
  }
  return { kind: 'system', id: null, label: null }
}

/** SQL parameter tuple in the column order used by every op insert. */
export const opSubmitterValues = (
  submitter: OpSubmitter
): readonly [string, string | null, string | null] => [
  submitter.kind,
  submitter.id,
  submitter.label,
]

/**
 * Cell op results cross the JSON channel with binary values base64-encoded
 * (`valueBase64`). The plane API speaks text: decode KV results back into a
 * utf8 `value` at the boundary so browser clients never handle the wire
 * encoding. The base64 form stays in the result for lossless consumers.
 */
function decodeKvResult(kind: string, result: unknown): unknown {
  if (result === null || typeof result !== 'object') return result ?? null
  const out = { ...(result as Record<string, unknown>) }
  const decode = (entry: Record<string, unknown>) => {
    if (typeof entry.valueBase64 === 'string' && entry.value === undefined) {
      entry.value = Buffer.from(entry.valueBase64, 'base64').toString('utf8')
    }
  }
  if (kind === 'KV_GET') decode(out)
  if (kind === 'R2_GET' && typeof out.bodyBase64 === 'string' && out.body === undefined) {
    out.body = Buffer.from(out.bodyBase64 as string, 'base64').toString('utf8')
  }
  return out
}

/** Error text for an op that expired before the cell ever received it. One
 *  wording for the sweeper transition and the read-path derivation below. */
export const OP_EXPIRED_BEFORE_DELIVERY_ERROR =
  'operation expired before the cell received it (cell offline or unreachable); resend to retry'

/**
 * Effective op status for wire reads. A PENDING op past `expires_at` that
 * was never delivered can never be acked (the pull filters it out), so it
 * reads EXPIRED instead of PENDING forever; the job sweeper writes the
 * same transition into the row. Delivered ops keep PENDING: the cell may
 * still be running them and a late ack must land. Derivation only applies
 * when the row actually carries `delivered_at` — selects that omit the
 * column keep their stored status rather than guessing never-delivered.
 */
export const opWireStatus = (r: Row): string => {
  const status = s(r.status)
  if (status !== 'PENDING' || !('delivered_at' in r) || r.delivered_at != null) return status
  if (r.expires_at == null) return status
  const expiresMs =
    r.expires_at instanceof Date ? r.expires_at.getTime() : new Date(String(r.expires_at)).getTime()
  return Number.isFinite(expiresMs) && expiresMs <= Date.now() ? 'EXPIRED' : status
}

/** Extract a typed engine/facade error code (for example
 * `workflow.queue_full` or `instance.create_unconfirmed`) from a cell-op
 * error string. Unknown prose errors stay null so no arbitrary text is
 * promoted into a machine-readable code. */
export function opErrorCode(error: string | null): string | null {
  if (!error) return null
  const normalized = error.replace(/^engine:\s*/, '')
  const match =
    /^\(([a-z][a-z0-9_.-]{0,63})\)/.exec(normalized) ??
    /^([a-z][a-z0-9_.-]{0,63})(?::|$)/.exec(normalized)
  const code = match?.[1]
  if (!code || !/[._]/.test(code)) return null
  return code
}

export const mapOp = (r: Row) => {
  const status = opWireStatus(r)
  const error =
    status === 'EXPIRED' && s(r.status) === 'PENDING'
      ? (nullableString(r.error) ?? OP_EXPIRED_BEFORE_DELIVERY_ERROR)
      : nullableString(r.error)
  return {
    id: s(r.id),
    seq: n(r.seq),
    databaseId: nullableString(r.database_id),
    workerId: nullableString(r.worker_id),
    resourceKey: nullableString(r.resource_key),
    kind: s(r.kind),
    status,
    result: decodeKvResult(s(r.kind), r.result),
    ...('bookmark' in r ? { bookmark: nullableString(r.bookmark) } : {}),
    error,
    errorCode: opErrorCode(error),
    expiresAt: iso(r.expires_at),
    createdAt: iso(r.created_at),
  }
}

export const mapLog = (r: Row) => ({
  workerId: s(r.worker_id),
  bootId: s(r.boot_id),
  seq: n(r.seq),
  tsMs: n(r.ts_ms),
  level: s(r.level),
  kind: s(r.kind),
  message: s(r.message),
  outcome: nullableString(r.outcome),
  status: r.status == null ? null : n(r.status),
  code: nullableString(r.code),
  truncated: r.truncated === true,
})

export function generatedId(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 26)
}

// Origins are `host:port/db` or `scheme://host/db` — credentials live with
// the provider, never in the plane. Writes reject an embedded userinfo and
// reads mask it, so a legacy row can't echo a password back through GETs.
const ORIGIN_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i

// Index of the last `@` inside the authority (text before the first `/`
// after any scheme), or -1 when there is no userinfo. Passwords may
// themselves contain `@`, so the userinfo ends at the LAST `@`.
function userinfoEnd(origin: string): number {
  const o = origin.trim()
  const scheme = o.match(ORIGIN_SCHEME_RE)?.[0].length ?? 0
  const rest = o.slice(scheme)
  const at = rest.split('/')[0]!.lastIndexOf('@')
  return at < 0 ? -1 : scheme + at
}

export function assertOriginNoCredentials(origin: string): void {
  if (/\s/.test(origin)) {
    throw new OfControlError(400, 'origin must be a host:port/db or scheme://host/db URL')
  }
  if (userinfoEnd(origin) >= 0) {
    throw new OfControlError(
      400,
      'origin must not embed credentials — store them with the provider, not the plane'
    )
  }
}

export function maskOrigin<T extends { origin: string }>(row: T): T {
  const o = row.origin.trim()
  // Anything carrying whitespace isn't the documented URL shape at all
  // (e.g. a libpq keyword/value DSN) — don't echo it back at all.
  if (/\s/.test(o)) return { ...row, origin: '***' }
  const end = userinfoEnd(o)
  if (end < 0) return { ...row, origin: o }
  const scheme = o.match(ORIGIN_SCHEME_RE)?.[0] ?? ''
  return { ...row, origin: `${scheme}***${o.slice(end)}` }
}
