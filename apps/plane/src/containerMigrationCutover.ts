/**
 * Cutover and rollback executors for cross-cell standalone container
 * migrations.
 *
 * `cutover` is the point of no return: one plane transaction moves the
 * canonical container row and its live volume rows to the target cell,
 * releases the source public-TCP rows (24h cooldown, mirroring
 * `PUBLIC_PORT_COOLDOWN_MS` in admin/standaloneContainers.ts) and allocates
 * replacement exposures on the target, then arms the source retention
 * window. A crash after that commit resumes through the same idempotency
 * key: placement already on the target is detected, the placement step is
 * skipped, and only the target publication wait repeats. The migration is
 * `done` once a cutover-cause (or same-digest renewal) publication carrying
 * the live container is APPLIED on the target.
 *
 * Target public ports are allocated at cutover rather than reserved at
 * plan time. The operator-facing plan carries the expected target mapping,
 * and this transaction recomputes that mapping under the target allocation
 * lock before changing ownership. A stale mapping is written back as a new
 * plan and must be confirmed again; an old confirmation never authorizes a
 * different endpoint.
 *
 * `rolling-back` compensates a pre-cutover migration: active migration
 * backup/restore operations are superseded, then the routeless target
 * shadow is removed and proven gone (an applied publication without the
 * container plus a fresh full-cell report with no target runtime row).
 * Only then is the source republished and its fresh runtime readiness
 * awaited. Target volume data is retained by default; this executor never
 * deletes it.
 *
 * The quiesce and data-move executors remain separate slices: they depend
 * on the runtime stopped desired state and cell-executed staged restore,
 * which are blocked outside this repository.
 */
import type { Pool, PoolClient } from 'pg'
import { OfControlError, publicTcpCapabilityOf, type OfCellCapabilities } from 'openflare-control'
import { insertAuditEvent, sanitizeDetails } from './audit.js'
import type {
  ContainerMigrationJsonObject,
  ContainerMigrationRecord,
  ContainerMigrationStepContext,
  ContainerMigrationStepExecutors,
  ContainerMigrationStepResult,
} from './containerMigrationDriver.js'
import {
  evidenceFailure,
  latestPublication,
  loadFrozenEvidence,
  migrationShadowContainerInEnvelope,
  publicationByCause,
  publicationByRevision,
  runtimeForCell,
  type ContainerMigrationTargetExecutorDeps,
  type MigrationShadowEvidence,
  type PublicationRow,
} from './containerMigrationTarget.js'
import {
  allocateMigrationPublicPorts,
  buildMigrationPublicTcpPlan,
  containerMigrationEndpointDigest,
  type MigrationPublicPortAllocation,
  type MigrationPublicPortRequest,
} from './containerMigrationEndpoints.js'
import {
  migrationBackupId,
  migrationPrepareOpId,
  migrationRestoreId,
} from './containerMigrationOperationIds.js'
import { ACTIVE_STATUSES as ACTIVE_BACKUP_STATUSES } from './volumeBackups.js'
import { RESTORE_ACTIVE_STATUSES } from './volumeRestores.js'
import { logPlaneEvent } from './observability.js'
import { publishCell } from './publish.js'
import type { Row } from './storeRows.js'

/** Released source host ports stay out of the source pool for 24h. */
const PUBLIC_PORT_RELEASE_COOLDOWN_MS = 24 * 60 * 60 * 1000

const DRIVER_ACTOR = 'system:container-migration-driver'

export type MigrationPublicationDecision =
  | { kind: 'ready-caused' }
  | { kind: 'ready-latest' }
  | { kind: 'wait' }
  | { kind: 'publish' }
  | { kind: 'failed'; reason: 'rejected' | 'expired' | 'partial' }

/**
 * Decide what a per-attempt publication cause still needs. A renewal
 * publication superseding ours with the same payload digest and an APPLIED
 * ack is the same desired document, so it satisfies the wait; a superseded
 * cause with a different digest proves nothing and is republished.
 */
export function classifyMigrationPublication(input: {
  causedAck: string | null
  latestAck: string | null
  latestMatchesCausedDigest: boolean
}): MigrationPublicationDecision {
  if (input.causedAck === null) return { kind: 'publish' }
  if (input.causedAck === 'REJECTED') return { kind: 'failed', reason: 'rejected' }
  if (input.causedAck === 'EXPIRED') return { kind: 'failed', reason: 'expired' }
  if (input.causedAck === 'PARTIAL') return { kind: 'failed', reason: 'partial' }
  if (input.causedAck === 'APPLIED') return { kind: 'ready-caused' }
  if (input.latestMatchesCausedDigest && input.latestAck === 'APPLIED')
    return { kind: 'ready-latest' }
  if (input.causedAck === 'SUPERSEDED') return { kind: 'publish' }
  return { kind: 'wait' }
}

async function queryRows(
  pool: Pool | PoolClient,
  sql: string,
  params: unknown[] = []
): Promise<Row[]> {
  const result = await pool.query(sql, params)
  return result.rows as Row[]
}

function failedResult(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {},
  options: { retryable?: boolean; publicationCellId?: string; publicationRevision?: number } = {}
): ContainerMigrationStepResult {
  return {
    status: 'FAILED',
    error: { code, message, retryable: options.retryable ?? true, details },
    ...(options.publicationCellId === undefined
      ? {}
      : { publicationCellId: options.publicationCellId }),
    ...(options.publicationRevision === undefined
      ? {}
      : { publicationRevision: options.publicationRevision }),
  }
}

function conflictResult(
  code: string,
  message: string,
  details: ContainerMigrationJsonObject = {}
): ContainerMigrationStepResult {
  return { status: 'CONFLICT', error: { code, message, details } }
}

function pendingResult(
  output: ContainerMigrationJsonObject,
  publicationCellId: string,
  publicationRevision: number
): ContainerMigrationStepResult {
  return { status: 'PENDING', output, publicationCellId, publicationRevision }
}

/**
 * Reuse the publication minted for this attempt (or a same-digest renewal),
 * mint exactly one replacement when none exists or the attempt's revisions
 * were superseded by a different payload, and fail the attempt when the
 * cell terminally rejected/expired/partially applied it.
 */
export async function ensureCellPublication(
  deps: ContainerMigrationTargetExecutorDeps,
  migration: ContainerMigrationRecord,
  cellId: string,
  cause: string
): Promise<PublicationRow | ContainerMigrationStepResult> {
  const caused = await publicationByCause(deps.pool, cellId, cause)
  const latest = caused ? await latestPublication(deps.pool, cellId) : null
  const decision = classifyMigrationPublication({
    causedAck: caused?.ackStatus ?? null,
    latestAck: latest?.ackStatus ?? null,
    latestMatchesCausedDigest:
      caused !== null && latest !== null && latest.payloadDigest === caused.payloadDigest,
  })
  if (decision.kind === 'ready-caused') return caused!
  if (decision.kind === 'ready-latest') return latest!
  if (decision.kind === 'wait') return caused!
  if (decision.kind === 'failed') {
    const codes = {
      rejected: 'MIGRATION_PUBLICATION_REJECTED',
      expired: 'MIGRATION_PUBLICATION_EXPIRED',
      partial: 'MIGRATION_PUBLICATION_PARTIAL',
    } as const
    return failedResult(
      codes[decision.reason],
      `the ${cellId} publication for this migration attempt ended ${caused!.ackStatus}`,
      { publicationRevision: caused!.revision },
      { publicationCellId: cellId, publicationRevision: caused!.revision }
    )
  }
  if (!deps.signing) {
    return failedResult(
      'SIGNING_UNAVAILABLE',
      'the plane cannot sign desired-state publications',
      {},
      { retryable: true }
    )
  }
  let revision: number
  try {
    revision = await publishCell(deps.store, {
      cellId,
      signing: deps.signing,
      cause,
      requestTeamId: migration.teamId,
      publishedById: DRIVER_ACTOR,
    })
  } catch (error) {
    if (error instanceof OfControlError && error.status >= 400 && error.status < 500) {
      return failedResult(
        'MIGRATION_PUBLICATION_CONFLICT',
        'the cell projection refused this migration publication',
        { reason: error.errorCode ?? error.message }
      )
    }
    throw error
  }
  const publication =
    (await publicationByRevision(deps.pool, cellId, revision)) ??
    (await publicationByCause(deps.pool, cellId, cause))
  if (!publication) throw new Error(`publication missing after publish: ${revision}`)
  return publication
}

class PlacementFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean
  ) {
    super(message)
    this.name = 'PlacementFailure'
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

type PlacementMoveOutcome =
  | { kind: 'moved'; allocations: MigrationPublicPortAllocation[] }
  | {
      kind: 'reconfirm'
      publicTcpPlan: ContainerMigrationJsonObject
      confirmedDigest: string
      endpointDiffDigest: string
    }

/** Replace a stale confirmed endpoint plan with the allocation computed
 * under the target port lock, then return the migration to operator
 * confirmation. This runs before any ownership row changes. The backward
 * state edge is deliberately narrow: the database trigger permits it only
 * before source retention is armed and when confirmation evidence is cleared
 * in the same update. */
async function refreshEndpointPlanForReconfirmation(
  client: PoolClient,
  migration: ContainerMigrationRecord,
  publicTcpPlan: ContainerMigrationJsonObject,
  confirmedDigest: string,
  endpointDiffDigest: string
): Promise<PlacementMoveOutcome> {
  const message =
    'The confirmed public TCP endpoint plan is stale; review the refreshed endpoint plan and confirm cutover again'
  const conflict: ContainerMigrationJsonObject = {
    code: 'MIGRATION_ENDPOINT_PLAN_CHANGED',
    reconfirmationRequired: true,
    previousEndpointDiffDigest: confirmedDigest,
    endpointDiffDigest,
  }
  const updated = await client.query(
    `update plane_container_migrations
        set state='awaiting-cutover',
            public_tcp_plan=$2::jsonb,
            confirmation_digest=null,
            error_code='MIGRATION_ENDPOINT_PLAN_CHANGED',
            error_message=$3,
            conflict=$4::jsonb,
            updated_at=now()
      where migration_id=$1 and state='cutover' and confirmation_digest=$5
        and source_cleanup_state='pending' and source_retain_until is null`,
    [
      migration.migrationId,
      JSON.stringify(publicTcpPlan),
      message,
      JSON.stringify(conflict),
      confirmedDigest,
    ]
  )
  if ((updated.rowCount ?? 0) !== 1)
    throw new PlacementFailure(
      'MIGRATION_CUTOVER_UNCONFIRMED',
      'migration can no longer be returned for endpoint reconfirmation',
      false
    )
  const details = sanitizeDetails({
    from: 'cutover',
    to: 'awaiting-cutover',
    reason: 'endpoint-plan-changed',
    previousEndpointDiffDigest: confirmedDigest,
    endpointDiffDigest,
  })
  await client.query(
    `insert into plane_container_migration_events
       (migration_id, kind, state, actor_kind, actor_id, details)
     values ($1,'state','awaiting-cutover','system',$2,$3::jsonb)`,
    [migration.migrationId, DRIVER_ACTOR, JSON.stringify(details)]
  )
  await insertAuditEvent(client, {
    actorKind: 'system',
    actorId: DRIVER_ACTOR,
    teamId: migration.teamId,
    action: 'container.migration.state',
    resourceKind: 'container_migration',
    resourceId: migration.migrationId,
    outcome: 'success',
    details: {
      ...details,
      containerId: migration.containerId,
      sourceCellId: migration.sourceCellId,
      targetCellId: migration.targetCellId,
      state: 'awaiting-cutover',
    },
  })
  return { kind: 'reconfirm', publicTcpPlan, confirmedDigest, endpointDiffDigest }
}

async function movePlacementInTransaction(
  client: PoolClient,
  evidence: MigrationShadowEvidence,
  migration: ContainerMigrationRecord
): Promise<PlacementMoveOutcome> {
  // Cell rows are the outermost relational locks in every placement path
  // (ordinary mutations, restore-elsewhere creation and this cutover). Take
  // them first, in ascending id order, before the migration and container
  // rows; the reverse order can deadlock with restore creation, whose resume
  // path must lock the same cells before inspecting the container's active
  // migration. Source/target placement is immutable after creation, so the
  // already-loaded migration record is enough to name the rows to lock.
  const cellIds = [migration.sourceCellId, migration.targetCellId].sort()
  const cells = new Map<string, Row>()
  for (const cellId of cellIds) {
    const { rows } = await client.query(
      'select status, capabilities from plane_cells where cluster_id=$1 for update',
      [cellId]
    )
    if (rows[0]) cells.set(cellId, rows[0] as Row)
  }

  const { rows: migrationRows } = await client.query(
    `select state, confirmation_digest, source_cell_id, target_cell_id
       from plane_container_migrations where migration_id=$1 for update`,
    [migration.migrationId]
  )
  const migrationRow = migrationRows[0] as Row | undefined
  if (!migrationRow)
    throw new PlacementFailure('MIGRATION_NOT_FOUND', 'migration row is missing', false)
  if (String(migrationRow.state) !== 'cutover' || migrationRow.confirmation_digest == null)
    throw new PlacementFailure(
      'MIGRATION_CUTOVER_UNCONFIRMED',
      'cutover requires a recorded operator confirmation',
      false
    )

  const { rows: containerRows } = await client.query(
    `select cluster_id, active_deployment_id, status, deleted_at
       from plane_containers where container_id=$1 for update`,
    [migration.containerId]
  )
  const container = containerRows[0] as Row | undefined
  // The source was stopped by quiescing and stays stopped until this
  // placement transaction makes the target authoritative.
  if (
    !container ||
    container.deleted_at != null ||
    !['ACTIVE', 'STOPPED'].includes(String(container.status ?? 'ACTIVE'))
  )
    throw new PlacementFailure(
      'MIGRATION_CONTAINER_INACTIVE',
      'the container is deleted or inactive',
      false
    )
  if (String(container.cluster_id) !== migration.sourceCellId)
    throw new PlacementFailure(
      'MIGRATION_PLACEMENT_CHANGED',
      'placement is no longer the source cell',
      true
    )
  if (String(container.active_deployment_id) !== migration.deploymentId)
    throw new PlacementFailure(
      'MIGRATION_ACTIVE_DEPLOYMENT_CHANGED',
      'the active deployment changed after the migration froze its deployment; refusing to move placement',
      false
    )

  const targetCell = cells.get(migration.targetCellId)
  if (!targetCell)
    throw new PlacementFailure('MIGRATION_TARGET_MISSING', 'target cell is missing', true)
  if (String(targetCell.status ?? 'ACTIVE') !== 'ACTIVE')
    throw new PlacementFailure(
      'MIGRATION_TARGET_INACTIVE',
      `target cell is ${String(targetCell.status)}`,
      true
    )
  const targetCapabilities = (targetCell.capabilities as OfCellCapabilities | null) ?? null
  if (targetCapabilities?.standaloneContainers !== true)
    throw new PlacementFailure(
      'MIGRATION_TARGET_INCAPABLE',
      'target cell lacks capability: standaloneContainers',
      true
    )
  if (
    evidence.spec.ports.some((port) => port.protocol === 'tcp') &&
    targetCapabilities?.containerTcpPorts !== true
  )
    throw new PlacementFailure(
      'MIGRATION_TARGET_INCAPABLE',
      'target cell lacks capability: containerTcpPorts',
      true
    )
  const { rows: verifiedRows } = await client.query(
    "select 1 from plane_hostnames where container_id=$1 and status='VERIFIED' and route_enabled limit 1",
    [migration.containerId]
  )
  if (verifiedRows.length > 0) {
    const { rows: edgeRows } = await client.query(
      'select endpoints from plane_cell_endpoints where cell_id=$1',
      [migration.targetCellId]
    )
    const endpoints = (edgeRows[0] as Row | undefined)?.endpoints
    if (!Array.isArray(endpoints) || endpoints.length === 0)
      throw new PlacementFailure(
        'MIGRATION_TARGET_NO_EDGE',
        'target cell has no registered edge endpoint for the verified hostnames of this container',
        true
      )
  }

  const { rows: clashRows } = await client.query(
    `select 1 from plane_containers
      where team_id=$1 and cluster_id=$2 and name=$3 and deleted_at is null
        and container_id <> $4 limit 1`,
    [migration.teamId, migration.targetCellId, evidence.containerName, migration.containerId]
  )
  if (clashRows.length > 0)
    throw new PlacementFailure(
      'MIGRATION_TARGET_NAME_CLASH',
      'a container with the same team and name already exists on the target cell',
      false
    )

  const { rows: sourcePortRows } = await client.query(
    `select id, port_name, host_port, allow_cidrs, show_unverified_connection from plane_container_public_ports
      where container_id=$1 and cluster_id=$2 and released_at is null order by port_name`,
    [migration.containerId, migration.sourceCellId]
  )
  const requests: MigrationPublicPortRequest[] = (sourcePortRows as Row[]).map((row) => ({
    portName: String(row.port_name),
    sourceHostPort: Number(row.host_port),
    showUnverifiedConnection: row.show_unverified_connection === true,
    allowCidrs: stringArray(row.allow_cidrs),
  }))
  const targetPool = publicTcpCapabilityOf(targetCapabilities)
  // Serialize allocation with the ordinary public-port mutation path. The
  // unique index is only a backstop: without this cell-scoped lock two
  // cutovers (or a cutover and an unrelated expose) can read the same free
  // set and turn a recoverable allocation race into a placement conflict.
  if (requests.length > 0)
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [
      `plane-public-ports:${migration.targetCellId}`,
    ])
  const { rows: busyRows } = await client.query(
    `select host_port from plane_container_public_ports
      where cluster_id=$1 and (released_at is null or reusable_after > now())`,
    [migration.targetCellId]
  )
  const allocations = allocateMigrationPublicPorts({
    poolRange: targetPool?.portRange ?? null,
    busyHostPorts: (busyRows as Row[]).map((row) => Number(row.host_port)),
    requests,
  })
  if (!allocations)
    throw new PlacementFailure(
      requests.length > 0 && !targetPool
        ? 'MIGRATION_PUBLIC_TCP_UNAVAILABLE'
        : 'MIGRATION_PUBLIC_PORT_POOL_EXHAUSTED',
      'the target cell cannot place every public TCP exposure of this container',
      true
    )

  // The operator confirmed a digest of an exact target address/port mapping.
  // Recompute that mapping only after taking the target allocation lock and
  // before touching any ownership row. If it differs — including when a
  // legacy plan had no target port at all — persist the refreshed plan and
  // require a new confirmation instead of letting the old summary authorize
  // a different endpoint.
  const sourceCapabilities = (cells.get(migration.sourceCellId)?.capabilities ??
    null) as OfCellCapabilities | null
  const sourcePool = publicTcpCapabilityOf(sourceCapabilities)
  const actualPublicTcpPlan = buildMigrationPublicTcpPlan({
    sourceAddress: sourcePool?.address ?? null,
    targetAddress: targetPool?.address ?? null,
    allocations,
  })
  const actualEndpointDigest = containerMigrationEndpointDigest({
    targetCellId: migration.targetCellId,
    publicTcpPlan: actualPublicTcpPlan,
  })
  const confirmedDigest = String(migrationRow.confirmation_digest)
  if (actualEndpointDigest !== confirmedDigest) {
    return await refreshEndpointPlanForReconfirmation(
      client,
      migration,
      actualPublicTcpPlan,
      confirmedDigest,
      actualEndpointDigest
    )
  }

  // Validate the frozen volume set before the first ownership mutation; the
  // update below still verifies the same count atomically when it moves the
  // rows.
  const { rows: volumeCountRows } = await client.query(
    `select count(*)::int as n from plane_container_volumes
      where container_id=$1 and deleted_at is null and cluster_id=$2`,
    [migration.containerId, migration.sourceCellId]
  )
  if (Number(volumeCountRows[0]?.n ?? 0) !== evidence.volumes.length)
    throw new PlacementFailure(
      'MIGRATION_VOLUME_PLACEMENT_MISMATCH',
      'live volume placement does not match the frozen deployment volumes',
      false
    )

  if (requests.length > 0) {
    await client.query(
      `update plane_container_public_ports
          set released_at=now(),
              reusable_after=now() + ($3::bigint * interval '1 millisecond'),
              updated_at=now()
        where container_id=$1 and cluster_id=$2 and released_at is null`,
      [migration.containerId, migration.sourceCellId, PUBLIC_PORT_RELEASE_COOLDOWN_MS]
    )
    for (const allocation of allocations) {
      await client.query(
        `insert into plane_container_public_ports
           (cluster_id, team_id, container_id, port_name, host_port, allow_cidrs, created_by, show_unverified_connection)
         values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          migration.targetCellId,
          migration.teamId,
          migration.containerId,
          allocation.portName,
          allocation.hostPort,
          JSON.stringify(allocation.allowCidrs),
          DRIVER_ACTOR,
          allocation.showUnverifiedConnection ?? false,
        ]
      )
    }
  }

  const volumes = await client.query(
    `update plane_container_volumes set cluster_id=$2
      where container_id=$1 and deleted_at is null and cluster_id=$3`,
    [migration.containerId, migration.targetCellId, migration.sourceCellId]
  )
  if ((volumes.rowCount ?? 0) !== evidence.volumes.length)
    throw new PlacementFailure(
      'MIGRATION_VOLUME_PLACEMENT_MISMATCH',
      'live volume placement does not match the frozen deployment volumes',
      false
    )

  await client.query(
    `update plane_containers set cluster_id=$2, status='ACTIVE' where container_id=$1`,
    [migration.containerId, migration.targetCellId]
  )
  const sourceRetentionMs = migration.sourceRetentionHours * 60 * 60 * 1000
  // A lost-cell restore never retires the stopped source shadow. The volume
  // bytes on the lost cell are the operator's only evidence of writes after
  // the backup; when the cell returns they must still be attached to a
  // stopped container instead of becoming eligible for garbage collection.
  const disasterRestore = migration.originKind === 'lost-cell-restore'
  const armed = await client.query(
    `update plane_container_migrations
        set source_retain_until=case when $3 then null else now() + ($2::bigint * interval '1 millisecond') end,
            source_cleanup_state='retained', updated_at=now()
      where migration_id=$1 and state='cutover'`,
    [migration.migrationId, sourceRetentionMs, disasterRestore]
  )
  if ((armed.rowCount ?? 0) !== 1)
    throw new PlacementFailure(
      'MIGRATION_CUTOVER_UNCONFIRMED',
      'migration is no longer awaiting cutover',
      false
    )
  return { kind: 'moved', allocations }
}

async function movePlacement(
  deps: ContainerMigrationTargetExecutorDeps,
  evidence: MigrationShadowEvidence,
  migration: ContainerMigrationRecord
): Promise<MigrationPublicPortAllocation[] | ContainerMigrationStepResult> {
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    const moved = await movePlacementInTransaction(client, evidence, migration)
    await client.query('commit')
    if (moved.kind === 'reconfirm') {
      return {
        status: 'PENDING',
        output: {
          waiting: 'operator-cutover-reconfirmation',
          reason: 'endpoint-plan-changed',
          endpointDiffDigest: moved.endpointDiffDigest,
        },
      }
    }
    return moved.allocations
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    if (error instanceof PlacementFailure) {
      return error.retryable
        ? failedResult(error.code, error.message, {}, { retryable: true })
        : failedResult(error.code, error.message, {}, { retryable: false })
    }
    if ((error as { code?: unknown })?.code === '23505') {
      return failedResult(
        'MIGRATION_PLACEMENT_CONFLICT',
        'the placement move conflicts with existing target state',
        {},
        { retryable: false }
      )
    }
    throw error
  } finally {
    client.release()
  }
}

function plannedPublicTcpAddresses(migration: ContainerMigrationRecord): {
  sourceAddress: string | null
  targetAddress: string | null
  addressChanged: boolean
} {
  const plan = migration.publicTcpPlan as { sourceAddress?: unknown; targetAddress?: unknown }
  const sourceAddress = typeof plan.sourceAddress === 'string' ? plan.sourceAddress : null
  const targetAddress = typeof plan.targetAddress === 'string' ? plan.targetAddress : null
  const ports = migration.publicTcpPlan.ports
  return {
    sourceAddress,
    targetAddress,
    addressChanged:
      Array.isArray(ports) && ports.length > 0 && plan.sourceAddress !== plan.targetAddress,
  }
}

function plannedPortByName(migration: ContainerMigrationRecord): Map<string, number> {
  const ports = migration.publicTcpPlan.ports
  const out = new Map<string, number>()
  if (!Array.isArray(ports)) return out
  for (const port of ports) {
    if (port && typeof port === 'object' && !Array.isArray(port)) {
      const record = port as Record<string, unknown>
      if (typeof record.portName === 'string' && typeof record.sourceHostPort === 'number') {
        out.set(record.portName, record.sourceHostPort)
      }
    }
  }
  return out
}

async function readTargetAllocations(
  deps: ContainerMigrationTargetExecutorDeps,
  migration: ContainerMigrationRecord
): Promise<MigrationPublicPortAllocation[]> {
  const rows = await queryRows(
    deps.pool,
    `select port_name, host_port, allow_cidrs from plane_container_public_ports
      where container_id=$1 and cluster_id=$2 and released_at is null order by port_name`,
    [migration.containerId, migration.targetCellId]
  )
  const planned = plannedPortByName(migration)
  return rows.map((row) => {
    const portName = String(row.port_name)
    const hostPort = Number(row.host_port)
    const sourceHostPort = planned.get(portName) ?? hostPort
    return {
      portName,
      sourceHostPort,
      hostPort,
      allowCidrs: stringArray(row.allow_cidrs),
      endpointChanged: hostPort !== sourceHostPort,
    }
  })
}

/** Publish the source cell once after the move. The migration-aware
 * projection keeps the source byte-for-byte stopped during its retention
 * window, so this is deliberately a retention publish rather than a removal
 * publish. Best-effort by design: the source data stays retained regardless,
 * and the migration is done on target evidence alone. */
async function publishSourceRetention(
  deps: ContainerMigrationTargetExecutorDeps,
  migration: ContainerMigrationRecord,
  idempotencyKey: string
): Promise<string> {
  const cause = `CONTAINER_MIGRATION_CUTOVER_SOURCE:${idempotencyKey}`
  if (await publicationByCause(deps.pool, migration.sourceCellId, cause)) return 'already-minted'
  if (!deps.signing) return 'signing-unavailable'
  try {
    await publishCell(deps.store, {
      cellId: migration.sourceCellId,
      signing: deps.signing,
      cause,
      requestTeamId: migration.teamId,
      publishedById: DRIVER_ACTOR,
    })
    return 'minted'
  } catch (error) {
    const reason =
      error instanceof OfControlError ? (error.errorCode ?? error.message) : 'unknown-error'
    logPlaneEvent('warn', 'container migration source retention publish failed', {
      details: {
        migrationId: migration.migrationId,
        sourceCellId: migration.sourceCellId,
        reason,
        error: error instanceof Error ? error.message : String(error),
      },
    })
    return `failed:${reason.slice(0, 128)}`
  }
}

async function executeAwaitingCutover(
  context: ContainerMigrationStepContext
): Promise<ContainerMigrationStepResult> {
  const migration = context.migration
  if (migration.cutoverMode === 'manual') {
    return {
      status: 'PENDING',
      output: { waiting: 'operator-cutover-confirmation' },
    }
  }
  if (!migration.confirmationDigest) {
    // A post-confirmation endpoint-plan invalidation deliberately clears the
    // automatic creation-time digest. That is an operator reconfirmation
    // wait, not the same hard integrity failure as a legacy/corrupt automatic
    // migration that never had a digest.
    if (migration.errorCode === 'MIGRATION_ENDPOINT_PLAN_CHANGED') {
      return {
        status: 'PENDING',
        output: { waiting: 'operator-cutover-reconfirmation' },
      }
    }
    return conflictResult(
      'MIGRATION_CUTOVER_UNCONFIRMED',
      'automatic cutover has no recorded creation-time confirmation digest'
    )
  }
  return {
    status: 'DONE',
    output: {
      confirmation: 'automatic',
      confirmationDigest: migration.confirmationDigest,
    },
  }
}

async function executeCutover(
  deps: ContainerMigrationTargetExecutorDeps,
  context: ContainerMigrationStepContext
): Promise<ContainerMigrationStepResult> {
  const migration = context.migration
  if (!migration.confirmationDigest) {
    return conflictResult(
      'MIGRATION_CUTOVER_UNCONFIRMED',
      'cutover requires the recorded operator confirmation digest'
    )
  }
  let evidence: MigrationShadowEvidence
  try {
    evidence = await loadFrozenEvidence(deps, migration, { allowTargetPlacement: true })
  } catch (error) {
    const classified = evidenceFailure(error)
    if (classified) return classified
    throw error
  }

  let allocations: MigrationPublicPortAllocation[] | null = null
  if (evidence.containerCellId === migration.sourceCellId) {
    const moved = await movePlacement(deps, evidence, migration)
    if (!Array.isArray(moved)) return moved
    allocations = moved
  }

  const ensured = await ensureCellPublication(
    deps,
    migration,
    migration.targetCellId,
    `CONTAINER_MIGRATION_CUTOVER:${context.idempotencyKey}`
  )
  if ('status' in ensured) return ensured
  const publication = ensured
  const baseOutput: ContainerMigrationJsonObject = {
    placement: 'target',
    deploymentId: migration.deploymentId,
    imageDigest: migration.imageDigest,
    payloadDigest: publication.payloadDigest,
  }
  const entry = migrationShadowContainerInEnvelope(
    publication.envelope,
    migration.containerId,
    migration.teamId
  )
  if (!entry || String(entry.deploymentId ?? '') !== migration.deploymentId) {
    if (publication.ackStatus === 'APPLIED') {
      return failedResult(
        'MIGRATION_CUTOVER_PUBLICATION_MISMATCH',
        'the applied target publication does not carry the migrated container',
        { publicationRevision: publication.revision },
        {
          publicationCellId: migration.targetCellId,
          publicationRevision: publication.revision,
        }
      )
    }
    return pendingResult(
      { ...baseOutput, waiting: 'target-cutover-publication' },
      migration.targetCellId,
      publication.revision
    )
  }
  if (publication.ackStatus !== 'APPLIED') {
    return pendingResult(
      { ...baseOutput, waiting: 'target-cutover-publication' },
      migration.targetCellId,
      publication.revision
    )
  }

  allocations ??= await readTargetAllocations(deps, migration)
  const plannedAddresses = plannedPublicTcpAddresses(migration)
  if (plannedAddresses.addressChanged)
    allocations = allocations.map((allocation) => ({ ...allocation, endpointChanged: true }))
  const sourcePublication = await publishSourceRetention(deps, migration, context.idempotencyKey)
  const [migrationRow] = await queryRows(
    deps.pool,
    'select source_retain_until, source_cleanup_state from plane_container_migrations where migration_id=$1',
    [migration.migrationId]
  )
  const endpointChanges = allocations
    .filter((allocation) => allocation.endpointChanged)
    .map((allocation) => ({
      portName: allocation.portName,
      sourceHostPort: allocation.sourceHostPort,
      targetHostPort: allocation.hostPort,
      ...(plannedAddresses.addressChanged
        ? {
            sourceAddress: plannedAddresses.sourceAddress,
            targetAddress: plannedAddresses.targetAddress,
          }
        : {}),
    }))
  // Restore-elsewhere pins ordinary scheduled/manual backups only while the
  // staged restore needs them. Once the target publication is APPLIED the
  // data is independently in place, so the operator's backup history returns
  // to its normal retention/protection state. Ordinary migration backups keep
  // their existing retention semantics and are released only by rollback.
  const releasedBackupProtections =
    migration.originKind === 'lost-cell-restore'
      ? await releaseMigrationBackupProtection(
          deps,
          migration,
          'container-lost-cell-restore-cutover'
        )
      : []
  return {
    status: 'DONE',
    output: {
      ...baseOutput,
      publicPorts: allocations.map((allocation) => ({
        portName: allocation.portName,
        sourceHostPort: allocation.sourceHostPort,
        hostPort: allocation.hostPort,
        endpointChanged: allocation.endpointChanged,
      })),
      endpointChanges,
      releasedBackupProtections,
      sourceRetainUntil:
        migrationRow?.source_retain_until == null
          ? null
          : new Date(String(migrationRow.source_retain_until)).toISOString(),
      sourceCleanupState: String(
        migrationRow?.source_cleanup_state ?? migration.sourceCleanupState
      ),
      sourcePublication,
    },
    publicationCellId: migration.targetCellId,
    publicationRevision: publication.revision,
  }
}

const TARGET_SHADOW_ORIGINS = new Set(['deploying', 'verifying', 'awaiting-cutover'])
const ACTIVE_ROLLBACK_BACKUP_STATUSES = [...ACTIVE_BACKUP_STATUSES]
const ACTIVE_ROLLBACK_RESTORE_STATUSES = [...RESTORE_ACTIVE_STATUSES]
export const MIGRATION_ROLLBACK_SUPERSEDED_ERROR =
  'MIGRATION_ROLLBACK_SUPERSEDED: the migration was rolled back before this operation completed'

interface SupersededBackupEvidence {
  volumeId: string
  backupId: string
  opId: string | null
}

interface SupersededRestoreEvidence {
  volumeId: string
  restoreId: string
  prepareOpId: string | null
  applyOpId: string | null
}

interface SupersededOperationEvidence {
  backups: SupersededBackupEvidence[]
  restores: SupersededRestoreEvidence[]
}

async function containerStatusRevision(pool: Pool, cellId: string): Promise<number | null> {
  const [row] = await queryRows(
    pool,
    'select revision from plane_cell_container_status where cluster_id=$1',
    [cellId]
  )
  return row?.revision == null ? null : Number(row.revision)
}

function integerField(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null
}

async function collectMigrationDataOperationIds(
  deps: ContainerMigrationTargetExecutorDeps,
  migration: ContainerMigrationRecord
): Promise<{ backupIds: string[]; restoreIds: string[]; prepareOpIds: string[] }> {
  const backupIds = new Set<string>()
  const restoreIds = new Set<string>()
  const prepareOpIds = new Set<string>()
  const artifacts = await queryRows(
    deps.pool,
    `select backup_id, restore_id from plane_container_migration_volumes where migration_id=$1`,
    [migration.migrationId]
  )
  for (const row of artifacts) {
    if (row.backup_id != null) backupIds.add(String(row.backup_id))
    if (row.restore_id != null) restoreIds.add(String(row.restore_id))
  }

  const volumeRows = await queryRows(
    deps.pool,
    `select volume_id from plane_container_migration_volumes where migration_id=$1
      union
     select volume_id from plane_container_volumes where container_id=$2`,
    [migration.migrationId, migration.containerId]
  )
  const volumeIds = volumeRows.map((row) => String(row.volume_id))
  const steps = await queryRows(
    deps.pool,
    `select step_key, idempotency_key, cell_op_id from plane_container_migration_steps
      where migration_id=$1 and step_key in ('planned','quiescing','moving-data')`,
    [migration.migrationId]
  )
  for (const step of steps) {
    const stepKey = String(step.step_key)
    const idempotencyKey = String(step.idempotency_key)
    if (stepKey === 'planned') {
      prepareOpIds.add(migrationPrepareOpId(idempotencyKey))
      if (step.cell_op_id != null) prepareOpIds.add(String(step.cell_op_id))
      continue
    }
    for (const volumeId of volumeIds) {
      if (stepKey === 'quiescing') backupIds.add(migrationBackupId(idempotencyKey, volumeId))
      if (stepKey === 'moving-data') restoreIds.add(migrationRestoreId(idempotencyKey, volumeId))
    }
  }
  return { backupIds: [...backupIds], restoreIds: [...restoreIds], prepareOpIds: [...prepareOpIds] }
}

async function supersedeMigrationDataOperations(
  deps: ContainerMigrationTargetExecutorDeps,
  migration: ContainerMigrationRecord
): Promise<SupersededOperationEvidence> {
  const { backupIds, restoreIds, prepareOpIds } = await collectMigrationDataOperationIds(
    deps,
    migration
  )
  const client = await deps.pool.connect()
  let backups: Row[]
  let restores: Row[]
  try {
    await client.query('begin')
    if (backupIds.length > 0) {
      await client.query(
        `update plane_volume_backups
            set status='EXPIRED', error=$2, finished_at=coalesce(finished_at, now())
          where id=any($1::text[]) and status=any($3::text[])`,
        [backupIds, MIGRATION_ROLLBACK_SUPERSEDED_ERROR, ACTIVE_ROLLBACK_BACKUP_STATUSES]
      )
      await client.query(
        `update plane_container_migration_volumes
            set backup_status='EXPIRED', updated_at=now()
          where migration_id=$1 and backup_id=any($2::text[]) and backup_status=any($3::text[])`,
        [migration.migrationId, backupIds, ACTIVE_ROLLBACK_BACKUP_STATUSES]
      )
    }
    if (restoreIds.length > 0) {
      await client.query(
        `update plane_volume_restores
            set status='EXPIRED', error=$2, finished_at=coalesce(finished_at, now())
          where id=any($1::text[]) and status=any($3::text[])`,
        [restoreIds, MIGRATION_ROLLBACK_SUPERSEDED_ERROR, ACTIVE_ROLLBACK_RESTORE_STATUSES]
      )
      await client.query(
        `update plane_container_migration_volumes
            set restore_status='EXPIRED', restore_error=$3, updated_at=now()
          where migration_id=$1 and restore_id=any($2::text[]) and restore_status=any($4::text[])`,
        [
          migration.migrationId,
          restoreIds,
          MIGRATION_ROLLBACK_SUPERSEDED_ERROR,
          ACTIVE_ROLLBACK_RESTORE_STATUSES,
        ]
      )
    }

    backups = backupIds.length
      ? await queryRows(
          client,
          `select id, volume_id, op_id from plane_volume_backups
            where id=any($1::text[]) and status='EXPIRED' and error=$2
            order by id`,
          [backupIds, MIGRATION_ROLLBACK_SUPERSEDED_ERROR]
        )
      : []
    restores = restoreIds.length
      ? await queryRows(
          client,
          `select id, volume_id, prepare_op_id, apply_op_id from plane_volume_restores
            where id=any($1::text[]) and status='EXPIRED' and error=$2
            order by id`,
          [restoreIds, MIGRATION_ROLLBACK_SUPERSEDED_ERROR]
        )
      : []

    const opIds = [
      ...prepareOpIds,
      ...backups.map((row) => row.op_id).filter((value) => value != null),
      ...restores
        .flatMap((row) => [row.prepare_op_id, row.apply_op_id])
        .filter((value) => value != null),
    ].map(String)
    if (opIds.length > 0) {
      await client.query(
        `update plane_cell_ops set status='EXPIRED', error=$2
          where id=any($1::text[]) and status='PENDING'`,
        [opIds, MIGRATION_ROLLBACK_SUPERSEDED_ERROR]
      )
    }
    await client.query('commit')
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }

  return {
    backups: backups.map((row) => ({
      volumeId: String(row.volume_id),
      backupId: String(row.id),
      opId: row.op_id == null ? null : String(row.op_id),
    })),
    restores: restores.map((row) => ({
      volumeId: String(row.volume_id),
      restoreId: String(row.id),
      prepareOpId: row.prepare_op_id == null ? null : String(row.prepare_op_id),
      applyOpId: row.apply_op_id == null ? null : String(row.apply_op_id),
    })),
  }
}

interface ReleasedBackupProtectionEvidence {
  volumeId: string
  backupId: string
}

async function releaseMigrationBackupProtection(
  deps: ContainerMigrationTargetExecutorDeps,
  migration: ContainerMigrationRecord,
  reason = 'container-migration-rollback'
): Promise<ReleasedBackupProtectionEvidence[]> {
  const actor = `${DRIVER_ACTOR}:${migration.migrationId}`
  const client = await deps.pool.connect()
  try {
    await client.query('begin')
    // Protection is intentionally tracked on the backup row, not only through
    // the current per-volume migration row: a failed quiesce attempt can be
    // superseded by a later deterministic backup id, and the orphaned earlier
    // backup must not stay protected forever. The actor string is
    // migration-scoped, while operator-requested protection has a different
    // owner and is never matched here.
    const released = await queryRows(
      client,
      `update plane_volume_backups
          set protected=false, protected_at=null, protected_by=null
        where container_id=$1 and protected=true and protected_by=$2
        returning id, volume_id`,
      [migration.containerId, actor]
    )
    for (const row of released) {
      await insertAuditEvent(client, {
        actorKind: 'system',
        actorId: DRIVER_ACTOR,
        teamId: migration.teamId,
        action: 'backup.volume.unprotect',
        resourceKind: 'volume_backup',
        resourceId: String(row.id),
        details: {
          reason,
          migrationId: migration.migrationId,
          volumeId: String(row.volume_id),
        },
      })
    }

    const pending = await queryRows(
      client,
      `select mv.backup_id
         from plane_container_migration_volumes mv
        where mv.migration_id=$1 and mv.backup_protected_by_migration=true
          and mv.backup_id is not null and mv.backup_protection_released_at is null
        order by mv.backup_id
        for update`,
      [migration.migrationId]
    )
    if (pending.length > 0) {
      await client.query(
        `update plane_container_migration_volumes
            set backup_protection_released_at=now(), updated_at=now()
          where migration_id=$1 and backup_id=any($2::text[])`,
        [migration.migrationId, pending.map((row) => String(row.backup_id))]
      )
    }
    await client.query('commit')
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }

  // The audit rows are the durable exactly-once evidence. They include
  // orphaned backups from superseded quiesce attempts even though those ids
  // no longer fit in the one-current-backup-per-volume migration rows.
  const rows = await queryRows(
    deps.pool,
    `select resource_id, details->>'volumeId' as volume_id
       from plane_audit_events
      where action='backup.volume.unprotect'
        and details->>'reason'=$2
        and details->>'migrationId'=$1
      order by resource_id`,
    [migration.migrationId, reason]
  )
  return rows.map((row) => ({
    volumeId: String(row.volume_id),
    backupId: String(row.resource_id),
  }))
}

function rollbackFrozenEvidenceFailure(
  migration: ContainerMigrationRecord,
  evidence: MigrationShadowEvidence
): ContainerMigrationStepResult | null {
  if (evidence.activeDeploymentId === migration.deploymentId) return null
  return conflictResult(
    'MIGRATION_ROLLBACK_ACTIVE_DEPLOYMENT_CHANGED',
    'the frozen deployment is no longer the canonical active deployment',
    {
      frozenDeploymentId: migration.deploymentId,
      activeDeploymentId: evidence.activeDeploymentId,
    }
  )
}

async function executeRollback(
  deps: ContainerMigrationTargetExecutorDeps,
  context: ContainerMigrationStepContext
): Promise<ContainerMigrationStepResult> {
  const migration = context.migration
  const origin = migration.rollbackOriginState
  if (!origin) {
    return failedResult(
      'MIGRATION_ROLLBACK_ORIGIN_MISSING',
      'rolling-back migration has no recorded origin state',
      {},
      { retryable: false }
    )
  }

  const supersededOperations = await supersedeMigrationDataOperations(deps, migration)
  let evidence: MigrationShadowEvidence
  try {
    evidence = await loadFrozenEvidence(deps, migration, { requireTarget: false })
  } catch (error) {
    const failure = evidenceFailure(error)
    if (failure) return failure
    throw error
  }
  const frozenFailure = rollbackFrozenEvidenceFailure(migration, evidence)
  if (frozenFailure) return frozenFailure
  const baseOutput: ContainerMigrationJsonObject = {
    rollbackOriginState: origin,
    sourceRestartMode: 'in-place',
    targetVolumes: 'retained',
    retainedTargetVolumes: evidence.volumes.map((volume) => ({
      volumeId: volume.volumeId,
      volumeName: volume.name,
      mountPath: volume.mountPath,
    })),
    supersededOperations,
  }

  let targetShadow = 'never-deployed'
  let targetEvidence: ContainerMigrationJsonObject = {}
  if (TARGET_SHADOW_ORIGINS.has(origin)) {
    const ensured = await ensureCellPublication(
      deps,
      migration,
      migration.targetCellId,
      `CONTAINER_MIGRATION_ROLLBACK_STOP_TARGET:${context.idempotencyKey}`
    )
    if ('status' in ensured) return ensured
    const publication = ensured
    const entry = migrationShadowContainerInEnvelope(
      publication.envelope,
      migration.containerId,
      migration.teamId
    )
    if (entry) {
      if (publication.ackStatus === 'APPLIED') {
        return failedResult(
          'MIGRATION_ROLLBACK_TARGET_STILL_PRESENT',
          'the applied target publication still carries the migration shadow',
          { publicationRevision: publication.revision },
          {
            publicationCellId: migration.targetCellId,
            publicationRevision: publication.revision,
          }
        )
      }
      return pendingResult(
        { ...baseOutput, waiting: 'target-shadow-removal' },
        migration.targetCellId,
        publication.revision
      )
    }
    if (publication.ackStatus !== 'APPLIED') {
      return pendingResult(
        { ...baseOutput, waiting: 'target-shadow-removal' },
        migration.targetCellId,
        publication.revision
      )
    }
    const targetReportRevision = await containerStatusRevision(deps.pool, migration.targetCellId)
    const targetRuntime = await runtimeForCell(
      deps.pool,
      migration.containerId,
      migration.targetCellId
    )
    if (
      targetReportRevision == null ||
      targetReportRevision < publication.revision ||
      targetRuntime
    ) {
      return pendingResult(
        { ...baseOutput, waiting: 'target-no-running-evidence' },
        migration.targetCellId,
        publication.revision
      )
    }
    targetShadow = 'removed'
    const priorOutput = context.resumption?.output ?? {}
    const priorPublicationRevision = integerField(priorOutput.targetPublicationRevision)
    const priorStatusRevision = integerField(priorOutput.targetStatusRevision)
    targetEvidence =
      priorPublicationRevision === publication.revision &&
      priorOutput.targetPayloadDigest === publication.payloadDigest &&
      priorStatusRevision !== null &&
      priorStatusRevision >= publication.revision
        ? {
            targetPublicationRevision: priorPublicationRevision,
            targetPayloadDigest: publication.payloadDigest,
            targetStatusRevision: priorStatusRevision,
          }
        : {
            targetPublicationRevision: publication.revision,
            targetPayloadDigest: publication.payloadDigest,
            targetStatusRevision: targetReportRevision,
          }
  }

  // Quiescing stops the source and keeps it stopped through data move and
  // target deploy. Compensation must flip the canonical status back before
  // the source publication, or the cell would keep it stopped forever. A
  // LOST source is the explicit exception: its desired document is empty by
  // design, so trying to prove an in-place restart would deadlock rollback
  // forever. Once any target shadow is proved gone, rollback finishes with
  // canonical placement still on the lost cell and leaves its bytes untouched.
  const [sourceCell] = await queryRows(
    deps.pool,
    'select status from plane_cells where cluster_id=$1',
    [migration.sourceCellId]
  )
  const sourceLost = String(sourceCell?.status ?? '') === 'LOST'
  if (!sourceLost && origin !== 'planned') {
    await deps.pool.query(
      `update plane_containers set status='ACTIVE', updated_at=now()
        where container_id=$1 and status='STOPPED'`,
      [migration.containerId]
    )
  }
  if (sourceLost) {
    // Restore-elsewhere admits only an originally ACTIVE container and stops
    // the canonical row only to prevent a returning cell from reviving it
    // beside the in-flight restore. Rollback abandons that restore, so the
    // control-plane intent returns to ACTIVE even though the LOST cell cannot
    // prove runtime evidence; its desired document stays empty until the
    // operator deliberately reactivates it.
    await deps.pool.query(
      `update plane_containers set status='ACTIVE', updated_at=now()
        where container_id=$1 and status='STOPPED'`,
      [migration.containerId]
    )
    const releasedBackupProtections = await releaseMigrationBackupProtection(deps, migration)
    return {
      status: 'DONE',
      output: {
        ...baseOutput,
        ...targetEvidence,
        targetShadow,
        sourceRestartMode: 'lost-source-not-restarted',
        sourceCellStatus: 'LOST',
        releasedBackupProtections,
      },
    }
  }
  const ensuredSource = await ensureCellPublication(
    deps,
    migration,
    migration.sourceCellId,
    `CONTAINER_MIGRATION_ROLLBACK_START_SOURCE:${context.idempotencyKey}`
  )
  if ('status' in ensuredSource) return ensuredSource
  const sourcePublication = ensuredSource
  const sourceOutput: ContainerMigrationJsonObject = {
    ...baseOutput,
    ...targetEvidence,
    targetShadow,
    sourcePublicationRevision: sourcePublication.revision,
    sourcePayloadDigest: sourcePublication.payloadDigest,
  }
  const entry = migrationShadowContainerInEnvelope(
    sourcePublication.envelope,
    migration.containerId,
    migration.teamId
  )
  const entryDeploymentId = String(entry?.deploymentId ?? '')
  if (!entry || entry.stopped === true || entryDeploymentId !== migration.deploymentId) {
    if (sourcePublication.ackStatus === 'APPLIED') {
      return failedResult(
        'MIGRATION_ROLLBACK_SOURCE_MISSING',
        !entry
          ? 'the applied source publication does not carry the container'
          : entry.stopped === true
            ? 'the applied source publication still stops the container'
            : 'the applied source publication does not restore the frozen deployment',
        {
          publicationRevision: sourcePublication.revision,
          frozenDeploymentId: migration.deploymentId,
          publicationDeploymentId: entryDeploymentId || null,
        },
        {
          publicationCellId: migration.sourceCellId,
          publicationRevision: sourcePublication.revision,
        }
      )
    }
    return pendingResult(
      { ...sourceOutput, waiting: 'source-publication' },
      migration.sourceCellId,
      sourcePublication.revision
    )
  }
  if (sourcePublication.ackStatus !== 'APPLIED') {
    return pendingResult(
      { ...sourceOutput, waiting: 'source-publication' },
      migration.sourceCellId,
      sourcePublication.revision
    )
  }
  const sourceReportRevision = await containerStatusRevision(deps.pool, migration.sourceCellId)
  const sourceRuntime = await runtimeForCell(
    deps.pool,
    migration.containerId,
    migration.sourceCellId
  )
  if (
    sourceReportRevision == null ||
    sourceReportRevision < sourcePublication.revision ||
    !sourceRuntime ||
    sourceRuntime.error ||
    sourceRuntime.stopped === true ||
    sourceRuntime.deploymentId !== migration.deploymentId ||
    sourceRuntime.desiredReplicas !== evidence.spec.replicas ||
    sourceRuntime.readyReplicas !== sourceRuntime.desiredReplicas
  ) {
    return pendingResult(
      { ...sourceOutput, waiting: 'source-runtime' },
      migration.sourceCellId,
      sourcePublication.revision
    )
  }
  const releasedBackupProtections = await releaseMigrationBackupProtection(deps, migration)
  return {
    status: 'DONE',
    output: {
      ...sourceOutput,
      releasedBackupProtections,
      sourceDeploymentId: migration.deploymentId,
      sourceRuntime: {
        deploymentId: sourceRuntime.deploymentId,
        desiredReplicas: sourceRuntime.desiredReplicas,
        readyReplicas: sourceRuntime.readyReplicas,
        stopped: sourceRuntime.stopped,
        statusRevision: sourceReportRevision,
      },
    },
    publicationCellId: migration.sourceCellId,
    publicationRevision: sourcePublication.revision,
  }
}

/** Real executors for automatic `awaiting-cutover` confirmation, the
 * `cutover` point of no return and pre-cutover `rolling-back` compensation. */
export function createContainerMigrationCutoverExecutors(
  deps: ContainerMigrationTargetExecutorDeps
): Pick<ContainerMigrationStepExecutors, 'awaiting-cutover' | 'cutover' | 'rolling-back'> {
  return {
    'awaiting-cutover': (context) => executeAwaitingCutover(context),
    cutover: (context) => executeCutover(deps, context),
    'rolling-back': (context) => executeRollback(deps, context),
  }
}
