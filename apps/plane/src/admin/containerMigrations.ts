/**
 * Cross-cell migration management API (containers-cross-cell-migration §API).
 *
 * This slice exposes the operator surface of the persisted migration state
 * machine: create a `planned` migration from the active frozen deployment,
 * resume an already-existing caller-key row without a new side effect, read
 * one migration with its step evidence, request a pre-cutover rollback and
 * confirm cutover from `awaiting-cutover`. Target preparation, quiesce, data
 * move, deploy/verify, automatic confirmation, placement cutover and
 * rollback-compensation executors run through the periodic migration
 * reconciler. Nothing in this management route itself drives a migration
 * forward.
 *
 * Authorization is inherited from the container route template: API keys
 * need `containers:write` for the mutations and `containers:read` (or write)
 * for the read, members follow the container allow-list (any grant reads,
 * deployers write when the team enabled member container deploys), and
 * worker tokens never reach these routes. See
 * docs/security/authorization-inventory.md.
 */
import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError, publicTcpCapabilityOf, type OfCellCapabilities } from 'openflare-control'
import { evaluateCellVersionGate } from '../cellVersionGate.js'
import { resolveAuditActor } from '../audit.js'
import {
  type AdminDeps,
  type Row,
  cellId as cellIdInput,
  iso,
  isUniqueViolation,
  parse,
  readJson,
  readJsonOrEmpty,
  requireTeam,
  rows,
  s,
  workerId,
} from './context.js'
import {
  confirmContainerMigrationCutover,
  containerMigrationInputHash,
  ContainerMigrationConfirmationMismatchError,
  requestContainerMigrationRollback,
  type ContainerMigrationJsonObject,
  type ContainerMigrationRecord,
} from '../containerMigrationDriver.js'
import {
  createContainerMigration,
  createPostgresContainerMigrationStore,
} from '../containerMigrationStore.js'
import { preflightContainerMigration } from '../containerMigrationPreflight.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import {
  allocateMigrationPublicPorts,
  buildMigrationPublicTcpPlan,
  containerMigrationEndpointDigest,
  migrationEndpointChangeNeedsAcknowledgement,
  type MigrationPublicPortRequest,
} from '../containerMigrationEndpoints.js'
import {
  CONTAINER_MIGRATION_CUTOVER_MODES,
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT,
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MAX,
  CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MIN,
  ContainerMigrationTransitionError,
} from '../containerMigrationState.js'
import type { ContainerSpec } from '../containerSpec.js'
import { decryptEnvSnapshot, specWithFrozenEnv } from '../containerRollbackState.js'
import { migrationEnvSecretMetaFromSnapshot } from '../containerMigrationShadow.js'
import {
  checkMigrationVolumeReadiness,
  type MigrationVolumeReadinessRefusal,
} from '../containerMigrationVolumeReadiness.js'

export const createContainerMigrationInput = z
  .object({
    targetCellId: cellIdInput,
    callerKey: z.string().min(1).max(255),
    cutoverMode: z.enum(CONTAINER_MIGRATION_CUTOVER_MODES).default('manual'),
    sourceRetentionHours: z
      .number()
      .int()
      .min(CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MIN)
      .max(CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_MAX)
      .default(CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT),
    acknowledgeEndpointChange: z.boolean().optional(),
  })
  .strict()
export type CreateContainerMigrationInput = z.infer<typeof createContainerMigrationInput>

export const requestContainerMigrationRollbackInput = z
  .object({
    reason: z.string().max(1024).optional(),
  })
  .strict()

export const confirmContainerMigrationCutoverInput = z
  .object({
    endpointDiffDigest: z.string().regex(/^[0-9a-f]{64}$/),
    acknowledgeEndpointChange: z.boolean().optional(),
  })
  .strict()

const containerNotFound = () =>
  new OfControlError(404, 'Container not found', 'OF_CONTAINER_NOT_FOUND')
const migrationNotFound = () =>
  new OfControlError(404, 'Container migration not found', 'OF_CONTAINER_MIGRATION_NOT_FOUND')
const notFrozen = (detail: string) =>
  new OfControlError(
    409,
    `Active deployment is not fully frozen and cannot be migrated: ${detail}`,
    'OF_CONTAINER_MIGRATION_DEPLOYMENT_NOT_FROZEN'
  )

/** Map a volume-readiness refusal to the creation route's specific 409. */
function volumeReadinessError(
  refusal: MigrationVolumeReadinessRefusal,
  sourceCellId: string,
  targetCellId: string,
  sourceCapabilities: OfCellCapabilities | null,
  targetCapabilities: OfCellCapabilities | null
): OfControlError {
  switch (refusal.reason) {
    case 'volume-missing':
      return new OfControlError(
        409,
        `Frozen volume ${refusal.volumeName} has no live volume row; ` +
          'volume migration cannot plan its final backup without one',
        'OF_CONTAINER_MIGRATION_VOLUME_MISSING'
      )
    case 'source-stopped-volume-archive-unsupported':
      return cellCapabilityMissingError(
        sourceCellId,
        ['containerStoppedVolumeArchive'],
        sourceCapabilities,
        'Source cell lacks capability: containerStoppedVolumeArchive; ' +
          'volume migration requires archiving volumes while the source container is stopped'
      )
    case 'source-volume-backup-unsupported':
      return cellCapabilityMissingError(
        sourceCellId,
        ['containerVolumeBackup'],
        sourceCapabilities,
        'Source cell lacks capability: containerVolumeBackup; ' +
          'volume migration requires taking the final backup on the source cell'
      )
    case 'target-volume-restore-unsupported':
      return cellCapabilityMissingError(
        targetCellId,
        ['containerVolumeRestore'],
        targetCapabilities,
        'Target cell lacks capability: containerVolumeRestore; ' +
          'volume migration requires restoring the final backup on the target cell'
      )
    case 'backup-encryption-unsupported':
      return new OfControlError(
        409,
        refusal.detail === 'missing-recipients' || refusal.detail === 'missing-restore-recipient'
          ? 'Volume migration has no backup encryption configuration: configure ' +
              'OPENFLARE_BACKUP_AGE_RECIPIENTS so the final backup is sealed to an age recipient'
          : 'Volume migration backup encryption configuration is invalid: recipients must be ' +
              'age X25519 public keys (age1…)',
        'OF_CONTAINER_MIGRATION_BACKUP_ENCRYPTION_UNSUPPORTED'
      )
    case 'backup-destination-unsupported':
      return new OfControlError(
        409,
        `No enabled backup destination is configured for the final backup of volume ` +
          `${refusal.volumeName}; volume migration requires a valid backup destination`,
        'OF_CONTAINER_MIGRATION_BACKUP_DESTINATION_UNSUPPORTED'
      )
  }
}

function bareImageDigest(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (/^[0-9a-f]{64}$/.test(value)) return value
  const match = value.match(/@sha256:([0-9a-f]{64})$/)
  return match ? match[1]! : null
}

function objectValue(value: unknown): ContainerMigrationJsonObject {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as ContainerMigrationJsonObject)
    : {}
}

function dateValue(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value))
}

export function recordFromRow(row: Row): ContainerMigrationRecord {
  return {
    migrationId: s(row.migration_id),
    containerId: s(row.container_id),
    teamId: s(row.team_id),
    environmentId: s(row.environment_id),
    sourceCellId: s(row.source_cell_id),
    targetCellId: s(row.target_cell_id),
    state: s(row.state) as ContainerMigrationRecord['state'],
    deploymentId: s(row.deployment_id),
    imageDigest: s(row.image_digest),
    specSha256: s(row.spec_sha256),
    envSnapshotId: row.env_snapshot_id == null ? null : s(row.env_snapshot_id),
    recipientPublicKey: row.recipient_public_key == null ? null : s(row.recipient_public_key),
    sourceCommit: row.source_commit == null ? null : s(row.source_commit),
    callerKey: s(row.caller_key),
    publicTcpPlan: objectValue(row.public_tcp_plan),
    confirmationDigest: row.confirmation_digest == null ? null : s(row.confirmation_digest),
    cutoverMode: s(row.cutover_mode ?? 'manual') as ContainerMigrationRecord['cutoverMode'],
    sourceRetentionHours: Number(
      row.source_retention_hours ?? CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT
    ),
    sourceRetainUntil: row.source_retain_until == null ? null : dateValue(row.source_retain_until),
    sourceCleanupState: s(
      row.source_cleanup_state
    ) as ContainerMigrationRecord['sourceCleanupState'],
    errorCode: row.error_code == null ? null : s(row.error_code),
    errorMessage: row.error_message == null ? null : s(row.error_message),
    conflict:
      row.conflict && typeof row.conflict === 'object' && !Array.isArray(row.conflict)
        ? (row.conflict as ContainerMigrationJsonObject)
        : null,
    retryCount: Number(row.retry_count),
    rollbackOriginState:
      row.rollback_origin_state == null
        ? null
        : (s(row.rollback_origin_state) as ContainerMigrationRecord['rollbackOriginState']),
    originKind:
      s(row.origin_kind ?? 'migration') === 'lost-cell-restore' ? 'lost-cell-restore' : 'migration',
    actorKind: s(row.actor_kind) as ContainerMigrationRecord['actorKind'],
    actorId: s(row.actor_id),
    createdAt: dateValue(row.created_at),
    updatedAt: dateValue(row.updated_at),
    terminalAt: row.terminal_at == null ? null : dateValue(row.terminal_at),
  }
}

export function mapContainerMigration(record: ContainerMigrationRecord, containerName: string) {
  return {
    migrationId: record.migrationId,
    containerId: record.containerId,
    containerName,
    teamId: record.teamId,
    environmentId: record.environmentId,
    sourceCellId: record.sourceCellId,
    targetCellId: record.targetCellId,
    state: record.state,
    deploymentId: record.deploymentId,
    imageDigest: record.imageDigest,
    specSha256: record.specSha256,
    envSnapshotId: record.envSnapshotId,
    sourceCommit: record.sourceCommit,
    callerKey: record.callerKey,
    publicTcpPlan: record.publicTcpPlan,
    endpointDiffDigest: containerMigrationEndpointDigest({
      targetCellId: record.targetCellId,
      publicTcpPlan: record.publicTcpPlan,
    }),
    confirmationDigest: record.confirmationDigest,
    cutoverMode: record.cutoverMode,
    sourceRetentionHours: record.sourceRetentionHours,
    sourceRetainUntil: iso(record.sourceRetainUntil),
    sourceCleanupState: record.sourceCleanupState,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    conflict: record.conflict,
    retryCount: record.retryCount,
    rollbackOriginState: record.rollbackOriginState,
    originKind: record.originKind,
    actorKind: record.actorKind,
    actorId: record.actorId,
    createdAt: iso(record.createdAt),
    updatedAt: iso(record.updatedAt),
    terminalAt: iso(record.terminalAt),
  }
}

function mapMigrationStep(row: Row) {
  return {
    stepKey: s(row.step_key),
    attempt: Number(row.attempt),
    status: s(row.status),
    idempotencyKey: s(row.idempotency_key),
    cellOpId: row.cell_op_id == null ? null : s(row.cell_op_id),
    publicationCellId: row.publication_cell_id == null ? null : s(row.publication_cell_id),
    publicationRevision: row.publication_revision == null ? null : Number(row.publication_revision),
    output: row.output ?? null,
    error: row.error ?? null,
    createdAt: iso(row.created_at),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
  }
}

async function loadMigrationContainer(
  deps: AdminDeps,
  team: string,
  cell: string,
  name: string
): Promise<Row> {
  const [row] = await rows(
    deps,
    `select c.*, e.environment_id, e.name as environment_name, p.name as project_name
       from plane_containers c
       join plane_project_environments e on e.environment_id=c.environment_id
       join plane_projects p on p.project_id=e.project_id
      where c.team_id=$1 and c.cluster_id=$2 and c.name=$3 and c.deleted_at is null`,
    [team, cell, name]
  )
  if (!row) throw containerNotFound()
  return row
}

async function loadMigrationRow(
  deps: AdminDeps,
  containerId: string,
  migrationId: string
): Promise<Row> {
  const [row] = await rows(
    deps,
    'select * from plane_container_migrations where migration_id=$1 and container_id=$2',
    [migrationId, containerId]
  )
  if (!row) throw migrationNotFound()
  return row
}

async function migrationByCallerKey(
  deps: AdminDeps,
  teamId: string,
  containerId: string,
  callerKey: string
): Promise<Row | undefined> {
  const [row] = await rows(
    deps,
    'select * from plane_container_migrations where team_id=$1 and container_id=$2 and caller_key=$3',
    [teamId, containerId, callerKey]
  )
  return row
}

function callerKeyConflict(): OfControlError {
  return new OfControlError(
    409,
    'callerKey was already used for a migration of this container with different inputs',
    'OF_CONTAINER_MIGRATION_CALLER_KEY_CONFLICT'
  )
}

function createInputMatches(row: Row, body: CreateContainerMigrationInput): boolean {
  return (
    s(row.target_cell_id) === body.targetCellId &&
    s(row.cutover_mode ?? 'manual') === body.cutoverMode &&
    Number(row.source_retention_hours ?? CONTAINER_MIGRATION_SOURCE_RETENTION_HOURS_DEFAULT) ===
      body.sourceRetentionHours
  )
}

/** Load and fully validate the active deployment a migration would freeze. */
export async function frozenActiveDeployment(
  deps: AdminDeps,
  container: Row
): Promise<{
  deploymentId: string
  imageDigest: string
  specSha256: string
  envSnapshotId: string
  envSecretMeta: ContainerMigrationJsonObject
  sourceCommit: string | null
  spec: ContainerSpec
}> {
  const deploymentId =
    container.active_deployment_id == null ? null : s(container.active_deployment_id)
  if (!deploymentId)
    throw new OfControlError(
      409,
      'Container has no active deployment to migrate',
      'OF_CONTAINER_MIGRATION_NO_ACTIVE_DEPLOYMENT'
    )
  const [dep] = await rows(
    deps,
    `select dep.*, snap.ciphertext as env_snapshot_ciphertext
       from plane_container_deployments dep
       left join plane_container_env_snapshots snap on snap.snapshot_id=dep.env_snapshot_id
      where dep.deployment_id=$1 and dep.container_id=$2`,
    [deploymentId, container.container_id]
  )
  if (!dep) throw notFrozen('the active deployment row is missing')
  if (s(dep.freeze_state) !== 'frozen') throw notFrozen('the deployment is legacy (unfrozen)')
  const spec = dep.spec as ContainerSpec | null
  if (!spec) throw notFrozen('the deployment has no resolved spec')
  const imageDigest =
    bareImageDigest(dep.image_digest) ?? bareImageDigest((spec as { image?: unknown }).image)
  if (!imageDigest) throw notFrozen('the deployment has no immutable image digest')
  if (dep.env_snapshot_id == null || typeof dep.env_snapshot_ciphertext !== 'string')
    throw notFrozen('the deployment has no sealed environment snapshot')
  let snapshot
  try {
    snapshot = decryptEnvSnapshot(deps.secrets, dep.env_snapshot_ciphertext, s(dep.env_snapshot_id))
  } catch {
    throw notFrozen('the sealed environment snapshot cannot be decrypted')
  }
  return {
    deploymentId,
    imageDigest,
    specSha256: containerMigrationInputHash(
      specWithFrozenEnv(spec, snapshot) as unknown as ContainerMigrationJsonObject
    ),
    envSnapshotId: s(dep.env_snapshot_id),
    envSecretMeta: migrationEnvSecretMetaFromSnapshot(
      snapshot
    ) as unknown as ContainerMigrationJsonObject,
    sourceCommit: dep.source_commit == null ? null : s(dep.source_commit),
    spec,
  }
}

/** Runtime evidence that the source still runs the frozen deployment. A
 * missing row means a rollback could not restart the workload in place. */
async function sourceContainerPresent(
  deps: AdminDeps,
  container: Row,
  deploymentId: string
): Promise<boolean> {
  const present = await rows(
    deps,
    `select 1 from plane_container_runtime
      where container_id=$1 and deployment_id=$2 and cluster_id=$3
     union
     select 1 from plane_container_instances
      where container_id=$1 and deployment_id=$2 and cluster_id=$3
     limit 1`,
    [container.container_id, deploymentId, container.cluster_id]
  )
  return present.length > 0
}

interface TargetCell {
  capabilities: OfCellCapabilities | null
  publicTcp: ReturnType<typeof publicTcpCapabilityOf>
  publicPorts: Row[]
}

/** Target-cell preflight: existence, ACTIVE placement status, the
 * capabilities the frozen spec and its public exposures need, and the edge
 * registry when verified hostnames must keep routing after the move. */
export async function checkTargetCell(
  deps: AdminDeps,
  container: Row,
  targetCellId: string,
  spec: ContainerSpec
): Promise<TargetCell> {
  const [cell] = await rows(
    deps,
    'select status, capabilities from plane_cells where cluster_id=$1',
    [targetCellId]
  )
  if (!cell)
    throw new OfControlError(
      404,
      'Target cell not found',
      'OF_CONTAINER_MIGRATION_TARGET_NOT_FOUND'
    )
  if (s(cell.status ?? 'ACTIVE') !== 'ACTIVE')
    throw new OfControlError(
      409,
      `Target cell is ${s(cell.status)} and refuses new placements`,
      'OF_CONTAINER_MIGRATION_TARGET_NOT_ACTIVE'
    )
  const capabilities = (cell.capabilities as OfCellCapabilities | null) ?? null
  const publicPorts = await rows(
    deps,
    `select port_name, host_port, allow_cidrs from plane_container_public_ports
      where container_id=$1 and released_at is null order by port_name`,
    [container.container_id]
  )
  assertTargetCellCapabilities(targetCellId, capabilities, spec, publicPorts, {
    requireMigrationPrepare: true,
  })
  const publicTcp = publicTcpCapabilityOf(capabilities)
  const [verified] = await rows(
    deps,
    "select 1 from plane_hostnames where container_id=$1 and status='VERIFIED' limit 1",
    [container.container_id]
  )
  if (verified) {
    const [edge] = await rows(deps, 'select endpoints from plane_cell_endpoints where cell_id=$1', [
      targetCellId,
    ])
    const endpoints = edge?.endpoints
    if (!Array.isArray(endpoints) || endpoints.length === 0)
      throw new OfControlError(
        409,
        'Target cell has no registered edge endpoint for the verified hostnames of this container',
        'OF_CONTAINER_MIGRATION_TARGET_NO_EDGE'
      )
  }
  return { capabilities, publicTcp, publicPorts }
}

/** Compute the target endpoint mapping an operator would review. This is a
 * plan-time projection, not a reservation: the cutover transaction repeats
 * the same allocation under the target cell lock and refuses to use this
 * confirmation when the mapping changed. Released rows still inside their
 * cooldown are busy here just as they are at cutover. */
export async function planMigrationPublicTcp(
  deps: AdminDeps | PoolClient,
  input: {
    targetCellId: string
    sourceAddress: string | null
    targetAddress: string | null
    targetPoolRange: readonly [number, number] | null
    targetCapabilities: OfCellCapabilities | null
    publicPorts: Row[]
  }
): Promise<ContainerMigrationJsonObject> {
  const requests: MigrationPublicPortRequest[] = input.publicPorts.map((port) => ({
    portName: s(port.port_name),
    sourceHostPort: Number(port.host_port),
    allowCidrs: (port.allow_cidrs as string[]) ?? [],
  }))
  if (requests.length === 0) {
    return buildMigrationPublicTcpPlan({
      sourceAddress: null,
      targetAddress: null,
      allocations: [],
    })
  }
  const busy = await rows(
    deps,
    `select host_port from plane_container_public_ports
      where cluster_id=$1 and (released_at is null or reusable_after > now())`,
    [input.targetCellId]
  )
  if (!input.targetPoolRange)
    throw cellCapabilityMissingError(
      input.targetCellId,
      ['standaloneContainersPublicTcp'],
      input.targetCapabilities,
      'Target cell lacks capability: standaloneContainersPublicTcp'
    )
  const allocations = allocateMigrationPublicPorts({
    poolRange: input.targetPoolRange,
    busyHostPorts: busy.map((row) => Number(row.host_port)),
    requests,
  })
  if (!allocations)
    throw new OfControlError(
      409,
      'The target cell cannot place every public TCP exposure of this container',
      'OF_CONTAINER_MIGRATION_PUBLIC_PORT_POOL_EXHAUSTED'
    )
  return buildMigrationPublicTcpPlan({
    sourceAddress: input.sourceAddress,
    targetAddress: input.targetAddress,
    allocations,
  })
}

/** Capability rules shared by migration admission and the locked restore
 * transaction. They intentionally depend only on the frozen spec and current
 * exposure rows so a transaction can re-evaluate them while holding the target
 * cell row lock. */
export function assertTargetCellCapabilities(
  targetCellId: string,
  capabilities: OfCellCapabilities | null,
  spec: ContainerSpec,
  publicPorts: Row[],
  options: { requireMigrationPrepare?: boolean } = {}
): void {
  const versionGate = evaluateCellVersionGate(capabilities)
  if (!versionGate.allowed)
    throw new OfControlError(
      409,
      versionGate.reason ?? 'Target cell is outside the version-skew window',
      'OF_CELL_VERSION_SKEW'
    )
  if (capabilities?.standaloneContainers !== true)
    throw cellCapabilityMissingError(
      targetCellId,
      ['standaloneContainers'],
      capabilities,
      'Target cell lacks capability: standaloneContainers'
    )
  // Migration target preparation runs as a cell op; a cell that cannot answer
  // it would leave the container frozen until the step gives up. Lost-cell
  // restore stages volumes through the restore executor and does not need it.
  if (options.requireMigrationPrepare === true && capabilities?.containerMigrationPrepare !== true)
    throw cellCapabilityMissingError(
      targetCellId,
      ['containerMigrationPrepare'],
      capabilities,
      'Target cell lacks capability: containerMigrationPrepare'
    )
  if (spec.ports.some((p) => p.protocol === 'tcp') && capabilities?.containerTcpPorts !== true)
    throw cellCapabilityMissingError(
      targetCellId,
      ['containerTcpPorts'],
      capabilities,
      'Target cell lacks capability: containerTcpPorts'
    )
  // Volume payload verification uses the mediated fixed-template exec channel
  // (never arbitrary shell). Containers without volumes need no exec capability.
  if (spec.volumes.length > 0 && capabilities?.containerExec !== true)
    throw cellCapabilityMissingError(
      targetCellId,
      ['containerExec'],
      capabilities,
      'Target cell lacks capability: containerExec'
    )
  if (publicPorts.length > 0 && !publicTcpCapabilityOf(capabilities))
    throw cellCapabilityMissingError(
      targetCellId,
      ['standaloneContainersPublicTcp'],
      capabilities,
      'Target cell lacks capability: standaloneContainersPublicTcp'
    )
}

export async function assertTargetNameFree(
  deps: AdminDeps | PoolClient,
  container: Row,
  targetCellId: string
): Promise<void> {
  const [clash] = await rows(
    deps,
    `select 1 from plane_containers
      where team_id=$1 and cluster_id=$2 and name=$3 and deleted_at is null
        and container_id <> $4 limit 1`,
    [container.team_id, targetCellId, container.name, container.container_id]
  )
  if (clash)
    throw new OfControlError(
      409,
      'A container with the same team and name already exists on the target cell',
      'OF_CONTAINER_MIGRATION_TARGET_CONFLICT'
    )
}

/** Project-network service bindings are cell-local: a worker on the source
 * cell bound to this container would silently break when it moves. Refuse
 * the plan while any such consumer exists (design decision 6). */
export async function assertNoServiceConsumers(
  deps: AdminDeps | PoolClient,
  container: Row
): Promise<void> {
  const consumers = await rows(
    deps,
    `select w.name from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.cluster_id=$1 and w.environment_id=$2 and w.status <> 'DELETED'
        and jsonb_typeof(v.row->'bindings')='array'
        and exists (select 1 from jsonb_array_elements(v.row->'bindings') b
                     where (b->>'type'='SERVICE' and b->>'resourceId'=$3)
                        or (b->>'type'='containerService' and b->>'containerId'=$4))
      order by w.name`,
    [
      container.cluster_id,
      container.environment_id,
      workerId(s(container.team_id), s(container.name)),
      container.container_id,
    ]
  )
  if (consumers.length > 0)
    throw new OfControlError(
      409,
      `Workers on the source cell bind to this container through a service binding ` +
        `(${consumers.map((w) => s(w.name)).join(', ') || consumers.length}); ` +
        'remove the binding before migrating',
      'OF_MIGRATION_SERVICE_CONSUMERS'
    )
}

function transitionError(error: unknown): OfControlError | undefined {
  if (error instanceof ContainerMigrationTransitionError)
    return new OfControlError(409, error.message, error.code)
  if (error instanceof ContainerMigrationConfirmationMismatchError)
    return new OfControlError(409, error.message, error.code)
  if (error instanceof Error && error.message.startsWith('container migration not found'))
    return migrationNotFound()
  return undefined
}

function actorOf(c: Context): {
  actorKind: ContainerMigrationRecord['actorKind']
  actorId: string
} {
  const actor = resolveAuditActor(c)
  return { actorKind: actor.kind, actorId: actor.id }
}

export function registerContainerMigrations(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/containers/:name/migrations'
  const store = () => createPostgresContainerMigrationStore(deps.pool)

  app.post(base, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const body = parse(createContainerMigrationInput, await readJson(c))
    if (body.targetCellId === cell)
      throw new OfControlError(
        400,
        'Invalid request: targetCellId must differ from the source cell'
      )
    const cutoverMode = body.cutoverMode
    const sourceRetentionHours = body.sourceRetentionHours
    if (cutoverMode === 'manual' && body.acknowledgeEndpointChange !== undefined)
      throw new OfControlError(
        400,
        'Invalid request: acknowledgeEndpointChange is only valid with automatic cutover'
      )
    await requireTeam(deps, team)
    const container = await loadMigrationContainer(deps, team, cell, name)
    const containerName = s(container.name)

    // Idempotent resume: the same caller key for the same target returns the
    // existing plan instead of minting a second migration.
    const existing = await migrationByCallerKey(
      deps,
      team,
      s(container.container_id),
      body.callerKey
    )
    if (existing) {
      if (!createInputMatches(existing, body)) throw callerKeyConflict()
      return c.json(
        {
          data: {
            migration: mapContainerMigration(recordFromRow(existing), containerName),
            resumed: true,
          },
        },
        200
      )
    }

    // A manually stopped container is operator-held down; a migration
    // plans from a running source and quiesces it itself. Start the
    // container first.
    if (s(container.status) === 'STOPPED')
      throw new OfControlError(
        409,
        'Container is stopped; start it before planning a migration',
        'OF_CONTAINER_STOPPED'
      )

    const frozen = await frozenActiveDeployment(deps, container)
    const target = await checkTargetCell(deps, container, body.targetCellId, frozen.spec)
    await assertTargetNameFree(deps, container, body.targetCellId)
    await assertNoServiceConsumers(deps, container)

    // A cross-cell move is only safe when the rollback planner can still
    // obtain the frozen image where it is about to run and restart the source
    // container in place. The target has no container before deployment and
    // image-cache state is not reported to the plane, so the target is planned
    // exactly like a rollback preview: a frozen digest is a registry re-pull
    // and a source commit is the rebuild fallback. The source is only
    // in-place when runtime evidence names the frozen deployment.
    const frozenRollbackTarget = {
      status: 'ACTIVE' as const,
      hasSpec: true,
      frozen: true,
      imageDigest: `sha256:${frozen.imageDigest}`,
      sourceCommit: frozen.sourceCommit,
    }
    const preflight = preflightContainerMigration({
      source: {
        target: frozenRollbackTarget,
        facts: {
          containerPresent: await sourceContainerPresent(deps, container, frozen.deploymentId),
          imageCached: false,
          registryDigestAvailable: true,
        },
      },
      target: {
        target: frozenRollbackTarget,
        facts: { containerPresent: false, imageCached: false, registryDigestAvailable: true },
      },
    })
    if (!preflight.ok)
      throw new OfControlError(
        409,
        `Container migration preflight failed on the ${preflight.side} ` +
          `(${preflight.reason}): ${preflight.explanation}`,
        'OF_CONTAINER_MIGRATION_NOT_ROLLBACKABLE'
      )

    const [sourceCell] = await rows(
      deps,
      'select capabilities from plane_cells where cluster_id=$1',
      [cell]
    )
    const sourceCapabilities = (sourceCell?.capabilities as OfCellCapabilities | null) ?? null
    // The quiesce step archives every volume only after the source writer is
    // stopped and the data move restores it on the target. Prove the whole
    // volume path — source stopped-volume archive and backup capabilities,
    // target restore capability, backup encryption recipients and an enabled
    // backup destination per volume — before persisting anything, so a
    // migration is never frozen around a source that will be stopped for a
    // backup that cannot be taken or restored. Containers without volumes
    // skip the gate. The quiesce executor repeats it before stopping.
    const liveVolumes =
      frozen.spec.volumes.length > 0
        ? await rows(
            deps,
            `select volume_id, name from plane_container_volumes
              where container_id=$1 and deleted_at is null`,
            [container.container_id]
          )
        : []
    const volumeIdByName = new Map(
      liveVolumes.map((volume) => [s(volume.name), s(volume.volume_id)])
    )
    const readiness = await checkMigrationVolumeReadiness({
      pool: deps.pool,
      secrets: deps.secrets,
      volumes: frozen.spec.volumes.map((volume) => ({
        volumeId: volumeIdByName.get(volume.name) ?? null,
        volumeName: volume.name,
      })),
      sourceCapabilities,
      targetCapabilities: target.capabilities,
      backupAgeRecipients: deps.backupAgeRecipients,
    })
    if (!readiness.ok)
      throw volumeReadinessError(
        readiness,
        cell,
        body.targetCellId,
        sourceCapabilities,
        target.capabilities
      )
    const sourcePool = publicTcpCapabilityOf(sourceCapabilities)
    const publicTcpPlan = await planMigrationPublicTcp(deps, {
      targetCellId: body.targetCellId,
      sourceAddress: sourcePool?.address ?? null,
      targetAddress: target.publicTcp?.address ?? null,
      targetPoolRange: target.publicTcp?.portRange ?? null,
      targetCapabilities: target.capabilities,
      publicPorts: target.publicPorts,
    })
    const confirmationDigest =
      cutoverMode === 'automatic'
        ? containerMigrationEndpointDigest({
            targetCellId: body.targetCellId,
            publicTcpPlan,
          })
        : null
    if (
      cutoverMode === 'automatic' &&
      migrationEndpointChangeNeedsAcknowledgement(publicTcpPlan) &&
      body.acknowledgeEndpointChange !== true
    )
      throw new OfControlError(
        400,
        'Automatic cutover changes the public TCP endpoint; acknowledge the exact endpoint change by sending acknowledgeEndpointChange: true',
        'OF_CONFIRMATION_REQUIRED'
      )

    const [active] = await rows(
      deps,
      `select migration_id from plane_container_migrations
        where container_id=$1 and state not in ('done','rolled-back') limit 1`,
      [container.container_id]
    )
    if (active)
      throw new OfControlError(
        409,
        'An active migration already exists for this container',
        'OF_CONTAINER_MIGRATION_ACTIVE_EXISTS'
      )

    const actor = actorOf(c)
    let migration: ContainerMigrationRecord
    try {
      migration = await createContainerMigration(deps.pool, {
        containerId: s(container.container_id),
        teamId: team,
        environmentId: s(container.environment_id),
        sourceCellId: cell,
        targetCellId: body.targetCellId,
        deploymentId: frozen.deploymentId,
        imageDigest: frozen.imageDigest,
        specSha256: frozen.specSha256,
        envSnapshotId: frozen.envSnapshotId,
        envSecretMeta: frozen.envSecretMeta,
        sourceCommit: frozen.sourceCommit,
        callerKey: body.callerKey,
        publicTcpPlan,
        confirmationDigest,
        cutoverMode,
        sourceRetentionHours,
        actorKind: actor.actorKind,
        actorId: actor.actorId,
      })
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      const raced = await migrationByCallerKey(
        deps,
        team,
        s(container.container_id),
        body.callerKey
      )
      if (raced) {
        if (!createInputMatches(raced, body)) throw callerKeyConflict()
        return c.json(
          {
            data: {
              migration: mapContainerMigration(recordFromRow(raced), containerName),
              resumed: true,
            },
          },
          200
        )
      }
      throw new OfControlError(
        409,
        'An active migration already exists for this container',
        'OF_CONTAINER_MIGRATION_ACTIVE_EXISTS'
      )
    }
    return c.json({ data: { migration: mapContainerMigration(migration, containerName) } }, 201)
  })

  app.get(`${base}/:migrationId`, async (c) => {
    const { cellId: cell, teamId: team, name, migrationId } = c.req.param()
    const container = await loadMigrationContainer(deps, team, cell, name)
    const row = await loadMigrationRow(deps, s(container.container_id), migrationId)
    const steps = await rows(
      deps,
      `select * from plane_container_migration_steps
        where migration_id=$1 order by created_at, step_key, attempt`,
      [row.migration_id]
    )
    return c.json({
      data: {
        migration: mapContainerMigration(recordFromRow(row), s(container.name)),
        steps: steps.map(mapMigrationStep),
      },
    })
  })

  app.post(`${base}/:migrationId/rollback`, async (c) => {
    const { cellId: cell, teamId: team, name, migrationId } = c.req.param()
    const body = parse(requestContainerMigrationRollbackInput, await readJsonOrEmpty(c))
    const container = await loadMigrationContainer(deps, team, cell, name)
    await loadMigrationRow(deps, s(container.container_id), migrationId)
    const actor = actorOf(c)
    let updated: ContainerMigrationRecord
    try {
      updated = await requestContainerMigrationRollback(store(), migrationId, {
        reason: body.reason,
        actorKind: actor.actorKind,
        actorId: actor.actorId,
      })
    } catch (error) {
      const mapped = transitionError(error)
      if (mapped) throw mapped
      throw error
    }
    return c.json({ data: { migration: mapContainerMigration(updated, s(container.name)) } })
  })

  app.post(`${base}/:migrationId/confirm-cutover`, async (c) => {
    const { cellId: cell, teamId: team, name, migrationId } = c.req.param()
    const body = parse(confirmContainerMigrationCutoverInput, await readJson(c))
    const container = await loadMigrationContainer(deps, team, cell, name)
    const row = await loadMigrationRow(deps, s(container.container_id), migrationId)
    const record = recordFromRow(row)
    const expectedDigest = containerMigrationEndpointDigest({
      targetCellId: record.targetCellId,
      publicTcpPlan: record.publicTcpPlan,
    })
    if (body.endpointDiffDigest !== expectedDigest)
      throw new OfControlError(
        409,
        'The endpoint diff changed since this migration was read; fetch the migration again before confirming cutover',
        'OF_CONTAINER_MIGRATION_CONFIRMATION_MISMATCH'
      )
    if (
      migrationEndpointChangeNeedsAcknowledgement(record.publicTcpPlan) &&
      body.acknowledgeEndpointChange !== true
    )
      throw new OfControlError(
        400,
        'Confirming cutover changes the public TCP endpoint; acknowledge the exact endpoint change by sending acknowledgeEndpointChange: true',
        'OF_CONFIRMATION_REQUIRED'
      )
    const actor = actorOf(c)
    let updated: ContainerMigrationRecord
    try {
      updated = await confirmContainerMigrationCutover(store(), migrationId, {
        confirmationDigest: body.endpointDiffDigest,
        actorKind: actor.actorKind,
        actorId: actor.actorId,
      })
    } catch (error) {
      const mapped = transitionError(error)
      if (mapped) throw mapped
      throw error
    }
    return c.json({ data: { migration: mapContainerMigration(updated, s(container.name)) } })
  })
}
