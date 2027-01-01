/**
 * Postgres-backed reference store for the OSS plane.
 *
 * Scope: the cell channel (desired/ack/bundles/render-inputs) and the
 * minimal deploy path. Methods the single-owner plane does not need yet
 * (team quotas, DO/workflow management, assets manifests, auto-rollback
 * audit) are intentionally unimplemented and answer 501 through the proxy
 * below instead of pretending to work.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  OfControlError,
  stripNul,
  type OfAckStatus,
  type OfAckTenantFailure,
  type OfAckWriteResult,
  type OfCellCapabilities,
  type OfCellTx,
  type OfControlStore,
  type OfCreateVersionInput,
  type OfStoreHostname,
  type OfStorePublicationDetail,
  type OfStoreVersion,
  type OfStoreWorker,
} from 'openflare-control'
import { normalizeHostname } from './hostnames.js'
import { dependentCounts, mapPublication, type Row } from './storeRows.js'
import { runPlaneCellClientTransaction } from './planeCellTx.js'
import { recordCellControllerCapabilities } from './nodeUpdaterCapability.js'
import { appendPlaneEvent } from './planeEvents.js'

export {
  createPlaneCellTx,
  migrationLedgerNames,
  runPlaneCellClientTransaction,
  runPlaneCellClientTransactionOnClient,
} from './planeCellTx.js'

const mapWorker = (r: Row): OfStoreWorker => ({
  id: r.id as string,
  name: r.name as string,
  teamId: r.team_id as string,
  clusterId: r.cluster_id as string,
  runtime: r.runtime as string,
  status: r.status as string,
  activeOfVersionId: (r.active_version_id as string | null) ?? null,
  entrypoint: r.entrypoint as string,
  compatibilityDate: r.compatibility_date as string,
  statusReason: (r.status_reason as string | null) ?? null,
})

const mapVersion = (r: Row): OfStoreVersion => {
  const doc = r.row as OfStoreVersion
  return {
    ...doc,
    versionId: r.version_id as string,
    workerId: r.worker_id as string,
    status: r.status as OfStoreVersion['status'],
    statusReason: (r.status_reason as string | null) ?? doc.statusReason,
    createdAt: r.created_at as Date,
  }
}

export interface PlaneStoreOptions {
  /** Called after a cell report changed the stored capability set. The
   * feature resolver caches capabilities, so the plane uses this to refresh
   * that cache instead of serving the old answer until its next timer tick. */
  onCellCapabilitiesChanged?: () => void
}

export class PlaneStore {
  constructor(
    readonly pool: Pool,
    private readonly options: PlaneStoreOptions = {}
  ) {}

  private async rows(sql: string, params: unknown[] = [], client: Pool | PoolClient = this.pool) {
    const res = await client.query(sql, params)
    return res.rows as Row[]
  }

  async getWorker(workerId: string, teamId: string): Promise<OfStoreWorker | null> {
    const [r] = await this.rows('select * from plane_workers where id=$1 and team_id=$2', [
      workerId,
      teamId,
    ])
    return r ? mapWorker(r) : null
  }

  async findWorkerById(workerId: string): Promise<OfStoreWorker | null> {
    const [r] = await this.rows('select * from plane_workers where id=$1', [workerId])
    return r ? mapWorker(r) : null
  }

  async findWorkerByName(
    teamId: string,
    clusterId: string,
    name: string
  ): Promise<OfStoreWorker | null> {
    const [r] = await this.rows(
      'select * from plane_workers where team_id=$1 and cluster_id=$2 and name=$3',
      [teamId, clusterId, name]
    )
    return r ? mapWorker(r) : null
  }

  async findDatabaseTeamId(databaseId: string): Promise<string | null> {
    const targetId = databaseId.startsWith('ofpg:') ? databaseId.slice('ofpg:'.length) : databaseId
    const [row] = await this.rows('select team_id from plane_pg_tenants where pg_id=$1', [targetId])
    return row ? String(row.team_id) : null
  }
  async findOfD1DatabaseScope(): Promise<{ teamId: string; clusterId: string } | null> {
    return null
  }
  async findOfQueueScope(): Promise<{ teamId: string; clusterId: string } | null> {
    return null
  }
  async findOfK2Scope(streamId: string): Promise<{ teamId: string; clusterId: string } | null> {
    const [row] = await this.rows(
      'select team_id, cluster_id from plane_k2_streams where stream_id=$1',
      [streamId]
    )
    return row ? { teamId: String(row.team_id), clusterId: String(row.cluster_id) } : null
  }
  async listDoClasses(): Promise<readonly never[]> {
    return []
  }
  async listWorkflowDeclarations(): Promise<readonly never[]> {
    return []
  }
  async countVersionQueueConsumers(): Promise<number> {
    return 0
  }

  async getVersionByVersionId(workerId: string, versionId: string): Promise<OfStoreVersion | null> {
    const [r] = await this.rows(
      'select * from plane_versions where worker_id=$1 and version_id=$2',
      [workerId, versionId]
    )
    return r ? mapVersion(r) : null
  }

  async findVersionByContent(
    workerId: string,
    bundleSha256: string,
    bindingsFingerprint: string
  ): Promise<OfStoreVersion | null> {
    const [r] = await this.rows(
      'select * from plane_versions where worker_id=$1 and bundle_sha256=$2 and bindings_fingerprint=$3',
      [workerId, bundleSha256, bindingsFingerprint]
    )
    return r ? mapVersion(r) : null
  }

  async listVersions(
    workerId: string,
    opts: { limit?: number; alwaysIncludeVersionId?: string | null } = {}
  ): Promise<readonly OfStoreVersion[]> {
    const limit = opts.limit ?? 20
    const rows = await this.rows(
      `select * from plane_versions where worker_id=$1 order by created_at desc, version_id desc limit $2`,
      [workerId, limit]
    )
    const list = rows.map(mapVersion)
    const always = opts.alwaysIncludeVersionId
    if (always && !list.some((v) => v.versionId === always)) {
      const extra = await this.getVersionByVersionId(workerId, always)
      if (extra) list.push(extra)
    }
    return list
  }

  async listVars(workerId: string): Promise<readonly { key: string; value: string }[]> {
    const rows = await this.rows('select key, value from plane_vars where worker_id=$1', [workerId])
    return rows.map((r) => ({ key: r.key as string, value: r.value as string }))
  }

  async listSecretKeys(workerId: string): Promise<readonly string[]> {
    const rows = await this.rows('select key from plane_secrets where worker_id=$1', [workerId])
    return rows.map((r) => r.key as string)
  }

  async listHostnames(workerId: string): Promise<readonly OfStoreHostname[]> {
    const rows = await this.rows('select * from plane_hostnames where worker_id=$1', [workerId])
    return rows.map((r) => ({
      id: r.id as string,
      hostname: r.hostname as string,
      status: r.status as OfStoreHostname['status'],
      kind: r.kind as OfStoreHostname['kind'],
      ...(r.route_enabled === false ? { routeEnabled: false } : {}),
    }))
  }

  async isHostnameTaken(hostname: string, opts: { excludeWorkerId?: string } = {}) {
    // Callers validate first, but hostnames are case-insensitive at the DNS
    // layer; never let a raw mixed-case probe miss the canonical row.
    const normalized = normalizeHostname(hostname)
    const rows = await this.rows(
      'select 1 from plane_hostnames where hostname=$1 and ($2::text is null or worker_id is distinct from $2)',
      [normalized, opts.excludeWorkerId ?? null]
    )
    return rows.length > 0
  }

  async setVersionExportedClassNames(): Promise<void> {
    return
  }

  async createVersionWithBindings(
    input: OfCreateVersionInput,
    client?: PoolClient
  ): Promise<{ version: OfStoreVersion; created: boolean }> {
    const db = client ?? this.pool
    const r2Ids = input.bindings.filter((b) => b.type === 'R2').map((b) => b.resourceId)
    // Include the physical incarnation in deduplication. Recreating a bucket
    // under the same name must produce a new version for identical source.
    const r2Routes: Record<string, string> = Object.create(null)
    if (r2Ids.length) {
      const matches = await db.query(
        `select ref, n.bucket_id,
           exists(select 1 from plane_retired_r2_buckets t where t.team_id=w.team_id and t.cluster_id=w.cluster_id
             and (t.bucket_id=ref or t.bucket_name=ref)) as retired
         from plane_workers w cross join unnest($2::text[]) ref
         left join lateral (select b.bucket_id from plane_r2_buckets b where b.team_id=w.team_id
           and b.cluster_id=w.cluster_id and b.shared_storage and (b.bucket_name=ref or b.bucket_id=ref)
           order by (b.bucket_name=ref) desc limit 1 for share) n on true
         where w.id=$1 order by ref collate "C"`,
        [input.workerId, r2Ids]
      )
      for (const match of matches.rows) {
        if (match.bucket_id) r2Routes[match.ref] = match.bucket_id
        else if (match.retired) throw new OfControlError(409, 'R2 bucket no longer exists')
      }
    }
    const withRoutes = (digest: string) =>
      Object.keys(r2Routes).length
        ? createHash('sha256')
            .update(JSON.stringify([digest, r2Routes]))
            .digest('hex')
        : digest
    const fingerprint = withRoutes(input.bindingsFingerprint)
    const doc: OfStoreVersion = {
      id: randomUUID(),
      workerId: input.workerId,
      versionId: input.versionId,
      bundleSha256: input.bundleSha256,
      bundleKey: input.bundleKey,
      bundleBytes: input.bundleBytes,
      mainModule: input.mainModule,
      modules: input.modules,
      compatibilityDate: input.compatibilityDate,
      compatibilityFlags: input.compatibilityFlags,
      crons: input.crons,
      quotas: input.quotas,
      varValues: input.varValues,
      bindings: input.bindings,
      queueConsumers: input.queueConsumers ?? [],
      tailConsumers: input.tailConsumers ?? null,
      streamingTailConsumers: input.streamingTailConsumers ?? null,
      tag: input.tag ?? '',
      changeNote: input.changeNote ?? '',
      createdById: input.createdById,
      versionMetadata: input.versionMetadata ?? null,
      observability: input.observability ?? null,
      cache: input.cache ?? null,
      jsonVars: input.jsonVars ?? null,
      ...(input.keepVars === true ? { keepVars: true } : {}),
      bindingsFingerprint: fingerprint,
      runtimeConfigDigest: withRoutes(input.runtimeConfigDigest),
      assetsRouting: input.assetsRouting ?? null,
      assetsRunWorkerFirst: input.assetsRunWorkerFirst ?? [],
      assetsBasePath: input.assetsBasePath ?? null,
      exportedClassNames: input.exportedClassNames ?? null,
      ...(input.containers?.length ? { containers: input.containers } : {}),
      status: 'UPLOADED',
      statusReason: null,
      createdAt: new Date(),
    } as unknown as OfStoreVersion
    const insert = await db.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, status, row, kv_binding_routes, r2_binding_routes)
       values ($1,$2,$3,$4,'UPLOADED',$5::jsonb,coalesce((
         select jsonb_object_agg(n.namespace_id,n.physical_id) from plane_kv_namespaces n
         join plane_workers w on w.team_id=n.team_id and w.cluster_id=n.cluster_id and w.id=$2
         where n.shared_storage and n.namespace_id in (
           select b->>'resourceId' from jsonb_array_elements($5::jsonb->'bindings') b where b->>'type'='KV')
       ),'{}'::jsonb),$6::jsonb)
       on conflict (worker_id, bundle_sha256, bindings_fingerprint) do nothing
       returning *`,
      [input.versionId, input.workerId, input.bundleSha256, fingerprint, doc, r2Routes]
    )
    if (insert.rows.length > 0) {
      return { version: mapVersion(insert.rows[0] as Row), created: true }
    }
    const [existingRow] = await this.rows(
      'select * from plane_versions where worker_id=$1 and bundle_sha256=$2 and bindings_fingerprint=$3',
      [input.workerId, input.bundleSha256, fingerprint],
      db
    )
    if (!existingRow) throw new OfControlError(500, 'version insert raced with no row')
    return { version: mapVersion(existingRow), created: false }
  }

  async registerBundleObject(
    input: {
      digest: string
      bytes: number
      createdById?: string | null
    },
    client?: PoolClient
  ): Promise<void> {
    // Serialize bundle registration with retention's row+bytes delete. The
    // registry timestamp is the GC's freshness signal, so a registration that
    // starts before a delete must make the delete recheck and skip, and one
    // that starts after must not observe a live row whose bytes are being
    // removed. Version admission takes the same key before its existence probe
    // (workerVersionLocks.ts); a transaction client takes the xact form so the
    // lock lives until commit.
    if (client) {
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['plane-bundles'])
    } else {
      const lock = await this.pool.connect()
      try {
        await lock.query('select pg_advisory_lock(hashtextextended($1,0))', ['plane-bundles'])
        await lock.query(
          `insert into plane_bundle_objects (digest, bytes) values ($1,$2)
           on conflict (digest) do update set last_referenced_at = now()`,
          [input.digest, input.bytes]
        )
      } finally {
        await lock
          .query('select pg_advisory_unlock(hashtextextended($1,0))', ['plane-bundles'])
          .catch(() => undefined)
        lock.release()
      }
      return
    }
    await client.query(
      `insert into plane_bundle_objects (digest, bytes) values ($1,$2)
       on conflict (digest) do update set last_referenced_at = now()`,
      [input.digest, input.bytes]
    )
  }

  async markVersionFailed(versionId: string, reason: string): Promise<void> {
    await this.pool.query(
      `update plane_versions set status='FAILED', status_reason=$2
       where version_id=$1 and status in ('UPLOADED','FAILED')`,
      [versionId, reason.slice(0, 256)]
    )
  }

  async markWorkersDeployFailed(): Promise<readonly string[]> {
    return []
  }
  async recoverCellDeployFailures(): Promise<readonly string[]> {
    return []
  }
  async recordAutoRollback(): Promise<void> {
    return
  }
  async workerCellApplyRecoveredAtRevision(): Promise<boolean> {
    return false
  }
  async latestAutoRollbackDecision(): Promise<null> {
    return null
  }

  async latestAppliedPublicationBelow(
    cellId: string,
    belowRevision: number
  ): Promise<OfStorePublicationDetail | null> {
    const [r] = await this.rows(
      `select * from plane_publications
       where cell_id=$1 and revision < $2 and ack_status in ('APPLIED','REJECTED')
       order by revision desc limit 1`,
      [cellId, belowRevision]
    )
    return r ? mapPublication(r) : null
  }

  async latestPublication(cellId: string): Promise<OfStorePublicationDetail | null> {
    const [r] = await this.rows(
      'select * from plane_publications where cell_id=$1 order by revision desc limit 1',
      [cellId]
    )
    return r ? mapPublication(r) : null
  }

  async recentPublications(
    cellId: string,
    limit: number
  ): Promise<readonly OfStorePublicationDetail[]> {
    const rows = await this.rows(
      'select * from plane_publications where cell_id=$1 order by revision desc limit $2',
      [cellId, Math.max(1, limit)]
    )
    return rows.map(mapPublication)
  }

  async findPublication(
    cellId: string,
    revision: number
  ): Promise<OfStorePublicationDetail | null> {
    const [r] = await this.rows(
      'select * from plane_publications where cell_id=$1 and revision=$2',
      [cellId, revision]
    )
    return r ? mapPublication(r) : null
  }

  async recordPublicationAck(
    cellId: string,
    revision: number,
    ack: {
      status: OfAckStatus
      ackedAt: Date
      envelopeDigest: string
      reason?: string | null
      tenantFailures?: readonly OfAckTenantFailure[]
    }
  ): Promise<OfAckWriteResult> {
    // Conditional UPDATE so two conflicting acks can never both win: the
    // terminal verdict is the one that flipped the row out of PENDING/PARTIAL.
    // EXPIRED/SUPERSEDED are plane-side timeouts written by the job sweeper
    // (B5), not cell verdicts: a genuine late ack still replaces them.
    const reason = ack.reason == null ? null : stripNul(ack.reason)
    const tenantFailures = ack.tenantFailures?.map((failure) => ({
      tenant: stripNul(failure.tenant),
      ...(failure.workerIds === undefined ? {} : { workerIds: failure.workerIds.map(stripNul) }),
      code: stripNul(failure.code),
      ...(failure.detail === undefined ? {} : { detail: stripNul(failure.detail) }),
    }))
    const client = await this.pool.connect()
    let written = false
    try {
      await client.query('begin')
      const updated = await client.query(
        `update plane_publications set
           ack_status=$3, acked_at=$4, ack_revision=$2, ack_envelope_digest=$5, ack_reason=$6,
           ack_tenant_failures = case when $7::jsonb is null then ack_tenant_failures else $7::jsonb end
         where cell_id=$1 and revision=$2
           and ack_status in ('PENDING','PARTIAL','EXPIRED','SUPERSEDED')`,
        [
          cellId,
          revision,
          ack.status,
          ack.ackedAt,
          ack.envelopeDigest,
          reason,
          tenantFailures === undefined ? null : JSON.stringify(tenantFailures),
        ]
      )
      if (updated.rowCount === 1) {
        await appendPlaneEvent(client, {
          kind: 'publication.acked',
          resourceKind: 'publication',
          resourceId: `${cellId}:${revision}`,
          payload: { cellId, revision, status: ack.status },
        })
        written = true
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    if (written) return 'written'
    const current = await this.findPublication(cellId, revision)
    if (!current) return 'missing'
    return current.ackStatus === ack.status ? 'idempotent' : 'terminal'
  }

  async countServiceDependents(worker: string): Promise<number> {
    return (await this.countCrossWorkerDependents(worker)).service
  }
  async countCrossWorkerDependents(worker: string) {
    return dependentCounts(this.pool, worker)
  }
  async countWfDependents(worker: string): Promise<number> {
    return (await this.countCrossWorkerDependents(worker)).workflow
  }
  async claimAssetsManifest(input: {
    digest: string
    teamId: string
    workerId: string
    objects?: readonly { digest: string; bytes: number }[]
    totalBytes?: number
    quotaBytes?: number
    legacyManifestBytes?: number
    persistManifest?: () => Promise<void>
  }): Promise<void> {
    const total =
      input.totalBytes ??
      input.objects?.reduce((sum, object) => sum + object.bytes, 0) ??
      input.legacyManifestBytes ??
      0
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [
        `plane-assets:${input.teamId}`,
      ])
      const used = await client.query(
        `select coalesce(sum(total_bytes),0)::bigint as n
           from plane_asset_manifests where team_id=$1 and digest<>$2`,
        [input.teamId, input.digest]
      )
      if (
        input.quotaBytes !== undefined &&
        Number(used.rows[0]?.n ?? 0) + total > input.quotaBytes
      ) {
        throw new OfControlError(409, 'Asset quota exceeded')
      }
      // Re-store the manifest bytes inside the team-lock critical section.
      // The upload writes them before the lock is taken, so retention can
      // delete an expired same-digest row and its bytes in the gap; writing
      // them again here, where the sweep cannot interleave, keeps a claimed
      // row and its bytes atomically paired.
      await input.persistManifest?.()
      await client.query(
        `insert into plane_asset_manifests
           (team_id, digest, total_bytes, objects, last_referenced_at)
         values ($1,$2,$3,$4,now())
         on conflict (team_id, digest) do update set
           total_bytes=excluded.total_bytes,
           objects=excluded.objects,
           last_referenced_at=now()`,
        [input.teamId, input.digest, total, JSON.stringify(input.objects ?? [])]
      )
      // Claiming a manifest is itself a use of its object closure. Pin every
      // registered object in the same transaction so retention cannot delete
      // bytes after the object snapshot but before this new manifest becomes
      // visible to a later sweep.
      const objectPins = [...new Set((input.objects ?? []).map((object) => object.digest))].sort()
      if (objectPins.length > 0) {
        // One batched UPDATE keeps the team-lock critical section proportional
        // to the SQL round-trip, not to the maximum 8192-file manifest size.
        const pinned = await client.query(
          `update plane_asset_objects as object
              set last_referenced_at=now()
             from (select unnest($2::text[]) as digest) as wanted
            where object.team_id=$1 and object.digest=wanted.digest`,
          [input.teamId, objectPins]
        )
        if ((pinned.rowCount ?? 0) !== objectPins.length) {
          const registered = await client.query(
            'select digest from plane_asset_objects where team_id=$1 and digest = any($2::text[])',
            [input.teamId, objectPins]
          )
          const present = new Set(registered.rows.map((row) => String(row.digest)))
          const missing = objectPins.find((objectDigest) => !present.has(objectDigest))
          throw new OfControlError(
            409,
            `Asset object is not registered: ${missing ?? objectPins[0]}`,
            'OF_ASSET_OBJECT_NOT_REGISTERED'
          )
        }
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
  }
  async isAssetsManifestClaimed(digest: string, teamId: string): Promise<boolean> {
    const rows = await this.rows(
      'select 1 from plane_asset_manifests where team_id=$1 and digest=$2 limit 1',
      [teamId, digest]
    )
    return rows.length > 0
  }
  async latestPublicationForVersion(): Promise<null> {
    return null
  }

  async runCellTransaction<T>(clusterId: string, fn: (tx: OfCellTx) => Promise<T>): Promise<T> {
    return runPlaneCellClientTransaction(this.pool, clusterId, (tx) => fn(tx))
  }

  async raiseCellRevisionFloor(
    clusterId: string,
    reported: number,
    opts?: { proven?: boolean }
  ): Promise<'raised' | 'ok' | 'rejected'> {
    if (!Number.isSafeInteger(reported) || reported < 0) return 'rejected'
    const [row] = await this.rows('select revision from plane_cells where cluster_id=$1', [
      clusterId,
    ])
    if (row && reported <= Number(row.revision)) return 'ok'
    return this.runCellTransaction(clusterId, (tx) => tx.raiseRevisionFloor(reported, opts))
  }

  async cellCapabilities(
    clusterId: string,
    client?: PoolClient
  ): Promise<OfCellCapabilities | null> {
    const [r] = await this.rows(
      'select capabilities from plane_cells where cluster_id=$1',
      [clusterId],
      client ?? this.pool
    )
    return (r?.capabilities as OfCellCapabilities | null) ?? null
  }

  async recordCellCapabilities(clusterId: string, caps: OfCellCapabilities): Promise<void> {
    // Every ACK carries the capability set; only a changed set notifies, so
    // steady-state reports do not trigger extra feature-cache reloads. The
    // comparison runs on the merged set (updater-owned keys carried over).
    const changed = await runPlaneCellClientTransaction(this.pool, clusterId, (_tx, client) =>
      recordCellControllerCapabilities(client, clusterId, caps)
    )
    if (changed) this.options.onCellCapabilitiesChanged?.()
  }

  async pruneTerminalPublications(opts: {
    keepPerCell: number
    batchSize: number
    maxRows: number
    deadlineMs: number
  }): Promise<{ deletedRows: number; truncated: boolean }> {
    const deadline = Date.now() + opts.deadlineMs
    let deletedRows = 0
    let truncated = false
    for (;;) {
      if (deletedRows >= opts.maxRows || Date.now() > deadline) {
        truncated = true
        break
      }
      // Per-cell walk over `plane_publications_cell_rev`: take the resolved
      // rows past the newest `keepPerCell` revisions. The cell's latest
      // publication and its latest APPLIED one are always retained — the
      // latter rebuilds render inputs and the former is the state a cell
      // pulls when it reconnects. Only PENDING rows are never eligible:
      // every other status is resolved and superseded by anything past the
      // keep window.
      const ids = await this.rows(
        `select candidate.id from plane_cells c
           cross join lateral (
             select p.id, p.revision
               from plane_publications p
              where p.cell_id = c.cell_id
                and p.ack_status <> 'PENDING'
              order by p.revision desc
              offset $1 limit $2
           ) candidate
           cross join lateral (
             select max(p.revision) as revision
               from plane_publications p where p.cell_id = c.cell_id
           ) latest
           cross join lateral (
             select max(p.revision) as revision
               from plane_publications p
              where p.cell_id = c.cell_id and p.ack_status = 'APPLIED'
           ) latest_applied
          where candidate.revision <> latest.revision
            and (latest_applied.revision is null or candidate.revision <> latest_applied.revision)`,
        [opts.keepPerCell, opts.batchSize]
      )
      if (ids.length === 0) break
      const res = await this.pool.query(
        'delete from plane_publications where id = any($1::uuid[])',
        [ids.map((r) => r.id as string)]
      )
      deletedRows += res.rowCount ?? 0
      if (ids.length < opts.batchSize) break
    }
    return { deletedRows, truncated }
  }

  async countCellStates(): Promise<number> {
    const [r] = await this.rows('select count(*)::int as n from plane_cells')
    return Number(r?.n ?? 0)
  }
}

/** Wrap the reference store so unimplemented port methods fail loudly (501). */
export function createPlaneStore(pool: Pool, options: PlaneStoreOptions = {}): OfControlStore {
  const impl = new PlaneStore(pool, options)
  return new Proxy(impl as unknown as OfControlStore, {
    get(target, prop, receiver) {
      // Never fake promise/JSON protocol members: a thenable proxy would
      // change how callers (and `await`) treat the store itself.
      if (typeof prop === 'symbol' || prop === 'then' || prop === 'toJSON') {
        return Reflect.get(target, prop, receiver)
      }
      const value = Reflect.get(target, prop, receiver)
      if (value !== undefined) return value
      return async () => {
        throw new OfControlError(
          501,
          `the reference plane does not implement store method ${String(prop)}`
        )
      }
    },
  })
}
