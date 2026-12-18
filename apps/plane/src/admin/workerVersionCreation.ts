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
  type OfCreateVersionInput,
} from 'openflare-control'
import type { VersionBody } from './workerVersionSchemas.js'
import { type AdminDeps, sha256 } from './context.js'
import { assertContainerCredentialScopes } from './registryCredentials.js'
import { acquireAdvisoryXactLocks, versionAdmissionLockKeys } from './workerVersionLocks.js'
import { assertWorkerVarsRevision } from '../workerVarsRevision.js'
import { insertAuditEvent, type AuditActorKind } from '../audit.js'
import {
  claimTeamBundle,
  consumeTeamBundleClaimProof,
  effectiveTeamBundleQuotaBytes,
  invalidateTeamBundleBackfill,
  type TeamBundleClaimProof,
} from '../teamBundleQuotas.js'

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

/** The 409 for a version or template whose required capability bits the
 * cell does not report as `true`. A cell that has never reported (`null`) is
 * refused the same way (#911: unknown is not supported), but the message says
 * so — that state clears by itself once the cell controller pulls its first
 * publication and acks with its inventory, so the refusal is retryable rather
 * than a verdict that the cell lacks the feature. */
export function cellCapabilityMissingError(
  missing: readonly string[],
  capabilities: unknown
): OfControlError {
  return new OfControlError(
    409,
    capabilities == null
      ? `Cell has not reported its capabilities yet (required: ${missing.join(', ')}); retry once its cell controller has acknowledged a publication`
      : `Cell lacks capabilities: ${missing.join(', ')}`,
    'OF_CELL_CAPABILITY_MISSING'
  )
}

/** Admission error for a KV/R2 target that is not declared in the worker's
 * team and cell. The artifact deploy path recognizes this internal type so it
 * can preserve its established missing-resource response without matching
 * response text. */
export class UndeclaredStorageBindingError extends OfControlError {
  constructor(bindingType: 'KV' | 'R2') {
    super(400, bindingType === 'KV' ? 'KV namespace is not declared' : 'R2 bucket is not declared')
  }
}

const requestBodyCaptureOf = (observability: unknown): boolean =>
  !!observability &&
  typeof observability === 'object' &&
  (observability as { requestBodyCapture?: unknown }).requestBodyCapture === true

/** Map the version `createdById` spellings used by the deploy routes
 * (`plane-api`, `member:<login>`, `token:<id>`, `git-job:<id>`) onto audit
 * actor kinds, so the request-body toggle audit names the real actor. */
function auditActorOf(createdById: string): { kind: AuditActorKind; id: string } {
  if (createdById.startsWith('member:'))
    return { kind: 'member', id: createdById.slice('member:'.length) }
  if (createdById.startsWith('token:')) return { kind: 'worker_token', id: createdById.slice(6) }
  if (createdById.startsWith('git-job:'))
    return { kind: 'git_runner', id: createdById.slice('git-job:'.length) }
  return { kind: 'system', id: createdById }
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
  createdById: string,
  teamBundleClaimProof?: TeamBundleClaimProof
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
  await acquireAdvisoryXactLocks(
    client,
    versionAdmissionLockKeys(workerId, body),
    deps.advisoryLockTimeoutMs
  )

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
  const [owner] = (await qrows('select team_id, cluster_id from plane_workers where id=$1', [
    workerId,
  ])) as { team_id: string; cluster_id: string }[]
  if (!owner) throw new OfControlError(404, 'Worker not found')
  if (body.expectedVarsRevision !== undefined) {
    await assertWorkerVarsRevision(client, workerId, body.expectedVarsRevision)
  }
  // Charge the bundle against the owning team's quota before registering
  // it: this is the single admission point every version-creating route
  // funnels through (/deploy, /versions, deploy-source, git artifact
  // deploy, clones), so no successful deploy can add distinct bytes to the
  // shared store past the team's limit. Admission already holds the global
  // bundle lock, which precedes the per-team claim lock in the canonical
  // order. Deploy-source claims before writing bytes and passes the proof
  // here, so the same transaction skips a duplicate claim only when client,
  // team, digest, byte count and quota all match; every other route claims
  // independently. With the quota disabled no claim is made, and a newly
  // created version invalidates the team's legacy-backfill marker so
  // re-enabling the quota folds it in.
  const bundleQuota = effectiveTeamBundleQuotaBytes(deps.teamBundleQuotaBytes)
  if (bundleQuota !== null) {
    const proofReused = consumeTeamBundleClaimProof(
      teamBundleClaimProof,
      client,
      owner.team_id,
      body.bundleSha256,
      actualBytes,
      bundleQuota
    )
    if (!proofReused) {
      await claimTeamBundle(client, owner.team_id, body.bundleSha256, actualBytes, bundleQuota)
    }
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

  let effectiveJsonVars = jsonVars
  if (body.keepVars) {
    const [active] = await qrows(
      `select v.row->'jsonVars' as json_vars
         from plane_workers w
         left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
        where w.id=$1`,
      [workerId]
    )
    const activeJsonVars =
      active?.json_vars !== null &&
      typeof active?.json_vars === 'object' &&
      !Array.isArray(active.json_vars)
        ? (active.json_vars as Record<string, unknown>)
        : {}
    effectiveJsonVars = Object.create(null)
    for (const [name, value] of Object.entries(activeJsonVars)) {
      if (!Object.hasOwn(body.vars, name)) effectiveJsonVars[name] = value
    }
    for (const [name, value] of Object.entries(jsonVars)) effectiveJsonVars[name] = value
  }

  // KV bindings name the logical namespace id. New shared-storage rows are
  // routed to their physical incarnation when the version is inserted;
  // legacy rows (`shared_storage=false`) deliberately keep the logical id as
  // their storage address. Both forms still must be catalog rows owned by
  // this worker's team and cell — otherwise a typo deploys as an empty,
  // unreachable keyspace. The advisory locks acquired above serialize the
  // lifecycle delete route, and FOR SHARE keeps the catalog row pinned for
  // the rest of this admission transaction. A row whose purge is still
  // pending is midway through deletion: binding to it now would either die
  // with the retirement or resurrect the keyspace the purge is erasing.
  for (const binding of body.bindings) {
    if (binding.type !== 'KV' || typeof binding.resourceId !== 'string') continue
    const [namespace] = await qrows(
      `select 1 from plane_kv_namespaces
        where namespace_id=$1 and team_id=$2 and cluster_id=$3 for share`,
      [binding.resourceId, owner.team_id, owner.cluster_id]
    )
    if (namespace) {
      const [purging] = await qrows(
        `select 1
           from plane_kv_namespaces n
           join plane_cell_ops o on o.cell_id=n.cluster_id and o.resource_key=n.physical_id
          where n.namespace_id=$1 and n.team_id=$2 and n.cluster_id=$3
            and o.kind='STORAGE_PURGE' and o.status='PENDING' and o.payload->>'storage'='kv'
          limit 1`,
        [binding.resourceId, owner.team_id, owner.cluster_id]
      )
      if (purging) throw new OfControlError(400, 'KV namespace deletion is pending')
      continue
    }
    const [retired] = await qrows(
      `select 1 from plane_retired_kv_namespaces
        where namespace_id=$1 and team_id=$2 and cluster_id=$3 limit 1`,
      [binding.resourceId, owner.team_id, owner.cluster_id]
    )
    if (retired) throw new OfControlError(409, 'KV namespace no longer exists')
    throw new UndeclaredStorageBindingError('KV')
  }

  // R2's wire identity is normally the globally unique bucket name. Shared
  // storage also accepts the physical bucket id because version insertion
  // resolves both spellings to the pinned incarnation; legacy rows predate
  // that routing and remain name-based only. A missing or foreign row is a
  // deploy-time 400, while a tombstoned shared incarnation keeps the
  // existing 409 so rollback/recreation semantics stay distinguishable.
  for (const binding of body.bindings) {
    if (binding.type !== 'R2' || typeof binding.resourceId !== 'string') continue
    const [bucket] = await qrows(
      `select b.bucket_id from plane_r2_buckets b
        where team_id=$2 and cluster_id=$3 and (
          (shared_storage and (bucket_name=$1 or bucket_id=$1))
          or ((not shared_storage) and bucket_name=$1)
        ) for share`,
      [binding.resourceId, owner.team_id, owner.cluster_id]
    )
    if (bucket) {
      const [purging] = await qrows(
        `select 1
           from plane_cell_ops o
          where o.cell_id=$2 and o.resource_key=$1
            and o.kind='STORAGE_PURGE' and o.status='PENDING' and o.payload->>'storage'='r2'
          limit 1`,
        [bucket.bucket_id, owner.cluster_id]
      )
      if (purging) throw new OfControlError(400, 'R2 bucket deletion is pending')
      continue
    }
    const [retired] = await qrows(
      `select 1 from plane_retired_r2_buckets
        where team_id=$2 and cluster_id=$3 and (bucket_id=$1 or bucket_name=$1) limit 1`,
      [binding.resourceId, owner.team_id, owner.cluster_id]
    )
    if (retired) throw new OfControlError(409, 'R2 bucket no longer exists')
    throw new UndeclaredStorageBindingError('R2')
  }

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
  {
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
    // Null capabilities fail closed here: a cell that has never reported its
    // inventory is missing everything, not everything-exempt — otherwise the
    // whole gate evaporates for exactly the cells least able to prove support.
    const missing = missingCapabilities(required, capabilities)
    if (missing.length > 0) throw cellCapabilityMissingError(missing, capabilities)
  }

  // Credential-carrying images must stay inside the credential's
  // registry/repository scope at admission, not just when a standalone
  // container resolves them — otherwise the plane signs a pull the team
  // credential was never granted for. Runs after the capability gate so a
  // cell without containerRegistryCredentials keeps its coarser 409.
  await assertContainerCredentialScopes(deps, client, owner.team_id, containers)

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
  const versionVarNames = new Set([...Object.keys(body.vars), ...Object.keys(effectiveJsonVars)])
  for (const name of versionVarNames) claimEnvName(name, 'var')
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
  if (versionVarNames.size + existingSecrets.length > OF_MAX_WORKER_ENV_ENTRIES) {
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
      jsonVars: effectiveJsonVars,
      ...(body.keepVars ? { keepVars: true } : {}),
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
    jsonVars: Object.keys(effectiveJsonVars).length > 0 ? effectiveJsonVars : null,
    ...(body.keepVars ? { keepVars: true } : {}),
    assetsRouting: body.assetsRouting ?? null,
    assetsRunWorkerFirst: body.assetsRunWorkerFirst ?? [],
    assetsBasePath,
    exportedClassNames: body.exportedClassNames,
    ...(containers.length ? { containers } : {}),
    createdById,
  }
  // The request body capture toggle is security-relevant: remember the
  // serving version's value before creating this one so a change can be
  // audited atomically with the version row below.
  const nextRequestBodyCapture = requestBodyCaptureOf(body.observability)
  const [activeVersion] = await qrows(
    `select v.row as version_row from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.id=$1`,
    [workerId]
  )
  const previousRequestBodyCapture = requestBodyCaptureOf(
    (activeVersion?.version_row as { observability?: unknown } | undefined)?.observability
  )
  const result = await store.createVersionWithBindings(input, client)
  if (result.created && bundleQuota === null) {
    await invalidateTeamBundleBackfill(client, owner.team_id)
  }
  if (result.created && previousRequestBodyCapture !== nextRequestBodyCapture) {
    const actor = auditActorOf(createdById)
    await insertAuditEvent(client, {
      actorKind: actor.kind,
      actorId: actor.id,
      teamId: workerId.split(':')[0] ?? null,
      action: 'worker.request_body_capture.set',
      resourceKind: 'worker',
      resourceId: workerId,
      details: {
        enabled: nextRequestBodyCapture,
        previous: previousRequestBodyCapture,
        versionId: body.versionId,
      },
    })
  }
  return result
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
  opts: {
    client?: PoolClient
    createdById?: string
    teamBundleClaimProof?: TeamBundleClaimProof
  } = {}
): Promise<CreateVersionResult> {
  const actor = opts.createdById ?? 'plane-api'
  if (opts.client) {
    return createVersionInTransaction(
      deps,
      workerId,
      body,
      opts.client,
      actor,
      opts.teamBundleClaimProof
    )
  }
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
