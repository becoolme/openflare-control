import { auditHint } from '../audit.js'
import {
  buildEnvironmentDraft,
  resolveBuildEnvironment,
  readBuildEnvironment,
  sealBuildEnvironment,
} from '../gitBuildEnvironment.js'
import {
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  queueWorkerImport,
} from '../gitDeployments.js'
import { describeLimits, quotaNeeds } from '../workerLimits.js'
import {
  planTemplate,
  templateNames,
  templateBindings,
  templateCrons,
  templateDurableObjects,
  templateContainers,
  templateCompatibilityFlags,
  templateRequiredCapabilities,
  provisionTemplateResources,
  TemplateReplay,
  type WorkerTemplatePlan,
} from '../workerTemplates.js'
import { nextCronTimes } from '../cronPreview.js'
import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import {
  assertWorkerCompatibility,
  assertSecretsStoreBindings,
  workerCompatibilityPolicy,
  buildRuntimeBundle,
  verifyRuntimeBundle,
  OF_DEFAULT_QUOTAS,
  OF_MAX_JSON_BINDING_DEPTH,
  checkOfJsonBindingValue,
  type OfJsonBindingIssue,
  OF_MAX_IDENTIFIER_LEN,
  OF_MAX_WORKER_ENV_ENTRIES,
  OF_MAX_WORKER_ENV_VALUE_BYTES,
  OfControlError,
  missingCapabilities,
  serializeBinding,
  validAssetsBasePath,
  validOfCronExpression,
  validRunWorkerFirstRules,
  requiredCapabilities,
  containerCapabilityNeeds,
  normalizeOfContainers,
  workerDoClassNameSchema,
  bundleKeyFor,
  type OfBindingRecord,
  type OfCellTx,
  type OfCreateVersionInput,
  type OfQueueConsumerDraft,
  type OfQuotasRecord,
  type OfCellCapabilities,
} from 'openflare-control'
import { isPreviewWorkerName } from '../gitPreviews.js'
import { lockWorkerEnvBeforeCell, mutateCellAndPublish } from '../publish.js'
import { mapTlsWireFields } from '../tlsVerification.js'
import { bindingsSchema } from './bindingSchema.js'
import {
  type AdminDeps,
  claimHostname,
  digest,
  defaultHostnameFor,
  doClassLockKey,
  doWorkerLockKey,
  key,
  mapWorker,
  parse,
  quotas,
  readJson,
  readBoundedStream,
  requireTeam,
  rows,
  sha256,
  teamId,
  validateManagedHostname,
  workerId,
  workerName,
} from './context.js'
import { assertTeamWorkerQuota, lockTeamWorkerQuota } from '../teamQuotas.js'

export const versionBody = z
  .object({
    versionId: z.string().min(1).max(128),
    bundleSha256: digest,
    bundleBytes: z.number().int().min(0).optional(),
    mainModule: z.string().min(1).max(255).default('index.js'),
    modules: z.array(z.unknown()).default([]),
    compatibilityDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .default('2025-01-01'),
    compatibilityFlags: z.array(z.string().max(64)).default([]),
    crons: z.array(z.object({ scheduleId: z.string(), expression: z.string() })).default([]),
    quotas: quotas.optional(),
    // CF `vars` may carry strings or JSON values. Strings stay in the
    // worker-level var table; non-strings become version-scoped `jsonVars`
    // (rendered as `{"type":"json"}` bindings by computeDesired).
    vars: z
      .record(
        key,
        z.union([
          z
            .string()
            .refine(
              (value) => Buffer.byteLength(value, 'utf8') <= OF_MAX_WORKER_ENV_VALUE_BYTES,
              `value exceeds ${OF_MAX_WORKER_ENV_VALUE_BYTES} UTF-8 bytes`
            ),
          z.number().finite(),
          z.boolean(),
          z.null(),
          z.array(z.unknown()),
          z.record(z.string(), z.unknown()),
        ])
      )
      .default({}),
    bindings: bindingsSchema,
    observability: z
      .object({
        enabled: z.boolean(),
        logsEnabled: z.boolean(),
        invocationLogs: z.boolean(),
        headSamplingRatePpm: z.number().int().min(0).max(1_000_000),
      })
      .strict()
      .nullable()
      .optional(),
    // Workers Cache (`[cache]`): entrypoint response cache. `enabled` is the
    // master switch; key shaping mirrors computeDesired's bounds (names
    // 1..256 chars, sorted+deduped at the snapshot boundary).
    cache: z
      .object({
        enabled: z.boolean(),
        crossVersionCache: z.boolean().default(false),
        key: z
          .object({
            includeQuery: z.array(z.string().min(1).max(256)).max(64).nullable().optional(),
            excludeQuery: z.array(z.string().min(1).max(256)).max(64).nullable().optional(),
          })
          .strict()
          .nullable()
          .optional(),
      })
      .strict()
      .nullable()
      .optional(),
    // CF deploy `--tag`: user label exposed through versionMetadata.
    // Bounded because it becomes part of the immutable version record.
    tag: z.string().max(128).optional(),
    changeNote: z.string().trim().max(512).optional(),
    // CF `[version_metadata]`: env binding name for `{id, tag, timestamp}`.
    versionMetadata: key.nullable().optional(),
    // Tail consumers are resolved worker ids (`team:name`), same team/cell.
    tailConsumers: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}:[a-z0-9][a-z0-9-]{0,62}$/))
      .max(16)
      .optional(),
    streamingTailConsumers: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}:[a-z0-9][a-z0-9-]{0,62}$/))
      .max(16)
      .optional(),
    queueConsumers: z
      .array(
        z
          .object({
            queueId: z.string().regex(/^[a-z0-9]{26}$/),
            queueName: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
            maxBatchSize: z.number().int().min(1).max(100).nullable().optional(),
            maxBatchTimeoutMs: z
              .number()
              .int()
              .min(0)
              .max(60_000)
              .refine((v) => v % 1000 === 0, 'maxBatchTimeoutMs must be whole seconds')
              .nullable()
              .optional(),
            maxRetries: z.number().int().min(0).max(100).nullable().optional(),
            retryDelaySeconds: z.number().int().min(0).max(86_400).nullable().optional(),
            deadLetterQueueId: z
              .string()
              .regex(/^[a-z0-9]{26}$/)
              .nullable()
              .optional(),
            maxConcurrency: z.number().int().min(1).max(1000).nullable().optional(),
          })
          .strict()
      )
      .max(100)
      .optional(),
    assetsRouting: z.enum(['ASSETS_FIRST', 'WORKER_FIRST']).nullable().optional(),
    assetsRunWorkerFirst: z.array(z.string()).optional(),
    assetsBasePath: z.string().max(1024).refine(validAssetsBasePath).nullable().optional(),
    exportedClassNames: z.array(workerDoClassNameSchema).optional(),
    // Additive Durable Object declarations for this worker. Deploy may
    // create missing classes, but never rewrites an existing storage key or
    // flips the storage surface of a class already declared plane-side.
    durableObjectClasses: z
      .array(
        z
          .object({
            className: workerDoClassNameSchema,
            enableSql: z.boolean(),
          })
          .strict()
      )
      .max(64)
      .optional(),
    // M2.2: container-enabled DO classes. Shape is checked here; the full
    // invariants (digest-pinned images, declared SQLite class, ceilings) run
    // through the same normalizer publication uses, after DO classes exist.
    containers: z
      .array(
        z
          .object({
            className: workerDoClassNameSchema,
            schedulingPolicy: z.enum(['default', 'durable_object']),
            instance: z
              .object({
                vcpuMicros: z.number().int(),
                memoryMib: z.number().int(),
                diskMb: z.number().int(),
              })
              .strict()
              .optional(),
            maxInstances: z.number().int().optional(),
            imageName: z.string().max(512).optional(),
            imageCredentialRef: z.string().max(128).optional(),
            namedImages: z
              .array(
                z
                  .object({
                    name: z.string().max(128),
                    image: z.string().max(512),
                    credentialRef: z.string().max(128).optional(),
                  })
                  .strict()
              )
              .max(100)
              .optional(),
          })
          .strict()
      )
      .max(32)
      .optional(),
  })
  .strict()

const moduleName = z.string().min(1).max(255)
const moduleSource = z.union([
  z
    .object({
      name: moduleName,
      type: z.enum(['esModule', 'commonJs']).default('esModule'),
      text: z.string().min(1),
    })
    .strict(),
  z.object({ name: moduleName, type: z.enum(['json', 'text']), text: z.string() }).strict(),
  z.object({ name: moduleName, type: z.enum(['data', 'wasm']), dataBase64: z.string() }).strict(),
])
const editorLimit = 10 * 1024 * 1024
const baseVersionSchema = z.string().min(1).max(128).nullable()
const configFields = [
  'compatibilityDate',
  'compatibilityFlags',
  'bindings',
  'crons',
  'quotas',
  'queueConsumers',
  'tailConsumers',
  'streamingTailConsumers',
  'tag',
  'versionMetadata',
  'observability',
  'cache',
  'assetsRouting',
  'assetsRunWorkerFirst',
  'assetsBasePath',
  'exportedClassNames',
  'containers',
] as const

const jsonIssueMessage: Record<OfJsonBindingIssue, string> = {
  'not-json': 'Use a valid binding name and a non-string JSON value',
  'non-finite': 'JSON numbers must be finite',
  'too-deep': `JSON value nests deeper than ${OF_MAX_JSON_BINDING_DEPTH} levels`,
  'lone-surrogate': 'JSON strings and keys must be well-formed UTF-16 (no lone surrogates)',
  'too-large': 'JSON value exceeds 16 KiB',
}

// Validate without rebuilding the object: JSON binding names and nested property
// names (including "__proto__") are data, and must survive a configuration edit.
const jsonVariableMap = z
  .custom<Record<string, VersionBody['vars'][string]>>(
    (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
    'JSON variables must be an object'
  )
  .superRefine((values, ctx) => {
    for (const [name, value] of Object.entries(values)) {
      if (!key.safeParse(name).success || typeof value === 'string') {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: 'Use a valid binding name and a non-string JSON value',
        })
        continue
      }
      const checked = checkOfJsonBindingValue(value)
      if (!checked.ok)
        ctx.addIssue({ code: 'custom', path: [name], message: jsonIssueMessage[checked.issue] })
    }
  })

const deploySourceBody = versionBody
  .omit({ bundleSha256: true, bundleBytes: true, modules: true, versionId: true, mainModule: true })
  .extend({
    versionId: z.string().min(1).max(128).optional(),
    // No static default: the entrypoint is inferred from the modules
    // themselves (main.js → index.js → sole/first module), so a browser
    // client that only pastes source can never produce a bundle whose
    // mainModule points at a module that does not exist.
    mainModule: z.string().min(1).max(255).optional(),
    modules: z.array(moduleSource).min(1).max(64),
    activate: z.boolean().default(true),
    publish: z.boolean().default(true),
  })
  .strict()

export const deployBody = versionBody.extend({
  activate: z.boolean().default(true),
  publish: z.boolean().default(false),
})

export type VersionBody = z.output<typeof versionBody>

type CreateVersionResult = Awaited<ReturnType<AdminDeps['store']['createVersionWithBindings']>>

/** The reference store accepts an optional transaction client on these
 * methods. Keep the structural widening local: OfControlStore is the
 * portable port, while version creation here is backed by the plane schema. */
type TransactionalVersionStore = {
  registerBundleObject(
    input: Parameters<AdminDeps['store']['registerBundleObject']>[0],
    client?: PoolClient
  ): Promise<void>
  createVersionWithBindings(
    input: OfCreateVersionInput,
    client?: PoolClient
  ): Promise<CreateVersionResult>
  cellCapabilities(
    clusterId: string,
    client?: PoolClient
  ): ReturnType<AdminDeps['store']['cellCapabilities']>
}

type BindingLockShape = {
  readonly type?: string
  readonly resourceId?: string
  readonly storeId?: string
  readonly secretName?: string
}

type VersionAdmissionLockShape = {
  readonly bindings: readonly BindingLockShape[]
  readonly queueConsumers?:
    readonly { readonly queueId: string; readonly deadLetterQueueId?: string | null }[] | null
  readonly durableObjectClasses?: readonly { readonly className: string }[]
}

/** The exact advisory keys shared with the resource lifecycle routes. The
 * keys are sorted once for every transaction so multi-resource admissions
 * acquire them in one canonical order. */
export function versionAdmissionLockKeys(
  workerId: string,
  body: VersionAdmissionLockShape
): string[] {
  const keys = new Set<string>()
  const teamIdPrefix = workerId.slice(0, workerId.indexOf(':'))
  for (const binding of body.bindings) {
    if (typeof binding.resourceId === 'string') {
      if (binding.type === 'K2') keys.add(`k2-stream:${binding.resourceId}`)
      if (binding.type === 'HYPERDRIVE') keys.add(`hyperdrive:${binding.resourceId}`)
      if (binding.type === 'R2') keys.add(`r2:${binding.resourceId}`)
      if (binding.type === 'KV') keys.add(`kv:${binding.resourceId}`)
      if (binding.type === 'D1') keys.add(`d1:${binding.resourceId}`)
      if (binding.type === 'QUEUE') keys.add(`queue:${binding.resourceId}`)
      if (binding.type === 'VECTORIZE') keys.add(`vectorize:${binding.resourceId}`)
      if (binding.type === 'PG') keys.add(`pg:${binding.resourceId}`)
      if (binding.type === 'DO') {
        const sep = binding.resourceId.lastIndexOf(':')
        keys.add(doClassLockKey(binding.resourceId))
        if (sep > 0) keys.add(doWorkerLockKey(binding.resourceId.slice(0, sep)))
      }
    }
    if (
      binding.type === 'SECRETS_STORE' &&
      typeof binding.storeId === 'string' &&
      typeof binding.secretName === 'string'
    ) {
      keys.add(`secrets-store:${teamIdPrefix}:${binding.storeId}:${binding.secretName}`)
    }
    if (binding.type === 'ASSETS') keys.add(`plane-assets:${teamIdPrefix}`)
  }
  for (const consumer of body.queueConsumers ?? []) {
    keys.add(`queue:${consumer.queueId}`)
    if (typeof consumer.deadLetterQueueId === 'string') {
      keys.add(`queue:${consumer.deadLetterQueueId}`)
    }
  }
  for (const declaration of body.durableObjectClasses ?? []) {
    keys.add(doClassLockKey(`${workerId}:${declaration.className}`))
    keys.add(doWorkerLockKey(workerId))
  }
  return [...keys].sort()
}

/** Activation does not need storage-catalog locks for inactive-version
 * references (resource deletion is already referenced-version aware). DO
 * classes and assets are different: inactive versions deliberately do not
 * pin them forever, so activation rechecks them under their lifecycle locks. */
function versionActivationLockKeys(
  teamIdValue: string,
  version: { readonly bindings?: readonly BindingLockShape[] }
): string[] {
  const keys = new Set<string>()
  for (const binding of version.bindings ?? []) {
    if (binding.type === 'ASSETS') keys.add(`plane-assets:${teamIdValue}`)
    if (binding.type !== 'DO' || typeof binding.resourceId !== 'string') continue
    const sep = binding.resourceId.lastIndexOf(':')
    keys.add(doClassLockKey(binding.resourceId))
    if (sep > 0) keys.add(doWorkerLockKey(binding.resourceId.slice(0, sep)))
  }
  return [...keys].sort()
}

/** Acquire the same locks inside the cell transaction. Most resources use
 * hashtextextended to interoperate with `withAdvisoryLocks`; plane-assets is
 * the older hashtext lock shared with the asset upload/claim path. */
async function acquireAdvisoryXactLocks(
  client: PoolClient,
  keys: readonly string[]
): Promise<void> {
  for (const key of [...new Set(keys)].sort()) {
    if (key.startsWith('plane-assets:')) {
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [key])
    } else {
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
    }
  }
}

export function lockWorkerEnvAndKeysBeforeCell(
  workerId: string,
  keys: readonly string[]
): (client: PoolClient) => Promise<void> {
  return async (client) => {
    // The git artifact path takes the env lock before admission/resource
    // locks and then the cell lock. Keep the same global order here.
    await lockWorkerEnvBeforeCell(workerId)(client)
    await acquireAdvisoryXactLocks(client, keys)
  }
}

/** Recheck asset manifests inside the activation transaction, after the
 * team asset advisory lock has been acquired. Inactive versions do not pin
 * asset rows forever, so activation is the last fail-closed boundary. */
async function assertAssetBindingsInTransaction(
  deps: AdminDeps,
  client: PoolClient,
  teamIdValue: string,
  bindings: readonly { type?: string; resourceId?: string }[]
): Promise<void> {
  for (const binding of bindings) {
    if (binding.type !== 'ASSETS' || typeof binding.resourceId !== 'string') continue
    if (!deps.assetStore) {
      throw new OfControlError(409, 'Asset store is not configured')
    }
    const claimed = await client.query(
      'select 1 from plane_asset_manifests where team_id=$1 and digest=$2 limit 1',
      [teamIdValue, binding.resourceId]
    )
    if (
      claimed.rows.length === 0 ||
      !(await deps.assetStore.hasManifest(teamIdValue, binding.resourceId))
    ) {
      throw new OfControlError(409, 'Asset manifest is no longer uploaded')
    }
  }
}

/**
 * Create a version only when its content-addressed bundle has actually been
 * uploaded. A version row that references missing bytes would fail later at
 * the cell's bundle fetch; fail closed here instead.
 *
 * Exported for the scoped git-runner artifact deploy path: it must run the
 * same admission validation/fingerprint/resource-reference pipeline as the
 * management deploy endpoints rather than a divergent copy.
 */
export async function createVersionInTransaction(
  deps: AdminDeps,
  workerId: string,
  body: VersionBody,
  client: PoolClient,
  createdById: string
): Promise<CreateVersionResult> {
  assertWorkerCompatibility(body.compatibilityDate, body.compatibilityFlags)
  assertSecretsStoreBindings(body.bindings)
  const qrows = async (sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> =>
    (await client.query(sql, params)).rows as Record<string, unknown>[]
  const store = deps.store as unknown as TransactionalVersionStore

  // Serialize admission with the resource lifecycle writers before any
  // catalog write. Deploy callers normally pre-acquire the same keys before
  // the cell lock; reacquiring them here is harmless and keeps standalone
  // version creation and the git artifact transaction on the same contract.
  await acquireAdvisoryXactLocks(client, versionAdmissionLockKeys(workerId, body))

  const [bundle] = await qrows('select bytes from plane_bundle_objects where digest=$1', [
    body.bundleSha256,
  ])
  if (!bundle) {
    throw new OfControlError(409, 'Bundle not uploaded', 'OF_BUNDLE_NOT_UPLOADED')
  }
  const actualBytes = Number(bundle.bytes)
  if (body.bundleBytes !== undefined && body.bundleBytes !== actualBytes) {
    throw new OfControlError(
      409,
      'bundleBytes does not match the uploaded bundle',
      'OF_BUNDLE_SIZE_MISMATCH'
    )
  }
  if (deps.bundleStore.has && !(await deps.bundleStore.has(bundleKeyFor(body.bundleSha256)))) {
    throw new OfControlError(409, 'Bundle content is missing', 'OF_BUNDLE_NOT_UPLOADED')
  }
  await store.registerBundleObject(
    {
      digest: body.bundleSha256,
      bytes: actualBytes,
      createdById: 'plane-api',
    },
    client
  )
  // CF vars may be strings or JSON values. Strings stay worker-scoped in
  // plane_vars (render-inputs); JSON values are version-scoped and go through
  // computeDesired as `{"type":"json"}` bindings.
  const stringVars: Record<string, string> = Object.create(null)
  const jsonVars: Record<string, unknown> = Object.create(null)
  for (const [name, value] of Object.entries(body.vars)) {
    if (typeof value === 'string') {
      stringVars[name] = value
      continue
    }
    const checked = checkOfJsonBindingValue(value)
    if (!checked.ok) {
      const reason =
        checked.issue === 'non-finite'
          ? 'must contain only finite numbers'
          : checked.issue === 'too-deep'
            ? `nests deeper than ${OF_MAX_JSON_BINDING_DEPTH} levels`
            : checked.issue === 'lone-surrogate'
              ? 'contains a lone UTF-16 surrogate'
              : 'exceeds the JSON binding limit'
      throw new OfControlError(400, `vars.${name} ${reason}`)
    }
    jsonVars[name] = value
  }

  const [owner] = (await qrows('select team_id, cluster_id from plane_workers where id=$1', [
    workerId,
  ])) as { team_id: string; cluster_id: string }[]
  if (!owner) throw new OfControlError(404, 'Worker not found')
  const kvIds = body.bindings.filter((b) => b.type === 'KV').map((b) => b.resourceId)
  if (
    kvIds.length &&
    (
      await qrows(
        'select 1 from plane_retired_kv_namespaces where team_id=$1 and cluster_id=$2 and namespace_id=any($3::text[]) limit 1',
        [owner.team_id, owner.cluster_id, kvIds]
      )
    ).length
  )
    throw new OfControlError(409, 'KV namespace no longer exists')

  for (const binding of body.bindings) {
    if (binding.type !== 'K2' || typeof binding.resourceId !== 'string') continue
    const [stream] = await qrows(
      `select 1 from plane_k2_streams
        where stream_id=$1 and team_id=$2 and cluster_id=$3`,
      [binding.resourceId, owner.team_id, owner.cluster_id]
    )
    if (!stream) throw new OfControlError(400, 'K2 stream is not declared')
    const [deleting] = await qrows(
      `select 1 from plane_cell_ops
        where cell_id=$1 and kind='DROP' and status='PENDING' and resource_key=$2
          and payload->>'kind'='k2'
        limit 1`,
      [owner.cluster_id, binding.resourceId]
    )
    if (deleting) throw new OfControlError(400, 'K2 stream deletion is pending')
  }

  const assertNoPendingDrop = async (
    kind: 'd1' | 'queue' | 'k2',
    resourceId: string,
    label: string
  ): Promise<void> => {
    const [deleting] = await qrows(
      `select 1 from plane_cell_ops
        where cell_id=$1 and kind='DROP' and status='PENDING' and resource_key=$2
          and payload->>'kind'=$3
        limit 1`,
      [owner.cluster_id, resourceId, kind]
    )
    if (deleting) throw new OfControlError(400, `${label} deletion is pending`)
  }

  for (const binding of body.bindings) {
    if (binding.type !== 'D1' || typeof binding.resourceId !== 'string') continue
    const [database] = await qrows(
      `select 1 from plane_d1_databases
        where database_id=$1 and team_id=$2 and cluster_id=$3`,
      [binding.resourceId, owner.team_id, owner.cluster_id]
    )
    if (!database) throw new OfControlError(400, 'D1 database is not declared')
    await assertNoPendingDrop('d1', binding.resourceId, 'D1 database')
  }

  for (const binding of body.bindings) {
    if (binding.type !== 'QUEUE' || typeof binding.resourceId !== 'string') continue
    const [queue] = await qrows(
      `select 1 from plane_queues
        where queue_id=$1 and team_id=$2 and cluster_id=$3`,
      [binding.resourceId, owner.team_id, owner.cluster_id]
    )
    if (!queue) throw new OfControlError(400, 'Queue is not declared')
    await assertNoPendingDrop('queue', binding.resourceId, 'Queue')
  }

  for (const binding of body.bindings) {
    if (binding.type !== 'HYPERDRIVE' || typeof binding.resourceId !== 'string') continue
    const targetId = binding.resourceId.startsWith('ofdb:')
      ? binding.resourceId.slice('ofdb:'.length)
      : ''
    if (!/^[0-9a-f]{26}$/.test(targetId)) {
      throw new OfControlError(400, 'Hyperdrive binding must reference a plane hyperdrive resource')
    }
    const [hyperdrive] = await qrows(
      `select credential_user, credential_password from plane_hyperdrives
        where hyperdrive_id=$1 and team_id=$2 and cluster_id=$3`,
      [targetId, owner.team_id, owner.cluster_id]
    )
    if (!hyperdrive) throw new OfControlError(400, 'Hyperdrive resource is not declared')
    if (!hyperdrive.credential_user || !hyperdrive.credential_password) {
      throw new OfControlError(400, 'Hyperdrive credential is not configured')
    }
  }

  for (const binding of body.bindings) {
    if (binding.type !== 'PG' || typeof binding.resourceId !== 'string') continue
    const targetId = binding.resourceId.startsWith('ofpg:')
      ? binding.resourceId.slice('ofpg:'.length)
      : ''
    if (!/^[0-9a-f]{26}$/.test(targetId)) {
      throw new OfControlError(400, 'PG binding must reference a plane PG tenant resource')
    }
    const [tenant] = await qrows(
      `select credential_token from plane_pg_tenants
        where pg_id=$1 and team_id=$2 and cluster_id=$3`,
      [targetId, owner.team_id, owner.cluster_id]
    )
    if (!tenant) throw new OfControlError(400, 'PG tenant resource is not declared')
    if (!tenant.credential_token) {
      throw new OfControlError(400, 'PG tenant credential is not configured')
    }
  }

  // `nullable().optional()` inputs must reach the store as explicit nulls:
  // computeDesired distinguishes `null` from `undefined` while validating.
  const queueConsumers = (body.queueConsumers ?? []).map((c) => ({
    queueId: c.queueId,
    queueName: c.queueName,
    maxBatchSize: c.maxBatchSize ?? null,
    maxBatchTimeoutMs: c.maxBatchTimeoutMs ?? null,
    maxRetries: c.maxRetries ?? null,
    retryDelaySeconds: c.retryDelaySeconds ?? null,
    deadLetterQueueId: c.deadLetterQueueId ?? null,
    maxConcurrency: c.maxConcurrency ?? null,
  }))

  for (const consumer of queueConsumers) {
    const [queue] = await qrows(
      'select name from plane_queues where queue_id=$1 and team_id=$2 and cluster_id=$3',
      [consumer.queueId, owner.team_id, owner.cluster_id]
    )
    if (!queue) throw new OfControlError(400, 'Queue consumer target not found')
    if (String(queue.name) !== consumer.queueName) {
      throw new OfControlError(400, 'Queue consumer name does not match the target queue')
    }
    await assertNoPendingDrop('queue', consumer.queueId, 'Queue')
    if (consumer.deadLetterQueueId !== null) {
      const [dlq] = await qrows(
        'select 1 from plane_queues where queue_id=$1 and team_id=$2 and cluster_id=$3',
        [consumer.deadLetterQueueId, owner.team_id, owner.cluster_id]
      )
      if (!dlq) throw new OfControlError(400, 'Dead-letter queue not found')
      await assertNoPendingDrop('queue', consumer.deadLetterQueueId, 'Dead-letter queue')
    }
  }

  const tailConsumers = body.tailConsumers ?? []
  const streamingTailConsumers = body.streamingTailConsumers ?? []
  const tailIds = [...tailConsumers, ...streamingTailConsumers]
  if (new Set(tailIds).size !== tailIds.length) {
    throw new OfControlError(400, 'tail consumers must be unique across both channels')
  }
  if (tailIds.includes(workerId)) {
    throw new OfControlError(400, 'a worker cannot tail itself')
  }
  if (tailIds.length > 0) {
    const found = await qrows(
      `select id from plane_workers
        where id = any($1::text[]) and team_id=$2 and cluster_id=$3
          and runtime='OF' and status='ACTIVE' and active_version_id is not null`,
      [tailIds, owner.team_id, owner.cluster_id]
    )
    if (found.length !== tailIds.length) {
      throw new OfControlError(
        400,
        'tail consumers must be existing workers of the same team and cell'
      )
    }
  }

  const declaredDoClasses = body.durableObjectClasses ?? []
  if (new Set(declaredDoClasses.map((row) => row.className)).size !== declaredDoClasses.length) {
    throw new OfControlError(400, 'Durable Object class is declared more than once')
  }
  const declaredMode = new Map(declaredDoClasses.map((row) => [row.className, row.enableSql]))
  for (const className of body.exportedClassNames ?? []) {
    if (declaredMode.get(className) === false) {
      throw new OfControlError(
        400,
        `Durable Object class storage mode is contradictory: ${className}`
      )
    }
  }
  // Additive deploy declarations create rows in canonical order inside the
  // caller's transaction. They never rewrite a server-minted key and never
  // flip an existing class's storage surface.
  for (const declaration of [...declaredDoClasses].sort((left, right) =>
    left.className < right.className ? -1 : left.className > right.className ? 1 : 0
  )) {
    await client.query(
      `insert into plane_do_classes (worker_id, class_name, unique_key, enable_sql)
       values ($1,$2,$3,$4) on conflict (worker_id, class_name) do nothing`,
      [workerId, declaration.className, randomBytes(32).toString('hex'), declaration.enableSql]
    )
    const [stored] = await qrows(
      'select enable_sql from plane_do_classes where worker_id=$1 and class_name=$2',
      [workerId, declaration.className]
    )
    if (!stored) {
      throw new OfControlError(500, 'Durable Object class declaration was not persisted')
    }
    if ((stored.enable_sql === true) !== declaration.enableSql) {
      throw new OfControlError(
        409,
        `Durable Object class storage mode does not match the declared class: ${declaration.className}`
      )
    }
  }

  // `exportedClassNames` predates the class resource API. Keep it as an
  // alias that declares the classes instead of silently ignoring it.
  // Declare classes in canonical order: now that admission runs inside the
  // caller's transaction, overlapping concurrent versions must acquire the
  // same row locks in the same order.
  for (const className of [...(body.exportedClassNames ?? [])].sort()) {
    await client.query(
      `insert into plane_do_classes (worker_id, class_name, unique_key, enable_sql)
       values ($1,$2,$3,true) on conflict (worker_id, class_name) do nothing`,
      [workerId, className, randomBytes(32).toString('hex')]
    )
  }

  // Containers attach to this worker's SQLite DO classes. Validate with the
  // publication normalizer now so a bad declaration is a 400 at deploy, not
  // a failed publication later.
  const containers = body.containers?.length
    ? normalizeOfContainers(
        body.containers,
        new Map(
          (
            await qrows('select class_name, enable_sql from plane_do_classes where worker_id=$1', [
              workerId,
            ])
          ).map((row) => [String(row.class_name), { enableSql: row.enable_sql === true }] as const)
        ),
        (detail) =>
          new OfControlError(
            400,
            `Invalid container declaration: ${detail.replace(/^containers\.?/, '') || 'containers'}`
          )
      )
    : []

  for (const binding of body.bindings) {
    if (binding.type !== 'DO' || typeof binding.resourceId !== 'string') continue
    const sep = binding.resourceId.lastIndexOf(':')
    const declaringId = sep === -1 ? '' : binding.resourceId.slice(0, sep)
    const className = sep === -1 ? '' : binding.resourceId.slice(sep + 1)
    const [declaringWorker] = await qrows(
      `select id, status, active_version_id from plane_workers
        where id=$1 and team_id=$2 and cluster_id=$3`,
      [declaringId, owner.team_id, owner.cluster_id]
    )
    if (!declaringWorker) {
      throw new OfControlError(400, 'DO binding declaring worker is not in this team/cell')
    }
    if (
      declaringId !== workerId &&
      (declaringWorker.status !== 'ACTIVE' || declaringWorker.active_version_id == null)
    ) {
      throw new OfControlError(400, 'DO binding target worker is not active')
    }
    const [declared] = await qrows(
      'select 1 from plane_do_classes where worker_id=$1 and class_name=$2',
      [declaringId, className]
    )
    if (!declared) {
      throw new OfControlError(400, `Durable Object class is not declared: ${className}`)
    }
  }

  for (const binding of body.bindings) {
    if (binding.type !== 'FLAGSHIP' || typeof binding.resourceId !== 'string') continue
    const [flagshipApp] = await qrows(
      'select 1 from plane_flagship_apps where team_id=$1 and app_id=$2',
      [owner.team_id, binding.resourceId]
    )
    if (!flagshipApp) {
      throw new OfControlError(400, `Flagship app is not declared: ${binding.resourceId}`)
    }
  }

  for (const binding of body.bindings) {
    if (binding.type !== 'VECTORIZE' || typeof binding.resourceId !== 'string') continue
    const [index] = await qrows(
      `select name, dimensions, metric from plane_vectorize_indexes
        where index_id=$1 and team_id=$2 and cluster_id=$3`,
      [binding.resourceId, owner.team_id, owner.cluster_id]
    )
    if (!index) throw new OfControlError(400, 'Vectorize index is not declared')
    if (
      index.name !== binding.indexName ||
      Number(index.dimensions) !== binding.dimensions ||
      index.metric !== binding.metric
    ) {
      throw new OfControlError(400, 'Vectorize binding does not match the declared index')
    }
    const [purging] = await qrows(
      `select 1 from plane_cell_ops
        where cell_id=$1 and kind='STORAGE_PURGE' and status='PENDING' and resource_key=$2
          and payload->>'storage'='vectorize'
        limit 1`,
      [owner.cluster_id, binding.resourceId]
    )
    if (purging) throw new OfControlError(400, 'Vectorize index deletion is pending')
  }

  for (const binding of body.bindings) {
    if (binding.type !== 'SECRETS_STORE') continue
    const storeId = binding.storeId
    const secretName = binding.secretName
    if (
      typeof storeId !== 'string' ||
      typeof secretName !== 'string' ||
      !/^[A-Za-z0-9_.-]{1,100}$/.test(storeId) ||
      !/^[A-Za-z0-9_.-]{1,100}$/.test(secretName) ||
      `secrets-store:${storeId}:${secretName}`.length > 256
    ) {
      throw new OfControlError(400, 'Invalid Secrets Store binding')
    }
    const [secret] = await qrows(
      `select 1 from plane_secrets_store
        where team_id=$1 and store_id=$2 and secret_name=$3`,
      [owner.team_id, storeId, secretName]
    )
    if (!secret) throw new OfControlError(400, 'Secrets Store secret is not declared')
  }

  const assetsBasePath = (body.assetsBasePath ?? '/') === '/' ? null : (body.assetsBasePath ?? null)

  for (const binding of body.bindings) {
    try {
      serializeBinding(
        binding as unknown as OfBindingRecord,
        workerId,
        body.assetsRouting ?? null,
        body.assetsRunWorkerFirst ?? [],
        assetsBasePath
      )
    } catch (error) {
      throw new OfControlError(
        400,
        `Invalid binding ${String(binding.name)}: ${
          error instanceof Error ? error.message : 'invalid'
        }`
      )
    }
  }

  for (const binding of body.bindings) {
    if (binding.type !== 'ASSETS' || typeof binding.resourceId !== 'string') continue
    if (!deps.assetStore) {
      throw new OfControlError(409, 'Asset store is not configured')
    }
    const [claimed] = await qrows(
      'select 1 from plane_asset_manifests where team_id=$1 and digest=$2 limit 1',
      [owner.team_id, binding.resourceId]
    )
    if (!claimed || !(await deps.assetStore.hasManifest(owner.team_id, binding.resourceId))) {
      throw new OfControlError(400, 'Asset manifest is not uploaded')
    }
  }

  if (body.versionMetadata && Buffer.byteLength(body.tag ?? '', 'utf8') > OF_MAX_IDENTIFIER_LEN)
    throw new OfControlError(400, 'Version metadata tag exceeds 128 UTF-8 bytes')
  const capabilities = await store.cellCapabilities(owner.cluster_id, client)
  if (capabilities !== null) {
    const required = requiredCapabilities({
      cronCount: body.crons.length,
      bindingTypes: body.bindings
        .map((binding) => (typeof binding.type === 'string' ? binding.type : ''))
        .filter((type) => type.length > 0),
      queueConsumerCount: queueConsumers.length,
      workflowCount: 0,
      crossWorkerWorkflowCount: 0,
      serviceEntrypointCount: body.bindings.filter(
        (binding) => binding.type === 'SERVICE' && typeof binding.entrypoint === 'string'
      ).length,
      servicePropsCount: body.bindings.filter(
        (binding) => binding.type === 'SERVICE' && binding.props != null
      ).length,
      queueDeliveryDelayCount: body.bindings.filter(
        (binding) => binding.type === 'QUEUE' && typeof binding.deliveryDelaySeconds === 'number'
      ).length,
      workerLoaderCount: body.bindings.filter((binding) => binding.type === 'WORKER_LOADER').length,
      ...quotaNeeds(body.quotas),
      tailConsumerCount: tailConsumers.length,
      streamingTailConsumerCount: streamingTailConsumers.length,
      observabilityDeclared: body.observability != null,
      cacheDeclared: body.cache?.enabled === true,
      ...containerCapabilityNeeds(body.containers),
      versionMetadata: body.versionMetadata != null,
    })
    const missing = missingCapabilities(required, capabilities)
    if (missing.length > 0) {
      throw new OfControlError(
        409,
        `Cell lacks capabilities: ${missing.join(', ')}`,
        'OF_CELL_CAPABILITY_MISSING'
      )
    }
  }

  const envNames = new Set<string>()
  const claimEnvName = (name: string, source: string): void => {
    if (envNames.has(name)) {
      throw new OfControlError(400, `${source} name "${name}" collides with another env name`)
    }
    envNames.add(name)
  }
  for (const binding of body.bindings) {
    const name = binding?.name
    if (typeof name === 'string') claimEnvName(name, 'binding')
  }
  for (const name of Object.keys(body.vars)) claimEnvName(name, 'var')
  if (body.versionMetadata) claimEnvName(body.versionMetadata, 'versionMetadata')
  const existingSecrets = await qrows('select key from plane_secrets where worker_id=$1', [
    workerId,
  ])
  for (const secret of existingSecrets) {
    claimEnvName(String(secret.key), 'secret')
  }
  // Version activation replaces the worker text-var table wholesale. Validate
  // the version's complete env namespace up front: text vars + JSON vars +
  // persistent worker secrets share the same Cloudflare-compatible budget.
  if (Object.keys(body.vars).length + existingSecrets.length > OF_MAX_WORKER_ENV_ENTRIES) {
    throw new OfControlError(
      409,
      `Worker environment exceeds ${OF_MAX_WORKER_ENV_ENTRIES} vars/secrets`,
      'OF_WORKER_ENV_LIMIT'
    )
  }
  for (const workflow of await qrows(
    'select binding from plane_workflows where worker_id=$1 and binding is not null',
    [workerId]
  )) {
    claimEnvName(String(workflow.binding), 'workflow')
  }

  if (assetsBasePath !== null && body.assetsRouting == null) {
    throw new OfControlError(400, 'assetsBasePath requires assets routing')
  }
  const assetsBindingCount = body.bindings.filter((binding) => binding.type === 'ASSETS').length
  const assetsRunWorkerFirst = body.assetsRunWorkerFirst ?? []
  if (body.assetsRouting != null && assetsBindingCount !== 1) {
    throw new OfControlError(400, 'assets routing requires exactly one ASSETS binding')
  }
  if (assetsRunWorkerFirst.length > 0 && body.assetsRouting == null) {
    throw new OfControlError(400, 'assetsRunWorkerFirst requires assets routing')
  }
  if (body.assetsRouting === 'WORKER_FIRST' && assetsRunWorkerFirst.length > 0) {
    throw new OfControlError(400, 'WORKER_FIRST assets routing cannot carry rule lists')
  }
  if (assetsRunWorkerFirst.length > 0 && !validRunWorkerFirstRules(assetsRunWorkerFirst)) {
    throw new OfControlError(400, 'Invalid assetsRunWorkerFirst rules')
  }
  // Cloudflare models Browser Rendering as one `[browser]` binding per
  // Worker. Binding-name collision validation alone would permit BROWSER and
  // BROWSER_ALT side by side, which has no CF semantics and would make the
  // runner/session contract ambiguous.
  if (body.bindings.filter((binding) => binding.type === 'BROWSER').length > 1) {
    throw new OfControlError(400, 'Only one BROWSER binding is allowed per Worker')
  }

  const fp = sha256(
    JSON.stringify({
      bindings: body.bindings,
      vars: Object.keys(body.vars)
        .sort()
        .map((name) => [name, body.vars[name]]),
      crons: body.crons,
      compatibilityDate: body.compatibilityDate,
      compatibilityFlags: body.compatibilityFlags,
      quotas: body.quotas ?? null,
      queueConsumers,
      tailConsumers,
      streamingTailConsumers,
      tag: body.tag ?? '',
      versionMetadata: body.versionMetadata ?? null,
      observability: body.observability ?? null,
      cache: body.cache ?? null,
      jsonVars,
      assetsRouting: body.assetsRouting ?? null,
      assetsRunWorkerFirst: body.assetsRunWorkerFirst ?? [],
      assetsBasePath,
      exportedClassNames: body.exportedClassNames ?? [],
      // Only fingerprinted when declared so container-free versions keep
      // their existing dedup keys.
      ...(containers.length ? { containers } : {}),
    })
  )
  const effectiveQuotas = body.quotas ?? OF_DEFAULT_QUOTAS
  const input: OfCreateVersionInput = {
    workerId,
    versionId: body.versionId,
    bundleSha256: body.bundleSha256,
    bundleKey: bundleKeyFor(body.bundleSha256),
    bundleBytes: actualBytes,
    mainModule: body.mainModule,
    modules: body.modules,
    compatibilityDate: body.compatibilityDate,
    compatibilityFlags: body.compatibilityFlags,
    crons: body.crons,
    quotas: effectiveQuotas,
    varValues: stringVars,
    // A new note creates a distinct immutable version with the same runtime
    // configuration. Preserve the existing dedup key for unannotated clients.
    bindingsFingerprint: body.changeNote ? sha256(JSON.stringify([fp, body.changeNote])) : fp,
    runtimeConfigDigest: fp,
    changeNote: body.changeNote,
    bindings: body.bindings as unknown as readonly OfBindingRecord[],
    queueConsumers,
    tailConsumers: tailConsumers.length > 0 ? tailConsumers : undefined,
    streamingTailConsumers: streamingTailConsumers.length > 0 ? streamingTailConsumers : undefined,
    tag: body.tag ?? '',
    versionMetadata: body.versionMetadata ?? null,
    observability: body.observability ?? null,
    cache: body.cache ?? null,
    jsonVars: Object.keys(jsonVars).length > 0 ? jsonVars : null,
    assetsRouting: body.assetsRouting ?? null,
    assetsRunWorkerFirst: body.assetsRunWorkerFirst ?? [],
    assetsBasePath,
    exportedClassNames: body.exportedClassNames,
    ...(containers.length ? { containers } : {}),
    createdById,
  }
  return store.createVersionWithBindings(input, client)
}

/**
 * Create a version atomically. Standalone management calls open their own
 * transaction; the artifact deploy path passes the activation transaction's
 * client so worker-scoped class declarations roll back with a rejected fence.
 */
export async function createVersion(
  deps: AdminDeps,
  workerId: string,
  body: VersionBody,
  opts: { client?: PoolClient; createdById?: string } = {}
): Promise<CreateVersionResult> {
  const actor = opts.createdById ?? 'plane-api'
  if (opts.client) return createVersionInTransaction(deps, workerId, body, opts.client, actor)
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    const created = await createVersionInTransaction(deps, workerId, body, client, actor)
    await client.query('commit')
    return created
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function isWorkflowTarget(
  client: PoolClient,
  cell: string,
  targetWorkerId: string
): Promise<boolean> {
  const result = await client.query(
    'select 1 from plane_workflows where cluster_id=$1 and service_worker_id=$2 limit 1',
    [cell, targetWorkerId]
  )
  return result.rows.length > 0
}

async function isActiveTailTarget(
  client: PoolClient,
  cell: string,
  targetWorkerId: string
): Promise<boolean> {
  const result = await client.query(
    `select 1
       from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.cluster_id=$1
        and ((v.row->'tailConsumers') @> to_jsonb($2::text)
          or (v.row->'streamingTailConsumers') @> to_jsonb($2::text))
      limit 1`,
    [cell, targetWorkerId]
  )
  return result.rows.length > 0
}

/** Activate a version and replace its render-input vars atomically. The
 * reference plane's `PlaneCellTx` exposes `applyVersionVars`; keep this cast
 * local so the portable OfCellTx interface stays unchanged. */
export interface ActivatableVersion {
  readonly compatibilityDate: string
  readonly compatibilityFlags: readonly string[]
  readonly quotas?: OfQuotasRecord | null
  readonly versionId: string
  readonly varValues: Readonly<Record<string, string>>
  readonly bindings?: readonly {
    readonly name?: string
    readonly type?: string
    readonly resourceId?: string
  }[]
  readonly jsonVars?: Readonly<Record<string, unknown>> | null
  readonly versionMetadata?: string | null
  readonly queueConsumers?: readonly OfQueueConsumerDraft[] | null
  readonly tailConsumers?: readonly string[] | null
  readonly streamingTailConsumers?: readonly string[] | null
}

type VersionCreationResult = Awaited<ReturnType<typeof createVersion>>
type DeployMutationResult = VersionCreationResult & { activated: boolean }

/**
 * Activate inside a caller-supplied cell transaction. This is the exact
 * operation sequence used by the management API; exporting the primitive lets
 * the git-runner deploy endpoint include activation, publication, and job
 * fencing in one transaction without copying the validation semantics.
 */
export async function activateVersionInTransaction(
  tx: OfCellTx,
  teamIdValue: string,
  workerIdToActivate: string,
  version: ActivatableVersion,
  publish = true
): Promise<void> {
  assertWorkerCompatibility(version.compatibilityDate, version.compatibilityFlags)
  assertSecretsStoreBindings(version.bindings ?? [])
  const referenceTx = tx as unknown as {
    assertVersionReferences?: (
      teamId: string,
      workerIdToActivate: string,
      version: ActivatableVersion
    ) => Promise<void>
    applyVersionVars?: (workerId: string, vars: Readonly<Record<string, string>>) => Promise<void>
    workerSecretCount?: (workerId: string) => Promise<number>
  }
  if (referenceTx.assertVersionReferences) {
    await referenceTx.assertVersionReferences(teamIdValue, workerIdToActivate, version)
  }
  // An unpublished selection may stage a peer before its first deployment.
  if (publish) await tx.assertServiceTargetsInTx(workerIdToActivate, version.versionId)
  await tx.activateVersion(workerIdToActivate, version.versionId)
  if (typeof referenceTx.applyVersionVars !== 'function') {
    throw new OfControlError(501, 'store does not support version vars')
  }
  if (typeof referenceTx.workerSecretCount !== 'function') {
    throw new OfControlError(501, 'store does not support worker env budgets')
  }
  // Secrets can be created after a candidate version was saved, and legacy
  // versions can predate this budget. Re-validate at activation time because
  // activation atomically replaces the worker's text vars.
  const activationEnvEntries =
    Object.keys(version.varValues ?? {}).length +
    Object.keys(version.jsonVars ?? {}).length +
    (await referenceTx.workerSecretCount(workerIdToActivate))
  if (activationEnvEntries > OF_MAX_WORKER_ENV_ENTRIES) {
    throw new OfControlError(
      409,
      `Worker environment exceeds ${OF_MAX_WORKER_ENV_ENTRIES} vars/secrets`,
      'OF_WORKER_ENV_LIMIT'
    )
  }
  await referenceTx.applyVersionVars(workerIdToActivate, version.varValues ?? {})
}

async function activateVersionWithVarsAndPublish(
  deps: AdminDeps,
  cell: string,
  teamIdValue: string,
  workerIdToActivate: string,
  version: ActivatableVersion
): Promise<number | null> {
  const mutation = await mutateCellAndPublish(
    deps,
    {
      cellId: cell,
      cause: 'ACTIVATE',
      target: {
        workerId: workerIdToActivate,
        versionId: version.versionId,
        requestTeamId: teamIdValue,
      },
      beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
        workerIdToActivate,
        versionActivationLockKeys(teamIdValue, version)
      ),
    },
    async (client, tx) => {
      await assertAssetBindingsInTransaction(deps, client, teamIdValue, version.bindings ?? [])
      await activateVersionInTransaction(tx, teamIdValue, workerIdToActivate, version)
    }
  )
  return mutation.revision
}

/** System workers (r2 public access and future plane-owned infrastructure)
 * live in the reserved sys- namespace. They are fully managed by the plane:
 * user-driven deploys, activation or deletion would silently break the
 * feature they implement, so the mutation endpoints reject them. */
function assertNotSystemWorker(name: string): void {
  if (name.startsWith('sys-'))
    throw new OfControlError(403, 'This Worker is managed by the platform')
  assertNotPreviewWorker(name)
}

/** Preview Workers (`pr-<n>--<worker>`) are owned by the previews lifecycle:
 * their bindings are gated at git deploy time, so direct uploads, activation,
 * edits and deletes through the general Worker routes are refused. Use the
 * previews API to delete one. */
function assertNotPreviewWorker(name: string): void {
  if (isPreviewWorkerName(name))
    throw new OfControlError(
      403,
      'This Worker is a pull request preview; manage it through the previews API',
      'OF_PREVIEW_MANAGED'
    )
}

export const createWorkerInput = z
  .object({
    teamId,
    name: workerName,
    creationKey: z.string().uuid().optional(),
    template: z.enum(templateNames).optional(),
    git: z
      .object({
        installationId: z.string().regex(/^[0-9]{1,39}$/),
        repositoryOwner: z.string().refine(isValidGitHubOwner),
        repositoryName: z.string().refine(isValidGitHubRepositoryName),
        branch: z.string().refine(isValidGitBranch),
        commitSha: z.string().regex(/^(?!0{40}$)[0-9a-f]{40}$/),
        rootDirectory: z.string().refine(isValidRootDirectory).default('.'),
        installCommand: z.string().min(1).max(1024).optional(),
        buildCommand: z.string().min(1).max(1024).optional(),
        buildEnvironment: buildEnvironmentDraft.optional(),
      })
      .strict()
      .optional(),
    entrypoint: z.string().min(1).max(255).optional(),
    compatibilityDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict()

export const patchWorkerInput = z
  .object({
    entrypoint: z.string().min(1).max(255).optional(),
    compatibilityDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'DELETED']).optional(),
  })
  .strict()

export function registerWorkers(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/limits', async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const [row] = await rows(
      deps,
      `select w.active_version_id,w.status,c.capabilities,v.row->'quotas' as quotas,
        (select jsonb_build_object('revision',p.revision::text,'ackStatus',p.ack_status)
         from plane_publications p where p.cell_id=w.cluster_id and p.worker_id=w.id
           and p.version_id=w.active_version_id order by p.revision desc limit 1) as publication
       from plane_workers w join plane_cells c on c.cluster_id=w.cluster_id
       left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
       where w.id=$1 and w.team_id=$2 and w.cluster_id=$3`,
      [workerId(teamId, name), teamId, cellId]
    )
    if (!row) throw new OfControlError(404, 'Worker not found')
    return c.json({
      data: {
        activeVersionId: row.active_version_id,
        workerStatus: row.status,
        publication: row.publication,
        limits: describeLimits(
          row.quotas as OfQuotasRecord | null,
          row.capabilities as OfCellCapabilities | null
        ),
      },
    })
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/dependencies', async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const id = workerId(teamId, name)
    const [worker] = await rows(
      deps,
      `select w.id,
      coalesce((select jsonb_agg(jsonb_build_object('direction',case when d.source_id=w.id then 'outbound' else 'inbound' end,
        'workerId',p.id,'name',p.name,'teamId',p.team_id,'status',p.status,'kind',d.kind,
        'binding',d.binding,'entrypoint',d.entrypoint,'versionId',d.version_id)
        order by d.source_id,d.target_id,d.kind,d.binding)
        from plane_worker_dependencies d join plane_workers p
          on p.id=case when d.source_id=w.id then d.target_id else d.source_id end
          and p.cluster_id=w.cluster_id and p.team_id=w.team_id
        where d.cell_id=w.cluster_id and d.team_id=w.team_id and d.source_id<>d.target_id
          and (d.source_id=w.id or d.target_id=w.id)), '[]') as dependencies
      from plane_workers w where w.id=$1 and w.team_id=$2 and w.cluster_id=$3`,
      [id, teamId, cellId]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    return c.json({ data: { workerId: id, dependencies: worker.dependencies } })
  })

  app.get('/api/v1/worker-compatibility', (c) => c.json({ data: workerCompatibilityPolicy }))

  app.get('/api/v1/cron/preview', (c) => {
    const expression = parse(z.string().refine(validOfCronExpression), c.req.query('expression'))
    return c.json({ data: { times: nextCronTimes(expression, Date.now()) } })
  })

  app.get('/api/v1/cells/:cellId/workers', async (c) => {
    const cell = c.req.param('cellId')
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select w.*, v.created_at as deployed_at
         from plane_workers w
         left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
        where w.cluster_id=$1 and ($2::text is null or w.team_id=$2)
          and w.name not like 'sys-%'
          and w.name !~ '^pr-[0-9]+--'
        order by w.team_id, w.name`,
      [cell, team ?? null]
    )
    return c.json({ data: { workers: list.map(mapWorker) } })
  })

  app.post('/api/v1/cells/:cellId/workers', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(createWorkerInput, await readJson(c))
    auditHint(c, {
      teamId: body.teamId,
      resourceKind: 'worker',
      resourceId: `${cell}/${body.name}`,
      details: { template: body.template ?? null, git: Boolean(body.git) },
    })
    if (body.template && (!body.creationKey || body.git))
      throw new OfControlError(400, 'A template requires a creation key and a single source')
    if (body.template === 'kv-d1' && body.name.length > 60)
      throw new OfControlError(400, 'KV + D1 Worker names must be at most 60 characters')
    if (body.name.startsWith('sys-'))
      throw new OfControlError(400, 'The sys- name prefix is reserved')
    if (isPreviewWorkerName(body.name))
      throw new OfControlError(400, 'The pr-<number>-- name prefix is reserved for previews')
    const mainModule = body.entrypoint ?? (body.template ? 'main.js' : 'src/index.ts')
    const compatibilityDate = body.compatibilityDate ?? '2025-01-01'
    assertWorkerCompatibility(compatibilityDate, [])
    const template = body.template
      ? planTemplate(body.template, mainModule, compatibilityDate)
      : null
    if (template) {
      // Refuse before any row exists: deploying the template would fail the
      // same check later and leave an empty Worker behind.
      const caps = await deps.store.cellCapabilities(cell)
      const missing =
        caps === null ? [] : missingCapabilities(templateRequiredCapabilities(template), caps)
      if (missing.length > 0)
        throw new OfControlError(
          409,
          `Cell lacks capabilities: ${missing.join(', ')}`,
          'OF_CELL_CAPABILITY_MISSING'
        )
    }
    if (body.git && !body.creationKey)
      throw new OfControlError(400, 'A creation key is required for Git import')
    const buildEnvironment = resolveBuildEnvironment(body.git?.buildEnvironment ?? [])
    const importDigest = body.git
      ? sha256(JSON.stringify({ ...body.git, buildEnvironment: undefined }))
      : null
    let gitDeploymentId: string | undefined
    const id = workerId(body.teamId, body.name)
    await requireTeam(deps, body.teamId)
    // Placement lifecycle gate. A missing row is not an error: cells spring
    // into existence lazily on first publish, so only an explicitly
    // registered DRAINING cell refuses new workers. This is an advisory
    // pre-check — drain is an operator workflow, so the millisecond race
    // against a concurrent status flip carries no meaningful correctness
    // weight and needs no row lock.
    const [cellRow] = await rows(deps, 'select status from plane_cells where cell_id=$1', [cell])
    if (cellRow && String(cellRow.status) === 'DRAINING') {
      throw new OfControlError(
        409,
        'Cell is draining: new worker placement is refused until it is activated again',
        'OF_CELL_DRAINING'
      )
    }
    // Validate before inserting the worker: a reserved label, an invalid base
    // domain, or a generated name that violates the single-label managed
    // invariant must not leave a worker row without its ingress hostname.
    const managed =
      deps.defaultWorkerDomain === undefined
        ? null
        : validateManagedHostname(
            `${body.name}.${deps.defaultWorkerDomain}`,
            deps.defaultWorkerDomain,
            deps.reservedWorkerLabels
          )
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Serialize Worker creation per team, then decide the quota before the
      // insert. An existing id is a retry or conflict, not a new placement, so
      // it skips the quota check and keeps its idempotent response.
      await lockTeamWorkerQuota(client, body.teamId)
      const alreadyExists = await client.query('select 1 from plane_workers where id=$1', [id])
      if ((alreadyExists.rowCount ?? 0) === 0) await assertTeamWorkerQuota(client, body.teamId)
      const inserted = await client.query(
        `insert into plane_workers (id, team_id, cluster_id, name, entrypoint, compatibility_date, creation_key, creation_template)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (id) do nothing`,
        [
          id,
          body.teamId,
          cell,
          body.name,
          mainModule,
          compatibilityDate,
          body.creationKey ?? null,
          template,
        ]
      )
      if ((inserted.rowCount ?? 0) === 0) {
        // Worker ids are globally team-scoped, not cell-scoped: a conflict
        // means the worker already exists somewhere. Report a truthful
        // conflict instead of pretending a cross-cell creation succeeded.
        const existing = await client.query('select * from plane_workers where id=$1 for update', [
          id,
        ])
        const existingCell = existing.rows[0]?.cluster_id
        if (existingCell !== undefined && existingCell !== cell) {
          throw new OfControlError(
            409,
            'Worker already exists in another cell',
            'OF_WORKER_CONFLICT'
          )
        }
        if (body.creationKey && existing.rows[0]?.creation_key === body.creationKey) {
          const first = await client.query(
            'select deployment_id,metadata,build_environment from plane_git_deployments where worker_id=$1 and delivery_id=$2',
            [id, 'worker-import:' + body.creationKey]
          )
          if (
            (first.rows[0]?.metadata?.importDigest ?? null) !== importDigest ||
            JSON.stringify(
              readBuildEnvironment(deps.secrets, first.rows[0]?.build_environment ?? null)
            ) !== JSON.stringify(buildEnvironment)
          ) {
            throw new OfControlError(409, 'Creation key was used with a different Git source')
          }
          const previous = existing.rows[0]
          // An older console had only the creation key. The owner can explicitly
          // select its template while this Worker still has no deployment.
          if (
            template &&
            !previous.creation_template &&
            !previous.active_version_id &&
            !first.rowCount
          ) {
            const adopted = planTemplate(
              template.name,
              body.entrypoint ?? 'main.js',
              previous.compatibility_date
            )
            await client.query(
              'update plane_workers set creation_template=$2,entrypoint=$3 where id=$1',
              [id, adopted, adopted.mainModule]
            )
            previous.creation_template = adopted
            previous.entrypoint = adopted.mainModule
          }
          const priorPlan = previous.creation_template as WorkerTemplatePlan | null
          if (
            (priorPlan?.name ?? null) !== (body.template ?? null) ||
            (priorPlan &&
              ((body.entrypoint && priorPlan.mainModule !== body.entrypoint) ||
                (body.compatibilityDate && priorPlan.compatibilityDate !== body.compatibilityDate)))
          ) {
            throw new OfControlError(409, 'Creation key was used with different template settings')
          }
          await client.query('commit')
          return c.json({
            data: {
              worker: mapWorker(existing.rows[0]),
              resumed: true,
              gitDeploymentId: first.rows[0]?.deployment_id,
            },
          })
        }
        throw new OfControlError(409, 'Worker already exists', 'OF_WORKER_CONFLICT')
      }
      // The worker insert and hostname claim are one transaction. If another
      // worker owns the name, this worker creation rolls back instead of
      // silently existing without the default ingress promised by the API.
      if (managed) {
        await claimHostname(client, {
          workerId: id,
          hostname: managed.hostname,
          status: 'VERIFIED',
          kind: 'MANAGED',
        })
      }
      if (body.git && body.creationKey && importDigest) {
        gitDeploymentId = await queueWorkerImport(
          client,
          { id, team: body.teamId, cell, name: body.name },
          body.git,
          body.creationKey,
          importDigest,
          sealBuildEnvironment(deps.secrets, buildEnvironment)
        )
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    const [worker] = await rows(deps, 'select * from plane_workers where id=$1', [id])
    return c.json({ data: { worker: mapWorker(worker!), gitDeploymentId } }, 201)
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const [worker] = await rows(deps, 'select * from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    const activeVersionId = (worker.active_version_id as string | null) ?? null
    const versions = await deps.store.listVersions(id, {
      limit: 50,
      alwaysIncludeVersionId: activeVersionId,
    })
    const activeVersion = activeVersionId
      ? await deps.store.getVersionByVersionId(id, activeVersionId)
      : null
    const vars = await rows(
      deps,
      'select key, value from plane_vars where worker_id=$1 order by key',
      [id]
    )
    const secrets = await rows(
      deps,
      'select key from plane_secrets where worker_id=$1 order by key',
      [id]
    )
    const hosts = await rows(
      deps,
      `select hostname, status, kind, route_enabled, route_revision, verified_at as "verifiedAt", verification_token as "verificationToken",
        verification_expires_at as "verificationExpiresAt", tls_status, tls_error, tls_error_kind,
        tls_checked_at, cert_expires_at, tls_action_required, tls_next_retry_at
          from plane_hostnames where worker_id=$1`,
      [id]
    )
    return c.json({
      data: {
        worker: mapWorker(worker),
        versions,
        vars,
        activeCompatibility: activeVersion
          ? { date: activeVersion.compatibilityDate, flags: activeVersion.compatibilityFlags }
          : null,
        jsonVars: activeVersion?.jsonVars ?? null,
        observability: activeVersion?.observability ?? null,
        cache: activeVersion?.cache ?? null,
        versionMetadata: activeVersion?.versionMetadata ?? null,
        tailConsumers: activeVersion?.tailConsumers ?? [],
        streamingTailConsumers: activeVersion?.streamingTailConsumers ?? [],
        queueConsumers: activeVersion?.queueConsumers ?? [],
        assetsRouting: activeVersion?.assetsRouting ?? null,
        assetsRunWorkerFirst: activeVersion?.assetsRunWorkerFirst ?? [],
        secretKeys: secrets.map((r) => r.key),
        defaultHostname: defaultHostnameFor(deps, name),
        bindings: activeVersion?.bindings ?? [],
        hostnames: hosts.map(
          ({
            route_enabled,
            route_revision,
            verifiedAt,
            verificationToken,
            verificationExpiresAt,
            tls_status,
            tls_error,
            tls_error_kind,
            tls_checked_at,
            cert_expires_at,
            tls_action_required,
            tls_next_retry_at,
            ...host
          }) => ({
            ...(route_enabled === false ? { routeEnabled: false } : {}),
            ...(route_revision != null ? { routeRevision: Number(route_revision) } : {}),
            ...host,
            ...(verifiedAt ? { verifiedAt } : {}),
            ...(verificationToken ? { verificationToken, verificationExpiresAt } : {}),
            ...mapTlsWireFields(
              {
                tls_status,
                tls_error,
                tls_error_kind,
                tls_checked_at,
                cert_expires_at,
                tls_action_required,
                tls_next_retry_at,
              },
              deps.tlsVerification?.intervalMs
            ),
          })
        ),
      },
    })
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-objects', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const [worker] = await rows(
      deps,
      'select active_version_id from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const versionId = worker.active_version_id as string | null
    const version = versionId ? await deps.store.getVersionByVersionId(id, versionId) : null
    const classes = await rows(
      deps,
      `select class_name, unique_key, enable_sql, transfer_from_worker_id
         from plane_do_classes where worker_id=$1 order by class_name`,
      [id]
    )
    const bindings = (version?.bindings ?? []).filter((b) => b.type === 'DO')
    return c.json({
      data: {
        versionId,
        classes: classes.map((row) => ({
          className: String(row.class_name),
          uniqueKey: String(row.unique_key),
          enableSql: row.enable_sql === true,
          transferFromWorkerId: (row.transfer_from_worker_id as string | null) ?? null,
        })),
        bindings,
      },
    })
  })

  app.patch('/api/v1/cells/:cellId/teams/:teamId/workers/:name', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotPreviewWorker(name)
    const id = workerId(team, name)
    const body = parse(patchWorkerInput, await readJson(c))
    if (body.compatibilityDate !== undefined) assertWorkerCompatibility(body.compatibilityDate, [])
    const mutation = await mutateCellAndPublish(
      deps,
      {
        cellId: cell,
        cause: 'CONFIG',
        target: { workerId: id, requestTeamId: team },
        beforeCellLock: lockWorkerEnvBeforeCell(id),
      },
      async (client, tx) => {
        const locked = await client.query(
          'select id from plane_workers where id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
        if (locked.rows.length === 0) throw new OfControlError(404, 'Worker not found')
        if (body.status !== undefined && body.status !== 'ACTIVE') {
          // The worker row lock is the serialization point with activation:
          // once it is acquired, either a referencing activation is already
          // visible here or a later activation blocks and then fails its own
          // target-state revalidation.
          if (await tx.countServiceDependents(id)) {
            throw new OfControlError(409, 'Worker is referenced by a selected service binding')
          }
          if (await isActiveTailTarget(client, cell, id)) {
            throw new OfControlError(409, 'Worker is an active tail consumer')
          }
          if (await isWorkflowTarget(client, cell, id)) {
            throw new OfControlError(409, 'Worker is the target of a workflow binding')
          }
        }
        const updated = await client.query(
          `update plane_workers set
             entrypoint = coalesce($3, entrypoint),
             compatibility_date = coalesce($4, compatibility_date),
             status = coalesce($5, status)
           where id=$1 and cluster_id=$2 returning *`,
          [id, cell, body.entrypoint ?? null, body.compatibilityDate ?? null, body.status ?? null]
        )
        return updated.rows[0]!
      }
    )
    return c.json({ data: { worker: mapWorker(mutation.result), revision: mutation.revision } })
  })

  app.delete('/api/v1/cells/:cellId/teams/:teamId/workers/:name', async (c) => {
    assertNotSystemWorker(c.req.param('name'))
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const mutation = await mutateCellAndPublish(
      deps,
      {
        cellId: cell,
        cause: 'DELETE',
        target: { workerId: id, requestTeamId: team },
        allocateRevisionFirst: true,
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(id, [doWorkerLockKey(id)]),
      },
      async (client, tx, publicationRevision) => {
        // Lock the worker before any dependency predicate is evaluated. An
        // activation that references this worker takes a SHARE lock on the same
        // row; whichever transaction wins the row-lock race rechecks the other
        // transaction's committed state instead of using a stale precheck.
        const locked = await client.query(
          'select id from plane_workers where id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
        if (locked.rows.length === 0) throw new OfControlError(404, 'Worker not found')
        if (await isActiveTailTarget(client, cell, id)) {
          throw new OfControlError(409, 'Worker is an active tail consumer')
        }
        if (await isWorkflowTarget(client, cell, id)) {
          throw new OfControlError(409, 'Worker is the target of a workflow binding')
        }
        const transferSource = await client.query(
          'select 1 from plane_do_classes where transfer_from_worker_id=$1 limit 1',
          [id]
        )
        if (transferSource.rows.length > 0) {
          throw new OfControlError(409, 'Worker is a DO class transfer source')
        }
        if (publicationRevision === null) {
          throw new Error('worker deletion requires a publication revision')
        }
        await tx.deleteWorker(id, [], {
          revision: publicationRevision,
          actorId: 'plane-admin',
        })
      }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  app.get(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/source',
    async (c) => {
      const { cellId, teamId, name, versionId } = c.req.param()
      const [version] = await rows(
        deps,
        `select v.bundle_sha256, v.row from plane_versions v
      join plane_workers w on w.id=v.worker_id where w.cluster_id=$1 and w.id=$2 and v.version_id=$3`,
        [cellId, workerId(teamId, name), versionId]
      )
      if (!version) throw new OfControlError(404, 'Version not found')
      const digest = String(version.bundle_sha256)
      const object = await deps.bundleStore.get(bundleKeyFor(digest))
      if (!object) throw new OfControlError(404, 'Bundle not found')
      if (object.bytes !== null && object.bytes > editorLimit) {
        await object.stream.cancel()
        throw new OfControlError(413, 'Bundle exceeds the 10 MiB editor limit')
      }
      const bytes = await readBoundedStream(
        object.stream,
        editorLimit,
        new OfControlError(413, 'Bundle exceeds the 10 MiB editor limit')
      )
      if (!verifyRuntimeBundle(digest, bytes))
        throw new OfControlError(422, 'Bundle has no editable module sources')
      const bundle = JSON.parse(new TextDecoder().decode(bytes))
      const row = version.row as Record<string, unknown>
      const config = Object.fromEntries(configFields.map((field) => [field, row[field]]))
      return c.json({
        data: {
          mainModule: bundle.mainModule,
          modules: bundle.modules,
          ...(c.get('member') ? {} : { config: { ...config, jsonVars: row.jsonVars ?? {} } }),
        },
      })
    }
  )

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const [worker] = await rows(deps, 'select 1 from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    const versions = await deps.store.listVersions(id, { limit: 100 })
    return c.json({ data: { versions } })
  })

  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotPreviewWorker(name)
    const id = workerId(team, name)
    const [worker] = await rows(deps, 'select * from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const body = parse(versionBody, await readJson(c))
    const { version, created } = await createVersion(deps, id, body)
    return c.json({ data: { version, created } }, created ? 201 : 200)
  })

  // JSON bindings belong to a version. Copy its immutable configuration and
  // bundle reference, then snapshot the live text vars under the env lock.
  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/json-vars', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const request = parse(
      z
        .object({
          baseVersionId: z.string().min(1).max(128),
          jsonVars: jsonVariableMap,
          activate: z.boolean().default(true),
        })
        .strict(),
      await readJson(c)
    )
    const [base] = await rows(
      deps,
      `select w.active_version_id,v.row from plane_workers w left join plane_versions v
       on v.worker_id=w.id and v.version_id=w.active_version_id where w.cluster_id=$1 and w.id=$2`,
      [cell, id]
    )
    if (!base) throw new OfControlError(404, 'Worker not found')
    if (base.active_version_id !== request.baseVersionId || !base.row)
      throw new OfControlError(409, 'Active version changed. Reload JSON variables.')
    const version = base.row as Record<string, unknown>
    const inherited = Object.fromEntries(
      configFields.filter((k) => version[k] != null).map((k) => [k, version[k]])
    )
    const body = parse(versionBody, {
      ...inherited,
      versionId: 'v-' + randomBytes(12).toString('hex'),
      bundleSha256: version.bundleSha256,
      bundleBytes: version.bundleBytes,
      mainModule: version.mainModule,
      modules: version.modules,
    })
    if (request.activate && !deps.signing)
      throw new OfControlError(501, 'Signing is not configured')
    const mutation = await mutateCellAndPublish<CreateVersionResult>(
      deps,
      {
        cellId: cell,
        cause: 'CONFIG',
        publish: request.activate,
        target: ({ version }) => ({
          workerId: id,
          versionId: version.versionId,
          requestTeamId: team,
        }),
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(id, versionAdmissionLockKeys(id, body)),
      },
      async (client, tx) => {
        const current = await client.query(
          'select active_version_id,status from plane_workers where id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
        if (current.rows[0]?.active_version_id !== request.baseVersionId)
          throw new OfControlError(409, 'Active version changed. Reload JSON variables.')
        if (request.activate && current.rows[0].status !== 'ACTIVE')
          throw new OfControlError(409, 'Worker must be active to publish JSON variables')
        const text = await client.query(
          'select key,value from plane_vars where worker_id=$1 order by key',
          [id]
        )
        if (text.rows.some((r) => Object.hasOwn(request.jsonVars, r.key)))
          throw new OfControlError(409, 'JSON variable conflicts with a text variable')
        body.vars = {
          ...request.jsonVars,
          ...Object.fromEntries(text.rows.map((r) => [r.key, r.value])),
        }
        const result = await createVersion(deps, id, body, { client })
        const routes = await client.query(
          `select 1 from plane_versions a join plane_versions b on b.worker_id=a.worker_id
        where a.worker_id=$1 and a.version_id=$2 and b.version_id=$3 and
        (a.kv_binding_routes<>b.kv_binding_routes or a.r2_binding_routes<>b.r2_binding_routes)`,
          [id, request.baseVersionId, result.version.versionId]
        )
        if (routes.rowCount)
          throw new OfControlError(
            409,
            'Storage binding target changed. Review bindings before deploying.'
          )
        if (request.activate) await activateVersionInTransaction(tx, team, id, result.version)
        return result
      }
    )
    return c.json(
      {
        data: {
          versionId: mutation.result.version.versionId,
          activated: request.activate,
          revision: mutation.revision,
        },
      },
      mutation.result.created ? 201 : 200
    )
  })

  // One-call deploy: create the version, optionally activate it, optionally
  // publish the cell. The bundle bytes are still uploaded first via
  // `PUT /cells/{cell}/bundles/{sha256}`; this endpoint validates that upload.
  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotPreviewWorker(name)
    const id = workerId(team, name)
    const [worker] = await rows(
      deps,
      'select id from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const body = parse(deployBody, await readJson(c))
    const admissionKeys = versionAdmissionLockKeys(id, body)
    if (body.publish && !deps.signing) {
      throw new OfControlError(501, 'Signing is not configured')
    }
    const mutation = await mutateCellAndPublish<DeployMutationResult>(
      deps,
      {
        cellId: cell,
        cause: 'DEPLOY',
        publish: body.publish,
        target: (result) => ({
          workerId: id,
          versionId: result.version.versionId,
          requestTeamId: team,
        }),
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(id, admissionKeys),
      },
      async (client, tx) => {
        const { version, created } = await createVersion(deps, id, body, { client })
        let activated = false
        if (body.activate) {
          await activateVersionInTransaction(tx, team, id, version, body.publish)
          activated = true
        }
        return { version, created, activated }
      }
    )
    return c.json(
      { data: { ...mutation.result, revision: mutation.revision } },
      mutation.result.created ? 201 : 200
    )
  })

  app.post(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/activate',
    async (c) => {
      const { cellId: cell, teamId: team, name, versionId } = c.req.param()
      assertNotPreviewWorker(name)
      const id = workerId(team, name)
      const [worker] = await rows(
        deps,
        'select id from plane_workers where id=$1 and cluster_id=$2',
        [id, cell]
      )
      if (!worker) throw new OfControlError(404, 'Worker not found')
      const version = await deps.store.getVersionByVersionId(id, versionId)
      if (!version) throw new OfControlError(404, 'Version not found')
      const revision = await activateVersionWithVarsAndPublish(deps, cell, team, id, version)
      return c.json({ data: { workerId: id, versionId, activated: true, revision } })
    }
  )

  /**
   * Source-level deploy for browser/console clients: accepts raw module
   * sources, builds the canonical runtime bundle server-side, stores it and
   * runs the identical create/activate/publish pipeline as /deploy. Keeping
   * bundling server-side means browser clients never need node primitives,
   * and the deploy boundary validates the same way for every client.
   */
  const workerDeployPath = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
  const deployPaths = [
    `${workerDeployPath}/deploy-source` as const,
    `${workerDeployPath}/template-deployment` as const,
  ]
  app.on('POST', deployPaths, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotSystemWorker(name)
    const id = workerId(team, name)
    const fromTemplate = c.req.path.endsWith('/template-deployment')
    const [worker] = await rows(
      deps,
      'select id,creation_template from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const input = await readJson(c, fromTemplate ? 1024 : editorLimit)
    let template: WorkerTemplatePlan | undefined
    if (fromTemplate) {
      const { attemptId } = parse(z.object({ attemptId: z.string().uuid() }).strict(), input)
      const plan = worker.creation_template as WorkerTemplatePlan | null
      if (!plan || plan.attemptId !== attemptId)
        throw new OfControlError(409, 'Template attempt no longer matches this Worker')
      if (plan.receipt) return c.json({ data: plan.receipt })
      template = plan
    }
    const raw: Record<string, unknown> = template
      ? {
          baseVersionId: null,
          mainModule: template.mainModule,
          compatibilityDate: template.compatibilityDate,
          compatibilityFlags: templateCompatibilityFlags(template),
          modules: [{ name: template.mainModule, type: 'esModule', text: template.source }],
          bindings: templateBindings(template, id),
          durableObjectClasses: templateDurableObjects(template),
          crons: templateCrons(template),
          ...(templateContainers(template).length
            ? { containers: templateContainers(template) }
            : {}),
        }
      : parse(z.record(z.string(), z.unknown()), input)
    const tokenId = c.get('workerToken')?.id
    const member = c.get('member')
    const actor = member ? 'member:' + member.login : tokenId ? 'token:' + tokenId : undefined
    if (actor) {
      const allowed = [
        'baseVersionId',
        'mainModule',
        'modules',
        'changeNote',
        'activate',
        'publish',
      ]
      if (
        !Object.hasOwn(raw, 'baseVersionId') ||
        Object.keys(raw).some((k) => !allowed.includes(k))
      ) {
        throw new OfControlError(
          403,
          'Code deployment requires baseVersionId and preserves Worker configuration'
        )
      }
    }
    const { baseVersionId, jsonVars: jsonPatch, ...request } = raw
    const baseId = baseVersionId === undefined ? undefined : parse(baseVersionSchema, baseVersionId)
    const clientSentVars = Object.hasOwn(request, 'vars')
    if (jsonPatch !== undefined && (baseId === undefined || clientSentVars)) {
      throw new OfControlError(
        400,
        'jsonVars requires baseVersionId and cannot be combined with vars'
      )
    }
    const defaults: Record<string, unknown> = {}
    let jsonVars: Record<string, unknown> = {}
    if (baseId) {
      const [base] = await rows(
        deps,
        'select row from plane_versions where worker_id=$1 and version_id=$2',
        [id, baseId]
      )
      if (!base) throw new OfControlError(409, 'Base version no longer exists')
      const previous = base.row as Record<string, unknown>
      for (const field of configFields)
        if (previous[field] != null) defaults[field] = previous[field]
      defaults.mainModule = previous.mainModule
      jsonVars = (previous.jsonVars ?? {}) as Record<string, unknown>
    }
    if (jsonPatch !== undefined) {
      jsonVars = parse(jsonVariableMap, jsonPatch)
    }
    const body = parse(deploySourceBody, { ...defaults, ...request })
    assertWorkerCompatibility(body.compatibilityDate, body.compatibilityFlags)
    assertSecretsStoreBindings(body.bindings)
    if (body.publish && !deps.signing) {
      throw new OfControlError(501, 'Signing is not configured')
    }
    const moduleNames = body.modules.map((m) => m.name)
    const mainModule =
      body.mainModule ??
      (moduleNames.includes('main.js')
        ? 'main.js'
        : moduleNames.includes('index.js')
          ? 'index.js'
          : moduleNames[0]!)
    let bundle
    try {
      bundle = buildRuntimeBundle({
        mainModule,
        modules: body.modules,
        compatibilityDate: body.compatibilityDate,
        compatibilityFlags: body.compatibilityFlags,
      })
    } catch (error) {
      throw new OfControlError(
        400,
        `Cannot build a runnable bundle: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    const bytes = new Uint8Array(bundle.bytes)
    await deps.store.registerBundleObject({
      digest: bundle.digest,
      bytes: bytes.byteLength,
      createdById: actor ?? 'plane-api',
    })
    await deps.bundleStore.put(bundleKeyFor(bundle.digest), bytes)
    const { modules: sourceModules, activate, publish, versionId, ...rest } = body
    /* Vars are version-scoped and activation reasserts the version's
     * snapshot over plane_vars — so a deploy that carries no vars would wipe
     * every key written through the settings API. The console's settings
     * page is the source of truth for them: unless the request explicitly
     * declares vars (even empty), the version inherits the worker's current
     * rows, matching what the dashboard does on redeploy. */
    const baseVersionInput: VersionBody = {
      ...rest,
      versionId: versionId ?? `v-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      bundleSha256: bundle.digest,
      bundleBytes: bytes.byteLength,
      mainModule,
      modules: sourceModules.map((m) => m.name),
    }
    const admissionKeys = versionAdmissionLockKeys(id, baseVersionInput)
    const mutation = await mutateCellAndPublish<DeployMutationResult>(
      deps,
      {
        cellId: cell,
        cause: 'DEPLOY',
        allocateRevisionFirst: !!template,
        publishedById: actor,
        publish,
        target: (result) => ({
          workerId: id,
          versionId: result.version.versionId,
          requestTeamId: team,
        }),
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(id, admissionKeys),
      },
      async (client, tx, revision) => {
        if (tokenId) {
          const grant = await client.query(
            'select 1 from plane_worker_tokens where id=$1 and worker_id=$2 and cell_id=$3 and revoked_at is null and expires_at>clock_timestamp() for share',
            [tokenId, id, cell]
          )
          if (!grant.rowCount) throw new OfControlError(401, 'Worker token expired or revoked')
        }
        if (member) {
          const grant = await client.query(
            `select 1 from plane_members m join plane_team_members t using(login)
             where m.login=$1 and m.credential_hash=$2 and m.revoked_at is null
               and t.team_id=$3 and t.role='deployer' for share of m,t`,
            [member.login, member.credentialHash, team]
          )
          if (!grant.rowCount) throw new OfControlError(403, 'Deployment permission changed')
        }
        const versionInput = { ...baseVersionInput }
        if (baseId !== undefined) {
          const current = await client.query(
            'select active_version_id,status,creation_template from plane_workers where id=$1 and cluster_id=$2 for update',
            [id, cell]
          )
          if (template) {
            const saved = current.rows[0]?.creation_template as WorkerTemplatePlan | null
            if (saved?.attemptId !== template.attemptId)
              throw new OfControlError(409, 'Template attempt no longer matches this Worker')
            if (saved.receipt) throw new TemplateReplay(saved.receipt)
            if (current.rows[0]?.status !== 'ACTIVE')
              throw new OfControlError(409, 'Worker must be active to deploy the template')
          }
          if (!current.rowCount || current.rows[0].active_version_id !== baseId) {
            throw new OfControlError(
              409,
              'Active version changed. Reopen the editor to load the current version.'
            )
          }
        }
        if (!clientSentVars) {
          const current = await client.query(
            'select key, value from plane_vars where worker_id=$1 order by key',
            [id]
          )
          const strings = Object.fromEntries(current.rows.map((row) => [row.key, row.value]))
          if (Object.keys(jsonVars).some((key) => Object.hasOwn(strings, key))) {
            throw new OfControlError(409, 'JSON variable conflicts with a string variable')
          }
          versionInput.vars = { ...jsonVars, ...strings } as VersionBody['vars']
        }
        if (template) await provisionTemplateResources(client, template, team, cell, name)
        const { version, created } = await createVersion(deps, id, versionInput, {
          client,
          createdById: actor,
        })
        let activated = false
        if (activate) {
          await activateVersionInTransaction(tx, team, id, version, publish)
          activated = true
        }
        if (template)
          await client.query(
            "update plane_workers set creation_template=jsonb_set(creation_template,'{receipt}',$2::jsonb) where id=$1",
            [id, JSON.stringify({ versionId: version.versionId, revision })]
          )
        return { version, created, activated }
      }
    ).catch((error: unknown) => {
      if (error instanceof TemplateReplay) return error
      throw error
    })
    if (mutation instanceof TemplateReplay) return c.json({ data: mutation.receipt })
    if (template)
      return c.json(
        { data: { versionId: mutation.result.version.versionId, revision: mutation.revision } },
        201
      )
    return c.json(
      {
        data: {
          ...mutation.result,
          ...(actor ? { version: { versionId: mutation.result.version.versionId } } : {}),
          revision: mutation.revision,
          bundleDigest: bundle.digest,
        },
      },
      mutation.result.created ? 201 : 200
    )
  })
}
