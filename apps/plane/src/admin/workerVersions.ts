import { quotaNeeds } from '../workerLimits.js'
import { randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  assertWorkerCompatibility,
  assertSecretsStoreBindings,
  OF_DEFAULT_QUOTAS,
  OF_MAX_JSON_BINDING_DEPTH,
  checkOfJsonBindingValue,
  OF_MAX_IDENTIFIER_LEN,
  OF_MAX_WORKER_ENV_ENTRIES,
  OfControlError,
  missingCapabilities,
  serializeBinding,
  validRunWorkerFirstRules,
  requiredCapabilities,
  containerCapabilityNeeds,
  normalizeOfContainers,
  bundleKeyFor,
  type OfBindingRecord,
  type OfCellTx,
  type OfCreateVersionInput,
  type OfQueueConsumerDraft,
  type OfQuotasRecord,
} from 'openflare-control'
import { lockWorkerEnvBeforeCell, mutateCellAndPublish } from '../publish.js'
import type { VersionBody } from './workerVersionSchemas.js'
import { type AdminDeps, doClassLockKey, doWorkerLockKey, sha256 } from './context.js'

export type CreateVersionResult = Awaited<
  ReturnType<AdminDeps['store']['createVersionWithBindings']>
>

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

export async function isWorkflowTarget(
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

export async function isActiveTailTarget(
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
export type DeployMutationResult = VersionCreationResult & { activated: boolean }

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

export async function activateVersionWithVarsAndPublish(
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
