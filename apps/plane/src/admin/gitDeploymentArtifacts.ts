import type { Hono } from 'hono'
import { z } from 'zod'
import {
  OfControlError,
  bundleKeyFor,
  canonicalJson,
  RUNTIME_MAX_BUNDLE_BYTES,
  RUNTIME_MAX_MODULE_BYTES,
  RUNTIME_MAX_MODULES,
  RUNTIME_MAX_STORED_BYTES,
  verifyRuntimeBundle,
  type RuntimeModuleType,
} from 'openflare-control'
import {
  DEFAULT_GIT_DEPLOYMENT_LEASE_MS,
  appendGitDeploymentEvent,
  lockGitDeploymentForArtifactAccess,
  mapGitDeployment,
  type GitDeploymentStatus,
} from '../gitDeployments.js'
import { deploymentForUpdate } from '../gitDeploymentPersistence.js'
import { assertPreviewVersionAllowed, previewForWorker } from '../gitPreviews.js'
import { createPlaneCellTx } from '../store.js'
import { publishCellInTransaction } from '../publish.js'
import {
  PLANE_ASSET_FILES_MAX,
  PLANE_ASSET_OBJECT_MAX,
  parsePlaneAssetManifest,
  uploadPlaneAssetManifest,
  uploadPlaneAssetObject,
} from './assets.js'
import { uploadPlaneBundle } from './bundles.js'
import {
  type AdminDeps,
  digest,
  flagshipLockKey,
  isUniqueViolation,
  key as bindingKey,
  parse,
  readBody,
  readBoundedStream,
  readJson,
  resourceId,
  s,
  sha256,
} from './context.js'
import {
  applyFlagshipApps,
  applyHostnameArchive,
  applyWorkflowArchive,
} from './gitDeploymentExtras.js'
import { activateVersionInTransaction, createVersion, versionBody } from './workers.js'
import { acquireAdvisoryXactLocks, versionAdmissionLockKeys } from './workerVersionLocks.js'
import { MAX_SOURCE_MAP_BYTES } from '../sourceMaps.js'
import { UndeclaredStorageBindingError } from '../versionBindingTargets.js'
import { workerVersionWire } from './workerVersionIdentifiers.js'

const runnerId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)

// of-config's runtime bundle bounds. These are enforced again at deploy time
// because `verifyRuntimeBundle` intentionally proves digest integrity, not the
// full artifact acceptance policy.
const RUNTIME_MAX_MODULE_NAME_BYTES = 512
const RUNTIME_MAX_COMPAT_FLAGS = 32

const artifactModule = z
  .object({
    name: z.string().min(1).max(RUNTIME_MAX_MODULE_NAME_BYTES),
    type: z.enum(['esModule', 'commonJs', 'text', 'json', 'data', 'wasm']),
    size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    sha256: digest,
  })
  .strict()

type ArtifactModule = z.output<typeof artifactModule>

/*
 * The management version schema intentionally has convenience defaults. The
 * artifact boundary does not: the trusted runner must transmit the exact
 * normalized activation input (empty arrays/objects included), because this
 * metadata is what later rollback reactivates. `removeDefault()` keeps the
 * underlying validators shared with the management API while making key
 * presence explicit at this boundary.
 */
const artifactVersionBody = versionBody.extend({
  bundleBytes: z.number().int().min(1),
  mainModule: z.string().min(1).max(RUNTIME_MAX_MODULE_NAME_BYTES),
  modules: z.array(artifactModule).min(1).max(RUNTIME_MAX_MODULES),
  compatibilityDate: versionBody.shape.compatibilityDate.removeDefault(),
  compatibilityFlags: versionBody.shape.compatibilityFlags.removeDefault(),
  crons: versionBody.shape.crons.removeDefault(),
  vars: versionBody.shape.vars.removeDefault(),
  bindings: versionBody.shape.bindings.removeDefault(),
})

const artifactAssetObject = z
  .object({
    digest,
    bytes: z.number().int().min(0).max(PLANE_ASSET_OBJECT_MAX),
  })
  .strict()

const artifactAssets = z
  .object({
    manifestDigest: digest,
    objects: z.array(artifactAssetObject).max(PLANE_ASSET_FILES_MAX),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const [index, object] of value.objects.entries()) {
      if (index > 0 && value.objects[index - 1]!.digest >= object.digest) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['objects', index, 'digest'],
          message: 'asset object digests must be sorted and unique',
        })
      }
    }
  })

const deployBody = z
  .object({
    runnerId,
    /** Digest of the validated artifact tree, attested by the trusted runner. */
    artifactDigest: digest,
    version: artifactVersionBody,
    /**
     * Exact sorted secret-key requirements from the artifact. Values never
     * cross this API; matching worker-level secrets must already exist and
     * are synthesized into desired state by the normal plane pipeline.
     */
    secretBindings: z.array(bindingKey).max(64),
    /** Exact object closure of the artifact asset manifest (omitted for no assets). */
    assets: artifactAssets.optional(),
    /** Optional deployment declarations accepted from the trusted runner. */
    workflows: z.array(z.unknown()).max(32).optional(),
    hostnames: z.unknown().optional(),
    flagshipApps: z.array(z.unknown()).max(64).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const [index, name] of value.secretBindings.entries()) {
      if (index > 0 && value.secretBindings[index - 1]! >= name) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['secretBindings', index],
          message: 'secretBindings must be sorted and unique',
        })
      }
    }
  })

interface JobScope {
  readonly cellId: string
  readonly teamId: string
  readonly workerId: string
  readonly workerName: string
}

const jobScope = (row: Record<string, unknown>): JobScope => ({
  cellId: String(row.cell_id),
  teamId: String(row.team_id),
  workerId: String(row.worker_id),
  workerName: String(row.worker_name),
})

/**
 * Point-in-time ownership/state/lease check used around inert object uploads.
 * Uploads deliberately do not hold the job row across large object I/O: doing
 * so would block heartbeats. A post-upload check catches cancellation or lease
 * loss that raced the write; bytes that were already stored remain inert,
 * content-addressed, and reusable/garbage-collectable.
 */
async function assertArtifactJobAccess(
  deps: AdminDeps,
  jobId: string,
  runner: string,
  action: string,
  statuses: readonly GitDeploymentStatus[]
): Promise<JobScope> {
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    const row = await lockGitDeploymentForArtifactAccess(client, jobId, runner, {
      statuses,
      action,
      rejectCancelRequested: true,
    })
    const scope = jobScope(row)
    await client.query('commit')
    return scope
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
}

function artifactRunnerId(c: { req: { header: (name: string) => string | undefined } }): string {
  return parse(runnerId, c.req.header('x-git-runner-id') ?? '')
}

async function readStoredBundle(deps: AdminDeps, bundleDigest: string): Promise<Uint8Array> {
  const object = await deps.bundleStore.get(bundleKeyFor(bundleDigest))
  if (!object) {
    throw new OfControlError(409, 'Bundle content is missing', 'OF_BUNDLE_NOT_UPLOADED')
  }
  const max = deps.maxBundleBytes ?? 128 * 1024 * 1024
  if (object.bytes !== null && object.bytes > max) {
    throw new OfControlError(409, 'Stored bundle exceeds the bundle size limit')
  }
  return readBoundedStream(
    object.stream,
    max,
    new OfControlError(409, 'Stored bundle exceeds the bundle size limit')
  )
}

const TEXT_MODULE_TYPES: ReadonlySet<RuntimeModuleType> = new Set([
  'esModule',
  'commonJs',
  'text',
  'json',
])

/** Derive the artifact module table from a verified runtime bundle stored document. */
function runtimeModuleTable(stored: unknown): ArtifactModule[] {
  const doc = stored as {
    modules?: readonly {
      name?: unknown
      type?: RuntimeModuleType
      text?: unknown
      dataBase64?: unknown
    }[]
  }
  const out: ArtifactModule[] = []
  for (const module of doc.modules ?? []) {
    let content: Buffer
    if (TEXT_MODULE_TYPES.has(module.type as RuntimeModuleType)) {
      content = Buffer.from(String(module.text), 'utf8')
    } else {
      content = Buffer.from(String(module.dataBase64), 'base64')
    }
    out.push({
      name: String(module.name),
      type: module.type as RuntimeModuleType,
      size: content.byteLength,
      sha256: sha256(content),
    })
  }
  return out
}

function sameModuleTable(
  left: readonly ArtifactModule[],
  right: readonly ArtifactModule[]
): boolean {
  return (
    left.length === right.length &&
    left.every((module, index) => {
      const other = right[index]
      return (
        other !== undefined &&
        module.name === other.name &&
        module.type === other.type &&
        module.size === other.size &&
        module.sha256 === other.sha256
      )
    })
  )
}

function inconsistent(message: string): never {
  throw new OfControlError(400, message, 'OF_GIT_ARTIFACT_INCONSISTENT')
}

function invalidStoredBundle(message = 'Stored bundle is not a valid runtime bundle'): never {
  throw new OfControlError(409, message, 'OF_GIT_ARTIFACT_BUNDLE_INVALID')
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((key) => key in value)
}

function validRuntimeCompatDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day <= days[month - 1]!
}

export function validRuntimeModuleName(value: string): boolean {
  const bytes = Buffer.from(value, 'utf8')
  return (
    value.length > 0 &&
    bytes.byteLength <= RUNTIME_MAX_MODULE_NAME_BYTES &&
    !value.includes('\\') &&
    !value.includes(':') &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.includes('//') &&
    !value.split('/').some((segment) => segment === '.' || segment === '..') &&
    [...bytes].every((byte) => (byte >= 0x20 && byte <= 0x7e) || byte >= 0x80)
  )
}

function decodeRuntimeBase64(value: string): Buffer | null {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return null
  }
  const decoded = Buffer.from(value, 'base64')
  // Rust's canonical base64 decoder rejects non-zero trailing bits. Node's
  // decoder is lenient, so round-trip the canonical spelling explicitly.
  if (value.length > 0 && decoded.toString('base64') !== value) return null
  return decoded
}

/**
 * Enforce the runtime/artifact bundle acceptance policy, not just digest
 * integrity: canonical stored JSON, exact wire shape, real compatibility
 * dates, path-safe unique module names, content sizes, canonical JSON module
 * text, and canonical base64. The runtime performs these checks again before
 * execution; the plane must not publish a version the runtime will reject.
 */
function validateStoredRuntimeBundleSemantics(bytes: Uint8Array, stored: unknown): void {
  if (bytes.byteLength > RUNTIME_MAX_STORED_BYTES) invalidStoredBundle()
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) invalidStoredBundle()
  if (Buffer.from(canonicalJson(stored), 'utf8').compare(Buffer.from(bytes)) !== 0) {
    invalidStoredBundle('Stored bundle is not canonical JSON')
  }
  const doc = stored as Record<string, unknown>
  if (
    !exactKeys(doc, [
      'compatibilityDate',
      'compatibilityFlags',
      'digest',
      'mainModule',
      'modules',
      'schemaVersion',
    ]) ||
    doc.schemaVersion !== 1 ||
    typeof doc.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(doc.digest) ||
    typeof doc.mainModule !== 'string' ||
    typeof doc.compatibilityDate !== 'string' ||
    !validRuntimeCompatDate(doc.compatibilityDate) ||
    !validRuntimeModuleName(doc.mainModule) ||
    !Array.isArray(doc.compatibilityFlags) ||
    doc.compatibilityFlags.length > RUNTIME_MAX_COMPAT_FLAGS ||
    doc.compatibilityFlags.some(
      (flag) => typeof flag !== 'string' || !/^[A-Za-z0-9_+.-]{1,64}$/.test(flag)
    ) ||
    !Array.isArray(doc.modules) ||
    doc.modules.length === 0 ||
    doc.modules.length > RUNTIME_MAX_MODULES
  ) {
    invalidStoredBundle()
  }

  const names = new Set<string>()
  const foldedNames = new Set<string>()
  let totalBytes = 0
  for (const raw of doc.modules as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalidStoredBundle()
    const module = raw as Record<string, unknown>
    const type = module.type
    const isText = type === 'esModule' || type === 'commonJs' || type === 'text' || type === 'json'
    const isBinary = type === 'data' || type === 'wasm'
    if (
      (!isText && !isBinary) ||
      typeof module.name !== 'string' ||
      !validRuntimeModuleName(module.name) ||
      !exactKeys(module, isText ? ['name', 'text', 'type'] : ['dataBase64', 'name', 'type'])
    ) {
      invalidStoredBundle()
    }
    const name = module.name as string
    if (!names.add(name) || !foldedNames.add(name.toLowerCase())) invalidStoredBundle()

    let content: Buffer
    if (isText) {
      if (typeof module.text !== 'string') invalidStoredBundle()
      if (type === 'json') {
        try {
          if (canonicalJson(JSON.parse(module.text)) !== module.text) invalidStoredBundle()
        } catch (error) {
          if (error instanceof OfControlError) throw error
          invalidStoredBundle()
        }
      }
      content = Buffer.from(module.text, 'utf8')
    } else {
      if (typeof module.dataBase64 !== 'string') invalidStoredBundle()
      const decoded = decodeRuntimeBase64(module.dataBase64)
      if (decoded === null) invalidStoredBundle()
      content = decoded
    }
    if (content.byteLength > RUNTIME_MAX_MODULE_BYTES) invalidStoredBundle()
    totalBytes += content.byteLength
    if (totalBytes > RUNTIME_MAX_BUNDLE_BYTES) invalidStoredBundle()
  }
  if (!names.has(doc.mainModule as string)) invalidStoredBundle()
  const folded = [...foldedNames]
  for (const a of folded) {
    for (const b of folded) {
      if (b.length > a.length && b.startsWith(`${a}/`)) invalidStoredBundle()
    }
  }
}

/**
 * Exact decoded length of a canonical base64 string without decoding it.
 * `decodeRuntimeBase64` accepts only canonical padded base64, so the length
 * arithmetic is exact for every value the full validation would decode; a
 * non-canonical value is rejected downstream regardless, which makes the
 * approximation here safe to use for early rejection only.
 */
function base64DecodedByteLength(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return Math.floor(value.length / 4) * 3 - padding
}

/**
 * Byte-cap pre-flight, deliberately cheaper than the canonical rebuild both
 * the semantic validation and the digest verification perform: one arithmetic
 * pass over the module list with no decoding, parsing or allocation. Every
 * cap enforced here is re-enforced exactly by the semantic validation, so the
 * pre-flight can only ever reject earlier — never differently.
 */
function enforceRuntimeBundleByteCapsBeforeRebuild(stored: unknown): void {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) invalidStoredBundle()
  const modules = (stored as Record<string, unknown>).modules
  if (!Array.isArray(modules)) invalidStoredBundle()
  let totalBytes = 0
  for (const raw of modules) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalidStoredBundle()
    const module = raw as Record<string, unknown>
    let size: number
    if (typeof module.text === 'string') {
      size = Buffer.byteLength(module.text, 'utf8')
    } else if (typeof module.dataBase64 === 'string') {
      size = base64DecodedByteLength(module.dataBase64)
    } else {
      invalidStoredBundle()
    }
    if ((size as number) > RUNTIME_MAX_MODULE_BYTES) {
      invalidStoredBundle('Stored bundle module exceeds the 64 MiB per-module limit')
    }
    totalBytes += size as number
    if (totalBytes > RUNTIME_MAX_BUNDLE_BYTES) {
      invalidStoredBundle('Stored bundle modules exceed the 64 MiB total limit')
    }
  }
}

function parseAndValidateRuntimeBundle(digestValue: string, bytes: Uint8Array): unknown {
  // The raw stored cap is enforceable before parsing anything, and the
  // decoded byte caps are enforceable with arithmetic alone — both must fire
  // before the expensive canonical rebuilds, or an oversized document spends
  // several full parse/canonicalize passes only to be rejected anyway.
  if (bytes.byteLength > RUNTIME_MAX_STORED_BYTES) {
    invalidStoredBundle('Stored bundle exceeds the 96 MiB raw size limit')
  }
  let stored: unknown
  try {
    stored = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    invalidStoredBundle()
  }
  enforceRuntimeBundleByteCapsBeforeRebuild(stored)
  validateStoredRuntimeBundleSemantics(bytes, stored)
  if (!verifyRuntimeBundle(digestValue, bytes)) invalidStoredBundle()
  return stored
}

/**
 * Artifact-format rules that are stricter than the general management API:
 * service props use the runtime artifact's 8 KiB object limit, and
 * run_worker_first uses the Rust validator's exact printable-rule grammar.
 */
function validateArtifactDeploymentRules(version: z.output<typeof artifactVersionBody>): void {
  for (const binding of version.bindings) {
    if (binding.type === 'SECRET') {
      inconsistent('secret bindings must be supplied in the sorted secretBindings input')
    }
    if (binding.type !== 'SERVICE' || binding.props == null) continue
    if (Buffer.byteLength(binding.props, 'utf8') > 8 * 1024) {
      inconsistent(`service binding props exceed 8192 bytes: ${binding.name}`)
    }
    try {
      const parsed: unknown = JSON.parse(binding.props)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        inconsistent(`service binding props must be a JSON object: ${binding.name}`)
      }
    } catch (error) {
      if (error instanceof OfControlError) throw error
      inconsistent(`service binding props must be valid JSON: ${binding.name}`)
    }
  }

  const hasAssetsBinding = version.bindings.some((binding) => binding.type === 'ASSETS')
  const rules = version.assetsRunWorkerFirst ?? []
  if (!hasAssetsBinding && (version.assetsRouting != null || rules.length > 0)) {
    inconsistent('asset routing is present without an ASSETS binding')
  }
  if (rules.length === 0) return
  if (!hasAssetsBinding || version.assetsRouting !== 'ASSETS_FIRST') {
    inconsistent('assetsRunWorkerFirst requires an ASSETS binding and ASSETS_FIRST routing')
  }
  if (rules.length > 100) inconsistent('assetsRunWorkerFirst exceeds 100 rules')
  const seen = new Set<string>()
  let hasNegative = false
  let hasPositive = false
  for (const rule of rules) {
    if (
      rule.length === 0 ||
      Buffer.byteLength(rule, 'utf8') > 100 ||
      ![...rule].every((ch) => {
        const code = ch.codePointAt(0) ?? 0
        return code >= 0x20 && code <= 0x7e
      })
    ) {
      inconsistent('assetsRunWorkerFirst rules must be printable and at most 100 bytes')
    }
    const negative = rule.startsWith('!')
    const body = negative ? rule.slice(1) : rule
    if (!body.startsWith('/')) {
      inconsistent('assetsRunWorkerFirst rules must start with / or !/')
    }
    if (seen.has(rule)) inconsistent('assetsRunWorkerFirst rules must be unique')
    seen.add(rule)
    if (negative) hasNegative = true
    else hasPositive = true
  }
  if (hasNegative && !hasPositive) {
    inconsistent('negative assetsRunWorkerFirst rules require at least one positive rule')
  }
}

/** Validate that the activation input exactly describes the uploaded bundle. */
async function validateBundleConsistency(
  deps: AdminDeps,
  version: z.output<typeof artifactVersionBody>
): Promise<void> {
  const bytes = await readStoredBundle(deps, version.bundleSha256)
  const stored = parseAndValidateRuntimeBundle(version.bundleSha256, bytes)
  if (bytes.byteLength !== version.bundleBytes) {
    inconsistent('version.bundleBytes does not match the stored runtime bundle')
  }
  const doc = stored as {
    mainModule?: unknown
    compatibilityDate?: unknown
    compatibilityFlags?: unknown
  }
  if (doc.mainModule !== version.mainModule) {
    inconsistent('version.mainModule does not match the runtime bundle')
  }
  if (doc.compatibilityDate !== version.compatibilityDate) {
    inconsistent('version.compatibilityDate does not match the runtime bundle')
  }
  if (JSON.stringify(doc.compatibilityFlags ?? []) !== JSON.stringify(version.compatibilityFlags)) {
    inconsistent('version.compatibilityFlags does not match the runtime bundle')
  }
  const actualModules = runtimeModuleTable(stored)
  if (!sameModuleTable(actualModules, version.modules)) {
    inconsistent('version.modules does not match the runtime bundle module table')
  }
}

function parseCanonicalArtifactAssetManifest(
  bytes: Uint8Array,
  status: 400 | 409
): ReturnType<typeof parsePlaneAssetManifest> {
  const invalid = (message: string): never => {
    throw new OfControlError(status, message, 'OF_GIT_ARTIFACT_ASSET_MANIFEST_INVALID')
  }
  try {
    const raw: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'))
    if (Buffer.from(canonicalJson(raw), 'utf8').compare(Buffer.from(bytes)) !== 0) {
      invalid('Asset manifest is not canonical JSON')
    }
  } catch (error) {
    if (error instanceof OfControlError) throw error
    invalid('Asset manifest is not canonical JSON')
  }
  const manifest = ((): ReturnType<typeof parsePlaneAssetManifest> => {
    try {
      return parsePlaneAssetManifest(bytes)
    } catch {
      return invalid('Asset manifest is invalid')
    }
  })()
  for (const [index, file] of manifest.files.entries()) {
    if (index === 0) continue
    const previous = Buffer.from(manifest.files[index - 1]!.path, 'utf8')
    if (previous.compare(Buffer.from(file.path, 'utf8')) >= 0) {
      invalid('Asset manifest file paths must be sorted and unique')
    }
  }
  return manifest
}

/**
 * Validate the exact assets closure. The digest set must neither omit a
 * manifest-referenced object nor carry an extra object, sizes must agree with
 * the signed manifest, and both the registry rows and object bytes must exist.
 */
async function validateAssetsConsistency(
  deps: AdminDeps,
  teamId: string,
  version: z.output<typeof artifactVersionBody>,
  assets: z.output<typeof artifactAssets> | undefined
): Promise<void> {
  const assetsBindings = version.bindings.filter((binding) => binding.type === 'ASSETS')
  if (assetsBindings.length > 1) {
    inconsistent('artifact activation input declares more than one ASSETS binding')
  }
  if (assetsBindings.length === 0) {
    if (assets !== undefined) inconsistent('assets were supplied without an ASSETS binding')
    return
  }
  if (assets === undefined) {
    inconsistent('an ASSETS binding requires the exact assets object closure')
  }
  const binding = assetsBindings[0]!
  if (binding.resourceId !== assets.manifestDigest) {
    inconsistent('ASSETS binding resourceId does not match assets.manifestDigest')
  }
  if (!deps.assetStore) throw new OfControlError(501, 'Asset store is not configured')

  const manifestBytes = await deps.assetStore.getManifest(teamId, assets.manifestDigest)
  if (
    !manifestBytes ||
    !(await deps.store.isAssetsManifestClaimed(assets.manifestDigest, teamId))
  ) {
    throw new OfControlError(
      409,
      'Asset manifest is not uploaded',
      'OF_GIT_ARTIFACT_ASSET_MANIFEST_NOT_UPLOADED'
    )
  }
  if (sha256(manifestBytes) !== assets.manifestDigest) {
    throw new OfControlError(
      409,
      'Stored asset manifest digest does not verify',
      'OF_GIT_ARTIFACT_ASSET_MANIFEST_INVALID'
    )
  }
  const manifest = parseCanonicalArtifactAssetManifest(manifestBytes, 409)
  const manifestObjects = new Map<string, number>()
  for (const file of manifest.files) manifestObjects.set(file.sha256, file.size)

  if (assets.objects.length !== manifestObjects.size) {
    inconsistent('assets.objects does not exactly match the asset manifest object set')
  }
  for (const object of assets.objects) {
    const expectedBytes = manifestObjects.get(object.digest)
    if (expectedBytes === undefined) {
      inconsistent(`asset object is not referenced by the manifest: ${object.digest}`)
    }
    if (expectedBytes !== object.bytes) {
      inconsistent(`asset object size does not match the manifest: ${object.digest}`)
    }
  }

  const objectDigests = [...manifestObjects.keys()]
  if (objectDigests.length === 0) return
  const registered = await deps.pool.query(
    'select digest, bytes from plane_asset_objects where team_id=$1 and digest = any($2::text[])',
    [teamId, objectDigests]
  )
  const registeredSizes = new Map<string, number>()
  for (const row of registered.rows as { digest: string; bytes: number | string }[]) {
    registeredSizes.set(String(row.digest), Number(row.bytes))
  }
  for (const object of assets.objects) {
    const expectedBytes = manifestObjects.get(object.digest)!
    if (registeredSizes.get(object.digest) !== expectedBytes) {
      throw new OfControlError(
        409,
        `Asset object is not registered: ${object.digest}`,
        'OF_GIT_ARTIFACT_ASSET_OBJECT_NOT_UPLOADED'
      )
    }
    if ((await deps.assetStore.statObject(teamId, object.digest)) !== expectedBytes) {
      throw new OfControlError(
        409,
        `Asset object bytes are missing or inconsistent: ${object.digest}`,
        'OF_GIT_ARTIFACT_ASSET_OBJECT_NOT_UPLOADED'
      )
    }
  }
}

/**
 * Artifact secret bindings are references only. No secret value crosses this
 * API; every referenced secret must therefore already exist for the worker.
 */
interface ArtifactQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>
}

async function assertSecretReferencesExist(
  db: ArtifactQueryable,
  workerId: string,
  secretBindings: readonly string[]
): Promise<void> {
  const refs = [...new Set(secretBindings)]
  if (refs.length === 0) return
  const found = await db.query(
    'select key from plane_secrets where worker_id=$1 and key = any($2::text[])',
    [workerId, refs]
  )
  const existing = new Set((found.rows as { key: string }[]).map((row) => String(row.key)))
  const missing = refs.filter((ref) => !existing.has(ref))
  if (missing.length > 0) {
    throw new OfControlError(
      409,
      `secret binding references no existing worker secret: ${missing[0]}`,
      'OF_GIT_ARTIFACT_SECRET_MISSING'
    )
  }
}

/**
 * Activation-time closure for resources resolved earlier in the deployment.
 * Resolution may be minutes before activation; FOR SHARE makes a concurrent
 * delete either commit first (leaving the row visibly missing) or wait for
 * this transaction. Only the resource-bearing binding families in scope for
 * this activation check are validated here — queue consumers/tail consumers
 * already have their own activation revalidation in PlaneCellTx.
 */
async function assertArtifactBindingResourcesExist(
  db: ArtifactQueryable,
  scope: JobScope,
  bindings: readonly { name?: string; type?: string; resourceId?: string }[]
): Promise<void> {
  const missing: string[] = []
  // Lock rows in one canonical order across deployments. Input bindings are
  // already sorted by env name in normal runner flow, but overlapping binding
  // sets can still otherwise acquire the same rows in opposite order.
  const lockKey = (binding: { name?: string; type?: string; resourceId?: string }): string =>
    `${binding.type ?? ''}\0${binding.resourceId ?? ''}\0${binding.name ?? ''}`
  const ordered = [...bindings].sort((left, right) => {
    const a = lockKey(left)
    const b = lockKey(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
  for (const binding of ordered) {
    if (typeof binding.resourceId !== 'string') continue
    const check = ((): { label: string; sql: string } | null => {
      switch (binding.type) {
        case 'KV':
          return {
            label: 'KV namespace',
            sql: `select 1 from plane_kv_namespaces
              where namespace_id=$1 and team_id=$2 and cluster_id=$3 for share`,
          }
        case 'R2':
          return {
            label: 'R2 bucket',
            sql: `select 1 from plane_r2_buckets
              where bucket_name=$1 and team_id=$2 and cluster_id=$3 for share`,
          }
        case 'D1':
          return {
            label: 'D1 database',
            sql: `select 1 from plane_d1_databases
              where database_id=$1 and team_id=$2 and cluster_id=$3 for share`,
          }
        case 'QUEUE':
          return {
            label: 'queue',
            sql: `select 1 from plane_queues
              where queue_id=$1 and team_id=$2 and cluster_id=$3 for share`,
          }
        case 'SERVICE':
          return {
            label: 'service target worker',
            sql: `select 1 from plane_workers
              where id=$1 and team_id=$2 and cluster_id=$3 for share`,
          }
        default:
          return null
      }
    })()
    if (!check) continue
    const found = await db.query(check.sql, [binding.resourceId, scope.teamId, scope.cellId])
    if (found.rows.length === 0) {
      missing.push(`${check.label} ${binding.resourceId} (binding ${binding.name ?? '<unnamed>'})`)
    }
  }
  if (missing.length > 0) {
    throw new OfControlError(
      409,
      `activation input references missing resource${missing.length === 1 ? '' : 's'}: ${missing.join('; ')}`,
      'OF_GIT_ARTIFACT_RESOURCE_MISSING'
    )
  }
}

async function lockCellForUpdate(client: import('pg').PoolClient, cellId: string): Promise<void> {
  await client.query(
    'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
    [cellId]
  )
  await client.query('select 1 from plane_cells where cluster_id=$1 for update', [cellId])
}

/**
 * True when this deploy request is a replay of a job whose activation already
 * committed. The runner makes a single deploy call, so a lost success response
 * must replay the committed coordinates instead of failing the fence (which
 * would let `failGitDeployment` mark a live deployment FAILED). A VERIFYING job
 * replayed with different coordinates is refused rather than re-activated.
 */
function isCommittedDeployReplay(
  row: Record<string, unknown>,
  body: { runnerId: string; artifactDigest: string; version: { versionId: string } }
): boolean {
  if (String(row.status) !== 'VERIFYING') return false
  if (String(row.runner_id) !== body.runnerId) return false
  if (
    String(row.artifact_digest) !== body.artifactDigest ||
    String(row.version_id) !== body.version.versionId
  ) {
    throw new OfControlError(
      409,
      'deployment was already activated with different coordinates',
      'OF_GIT_DEPLOYMENT_RESULT_MISMATCH'
    )
  }
  return true
}

/** The replay response for a job `isCommittedDeployReplay` accepted. Reads the
 * stored version through the store, so callers must not hold the job row lock. */
async function committedDeployReplay(
  deps: AdminDeps,
  row: Record<string, unknown>,
  body: { artifactDigest: string; version: { versionId: string } }
): Promise<Record<string, unknown>> {
  const revision = Number(row.plane_revision)
  const scope = jobScope(row)
  return {
    jobId: s(row.deployment_id),
    job: mapGitDeployment(row),
    version: await deps.store.getVersionByVersionId(scope.workerId, body.version.versionId),
    created: false,
    activated: true,
    replayed: true,
    revision,
    planeRevision: revision,
    versionId: body.version.versionId,
    artifactDigest: body.artifactDigest,
  }
}

type DeployJobAccess = { replay: Record<string, unknown> } | { scope: JobScope }

/**
 * Deploy precheck. The job row is locked before the DEPLOYING fence is
 * applied, so a deploy whose activation committed but whose response was lost
 * returns its stored coordinates instead of a state error. The replay body is
 * built after the precheck transaction commits so it never reads through the
 * store while holding the job row lock.
 */
async function assertDeployJobAccess(
  deps: AdminDeps,
  jobId: string,
  body: { runnerId: string; artifactDigest: string; version: { versionId: string } }
): Promise<DeployJobAccess> {
  const client = await deps.pool.connect()
  let replayRow: Record<string, unknown> | null = null
  let scope: JobScope | null = null
  try {
    await client.query('begin')
    const row = await deploymentForUpdate(client, jobId)
    if (isCommittedDeployReplay(row, body)) {
      replayRow = row
    } else {
      const fenced = await lockGitDeploymentForArtifactAccess(client, jobId, body.runnerId, {
        statuses: ['DEPLOYING'],
        action: 'deploy artifacts for',
        rejectCancelRequested: true,
      })
      scope = jobScope(fenced)
    }
    await client.query('commit')
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
  if (replayRow) return { replay: await committedDeployReplay(deps, replayRow, body) }
  return { scope: scope! }
}

/**
 * Scoped trusted-runner artifact endpoints. These routes are registered under
 * the `/api/internal/git-deploy/*` middleware in admin/gitDeployments.ts.
 */
export function registerGitDeploymentArtifacts(app: Hono, deps: AdminDeps): void {
  const uploadStatuses = ['UPLOADING'] as const

  app.put('/api/internal/git-deploy/jobs/:jobId/artifacts/bundles/:digest', async (c) => {
    const jobId = parse(resourceId, c.req.param('jobId'))
    const d = parse(digest, c.req.param('digest'))
    const runner = artifactRunnerId(c)
    const scope = await assertArtifactJobAccess(
      deps,
      jobId,
      runner,
      'upload artifacts for',
      uploadStatuses
    )
    const bytes = new Uint8Array(await readBody(c, deps.maxBundleBytes ?? 128 * 1024 * 1024))
    try {
      parseAndValidateRuntimeBundle(d, bytes)
    } catch (error) {
      if (error instanceof OfControlError && error.errorCode === 'OF_GIT_ARTIFACT_BUNDLE_INVALID') {
        throw new OfControlError(400, error.message, error.errorCode)
      }
      throw error
    }
    await uploadPlaneBundle(deps, d, bytes, { requireRuntimeBundle: true, teamId: scope.teamId })
    await assertArtifactJobAccess(deps, jobId, runner, 'upload artifacts for', uploadStatuses)
    return c.json({ data: { jobId, digest: d, bytes: bytes.byteLength } }, 201)
  })

  app.put('/api/internal/git-deploy/jobs/:jobId/artifacts/assets/objects/:digest', async (c) => {
    const jobId = parse(resourceId, c.req.param('jobId'))
    const d = parse(digest, c.req.param('digest'))
    const runner = artifactRunnerId(c)
    const scope = await assertArtifactJobAccess(
      deps,
      jobId,
      runner,
      'upload artifacts for',
      uploadStatuses
    )
    const bytes = new Uint8Array(await readBody(c, PLANE_ASSET_OBJECT_MAX))
    await uploadPlaneAssetObject(deps, scope.teamId, d, bytes)
    await assertArtifactJobAccess(deps, jobId, runner, 'upload artifacts for', uploadStatuses)
    return c.json({ data: { jobId, digest: d, bytes: bytes.byteLength } }, 201)
  })

  app.put('/api/internal/git-deploy/jobs/:jobId/artifacts/assets/manifests/:digest', async (c) => {
    const jobId = parse(resourceId, c.req.param('jobId'))
    const d = parse(digest, c.req.param('digest'))
    const runner = artifactRunnerId(c)
    const scope = await assertArtifactJobAccess(
      deps,
      jobId,
      runner,
      'upload artifacts for',
      uploadStatuses
    )
    const bytes = new Uint8Array(await readBody(c, 1024 * 1024))
    parseCanonicalArtifactAssetManifest(bytes, 400)
    const result = await uploadPlaneAssetManifest(deps, scope.teamId, scope.workerId, d, bytes)
    await assertArtifactJobAccess(deps, jobId, runner, 'upload artifacts for', uploadStatuses)
    return c.json({ data: { jobId, digest: d, files: result.files } }, 201)
  })

  /**
   * Atomic externally visible boundary. Version creation/validation happen
   * first (inert if activation is rejected); worker activation, signed
   * publication, and the DEPLOYING→VERIFYING job fence then commit in one
   * transaction while the job row lock orders cancellation.
   */
  app.post('/api/internal/git-deploy/jobs/:jobId/deploy', async (c) => {
    const jobId = parse(resourceId, c.req.param('jobId'))
    const body = parse(deployBody, await readJson(c, 2 * 1024 * 1024 + MAX_SOURCE_MAP_BYTES))
    if (!deps.signing) throw new OfControlError(501, 'Signing is not configured')

    // A lost success response replays the committed activation instead of
    // failing the DEPLOYING fence (the runner makes a single deploy call).
    const access = await assertDeployJobAccess(deps, jobId, body)
    if ('replay' in access) return c.json({ data: access.replay }, 200)
    const scope = access.scope

    const deployStatuses = ['DEPLOYING'] as const

    validateArtifactDeploymentRules(body.version)
    await validateBundleConsistency(deps, body.version)
    await validateAssetsConsistency(deps, scope.teamId, body.version, body.assets)
    await assertSecretReferencesExist(deps.pool, scope.workerId, body.secretBindings)

    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // The status can only move to VERIFYING here if a duplicate deploy for
      // this job committed after the probe; return its coordinates as well.
      // The replay body is built after the commit so it never reads through
      // the store while holding the job row lock.
      const lockedRow = await deploymentForUpdate(client, jobId)
      if (isCommittedDeployReplay(lockedRow, body)) {
        await client.query('commit')
        return c.json({ data: await committedDeployReplay(deps, lockedRow, body) }, 200)
      }
      const row = await lockGitDeploymentForArtifactAccess(client, jobId, body.runnerId, {
        statuses: deployStatuses,
        action: 'deploy artifacts for',
        rejectCancelRequested: true,
        requireActiveSource: true,
      })
      const lockedScope = jobScope(row)
      if (
        lockedScope.cellId !== scope.cellId ||
        lockedScope.teamId !== scope.teamId ||
        lockedScope.workerId !== scope.workerId
      ) {
        throw new OfControlError(
          409,
          'deployment worker scope changed while deploying',
          'OF_GIT_DEPLOYMENT_INVALID_STATE'
        )
      }

      // Vars/secrets are worker-level render inputs. Hold the same advisory
      // lock used by config writes across activation+signing so no concurrent
      // env write can enter the signed publication after the exact input was
      // validated. The in-transaction recheck also linearizes secret changes
      // that raced the earlier fail-fast precheck.
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [
        `plane-env:${lockedScope.workerId}`,
      ])
      await lockCellForUpdate(client, lockedScope.cellId)
      await acquireAdvisoryXactLocks(
        client,
        [
          ...versionAdmissionLockKeys(lockedScope.workerId, body.version),
          ...(body.flagshipApps !== undefined && body.flagshipApps.length > 0
            ? [flagshipLockKey(lockedScope.teamId)]
            : []),
        ],
        deps.advisoryLockTimeoutMs
      )
      await assertSecretReferencesExist(client, lockedScope.workerId, body.secretBindings)
      // Preview Workers never get production reach: resource bindings need
      // the project's opt-in, consumers/crons/containers/workflows/hostnames
      // are refused, and DO bindings may only target the preview's own classes.
      assertPreviewVersionAllowed(
        await previewForWorker(client, lockedScope.workerId),
        lockedScope.workerId,
        body.version,
        {
          ...(body.workflows !== undefined ? { workflows: body.workflows } : {}),
          ...(body.flagshipApps !== undefined ? { flagshipApps: body.flagshipApps } : {}),
          ...(body.hostnames !== undefined
            ? {
                hostnames: body.hostnames as {
                  hostnames?: readonly unknown[]
                  routeHostnames?: readonly unknown[]
                  customDomains?: readonly unknown[]
                } | null,
              }
            : {}),
        }
      )

      // Apply artifact-scoped declarations in the same transaction as
      // version admission and activation so a later rejection rolls them
      // back. Workflows and Flagship apps must exist before createVersion
      // performs its own env-namespace and app-existence checks.
      if (body.workflows !== undefined) {
        await applyWorkflowArchive(client, lockedScope, body.workflows)
      }
      if (body.flagshipApps !== undefined) {
        await applyFlagshipApps(client, deps, lockedScope, body.flagshipApps)
      }
      if (body.hostnames !== undefined) {
        await applyHostnameArchive(client, deps, lockedScope, body.hostnames)
      }

      // Version admission and its worker-scoped DO-class alias writes are
      // part of the same transaction as activation/publication/job fencing.
      // A canceled or expired deployment therefore cannot leave durable
      // desired-state mutations behind even though the version row itself is
      // inert until activated.
      let createdVersion: Awaited<ReturnType<typeof createVersion>>
      try {
        createdVersion = await createVersion(deps, lockedScope.workerId, body.version, {
          client,
          createdById: `git-job:${jobId}`,
        })
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new OfControlError(
            409,
            'versionId is already used by different version content',
            'OF_VERSION_ID_CONFLICT'
          )
        }
        // Before positive admission, a resolved KV/R2 input that disappeared
        // reached the artifact closure below and kept its stable 409. Keep
        // that contract for the new never-declared admission failure only;
        // tombstoned resources must keep their lifecycle 409.
        if (error instanceof UndeclaredStorageBindingError) {
          await assertArtifactBindingResourcesExist(
            client,
            lockedScope,
            body.version.bindings.filter(
              (binding) => binding.type === 'KV' || binding.type === 'R2'
            )
          )
        }
        throw error
      }
      const { version, created } = createdVersion

      const tx = createPlaneCellTx(client, lockedScope.cellId)
      await assertArtifactBindingResourcesExist(client, lockedScope, version.bindings ?? [])
      // Operator/manual deployments must not be overwritten by a stale git
      // execution. The baseline is captured in the same atomic claim update;
      // NULL is a real first-deployment baseline, so null→null is accepted.
      const active = await client.query(
        'select active_version_id from plane_workers where id=$1 for update',
        [lockedScope.workerId]
      )
      const currentActiveVersionId =
        active.rows.length === 0 ? null : (active.rows[0]!.active_version_id as string | null)
      const baselineActiveVersionId =
        row.baseline_active_version_id == null ? null : String(row.baseline_active_version_id)
      if (currentActiveVersionId !== baselineActiveVersionId) {
        throw new OfControlError(
          409,
          'worker active version changed while the git deployment was in flight; redeploy to retry',
          'OF_GIT_DEPLOYMENT_ACTIVE_VERSION_CHANGED'
        )
      }
      await activateVersionInTransaction(tx, lockedScope.teamId, lockedScope.workerId, version)
      const revision = await publishCellInTransaction(tx, {
        cellId: lockedScope.cellId,
        signing: deps.signing,
        cause: 'DEPLOY',
        workerId: lockedScope.workerId,
        versionId: version.versionId,
        requestTeamId: lockedScope.teamId,
      })

      const leaseMs = deps.gitRunnerLeaseMs ?? DEFAULT_GIT_DEPLOYMENT_LEASE_MS
      const updated = await client.query(
        `update plane_git_deployments
            set status='VERIFYING',
                artifact_digest=$1,
                version_id=$2,
                plane_revision=$3,
                heartbeat_at=now(),
                lease_expires_at=clock_timestamp() + ($6::int * interval '1 millisecond'),
                updated_at=now()
          where deployment_id=$4
            and runner_id=$5
            and status='DEPLOYING'
            and cancel_requested_at is null
            and lease_expires_at is not null
            and lease_expires_at > clock_timestamp()
          returning *`,
        [body.artifactDigest, version.versionId, revision, jobId, body.runnerId, leaseMs]
      )
      if (updated.rowCount !== 1) {
        // The row lock makes cancellation/state mutation impossible inside
        // this transaction; the only remaining race is time itself.
        throw new OfControlError(
          409,
          'deployment runner lease expired before activation committed',
          'OF_GIT_DEPLOYMENT_LEASE_EXPIRED'
        )
      }
      await appendGitDeploymentEvent(client, jobId, {
        state: 'VERIFYING',
        step: 'deploy',
        message: 'artifact version activated and published',
        metadata: {
          versionId: version.versionId,
          artifactDigest: body.artifactDigest,
          planeRevision: revision,
        },
      })
      await client.query('commit')

      return c.json(
        {
          data: {
            jobId,
            job: mapGitDeployment(updated.rows[0]),
            version: workerVersionWire(version),
            created,
            activated: true,
            revision,
            planeRevision: revision,
            versionId: version.versionId,
            artifactDigest: body.artifactDigest,
          },
        },
        created ? 201 : 200
      )
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
  })
}
