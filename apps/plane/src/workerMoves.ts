/**
 * Worker moves between cells (#2405): transferability report, persisted
 * make-before-break move state machine, and target/source desired-state
 * publications.
 *
 * The move ledger row is the single serialization point. While it is PENDING
 * or TARGET_APPLIED, the target cell projection includes the worker with cron
 * triggers suppressed; source placement and the edge route index stay on the
 * source cell until the target publication is APPLIED. Cutover then changes
 * `plane_workers.cluster_id` in the same transaction as source removal and
 * target cron activation publications, so routing can never point at a cell
 * that has not acknowledged the worker's desired state.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  OfControlError,
  containerCapabilityNeeds,
  missingCapabilities,
  parseStoredTrafficSplit,
  publicationCoversDesired,
  requiredCapabilities,
  type OfCapabilityNeeds,
  type OfCellCapabilities,
  type OfCellCapabilityKey,
  type OfStoreVersion,
  type SnapshotSigningContext,
} from 'openflare-control'
import { quotaNeeds } from './workerLimits.js'
import { createPlaneCellTx } from './planeCellTx.js'
import { logPlaneEvent } from './observability.js'
import { publishCellInTransaction } from './publish.js'
import { type Row } from './storeRows.js'
import { doClassTransferability } from './workerMoveDoClasses.js'
import { workerMoveD1Context } from './workerMoveD1.js'
import { evaluateCellVersionGate } from './cellVersionGate.js'
import {
  latestPublicationForCell,
  markPublicationExpired,
  publicationByRevision,
  publicationExpired,
  publicationFailureReason,
} from './workerMovePublications.js'
import {
  DO_FAILOVER_READMISSION_REASON,
  WORKER_MOVE_ACTIVE_STATES,
  type PlannedWorkerMovePublication,
  type WorkerMoveBlocker,
  type WorkerMoveRow,
  type WorkerMoveState,
  type WorkerMoveView,
  type WorkerTransferabilityReport,
} from './workerMoveTypes.js'

export * from './workerMoveTypes.js'

type Queryable = Pool | PoolClient

const WORKER_MOVE_DRIVER_ACTOR = 'system:worker-move-driver'

/** 409 with machine-readable blockers in the error envelope. */
export class WorkerMoveBlockedError extends OfControlError {
  readonly blockers: WorkerMoveBlocker[]
  readonly report: WorkerTransferabilityReport

  constructor(report: WorkerTransferabilityReport, message?: string) {
    const codes = [...new Set(report.blockers.map((blocker) => blocker.code))]
    super(
      409,
      message ?? `Worker is not transferable: ${codes.join(', ') || 'blocked'}`,
      'OF_WORKER_MOVE_BLOCKED'
    )
    this.name = 'WorkerMoveBlockedError'
    this.report = report
    this.blockers = report.blockers
  }

  get responseFields(): { blockers: WorkerMoveBlocker[] } {
    return { blockers: this.blockers }
  }
}

export function workerMoveSigningUnavailable(): OfControlError {
  return new OfControlError(
    503,
    'Worker moves require a configured snapshot signing key to publish desired state',
    'OF_WORKER_MOVE_SIGNING_UNAVAILABLE'
  )
}

/** Internal guard against starting a failover-owned move after the failover
 * was settled concurrently (for example by source-cell readmission). */
export class WorkerMoveDoFailoverInactiveError extends Error {
  constructor() {
    super('Durable Object failover is no longer moving')
    this.name = 'WorkerMoveDoFailoverInactiveError'
  }
}

export function workerMoveNotFound(): OfControlError {
  return new OfControlError(404, 'Worker move not found', 'OF_WORKER_MOVE_NOT_FOUND')
}

export function workerMoveIdempotencyConflict(): OfControlError {
  return new OfControlError(
    409,
    'Move id or idempotency key was already used for a different move',
    'OF_WORKER_MOVE_IDEMPOTENCY_CONFLICT'
  )
}

export function workerIdOf(teamId: string, name: string): string {
  return `${teamId}:${name}`
}

export function generateWorkerMoveId(): string {
  return `wmv_${randomUUID()}`
}

export function workerMoveIdForIdempotencyKey(workerId: string, key: string): string {
  return `wmv_${createHash('sha256').update(workerId).update('\0').update(key).digest('hex').slice(0, 32)}`
}

async function queryRows(db: Queryable, sql: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query(sql, params)
  return result.rows as Row[]
}

function dateValue(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value))
}

function isoDateValue(value: unknown): Date | null {
  return value == null ? null : dateValue(value)
}

function parseReport(value: unknown): WorkerTransferabilityReport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as { transferable?: unknown; blockers?: unknown }
  if (!Array.isArray(raw.blockers)) return null
  const blockers = raw.blockers
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .map((entry) => ({
      code: String(entry.code ?? ''),
      ...(typeof entry.binding === 'string' && entry.binding ? { binding: entry.binding } : {}),
      detail: String(entry.detail ?? ''),
    }))
  return { transferable: raw.transferable === true, blockers }
}

function parseMoveRow(row: Row): WorkerMoveRow {
  return {
    moveId: String(row.move_id),
    workerId: String(row.worker_id),
    teamId: String(row.team_id),
    workerName: String(row.worker_name),
    sourceCellId: String(row.source_cell_id),
    targetCellId: String(row.target_cell_id),
    state: String(row.state) as WorkerMoveState,
    reason: row.reason == null ? null : String(row.reason),
    idempotencyKey: row.idempotency_key == null ? null : String(row.idempotency_key),
    targetPublicationRevision:
      row.target_publication_revision == null ? null : Number(row.target_publication_revision),
    sourcePublicationRevision:
      row.source_publication_revision == null ? null : Number(row.source_publication_revision),
    actorKind: row.actor_kind == null ? null : String(row.actor_kind),
    actorId: row.actor_id == null ? null : String(row.actor_id),
    report: parseReport(row.report),
    doFailoverId: row.do_failover_id == null ? null : String(row.do_failover_id),
    createdAt: dateValue(row.created_at),
    updatedAt: dateValue(row.updated_at),
    finishedAt: isoDateValue(row.finished_at),
  }
}

export function mapWorkerMove(row: WorkerMoveRow): WorkerMoveView {
  return {
    moveId: row.moveId,
    state: row.state,
    sourceCellId: row.sourceCellId,
    targetCellId: row.targetCellId,
    reason: row.reason,
  }
}

export async function getWorkerMoveRow(
  db: Queryable,
  moveId: string
): Promise<WorkerMoveRow | null> {
  const [row] = await queryRows(db, 'select * from plane_worker_moves where move_id=$1', [moveId])
  return row ? parseMoveRow(row) : null
}

export async function readWorkerMove(
  db: Queryable,
  moveId: string
): Promise<WorkerMoveView | null> {
  const row = await getWorkerMoveRow(db, moveId)
  return row ? mapWorkerMove(row) : null
}

export async function loadWorkerForMove(
  db: Queryable,
  input: { sourceCellId: string; teamId: string; name: string }
): Promise<Row | null> {
  const [row] = await queryRows(db, 'select * from plane_workers where id=$1 and cluster_id=$2', [
    workerIdOf(input.teamId, input.name),
    input.sourceCellId,
  ])
  return row ?? null
}

export function plannedWorkerMovePublications(
  moveId: string,
  sourceCellId: string,
  targetCellId: string
): PlannedWorkerMovePublication[] {
  return [
    {
      phase: 'TARGET_OVERLAP',
      cellId: targetCellId,
      cause: `WORKER_MOVE_TARGET:${moveId}`,
      includesWorker: true,
      cronsEnabled: false,
    },
    {
      phase: 'SOURCE_REMOVAL',
      cellId: sourceCellId,
      cause: `WORKER_MOVE_SOURCE:${moveId}`,
      includesWorker: false,
      cronsEnabled: false,
    },
    {
      phase: 'TARGET_CUTOVER',
      cellId: targetCellId,
      cause: `WORKER_MOVE_CUTOVER:${moveId}`,
      includesWorker: true,
      cronsEnabled: true,
    },
  ]
}

function versionRequiredCapabilities(
  version: OfStoreVersion,
  workflowRows: readonly Row[],
  hasTrafficSplit: boolean
): Set<OfCellCapabilityKey> {
  const bindings = Array.isArray(version.bindings) ? version.bindings : []
  const queueConsumers = Array.isArray(version.queueConsumers) ? version.queueConsumers : []
  const tailConsumers = Array.isArray(version.tailConsumers) ? version.tailConsumers : []
  const streamingTailConsumers = Array.isArray(version.streamingTailConsumers)
    ? version.streamingTailConsumers
    : []
  const needs: OfCapabilityNeeds = {
    cronCount: Array.isArray(version.crons) ? version.crons.length : 0,
    bindingTypes: bindings
      .map((binding) => (typeof binding?.type === 'string' ? binding.type : ''))
      .filter((type) => type.length > 0),
    queueConsumerCount: queueConsumers.length,
    workflowCount: workflowRows.length,
    crossWorkerWorkflowCount: workflowRows.filter((row) => row.service_worker_id != null).length,
    workflowQueueAdmissionDeclared: workflowRows.some(
      (row) => row.admission_mode != null || row.queue_depth_limit != null
    ),
    serviceEntrypointCount: bindings.filter(
      (binding) => binding.type === 'SERVICE' && typeof binding.entrypoint === 'string'
    ).length,
    servicePropsCount: bindings.filter(
      (binding) => binding.type === 'SERVICE' && binding.props != null
    ).length,
    queueDeliveryDelayCount: bindings.filter(
      (binding) => binding.type === 'QUEUE' && typeof binding.deliveryDelaySeconds === 'number'
    ).length,
    workerLoaderCount: bindings.filter((binding) => binding.type === 'WORKER_LOADER').length,
    ...quotaNeeds(version.quotas),
    tailConsumerCount: tailConsumers.length,
    streamingTailConsumerCount: streamingTailConsumers.length,
    observabilityDeclared: version.observability != null,
    cacheDeclared: version.cache?.enabled === true,
    ...containerCapabilityNeeds(version.containers),
    versionMetadata: version.versionMetadata != null,
  }
  const caps = new Set<OfCellCapabilityKey>(requiredCapabilities(needs))
  if (
    version.jsonVars &&
    typeof version.jsonVars === 'object' &&
    Object.keys(version.jsonVars).length > 0
  ) {
    caps.add('jsonBindings')
  }
  if (hasTrafficSplit) caps.add('versionTrafficSplits')
  return caps
}

export async function computeWorkerTransferability(
  db: Queryable,
  input: {
    worker: Row
    targetCellId?: string | null
    excludeMoveId?: string
    /** Durable Object failover: see `doClassTransferability`. */
    allowDoClasses?: boolean
  }
): Promise<WorkerTransferabilityReport> {
  const worker = input.worker
  const workerId = String(worker.id)
  const teamId = String(worker.team_id)
  const sourceCellId = String(worker.cluster_id)
  const workerName = String(worker.name)
  const blockerMap = new Map<string, WorkerMoveBlocker>()
  const addBlocker = (code: string, detail: string, binding?: string): void => {
    const entry: WorkerMoveBlocker = {
      code,
      ...(binding ? { binding } : {}),
      detail,
    }
    const key = `${code}\0${binding ?? ''}\0${detail}`
    if (!blockerMap.has(key)) blockerMap.set(key, entry)
  }
  const d1Move = await workerMoveD1Context(db, sourceCellId, input.targetCellId)

  if (String(worker.status) !== 'ACTIVE') {
    addBlocker('WORKER_NOT_ACTIVE', `Worker status is ${String(worker.status)}, not ACTIVE`)
  }
  if (String(worker.runtime ?? 'OF') !== 'OF') {
    addBlocker(
      'WORKER_RUNTIME_UNSUPPORTED',
      `Worker runtime ${String(worker.runtime)} is not projected as an OF runtime`
    )
  }
  const activeVersionId = worker.active_version_id == null ? null : String(worker.active_version_id)
  if (!activeVersionId) {
    addBlocker('NO_ACTIVE_VERSION', 'Worker has no active version')
  }

  const activeMoves = await queryRows(
    db,
    `select move_id,state from plane_worker_moves
      where worker_id=$1 and state in ('PENDING','TARGET_APPLIED')
      order by created_at,move_id`,
    [workerId]
  )
  for (const move of activeMoves) {
    if (input.excludeMoveId && String(move.move_id) === input.excludeMoveId) continue
    addBlocker(
      'MOVE_IN_PROGRESS',
      `Worker already has active move ${String(move.move_id)} (${String(move.state)})`
    )
  }

  const workflowRows = await queryRows(
    db,
    `select name,binding,class_name,service_worker_id,admission_mode,queue_depth_limit
       from plane_workflows where worker_id=$1 order by name`,
    [workerId]
  )
  if (workflowRows.length > 0) {
    addBlocker(
      'WORKFLOW_CELL_LOCAL',
      `Worker has cell-local workflow declarations: ${workflowRows
        .map((row) => String(row.name))
        .join(', ')}`
    )
  }

  const doCheck = await doClassTransferability(db, workerId, input.allowDoClasses === true)
  for (const detail of doCheck.blockers) addBlocker('DO_CELL_LOCAL', detail)

  // Git bindings and their deployment history are keyed by
  // (team_id, cell_id, worker_name) with a non-updatable foreign key to
  // plane_workers(team_id, cluster_id, name): cutover cannot change the
  // Worker's placement while any such row exists, so fail closed here
  // instead of letting the cutover transaction roll back forever.
  const [gitRepository] = await queryRows(
    db,
    `select binding_id from plane_git_repositories
      where worker_id=$1 order by binding_id limit 1`,
    [workerId]
  )
  if (gitRepository) {
    addBlocker(
      'GIT_BINDING_CELL_LOCAL',
      `Worker has a cell-scoped Git repository binding ${String(gitRepository.binding_id)}`
    )
  }
  const [gitDeployments] = await queryRows(
    db,
    'select count(*)::int as n from plane_git_deployments where worker_id=$1',
    [workerId]
  )
  if (Number(gitDeployments?.n ?? 0) > 0) {
    addBlocker(
      'GIT_BINDING_CELL_LOCAL',
      `Worker has ${Number(gitDeployments?.n)} cell-scoped Git deployment record(s)`
    )
  }
  // Live previews pin the base Worker and the preview Worker to the cell the
  // preview row names; their teardown and routing read that cell id.
  const livePreviews = await queryRows(
    db,
    `select 'git' as kind, preview_id from plane_git_previews
      where (base_worker_id=$1 or worker_id=$1)
        and status not in ('CLOSED','EXPIRED','DELETED','ORPHANED')
     union all
     select 'version' as kind, preview_id from plane_version_previews
      where (base_worker_id=$1 or preview_worker_id=$1)
        and status in ('ACTIVE','TEARDOWN_PENDING')
     order by kind, preview_id`,
    [workerId]
  )
  for (const preview of livePreviews) {
    addBlocker(
      'PREVIEW_CELL_LOCAL',
      `Worker is part of live ${String(preview.kind)} preview ${String(preview.preview_id)}`
    )
  }

  const inboundDependencies = await queryRows(
    db,
    `select source_id,kind,binding,entrypoint from plane_worker_dependencies
      where cell_id=$1 and target_id=$2 and source_id<>$2
      order by source_id,kind,binding`,
    [sourceCellId, workerId]
  )
  for (const dependency of inboundDependencies) {
    addBlocker(
      'CROSS_WORKER_DEPENDENCY_CELL_LOCAL',
      `${String(dependency.kind)} dependency from Worker ${String(dependency.source_id)}` +
        (dependency.binding == null ? '' : ` binding ${String(dependency.binding)}`) +
        ' stays on the source cell'
    )
  }
  const tailReferrers = await queryRows(
    db,
    `select w.id as source_id
       from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.cluster_id=$1 and w.id<>$2
        and (
          coalesce(v.row->'tailConsumers','[]'::jsonb) @> to_jsonb($2::text)
          or coalesce(v.row->'streamingTailConsumers','[]'::jsonb) @> to_jsonb($2::text)
        )
      order by w.id`,
    [sourceCellId, workerId]
  )
  for (const referrer of tailReferrers) {
    addBlocker(
      'CROSS_WORKER_DEPENDENCY_CELL_LOCAL',
      `Tail Worker from Worker ${String(referrer.source_id)} stays on the source cell`
    )
  }

  const split = parseStoredTrafficSplit(worker.traffic_split)
  const hasTrafficSplit = split !== null
  const versionIds = new Set<string>()
  if (activeVersionId) versionIds.add(activeVersionId)
  if (split) for (const entry of split) versionIds.add(entry.versionId)
  const sortedVersionIds = [...versionIds].sort()
  const requiredCapabilitiesForMove = new Set<OfCellCapabilityKey>()

  if (sortedVersionIds.length > 0) {
    const versionRows = await queryRows(
      db,
      `select version_id,row from plane_versions
        where worker_id=$1 and version_id = any($2::text[])
        order by version_id`,
      [workerId, sortedVersionIds]
    )
    const versionById = new Map(
      versionRows.map((row) => [String(row.version_id), row.row as OfStoreVersion])
    )
    for (const versionId of sortedVersionIds) {
      if (!versionById.has(versionId)) {
        addBlocker('VERSION_MISSING', `Active or split version ${versionId} is missing`)
      }
    }
    for (const versionId of sortedVersionIds) {
      const version = versionById.get(versionId)
      if (!version) continue
      for (const cap of versionRequiredCapabilities(version, workflowRows, hasTrafficSplit)) {
        requiredCapabilitiesForMove.add(cap)
      }
      const bindings = Array.isArray(version.bindings) ? version.bindings : []
      for (const binding of bindings) {
        if (!binding || typeof binding !== 'object') continue
        const bindingName = typeof binding.name === 'string' ? binding.name : undefined
        const type = typeof binding.type === 'string' ? binding.type : ''
        const resourceId = typeof binding.resourceId === 'string' ? binding.resourceId : ''
        switch (type) {
          case 'VAR':
          case 'SECRET':
          case 'ASSETS':
          case 'FLAGSHIP':
          case 'SECRETS_STORE':
          case 'MTLS_CERTIFICATE':
          case 'RATELIMIT':
          case 'WORKER_LOADER':
          case 'UNSAFE_EVAL':
          case 'SEND_EMAIL':
          case 'IMAGES':
          case 'BROWSER':
          case 'AI':
            break
          case 'KV':
            addBlocker(
              'KV_CELL_LOCAL',
              `KV binding ${bindingName ?? ''} references cell-local namespace ${resourceId}`,
              bindingName
            )
            break
          case 'D1':
            if (!(await d1Move.databaseOnTarget(resourceId))) {
              addBlocker(
                'D1_CELL_LOCAL',
                `D1 binding ${bindingName ?? ''} references cell-local database ${resourceId}`,
                bindingName
              )
            }
            break
          case 'R2':
            addBlocker(
              'R2_CELL_LOCAL',
              `R2 binding ${bindingName ?? ''} references cell-local bucket ${resourceId}`,
              bindingName
            )
            break
          case 'QUEUE':
            addBlocker(
              'QUEUE_CELL_LOCAL',
              `Queue binding ${bindingName ?? ''} references cell-local queue ${resourceId}`,
              bindingName
            )
            break
          case 'DO':
            if (doCheck.movableClassIds.has(resourceId)) break
            addBlocker(
              'DO_CELL_LOCAL',
              `Durable Object binding ${bindingName ?? ''} references cell-local class ${resourceId}`,
              bindingName
            )
            break
          case 'CONTAINER_SERVICE':
            addBlocker(
              'CONTAINER_CELL_LOCAL',
              `Container service binding ${bindingName ?? ''} references cell-local container ${resourceId}`,
              bindingName
            )
            break
          case 'SERVICE': {
            const containerName = resourceId.startsWith(`${teamId}:`)
              ? resourceId.slice(teamId.length + 1)
              : null
            const [container] = containerName
              ? await queryRows(
                  db,
                  `select container_id from plane_containers
                    where team_id=$1 and cluster_id=$2 and name=$3 and deleted_at is null
                    limit 1`,
                  [teamId, sourceCellId, containerName]
                )
              : []
            if (container) {
              addBlocker(
                'CONTAINER_CELL_LOCAL',
                `Service binding ${bindingName ?? ''} references cell-local container ${resourceId}`,
                bindingName
              )
              const [volume] = await queryRows(
                db,
                `select 1 from plane_container_volumes
                  where container_id=$1 and deleted_at is null limit 1`,
                [String(container.container_id)]
              )
              if (volume) {
                addBlocker(
                  'VOLUME_CELL_LOCAL',
                  `Service binding ${bindingName ?? ''} references container ${resourceId} with cell-local volumes`,
                  bindingName
                )
              }
            } else {
              addBlocker(
                'SERVICE_CELL_LOCAL',
                `Service binding ${bindingName ?? ''} references same-cell Worker ${resourceId}`,
                bindingName
              )
            }
            break
          }
          case 'K2':
            addBlocker(
              'K2_CELL_LOCAL',
              `K2 binding ${bindingName ?? ''} references cell-local stream ${resourceId}`,
              bindingName
            )
            break
          case 'PG':
            addBlocker(
              'PG_CELL_LOCAL',
              `PostgreSQL binding ${bindingName ?? ''} references cell-local tenant ${resourceId}`,
              bindingName
            )
            break
          case 'HYPERDRIVE':
            addBlocker(
              'HYPERDRIVE_CELL_LOCAL',
              `Hyperdrive binding ${bindingName ?? ''} references cell-local resource ${resourceId}`,
              bindingName
            )
            break
          case 'VECTORIZE':
            addBlocker(
              'VECTORIZE_CELL_LOCAL',
              `Vectorize binding ${bindingName ?? ''} references cell-local index ${resourceId}`,
              bindingName
            )
            break
          case 'ANALYTICS_ENGINE':
            addBlocker(
              'ANALYTICS_ENGINE_CELL_LOCAL',
              `Analytics Engine binding ${bindingName ?? ''} references cell-local dataset ${resourceId}`,
              bindingName
            )
            break
          default:
            addBlocker(
              'UNKNOWN_BINDING_CELL_LOCAL',
              `Binding ${bindingName ?? '(unnamed)'} has unsupported binding type ${type || '(missing)'}`,
              bindingName
            )
        }
      }

      const queueConsumers = Array.isArray(version.queueConsumers) ? version.queueConsumers : []
      for (const consumer of queueConsumers) {
        if (!consumer || typeof consumer !== 'object') continue
        addBlocker(
          'QUEUE_CELL_LOCAL',
          `Queue consumer ${String(consumer.queueName ?? consumer.queueId ?? '(unknown)')} is cell-local`
        )
      }
      const tailConsumers = Array.isArray(version.tailConsumers) ? version.tailConsumers : []
      for (const consumer of tailConsumers) {
        addBlocker(
          'TAIL_CONSUMER_CELL_LOCAL',
          `Tail consumer ${String(consumer)} is a same-cell Worker reference`
        )
      }
      const streamingTailConsumers = Array.isArray(version.streamingTailConsumers)
        ? version.streamingTailConsumers
        : []
      for (const consumer of streamingTailConsumers) {
        addBlocker(
          'TAIL_CONSUMER_CELL_LOCAL',
          `Streaming tail consumer ${String(consumer)} is a same-cell Worker reference`
        )
      }
      const containers = Array.isArray(version.containers) ? version.containers : []
      if (containers.length > 0) {
        const names = containers
          .map((container) =>
            container && typeof container === 'object' && typeof container.className === 'string'
              ? container.className
              : 'unnamed'
          )
          .join(', ')
        addBlocker(
          'CONTAINER_CELL_LOCAL',
          `Version ${versionId} declares cell-local container classes: ${names}`
        )
      }
      const rawVersion = version as unknown as Record<string, unknown>
      if (Array.isArray(rawVersion.volumes) && rawVersion.volumes.length > 0) {
        addBlocker('VOLUME_CELL_LOCAL', `Version ${versionId} declares cell-local volumes`)
      }
      if (
        !input.allowDoClasses &&
        Array.isArray(rawVersion.durableObjectClasses) &&
        rawVersion.durableObjectClasses.length > 0
      ) {
        addBlocker(
          'DO_CELL_LOCAL',
          `Version ${versionId} declares cell-local Durable Object classes`
        )
      }
    }
  }

  if (input.targetCellId !== undefined && input.targetCellId !== null) {
    const targetCellId = input.targetCellId
    if (targetCellId === sourceCellId) {
      addBlocker(
        'TARGET_SAME_CELL',
        `Target cell ${targetCellId} is already the Worker's source cell`
      )
    } else {
      const [targetCell] = await queryRows(
        db,
        'select status,capabilities from plane_cells where cell_id=$1',
        [targetCellId]
      )
      const targetStatus = targetCell ? String(targetCell.status ?? 'ACTIVE') : null
      if (!targetCell || targetStatus !== 'ACTIVE') {
        addBlocker(
          'TARGET_NOT_ACTIVE',
          targetCell
            ? `Target cell ${targetCellId} status is ${targetStatus}`
            : `Target cell ${targetCellId} does not exist`
        )
      }
      const [taken] = await queryRows(
        db,
        `select id from plane_workers
          where team_id=$1 and name=$2 and cluster_id=$3 and id<>$4
          limit 1`,
        [teamId, workerName, targetCellId, workerId]
      )
      if (taken) {
        addBlocker(
          'NAME_TAKEN',
          `Worker ${teamId}:${workerName} already exists in target cell ${targetCellId}`
        )
      }
      if (targetCell && targetStatus === 'ACTIVE') {
        const caps = (targetCell.capabilities as OfCellCapabilities | null) ?? null
        const versionGate = evaluateCellVersionGate(caps)
        if (!versionGate.allowed) {
          addBlocker(
            'TARGET_VERSION_SKEW',
            versionGate.reason ?? `Target cell ${targetCellId} is outside the version-skew window`
          )
        }
        const sortedRequired = [...requiredCapabilitiesForMove].sort() as OfCellCapabilityKey[]
        for (const capability of missingCapabilities(sortedRequired, caps)) {
          addBlocker(
            'TARGET_CAPABILITY_MISSING',
            `Target cell ${targetCellId} lacks required capability: ${capability}`
          )
        }
      }
    }
  }

  const blockers = [...blockerMap.values()].sort((left, right) => {
    const byCode = left.code.localeCompare(right.code)
    if (byCode !== 0) return byCode
    const byBinding = (left.binding ?? '').localeCompare(right.binding ?? '')
    if (byBinding !== 0) return byBinding
    return left.detail.localeCompare(right.detail)
  })
  return { transferable: blockers.length === 0, blockers }
}

export interface CreateWorkerMoveInput {
  sourceCellId: string
  targetCellId: string
  teamId: string
  name: string
  moveId: string
  idempotencyKey?: string | null
  actor: { kind: string; id: string }
  /** Durable Object failover run that owns this move; lets the Worker's own
   * classes move (see `doClassTransferability`). */
  doFailoverId?: string | null
  /** Runs inside the creation transaction after the move row and target
   * publication exist, so the handler can write audit atomically. */
  onCreated?: (
    client: PoolClient,
    move: WorkerMoveRow,
    report: WorkerTransferabilityReport
  ) => Promise<void>
}

export interface CreateWorkerMoveResult {
  created: boolean
  move: WorkerMoveView
}

type MoveMatchKeys = 'sourceCellId' | 'targetCellId' | 'teamId' | 'name' | 'doFailoverId'

function existingMoveMatches(
  existing: WorkerMoveRow,
  input: Pick<CreateWorkerMoveInput, MoveMatchKeys>
): boolean {
  return (
    existing.workerId === workerIdOf(input.teamId, input.name) &&
    existing.sourceCellId === input.sourceCellId &&
    existing.targetCellId === input.targetCellId &&
    existing.doFailoverId === (input.doFailoverId ?? null)
  )
}

async function findExistingMove(
  db: Queryable,
  input: Pick<CreateWorkerMoveInput, MoveMatchKeys | 'moveId' | 'idempotencyKey'>
): Promise<WorkerMoveView | null> {
  const byId = await getWorkerMoveRow(db, input.moveId)
  if (byId) {
    if (!existingMoveMatches(byId, input)) throw workerMoveIdempotencyConflict()
    return mapWorkerMove(byId)
  }
  if (input.idempotencyKey) {
    const [row] = await queryRows(
      db,
      'select * from plane_worker_moves where worker_id=$1 and idempotency_key=$2',
      [workerIdOf(input.teamId, input.name), input.idempotencyKey]
    )
    if (row) {
      const existing = parseMoveRow(row)
      if (!existingMoveMatches(existing, input)) throw workerMoveIdempotencyConflict()
      return mapWorkerMove(existing)
    }
  }
  return null
}

async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const value = await fn(client)
    await client.query('commit')
    return value
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

export async function startWorkerMove(
  deps: { pool: Pool; signing?: SnapshotSigningContext | null },
  input: CreateWorkerMoveInput
): Promise<CreateWorkerMoveResult> {
  const existing = await findExistingMove(deps.pool, input)
  if (existing) return { created: false, move: existing }
  if (!deps.signing) throw workerMoveSigningUnavailable()
  const workerId = workerIdOf(input.teamId, input.name)

  try {
    return await withTransaction(deps.pool, async (client) => {
      // Ensure the source cell exists for its publication at cutover; the
      // target must already exist and report ACTIVE (checked in the report).
      await client.query(
        'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
        [input.sourceCellId]
      )
      const cellIds = [...new Set([input.sourceCellId, input.targetCellId])].sort()
      await client.query(
        `select 1 from plane_cells where cell_id = any($1::text[]) order by cell_id for update`,
        [cellIds]
      )

      const raced = await findExistingMove(client, input)
      if (raced) return { created: false, move: raced }

      if (input.doFailoverId != null) {
        const failoverGuard = await client.query(
          `select d.state,
                  (c.status='LOST' and d.source_lost_generation is not null and
                   c.lost_generation=d.source_lost_generation) as loss_current
             from plane_do_failovers d
             join plane_cells c on c.cell_id=d.source_cell_id
            where d.failover_id=$1 and d.worker_id=$2 and d.source_cell_id=$3 and d.target_cell_id=$4
            for update of d`,
          [input.doFailoverId, workerId, input.sourceCellId, input.targetCellId]
        )
        const guard = failoverGuard.rows[0] as
          { state?: unknown; loss_current?: unknown } | undefined
        if (!guard || guard.state !== 'MOVING' || guard.loss_current !== true) {
          throw new WorkerMoveDoFailoverInactiveError()
        }
      }

      const workerResult = await client.query(
        'select * from plane_workers where id=$1 and cluster_id=$2 for update',
        [workerId, input.sourceCellId]
      )
      const worker = workerResult.rows[0] as Row | undefined
      if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')

      const report = await computeWorkerTransferability(client, {
        worker,
        targetCellId: input.targetCellId,
        allowDoClasses: input.doFailoverId != null,
      })
      if (report.blockers.length > 0) throw new WorkerMoveBlockedError(report)

      await client.query(
        `insert into plane_worker_moves
           (move_id, worker_id, team_id, worker_name, source_cell_id, target_cell_id,
            state, idempotency_key, actor_kind, actor_id, report, do_failover_id)
         values ($1,$2,$3,$4,$5,$6,'PENDING',$7,$8,$9,$10::jsonb,$11)`,
        [
          input.moveId,
          workerId,
          input.teamId,
          input.name,
          input.sourceCellId,
          input.targetCellId,
          input.idempotencyKey ?? null,
          input.actor.kind,
          input.actor.id,
          JSON.stringify(report),
          input.doFailoverId ?? null,
        ]
      )

      const revision = await publishCellInTransaction(
        createPlaneCellTx(client, input.targetCellId),
        {
          cellId: input.targetCellId,
          signing: deps.signing!,
          cause: `WORKER_MOVE_TARGET:${input.moveId}`,
          workerId,
          versionId:
            worker.active_version_id == null ? undefined : String(worker.active_version_id),
          requestTeamId: input.teamId,
          publishedById: `${input.actor.kind}:${input.actor.id}`,
        }
      )
      const updated = await client.query(
        `update plane_worker_moves
            set target_publication_revision=$2, updated_at=now()
          where move_id=$1 returning *`,
        [input.moveId, revision]
      )
      const move = parseMoveRow(updated.rows[0] as Row)
      await input.onCreated?.(client, move, report)
      return { created: true, move: mapWorkerMove(move) }
    })
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === '23505') {
      const raced = await findExistingMove(deps.pool, input)
      if (raced) return { created: false, move: raced }
    }
    throw error
  }
}

/**
 * Fail an active move and, in the same transaction, publish a cleanup revision
 * to the target cell. While the move was active the target projection carried
 * the Worker (cron-suppressed); once the row is FAILED the projection no longer
 * includes it, so the abort revision removes that replica instead of leaving it
 * until an unrelated publish. Without a signing context the failure is
 * deferred (the move is returned unchanged) so a caller or sweep that can sign
 * performs both steps atomically; a vanished target cell needs no cleanup.
 */
async function markMoveFailed(
  client: PoolClient,
  context: LockedMoveContext,
  signing: SnapshotSigningContext | null | undefined,
  reason: string
): Promise<WorkerMoveRow> {
  const move = context.move
  const targetCellExists = context.cells.has(move.targetCellId)
  if (targetCellExists && !signing) return move
  const clean = reason.replace(/\s+/g, ' ').trim().slice(0, 1024)
  const updated = await client.query(
    `update plane_worker_moves
        set state='FAILED', reason=$2, finished_at=now(), updated_at=now()
      where move_id=$1 returning *`,
    [move.moveId, clean]
  )
  if (targetCellExists && signing) {
    await publishCellInTransaction(createPlaneCellTx(client, move.targetCellId), {
      cellId: move.targetCellId,
      signing,
      cause: `WORKER_MOVE_ABORT:${move.moveId}`,
      publishedById: WORKER_MOVE_DRIVER_ACTOR,
    })
  }
  return parseMoveRow(updated.rows[0] as Row)
}

interface LockedMoveContext {
  move: WorkerMoveRow
  worker: Row | null
  cells: Map<string, Row>
  /** Failover-owned moves are valid only inside the loss declaration their
   * run captured. Ordinary moves do not use this gate and keep it true. */
  doFailoverLossCurrent: boolean
}

async function lockMoveContext(
  client: PoolClient,
  moveId: string
): Promise<LockedMoveContext | null> {
  const initial = await getWorkerMoveRow(client, moveId)
  if (!initial) return null
  const cellIds = [...new Set([initial.sourceCellId, initial.targetCellId])].sort()
  const cellRows = await queryRows(
    client,
    `select cell_id,cluster_id,status,capabilities,lost_generation
       from plane_cells where cluster_id = any($1::text[])
      order by cluster_id for update`,
    [cellIds]
  )
  const cells = new Map<string, Row>()
  for (const row of cellRows) cells.set(String(row.cluster_id), row)
  let doFailoverLossCurrent = true
  if (initial.doFailoverId != null) {
    // Lock the failover after the cells and before the move, the same order
    // readmission uses, then evaluate the declaration generation while all
    // three rows are held.
    const [failoverRow] = await queryRows(
      client,
      'select state, source_lost_generation from plane_do_failovers where failover_id=$1 for update',
      [initial.doFailoverId]
    )
    const source = cells.get(initial.sourceCellId)
    doFailoverLossCurrent =
      failoverRow !== undefined &&
      (failoverRow.state === 'MOVING' || failoverRow.state === 'FENCING') &&
      source !== undefined &&
      source.status === 'LOST' &&
      failoverRow.source_lost_generation != null &&
      String(failoverRow.source_lost_generation) === String(source.lost_generation)
  }
  const [workerRow] = await queryRows(
    client,
    'select * from plane_workers where id=$1 for update',
    [initial.workerId]
  )
  const [moveRow] = await queryRows(
    client,
    'select * from plane_worker_moves where move_id=$1 for update',
    [moveId]
  )
  if (!moveRow) return null
  return {
    move: parseMoveRow(moveRow),
    worker: workerRow ?? null,
    cells,
    doFailoverLossCurrent,
  }
}

async function publishMoveTargetRevision(
  client: PoolClient,
  move: WorkerMoveRow,
  worker: Row,
  causePrefix: 'WORKER_MOVE_TARGET',
  signing: SnapshotSigningContext,
  publishedById: string
): Promise<number> {
  return publishCellInTransaction(createPlaneCellTx(client, move.targetCellId), {
    cellId: move.targetCellId,
    signing,
    cause: `${causePrefix}:${move.moveId}`,
    workerId: move.workerId,
    versionId: worker.active_version_id == null ? undefined : String(worker.active_version_id),
    requestTeamId: move.teamId,
    publishedById,
  })
}

async function reconcilePendingStep(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  moveId: string,
  now: Date
): Promise<WorkerMoveRow | null> {
  return withTransaction(pool, async (client) => {
    const context = await lockMoveContext(client, moveId)
    if (!context) return null
    const move = context.move
    if (move.state !== 'PENDING') return move
    if (move.doFailoverId != null && !context.doFailoverLossCurrent) {
      return markMoveFailed(client, context, signing, DO_FAILOVER_READMISSION_REASON)
    }
    const worker = context.worker
    if (!worker || String(worker.id) !== move.workerId) {
      return markMoveFailed(client, context, signing, 'Worker no longer exists in the source cell')
    }
    if (String(worker.cluster_id) !== move.sourceCellId) {
      return markMoveFailed(
        client,
        context,
        signing,
        `Worker placement changed to ${String(worker.cluster_id)} before cutover`
      )
    }
    const targetCell = context.cells.get(move.targetCellId)
    if (!targetCell) {
      return markMoveFailed(
        client,
        context,
        signing,
        `Target cell ${move.targetCellId} no longer exists`
      )
    }
    const versionGate = evaluateCellVersionGate(
      (targetCell.capabilities as OfCellCapabilities | null) ?? null
    )
    if (!versionGate.allowed) {
      return markMoveFailed(
        client,
        context,
        signing,
        `Worker is no longer transferable: TARGET_VERSION_SKEW`
      )
    }

    const stored =
      move.targetPublicationRevision == null
        ? null
        : await publicationByRevision(client, move.targetCellId, move.targetPublicationRevision)
    if (!stored) {
      return markMoveFailed(
        client,
        context,
        signing,
        `Target publication revision ${String(move.targetPublicationRevision)} is missing`
      )
    }
    if (stored.ackStatus === 'REJECTED' || stored.ackStatus === 'EXPIRED') {
      return markMoveFailed(
        client,
        context,
        signing,
        publicationFailureReason(stored, move.targetCellId, now) ??
          `Target publication revision ${stored.revision} failed`
      )
    }

    const latest = await latestPublicationForCell(client, move.targetCellId)
    if (!latest) {
      return markMoveFailed(
        client,
        context,
        signing,
        `Target cell ${move.targetCellId} has no publication`
      )
    }
    if (latest.ackStatus === 'REJECTED' || latest.ackStatus === 'EXPIRED') {
      return markMoveFailed(
        client,
        context,
        signing,
        publicationFailureReason(latest, move.targetCellId, now) ??
          `Target publication revision ${latest.revision} failed`
      )
    }

    if (latest.ackStatus === 'APPLIED') {
      const covers = await publicationCoversDesired(
        createPlaneCellTx(client, move.targetCellId),
        latest,
        now
      )
      if (covers) {
        const updated = await client.query(
          `update plane_worker_moves
              set state='TARGET_APPLIED', target_publication_revision=$2, updated_at=now()
            where move_id=$1 returning *`,
          [moveId, latest.revision]
        )
        return parseMoveRow(updated.rows[0] as Row)
      }
      if (!signing) return move
      const revision = await publishMoveTargetRevision(
        client,
        move,
        worker,
        'WORKER_MOVE_TARGET',
        signing,
        WORKER_MOVE_DRIVER_ACTOR
      )
      const updated = await client.query(
        `update plane_worker_moves
            set target_publication_revision=$2, updated_at=now()
          where move_id=$1 returning *`,
        [moveId, revision]
      )
      return parseMoveRow(updated.rows[0] as Row)
    }

    if (publicationExpired(latest, now)) {
      await markPublicationExpired(client, latest)
      return markMoveFailed(
        client,
        context,
        signing,
        publicationFailureReason(latest, move.targetCellId, now) ??
          `Target publication revision ${latest.revision} expired`
      )
    }
    if (stored.revision === latest.revision) return move
    const tracked = await client.query(
      `update plane_worker_moves
          set target_publication_revision=$2, updated_at=now()
        where move_id=$1 returning *`,
      [moveId, latest.revision]
    )
    return parseMoveRow(tracked.rows[0] as Row)
  })
}

async function reconcileTargetAppliedStep(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  moveId: string,
  now: Date
): Promise<WorkerMoveRow | null> {
  return withTransaction(pool, async (client) => {
    const context = await lockMoveContext(client, moveId)
    if (!context) return null
    const move = context.move
    if (move.state !== 'TARGET_APPLIED') return move
    if (move.doFailoverId != null && !context.doFailoverLossCurrent) {
      return markMoveFailed(client, context, signing, DO_FAILOVER_READMISSION_REASON)
    }
    const worker = context.worker
    if (!worker || String(worker.id) !== move.workerId) {
      return markMoveFailed(client, context, signing, 'Worker no longer exists in the source cell')
    }
    const currentClusterId = String(worker.cluster_id)
    if (currentClusterId !== move.sourceCellId && currentClusterId !== move.targetCellId) {
      return markMoveFailed(
        client,
        context,
        signing,
        `Worker placement changed to ${currentClusterId} before cutover`
      )
    }
    const targetCell = context.cells.get(move.targetCellId)
    if (!targetCell) {
      return markMoveFailed(
        client,
        context,
        signing,
        `Target cell ${move.targetCellId} no longer exists`
      )
    }
    if (!signing) {
      // Leave the move waiting for a caller/sweep that has the signing
      // context; a read without signing must never permanently fail it.
      return move
    }

    const report = await computeWorkerTransferability(client, {
      worker,
      targetCellId: move.targetCellId,
      excludeMoveId: move.moveId,
      allowDoClasses: move.doFailoverId != null,
    })
    if (!report.transferable) {
      const codes = [...new Set(report.blockers.map((blocker) => blocker.code))].join(', ')
      return markMoveFailed(client, context, signing, `Worker is no longer transferable: ${codes}`)
    }

    const latest = await latestPublicationForCell(client, move.targetCellId)
    if (!latest) {
      return markMoveFailed(
        client,
        context,
        signing,
        `Target cell ${move.targetCellId} has no publication`
      )
    }
    if (latest.ackStatus === 'REJECTED' || latest.ackStatus === 'EXPIRED') {
      return markMoveFailed(
        client,
        context,
        signing,
        publicationFailureReason(latest, move.targetCellId, now) ??
          `Target publication revision ${latest.revision} failed`
      )
    }
    const covers =
      latest.ackStatus === 'APPLIED' &&
      (await publicationCoversDesired(createPlaneCellTx(client, move.targetCellId), latest, now))
    if (!covers) {
      if (latest.ackStatus === 'APPLIED') {
        const revision = await publishMoveTargetRevision(
          client,
          move,
          worker,
          'WORKER_MOVE_TARGET',
          signing,
          WORKER_MOVE_DRIVER_ACTOR
        )
        const updated = await client.query(
          `update plane_worker_moves
              set state='PENDING', target_publication_revision=$2, updated_at=now()
            where move_id=$1 returning *`,
          [moveId, revision]
        )
        return parseMoveRow(updated.rows[0] as Row)
      }
      if (publicationExpired(latest, now)) {
        await markPublicationExpired(client, latest)
        return markMoveFailed(
          client,
          context,
          signing,
          publicationFailureReason(latest, move.targetCellId, now) ??
            `Target publication revision ${latest.revision} expired`
        )
      }
      if (move.targetPublicationRevision !== latest.revision) {
        const tracked = await client.query(
          `update plane_worker_moves
              set target_publication_revision=$2, updated_at=now()
            where move_id=$1 returning *`,
          [moveId, latest.revision]
        )
        return parseMoveRow(tracked.rows[0] as Row)
      }
      return move
    }

    if (currentClusterId === move.sourceCellId) {
      const moved = await client.query(
        `update plane_workers
            set cluster_id=$3, placement_generation=placement_generation+1
          where id=$1 and cluster_id=$2`,
        [move.workerId, move.sourceCellId, move.targetCellId]
      )
      if ((moved.rowCount ?? 0) === 0) {
        return markMoveFailed(client, context, signing, 'Worker placement changed during cutover')
      }
      await client.query('update plane_worker_tokens set cell_id=$2 where worker_id=$1', [
        move.workerId,
        move.targetCellId,
      ])
      await client.query(
        `update plane_deploy_hooks set cell_id=$2
          where target_kind='worker' and target_id=$1`,
        [move.workerId, move.targetCellId]
      )
      await client.query('update plane_workflows set cluster_id=$2 where worker_id=$1', [
        move.workerId,
        move.targetCellId,
      ])
    }

    const versionId =
      worker.active_version_id == null ? undefined : String(worker.active_version_id)
    const sourceRevision = await publishCellInTransaction(
      createPlaneCellTx(client, move.sourceCellId),
      {
        cellId: move.sourceCellId,
        signing,
        cause: `WORKER_MOVE_SOURCE:${move.moveId}`,
        workerId: move.workerId,
        versionId,
        requestTeamId: move.teamId,
        publishedById: WORKER_MOVE_DRIVER_ACTOR,
      }
    )
    const targetRevision = await publishCellInTransaction(
      createPlaneCellTx(client, move.targetCellId),
      {
        cellId: move.targetCellId,
        signing,
        cause: `WORKER_MOVE_CUTOVER:${move.moveId}`,
        workerId: move.workerId,
        versionId,
        requestTeamId: move.teamId,
        publishedById: WORKER_MOVE_DRIVER_ACTOR,
      }
    )
    const updated = await client.query(
      `update plane_worker_moves
          set state='DONE', reason=null, target_publication_revision=$3,
              source_publication_revision=$2, finished_at=now(), updated_at=now()
        where move_id=$1 returning *`,
      [moveId, sourceRevision, targetRevision]
    )
    return parseMoveRow(updated.rows[0] as Row)
  })
}

/** Advance one move as far as the current publication verdicts allow. */
export async function reconcileWorkerMove(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  moveId: string
): Promise<WorkerMoveView | null> {
  let row = await getWorkerMoveRow(pool, moveId)
  if (!row) return null
  for (let step = 0; step < 3; step += 1) {
    if (row.state === 'PENDING') {
      const next = await reconcilePendingStep(pool, signing, moveId, new Date())
      if (!next) return null
      row = next
      if (row.state === 'TARGET_APPLIED') continue
      break
    }
    if (row.state === 'TARGET_APPLIED') {
      const next = await reconcileTargetAppliedStep(pool, signing, moveId, new Date())
      if (!next) return null
      row = next
      if (row.state === 'PENDING') continue
      if (row.state === 'DONE' || row.state === 'FAILED') break
      break
    }
    break
  }
  return mapWorkerMove(row)
}

/** Transaction-scoped form of failWorkerMove. Callers that already hold the
 * move's source and target cell rows in stable order use this to make the
 * failure, target cleanup publication and their own state change commit
 * atomically. */
export async function failWorkerMoveInTransaction(
  client: PoolClient,
  signing: SnapshotSigningContext | null | undefined,
  moveId: string,
  reason: string
): Promise<WorkerMoveRow | null> {
  const context = await lockMoveContext(client, moveId)
  if (!context) return null
  if (!WORKER_MOVE_ACTIVE_STATES.includes(context.move.state)) return context.move
  return markMoveFailed(client, context, signing, reason)
}

/** Fail an active move for the Durable Object failover run that owns it, and
 * publish the target cleanup revision. Without signing the move stays active
 * (the cleanup cannot publish); the caller retries. */
export async function failWorkerMove(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  moveId: string,
  reason: string
): Promise<WorkerMoveView | null> {
  const row = await withTransaction(pool, async (client) =>
    failWorkerMoveInTransaction(client, signing, moveId, reason)
  )
  return row ? mapWorkerMove(row) : null
}

export interface WorkerMoveReconcileReport {
  scanned: number
  done: number
  failed: number
  active: number
  errors: { moveId: string; error: string }[]
}

/** Sweep active moves after the publication-expiry sweep has run. */
export async function reconcileActiveWorkerMoves(
  pool: Pool,
  signing: SnapshotSigningContext | null | undefined,
  limit = 200
): Promise<WorkerMoveReconcileReport> {
  const moves = await queryRows(
    pool,
    `select move_id from plane_worker_moves
      where state in ('PENDING','TARGET_APPLIED')
      order by created_at, move_id limit $1`,
    [limit]
  )
  const report: WorkerMoveReconcileReport = {
    scanned: moves.length,
    done: 0,
    failed: 0,
    active: 0,
    errors: [],
  }
  for (const row of moves) {
    const moveId = String(row.move_id)
    try {
      const result = await reconcileWorkerMove(pool, signing, moveId)
      if (!result) {
        report.errors.push({ moveId, error: 'move row disappeared during reconcile' })
      } else if (result.state === 'DONE') report.done += 1
      else if (result.state === 'FAILED') report.failed += 1
      else report.active += 1
    } catch (error) {
      // The next sweep retries the move; log each failure so a move that keeps
      // failing (for example a cutover the database rejects) is visible
      // instead of only counted in the sweep summary.
      const message = error instanceof Error ? error.message : String(error)
      logPlaneEvent('error', 'worker move reconcile failed', {
        details: { moveId, error: message },
      })
      report.errors.push({ moveId, error: message })
    }
  }
  return report
}
