/** Durable image-build queue semantics (image build pipeline §4).
 *
 * The plane owns queue order, leases, attempt fencing and terminal build state.
 * Registry push credentials are assembled only for one claim response by an
 * injectable provider; they are never written to the job row.
 */
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { insertAuditEvent } from './audit.js'
import { IMAGE_BUILD_STAGE_LOG_BYTES } from 'openflare-runner-core'
import {
  APP_BUILD_STRATEGY_VERSION,
  DOCKERFILE_STRATEGY_VERSION,
  SUPPORTED_FRAMEWORKS,
  SUPPORTED_PACKAGE_MANAGERS,
  type AppBaseImagePin,
  type AppBuildDetection,
  type AppBuildOverrides,
  type AppBuildStrategy,
  type AppBuildStrategyPreference,
  type AppConfidence,
  type AppFramework,
  type AppOutputMode,
  type AppPackageManager,
} from 'openflare-app-build'
import {
  buildClaimLimits,
  DEFAULT_BUILD_LIMITS,
  type BuildClaimLimits,
  type BuildLimits,
} from './buildLimits.js'
import { DEFAULT_BUILD_CONCURRENCY, lockTeamBuildQuota } from './imageBuildQuotas.js'
import {
  readBuildEnvironment,
  secretBuildVariableNames,
  type BuildVariable,
} from './gitBuildEnvironment.js'
import { secretContexts } from './secretContexts.js'
import { jsonbTextByteLength } from './jsonbText.js'
import type { SecretsCipher } from './secretsCipher.js'
import {
  emitImageBuildTerminals,
  type ImageBuildMetricsSink,
  type ImageBuildTerminalMetricInput,
} from './metrics/imageBuilds.js'
import { enqueueImageBuildFailedNotification } from './imageBuildNotifications.js'
import {
  enqueueAppPreviewBuildCommitStatus,
  enqueueAppPreviewBuildProgressCommitStatus,
} from './gitCommitStatuses.js'

export type { ImageBuildMetricsSink } from './metrics/imageBuilds.js'

export const IMAGE_BUILD_PROGRESS_STATUSES = ['PREPARING', 'BUILDING', 'PUSHING'] as const
export type ImageBuildProgressStatus = (typeof IMAGE_BUILD_PROGRESS_STATUSES)[number]
export const IMAGE_BUILD_ACTIVE_STATUSES = IMAGE_BUILD_PROGRESS_STATUSES
export const IMAGE_BUILD_TERMINAL_STATUSES = [
  'SUCCEEDED',
  'FAILED',
  'CANCELED',
  'SUPERSEDED',
] as const
export const IMAGE_BUILD_STAGES = ['prepare', 'build', 'push'] as const
export type ImageBuildStage = (typeof IMAGE_BUILD_STAGES)[number]

/** The first expired lease is retried once; the second expired lease is terminal. */
export const IMAGE_BUILD_MAX_ATTEMPTS = 2
export const DEFAULT_IMAGE_BUILD_LEASE_MS = 15 * 60_000
/** Shared with the runners: the same constant bounds runner-side truncation. */
export { IMAGE_BUILD_STAGE_LOG_BYTES }
export const IMAGE_BUILD_METADATA_BYTES = 16 * 1024
/** Headroom a runner-supplied event metadata payload leaves for the fields
 * the core adds after the request is parsed (`attempt`, the resolution
 * summary, `errorCode`). Their longest encodings stay well below this. */
export const IMAGE_BUILD_EVENT_METADATA_RESERVE_BYTES = 512
/** Byte cap for the runner-reported rendered Dockerfile (mirrors the column check). */
export const IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES = 262144
/** Byte cap for the stored detection JSON (evidence included). */
export const IMAGE_BUILD_DETECTION_BYTES = 16 * 1024
/** Byte cap for the stored generated base-image digest pins. */
export const IMAGE_BUILD_BASE_IMAGES_BYTES = 16 * 1024
export const IMAGE_BUILD_MAX_BASE_IMAGES = 32
export const IMAGE_BUILD_MAX_EVIDENCE_ENTRIES = 32
export const IMAGE_BUILD_MAX_EVIDENCE_BYTES = 512

export const IMAGE_BUILD_STRATEGY_PREFERENCES = ['auto', 'dockerfile', 'generated'] as const
export type ImageBuildStrategyPreference = AppBuildStrategyPreference
export type ImageBuildResolvedStrategy = AppBuildStrategy

/** Strategy version recorded while an `auto` build still awaits resolution. */
export const AUTO_IMAGE_BUILD_STRATEGY_VERSION = 'auto-v1'

export function imageBuildStrategyVersionForPreference(
  preference: ImageBuildStrategyPreference
): string {
  if (preference === 'dockerfile') return DOCKERFILE_STRATEGY_VERSION
  if (preference === 'generated') return APP_BUILD_STRATEGY_VERSION
  return AUTO_IMAGE_BUILD_STRATEGY_VERSION
}

export function imageBuildStrategyVersionForResolved(strategy: ImageBuildResolvedStrategy): string {
  return strategy === 'dockerfile' ? DOCKERFILE_STRATEGY_VERSION : APP_BUILD_STRATEGY_VERSION
}

function buildOverridesInvalid(message: string): OfControlError {
  return new OfControlError(400, message, 'OF_BUILD_OVERRIDES_INVALID')
}

/** Validate one runner-reported effective Dockerfile against the storage cap. */
export function normalizeEffectiveDockerfile(value: string): string {
  if (value.includes('\0')) {
    throw buildOverridesInvalid('effectiveDockerfile must not contain NUL bytes')
  }
  if (Buffer.byteLength(value, 'utf8') > IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES) {
    throw new OfControlError(
      413,
      `effectiveDockerfile exceeds the ${IMAGE_BUILD_EFFECTIVE_DOCKERFILE_BYTES}-byte limit`,
      'OF_BUILD_EFFECTIVE_DOCKERFILE_TOO_LARGE'
    )
  }
  return value
}

function detectionInvalid(message: string): OfControlError {
  return new OfControlError(400, message, 'OF_BUILD_DETECTION_INVALID')
}

function baseImagesInvalid(message: string): OfControlError {
  return new OfControlError(400, message, 'OF_BUILD_BASE_IMAGES_INVALID')
}

const BASE_IMAGE_NAME =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
const BASE_IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/

/**
 * Canonicalize the runner-reported generated base-image pins. Each entry is a
 * `repository:tag` plus a sha256 digest; unknown keys are dropped and the
 * serialized array is bounded before it reaches the JSONB column check.
 */
export function normalizeImageBuildBaseImages(value: unknown): AppBaseImagePin[] | null {
  if (value === null || value === undefined) return null
  if (!Array.isArray(value)) {
    throw baseImagesInvalid('baseImages must be an array')
  }
  if (value.length > IMAGE_BUILD_MAX_BASE_IMAGES) {
    throw new OfControlError(
      413,
      `baseImages exceeds the ${IMAGE_BUILD_MAX_BASE_IMAGES}-entry limit`,
      'OF_BUILD_BASE_IMAGES_TOO_LARGE'
    )
  }
  const seen = new Set()
  const normalized = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw baseImagesInvalid('baseImages entry is invalid')
    }
    const image = (entry as { image?: unknown }).image
    const digest = (entry as { digest?: unknown }).digest
    if (
      typeof image !== 'string' ||
      image.length > 512 ||
      image.includes('\0') ||
      !BASE_IMAGE_NAME.test(image)
    ) {
      throw baseImagesInvalid('baseImages image is invalid')
    }
    if (typeof digest !== 'string' || !BASE_IMAGE_DIGEST.test(digest)) {
      throw baseImagesInvalid('baseImages digest is invalid')
    }
    if (seen.has(image)) {
      throw baseImagesInvalid(`duplicate baseImages entry: ${image}`)
    }
    seen.add(image)
    normalized.push({ image, digest })
  }
  let encoded
  try {
    encoded = JSON.stringify(normalized)
  } catch {
    throw baseImagesInvalid('baseImages must be JSON-serializable')
  }
  if (Buffer.byteLength(encoded, 'utf8') > IMAGE_BUILD_BASE_IMAGES_BYTES) {
    throw new OfControlError(
      413,
      `baseImages exceeds the ${IMAGE_BUILD_BASE_IMAGES_BYTES}-byte limit`,
      'OF_BUILD_BASE_IMAGES_TOO_LARGE'
    )
  }
  return normalized
}

// Validated here rather than left to the column check, so a malformed runner
// report is a 400 OF_BUILD_DETECTION_INVALID instead of a constraint 500.
function nullableDetectionTemplateId(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' || !TEMPLATE_ID.test(value)) {
    throw detectionInvalid('detection.templateId is invalid')
  }
  return value
}

/** Mirrors the `plane_image_builds_template_id_check` column constraint. */
const TEMPLATE_ID = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$/

const nullableDetectionString = (
  value: unknown,
  field: string,
  maxBytes: number
): string | null => {
  if (value === null || value === undefined) return null
  if (
    typeof value !== 'string' ||
    Buffer.byteLength(value, 'utf8') > maxBytes ||
    value.includes('\0')
  ) {
    throw detectionInvalid(`detection.${field} is invalid`)
  }
  return value
}

/**
 * Canonicalize one runner-reported detection result into the bounded shape the
 * build row stores: known fields only, supported framework / package manager,
 * bounded evidence and manifest lists, and a serialized size under the column
 * cap. Anything else is a typed `400 OF_BUILD_DETECTION_INVALID`; an oversized
 * payload is `413 OF_BUILD_DETECTION_TOO_LARGE`.
 */
export function normalizeImageBuildDetection(value: unknown): AppBuildDetection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw detectionInvalid('detection must be an object')
  }
  const raw = value as Record<string, unknown>

  let framework: AppFramework | null = null
  if (raw.framework !== null && raw.framework !== undefined) {
    if (
      typeof raw.framework !== 'string' ||
      !(SUPPORTED_FRAMEWORKS as readonly string[]).includes(raw.framework)
    ) {
      throw detectionInvalid(`Unsupported detected framework: ${String(raw.framework)}`)
    }
    framework = raw.framework as AppFramework
  }

  let confidence: AppConfidence = 'high'
  if (raw.confidence !== undefined) {
    if (raw.confidence !== 'high' && raw.confidence !== 'low') {
      throw detectionInvalid('detection.confidence must be high or low')
    }
    confidence = raw.confidence
  }

  if (!Array.isArray(raw.evidence) || raw.evidence.length > IMAGE_BUILD_MAX_EVIDENCE_ENTRIES) {
    throw detectionInvalid(
      `detection.evidence must be an array of at most ${IMAGE_BUILD_MAX_EVIDENCE_ENTRIES} strings`
    )
  }
  const evidence = raw.evidence.map((entry) => {
    if (
      typeof entry !== 'string' ||
      Buffer.byteLength(entry, 'utf8') > IMAGE_BUILD_MAX_EVIDENCE_BYTES ||
      entry.includes('\0')
    ) {
      throw detectionInvalid('detection.evidence entries are invalid')
    }
    return entry
  })

  let packageManager: AppPackageManager | null = null
  if (raw.packageManager !== null && raw.packageManager !== undefined) {
    if (
      typeof raw.packageManager !== 'string' ||
      !(SUPPORTED_PACKAGE_MANAGERS as readonly string[]).includes(raw.packageManager)
    ) {
      throw detectionInvalid(`Unsupported detected package manager: ${String(raw.packageManager)}`)
    }
    packageManager = raw.packageManager as AppPackageManager
  }

  let outputMode: AppOutputMode | null = null
  if (raw.outputMode !== null && raw.outputMode !== undefined) {
    if (!['standalone', 'server', 'node', 'static'].includes(String(raw.outputMode))) {
      throw detectionInvalid(`Unsupported detected output mode: ${String(raw.outputMode)}`)
    }
    outputMode = raw.outputMode as AppOutputMode
  }

  let port: number | null = null
  if (raw.port !== null && raw.port !== undefined) {
    if (!Number.isInteger(raw.port) || (raw.port as number) < 1 || (raw.port as number) > 65535) {
      throw detectionInvalid('detection.port must be an integer between 1 and 65535')
    }
    port = raw.port as number
  }

  if (!Array.isArray(raw.manifestFiles) || raw.manifestFiles.length > 32) {
    throw detectionInvalid('detection.manifestFiles must be an array of at most 32 strings')
  }
  const manifestFiles = raw.manifestFiles.map((entry) => {
    if (
      typeof entry !== 'string' ||
      Buffer.byteLength(entry, 'utf8') > 256 ||
      entry.includes('\0')
    ) {
      throw detectionInvalid('detection.manifestFiles entries are invalid')
    }
    return entry
  })

  const detection: AppBuildDetection = {
    framework,
    confidence,
    evidence,
    packageManager,
    packageManagerVersion: nullableDetectionString(
      raw.packageManagerVersion,
      'packageManagerVersion',
      128
    ),
    runtimeVersion: nullableDetectionString(raw.runtimeVersion, 'runtimeVersion', 128),
    install: nullableDetectionString(raw.install, 'install', 512),
    build: nullableDetectionString(raw.build, 'build', 512),
    start: nullableDetectionString(raw.start, 'start', 512),
    outputDir: nullableDetectionString(raw.outputDir, 'outputDir', 256),
    port,
    templateId: nullableDetectionTemplateId(raw.templateId),
    outputMode,
    lockfile: nullableDetectionString(raw.lockfile, 'lockfile', 256),
    manifestFiles,
    hasPublicDir: raw.hasPublicDir === true,
  }
  if (Buffer.byteLength(JSON.stringify(detection), 'utf8') > IMAGE_BUILD_DETECTION_BYTES) {
    throw new OfControlError(
      413,
      `detection exceeds the ${IMAGE_BUILD_DETECTION_BYTES}-byte limit`,
      'OF_BUILD_DETECTION_TOO_LARGE'
    )
  }
  return detection
}
export const BUILD_LEASE_EXPIRED_MESSAGE =
  'build runner lease expired before the attempt finished; the attempt was fenced'

type SqlRow = Record<string, unknown>
type JsonObject = Record<string, unknown>

const text = (value: unknown): string => String(value)
const nullableText = (value: unknown): string | null => (value == null ? null : String(value))
const timestamp = (value: unknown): string | null =>
  value == null ? null : new Date(String(value)).toISOString()
const timestampMs = (value: unknown): number | null => {
  if (value == null) return null
  const ms = value instanceof Date ? value.getTime() : new Date(String(value)).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * Terminal transitions a transaction has committed in waiting: filled while
 * the transaction runs, emitted by the transaction owner only after commit,
 * so a rollback never counts a transition that did not happen.
 */
export type TerminalCollector = ImageBuildTerminalMetricInput[]

async function inTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await fn(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export function normalizeImageBuildLeaseMs(
  value: number | undefined,
  name = 'imageBuilds.leaseMs'
): number {
  const leaseMs = value ?? DEFAULT_IMAGE_BUILD_LEASE_MS
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 30_000 || leaseMs > 6 * 60 * 60_000) {
    throw new Error(`${name} must be an integer between 30000 and 21600000`)
  }
  return leaseMs
}

export interface ImageBuildPushCredentialInput {
  buildId: string
  deploymentId: string
  teamId: string
  cellId: string
  containerId: string
  containerName: string
  attempt: number
}

export interface ImageBuildRegistryCredentials {
  registry: string
  username: string
  password: string
}

export type ImageBuildPushCredentials = ImageBuildRegistryCredentials

export type ImageBuildPushCredentialProvider = (
  input: ImageBuildPushCredentialInput
) => Promise<ImageBuildPushCredentials | null> | ImageBuildPushCredentials | null

/** Read-side registry credential issuer used by manifest verification. The
 * input is the same build attempt identity as the push issuer; implementations
 * must scope the returned credential to `<teamId>/`. */
export type ImageBuildReadCredentialProvider = (
  input: ImageBuildPushCredentialInput
) => Promise<ImageBuildRegistryCredentials | null> | ImageBuildRegistryCredentials | null

/** Until the first-party registry credential issuer exists there is deliberately
 * no ambient credential source: a missing provider means "no claim", never a
 * fallback to an admin token or a host Docker configuration. */
export const defaultImageBuildPushCredentialProvider: ImageBuildPushCredentialProvider = () => null

/** No ambient pull credential exists either: completion verification fails
 * closed until the registry credential issuer (or a test) injects one. */
export const defaultImageBuildReadCredentialProvider: ImageBuildReadCredentialProvider = () => null

export const IMAGE_BUILD_CACHE_MODES = ['off', 'per-project'] as const
export type ImageBuildCacheMode = (typeof IMAGE_BUILD_CACHE_MODES)[number]

/**
 * Cache policy recorded on the job row at enqueue and sent in the claim
 * (build-cache design §12). Only the mode is carried: a runner that receives
 * a claim without complete owner fields must treat the build as `off` and
 * never invent an owner.
 */
export interface ImageBuildCachePolicy {
  mode: ImageBuildCacheMode
}

/**
 * Cache policy recorded on every enqueued job row. The per-owner worker,
 * validated cache attach and eviction all exist in the runner (§15 steps
 * 3-6), so new jobs record `per-project`. Actual cache use is still gated
 * twice before a layer is reused: the claim forces `off` for a container
 * without a complete owner tuple, and a runner whose own
 * `BUILD_CACHE_MODE` is `off` runs the build uncached regardless. Recording
 * `per-project` here is inert until an operator enables cache mode on the
 * runner that claims the job.
 */
export const DEFAULT_IMAGE_BUILD_CACHE_POLICY: ImageBuildCachePolicy = { mode: 'per-project' }

/**
 * Hard bound on the queued-owner snapshot returned with a claim (§8.4). The
 * runner feeds the list to its eviction planner as queued owners, so the
 * snapshot must stay small and deterministic even on a busy cell.
 */
export const IMAGE_BUILD_PROTECTED_OWNERS_LIMIT = 256

/** The cache owner of one app build: identifiers only, never secrets (§4.1). */
export interface ImageBuildCacheOwner {
  teamId: string
  projectId: string
  environmentId: string
  containerId: string
}

export interface ImageBuildCacheOwnerInput {
  readonly teamId: string | null | undefined
  readonly projectId: string | null | undefined
  readonly environmentId: string | null | undefined
  readonly containerId: string | null | undefined
}

function ownerPart(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') ? value : null
}

/**
 * Build one complete cache owner from identifier parts, or null when any part
 * is missing. Only the four identifier fields are copied, so no other value
 * (a build argument, a secret, a push credential) can ride along.
 */
export function imageBuildCacheOwner(
  input: ImageBuildCacheOwnerInput
): ImageBuildCacheOwner | null {
  const teamId = ownerPart(input.teamId)
  const projectId = ownerPart(input.projectId)
  const environmentId = ownerPart(input.environmentId)
  const containerId = ownerPart(input.containerId)
  if (!teamId || !projectId || !environmentId || !containerId) return null
  return { teamId, projectId, environmentId, containerId }
}

function compareCacheOwners(left: ImageBuildCacheOwner, right: ImageBuildCacheOwner): number {
  for (const field of ['teamId', 'projectId', 'environmentId', 'containerId'] as const) {
    if (left[field] !== right[field]) return left[field] < right[field] ? -1 : 1
  }
  return 0
}

/**
 * Normalize a protected-owner snapshot: drop incomplete owners, deduplicate
 * by owner tuple, sort by tuple and cap at the bound. The result contains
 * identifier fields only, so it can never carry a secret-derived value.
 */
export function normalizeProtectedOwners(
  owners: readonly ImageBuildCacheOwnerInput[],
  limit: number = IMAGE_BUILD_PROTECTED_OWNERS_LIMIT
): ImageBuildCacheOwner[] {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : IMAGE_BUILD_PROTECTED_OWNERS_LIMIT
  const seen = new Map<string, ImageBuildCacheOwner>()
  for (const input of owners) {
    const owner = input ? imageBuildCacheOwner(input) : null
    if (!owner) continue
    const key = JSON.stringify([
      owner.teamId,
      owner.projectId,
      owner.environmentId,
      owner.containerId,
    ])
    if (!seen.has(key)) seen.set(key, owner)
  }
  return [...seen.values()].sort(compareCacheOwners).slice(0, cap)
}

/**
 * Read a recorded cache policy. Anything malformed fails safe to `off`: the
 * cache is an optimization and must never break or silently widen a build.
 */
export function normalizeImageBuildCachePolicy(value: unknown): ImageBuildCachePolicy {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { mode: 'off' }
  }
  const mode = (value as { mode?: unknown }).mode
  return { mode: mode === 'per-project' ? 'per-project' : 'off' }
}

export interface ImageBuildClaim {
  buildId: string
  runnerId: string
  status: 'PREPARING'
  deploymentId: string
  teamId: string
  /** Project of the container's environment; null when the container has no
   * environment (legacy rows). A null owner id means cache mode `off`. */
  projectId: string | null
  environmentId: string | null
  cellId: string
  containerId: string
  containerName: string
  strategy: string
  strategyVersion: string
  strategyPreference: string
  framework: string | null
  templateId: string | null
  detection: AppBuildDetection | null
  effectiveDockerfile: string | null
  baseImages: AppBaseImagePin[]
  overrides: AppBuildOverrides
  context: {
    sha256: string
    bytes: number
    expiresAt: string
  }
  dockerfile: string
  target: string | null
  buildArgs: Record<string, string>
  buildEnvironment: { name: string; secret: boolean; value: string }[]
  push: ImageBuildPushCredentials & {
    repository: string
    tag: string
  }
  limits: BuildClaimLimits
  /** Cache policy recorded on the job row (§12); `off` when the owner is incomplete. */
  cachePolicy: ImageBuildCachePolicy
  /**
   * Bounded snapshot of the distinct cache owners with a queued or building
   * build on the claimed build's cell (§8.4), including the claimed owner.
   * Identifier tuples only: never build arguments, secrets or credentials.
   */
  protectedOwners: ImageBuildCacheOwner[]
  attempt: number
  leaseExpiresAt: string
  heartbeatIntervalMs: number
}

export interface ImageBuildAttemptView {
  buildId: string
  runnerId: string | null
  deploymentId: string
  status: string
  attempt: number
  leaseExpiresAt: string | null
  cancelRequested: boolean
  supersedeRequested: boolean
  strategy: string
  strategyVersion: string
  strategyPreference: string
  framework: string | null
  templateId: string | null
  detection: AppBuildDetection | null
  baseImages: AppBaseImagePin[]
}

function validCredentialText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= maxBytes &&
    !value.includes('\0') &&
    !/[\r\n]/.test(value)
  )
}

function normalizeRegistry(registry: unknown): string | null {
  if (!validCredentialText(registry, 253)) return null
  if (registry.includes('://') || registry.includes('/') || registry.includes('@')) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,251}(?::[0-9]{1,5})?$/.test(registry)) return null
  const port = registry.includes(':') ? Number(registry.slice(registry.lastIndexOf(':') + 1)) : null
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65_535)) return null
  return registry.toLowerCase()
}

export function normalizeImageBuildRegistryCredentials(
  value: ImageBuildRegistryCredentials | null
): {
  registry: string
  username: string
  password: string
} | null {
  if (!value) return null
  const registry = normalizeRegistry(value.registry)
  if (!registry) return null
  if (!validCredentialText(value.username, 512) || !validCredentialText(value.password, 4096)) {
    return null
  }
  return { registry, username: value.username, password: value.password }
}

export interface ImageBuildRedactionOptions {
  /** Re-derives the push credentials the claim delivered. */
  pushCredentialProvider?: ImageBuildPushCredentialProvider
  /** Decrypts the app's sealed build environment. */
  secrets?: SecretsCipher
}

/**
 * Redaction material for one build attempt, re-derived from durable state
 * rather than kept in the memory of the process that served the claim.
 *
 * A restarted plane or a second replica serves the runner's later stage logs,
 * state reports and failure, and it must still mask the attempt's build
 * secrets and registry push credentials. Both sources are durable: the sealed
 * environment is read from the container row, and the push credentials are
 * requested from the configured provider with the same inputs the claim used.
 * Before the first-party credential issuer lands, that provider is expected to
 * be deterministic for one attempt; once it mints credentials, it must also
 * persist a resolvable reference so redaction can follow the attempt.
 *
 * Build-secret values and push credentials are returned to the caller only;
 * they are never written by this function.
 */
export async function loadImageBuildRedactionValues(
  pool: Pool,
  buildId: string,
  attempt: number,
  options: ImageBuildRedactionOptions = {}
): Promise<string[]> {
  const { rows } = await pool.query(
    `select b.deployment_id, b.team_id, b.cell_id, b.container_id,
            c.name as container_name,
            c.build_environment as container_build_environment
       from plane_image_builds b
       join plane_containers c on c.container_id=b.container_id
      where b.build_id=$1`,
    [buildId]
  )
  const row = rows[0] as SqlRow | undefined
  if (!row) return []
  const values: string[] = []

  const sealed =
    row.container_build_environment == null ? null : text(row.container_build_environment)
  if (sealed && options.secrets) {
    try {
      for (const entry of readBuildEnvironment(
        options.secrets,
        sealed,
        secretContexts.containerBuildEnvironment(text(row.container_id))
      )) {
        if (entry.secret) values.push(entry.value)
      }
    } catch {
      // ignore: an unreadable sealed environment cannot be re-derived for redaction.
      // A sealed environment that is no longer readable (key rotation, corrupt
      // row) cannot be re-derived; keep whatever else is known and let the
      // claim path fail the build with its typed error.
    }
  }

  try {
    const credentials = normalizeImageBuildRegistryCredentials(
      await (options.pushCredentialProvider ?? defaultImageBuildPushCredentialProvider)({
        buildId,
        deploymentId: text(row.deployment_id),
        teamId: text(row.team_id),
        cellId: text(row.cell_id),
        containerId: text(row.container_id),
        containerName: text(row.container_name),
        attempt,
      })
    )
    if (credentials) values.push(credentials.username, credentials.password)
  } catch {
    // ignore: a credential provider outage only narrows best-effort plane-side redaction.
    // Redaction is best effort for later reports: a provider outage must not
    // reject a runner's log or turn its failure report into a 500.
  }

  return [...new Set(values.filter((value) => value.length > 0))]
}

function assertEventMetadataSize(metadata: JsonObject): void {
  // The column CHECK measures `octet_length(metadata::text)`. Compare against
  // that same rendering, not compact JSON, so a near-limit payload is a typed
  // 400 here instead of a constraint 500 at insert time.
  if (jsonbTextByteLength(metadata) > IMAGE_BUILD_METADATA_BYTES) {
    throw new OfControlError(400, 'metadata exceeds the 16 KiB limit')
  }
}

export async function insertBuildEvent(
  client: PoolClient,
  buildId: string,
  input: {
    state: string
    step?: string
    message?: string | null
    metadata?: JsonObject
  }
): Promise<void> {
  await client.query(
    `insert into plane_image_build_events (build_id, state, step, message, metadata)
     values ($1,$2,$3,$4,$5)`,
    [
      buildId,
      input.state,
      input.step ?? '',
      input.message ?? null,
      JSON.stringify(input.metadata ?? {}),
    ]
  )
}

export interface ImageBuildLeaseExpiryResult {
  requeuedBuildIds: string[]
  failedBuildIds: string[]
  canceledBuildIds: string[]
  supersededBuildIds: string[]
}

type TerminalBuildStatus = 'FAILED' | 'CANCELED' | 'SUPERSEDED'

async function terminalBuildWithClient(
  client: PoolClient,
  row: SqlRow,
  input: {
    status: TerminalBuildStatus
    errorCode: string
    errorMessage: string | null
    step?: string
    message?: string | null
    metadata?: JsonObject
    /** Statuses the build may leave; defaults to the leased states. */
    fromStatuses?: readonly string[]
    /** Exact attempt secrets the failure notification payload must redact. */
    secrets?: readonly (string | null | undefined)[]
  },
  terminal?: TerminalCollector
): Promise<boolean> {
  const updated = await client.query(
    `update plane_image_builds
        set status=$5, error_code=$2, error_message=$3,
            cancel_requested_at=case
              when $5='CANCELED' then coalesce(cancel_requested_at, now())
              else cancel_requested_at
            end,
            finished_at=now(), lease_expires_at=null, updated_at=now()
      where build_id=$1 and status = any($4::text[])
      returning build_id`,
    [
      text(row.build_id),
      input.errorCode,
      input.errorMessage,
      [...(input.fromStatuses ?? ['PREPARING', 'BUILDING', 'PUSHING'])],
      input.status,
    ]
  )
  if ((updated.rowCount ?? 0) === 0) return false
  await client.query(
    `update plane_container_deployments
        set status=$5, error_code=$2, error_message=$3,
            spec=coalesce(spec, (
              select active.spec
                from plane_containers owner
                join plane_container_deployments active
                  on active.deployment_id=owner.active_deployment_id
               where owner.container_id=$4
            )),
            finished_at=coalesce(finished_at, now())
      where deployment_id=$1 and status='BUILDING'`,
    [
      text(row.deployment_id),
      input.errorCode,
      input.errorMessage,
      text(row.container_id),
      input.status,
    ]
  )
  await client.query(
    `update plane_containers c
        set status='ERROR', updated_at=now()
      where c.container_id=$1 and c.status='BUILDING'
        and not exists (
          select 1 from plane_image_builds pending
           where pending.container_id=c.container_id
             and pending.status in ('QUEUED','PREPARING','BUILDING','PUSHING')
        )`,
    [text(row.container_id)]
  )
  const metadata = { errorCode: input.errorCode, ...(input.metadata ?? {}) }
  assertEventMetadataSize(metadata)
  await insertBuildEvent(client, text(row.build_id), {
    state: input.status,
    step: input.step ?? 'fail',
    message: input.message ?? input.errorMessage,
    metadata,
  })
  // App preview checkout rows are linked by image_build_id; Worker builds and
  // production app builds are a no-op here.
  await enqueueAppPreviewBuildCommitStatus(client, text(row.build_id), {
    outcome: input.status,
    errorCode: input.errorCode,
  })
  // Only a real failure notifies the team: a canceled or superseded build
  // ended because someone asked for it.
  if (input.status === 'FAILED') {
    await enqueueImageBuildFailedNotification(client, {
      teamId: text(row.team_id),
      cellId: text(row.cell_id),
      containerId: text(row.container_id),
      containerName: nullableText(row.container_name),
      deploymentId: text(row.deployment_id),
      buildId: text(row.build_id),
      attempt: Number(row.attempt_count),
      errorCode: input.errorCode,
      errorMessage: input.errorMessage,
      secrets: input.secrets,
    })
  }
  terminal?.push({
    cellId: text(row.cell_id),
    strategy: text(row.strategy),
    state: input.status,
    errorCode: input.errorCode,
    createdAtMs: timestampMs(row.created_at),
    claimedAtMs: timestampMs(row.claimed_at),
  })
  return true
}

export async function cancelImageBuildWithClient(
  client: PoolClient,
  row: SqlRow,
  input: {
    errorMessage?: string | null
    step?: string
    message?: string | null
    metadata?: JsonObject
    fromStatuses?: readonly string[]
  } = {},
  terminal?: TerminalCollector
): Promise<boolean> {
  return terminalBuildWithClient(
    client,
    row,
    {
      status: 'CANCELED',
      errorCode: 'CANCELED',
      errorMessage: input.errorMessage ?? 'canceled by operator',
      step: input.step ?? 'cancel',
      message: input.message ?? input.errorMessage ?? 'canceled by operator',
      metadata: input.metadata,
      fromStatuses: input.fromStatuses,
    },
    terminal
  )
}

async function failBuildWithClient(
  client: PoolClient,
  row: SqlRow,
  input: {
    errorCode: string
    errorMessage: string | null
    step?: string
    message?: string | null
    metadata?: JsonObject
    /** Statuses the build may be failed from; defaults to the leased states. */
    fromStatuses?: readonly string[]
    /** Exact attempt secrets the notification payload must redact. */
    secrets?: readonly (string | null | undefined)[]
  },
  terminal?: TerminalCollector
): Promise<boolean> {
  return terminalBuildWithClient(client, row, { ...input, status: 'FAILED' }, terminal)
}

/**
 * Reconcile expired leases inside the caller's transaction. An expired first
 * attempt returns to QUEUED exactly once; an expired second attempt is terminal
 * BUILD_LEASE_EXPIRED and fails the linked pending deployment without touching
 * the container's active deployment.
 */
export async function expireImageBuildLeasesWithClient(
  client: PoolClient,
  terminal?: TerminalCollector
): Promise<ImageBuildLeaseExpiryResult> {
  const candidates = await client.query(
    `select b.build_id, b.deployment_id, b.container_id, b.team_id, b.cell_id, b.strategy,
            b.created_at, b.claimed_at, b.status, b.attempt_count, b.cancel_requested_at,
            b.enqueue_seq, c.name as container_name
       from plane_image_builds b
       join plane_containers c on c.container_id=b.container_id
      where b.status in ('PREPARING','BUILDING','PUSHING')
        and b.lease_expires_at is not null
        and b.lease_expires_at <= now()
      order by b.build_id
      limit 500
      for update of b skip locked`
  )
  const result: ImageBuildLeaseExpiryResult = {
    requeuedBuildIds: [],
    failedBuildIds: [],
    canceledBuildIds: [],
    supersededBuildIds: [],
  }
  for (const row of candidates.rows as SqlRow[]) {
    const buildId = text(row.build_id)
    const attempt = Number(row.attempt_count)
    const superseded = await supersedeRequested(client, row)
    if (row.cancel_requested_at != null || superseded) {
      const state = row.cancel_requested_at != null ? 'CANCELED' : 'SUPERSEDED'
      if (
        await terminalBuildWithClient(
          client,
          row,
          {
            status: state,
            errorCode: state,
            errorMessage:
              state === 'CANCELED' ? 'canceled by operator' : 'build superseded by a newer build',
            step: 'lease-expiry',
            message:
              state === 'CANCELED'
                ? 'canceled build reached lease expiry without a runner terminal report'
                : 'superseded build reached lease expiry without a runner terminal report',
            metadata: { expiredAttempt: attempt },
          },
          terminal
        )
      ) {
        if (state === 'CANCELED') result.canceledBuildIds.push(buildId)
        else result.supersededBuildIds.push(buildId)
      }
      continue
    }
    if (attempt < IMAGE_BUILD_MAX_ATTEMPTS) {
      const requeued = await client.query(
        `update plane_image_builds
            set status='QUEUED', runner_id=null, claimed_at=null, lease_expires_at=null, heartbeat_at=null,
                updated_at=now()
          where build_id=$1 and status in ('PREPARING','BUILDING','PUSHING')
            and lease_expires_at is not null and lease_expires_at <= now()
          returning build_id`,
        [buildId]
      )
      if ((requeued.rowCount ?? 0) > 0) {
        result.requeuedBuildIds.push(buildId)
        await insertBuildEvent(client, buildId, {
          state: 'QUEUED',
          step: 'lease-expiry',
          message: 'build runner lease expired; attempt requeued',
          metadata: { expiredAttempt: attempt },
        })
      }
      continue
    }
    if (
      await failBuildWithClient(
        client,
        row,
        {
          errorCode: 'BUILD_LEASE_EXPIRED',
          errorMessage: BUILD_LEASE_EXPIRED_MESSAGE,
          step: 'lease-expiry',
          message: 'build runner lease expired; attempt budget exhausted',
          metadata: { expiredAttempt: attempt },
        },
        terminal
      )
    ) {
      result.failedBuildIds.push(buildId)
    }
  }
  return result
}

export async function expireImageBuildLeases(
  pool: Pool,
  options: { metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildLeaseExpiryResult> {
  const terminal: TerminalCollector = []
  const result = await inTransaction(pool, (client) =>
    expireImageBuildLeasesWithClient(client, terminal)
  )
  emitImageBuildTerminals(options.metrics, terminal)
  return result
}

export interface ImageBuildQueueCancellationResult {
  canceledBuildIds: string[]
}

export async function cancelQueuedImageBuilds(
  pool: Pool,
  options: { metrics?: ImageBuildMetricsSink; reason?: string } = {}
): Promise<ImageBuildQueueCancellationResult> {
  const terminal: TerminalCollector = []
  const result = await inTransaction(pool, async (client) => {
    const selected = await client.query(
      `select b.*, c.name as container_name
         from plane_image_builds b
         join plane_containers c on c.container_id=b.container_id
        where b.status='QUEUED'
        order by b.enqueue_seq
        limit 500
        for update of b skip locked`
    )
    const canceledBuildIds: string[] = []
    for (const row of selected.rows as SqlRow[]) {
      const canceled = await cancelImageBuildWithClient(
        client,
        row,
        {
          errorMessage: 'image builds are disabled on this control plane',
          step: 'feature-disabled',
          message: 'queued build canceled because image builds are disabled',
          metadata: { reason: options.reason ?? 'image-builds-disabled' },
          fromStatuses: ['QUEUED'],
        },
        terminal
      )
      if (!canceled) continue
      canceledBuildIds.push(text(row.build_id))
      await insertAuditEvent(client, {
        actorKind: 'system',
        actorId: 'image-builds-disabled',
        teamId: text(row.team_id),
        action: 'container.build.cancel',
        resourceKind: 'container.build',
        resourceId: text(row.build_id),
        details: {
          containerId: text(row.container_id),
          containerName: text(row.container_name),
          deploymentId: text(row.deployment_id),
          buildId: text(row.build_id),
          sha256: text(row.source_ref),
          strategy: text(row.strategy),
          outcome: 'CANCELED',
          reason: options.reason ?? 'image-builds-disabled',
        },
      })
    }
    return { canceledBuildIds }
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return result
}

export function buildAttemptFenceError(): OfControlError {
  return new OfControlError(
    409,
    'Build attempt is no longer owned by this runner',
    'OF_BUILD_ATTEMPT_FENCED'
  )
}

/** Lock one build row inside the caller's transaction after reconciling
 * expired leases. Completion uses this lower-level row lock because a
 * successful terminal row is the idempotent-replay path rather than a fence;
 * every other mutation must use `lockImageBuildAttempt`. */
export async function lockImageBuildRow(
  client: PoolClient,
  buildId: string,
  terminal?: TerminalCollector
): Promise<SqlRow> {
  await expireImageBuildLeasesWithClient(client, terminal)
  const selected = await client.query(
    `select b.*, c.name as container_name,
            (b.lease_expires_at is not null and b.lease_expires_at > now()) as lease_active
       from plane_image_builds b
       join plane_containers c on c.container_id=b.container_id
      where b.build_id=$1
      for update of b`,
    [buildId]
  )
  const row = selected.rows[0] as SqlRow | undefined
  if (!row) {
    throw new OfControlError(404, 'Image build not found', 'OF_BUILD_NOT_FOUND')
  }
  return row
}

export function assertImageBuildAttemptOwnership(
  row: SqlRow,
  runnerId: string,
  attempt: number
): void {
  if (
    !(IMAGE_BUILD_ACTIVE_STATUSES as readonly string[]).includes(text(row.status)) ||
    row.runner_id == null ||
    text(row.runner_id) !== runnerId ||
    Number(row.attempt_count) !== attempt ||
    row.lease_active !== true
  ) {
    throw buildAttemptFenceError()
  }
}

export async function lockImageBuildAttempt(
  client: PoolClient,
  buildId: string,
  runnerId: string,
  attempt: number,
  terminal?: TerminalCollector
): Promise<SqlRow> {
  const row = await lockImageBuildRow(client, buildId, terminal)
  assertImageBuildAttemptOwnership(row, runnerId, attempt)
  return row
}

export async function supersedeRequested(client: PoolClient, row: SqlRow): Promise<boolean> {
  const newer = await client.query(
    `select 1
       from plane_image_builds newer
      where newer.container_id=$1
        and newer.build_id <> $2
        and newer.enqueue_seq > $3
      limit 1`,
    [text(row.container_id), text(row.build_id), Number(row.enqueue_seq)]
  )
  return (newer.rowCount ?? 0) > 0
}

export async function attemptView(client: PoolClient, row: SqlRow): Promise<ImageBuildAttemptView> {
  return {
    buildId: text(row.build_id),
    runnerId: nullableText(row.runner_id),
    deploymentId: text(row.deployment_id),
    status: text(row.status),
    attempt: Number(row.attempt_count),
    leaseExpiresAt: timestamp(row.lease_expires_at),
    cancelRequested: row.cancel_requested_at != null,
    supersedeRequested: await supersedeRequested(client, row),
    strategy: text(row.strategy),
    strategyVersion: text(row.strategy_version),
    // Rows predating the preference column backfill to their pinned strategy.
    strategyPreference: nullableText(row.strategy_preference) ?? text(row.strategy),
    framework: nullableText(row.framework),
    templateId: nullableText(row.template_id),
    detection: (row.detection as AppBuildDetection | null) ?? null,
    baseImages: Array.isArray(row.base_images) ? (row.base_images as AppBaseImagePin[]) : [],
  }
}

/**
 * Runnable queued builds in FIFO order: a verified, unexpired context, retry
 * budget left, no other active build for the same container, and a free
 * running slot under the team's `buildConcurrency` (claimed builds only; the
 * queued total was already bounded at enqueue). Teams at their limit are
 * skipped, so one busy team does not hold the head of the queue.
 * Parameters: $1 max attempts, $2 default build concurrency, $3 the team when
 * `forTeam` is set, and $4 the build when `forBuild` is set.
 */
function runnableImageBuildsSql(forTeam: boolean, forBuild = false): string {
  return `
     from plane_image_builds b
     join plane_containers c on c.container_id=b.container_id
     left join plane_project_environments e on e.environment_id=c.environment_id
     join plane_container_uploads u
       on u.team_id=b.team_id and u.cell_id=b.cell_id and u.container_name=c.name
      and u.sha256=b.source_ref and u.status='READY'
     left join plane_team_quotas q on q.team_id=b.team_id
    where b.status='QUEUED'
      and b.attempt_count < $1::int
      and c.deleted_at is null
      and u.expires_at > now()
      and not exists (
        select 1
          from plane_image_builds active
         where active.container_id=b.container_id
           and active.status in ('PREPARING','BUILDING','PUSHING')
      )
      and coalesce(q.build_concurrency, $2::int) > (
        select count(*)
          from plane_image_builds running
         where running.team_id=b.team_id
           and running.status in ('PREPARING','BUILDING','PUSHING')
      )
      ${forTeam ? 'and b.team_id=$3' : ''}
      ${forBuild ? 'and b.build_id=$4' : ''}
    order by b.enqueue_seq asc`
}

interface ImageBuildClaimCandidate {
  buildId: string
  deploymentId: string
  teamId: string
  cellId: string
  containerId: string
  containerName: string
  /** The attempt this claim would create. */
  attempt: number
}

/**
 * Read the next runnable build's coordinates without locking. The claim
 * re-reads them under `FOR UPDATE`; this unlocked pass exists so the push
 * credential provider can be called before the transaction takes the team
 * quota lock or a build row lock.
 */
// Runs outside any transaction, so the row lock is released when the
// statement ends. SKIP LOCKED still passes over a build another runner is
// claiming right now, so concurrent runners pick different candidates instead
// of racing for the oldest one.
async function scanImageBuildClaimCandidate(pool: Pool): Promise<ImageBuildClaimCandidate | null> {
  const selected = await pool.query(
    `select b.build_id, b.deployment_id, b.team_id, b.cell_id, b.container_id,
            b.attempt_count, c.name as container_name
       ${runnableImageBuildsSql(false)}
      limit 1
      for update of b skip locked`,
    [IMAGE_BUILD_MAX_ATTEMPTS, DEFAULT_BUILD_CONCURRENCY]
  )
  const row = selected.rows[0] as SqlRow | undefined
  if (!row) return null
  return {
    buildId: text(row.build_id),
    deploymentId: text(row.deployment_id),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    containerId: text(row.container_id),
    containerName: text(row.container_name),
    attempt: Number(row.attempt_count) + 1,
  }
}

export const BUILD_ENV_UNREADABLE_CODE = 'OF_BUILD_ENV_UNREADABLE'
export const BUILD_ENV_UNREADABLE_MESSAGE =
  'The app build environment could not be read; set the build variables again and redeploy'
export const BUILD_ARG_SECRET_COLLISION_CODE = 'OF_BUILD_ARG_SECRET_COLLISION'
export const BUILD_ARG_SECRET_COLLISION_MESSAGE =
  'A build argument now shares its name with a sealed build secret; rename one and redeploy'
const SKIPPED_UNREADABLE = Symbol('skipped-unclaimable-build')
const CLAIM_RACED = Symbol('claim-candidate-taken')
const CLAIM_MAX_UNREADABLE_SKIPS = 8

/**
 * Atomically claim the oldest runnable queued image build. Registry
 * credentials are fetched before the transaction opens, then the row is
 * re-read with FOR UPDATE SKIP LOCKED and the attempt is re-checked. A missing
 * push credential provider result leaves the row queued and returns null, so
 * the default installation fails closed. A successful claim carries the cache
 * owner fields, the cache policy recorded on the job row, and the bounded
 * protected-owner snapshot for the claimed build's cell (§8.4); no snapshot is
 * returned when no job is claimed.
 */
export async function claimNextImageBuild(
  pool: Pool,
  runnerId: string,
  options: {
    leaseMs?: number
    /** Validated limits (main.ts parses them at startup); defaults otherwise. */
    limits?: BuildLimits
    pushCredentialProvider?: ImageBuildPushCredentialProvider
    /** Decrypts the app's sealed build environment into the claim response.
     * A build whose app has sealed variables is not claimable without it:
     * the claim fails closed (null, row stays QUEUED) rather than handing a
     * runner a job stripped of its build secrets. */
    secrets?: SecretsCipher
    metrics?: ImageBuildMetricsSink
  } = {}
): Promise<ImageBuildClaim | null> {
  const leaseMs = normalizeImageBuildLeaseMs(options.leaseMs)
  const limits = buildClaimLimits(options.limits ?? DEFAULT_BUILD_LIMITS)
  const provider = options.pushCredentialProvider ?? defaultImageBuildPushCredentialProvider
  // Each attempt is its own transaction, so each gets its own collector:
  // terminal metrics are emitted only after that transaction commits.
  const execute = async (
    terminal: TerminalCollector
  ): Promise<ImageBuildClaim | null | typeof SKIPPED_UNREADABLE | typeof CLAIM_RACED> => {
    // Requeue or fail expired leases before the unlocked scan, so a freshly
    // expired attempt is visible to the candidate query. The claim transaction
    // repeats this under its locks; the second pass is a no-op.
    const expired: TerminalCollector = []
    await inTransaction(pool, (client) => expireImageBuildLeasesWithClient(client, expired))
    emitImageBuildTerminals(options.metrics, expired)

    // Resolve the next candidate and its registry credentials before opening a
    // transaction. The provider may call another service, so it must not run
    // while the claim holds the team quota lock or a build row lock.
    const candidate = await scanImageBuildClaimCandidate(pool)
    if (!candidate) return null
    const credentials = normalizeImageBuildRegistryCredentials(
      await provider({
        buildId: candidate.buildId,
        deploymentId: candidate.deploymentId,
        teamId: candidate.teamId,
        cellId: candidate.cellId,
        containerId: candidate.containerId,
        containerName: candidate.containerName,
        attempt: candidate.attempt,
      })
    )
    // No registry credential means no claim. The row is left untouched and
    // stays QUEUED rather than being leased to a runner that could never
    // finish the push.
    if (!credentials) return null

    return inTransaction(pool, async (client) => {
      await expireImageBuildLeasesWithClient(client, terminal)
      // Take that team's build quota lock before locking any build row.
      // Enqueue takes the same lock and then supersedes queued rows, so
      // holding a row lock while waiting for the team lock could deadlock.
      // Under the lock, the running-build count below is current, so
      // concurrent claims for one team cannot exceed its `buildConcurrency`.
      await lockTeamBuildQuota(client, candidate.teamId)
      const selected = await client.query(
        `select b.*, c.name as container_name, c.cluster_id as container_cell_id,
                c.environment_id as container_environment_id,
                e.project_id as container_project_id,
                c.build_environment as container_build_environment,
                u.expires_at as context_expires_at
           ${runnableImageBuildsSql(true, true)}
          limit 1
          for update of b skip locked`,
        [IMAGE_BUILD_MAX_ATTEMPTS, DEFAULT_BUILD_CONCURRENCY, candidate.teamId, candidate.buildId]
      )
      const row = selected.rows[0] as SqlRow | undefined
      // The build was claimed, requeued, or deleted after the scan. Do not
      // lease it with credentials minted for a different attempt; scan again
      // so another runnable build can still be claimed by this runner.
      if (!row || Number(row.attempt_count) + 1 !== candidate.attempt) return CLAIM_RACED

      // Decrypt the app's sealed build environment for this claim only. The
      // values live on the container row (never the job row) and travel in
      // memory to the runner, which registers them with its redactor before
      // any child process starts (§4.2, §6).
      const sealedEnvironment =
        row.container_build_environment == null ? null : text(row.container_build_environment)
      if (sealedEnvironment !== null && !options.secrets) return null
      let buildEnvironment: BuildVariable[] = []
      if (sealedEnvironment) {
        try {
          buildEnvironment = readBuildEnvironment(
            options.secrets!,
            sealedEnvironment,
            secretContexts.containerBuildEnvironment(text(row.container_id))
          )
        } catch {
          // ignore: the build is failed below with a generic code; decryption
          // detail is deliberately not surfaced.
          // An undecryptable or invalid sealed environment (for example after a
          // key rotation) can never become claimable. Fail this build so it
          // does not sit at the head of the queue and starve every other team.
          // The error is deliberately generic: no ciphertext or parse detail.
          await failBuildWithClient(
            client,
            row,
            {
              errorCode: BUILD_ENV_UNREADABLE_CODE,
              errorMessage: BUILD_ENV_UNREADABLE_MESSAGE,
              step: 'claim',
              fromStatuses: ['QUEUED'],
            },
            terminal
          )
          return SKIPPED_UNREADABLE
        }
      }

      // Enqueue rejects build arguments that reuse a sealed secret name, but
      // the environment can change while the build waits. Re-check against the
      // environment this claim would deliver: a public build argument with a
      // secret's name would put the secret in image metadata (§9.2). The
      // message names no variable and carries no value.
      const queuedBuildArgs = (row.build_args as Record<string, string> | null) ?? {}
      const secretNames = secretBuildVariableNames(buildEnvironment)
      if (Object.keys(queuedBuildArgs).some((argName) => secretNames.has(argName))) {
        await failBuildWithClient(
          client,
          row,
          {
            errorCode: BUILD_ARG_SECRET_COLLISION_CODE,
            errorMessage: BUILD_ARG_SECRET_COLLISION_MESSAGE,
            step: 'claim',
            fromStatuses: ['QUEUED'],
          },
          terminal
        )
        return SKIPPED_UNREADABLE
      }

      const buildId = text(row.build_id)
      const deploymentId = text(row.deployment_id)
      const teamId = text(row.team_id)
      const cellId = text(row.cell_id)
      const containerName = text(row.container_name)
      // Equal to `candidate.attempt`, checked above.
      const attempt = Number(row.attempt_count) + 1

      const updated = await client.query(
        `update plane_image_builds
          set status='PREPARING', runner_id=$2, claimed_at=now(), heartbeat_at=now(),
              lease_expires_at=now() + ($3::int * interval '1 millisecond'),
              attempt_count=attempt_count+1, updated_at=now()
        where build_id=$1 and status='QUEUED'
        returning *`,
        [buildId, runnerId, leaseMs]
      )
      const claimed = updated.rows[0] as SqlRow | undefined
      if (!claimed) return null
      const leaseExpiresAt = timestamp(claimed.lease_expires_at)
      if (!leaseExpiresAt) throw new OfControlError(500, 'Image build claim did not round-trip')
      const projectId = nullableText(row.container_project_id)
      const environmentId = nullableText(row.container_environment_id)
      const containerId = text(row.container_id)
      // A claim without complete owner fields is a cache-off build (§12): the
      // runner must never invent an owner, so force the recorded policy off.
      const cacheOwner = imageBuildCacheOwner({ teamId, projectId, environmentId, containerId })
      const cachePolicy: ImageBuildCachePolicy = cacheOwner
        ? normalizeImageBuildCachePolicy(claimed.cache_policy)
        : { mode: 'off' }
      await insertBuildEvent(client, buildId, {
        state: 'PREPARING',
        step: 'claim',
        message: 'image build claimed',
        metadata: { attempt, leaseExpiresAt, cacheMode: cachePolicy.mode },
      })
      // Bounded queued-owner snapshot for eviction protection (§8.4): the
      // distinct owners of every queued or building build on the claimed
      // build's cell, including this claim. Only identifier columns are
      // selected, so the snapshot cannot carry a secret-derived value.
      const protectedRows = await client.query(
        `select b.team_id, e.project_id, c.environment_id, b.container_id
           from plane_image_builds b
           join plane_containers c on c.container_id=b.container_id
           join plane_project_environments e on e.environment_id=c.environment_id
          where b.cell_id=$1
            and b.status in ('QUEUED','PREPARING','BUILDING','PUSHING')
            and c.deleted_at is null
          order by b.team_id asc, e.project_id asc, c.environment_id asc, b.container_id asc
          limit $2`,
        [cellId, IMAGE_BUILD_PROTECTED_OWNERS_LIMIT]
      )
      const protectedOwners = normalizeProtectedOwners(
        (protectedRows.rows as SqlRow[]).map((ownerRow) => ({
          teamId: nullableText(ownerRow.team_id),
          projectId: nullableText(ownerRow.project_id),
          environmentId: nullableText(ownerRow.environment_id),
          containerId: nullableText(ownerRow.container_id),
        }))
      )
      return {
        buildId,
        runnerId,
        status: 'PREPARING',
        deploymentId,
        teamId,
        projectId,
        environmentId,
        cellId,
        containerId,
        containerName,
        strategy: text(claimed.strategy),
        strategyVersion: text(claimed.strategy_version),
        strategyPreference: nullableText(claimed.strategy_preference) ?? text(claimed.strategy),
        framework: nullableText(claimed.framework),
        templateId: nullableText(claimed.template_id),
        detection: (claimed.detection as AppBuildDetection | null) ?? null,
        effectiveDockerfile: nullableText(claimed.effective_dockerfile),
        baseImages: Array.isArray(claimed.base_images)
          ? (claimed.base_images as AppBaseImagePin[])
          : [],
        overrides: (claimed.build_overrides as AppBuildOverrides | null) ?? {},
        context: {
          sha256: text(claimed.source_ref),
          bytes: Number(claimed.source_bytes),
          expiresAt: timestamp(row.context_expires_at) ?? new Date(0).toISOString(),
        },
        dockerfile: text(claimed.dockerfile_path),
        target: nullableText(claimed.target),
        buildArgs: (claimed.build_args as Record<string, string> | null) ?? {},
        // Memory-only: decrypted above from the container's sealed column.
        // Runtime container secrets are never substituted into a build.
        buildEnvironment,
        push: {
          ...credentials,
          repository: `${teamId}/${containerName}`,
          tag: `build-${buildId}`,
        },
        limits,
        cachePolicy,
        protectedOwners,
        attempt,
        leaseExpiresAt,
        heartbeatIntervalMs: Math.floor(leaseMs / 5),
      }
    })
  }
  try {
    // A build failed at claim (unreadable sealed environment or a build
    // argument colliding with a secret) commits on its own, and a candidate
    // taken by another runner after the scan is passed over; either way the
    // scan continues so the next runnable build is still claimed.
    for (let skipped = 0; skipped < CLAIM_MAX_UNREADABLE_SKIPS; skipped++) {
      const terminal: TerminalCollector = []
      const claim = await execute(terminal)
      emitImageBuildTerminals(options.metrics, terminal)
      if (claim !== SKIPPED_UNREADABLE && claim !== CLAIM_RACED) return claim
    }
    return null
  } catch (error) {
    const pgError = error as { code?: unknown; constraint?: unknown }
    if (
      pgError.code === '23505' &&
      pgError.constraint === 'plane_image_builds_one_active_per_container'
    ) {
      return null
    }
    throw error
  }
}

export interface ImageBuildMutationInput {
  runnerId: string
  attempt: number
}

export async function heartbeatImageBuild(
  pool: Pool,
  buildId: string,
  input: ImageBuildMutationInput,
  options: { leaseMs?: number; metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildAttemptView> {
  const leaseMs = normalizeImageBuildLeaseMs(options.leaseMs)
  const terminal: TerminalCollector = []
  const view = await inTransaction(pool, async (client) => {
    await lockImageBuildAttempt(client, buildId, input.runnerId, input.attempt, terminal)
    const updated = await client.query(
      `update plane_image_builds
          set heartbeat_at=now(),
              lease_expires_at=now() + ($2::int * interval '1 millisecond'),
              updated_at=now()
        where build_id=$1
        returning *`,
      [buildId, leaseMs]
    )
    return attemptView(client, updated.rows[0] as SqlRow)
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return view
}

export interface ImageBuildStateInput extends ImageBuildMutationInput {
  state: ImageBuildProgressStatus
  step?: string
  message?: string | null
  metadata?: JsonObject
  /** The strategy the runner resolved for this attempt (`auto` builds). */
  resolvedStrategy?: ImageBuildResolvedStrategy | null
  /** Detected framework, when the runner did not send a full detection. */
  framework?: string | null
  /** Rendered template id, when the runner did not send a full detection. */
  templateId?: string | null
  /** Bounded detection evidence (image build pipeline §10). */
  detection?: AppBuildDetection | null
  /** The exact Dockerfile bytes the builder used, capped at 256 KiB. */
  effectiveDockerfile?: string | null
  /** Base images pinned into a generated Dockerfile. */
  baseImages?: AppBaseImagePin[] | null
}

export async function transitionImageBuildState(
  pool: Pool,
  buildId: string,
  input: ImageBuildStateInput,
  options: { leaseMs?: number; metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildAttemptView> {
  const leaseMs = normalizeImageBuildLeaseMs(options.leaseMs)
  const terminal: TerminalCollector = []
  const view = await inTransaction(pool, async (client) => {
    const row = await lockImageBuildAttempt(
      client,
      buildId,
      input.runnerId,
      input.attempt,
      terminal
    )
    const current = text(row.status) as ImageBuildProgressStatus
    const order: Record<ImageBuildProgressStatus, number> = {
      PREPARING: 1,
      BUILDING: 2,
      PUSHING: 3,
    }
    const allowed = input.state === current || order[input.state] === order[current] + 1
    if (!allowed) {
      throw new OfControlError(
        409,
        `Image build cannot transition from ${current} to ${input.state}`,
        'OF_BUILD_STATE_INVALID'
      )
    }
    // Runner-reported resolution (image build pipeline §10): every field is
    // optional, and an omitted field keeps the stored value. Detection wins
    // over the standalone framework/template fields when both are sent.
    let resolvedStrategy: ImageBuildResolvedStrategy | null = null
    if (input.resolvedStrategy != null) {
      if (input.resolvedStrategy !== 'dockerfile' && input.resolvedStrategy !== 'generated') {
        throw buildOverridesInvalid(
          `Unsupported resolved build strategy: ${String(input.resolvedStrategy)}`
        )
      }
      resolvedStrategy = input.resolvedStrategy
    }
    let framework: string | null = null
    if (input.framework != null) {
      if (!(SUPPORTED_FRAMEWORKS as readonly string[]).includes(input.framework)) {
        throw detectionInvalid(`Unsupported detected framework: ${input.framework}`)
      }
      framework = input.framework
    }
    let templateId: string | null = null
    if (input.templateId != null) {
      if (!TEMPLATE_ID.test(input.templateId)) {
        throw detectionInvalid('templateId is invalid')
      }
      templateId = input.templateId
    }
    let detectionJson: string | null = null
    if (input.detection != null) {
      const detection = normalizeImageBuildDetection(input.detection)
      detectionJson = JSON.stringify(detection)
      framework = detection.framework ?? framework
      templateId = detection.templateId ?? templateId
    }
    const effectiveDockerfile =
      input.effectiveDockerfile == null
        ? null
        : normalizeEffectiveDockerfile(input.effectiveDockerfile)
    const baseImages = normalizeImageBuildBaseImages(input.baseImages)
    const resolvedVersion = resolvedStrategy
      ? imageBuildStrategyVersionForResolved(resolvedStrategy)
      : null
    const updated = await client.query(
      `update plane_image_builds
          set status=$2, heartbeat_at=now(),
              lease_expires_at=now() + ($3::int * interval '1 millisecond'),
              strategy=coalesce($4::text, strategy),
              strategy_version=coalesce($5::text, strategy_version),
              framework=coalesce($6::text, framework),
              template_id=coalesce($7::text, template_id),
              detection=coalesce($8::jsonb, detection),
              effective_dockerfile=coalesce($9::text, effective_dockerfile),
              base_images=coalesce($10::jsonb, base_images),
              updated_at=now()
        where build_id=$1
        returning *`,
      [
        buildId,
        input.state,
        leaseMs,
        resolvedStrategy,
        resolvedVersion,
        framework,
        templateId,
        detectionJson,
        effectiveDockerfile,
        baseImages === null ? null : JSON.stringify(baseImages),
      ]
    )
    const metadata = {
      ...(input.metadata ?? {}),
      attempt: input.attempt,
      // Resolution summary only: the full detection and Dockerfile live on the
      // build row, never in the bounded transition event.
      ...(resolvedStrategy ? { resolvedStrategy } : {}),
      ...(framework ? { framework } : {}),
      ...(templateId ? { templateId } : {}),
      ...(effectiveDockerfile != null
        ? { effectiveDockerfileBytes: Buffer.byteLength(effectiveDockerfile, 'utf8') }
        : {}),
      ...(baseImages != null ? { baseImageCount: baseImages.length } : {}),
    }
    assertEventMetadataSize(metadata)
    await insertBuildEvent(client, buildId, {
      state: input.state,
      step: input.step ?? 'state',
      message: input.message ?? null,
      metadata,
    })
    await enqueueAppPreviewBuildProgressCommitStatus(client, buildId, input.state)
    return attemptView(client, updated.rows[0] as SqlRow)
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return view
}

export interface ImageBuildContextAccess {
  storageKey: string
  sha256: string
  bytes: number
  expiresAt: string
}

/** Fence and resolve the one build-owned context object. The object key is
 * derived from buildId through the build row/upload digest; the runner never
 * supplies an arbitrary object key or signed URL. */
export async function lockImageBuildContext(
  pool: Pool,
  buildId: string,
  input: ImageBuildMutationInput,
  options: { metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildContextAccess> {
  const terminal: TerminalCollector = []
  const access = await inTransaction(pool, async (client) => {
    const row = await lockImageBuildAttempt(
      client,
      buildId,
      input.runnerId,
      input.attempt,
      terminal
    )
    const uploads = await client.query(
      `select u.storage_key, u.sha256, u.bytes, u.expires_at
         from plane_container_uploads u
         join plane_containers c
           on c.team_id=u.team_id and c.cluster_id=u.cell_id and c.name=u.container_name
        where c.container_id=$1
          and u.team_id=$2 and u.cell_id=$3 and u.sha256=$4 and u.status='READY'
        limit 1`,
      [text(row.container_id), text(row.team_id), text(row.cell_id), text(row.source_ref)]
    )
    const upload = uploads.rows[0] as SqlRow | undefined
    if (!upload || new Date(String(upload.expires_at)).getTime() <= Date.now()) {
      throw new OfControlError(410, 'Build context upload has expired', 'OF_BUILD_CONTEXT_EXPIRED')
    }
    return {
      storageKey: text(upload.storage_key),
      sha256: text(upload.sha256),
      bytes: Number(upload.bytes),
      expiresAt: timestamp(upload.expires_at) ?? new Date(0).toISOString(),
    }
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return access
}

const STAGE_STATUSES: Record<ImageBuildStage, readonly ImageBuildProgressStatus[]> = {
  prepare: ['PREPARING'],
  build: ['BUILDING'],
  push: ['PUSHING'],
}

export interface ImageBuildStageLogInput extends ImageBuildMutationInput {
  stage: ImageBuildStage
  stdout: string
  stderr: string
  truncated: boolean
}

export async function recordImageBuildStageLog(
  pool: Pool,
  buildId: string,
  input: ImageBuildStageLogInput,
  options: { metrics?: ImageBuildMetricsSink } = {}
): Promise<{ stage: ImageBuildStage; attempt: number }> {
  const terminal: TerminalCollector = []
  const written = await inTransaction(pool, async (client) => {
    const row = await lockImageBuildAttempt(
      client,
      buildId,
      input.runnerId,
      input.attempt,
      terminal
    )
    if (!STAGE_STATUSES[input.stage].includes(text(row.status) as ImageBuildProgressStatus)) {
      throw new OfControlError(
        409,
        `Image build is not in the ${input.stage} stage`,
        'OF_BUILD_STAGE_INVALID'
      )
    }
    const written = await client.query(
      `insert into plane_build_stage_logs(build_id,attempt,stage,stdout,stderr,truncated)
       values ($1,$2,$3,$4,$5,$6)
       on conflict(build_id,attempt,stage) do nothing
       returning stage`,
      [buildId, input.attempt, input.stage, input.stdout, input.stderr, input.truncated]
    )
    if ((written.rowCount ?? 0) === 0) {
      const same = await client.query(
        `select 1 from plane_build_stage_logs
          where build_id=$1 and attempt=$2 and stage=$3 and stdout=$4 and stderr=$5 and truncated=$6`,
        [buildId, input.attempt, input.stage, input.stdout, input.stderr, input.truncated]
      )
      if ((same.rowCount ?? 0) === 0) {
        throw new OfControlError(
          409,
          'Stage output already recorded for this attempt',
          'OF_BUILD_STAGE_LOG_CONFLICT'
        )
      }
    }
    return { stage: input.stage, attempt: input.attempt }
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return written
}

export interface ImageBuildFailInput extends ImageBuildMutationInput {
  errorCode: string
  errorMessage: string | null
  step?: string
  message?: string | null
  metadata?: JsonObject
}

/** Terminal runner report. Activation is deliberately untouched, so the
 * previous deployment keeps serving. */
export async function failImageBuild(
  pool: Pool,
  buildId: string,
  input: ImageBuildFailInput,
  options: {
    metrics?: ImageBuildMetricsSink
    notificationSecrets?: readonly (string | null | undefined)[]
  } = {}
): Promise<ImageBuildAttemptView> {
  const terminal: TerminalCollector = []
  const view = await inTransaction(pool, async (client) => {
    const row = await lockImageBuildAttempt(
      client,
      buildId,
      input.runnerId,
      input.attempt,
      terminal
    )
    let terminalStatus: TerminalBuildStatus = 'FAILED'
    if (input.errorCode === 'CANCELED') {
      if (row.cancel_requested_at == null) {
        throw new OfControlError(
          409,
          'Build cancellation was not requested',
          'OF_BUILD_CANCEL_NOT_REQUESTED'
        )
      }
      terminalStatus = 'CANCELED'
    } else if (input.errorCode === 'SUPERSEDED') {
      if (!(await supersedeRequested(client, row))) {
        throw new OfControlError(
          409,
          'Build supersede was not requested',
          'OF_BUILD_SUPERSEDE_NOT_REQUESTED'
        )
      }
      terminalStatus = 'SUPERSEDED'
    }
    const errorMessage =
      input.errorMessage ??
      (terminalStatus === 'CANCELED'
        ? 'canceled by operator'
        : terminalStatus === 'SUPERSEDED'
          ? 'build superseded by a newer build'
          : null)
    const failed = await terminalBuildWithClient(
      client,
      row,
      {
        status: terminalStatus,
        errorCode: input.errorCode,
        errorMessage,
        step: input.step ?? 'runner-report',
        message: input.message ?? errorMessage,
        metadata: { ...(input.metadata ?? {}), attempt: input.attempt },
        secrets: options.notificationSecrets,
      },
      terminal
    )
    if (!failed) throw buildAttemptFenceError()
    const updated = await client.query('select * from plane_image_builds where build_id=$1', [
      buildId,
    ])
    return attemptView(client, updated.rows[0] as SqlRow)
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return view
}

/**
 * Release a claimed attempt without a terminal runner-reported failure, so
 * a runner that shuts down mid-build requeues the build instead of failing
 * the user's deployment. Semantics mirror lease expiry: an attempt below
 * the budget returns to QUEUED (the linked deployment stays BUILDING), and
 * releasing the final attempt fails it with BUILD_LEASE_EXPIRED. A release
 * that races an operator cancellation or a superseding build acknowledges
 * that terminal intent instead of requeueing the build.
 */
export async function releaseImageBuild(
  pool: Pool,
  buildId: string,
  input: ImageBuildMutationInput,
  options: { metrics?: ImageBuildMetricsSink } = {}
): Promise<ImageBuildAttemptView> {
  const terminal: TerminalCollector = []
  const view = await inTransaction(pool, async (client) => {
    const row = await lockImageBuildAttempt(
      client,
      buildId,
      input.runnerId,
      input.attempt,
      terminal
    )
    const attempt = Number(row.attempt_count)
    if (row.cancel_requested_at != null) {
      const failed = await failBuildWithClient(
        client,
        row,
        {
          errorCode: 'CANCELED',
          errorMessage: 'canceled by operator',
          step: 'runner-release',
          message: 'build runner released a canceled attempt',
          metadata: { attempt, releasedAttempt: attempt },
        },
        terminal
      )
      if (!failed) throw buildAttemptFenceError()
    } else if (await supersedeRequested(client, row)) {
      const failed = await failBuildWithClient(
        client,
        row,
        {
          errorCode: 'SUPERSEDED',
          errorMessage: 'build superseded by a newer build',
          step: 'runner-release',
          message: 'build runner released a superseded attempt',
          metadata: { attempt, releasedAttempt: attempt },
        },
        terminal
      )
      if (!failed) throw buildAttemptFenceError()
    } else if (attempt < IMAGE_BUILD_MAX_ATTEMPTS) {
      const released = await client.query(
        `update plane_image_builds
            set status='QUEUED', runner_id=null, claimed_at=null, lease_expires_at=null,
                heartbeat_at=null, updated_at=now()
          where build_id=$1 and status in ('PREPARING','BUILDING','PUSHING')
          returning *`,
        [buildId]
      )
      const releasedRow = released.rows[0] as SqlRow | undefined
      if (!releasedRow) throw buildAttemptFenceError()
      await insertBuildEvent(client, buildId, {
        state: 'QUEUED',
        step: 'runner-release',
        message: 'build runner released the lease on shutdown; attempt requeued',
        metadata: { releasedAttempt: attempt },
      })
      return attemptView(client, releasedRow)
    } else {
      const failed = await failBuildWithClient(
        client,
        row,
        {
          errorCode: 'BUILD_LEASE_EXPIRED',
          errorMessage: BUILD_LEASE_EXPIRED_MESSAGE,
          step: 'runner-release',
          message: 'build runner released its final attempt; attempt budget exhausted',
          metadata: { releasedAttempt: attempt },
        },
        terminal
      )
      if (!failed) throw buildAttemptFenceError()
    }
    const updated = await client.query('select * from plane_image_builds where build_id=$1', [
      buildId,
    ])
    return attemptView(client, updated.rows[0] as SqlRow)
  })
  emitImageBuildTerminals(options.metrics, terminal)
  return view
}
