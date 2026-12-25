/**
 * Cell-scoped transaction implementation for the reference plane, including
 * the advisory transaction helpers shared by management mutations and the
 * git-runner artifact deployment path.
 */
import { projectEdgePolicy } from './edgeProjection.js'
import type { EdgePolicy } from './admin/edgeSecurity.js'
import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  collectCrossWorkerTargets,
  OF_DO_TOMBSTONE_MAX,
  OF_DO_TOMBSTONE_RETENTION_MS,
  OfControlError,
  type OfBindingRecord,
  type OfCellCapabilities,
  type OfCellTx,
  type OfCellWorkerView,
  type OfDoMigrationInput,
  type OfStoreHostname,
  type OfStorePublication,
  type OfStorePublicationDetail,
  type OfStandaloneState,
} from 'openflare-control'
import { dependentCounts, mapPublication, type Row } from './storeRows.js'
import { cellCapabilityMissingError } from './capabilityMissing.js'
import { enqueueWorkerLogPurge } from './logstore/purge.js'
import { assertVersionVarsRevision, bumpWorkerVarsRevision } from './workerVarsRevision.js'
import {
  createPlaneCellPublication,
  type CreatePlaneCellPublicationInput,
} from './planeCellPublication.js'
import { buildPlaneCellView } from './planeCellView.js'
import { appendPlaneEvent } from './planeEvents.js'
import {
  planeCellHasStandaloneCapability,
  planeCellRecordContainerDeletionDelivery,
  planeCellStandaloneCapabilities,
  planeCellStandaloneState,
} from './planeCellStandalone.js'
import {
  planeCellDeleteHostname,
  planeCellInsertHostname,
  planeCellPromoteHostnameToManaged,
} from './planeCellHostnames.js'
import {
  planeCellActivateVersion,
  planeCellActivateVersionSet,
  planeCellApplyVersionVars,
  planeCellAssertVersionReferences,
  planeCellWorkerEnvState,
  planeCellWorkerSecretCount,
  type PlaneCellVersionReferenceInput,
} from './planeCellVersions.js'
import {
  migrationLedgerNames,
  planeCellAckD1Op,
  planeCellApplyD1Writer,
  type PlaneCellAckD1OpInput,
  type PlaneCellApplyD1WriterInput,
} from './planeCellD1.js'

export { migrationLedgerNames }

class PlaneCellTx {
  readonly cellId: string
  constructor(
    private readonly client: PoolClient,
    readonly clusterId: string
  ) {
    this.cellId = clusterId
  }

  private async rows(sql: string, params: unknown[] = []): Promise<Row[]> {
    const res = await this.client.query(sql, params)
    return res.rows as Row[]
  }

  /** A LOST cell must receive an empty complete replacement document. Query
   * the row at projection time rather than caching it at lock time: declare-
   * lost and clearing the loss intentionally republish inside the same cell
   * transaction that changed the status. */
  private async cellIsLost(): Promise<boolean> {
    const rows = await this.rows('select status from plane_cells where cluster_id=$1', [
      this.clusterId,
    ])
    return rows[0]?.status === 'LOST'
  }

  async lockCell(): Promise<boolean> {
    const rows = await this.rows('select 1 from plane_cells where cluster_id=$1 for update', [
      this.clusterId,
    ])
    return rows.length > 0
  }

  async allocateRevision(): Promise<number> {
    const [r] = await this.rows(
      'update plane_cells set revision = revision + 1 where cluster_id=$1 returning revision',
      [this.clusterId]
    )
    if (!r) throw new OfControlError(500, 'cell row missing')
    return Number(r.revision)
  }

  async ackD1Op(input: PlaneCellAckD1OpInput): Promise<{
    id: string
    databaseId: string
    kind: string
    payload: unknown
  } | null> {
    return planeCellAckD1Op(this.client, this.clusterId, input)
  }

  async applyD1Writer(input: PlaneCellApplyD1WriterInput): Promise<boolean> {
    return planeCellApplyD1Writer(this.client, this.clusterId, input)
  }

  async edgePolicies(
    workers: readonly OfCellWorkerView[],
    standalone?: OfStandaloneState
  ): Promise<Map<string, unknown>> {
    // Use exactly the same routes as this publication. A retained migration
    // source can still have hostnames after canonical placement moves.
    const resources = new Map<string, Set<string>>()
    const add = (team: string, id: string) => {
      const ids = resources.get(team) ?? new Set<string>()
      ids.add(id)
      resources.set(team, ids)
    }
    for (const worker of workers) add(worker.teamId, worker.workerId)
    for (const app of standalone?.containers ?? [])
      if (app.routes.length) add(app.tenantId, app.containerId)
    const result = new Map<string, unknown>()
    if (!resources.size) return result
    const teams = await this.rows(
      `select e.team_id,e.policy,c.capabilities from plane_edge_security e
       join plane_cells c on c.cluster_id=$1 where e.team_id=any($2::text[])`,
      [this.clusterId, [...resources.keys()]]
    )
    for (const row of teams) {
      const team = String(row.team_id)
      const projected = projectEdgePolicy(row.policy as EdgePolicy, resources.get(team)!)
      if (!projected) continue
      if ((row.capabilities as OfCellCapabilities | null)?.edgeSecurity !== true)
        throw cellCapabilityMissingError(
          this.clusterId,
          ['edgeSecurity'],
          row.capabilities,
          'Cell lacks capability: edgeSecurity'
        )
      if (
        projected.rules.some(
          (r) =>
            r.priority !== undefined ||
            r.countBy !== undefined ||
            r.mitigationSeconds !== undefined ||
            r.action === 'skip'
        ) &&
        (row.capabilities as OfCellCapabilities | null)?.edgeSecurityV2 !== true
      )
        throw cellCapabilityMissingError(
          this.clusterId,
          ['edgeSecurityV2'],
          row.capabilities,
          'Cell lacks capability: edgeSecurityV2'
        )
      result.set(team, projected)
    }
    return result
  }

  async flagshipApps(): Promise<readonly { tenantId: string; appId: string; config: string }[]> {
    if (await this.cellIsLost()) return []
    return (
      await this.rows(
        `select a.team_id, a.app_id, a.config
         from plane_flagship_apps a
        where a.team_id in (
          select team_id from plane_workers
           where cluster_id=$1 and runtime='OF'
          union
          select w.team_id from plane_workers w
            join plane_worker_moves m on m.worker_id=w.id
           where m.target_cell_id=$1 and m.state in ('PENDING','TARGET_APPLIED')
             and w.runtime='OF'
        )
        order by a.team_id, a.app_id`,
        [this.clusterId]
      )
    ).map((row) => ({
      tenantId: String(row.team_id),
      appId: String(row.app_id),
      config: String(row.config),
    }))
  }

  async activateVersion(workerId: string, versionId: string): Promise<void> {
    return planeCellActivateVersion(this.client, workerId, versionId)
  }

  async activateVersionSet(
    workerId: string,
    entries: readonly { versionId: string; percentage: number }[]
  ): Promise<void> {
    return planeCellActivateVersionSet(this.client, workerId, entries)
  }

  /** Reference-plane-only: revalidate catalog-backed binding targets plus
   * queue/tail references against the current rows while holding share locks,
   * so a concurrent delete/suspend cannot race activation. Kept off OfCellTx
   * (reference-only hardening). */
  async assertVersionReferences(
    teamId: string,
    workerIdToActivate: string,
    version: PlaneCellVersionReferenceInput
  ): Promise<void> {
    return planeCellAssertVersionReferences(
      this.client,
      this.clusterId,
      teamId,
      workerIdToActivate,
      version
    )
  }

  async workerSecretCount(workerId: string): Promise<number> {
    return planeCellWorkerSecretCount(this.client, workerId)
  }

  async workerEnvState(workerId: string): Promise<ReturnType<typeof planeCellWorkerEnvState>> {
    return planeCellWorkerEnvState(this.client, workerId)
  }

  async bumpVarsRevision(workerId: string): Promise<number> {
    return bumpWorkerVarsRevision(this.client, workerId)
  }

  async assertVersionVarsRevision(workerId: string, versionId: string): Promise<void> {
    return assertVersionVarsRevision(this.client, workerId, versionId)
  }

  /** Reference-plane-only: replace the worker's render-input vars with the
   * activated version's values inside the same cell transaction. Kept off
   * OfCellTx so other store implementations are not forced to grow it. */
  async applyVersionVars(workerId: string, vars: Readonly<Record<string, string>>): Promise<void> {
    return planeCellApplyVersionVars(this.client, workerId, vars)
  }

  private async assertDoNotReferenced(workerId: string, className: string): Promise<void> {
    const referenced = await this.rows(
      `select 1
         from plane_workers w
         join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and binding->>'type'='DO'
          and binding->>'resourceId' = $2 || ':' || $3
        limit 1`,
      [this.clusterId, workerId, className]
    )
    if (referenced.length > 0) {
      throw new OfControlError(409, 'Durable Object class is referenced by an active version')
    }
  }

  private async assertTransferNotActivelyReferenced(
    sourceWorkerId: string,
    sourceClassName: string
  ): Promise<void> {
    const referenced = await this.rows(
      `select 1
         from plane_workers w
         join plane_versions v
           on v.worker_id=w.id and v.version_id=w.active_version_id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and binding->>'type'='DO'
          and binding->>'resourceId' = $2 || ':' || $3
        limit 1`,
      [this.clusterId, sourceWorkerId, sourceClassName]
    )
    if (referenced.length > 0) {
      throw new OfControlError(
        409,
        'Durable Object class is referenced by an active version; deploy referrers without the binding before transfer'
      )
    }
  }

  async applyDoClasses(
    workerId: string,
    migrations: readonly OfDoMigrationInput[],
    actorId: string,
    revision?: number
  ): Promise<readonly import('openflare-control').OfDoClassRow[]> {
    const [worker] = await this.rows(
      'select team_id from plane_workers where id=$1 and cluster_id=$2',
      [workerId, this.clusterId]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const teamId = String(worker.team_id)
    for (const migration of migrations) {
      const transfers = migration.transferredClasses ?? []
      const nonTransferCount =
        (migration.newClasses?.length ?? 0) +
        (migration.newSqliteClasses?.length ?? 0) +
        (migration.renamedClasses?.length ?? 0) +
        (migration.deletedClasses?.length ?? 0)
      if (transfers.length > 0 && nonTransferCount > 0) {
        throw new OfControlError(
          400,
          'transferredClasses must be applied in a dedicated durable-object migration'
        )
      }
      const sourceKeys = new Set<string>()
      const targetKeys = new Set<string>()
      for (const transfer of transfers) {
        const sourceId = `${teamId}:${transfer.fromScript}`
        if (sourceId === workerId) {
          throw new OfControlError(400, 'A class cannot transfer from its own worker')
        }
        const sourceKey = `${sourceId}:${transfer.from}`
        const targetKey = `${workerId}:${transfer.to}`
        if (sourceKeys.has(sourceKey) || targetKeys.has(targetKey)) {
          throw new OfControlError(400, 'transferredClasses entries must be unique')
        }
        sourceKeys.add(sourceKey)
        targetKeys.add(targetKey)
      }
      for (const transfer of transfers) {
        const sourceId = `${teamId}:${transfer.fromScript}`
        const [sourceWorker] = await this.rows(
          'select id from plane_workers where id=$1 and cluster_id=$2 and team_id=$3',
          [sourceId, this.clusterId, teamId]
        )
        if (!sourceWorker) {
          throw new OfControlError(400, 'Transfer source worker not found in this team/cell')
        }
        const sourceRows = await this.rows(
          `select unique_key, enable_sql, transfer_from_worker_id from plane_do_classes
            where worker_id=$1 and class_name=$2 for update`,
          [sourceId, transfer.from]
        )
        const sourceClass = sourceRows[0]
        if (!sourceClass) {
          throw new OfControlError(404, `Durable Object class not found: ${transfer.from}`)
        }
        if (sourceClass.transfer_from_worker_id) {
          throw new OfControlError(409, 'Durable Object class already has transfer lineage')
        }
        const targetExists = await this.rows(
          'select 1 from plane_do_classes where worker_id=$1 and class_name=$2',
          [workerId, transfer.to]
        )
        if (targetExists.length > 0) {
          throw new OfControlError(409, `Durable Object class already exists: ${transfer.to}`)
        }
        await this.assertTransferNotActivelyReferenced(sourceId, transfer.from)
        const moved = await this.client.query(
          `update plane_do_classes
              set worker_id=$3, class_name=$4, transfer_from_worker_id=$1
            where worker_id=$1 and class_name=$2`,
          [sourceId, transfer.from, workerId, transfer.to]
        )
        if (moved.rowCount === 0) {
          throw new OfControlError(404, `Durable Object class not found: ${transfer.from}`)
        }
      }
      for (const className of migration.deletedClasses ?? []) {
        await this.assertDoNotReferenced(workerId, className)
        const doomed = await this.rows(
          `select unique_key, transfer_from_worker_id from plane_do_classes
            where worker_id=$1 and class_name=$2 for update`,
          [workerId, className]
        )
        await this.client.query(
          'delete from plane_do_classes where worker_id=$1 and class_name=$2',
          [workerId, className]
        )
        if (revision !== undefined) {
          for (const row of doomed) {
            const workers = new Set([
              workerId,
              ...((row.transfer_from_worker_id as string | null)
                ? [String(row.transfer_from_worker_id)]
                : []),
            ])
            for (const tombstoneWorkerId of workers) {
              await this.client.query(
                `insert into plane_do_tombstones
                   (id, cell_id, tenant_id, worker_id, class_key, revision, created_by_id)
                 values ($1,$2,$3,$4,$5,$6,$7)`,
                [
                  randomUUID(),
                  this.clusterId,
                  teamId,
                  tombstoneWorkerId,
                  row.unique_key,
                  revision,
                  actorId,
                ]
              )
            }
          }
        }
      }
      for (const rename of migration.renamedClasses ?? []) {
        await this.assertDoNotReferenced(workerId, rename.from)
        const targetExists = await this.rows(
          'select 1 from plane_do_classes where worker_id=$1 and class_name=$2',
          [workerId, rename.to]
        )
        if (targetExists.length > 0) {
          throw new OfControlError(409, `Durable Object class already exists: ${rename.to}`)
        }
        const updated = await this.client.query(
          `update plane_do_classes set class_name=$3
            where worker_id=$1 and class_name=$2`,
          [workerId, rename.from, rename.to]
        )
        if (updated.rowCount === 0) {
          throw new OfControlError(404, `Durable Object class not found: ${rename.from}`)
        }
      }
      for (const [flag, list] of [
        [false, migration.newClasses ?? []],
        [true, migration.newSqliteClasses ?? []],
      ] as const) {
        for (const className of list) {
          await this.client.query(
            `insert into plane_do_classes
               (worker_id, class_name, unique_key, enable_sql)
             values ($1,$2,$3,$4)
             on conflict (worker_id, class_name) do nothing`,
            [workerId, className, randomBytes(32).toString('hex'), flag]
          )
          const stored = await this.rows(
            'select enable_sql from plane_do_classes where worker_id=$1 and class_name=$2',
            [workerId, className]
          )
          if ((stored[0]?.enable_sql === true) !== flag) {
            throw new OfControlError(
              409,
              `Durable Object class storage mode is immutable: ${className}`
            )
          }
        }
      }
      if (revision !== undefined && nonTransferCount + transfers.length > 0) {
        await this.client.query(
          `insert into plane_do_migrations (cell_id,worker_id,source_worker_ids,revision,changes)
           values ($1,$2,$3,$4,$5)`,
          [
            this.clusterId,
            workerId,
            [...new Set(transfers.map((t) => teamId + ':' + t.fromScript))],
            revision,
            migration,
          ]
        )
      }
    }
    return (
      await this.rows(
        `select class_name, unique_key, enable_sql, transfer_from_worker_id
           from plane_do_classes where worker_id=$1 order by class_name`,
        [workerId]
      )
    ).map((row) => ({
      workerId,
      className: String(row.class_name),
      uniqueKey: String(row.unique_key),
      enableSql: row.enable_sql === true,
      transferFromWorkerId: (row.transfer_from_worker_id as string | null) ?? null,
    }))
  }

  async applyWorkflowDeclarations(): Promise<readonly never[]> {
    return []
  }

  async deleteWorker(
    workerId: string,
    _survivingOpKinds: readonly string[] = [],
    tombstone?: { revision: number; actorId: string }
  ): Promise<void> {
    const [worker] = await this.rows(
      'select team_id from plane_workers where id=$1 and cluster_id=$2',
      [workerId, this.clusterId]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const dependents = await this.countCrossWorkerDependents(workerId)
    if (dependents.service)
      throw new OfControlError(409, 'Worker is referenced by a selected service binding')
    if (dependents.workflow)
      throw new OfControlError(409, 'Worker is the target of a workflow binding')
    if (dependents.durableObject) {
      throw new OfControlError(
        409,
        'Worker declares a DO class referenced by another active worker'
      )
    }
    if (tombstone) {
      const classes = await this.rows(
        'select unique_key, transfer_from_worker_id from plane_do_classes where worker_id=$1',
        [workerId]
      )
      for (const row of classes) {
        const workers = new Set([
          workerId,
          ...((row.transfer_from_worker_id as string | null)
            ? [String(row.transfer_from_worker_id)]
            : []),
        ])
        for (const tombstoneWorkerId of workers) {
          await this.client.query(
            `insert into plane_do_tombstones
               (id, cell_id, tenant_id, worker_id, class_key, revision, created_by_id)
             values ($1,$2,$3,$4,$5,$6,$7)`,
            [
              randomUUID(),
              this.clusterId,
              worker.team_id,
              tombstoneWorkerId,
              row.unique_key,
              tombstone.revision,
              tombstone.actorId,
            ]
          )
        }
      }
    }
    const deleted = await this.client.query(
      'delete from plane_workers where id=$1 and cluster_id=$2',
      [workerId, this.clusterId]
    )
    if (deleted.rowCount === 0) throw new OfControlError(404, 'Worker not found')
    // Deploy-hook URLs are bearer credentials scoped to this exact worker
    // incarnation. Worker ids are deterministic (`team:name`), so a hook that
    // survived the delete would silently become valid again for a recreated
    // namesake. Revoke after the delete statement has taken the row lock: hook
    // minting locks the same row, so a concurrent mint is either included in
    // this update or can no longer resolve the deleted incarnation. Keep the
    // row for audit history, but revoke it in the same transaction.
    await this.client.query(
      `update plane_deploy_hooks set revoked_at=now()
        where target_kind='worker' and target_id=$1 and revoked_at is null`,
      [workerId]
    )
    await this.client.query('delete from plane_cell_ops where worker_id=$1', [workerId])
    await enqueueWorkerLogPurge(this.client, this.clusterId, workerId)
  }

  async pendingDoTombstones(
    now: Date
  ): Promise<readonly import('openflare-control').OfDoTombstoneView[]> {
    if (await this.cellIsLost()) return []
    await this.client.query(
      'delete from plane_do_tombstones where cell_id=$1 and created_at < $2',
      [this.clusterId, new Date(now.getTime() - OF_DO_TOMBSTONE_RETENTION_MS)]
    )
    const rows = await this.rows(
      `select tenant_id, worker_id, class_key, revision
         from plane_do_tombstones
        where cell_id=$1
        order by created_at
        limit $2`,
      [this.clusterId, OF_DO_TOMBSTONE_MAX]
    )
    return rows.map((row) => ({
      tenantId: String(row.tenant_id),
      workerId: (row.worker_id as string | null) ?? null,
      classKey: (row.class_key as string | null) ?? null,
      revision: Number(row.revision),
    }))
  }
  async standaloneState(now: Date): Promise<OfStandaloneState> {
    if (await this.cellIsLost()) {
      return { networks: [], workerNetworks: {}, containers: [], containerDeletions: [] }
    }
    return planeCellStandaloneState(this.client, this.clusterId, now)
  }

  async recordContainerDeletionDelivery(
    revision: number,
    deletionIds: readonly number[]
  ): Promise<void> {
    return planeCellRecordContainerDeletionDelivery(
      this.client,
      this.clusterId,
      revision,
      deletionIds
    )
  }

  async hasStandaloneCapability(): Promise<boolean> {
    return planeCellHasStandaloneCapability(this.client, this.clusterId)
  }

  async standaloneCapabilities(): Promise<OfCellCapabilities | null> {
    return planeCellStandaloneCapabilities(this.client, this.clusterId)
  }

  async assertServiceTargetsInTx(
    workerId: string,
    versionId: string,
    opts: { validateCrossWorkerTargets?: boolean } = {}
  ): Promise<void> {
    const validateCrossWorkerTargets = opts.validateCrossWorkerTargets !== false
    const [version] = await this.rows(
      `select w.team_id,w.environment_id,v.row->'bindings' as bindings,
      array(select service_worker_id from plane_workflows where worker_id=w.id and service_worker_id is not null) as workflows
      from plane_workers w join plane_versions v on v.worker_id=w.id
      where w.id=$1 and w.cluster_id=$2 and v.version_id=$3`,
      [workerId, this.clusterId, versionId]
    )
    if (!version) throw new OfControlError(404, 'Version not found', 'OF_VERSION_NOT_FOUND')
    const bindings = (Array.isArray(version.bindings) ? version.bindings : []) as OfBindingRecord[]
    if (bindings.some((b) => b.type === 'SERVICE' && b.resourceId === workerId))
      throw new OfControlError(409, 'Service binding cannot target its own Worker')
    let refs = collectCrossWorkerTargets(workerId, bindings, version.workflows as string[])
    if (!refs.length) return
    // SERVICE targets may name a standalone container. Same-environment
    // containers satisfy the binding; one in another environment (or bound
    // from a project-less worker) is refused (S11), never silently retargeted.
    const team = String(version.team_id)
    const serviceNames = refs
      .filter((ref) => ref.kind === 'service' && ref.workerId.startsWith(`${team}:`))
      .map((ref) => ref.workerId.slice(team.length + 1))
    const otherEnvContainers = new Set<string>()
    if (serviceNames.length) {
      const ctrs = await this.rows(
        `select container_id, name, environment_id from plane_containers
          where team_id=$1 and cluster_id=$2 and deleted_at is null and name = any($3::text[])
          order by container_id for share`,
        [team, this.clusterId, serviceNames]
      )
      const sameEnv = new Set<string>()
      const sameEnvContainerIds: string[] = []
      for (const c of ctrs) {
        const id = `${team}:${String(c.name)}`
        if (version.environment_id && c.environment_id === version.environment_id) {
          sameEnv.add(id)
          sameEnvContainerIds.push(String(c.container_id))
        } else otherEnvContainers.add(id)
      }
      if (sameEnvContainerIds.length) {
        // The container rows above are locked for share in this transaction.
        // A migration creation holds the same row for update before it inserts
        // its migration row, so this admission check serializes with that
        // creation instead of racing it.
        const [migrating] = await this.rows(
          `select c.name from plane_container_migrations m
             join plane_containers c on c.container_id=m.container_id
            where m.container_id = any($1::text[]) and m.state not in ('done','rolled-back')
            order by c.name limit 1`,
          [sameEnvContainerIds]
        )
        if (migrating)
          throw new OfControlError(
            409,
            'Service binding target container has an active cross-cell migration',
            'OF_CONTAINER_MIGRATION_ACTIVE_EXISTS'
          )
      }
      refs = refs.filter((ref) => !(ref.kind === 'service' && sameEnv.has(ref.workerId)))
      if (!refs.length) return
    }
    // Unpublished activations may stage a worker before its cross-worker
    // peers serve, but they still change the active version row. Container
    // migration exclusion above therefore always applies; only the serving
    // target census is optional.
    if (!validateCrossWorkerTargets) return
    const found = await this.rows(
      `select id,status,active_version_id from plane_workers
      where id=any($1::text[]) and team_id=$2 and cluster_id=$3 and runtime='OF' and status<>'DELETED'
      order by id for share`,
      [refs.map((ref) => ref.workerId), version.team_id, this.clusterId]
    )
    const targets = new Map(found.map((row) => [row.id, row]))
    for (const ref of refs) {
      const row = targets.get(ref.workerId)
      if (!row && ref.kind === 'service' && otherEnvContainers.has(ref.workerId))
        throw new OfControlError(
          409,
          'Service binding target container is in another environment',
          'SERVICE_TARGET_CROSS_ENVIRONMENT'
        )
      if (!row || (ref.requireActive && (row.status !== 'ACTIVE' || !row.active_version_id))) {
        throw new OfControlError(
          409,
          'Cross-Worker binding target is unavailable in this team and cell',
          'SERVICE_TARGET_GONE'
        )
      }
    }
  }
  async tenantServingWorkers(): Promise<readonly never[]> {
    return []
  }
  async countServiceDependents(worker: string): Promise<number> {
    return (await this.countCrossWorkerDependents(worker)).service
  }
  async countCrossWorkerDependents(worker: string) {
    return dependentCounts(this.client, worker)
  }
  async readWorkerForDelete(): Promise<null> {
    return null
  }
  /** Re-read the worker row inside the cell lock. The publication
   * target-presence check derives "is this worker supposed to serve" from
   * the post-mutation state — deliberately without the runtime column: a
   * serving row missing from compute.desired is a projection bug the
   * publish must surface, never a legitimate absence. */
  async readWorkerState(workerId: string): Promise<{
    status: string
    statusReason: string | null
    activeOfVersionId: string | null
  } | null> {
    const [row] = await this.rows(
      'select status, status_reason, active_version_id from plane_workers where id=$1 and cluster_id=$2',
      [workerId, this.clusterId]
    )
    if (!row) return null
    return {
      status: String(row.status),
      statusReason: row.status_reason == null ? null : String(row.status_reason),
      activeOfVersionId: row.active_version_id == null ? null : String(row.active_version_id),
    }
  }
  async clearCellApplyMark(): Promise<void> {
    return
  }
  async markVersionApplyFailed(): Promise<void> {
    return
  }
  async activateVersionForAutoRollback(): Promise<void> {
    return
  }
  async countWfDependents(worker: string): Promise<number> {
    return (await this.countCrossWorkerDependents(worker)).workflow
  }

  async insertHostname(input: {
    hostname: string
    workerId: string
    status?: OfStoreHostname['status']
    kind?: OfStoreHostname['kind']
  }): Promise<OfStoreHostname> {
    return planeCellInsertHostname(this.client, input)
  }

  async promoteHostnameToManaged(
    hostnameOrInput: string | { workerId: string; hostname: string },
    positionalWorkerId?: string
  ): Promise<OfStoreHostname | null> {
    return planeCellPromoteHostnameToManaged(this.client, hostnameOrInput, positionalWorkerId)
  }

  async deleteHostname(hostname: string, workerId: string): Promise<boolean> {
    return planeCellDeleteHostname(this.client, hostname, workerId)
  }

  async latestPublication(): Promise<OfStorePublicationDetail | null> {
    const [r] = await this.rows(
      'select * from plane_publications where cell_id=$1 order by revision desc limit 1',
      [this.cellId]
    )
    return r ? mapPublication(r) : null
  }

  async raiseRevisionFloor(
    reported: number,
    opts?: { proven?: boolean }
  ): Promise<'raised' | 'ok' | 'rejected'> {
    const [row] = await this.rows(
      'select revision from plane_cells where cluster_id=$1 for update',
      [this.clusterId]
    )
    const current = Number(row?.revision ?? 0)
    if (!Number.isSafeInteger(reported) || reported <= current) return 'ok'
    // Issue #63: a verified fence attestation may jump past the bounded delta
    // (notably after a control-plane restore). Unproven reports stay capped.
    if (!opts?.proven && reported - current > 1000) return 'rejected'
    await this.client.query('update plane_cells set revision=$2 where cluster_id=$1', [
      this.clusterId,
      reported,
    ])
    return 'raised'
  }

  async setCapabilities(caps: OfCellCapabilities): Promise<void> {
    const [previous] = await this.rows(
      `select capabilities is distinct from $2::jsonb as changed, capabilities
         from plane_cells where cluster_id=$1`,
      [this.clusterId, JSON.stringify(caps)]
    )
    await this.client.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      this.clusterId,
      caps,
    ])
    if (previous?.changed === true) {
      await appendPlaneEvent(this.client, {
        kind: 'cell.capabilities.changed',
        resourceKind: 'cell',
        resourceId: this.clusterId,
        payload: {
          cellId: this.clusterId,
          capabilities: caps,
          previousCapabilities: previous.capabilities ?? null,
        },
      })
    }
  }

  async cellView(): Promise<readonly OfCellWorkerView[]> {
    if (await this.cellIsLost()) return []
    return buildPlaneCellView(this.client, this.clusterId)
  }

  async createPublication(input: CreatePlaneCellPublicationInput): Promise<OfStorePublication> {
    return createPlaneCellPublication(this.client, this.cellId, input)
  }
}

/**
 * Create the reference cell transaction object on an existing connection.
 * Normal callers should use `runCellTransaction`; this factory exists for the
 * git-runner artifact deploy boundary, which must atomically combine cell
 * activation/publication with the deployment-job fence in one database
 * transaction while still reusing the exact PlaneCellTx implementation.
 */
export function createPlaneCellTx(client: PoolClient, cellId: string): OfCellTx {
  return new PlaneCellTx(client, cellId) as unknown as OfCellTx
}

/**
 * Run a transaction that owns the cell row lock and exposes both the portable
 * cell transaction and the underlying reference-plane client. Management
 * mutations use this to make their database writes and the signed publication
 * one atomic commit instead of a commit-then-publish pair.
 *
 * `beforeCellLock` is the controlled seam for narrower advisory locks (for
 * example the per-worker env lock). It runs before the cell lock so every
 * cooperating writer uses the same lock order and cannot deadlock with the
 * artifact deployment path.
 *
 * This caller-owned-connection form never releases `client`; advisory-lock
 * callers pass the lock-holding connection here so a small/exhausted pool
 * cannot deadlock the critical section against itself.
 */
export async function runPlaneCellClientTransactionOnClient<T>(
  client: PoolClient,
  clusterId: string,
  fn: (tx: OfCellTx, client: PoolClient) => Promise<T>,
  opts: { beforeCellLock?: (client: PoolClient) => Promise<void> } = {}
): Promise<T> {
  try {
    await client.query('begin')
    if (opts.beforeCellLock) await opts.beforeCellLock(client)
    await client.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [clusterId]
    )
    await client.query('select 1 from plane_cells where cluster_id=$1 for update', [clusterId])
    const out = await fn(createPlaneCellTx(client, clusterId), client)
    await client.query('commit')
    return out
  } catch (error) {
    await client.query('rollback')
    throw error
  }
}

export async function runPlaneCellClientTransaction<T>(
  pool: Pool,
  clusterId: string,
  fn: (tx: OfCellTx, client: PoolClient) => Promise<T>,
  opts: { beforeCellLock?: (client: PoolClient) => Promise<void> } = {}
): Promise<T> {
  const client = await pool.connect()
  try {
    return await runPlaneCellClientTransactionOnClient(client, clusterId, fn, opts)
  } finally {
    client.release()
  }
}
