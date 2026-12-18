/**
 * Console data access. All requests are same-origin and go through the console
 * server, which forwards them to the plane with the browser's session (the
 * session token lives in an HttpOnly cookie; the page never holds it).
 */
import type { WorkerHostname } from '~/utils/hostnames'
import {
  SECOND_FACTOR_REQUIRED_CODE,
  SESSION_ENDED_CODES,
  redirectToSignIn,
} from '~/composables/useConsoleAuth'
import {
  ENROLLMENT_REQUIRED_CODE,
  STEP_UP_CANCELLED_CODE,
  STEP_UP_HEADER,
  parseStepUpChallenge,
  requestStepUp,
} from '~/composables/useStepUp'
import type { ContainerDeclaration } from '~/utils/containers'
import {
  deployHookPath,
  type CreatedDeployHookToken,
  type DeployHookKind,
  type DeployHookParams,
  type DeployHookResult,
  type DeployHookTokenInfo,
} from '~/utils/deployHook'
import type {
  AppGitBindingInfo,
  AppGitBindingPayload,
  AppGitSourceInstallation,
  AppGitSourceJobInfo,
} from '~/utils/appGitSource'

export interface CellPublicTcpCapability {
  address: string
  portRange: [number, number]
}

export interface CellInfo {
  cellId: string
  clusterId: string
  revision: number
  /** Mostly boolean feature bits; public TCP is the one structured capability. */
  capabilities: Record<string, boolean | CellPublicTcpCapability> | null
  workerCount?: number
  publicationCount?: number
  /** Placement lifecycle: ACTIVE accepts new workers, DRAINING refuses them
   *  (existing workers keep publishing). Absent on servers predating the
   *  multi-server milestone. */
  status?: 'ACTIVE' | 'DRAINING'
  /** Edge-registry entries (`host:port`) the cell-router uses to reach this
   *  cell's of-host ingress; null when the cell is not wired into the edge. */
  endpoints?: string[] | null
  endpointsUpdatedAt?: string | null
}

export interface WorkerInfo {
  pendingTemplate?: { name: string; attemptId: string }
  workerId: string
  teamId: string
  name: string
  status: string
  activeVersionId: string | null
  entrypoint: string
  compatibilityDate: string
  statusReason: string | null
  deployedAt: string | null
  /** Gradual deployment: weighted versions sharing traffic; null/absent in
   *  the single-active-version model. */
  trafficSplit?: { versionId: string; percentage: number }[] | null
}

export type GitDeploymentStatus =
  | 'QUEUED'
  | 'CLONING'
  | 'BUILDING'
  | 'UPLOADING'
  | 'DEPLOYING'
  | 'VERIFYING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'SUPERSEDED'
  | 'CANCELED'
  | 'SKIPPED'

export type GitInstallationStatus = 'ACTIVE' | 'SUSPENDED' | 'REMOVED'
export type GitInstallationAccountType = 'User' | 'Organization'

export interface GitInstallationInfo {
  installationId: string
  appId: string
  appSlug?: string | null
  appOwnerLogin?: string | null
  accountLogin: string
  accountType: GitInstallationAccountType
  status: GitInstallationStatus
  /** Legacy external secret reference; null for console-managed Apps. */
  privateKeySecretRef: string | null
  webhookSecretRef: string | null
  createdAt: string | null
  updatedAt: string | null
  bindings?: number
}

export interface GitHubAppInfo {
  appId: string
  slug: string | null
  ownerLogin: string | null
  ownerType: 'User' | 'Organization' | null
  credentialSource: 'MANIFEST' | 'CONNECTED' | 'LEGACY'
  status: 'ACTIVE' | 'REMOVED'
  hasPrivateKey: boolean
  hasWebhookSecret: boolean
  hasClientSecret: boolean
  clientId: string | null
  createdAt: string | null
  updatedAt: string | null
}

/** Repository host a binding/job uses. Absent on older planes means GitHub. */
export type GitProviderId = 'github' | 'gitlab' | 'gitea'

export type GitTargetType = 'worker' | 'app'

export interface GitTargetInfo {
  type: GitTargetType
  id: string
  name: string
}

/** Self-hosted forge (GitLab/Gitea) connection. Tokens are write-only. */
export interface GitConnectionInfo {
  connectionId: string
  provider: Exclude<GitProviderId, 'github'>
  displayName: string
  baseUrl: string
  tokenUsername: string | null
  hasAccessToken: true
  status: GitInstallationStatus
  webhookPath: string
  createdAt: string | null
  updatedAt: string | null
  bindings?: number
}

export interface GitConnectionCreateInput {
  provider: Exclude<GitProviderId, 'github'>
  displayName: string
  baseUrl: string
  accessToken: string
  tokenUsername?: string | null
  webhookSecret?: string
}

export interface GitConnectionPatchInput {
  displayName?: string
  status?: GitInstallationStatus
  accessToken?: string
  tokenUsername?: string | null
  rotateWebhookSecret?: true
}

export interface GitRepositoryBindingInfo {
  hasBuildEnvironment?: boolean
  bindingId: string
  provider?: GitProviderId
  /** GitHub bindings only; null for forge bindings. */
  installationId: string | null
  /** GitLab/Gitea bindings only. */
  connectionId?: string | null
  teamId: string
  cellId: string
  targetType?: GitTargetType
  target?: GitTargetInfo
  workerId: string | null
  workerName: string | null
  containerId?: string | null
  containerName?: string | null
  repositoryOwner: string
  repositoryName: string
  repository: string
  branch: string
  rootDirectory: string
  /** Repository-relative globs whose match deploys this service. */
  watchPaths?: string[]
  installCommand: string | null
  buildCommand: string | null
  status: 'ACTIVE' | 'DISABLED'
  createdAt: string | null
  updatedAt: string | null
  /** Newest deployment known for the bound repo/branch; gates redeploy. */
  latestDeploymentId?: string | null
  latestCommitSha?: string | null
}

/** Bounded, redacted build output recorded by the git runner. This is never
 * a complete log: the runner always emits `complete: false`, and may omit the
 * tail entirely when even an empty tail object would exceed its metadata cap. */
export interface GitDeploymentBuildLogTail {
  stdout?: string
  stderr?: string
  outputTruncated?: boolean
  complete?: false
  omitted?: 'too-large'
}

export interface GitDeploymentJobMetadata {
  buildLogTail?: GitDeploymentBuildLogTail
  [key: string]: unknown
}

export interface GitDeploymentJobInfo {
  deploymentId: string
  bindingId: string | null
  deliveryId: string
  provider?: GitProviderId
  installationId: string | null
  connectionId?: string | null
  teamId: string
  cellId: string
  workerId: string
  workerName: string
  repositoryOwner: string
  repositoryName: string
  repository: string
  branch: string
  ref: string
  commitSha: string
  beforeCommitSha: string | null
  actorLogin: string | null
  rootDirectory: string
  installCommand: string | null
  buildCommand: string | null
  status: GitDeploymentStatus
  errorCode: string | null
  errorMessage: string | null
  artifactDigest: string | null
  versionId: string | null
  planeRevision: number | null
  logRef: string | null
  metadata: GitDeploymentJobMetadata | null
  runnerId: string | null
  attemptCount: number
  supersededByDeploymentId: string | null
  leaseExpiresAt?: string | null
  heartbeatAt?: string | null
  cancelRequestedAt?: string | null
  createdAt: string | null
  claimedAt: string | null
  finishedAt: string | null
  updatedAt: string | null
}

export interface BindingInfo {
  name: string
  type: string
  resourceId: string
  permissionRead?: boolean
  permissionWrite?: boolean
}
export interface VersionInfo {
  [field: string]: unknown
  changeNote?: string
  createdById?: string
  rowId?: string
  isActive?: boolean
  versionId: string
  status: string
  createdAt: string
  bundleSha256?: string
  bindings?: BindingInfo[]
}

export interface D1DatabaseInfo {
  database_id: string
  team_id: string
  cluster_id: string
  name: string
  created_at: string
}

export interface R2MountTarget {
  type: 's3' | 'cloudflare-r2'
  bucket: string
  prefix?: string
  region?: string
  accountId?: string
  jurisdiction?: string
}
export interface R2BucketInfo {
  backend?: R2MountTarget | null
  backend_state?: 'pending' | 'ready' | 'failed' | 'detaching' | null
  last_probe?: string | null
  checked_at?: string | null
  shared_storage?: boolean
  public_access?: boolean
  domains?: string[]
  bucket_name: string
  bucket_id: string
  team_id: string
  cluster_id: string
  created_at: string
}

export interface KvNamespaceInfo {
  sharedStorage?: boolean
  namespaceId: string
  physicalId: string
  teamId: string
  clusterId: string
  title: string
  createdAt: string
}

export interface QueueInfo {
  http_pull: boolean
  http_max_retries: number
  http_dead_letter_queue: string | null
  queue_id: string
  team_id: string
  cluster_id: string
  name: string
  delivery_delay_seconds: number | null
  created_at: string
}

export interface WorkflowInfo {
  workflow_id: string
  worker_id: string
  team_id: string
  cluster_id: string
  name: string
  class_name: string
  created_at: string
}

export interface ServiceCatalog {
  d1: { databaseId: string; teamId: string; name: string; binding: Record<string, unknown> }[]
  r2: { bucketName: string; bucketId: string; teamId: string; binding: Record<string, unknown> }[]
  kv: {
    namespaceId: string
    title: string
    teamId: string
    binding: Record<string, unknown>
  }[]
  queues: {
    queueId: string
    name: string
    teamId: string
    deliveryDelaySeconds: number | null
    binding: Record<string, unknown>
  }[]
  workflows: {
    workflowId: string
    bindingName: string | null
    configEtag: string
    limitsSteps: number | null
    serviceWorkerId: string | null
    successRetentionMs: number | null
    errorRetentionMs: number | null
    concurrencyLimit: number | null
    workerId: string
    name: string
    className: string
    teamId: string
  }[]
  hyperdrive: {
    hyperdriveId: string
    teamId: string
    name: string
    origin: string
    caching: boolean
    binding: Record<string, unknown>
  }[]
}

export interface BrowserRunBindingInfo {
  name: string
  resourceId: string
}

export interface BrowserRunWorkerInfo {
  workerId: string
  teamId: string
  name: string
  compatibilityDate: string
  activeVersionId: string
  hostnames: string[]
  bindings: BrowserRunBindingInfo[]
}

export interface BrowserRunSupportInfo {
  status: 'supported' | 'unavailable' | 'unsupported'
  note: string
}

export interface BrowserRunOverview {
  cellId: string
  capability: boolean
  capabilitiesKnown: boolean
  engine: string
  bindingResourceId: string
  runnerName: string
  totals: { workers: number; bindings: number }
  workers: BrowserRunWorkerInfo[]
  support: {
    browserSessions: BrowserRunSupportInfo
    quickActions: BrowserRunSupportInfo
    runs: BrowserRunSupportInfo
    liveSessions: BrowserRunSupportInfo
  }
}

export interface BrowserRunListItem {
  id: string
  status: string
  action: string | null
  runner: string
  host: string | null
  input: { type: 'url'; url: string } | { type: 'html'; bytes: number } | null
  result: {
    contentType: string | null
    encoding: string | null
    bytes: number
    sha256?: string | null
    artifact?: boolean
  } | null
  error: string | null
  createdAt: string
  expiresAt: string | null
}

export interface BrowserRunQuickActionResult {
  ok?: boolean
  action?: string
  contentType?: string
  encoding?: string
  body?: string
  bodyBytes?: number
  bodySha256?: string
  bodyRef?: { kind?: string; opId?: string }
}

export interface WorkerMetricsInfo {
  workerId: string
  requests: number
  errors: number
  serverErrors: number
  exceptions: number
  requestBytes: number
  responseBytes: number
  inflight: number
  latency: { p50: number | null; p99: number | null }
}

export interface MetricsInfo {
  windowMs: number
  requests: number
  errors: number
  serverErrors: number
  exceptions: number
  requestBytes: number
  responseBytes: number
  inflight: number
  cpuMs: number | null
  coldStarts: number | null
  hibernatedTenants: number | null
  launches: { ready: number; failed: number } | null
  latency: { p50: number | null; p99: number | null }
  durationCount: number
  durationSumSeconds: number
  lastEventAt: string | null
  sampledAt: string | null
  sampleIntervalMs: number | null
  nextExpectedSampleAt: string | null
  source: 'runtime' | 'logs'
  note: string
  workers: WorkerMetricsInfo[]
}

export interface D1StatsInfo {
  databaseId: string
  ops: number
  pendingOps: number
  failedOps: number
  pendingMigrations: number
  sizeBytes: number | null
  pageCount: number | null
  tableCount: number | null
  tables: string[] | null
  indexCount: number | null
  sampledAt: string | null
  note: string
}

export interface R2StatsInfo {
  bucketName: string
  ops: number
  pendingOps: number
  failedOps: number
  classAOps: number
  classBOps: number
  objects: number | null
  sizeBytes: number | null
  truncated: boolean | null
  sampledAt: string | null
  stale: boolean | null
  pending: boolean
  error: string | null
  note: string
}

export interface QueueStatsInfo {
  queueId: string
  consumers: number
  producers: number
  backlog: number | null
  backlogBytes: number | null
  visible: number | null
  inFlight: number | null
  delayed: number | null
  oldestMessageAgeMs: number | null
  deadLetterDepth: number | null
  delivered: number | null
  sampledAt: string | null
  sampleIntervalMs: number | null
  nextExpectedSampleAt: string | null
  note: string
}

export interface WorkflowStatsInfo {
  runningInstances: number | null
  waitingInstances: number | null
  completedInstances: number | null
  erroredInstances: number | null
  workflow: string
  className: string
  ops: number
  pendingOps: number
  failedOps: number
  instances: number | null
  storageBytes: number | null
  truncated: boolean | null
  sampledAt: string | null
  note: string
}

export interface DoStatsInfo {
  className: string
  workers: number
  bindings: number
  instances: number | null
  activeInstances: number | null
  storageBytes: number | null
  truncated: boolean
  sampledAt: string | null
  note: string
}

export interface InstanceInfo {
  id: string
  bytes: number
  workerId: string
}

export interface InstanceListInfo {
  instances: InstanceInfo[]
  total: number
  storageBytes: number
  truncated: boolean
  sampledAt: string | null
  waiting: boolean
  note: string
}

export interface OpInfo {
  id: string
  seq: number
  kind: string
  status: string
  result?: unknown
  error?: string | null
  createdAt?: string | null
  expiresAt?: string | null
  databaseId?: string | null
  workerId?: string | null
  resourceKey?: string | null
}

export class ConsoleApiError extends Error {
  readonly serverMessage: string

  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly errorId?: string
  ) {
    super(errorId ? `${message} (errorId: ${errorId})` : message)
    this.serverMessage = message
  }
}

/** Unwrap `{data}` and turn the plane's typed envelope into an Error.
 *  Mutations carry a console-only custom header: the browser sends its
 *  session cookie automatically, so the server and the plane use this header
 *  as the CSRF proof.
 *
 *  A 403 `OF_STEP_UP_REQUIRED` opens the shared "Confirm it's you" dialog
 *  (useStepUp); once the operator confirms, the request is retried once,
 *  carrying the single-use step-up token for an `always` action. Cancelling
 *  rejects with `OF_STEP_UP_CANCELLED`. A challenge with no methods (this
 *  credential cannot step up) is thrown as it came. */
export async function consoleApi<T>(
  path: string,
  options: Record<string, unknown> = {}
): Promise<T> {
  try {
    return await consoleApiOnce<T>(path, options)
  } catch (error) {
    if (!(error instanceof StepUpChallengeError) || !error.challenge.methods.length) throw error
    const confirmation = await requestStepUp(error.challenge)
    if (!confirmation)
      throw new ConsoleApiError(
        403,
        `Not confirmed: ${error.challenge.label} was cancelled.`,
        STEP_UP_CANCELLED_CODE
      )
    const headers = new Headers(options.headers as HeadersInit | undefined)
    if (confirmation.stepUpToken) headers.set(STEP_UP_HEADER, confirmation.stepUpToken)
    return consoleApiOnce<T>(path, { ...options, headers })
  }
}

/** `fetch` for the few calls that cannot go through `consoleApi` (raw
 *  upload bodies): the same step-up handling. A 403 `OF_STEP_UP_REQUIRED`
 *  opens the "Confirm it's you" dialog and the request is sent once more
 *  (the body must be replayable: bytes or a string); cancelling rejects with
 *  `OF_STEP_UP_CANCELLED`. Any other response is returned as it came. */
export async function stepUpFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(input, init)
  if (res.status !== 403) return res
  let challenge: ReturnType<typeof parseStepUpChallenge> = null
  try {
    const body = (await res.clone().json()) as { error?: unknown }
    challenge = parseStepUpChallenge(body?.error)
  } catch {
    /* not a JSON envelope */
  }
  if (!challenge || !challenge.methods.length) return res
  const confirmation = await requestStepUp(challenge)
  if (!confirmation)
    throw new ConsoleApiError(
      403,
      `Not confirmed: ${challenge.label} was cancelled.`,
      STEP_UP_CANCELLED_CODE
    )
  const headers = new Headers(init.headers)
  if (confirmation.stepUpToken) headers.set(STEP_UP_HEADER, confirmation.stepUpToken)
  return fetch(input, { ...init, headers })
}

/** File name from a `content-disposition: attachment; filename="…"` header. */
export function attachmentFileName(header: string | null): string | null {
  const name = header?.match(/filename="([^"]+)"/)?.[1] ?? header?.match(/filename=([^;\s]+)/)?.[1]
  return name && !/[\\/]/.test(name) ? name : null
}

/** Save a protected GET (audit export, backup archive) as a file. A plain
 *  `<a href download>` cannot carry the step-up token, so once the grace
 *  window lapses (or under `always`) the browser would save the 403 envelope
 *  instead of asking. This goes through `stepUpFetch`, so the "Confirm it's
 *  you" dialog opens, and saves the body under the plane's file name. A
 *  non-2xx answer rejects with the plane's error message. */
export async function stepUpDownload(path: string, fallbackName: string): Promise<void> {
  const res = await stepUpFetch(path)
  if (!res.ok) {
    let message = `download failed: HTTP ${res.status}`
    let code: string | undefined
    try {
      const body = (await res.json()) as { error?: { message?: string; code?: string } }
      if (body?.error?.message) message = body.error.message
      code = body?.error?.code
    } catch {
      /* not a JSON envelope */
    }
    throw new ConsoleApiError(res.status, message, code)
  }
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = attachmentFileName(res.headers.get('content-disposition')) ?? fallbackName
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** A 403 `OF_STEP_UP_REQUIRED` with its challenge. */
export class StepUpChallengeError extends ConsoleApiError {
  constructor(
    message: string,
    readonly challenge: NonNullable<ReturnType<typeof parseStepUpChallenge>>
  ) {
    super(403, message, 'OF_STEP_UP_REQUIRED')
  }
}

// Polling must never open a step-up dialog. The explicit Verify button
// still uses consoleApi and can prompt for confirmation.
export function verifyDnsInBackground(path: string, signal: AbortSignal) {
  return consoleApiOnce<{ status: string; revision: number | null }>(path, {
    method: 'POST',
    signal,
    timeout: 10000,
    retry: 0,
  })
}

async function consoleApiOnce<T>(path: string, options: Record<string, unknown>): Promise<T> {
  const method = String(options.method ?? 'GET').toUpperCase()
  const headers = new Headers(options.headers as HeadersInit | undefined)
  if (method !== 'GET' && method !== 'HEAD') headers.set('x-openflare-console-request', '1')
  try {
    const response = await $fetch<{ data: T }>(path, { ...options, headers })
    return response.data
  } catch (error) {
    const e = error as {
      statusCode?: number
      data?: { error?: { message?: string; code?: string; errorId?: string }; errorId?: string }
    }
    const code = e.data?.error?.code
    const message = e.data?.error?.message ?? 'request failed'
    // The console session ended (signed out elsewhere, revoked, expired):
    // go back to the sign-in page instead of rendering a broken view.
    if (e.statusCode === 401 && SESSION_ENDED_CODES.has(code ?? '')) redirectToSignIn()
    // Signed in with the password only: finish on the sign-in page.
    if (e.statusCode === 403 && code === SECOND_FACTOR_REQUIRED_CODE) redirectToSignIn()
    // The policy requires a second factor this principal has not set up:
    // only the security settings work until it is enrolled.
    if (e.statusCode === 403 && code === ENROLLMENT_REQUIRED_CODE) redirectToEnrollment()
    if (e.statusCode === 403) {
      const challenge = parseStepUpChallenge(e.data?.error)
      if (challenge) throw new StepUpChallengeError(message, challenge)
    }
    throw new ConsoleApiError(
      e.statusCode ?? 0,
      message,
      code,
      e.data?.errorId ?? e.data?.error?.errorId
    )
  }
}

/** Send the browser to the security settings, where a second factor is set
 *  up, unless it is already there. */
function redirectToEnrollment() {
  if (typeof window === 'undefined') return
  const { pathname } = window.location
  if (pathname === '/settings' || pathname === '/settings/') return
  if (pathname === '/sign-in' || pathname === '/sign-in/') return
  window.location.assign('/settings#security')
}

export function useCellSelection() {
  const cellId = useCookie<string | null>('openflare-cell', {
    sameSite: 'lax',
    default: () => null,
  })
  const cells = useState<CellInfo[]>('openflare-cells', () => [])
  const pending = useState('openflare-cells-pending', () => false)
  const error = useState<string | null>('openflare-cells-error', () => null)
  const activeRequests = useState('openflare-cells-active-requests', () => 0)

  async function refresh() {
    activeRequests.value += 1
    pending.value = true
    error.value = null
    try {
      const data = await consoleApi<{ cells: CellInfo[] }>('/api/v1/cells')
      cells.value = data.cells
      error.value = null
      if (!cellId.value || !data.cells.some((c) => c.cellId === cellId.value)) {
        cellId.value = data.cells[0]?.cellId ?? null
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      activeRequests.value -= 1
      pending.value = activeRequests.value > 0
    }
  }

  const activeCell = computed(() => cellId.value ?? cells.value[0]?.cellId ?? '')
  return { cellId, activeCell, cells, pending, error, refresh }
}

/** Capabilities the active cell reported; `has(key)` is true only for an
 *  explicit `true`. Opt-in features (containers) are shown only then: a
 *  cell that has not reported capabilities does not count as enabled. */
export function useCellCapabilities() {
  const { activeCell, cells, pending, error, refresh } = useCellSelection()
  const caps = computed(
    () => cells.value.find((c) => c.cellId === activeCell.value)?.capabilities ?? null
  )
  return { caps, pending, error, refresh, has: (key: string) => caps.value?.[key] === true }
}

/** The op was accepted but polling it failed until the wait deadline, so
 *  its outcome is unknown. Carries the op id so callers can surface a
 *  "submitted — do not resend" state instead of discarding the only
 *  confirmation handle and inviting a duplicate non-idempotent retry. */
export class OpOutcomeUnknownError extends Error {
  constructor(
    readonly cellId: string,
    readonly opId: string,
    readonly pollError?: unknown
  ) {
    super(`operation submitted but its outcome is unknown (op ${opId}) — do not resend`)
    this.name = 'OpOutcomeUnknownError'
  }
}

/** Transient poll failures are worth retrying until the deadline: the poll
 *  is a read-only GET, and one plane 500 or network blip after the submit
 *  was accepted must not destroy the op id. A 404 is not retried but is
 *  still outcome-unknown (the op may have been reaped); auth and other
 *  client errors propagate unchanged. */
function isTransientOpPollError(error: unknown): boolean {
  if (error instanceof ConsoleApiError)
    return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500
  return true
}

interface WaitForOpDeps {
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/** Poll a management op to a terminal state (for D1/R2/KV/workflow data ops).
 *  Returns the op while still PENDING once `timeoutMs` elapses; throws
 *  {@link OpOutcomeUnknownError} when polls keep failing past the deadline
 *  (or the op is gone), so the submitter keeps the op id. */
export async function waitForOp(
  cellId: string,
  opId: string,
  timeoutMs = 15_000,
  deps: WaitForOpDeps = {}
): Promise<OpInfo> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const started = now()
  for (;;) {
    try {
      const found = await consoleApi<{ channel: string; op: OpInfo }>(
        `/api/v1/cells/${encodeURIComponent(cellId)}/ops/${encodeURIComponent(opId)}?waitMs=500`
      )
      if (found.op.status !== 'PENDING') return found.op
      if (now() - started > timeoutMs) return found.op
    } catch (error) {
      if (error instanceof ConsoleApiError && error.status === 404)
        throw new OpOutcomeUnknownError(cellId, opId, error)
      if (!isTransientOpPollError(error)) throw error
      if (now() - started > timeoutMs) throw new OpOutcomeUnknownError(cellId, opId, error)
    }
    await sleep(250)
  }
}

/* ---------- in-panel platform update ----------
 * These endpoints are served by the console server and forwarded to the
 * internal updater sidecar. They are not plane management APIs.
 */
export type UpdateJobStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED'

export interface UpdateJob {
  id: string
  targetVersion: string
  status: UpdateJobStatus
  step: string
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
  kind?: 'update' | 'edge-mode' | 'scale-zero'
  edgeModeTarget?: 'proxied' | 'dns-only' | null
  scaleZeroTarget?: boolean | null
  log: string[]
}

export interface UpdateReleaseNotesVersion {
  version: string
  title: string | null
  entries: string[]
}

export interface UpdateReleaseNotes {
  state: 'ok' | 'unavailable'
  currentVersion: string
  targetVersion: string
  versions: UpdateReleaseNotesVersion[]
  error: string | null
}

export type AdvisorySeverity = 'info' | 'low' | 'medium' | 'high' | 'critical'
export type AdvisoryAnnounce = 'none' | 'banner' | 'modal'

/** One release advisory as evaluated by the plane for this installation. */
export interface SystemAdvisory {
  id: string
  title: string
  summary: string
  severity: AdvisorySeverity
  announce: AdvisoryAnnounce
  affects: string
  digests: string[]
  fixedIn: string | null
  remediation: string | null
  url: string | null
  publishedAt: string | null
  matchedBy: 'version' | 'digest' | 'version+digest'
  dismissed: boolean
}

export interface AdvisoryFeedSummary {
  status: 'ok' | 'unavailable'
  error: string | null
  feed: {
    revision: number
    issuedAt: string
    expiresAt: string
    fetchedAt: string
    keyId: string
  } | null
}

export interface SystemAdvisories extends AdvisoryFeedSummary {
  installedVersion: string | null
  installedDigests: string[]
  advisories: SystemAdvisory[]
}

export interface UpdateStatus {
  enabled: boolean
  mode: string
  registry: string
  currentVersion: string | null
  currentVersionSource: string
  currentVersionValid: boolean
  latestVersion: string | null
  updateAvailable: boolean
  releaseNotes?: UpdateReleaseNotes | null
  advisoryFeed?: AdvisoryFeedSummary | null
  advisories?: SystemAdvisory[]
  incompleteVersion: string | null
  checkedAt: string | null
  support: { supported: boolean; reason: string | null }
  edgeMode?: { mode: string | null; baseDomain: string | null; available: boolean } | null
  scaleZero?: {
    enabled: boolean | null
    configured: '0' | '1' | null
    idleMs: number | null
    source: string
    available: boolean
    error: string | null
  } | null
  updateChannel?: {
    channel: 'stable' | 'rc'
    configured: 'stable' | 'rc' | null
    source: string
    available: boolean
    error: string | null
  } | null
  job: Omit<UpdateJob, 'log'> | null
}

export interface UpdateCheck {
  currentVersion: string | null
  latestVersion: string | null
  updateAvailable: boolean
  releaseNotes?: UpdateReleaseNotes | null
  advisoryFeed?: AdvisoryFeedSummary | null
  advisories?: SystemAdvisory[]
  incompleteVersion: string | null
  evidenceGate?: string
  checkedAt?: string
}

export function apiSystemAdvisories() {
  return consoleApi<SystemAdvisories>('/api/v1/system/advisories')
}

export function apiDismissAdvisory(advisoryId: string) {
  return consoleApi<{ advisoryId: string; dismissed: boolean }>(
    `/api/v1/system/advisories/${encodeURIComponent(advisoryId)}/dismiss`,
    { method: 'POST' }
  )
}

export function apiRestoreAdvisory(advisoryId: string) {
  return consoleApi<{ advisoryId: string; dismissed: boolean }>(
    `/api/v1/system/advisories/${encodeURIComponent(advisoryId)}/dismiss`,
    { method: 'DELETE' }
  )
}

export function apiUpdateStatus() {
  return consoleApi<UpdateStatus>('/api/update/status')
}

export function apiUpdateCheck() {
  return consoleApi<UpdateCheck>('/api/update/check', { method: 'POST' })
}

export function apiStartUpdate(targetVersion: string) {
  return consoleApi<{ job: UpdateJob }>('/api/update/start', {
    method: 'POST',
    body: { targetVersion, confirmTarget: targetVersion },
  })
}

export function apiUpdateJob(jobId: string) {
  return consoleApi<{ job: UpdateJob }>(`/api/update/jobs/${encodeURIComponent(jobId)}`)
}

export function apiSwitchEdgeMode(mode: 'proxied' | 'dns-only') {
  return consoleApi<{ job: UpdateJob }>('/api/update/edge-mode', {
    method: 'POST',
    body: { mode, confirmMode: mode },
  })
}

export function apiSwitchScaleZero(enabled: boolean) {
  return consoleApi<{ job: UpdateJob }>('/api/update/scale-zero', {
    method: 'POST',
    body: { enabled, confirmEnabled: enabled },
  })
}

export function apiSwitchUpdateChannel(channel: 'stable' | 'rc') {
  return consoleApi<{ updateChannel: NonNullable<UpdateStatus['updateChannel']>; notice: string }>(
    '/api/update/channel',
    {
      method: 'POST',
      body: { channel, confirmChannel: channel },
    }
  )
}

/* ---------- typed mutation helpers ----------
 * One helper per plane mutation the console drives. They exist so pages
 * never hand-assemble paths or bodies, and so the e2e tests exercise the
 * exact same code path the buttons do.
 */

const enc = encodeURIComponent

const workerGitDeployPath = (cell: string, teamId: string, name: string) =>
  `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/workers/${enc(name)}/git-deploy`

export interface GitBindingInput {
  /** Omitted means GitHub. */
  provider?: GitProviderId
  installationId?: string | null
  connectionId?: string | null
  /** Console-facing `owner/repo` form accepted by the plane. */
  repository: string
  branch: string
  rootDirectory: string
  watchPaths?: string[]
  installCommand?: string | null
  buildCommand?: string | null
  status?: 'ACTIVE' | 'DISABLED'
}

export function apiGitConnections() {
  return consoleApi<{ connections: GitConnectionInfo[] }>('/api/v1/git-deploy/connections')
}

export function apiCreateGitConnection(input: GitConnectionCreateInput) {
  return consoleApi<{ connection: GitConnectionInfo; webhookSecret?: string }>(
    '/api/v1/git-deploy/connections',
    { method: 'POST', body: input }
  )
}

export function apiGitConnection(connectionId: string) {
  return consoleApi<{ connection: GitConnectionInfo }>(
    `/api/v1/git-deploy/connections/${enc(connectionId)}`
  )
}

export function apiPatchGitConnection(connectionId: string, input: GitConnectionPatchInput) {
  return consoleApi<{ connection: GitConnectionInfo; webhookSecret?: string }>(
    `/api/v1/git-deploy/connections/${enc(connectionId)}`,
    { method: 'PATCH', body: input }
  )
}

export function apiGitInstallations() {
  return consoleApi<{ installations: GitInstallationInfo[] }>('/api/v1/git-deploy/installations')
}

export function apiGitHubApps() {
  return consoleApi<{ apps: GitHubAppInfo[] }>('/api/v1/git-deploy/github-app')
}

export interface GitHubAppManifestStart {
  ownerType: 'User' | 'Organization'
  organization?: string | null
}

export interface GitHubAppManifestTarget {
  actionUrl: string
  fields: { manifest: string; state: string }
}

export function apiStartGitHubAppManifest(input: GitHubAppManifestStart) {
  return consoleApi<GitHubAppManifestTarget>('/api/v1/git-deploy/github-app/manifest', {
    method: 'POST',
    body: input,
  })
}

export interface GitHubAppConnectInput {
  appId: string
  privateKeyPem: string
  webhookSecret: string
  clientId?: string
  clientSecret?: string
}

export function apiConnectGitHubApp(input: GitHubAppConnectInput) {
  return consoleApi<{ app: GitHubAppInfo }>('/api/v1/git-deploy/github-app/connect', {
    method: 'POST',
    body: input,
  })
}

export function apiRotateGitHubAppKey(appId: string, privateKeyPem: string) {
  return consoleApi<{ app: GitHubAppInfo }>(`/api/v1/git-deploy/github-app/${enc(appId)}/key`, {
    method: 'PUT',
    body: { privateKeyPem },
  })
}

export function apiStartGitHubAppInstall(appId: string) {
  return consoleApi<{ url: string }>('/api/v1/git-deploy/github-app/installations/start', {
    method: 'POST',
    body: { appId },
  })
}

export interface GitInstallationInput {
  appId: string
  accountLogin: string
  accountType: GitInstallationAccountType
  status?: GitInstallationStatus
  privateKeySecretRef?: string | null
  webhookSecretRef?: string | null
}

/** Register or replace an installation. The numeric id is path-only because
 *  the plane's strict body schema accepts no installationId field. */
export function apiPutGitInstallation(installationId: string, input: GitInstallationInput) {
  return consoleApi<{ installation: GitInstallationInfo }>(
    `/api/v1/git-deploy/installations/${enc(installationId)}`,
    { method: 'PUT', body: input }
  )
}

export function apiGitBinding(cell: string, teamId: string, name: string) {
  return consoleApi<{ binding: GitRepositoryBindingInfo }>(
    `${workerGitDeployPath(cell, teamId, name)}/binding`
  )
}

export function apiPutGitBinding(
  cell: string,
  teamId: string,
  name: string,
  input: GitBindingInput
) {
  return consoleApi<{ binding: GitRepositoryBindingInfo }>(
    `${workerGitDeployPath(cell, teamId, name)}/binding`,
    { method: 'PUT', body: input }
  )
}

export function apiGitDeploymentJobs(
  cell: string,
  teamId: string,
  name: string,
  limit = 20,
  filter: { commit?: string; before?: string } = {}
) {
  const query = new URLSearchParams({ limit: String(limit) })
  if (filter.commit) query.set('commit', filter.commit)
  if (filter.before) query.set('before', filter.before)
  return consoleApi<{ jobs: GitDeploymentJobInfo[]; nextCursor?: string | null }>(
    `${workerGitDeployPath(cell, teamId, name)}/jobs?${query}`
  )
}

export type GitDeploymentCancelOutcome = 'CANCELED' | 'CANCEL_REQUESTED'

/** Operator redeploy of the newest commit known for the worker's binding.
 *  201 with the queued job; typed 409/404 surface through ConsoleApiError. */
export function apiGitRedeploy(cell: string, teamId: string, name: string) {
  return consoleApi<{ job: GitDeploymentJobInfo; supersededDeploymentIds: string[] }>(
    `${workerGitDeployPath(cell, teamId, name)}/redeploy`,
    { method: 'POST', body: {} }
  )
}

/** Operator cancel: 200 CANCELED for queued jobs, 202 CANCEL_REQUESTED for
 *  executing ones, typed 409 once the job is terminal. */
export function apiGitCancelDeploymentJob(
  cell: string,
  teamId: string,
  name: string,
  jobId: string
) {
  return consoleApi<{ outcome: GitDeploymentCancelOutcome; job: GitDeploymentJobInfo }>(
    `${workerGitDeployPath(cell, teamId, name)}/jobs/${enc(jobId)}/cancel`,
    { method: 'POST', body: {} }
  )
}

const appGitDeployPath = (cell: string, teamId: string, name: string) =>
  `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/containers/${enc(name)}/git-deploy`

const appGitDiscoveryPath = (cell: string, teamId: string) =>
  `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/containers/git-deploy`

export function apiAppGitInstallations(cell: string, teamId: string) {
  return consoleApi<{ installations: AppGitSourceInstallation[]; nextPage?: number | null }>(
    `${appGitDiscoveryPath(cell, teamId)}/installations`
  )
}

export function apiAppGitBinding(cell: string, teamId: string, name: string) {
  return consoleApi<{ binding: AppGitBindingInfo }>(
    `${appGitDeployPath(cell, teamId, name)}/binding`
  )
}

export function apiPutAppGitBinding(
  cell: string,
  teamId: string,
  name: string,
  input: AppGitBindingPayload
) {
  return consoleApi<{ binding: AppGitBindingInfo }>(
    `${appGitDeployPath(cell, teamId, name)}/binding`,
    { method: 'PUT', body: input }
  )
}

export function apiDeleteAppGitBinding(cell: string, teamId: string, name: string) {
  return consoleApi<{ binding: AppGitBindingInfo }>(
    `${appGitDeployPath(cell, teamId, name)}/binding`,
    { method: 'DELETE' }
  )
}

export function apiAppGitRedeploy(cell: string, teamId: string, name: string) {
  return consoleApi<{ job: AppGitSourceJobInfo; supersededDeploymentIds: string[] }>(
    `${appGitDeployPath(cell, teamId, name)}/redeploy`,
    { method: 'POST', body: {} }
  )
}

/** Per-request deploy hook for a Worker (see utils/deployHook). */
export function apiWorkerDeployHook(
  cell: string,
  teamId: string,
  name: string,
  params: DeployHookParams
) {
  return consoleApi<DeployHookResult>(deployHookPath('worker', cell, teamId, name, params), {
    method: 'POST',
    body: {},
  })
}

/** Per-request deploy hook for a standalone container app. */
export function apiAppDeployHook(
  cell: string,
  teamId: string,
  name: string,
  params: DeployHookParams
) {
  return consoleApi<DeployHookResult>(deployHookPath('container', cell, teamId, name, params), {
    method: 'POST',
    body: {},
  })
}

function deployHooksPath(kind: DeployHookKind, cell: string, teamId: string, name: string) {
  const segment = kind === 'worker' ? 'workers' : 'containers'
  return `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/${segment}/${enc(name)}/deploy-hooks`
}

/** List secret-URL hook tokens for one target (metadata only, master-only). */
export function apiListDeployHooks(
  kind: DeployHookKind,
  cell: string,
  teamId: string,
  name: string
) {
  return consoleApi<{ hooks: DeployHookTokenInfo[] }>(deployHooksPath(kind, cell, teamId, name))
}

/** Mint a secret-URL hook token. The response carries the plaintext secret
 * exactly once; the plane stores only its hash. */
export function apiCreateDeployHook(
  kind: DeployHookKind,
  cell: string,
  teamId: string,
  name: string,
  label: string
) {
  return consoleApi<CreatedDeployHookToken>(deployHooksPath(kind, cell, teamId, name), {
    method: 'POST',
    body: { label },
  })
}

/** Revoke a hook token; its secret URL stops working immediately. */
export function apiRevokeDeployHook(
  kind: DeployHookKind,
  cell: string,
  teamId: string,
  name: string,
  hookId: string
) {
  return consoleApi<{ revoked: boolean }>(
    `${deployHooksPath(kind, cell, teamId, name)}/${enc(hookId)}`,
    { method: 'DELETE' }
  )
}

export interface DeploySourceInput {
  changeNote?: string
  mainModule?: string
  baseVersionId?: string | null
  modules: (
    | { name: string; type?: 'esModule' | 'commonJs' | 'json' | 'text'; text: string }
    | { name: string; type: 'data' | 'wasm'; dataBase64: string }
  )[]
  compatibilityDate?: string
  compatibilityFlags?: string[]
  jsonVars?: Record<string, unknown>
  vars?: Record<string, string>
  bindings?: Record<string, unknown>[]
  crons?: { scheduleId: string; expression: string }[]
  quotas?: Record<string, unknown> | null
  queueConsumers?: Record<string, unknown>[]
  tailConsumers?: string[]
  streamingTailConsumers?: string[]
  containers?: ContainerDeclaration[]
  observability?: Record<string, unknown> | null
  cache?: Record<string, unknown> | null
  versionMetadata?: string | null
  tag?: string
  activate?: boolean
  publish?: boolean
}

export interface GitCatalogRepository {
  id: number
  name: string
  defaultBranch: string
}
export interface GitBranchTip {
  name: string
  sha: string
}
export interface GitSource {
  repository: string
  branch: string
  commitSha: string
}
export interface GitBuildVariable {
  name: string
  secret: boolean
  value?: string
}
/** Sealed per-app (container) build environment as the plane serves it:
 *  secret entries carry only `{name, secret: true}` — their values are
 *  write-only and never returned — and `revision` is the `If-Match` value
 *  the next write must send. */
export interface ContainerBuildEnvironmentInfo {
  revision: string
  variables: GitBuildVariable[]
}
export type GitPreviewStatus =
  | 'AWAITING_APPROVAL'
  | 'QUOTA_BLOCKED'
  | 'BLOCKED'
  | 'ACTIVE'
  | 'IDLE_STOPPED'
  | 'TEARDOWN_PENDING'
  | 'CLOSED'
  | 'EXPIRED'
  | 'DELETED'
  | 'ORPHANED'
export interface GitPreviewSettingsInfo {
  enabled: boolean
  ttlSeconds: number
  approvalLabel: string | null
  accessMode: 'TOKEN' | 'PUBLIC'
  allowResourceBindings: boolean
  environment: GitBuildVariable[]
  previewDomain: string | null
}
/** Preview settings of a git-bound standalone app. The Console edits the
 *  opt-in, TTL and variables; the remaining cost controls stay server-side
 *  because writes are partial. */
export interface AppPreviewSettingsInfo {
  enabled: boolean
  ttlSeconds: number
  idleStopAfterSeconds: number | null
  approvalLabel: string | null
  accessMode: 'TOKEN' | 'PUBLIC'
  instancePreset: 'lite' | 'basic'
  portName: string | null
  volumeMode: 'NONE' | 'EPHEMERAL'
  ephemeralVolumeSizeGb: number
  environment: GitBuildVariable[]
  previewDomain: string | null
}
export interface GitPreviewInfo {
  previewId: string
  bindingId: string | null
  targetType: GitTargetType
  baseWorkerId: string | null
  baseContainerId: string | null
  baseContainerName: string | null
  previewContainerId: string | null
  previewContainerName: string | null
  portName: string | null
  teamId: string
  cellId: string
  provider: string
  prNumber: number
  isFork: boolean
  headBranch: string | null
  headSha: string
  approvedSha: string | null
  workerName: string | null
  hostname: string
  url: string
  accessMode: 'TOKEN' | 'PUBLIC'
  status: GitPreviewStatus
  statusReason: string | null
  lastDeploymentId: string | null
  expiresAt: string | null
  createdAt: string | null
  updatedAt: string | null
  closedAt: string | null
}
export interface VersionPreviewInfo {
  previewId: string
  teamId: string
  cellId: string
  baseWorkerId: string
  baseWorkerName: string
  versionId: string
  previewWorkerId: string
  previewWorkerName: string
  previewVersionId: string
  hostname: string
  url: string
  accessMode: 'TOKEN' | 'PUBLIC'
  status: 'ACTIVE' | 'TEARDOWN_PENDING' | 'DELETED' | 'EXPIRED' | 'ORPHANED'
  statusReason: string | null
  expiresAt: string | null
  createdAt: string | null
  updatedAt: string | null
  closedAt: string | null
}
export interface GitImportInput {
  buildEnvironment?: GitBuildVariable[]
  installationId: string
  repositoryOwner: string
  repositoryName: string
  branch: string
  commitSha: string
  rootDirectory: string
  installCommand?: string
  buildCommand?: string
}

export function apiGetBrowserRun(cell: string) {
  return consoleApi<BrowserRunOverview>(`/api/v1/cells/${enc(cell)}/browser-run`)
}

export function apiSetBrowserBinding(
  cell: string,
  teamId: string,
  name: string,
  input: { action: 'upsert' | 'remove'; name?: string; activate?: boolean; publish?: boolean }
) {
  return consoleApi<{
    created: boolean
    activated: boolean
    revision: number | null
    changed: boolean
    browserBinding: { name: string; type: 'BROWSER'; resourceId: string } | null
  }>(`/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/workers/${enc(name)}/browser-binding`, {
    method: 'POST',
    body: input,
  })
}

export function apiProvisionBrowserRunRunner(cell: string, teamId: string) {
  return consoleApi<{ workerId: string; host: string; versionId: string; revision: number | null }>(
    `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/browser-run/runner`,
    { method: 'POST', body: {} }
  )
}

export function apiListBrowserRuns(cell: string, teamId: string) {
  return consoleApi<{ scope: string; runs: BrowserRunListItem[] }>(
    `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/browser-run/runs`
  )
}

export async function apiDownloadBrowserRunArtifact(
  cell: string,
  teamId: string,
  opId: string
): Promise<Blob> {
  return await $fetch<Blob>(
    `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/browser-run/runs/${enc(opId)}/artifact`,
    { responseType: 'blob' }
  )
}

export function apiRunBrowserQuickAction(
  cell: string,
  teamId: string,
  action: 'content' | 'screenshot' | 'pdf',
  input: Record<string, unknown>
) {
  return consoleApi<{ opId: string; channel: 'cell'; action: string; runner: string }>(
    `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/browser-run/quick-actions/${enc(action)}`,
    { method: 'POST', body: { input } }
  )
}

export function apiCreateWorker(
  cell: string,
  teamId: string,
  name: string,
  creationKey?: string,
  git?: GitImportInput,
  template?: string
) {
  return consoleApi<{ worker: WorkerInfo; gitDeploymentId?: string }>(
    `/api/v1/cells/${enc(cell)}/workers`,
    {
      method: 'POST',
      body: { teamId, name, creationKey, git, template },
    }
  )
}

export function apiDeployTemplate(cell: string, teamId: string, name: string, attemptId: string) {
  return consoleApi<{ versionId: string; revision: number }>(
    `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/workers/${enc(name)}/template-deployment`,
    { method: 'POST', body: { attemptId } }
  )
}

export function apiDeleteWorker(cell: string, teamId: string, name: string) {
  return consoleApi(`/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/workers/${enc(name)}`, {
    method: 'DELETE',
  })
}

export function apiDeploySource(
  cell: string,
  teamId: string,
  name: string,
  input: DeploySourceInput
) {
  return consoleApi<{ revision: number | null; activated: boolean }>(
    `/api/v1/cells/${enc(cell)}/teams/${enc(teamId)}/workers/${enc(name)}/deploy-source`,
    { method: 'POST', body: input }
  )
}

export function apiCreateD1(cell: string, teamId: string, name: string) {
  return consoleApi<{ database: D1DatabaseInfo }>(`/api/v1/cells/${enc(cell)}/d1/databases`, {
    method: 'POST',
    body: { teamId, name },
  })
}

export function apiRenameD1(cell: string, databaseId: string, name: string) {
  return consoleApi<{ database: D1DatabaseInfo }>(
    `/api/v1/cells/${enc(cell)}/d1/databases/${enc(databaseId)}`,
    {
      method: 'PATCH',
      body: { name },
    }
  )
}

export function apiDeleteD1(cell: string, databaseId: string) {
  return consoleApi(`/api/v1/cells/${enc(cell)}/d1/databases/${enc(databaseId)}`, {
    method: 'DELETE',
  })
}

export function apiD1Query(
  cell: string,
  databaseId: string,
  sql: string,
  params: unknown[] = [],
  idempotencyKey?: string
) {
  return consoleApi<{ op: OpInfo }>(
    `/api/v1/cells/${enc(cell)}/d1/databases/${enc(databaseId)}/query`,
    {
      method: 'POST',
      body: { sql, params, ...(idempotencyKey ? { idempotencyKey } : {}) },
    }
  )
}

export function apiCreateKv(cell: string, teamId: string, title: string) {
  return consoleApi<{ namespace: KvNamespaceInfo }>(`/api/v1/cells/${enc(cell)}/kv/namespaces`, {
    method: 'POST',
    body: { teamId, title },
  })
}

export interface ResourceDeleteResponse {
  deleted?: boolean
  opId?: string
  status?: string
  statusUrl?: string
}

export function apiDeleteKv(cell: string, namespaceId: string) {
  return consoleApi<ResourceDeleteResponse>(
    `/api/v1/cells/${enc(cell)}/kv/namespaces/${enc(namespaceId)}`,
    {
      method: 'DELETE',
    }
  )
}

export function apiCreateR2(
  cell: string,
  teamId: string,
  name: string,
  backend?: R2MountTarget & { credentials: { accessKeyId: string; secretAccessKey: string } }
) {
  return consoleApi<{ bucket: R2BucketInfo }>(`/api/v1/cells/${enc(cell)}/r2/buckets`, {
    method: 'POST',
    body: { teamId, bucketName: name, backend },
  })
}

export function apiDeleteR2(cell: string, bucketName: string) {
  return consoleApi<ResourceDeleteResponse>(
    `/api/v1/cells/${enc(cell)}/r2/buckets/${enc(bucketName)}`,
    {
      method: 'DELETE',
    }
  )
}

export function apiCreateQueue(cell: string, teamId: string, name: string) {
  return consoleApi<{ queue: QueueInfo }>(`/api/v1/cells/${enc(cell)}/queues`, {
    method: 'POST',
    body: { teamId, name },
  })
}

export function apiDeleteQueue(cell: string, queueId: string) {
  return consoleApi(`/api/v1/cells/${enc(cell)}/queues/${enc(queueId)}`, { method: 'DELETE' })
}

export function apiCreateHyperdrive(
  cell: string,
  teamId: string,
  name: string,
  origin: string,
  credentials: { user: string; password: string },
  caching = true
) {
  return consoleApi<{ hyperdrive: unknown }>(`/api/v1/cells/${enc(cell)}/hyperdrive`, {
    method: 'POST',
    body: { teamId, name, origin, credentials, caching },
  })
}

/** Replace the whole connection target — origin and the credentials that
 *  were embedded in the connection URL — in one write. */
export function apiUpdateHyperdriveConnection(
  cell: string,
  hyperdriveId: string,
  connection: { origin: string; user: string; password: string }
) {
  return consoleApi<{ hyperdrive: unknown }>(
    `/api/v1/cells/${enc(cell)}/hyperdrive/${enc(hyperdriveId)}/connection`,
    { method: 'PUT', body: connection }
  )
}

export function apiHyperdriveBinding(cell: string, hyperdriveId: string) {
  return consoleApi<{ binding: { type: 'HYPERDRIVE'; resourceId: string } }>(
    `/api/v1/cells/${enc(cell)}/hyperdrive/${enc(hyperdriveId)}/binding`
  )
}

export function apiDeleteHyperdrive(cell: string, hyperdriveId: string) {
  return consoleApi(`/api/v1/cells/${enc(cell)}/hyperdrive/${enc(hyperdriveId)}`, {
    method: 'DELETE',
  })
}

export interface TeamInfo {
  teamId: string
  name: string
  plan?: string | null
  workers?: number
  quotas?: {
    requestsMonth?: number | null
    cpuMsMonth?: number | null
    workersMax?: number | null
    previewsMax?: number | null
    appPreviewsMax?: number | null
    uploadStorageBytes?: number | null
    buildConcurrency?: number | null
    buildsMonth?: number | null
    buildMinutesMonth?: number | null
  }
}

export function apiCreateTeam(teamId: string, name: string) {
  return consoleApi<{ team: TeamInfo }>('/api/v1/teams', {
    method: 'POST',
    body: { teamId, name },
  })
}

/** Active team selection, mirroring useCellSelection: first team is the
 *  default and the choice persists in a cookie. */
export function useTeamSelection() {
  const teamId = useCookie<string | null>('openflare-team', {
    sameSite: 'lax',
    default: () => null,
  })
  const teams = useState<TeamInfo[]>('openflare-teams', () => [])
  const pending = useState('openflare-teams-pending', () => false)
  const error = useState<string | null>('openflare-teams-error', () => null)
  const activeRequests = useState('openflare-teams-active-requests', () => 0)
  const loaded = useState('openflare-teams-loaded', () => false)

  async function refresh() {
    activeRequests.value += 1
    pending.value = true
    error.value = null
    try {
      const data = await consoleApi<{ teams: TeamInfo[] }>('/api/v1/teams')
      teams.value = data.teams
      error.value = null
      loaded.value = true
      if (!teamId.value || !data.teams.some((t) => t.teamId === teamId.value)) {
        teamId.value = data.teams[0]?.teamId ?? null
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      activeRequests.value -= 1
      pending.value = activeRequests.value > 0
    }
  }

  const activeTeam = computed(() => teamId.value ?? teams.value[0]?.teamId ?? '')
  return { teamId, activeTeam, teams, pending, error, loaded, refresh }
}

/** Worker detail aggregate — one call returns everything the tabs need. */
export interface WorkerDetail {
  defaultHostname?: string | null
  activeCompatibility?: { date: string; flags: string[] } | null
  versionMetadata?: string | null
  worker: WorkerInfo
  versions: VersionInfo[]
  vars: { key: string; value: string }[]
  jsonVars: Record<string, unknown> | null
  observability: unknown
  cache: { enabled: boolean } | null
  secretKeys: string[]
  hostnames: WorkerHostname[]
  bindings: BindingInfo[]
  queueConsumers: unknown[]
  tailConsumers: string[]
}

/**
 * Resolve a route `:name` to the full detail. The plane API is team-scoped
 * and the console route is not, so resolution goes through the cell-wide
 * worker list (teamId is on every row).
 */
interface WorkerDetailState {
  detail: WorkerDetail | null
  pending: boolean
  error: string | null
  notFound: boolean
  /** Generation within this cell/worker scope; stale same-scope reads never commit. */
  seq: number
}

const emptyWorkerDetailState = (): WorkerDetailState => ({
  detail: null,
  pending: false,
  error: null,
  notFound: false,
  seq: 0,
})

export function useWorkerDetail(name: Ref<string>) {
  const { activeCell } = useCellSelection()
  const route = useRoute()
  const team = computed(() => route.query.team)
  const states = useState<Record<string, WorkerDetailState>>(
    'console-worker-detail-by-scope',
    () => ({})
  )
  const scopeKey = computed(() =>
    activeCell.value && name.value
      ? JSON.stringify([activeCell.value, team.value ?? null, name.value])
      : ''
  )
  const currentState = computed(
    () => (scopeKey.value ? states.value[scopeKey.value] : undefined) ?? emptyWorkerDetailState()
  )
  const detail = computed(() => currentState.value.detail)
  const pending = computed(() => currentState.value.pending)
  const error = computed(() => currentState.value.error)
  const notFound = computed(() => currentState.value.notFound)

  async function refresh() {
    const cell = activeCell.value
    const workerName = name.value
    if (!cell || !workerName) return
    const key = scopeKey.value
    const requestedTeam = team.value
    const prior = states.value[key] ?? emptyWorkerDetailState()
    const seq = prior.seq + 1
    states.value[key] = {
      ...prior,
      seq,
      pending: true,
      error: null,
      notFound: false,
    }
    const isCurrent = () => states.value[key]?.seq === seq
    const commit = (patch: Partial<Omit<WorkerDetailState, 'seq'>>): boolean => {
      const latest = states.value[key]
      if (!latest || latest.seq !== seq) return false
      states.value[key] = { ...latest, ...patch }
      return true
    }

    try {
      let teamId: string
      if (requestedTeam === undefined) {
        // Legacy deep links resolve only when the name identifies exactly one worker.
        const list = await consoleApi<{ workers: WorkerInfo[] }>(
          `/api/v1/cells/${encodeURIComponent(cell)}/workers`
        )
        if (!isCurrent()) return
        const matches = list.workers.filter((w) => w.name === workerName)
        if (matches.length > 1)
          throw new Error('Multiple teams have this worker. Select it from Workers.')
        if (!matches[0]) {
          commit({ detail: null, notFound: true, pending: false })
          return
        }
        teamId = matches[0].teamId
      } else {
        if (typeof requestedTeam !== 'string' || !requestedTeam)
          throw new Error('Invalid worker team.')
        teamId = requestedTeam
      }
      const nextDetail = await consoleApi<WorkerDetail>(
        `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(teamId)}/workers/${encodeURIComponent(workerName)}`
      )
      commit({ detail: nextDetail, notFound: false, pending: false })
    } catch (e) {
      commit({
        detail: null,
        notFound: e instanceof ConsoleApiError && e.status === 404,
        error: e instanceof Error ? e.message : String(e),
        pending: false,
      })
    }
  }

  return { detail, pending, error, notFound, refresh }
}

/* ---------- control-plane metrics ---------- */

/** One time series from the plane metrics store. A missing point is `null`
 *  (never 0): charts draw it as a gap. */
export interface MetricSeries {
  metric: string
  labels: Record<string, string>
  points: { t: number; v: number | null }[]
}

export interface MetricRangeParams {
  from: number
  to: number
  step: number
}

export interface HostMetricsInfo {
  nodes: string[]
  series: MetricSeries[]
}

export interface ContainerMetricsInfo {
  instances: string[]
  series: MetricSeries[]
}

export interface MetricAlert {
  rule: string
  subject: string
  teamId: string | null
  state: 'firing' | 'resolved'
  startedAt: number
  detail: Record<string, unknown>
}

function metricQuery(params: Record<string, string | number | undefined>): string {
  const query = Object.entries(params)
    .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
  return query.length ? `?${query.join('&')}` : ''
}

/** Host CPU / memory / disk series (platform admin). */
export function hostMetrics(params: MetricRangeParams & { node?: string }) {
  const { node, from, to, step } = params
  return consoleApi<HostMetricsInfo>(`/api/v1/metrics/host${metricQuery({ node, from, to, step })}`)
}

/** Standalone container usage; instances are summed unless `instance` narrows. */
export function containerMetrics(
  cellId: string,
  teamId: string,
  name: string,
  params: MetricRangeParams & { instance?: string }
) {
  const { from, to, step, instance } = params
  const base =
    `/api/v1/cells/${encodeURIComponent(cellId)}/teams/${encodeURIComponent(teamId)}` +
    `/containers/${encodeURIComponent(name)}/metrics`
  return consoleApi<ContainerMetricsInfo>(base + metricQuery({ from, to, step, instance }))
}

export function metricAlerts(state: 'firing' | 'all' = 'firing') {
  return consoleApi<{ alerts: MetricAlert[] }>(`/api/v1/metrics/alerts${metricQuery({ state })}`)
}
