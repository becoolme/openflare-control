import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import type { Row } from './storeRows.js'

export type VersionBindingTargetShape = {
  readonly name?: string
  readonly type?: string
  readonly resourceId?: string
}

export type VersionBindingTargetPhase = 'creation' | 'activation'

export type VersionBindingTargetType =
  'KV' | 'R2' | 'D1' | 'QUEUE' | 'HYPERDRIVE' | 'MTLS_CERTIFICATE'

const DEFAULT_TARGET_TYPES: readonly VersionBindingTargetType[] = [
  'KV',
  'R2',
  'D1',
  'QUEUE',
  'HYPERDRIVE',
  'MTLS_CERTIFICATE',
]

/** Admission error for a KV/R2 target that is not declared in the worker's
 * team and cell. The artifact deploy path recognizes this internal type so it
 * can preserve its established missing-resource response without matching
 * response text. */
export class UndeclaredStorageBindingError extends OfControlError {
  constructor(bindingType: 'KV' | 'R2') {
    super(400, bindingType === 'KV' ? 'KV namespace is not declared' : 'R2 bucket is not declared')
  }
}

async function queryRows(client: PoolClient, sql: string, params: unknown[] = []): Promise<Row[]> {
  const result = await client.query(sql, params)
  return result.rows as Row[]
}

function bindingDescription(binding: VersionBindingTargetShape, resourceId: string): string {
  const name = typeof binding.name === 'string' ? binding.name : null
  const subject = name === null ? 'an unnamed binding' : `binding ${JSON.stringify(name)}`
  return `for ${subject} (target ${JSON.stringify(resourceId)})`
}

function phaseError(
  phase: VersionBindingTargetPhase,
  creationError: OfControlError,
  activationMessage: string
): OfControlError {
  return phase === 'creation' ? creationError : new OfControlError(409, activationMessage)
}

function missingTargetError(
  phase: VersionBindingTargetPhase,
  bindingType: VersionBindingTargetType,
  label: string,
  binding: VersionBindingTargetShape,
  resourceId: string,
  retired: boolean,
  pinnedDetail = ''
): OfControlError {
  const creationError =
    bindingType === 'KV' || bindingType === 'R2'
      ? retired
        ? new OfControlError(409, `${label} no longer exists`)
        : new UndeclaredStorageBindingError(bindingType)
      : new OfControlError(400, `${label} is not declared`)
  return phaseError(
    phase,
    creationError,
    `${label} no longer exists ${bindingDescription(binding, resourceId)}${pinnedDetail}`
  )
}

function stringMap(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, pinned]) => [
      key,
      // Route values are written as physical ids. A malformed non-string value
      // must fail closed as a missing pin, not fall back to logical-name
      // validation and admit a different incarnation.
      typeof pinned === 'string' ? pinned : '',
    ])
  )
}

async function versionRoutes(
  client: PoolClient,
  workerId: string | undefined,
  versionId: string | undefined
): Promise<{ kv: Record<string, string>; r2: Record<string, string> }> {
  if (!workerId || !versionId) return { kv: {}, r2: {} }
  const [row] = await queryRows(
    client,
    'select kv_binding_routes, r2_binding_routes from plane_versions where worker_id=$1 and version_id=$2',
    [workerId, versionId]
  )
  return {
    kv: stringMap(row?.kv_binding_routes),
    r2: stringMap(row?.r2_binding_routes),
  }
}

async function assertNoPendingDrop(
  client: PoolClient,
  clusterId: string,
  phase: VersionBindingTargetPhase,
  kind: 'd1' | 'queue',
  label: string,
  binding: VersionBindingTargetShape,
  resourceId: string
): Promise<void> {
  const [deleting] = await queryRows(
    client,
    `select 1 from plane_cell_ops
      where cell_id=$1 and kind='DROP' and status='PENDING' and resource_key=$2
        and payload->>'kind'=$3
      limit 1`,
    [clusterId, resourceId, kind]
  )
  if (deleting) {
    throw phaseError(
      phase,
      new OfControlError(400, `${label} deletion is pending`),
      `${label} deletion is pending ${bindingDescription(binding, resourceId)}`
    )
  }
}

// A catalog row whose STORAGE_PURGE is still pending is midway through
// deletion: binding (or re-activating) it now would either die with the
// retirement or resurrect the keyspace the purge is erasing.
async function assertNoPendingStoragePurge(
  client: PoolClient,
  clusterId: string,
  phase: VersionBindingTargetPhase,
  storage: 'kv' | 'r2',
  label: string,
  binding: VersionBindingTargetShape,
  resourceId: string,
  physicalId: string
): Promise<void> {
  const [purging] = await queryRows(
    client,
    `select 1 from plane_cell_ops
      where cell_id=$1 and resource_key=$2 and kind='STORAGE_PURGE' and status='PENDING'
        and payload->>'storage'=$3
      limit 1`,
    [clusterId, physicalId, storage]
  )
  if (purging) {
    throw phaseError(
      phase,
      new OfControlError(400, `${label} deletion is pending`),
      `${label} deletion is pending ${bindingDescription(binding, resourceId)}`
    )
  }
}

// KV bindings name the logical namespace id. New shared-storage rows are
// routed to their physical incarnation when the version is inserted; legacy
// rows (`shared_storage=false`) deliberately keep the logical id as their
// storage address. Both forms still must be catalog rows owned by this
// worker's team and cell — otherwise a typo deploys as an empty, unreachable
// keyspace. FOR SHARE keeps the catalog row pinned for the rest of the
// admission or activation transaction.
async function assertKvTarget(
  client: PoolClient,
  teamId: string,
  clusterId: string,
  phase: VersionBindingTargetPhase,
  binding: VersionBindingTargetShape,
  resourceId: string,
  pinnedPhysicalId: string | undefined
): Promise<void> {
  if (pinnedPhysicalId !== undefined) {
    const rows = await queryRows(
      client,
      `select 1 from plane_kv_namespaces
        where namespace_id=$1 and physical_id=$2 and team_id=$3 and cluster_id=$4
        limit 1 for share`,
      [resourceId, pinnedPhysicalId, teamId, clusterId]
    )
    if (rows.length === 0) {
      throw missingTargetError(
        phase,
        'KV',
        'KV namespace',
        binding,
        resourceId,
        false,
        `; pinned namespace ${JSON.stringify(pinnedPhysicalId)}`
      )
    }
    await assertNoPendingStoragePurge(
      client,
      clusterId,
      phase,
      'kv',
      'KV namespace',
      binding,
      resourceId,
      pinnedPhysicalId
    )
    return
  }

  const [namespace] = await queryRows(
    client,
    `select physical_id from plane_kv_namespaces
      where namespace_id=$1 and team_id=$2 and cluster_id=$3 for share`,
    [resourceId, teamId, clusterId]
  )
  if (namespace) {
    await assertNoPendingStoragePurge(
      client,
      clusterId,
      phase,
      'kv',
      'KV namespace',
      binding,
      resourceId,
      String(namespace.physical_id)
    )
    return
  }
  const [retired] = await queryRows(
    client,
    `select 1 from plane_retired_kv_namespaces
      where namespace_id=$1 and team_id=$2 and cluster_id=$3 limit 1`,
    [resourceId, teamId, clusterId]
  )
  throw missingTargetError(phase, 'KV', 'KV namespace', binding, resourceId, !!retired)
}

async function assertR2MountReady(
  client: PoolClient,
  phase: VersionBindingTargetPhase,
  binding: VersionBindingTargetShape,
  resourceId: string,
  bucketId: string
): Promise<void> {
  if (phase !== 'activation') return
  const [blocked] = await queryRows(
    client,
    `select 1 from plane_r2_mounts
      where bucket_id=$1 and (not initialized or detach_op is not null)
      limit 1`,
    [bucketId]
  )
  if (blocked) {
    throw new OfControlError(
      409,
      `R2 bucket is not ready ${bindingDescription(binding, resourceId)}`
    )
  }
}

// R2's wire identity is normally the globally unique bucket name. Shared
// storage also accepts the physical bucket id because version insertion
// resolves both spellings to the pinned incarnation; legacy rows predate that
// routing and remain name-based only. A missing or foreign row is a
// deploy-time 400, while a tombstoned shared incarnation keeps the existing
// 409 so rollback/recreation semantics stay distinguishable.
async function assertR2Target(
  client: PoolClient,
  teamId: string,
  clusterId: string,
  phase: VersionBindingTargetPhase,
  binding: VersionBindingTargetShape,
  resourceId: string,
  pinnedBucketId: string | undefined
): Promise<void> {
  if (pinnedBucketId !== undefined) {
    const rows = await queryRows(
      client,
      `select bucket_id from plane_r2_buckets
        where bucket_id=$1 and team_id=$2 and cluster_id=$3
        limit 1 for share`,
      [pinnedBucketId, teamId, clusterId]
    )
    if (rows.length === 0) {
      throw missingTargetError(
        phase,
        'R2',
        'R2 bucket',
        binding,
        resourceId,
        false,
        `; pinned bucket ${JSON.stringify(pinnedBucketId)}`
      )
    }
    await assertNoPendingStoragePurge(
      client,
      clusterId,
      phase,
      'r2',
      'R2 bucket',
      binding,
      resourceId,
      pinnedBucketId
    )
    await assertR2MountReady(client, phase, binding, resourceId, pinnedBucketId)
    return
  }

  const [bucket] = await queryRows(
    client,
    `select bucket_id from plane_r2_buckets
      where team_id=$2 and cluster_id=$3 and (
        (shared_storage and (bucket_name=$1 or bucket_id=$1))
        or ((not shared_storage) and bucket_name=$1)
      ) for share`,
    [resourceId, teamId, clusterId]
  )
  if (bucket) {
    await assertNoPendingStoragePurge(
      client,
      clusterId,
      phase,
      'r2',
      'R2 bucket',
      binding,
      resourceId,
      String(bucket.bucket_id)
    )
    return
  }
  const [retired] = await queryRows(
    client,
    `select 1 from plane_retired_r2_buckets
      where team_id=$2 and cluster_id=$3 and (bucket_id=$1 or bucket_name=$1) limit 1`,
    [resourceId, teamId, clusterId]
  )
  throw missingTargetError(phase, 'R2', 'R2 bucket', binding, resourceId, !!retired)
}

async function assertD1Target(
  client: PoolClient,
  teamId: string,
  clusterId: string,
  phase: VersionBindingTargetPhase,
  binding: VersionBindingTargetShape,
  resourceId: string
): Promise<void> {
  const rows = await queryRows(
    client,
    `select 1 from plane_d1_databases
      where database_id=$1 and team_id=$2 and cluster_id=$3
      limit 1 for share`,
    [resourceId, teamId, clusterId]
  )
  if (rows.length === 0) {
    throw missingTargetError(phase, 'D1', 'D1 database', binding, resourceId, false)
  }
  await assertNoPendingDrop(client, clusterId, phase, 'd1', 'D1 database', binding, resourceId)
}

async function assertQueueTarget(
  client: PoolClient,
  teamId: string,
  clusterId: string,
  phase: VersionBindingTargetPhase,
  binding: VersionBindingTargetShape,
  resourceId: string
): Promise<void> {
  const rows = await queryRows(
    client,
    `select 1 from plane_queues
      where queue_id=$1 and team_id=$2 and cluster_id=$3
      limit 1 for share`,
    [resourceId, teamId, clusterId]
  )
  if (rows.length === 0) {
    throw missingTargetError(phase, 'QUEUE', 'Queue', binding, resourceId, false)
  }
  await assertNoPendingDrop(client, clusterId, phase, 'queue', 'Queue', binding, resourceId)
}

async function assertHyperdriveTarget(
  client: PoolClient,
  teamId: string,
  clusterId: string,
  phase: VersionBindingTargetPhase,
  binding: VersionBindingTargetShape,
  resourceId: string
): Promise<void> {
  const targetId = resourceId.startsWith('ofdb:') ? resourceId.slice('ofdb:'.length) : ''
  if (!/^[0-9a-f]{26}$/.test(targetId)) {
    throw phaseError(
      phase,
      new OfControlError(400, 'Hyperdrive binding must reference a plane hyperdrive resource'),
      `Invalid hyperdrive target ${bindingDescription(
        binding,
        resourceId
      )}: hyperdrive bindings must reference a plane hyperdrive resource`
    )
  }
  const [hyperdrive] = await queryRows(
    client,
    `select credential_user, credential_password from plane_hyperdrives
      where hyperdrive_id=$1 and team_id=$2 and cluster_id=$3
      limit 1 for share`,
    [targetId, teamId, clusterId]
  )
  if (!hyperdrive) {
    throw missingTargetError(phase, 'HYPERDRIVE', 'Hyperdrive resource', binding, resourceId, false)
  }
  if (!hyperdrive.credential_user || !hyperdrive.credential_password) {
    throw phaseError(
      phase,
      new OfControlError(400, 'Hyperdrive credential is not configured'),
      `Hyperdrive credential is not configured ${bindingDescription(binding, resourceId)}`
    )
  }
}

// mTLS certificates are team-scoped (not cell-scoped like the storage
// catalogs): any Worker of the owning team may reference one on any cell.
// The binding never carries certificate material — only the certificate id —
// so the admission check is existence + ownership, with FOR SHARE pinning the
// row against a concurrent delete for the rest of the transaction. Rotation
// is deliberately not an admission conflict: the revision fence is resolved
// at publication time, so a rotation mid-deploy simply publishes the newer
// generation.
async function assertMtlsCertificateTarget(
  client: PoolClient,
  teamId: string,
  phase: VersionBindingTargetPhase,
  binding: VersionBindingTargetShape,
  resourceId: string
): Promise<void> {
  if (!/^[a-z0-9]{26}$/.test(resourceId)) {
    throw phaseError(
      phase,
      new OfControlError(400, 'mTLS certificate binding must reference a plane certificate'),
      `Invalid mTLS certificate target ${bindingDescription(
        binding,
        resourceId
      )}: bindings must reference a plane certificate of the same team`
    )
  }
  const rows = await queryRows(
    client,
    `select 1 from plane_mtls_certificates
      where certificate_id=$1 and team_id=$2
      limit 1 for share`,
    [resourceId, teamId]
  )
  if (rows.length === 0) {
    throw missingTargetError(
      phase,
      'MTLS_CERTIFICATE',
      'mTLS certificate',
      binding,
      resourceId,
      false
    )
  }
}

/** Validate catalog-backed binding targets at version admission and again
 * immediately before activation re-signs them. Creation keeps its established
 * 400/409 admission responses; activation always fails with 409 and names the
 * binding plus target because the version was admitted before the resource
 * disappeared. */
export async function assertVersionBindingTargets(input: {
  client: PoolClient
  teamId: string
  clusterId: string
  bindings: readonly VersionBindingTargetShape[]
  phase: VersionBindingTargetPhase
  workerId?: string
  versionId?: string
  types?: readonly VersionBindingTargetType[]
}): Promise<void> {
  const targetTypes = input.types ?? DEFAULT_TARGET_TYPES
  const needsRoutes = input.bindings.some(
    (binding) => binding.type === 'KV' || binding.type === 'R2'
  )
  const routes = needsRoutes
    ? await versionRoutes(input.client, input.workerId, input.versionId)
    : { kv: {}, r2: {} }
  for (const targetType of targetTypes) {
    for (const binding of input.bindings) {
      if (binding.type !== targetType || typeof binding.resourceId !== 'string') continue
      const resourceId = binding.resourceId
      if (targetType === 'KV') {
        await assertKvTarget(
          input.client,
          input.teamId,
          input.clusterId,
          input.phase,
          binding,
          resourceId,
          Object.hasOwn(routes.kv, resourceId) ? routes.kv[resourceId] : undefined
        )
      } else if (targetType === 'R2') {
        await assertR2Target(
          input.client,
          input.teamId,
          input.clusterId,
          input.phase,
          binding,
          resourceId,
          Object.hasOwn(routes.r2, resourceId) ? routes.r2[resourceId] : undefined
        )
      } else if (targetType === 'D1') {
        await assertD1Target(
          input.client,
          input.teamId,
          input.clusterId,
          input.phase,
          binding,
          resourceId
        )
      } else if (targetType === 'QUEUE') {
        await assertQueueTarget(
          input.client,
          input.teamId,
          input.clusterId,
          input.phase,
          binding,
          resourceId
        )
      } else if (targetType === 'HYPERDRIVE') {
        await assertHyperdriveTarget(
          input.client,
          input.teamId,
          input.clusterId,
          input.phase,
          binding,
          resourceId
        )
      } else if (targetType === 'MTLS_CERTIFICATE') {
        await assertMtlsCertificateTarget(
          input.client,
          input.teamId,
          input.phase,
          binding,
          resourceId
        )
      } else {
        // Unreachable while the union and this dispatch stay in step; a loud
        // throw beats silently applying the wrong validator to a new type.
        throw new Error(`no binding target validator for ${targetType}`)
      }
    }
  }
}
