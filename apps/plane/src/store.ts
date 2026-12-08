/**
 * Postgres-backed reference store for the OSS plane.
 *
 * Scope: the cell channel (desired/ack/bundles/render-inputs) and the
 * minimal deploy path. Methods the single-owner plane does not need yet
 * (team quotas, DO/workflow management, assets manifests, auto-rollback
 * audit) are intentionally unimplemented and answer 501 through the proxy
 * below instead of pretending to work.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  collectCrossWorkerTargets,
  OF_DO_TOMBSTONE_MAX,
  OF_DO_TOMBSTONE_RETENTION_MS,
  OF_MAX_CONTAINER_DELETIONS,
  OfControlError,
  publicTcpCapabilityOf,
  type OfAckStatus,
  type OfAckTenantFailure,
  type OfBindingRecord,
  type OfAckWriteResult,
  type OfCellCapabilities,
  type OfContainerView,
  containerCapabilityNeeds,
  type OfCellTx,
  type OfQuotasRecord,
  type OfCellWorkerView,
  type OfControlStore,
  type OfCreateVersionInput,
  type OfDoMigrationInput,
  type OfStoreHostname,
  type OfStorePublication,
  type OfStorePublicationDetail,
  type OfStoreVersion,
  type OfStoreWorker,
  type OfStandaloneState,
  type OfStandaloneContainerView,
} from 'openflare-control'
import { CONTAINER_TOMBSTONE_RETENTION_MS, type ContainerSpec } from './containerSpec.js'
import { workerEnvRef } from './workerEnvRefs.js'
import { quotaNeeds } from './workerLimits.js'
import { claimHostname, normalizeHostname } from './hostnames.js'

type Row = Record<string, unknown>

/** Ledger rule for MIGRATIONS_APPLY acks: the cell executes migrations in
 * payload order and stops at the first failure, so only the reported prefix of
 * names declared by that op may be recorded. Undeclared or skipped reports are
 * dropped fail-closed; FAILED acks still carry their committed prefix. */
export function migrationLedgerNames(
  payload: unknown,
  result: unknown
): { names: string[]; dropped: number } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { names: [], dropped: 0 }
  }
  const applied = (result as { applied?: unknown }).applied
  if (
    !Array.isArray(applied) ||
    applied.length > 512 ||
    applied.some((name) => typeof name !== 'string')
  ) {
    return { names: [], dropped: 0 }
  }
  const declared = Array.isArray((payload as { migrations?: unknown })?.migrations)
    ? ((payload as { migrations: Array<{ name?: unknown }> }).migrations
        .map((migration) => migration.name)
        .filter((name): name is string => typeof name === 'string') ?? [])
    : []
  const reported = new Set(applied)
  const names: string[] = []
  for (const name of declared) {
    if (!reported.has(name)) break
    names.push(name)
  }
  return { names, dropped: Math.max(0, applied.length - names.length) }
}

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

interface AssetManifestPin {
  readonly teamId: string
  readonly digest: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Extract the exact `(tenant, manifest)` asset references that survived
 * desired-state validation and are therefore part of the envelope about to be
 * recorded. Malformed/non-asset entries are not pins; desired-state validation
 * is responsible for rejecting or excluding them before this point.
 */
function assetManifestPinsFromEnvelope(envelope: Record<string, unknown>): AssetManifestPin[] {
  const payload = isRecord(envelope.payload) ? envelope.payload : undefined
  const tenants = Array.isArray(payload?.tenants) ? payload.tenants : []
  const pins = new Map<string, AssetManifestPin>()
  for (const tenantValue of tenants) {
    if (!isRecord(tenantValue) || typeof tenantValue.tenantId !== 'string') continue
    const teamId = tenantValue.tenantId
    const workers = Array.isArray(tenantValue.workers) ? tenantValue.workers : []
    for (const workerValue of workers) {
      if (!isRecord(workerValue)) continue
      const bindings = Array.isArray(workerValue.bindings) ? workerValue.bindings : []
      for (const bindingValue of bindings) {
        if (!isRecord(bindingValue)) continue
        const digest = bindingValue.manifestDigest
        if (
          bindingValue.type === 'assets' &&
          typeof digest === 'string' &&
          /^[0-9a-f]{64}$/.test(digest)
        ) {
          pins.set(`${teamId}\0${digest}`, { teamId, digest })
        }
      }
    }
  }
  return [...pins.values()].sort((left, right) =>
    left.teamId === right.teamId
      ? left.digest < right.digest
        ? -1
        : left.digest > right.digest
          ? 1
          : 0
      : left.teamId < right.teamId
        ? -1
        : 1
  )
}

function assetObjectDigests(value: unknown, manifestDigest: string): string[] {
  if (!Array.isArray(value)) {
    throw new OfControlError(
      409,
      `asset manifest ${manifestDigest} has invalid object metadata`,
      'OF_ASSET_PUBLICATION_PIN_INVALID'
    )
  }
  const out = new Set<string>()
  for (const entry of value) {
    const digest = isRecord(entry) ? entry.digest : undefined
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new OfControlError(
        409,
        `asset manifest ${manifestDigest} has invalid object metadata`,
        'OF_ASSET_PUBLICATION_PIN_INVALID'
      )
    }
    out.add(digest)
  }
  return [...out].sort()
}

const mapPublication = (r: Row): OfStorePublicationDetail => ({
  id: r.id as string,
  cellId: r.cell_id as string,
  revision: Number(r.revision),
  payloadDigest: r.payload_digest as string,
  envelopeDigest: r.envelope_digest as string,
  clusterId: r.cell_id as string,
  envelope: r.envelope,
  publishedById: (r.published_by_id as string | null) ?? null,
  publishedBySource: (r.published_by_source as 'USER' | 'SYSTEM_RENEWAL') ?? 'USER',
  issuedAt: r.issued_at as Date,
  expiresAt: r.expires_at as Date,
  workerId: (r.worker_id as string | null) ?? null,
  versionId: (r.version_id as string | null) ?? null,
  cause: r.cause as string,
  ackStatus: r.ack_status as OfStorePublicationDetail['ackStatus'],
  ackedAt: (r.acked_at as Date | null) ?? null,
  ackRevision:
    r.ack_revision === null || r.ack_revision === undefined ? null : Number(r.ack_revision),
  ackEnvelopeDigest: (r.ack_envelope_digest as string | null) ?? null,
  ackReason: (r.ack_reason as string | null) ?? null,
  ackTenantFailures: (r.ack_tenant_failures as OfAckTenantFailure[] | null) ?? null,
})

async function dependentCounts(db: Pool | PoolClient, worker: string) {
  const {
    rows: [counts],
  } = await db.query<{ service: number; durableObject: number; workflow: number }>(
    `
    select count(*) filter(where d.kind='SERVICE')::int as service,
      count(*) filter(where d.kind='DO')::int as "durableObject",
      count(*) filter(where d.kind='WORKFLOW')::int as workflow
    from plane_worker_dependencies d join plane_workers t on t.id=d.target_id and t.cluster_id=d.cell_id
    where t.id=$1 and d.source_id<>t.id`,
    [worker]
  )
  return counts!
}

export class PlaneStore {
  constructor(readonly pool: Pool) {}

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
    await (client ?? this.pool).query(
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
    const updated = await this.pool.query(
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
        ack.reason ?? null,
        ack.tenantFailures === undefined ? null : JSON.stringify(ack.tenantFailures),
      ]
    )
    if (updated.rowCount === 1) return 'written'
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
    validateObjects?: () => Promise<void>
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
      await input.validateObjects?.()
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
      for (const objectDigest of objectPins) {
        const pinned = await client.query(
          `update plane_asset_objects
              set last_referenced_at=now()
            where team_id=$1 and digest=$2`,
          [input.teamId, objectDigest]
        )
        if ((pinned.rowCount ?? 0) !== 1) {
          throw new OfControlError(
            409,
            `Asset object is not registered: ${objectDigest}`,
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
    await this.runCellTransaction(clusterId, (tx) => tx.setCapabilities(caps))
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
      const ids = await this.rows(
        `select id from (
           select id, ack_status, row_number() over (partition by cell_id order by revision desc) as rn
           from plane_publications
         ) ranked
         where ack_status in ('APPLIED','REJECTED') and rn > $1 limit $2`,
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

  async ackD1Op(input: {
    seq: number
    status: string
    result: unknown
    error: string | null
  }): Promise<{ id: string; databaseId: string; kind: string; payload: unknown } | null> {
    const [r] = await this.rows(
      `update plane_d1_ops set status=$1, result=$2::jsonb, error=$3
        where cell_id=$4 and seq=$5 and status='PENDING'
        returning id, database_id, kind, payload`,
      [input.status, input.result ?? null, input.error, this.clusterId, input.seq]
    )
    if (!r) return null
    const op = {
      id: String(r.id),
      databaseId: String(r.database_id),
      kind: String(r.kind),
      payload: r.payload,
    }
    if (op.kind === 'MIGRATIONS_APPLY' && (input.status === 'DONE' || input.status === 'FAILED')) {
      // Serialize with migration dispatch, which takes the same database row
      // lock while it filters the ledger and inserts/reuses an op. The row may
      // already be gone after a successful DROP; then there is no database left
      // whose future incarnation could reuse this ledger.
      const locked = await this.rows(
        'select 1 from plane_d1_databases where database_id=$1 and cluster_id=$2 for update',
        [op.databaseId, this.clusterId]
      )
      if (locked.length > 0) {
        const ledger = migrationLedgerNames(op.payload, input.result)
        if (ledger.dropped > 0) {
          console.warn('[openflare-plane] d1 migration ack outside payload prefix dropped', {
            cellId: this.clusterId,
            opId: op.id,
            databaseId: op.databaseId,
            dropped: ledger.dropped,
          })
        }
        for (const name of ledger.names) {
          await this.rows(
            `insert into plane_d1_migrations (id, cell_id, database_id, name, op_id)
             values ($1,$2,$3,$4,$5)
             on conflict (database_id, name) do nothing`,
            [randomUUID(), this.clusterId, op.databaseId, name, op.id]
          )
        }
      }
    }
    return op
  }

  async applyD1Writer(input: {
    databaseId: string
    epoch: number
    writerAddr?: string | null
    lsn?: number | null
  }): Promise<boolean> {
    const rows = await this.rows(
      `update plane_d1_databases
          set writer_epoch=$2,
              writer_addr=coalesce($3, writer_addr),
              writer_lsn=coalesce($4, writer_lsn),
              writer_updated_at=now()
        where cluster_id=$1 and database_id=$5 and writer_epoch < $2
        returning database_id`,
      [this.clusterId, input.epoch, input.writerAddr ?? null, input.lsn ?? null, input.databaseId]
    )
    return rows.length > 0
  }

  async flagshipApps(): Promise<readonly { tenantId: string; appId: string; config: string }[]> {
    return (
      await this.rows(
        `select a.team_id, a.app_id, a.config
         from plane_flagship_apps a
        where a.team_id in (
          select distinct team_id from plane_workers
           where cluster_id=$1 and runtime='OF'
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
    const worker = await this.client.query(
      'update plane_workers set active_version_id=$2 where id=$1 returning id',
      [workerId, versionId]
    )
    if ((worker.rowCount ?? 0) === 0) {
      throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    }
    if ((worker.rowCount ?? 0) !== 1) {
      throw new OfControlError(
        500,
        'worker activation did not update exactly one row',
        'OF_ACTIVATION_ROW_COUNT_INVALID'
      )
    }
    const version = await this.client.query(
      `update plane_versions set status='ACTIVE' where worker_id=$1 and version_id=$2 returning version_id`,
      [workerId, versionId]
    )
    if ((version.rowCount ?? 0) === 0) {
      throw new OfControlError(404, 'Version not found', 'OF_VERSION_NOT_FOUND')
    }
    if ((version.rowCount ?? 0) !== 1) {
      throw new OfControlError(
        500,
        'version activation did not update exactly one row',
        'OF_ACTIVATION_ROW_COUNT_INVALID'
      )
    }
  }

  /** Reference-plane-only: revalidate queue/tail references against the
   * current rows while holding share locks, so a concurrent delete/suspend
   * cannot race activation. Kept off OfCellTx (reference-only hardening). */
  async assertVersionReferences(
    teamId: string,
    workerIdToActivate: string,
    version: {
      readonly versionId: string
      readonly quotas?: OfQuotasRecord | null
      readonly bindings?: readonly {
        readonly name?: string
        readonly type?: string
        readonly resourceId?: string
      }[]
      readonly varValues?: Readonly<Record<string, string>>
      readonly jsonVars?: Readonly<Record<string, unknown>> | null
      readonly versionMetadata?: string | null
      readonly queueConsumers?:
        | readonly {
            readonly queueId: string
            readonly queueName: string
            readonly deadLetterQueueId: string | null
          }[]
        | null
      readonly tailConsumers?: readonly string[] | null
      readonly streamingTailConsumers?: readonly string[] | null
      readonly containers?: readonly OfContainerView[] | null
    }
  ): Promise<void> {
    if (version.bindings?.some((b) => b.type === 'KV')) {
      const [missing] = await this.rows(
        `select r.key from plane_versions v
        cross join lateral jsonb_each_text(v.kv_binding_routes) r
        where v.worker_id=$1 and v.version_id=$2 and not exists (
          select 1 from plane_kv_namespaces n where n.team_id=$3 and n.cluster_id=$4
          and n.namespace_id=r.key and n.physical_id=r.value) limit 1`,
        [workerIdToActivate, version.versionId, teamId, this.clusterId]
      )
      if (missing) throw new OfControlError(409, 'KV namespace for this version no longer exists')
    }
    if (version.bindings?.some((b) => b.type === 'R2')) {
      const [missing] = await this.rows(
        `select r.key from plane_versions v cross join lateral jsonb_each_text(v.r2_binding_routes) r
         where v.worker_id=$1 and v.version_id=$2 and not exists (select 1 from plane_r2_buckets n
         where n.team_id=$3 and n.cluster_id=$4 and n.bucket_id=r.value and not exists (select 1 from plane_r2_mounts m where m.bucket_id=n.bucket_id and (not m.initialized or m.detach_op is not null))) limit 1`,
        [workerIdToActivate, version.versionId, teamId, this.clusterId]
      )
      if (missing)
        throw new OfControlError(409, 'R2 bucket for this version no longer exists or is not ready')
    }
    const needs = quotaNeeds(version.quotas)
    const hasJson = Object.keys(version.jsonVars ?? {}).length > 0
    const containerNeeds = containerCapabilityNeeds(version.containers)
    if (
      hasJson ||
      containerNeeds.containersDeclared ||
      version.versionMetadata ||
      needs.quotaDeviation ||
      needs.quotaOutboundDeviation
    ) {
      const [cell] = await this.rows(
        'select capabilities from plane_cells where cluster_id=$1 for share',
        [this.clusterId]
      )
      const caps = cell?.capabilities as OfCellCapabilities | null
      if (hasJson && caps?.jsonBindings !== true)
        throw new OfControlError(
          409,
          'Cell lacks capability: jsonBindings',
          'OF_CELL_CAPABILITY_MISSING'
        )
      if (caps) {
        const missing = []
        if (version.versionMetadata && !caps.versionMetadata) missing.push('versionMetadata')
        if (containerNeeds.containersDeclared && !caps.containers) missing.push('containers')
        if (containerNeeds.containerInstanceTypesDeclared && !caps.containerInstanceTypes)
          missing.push('containerInstanceTypes')
        if (containerNeeds.containerMaxInstancesDeclared && !caps.containerMaxInstances)
          missing.push('containerMaxInstances')
        if (
          containerNeeds.containerRegistryCredentialsDeclared &&
          !caps.containerRegistryCredentials
        )
          missing.push('containerRegistryCredentials')
        if (needs.quotaDeviation && !caps.quotas) missing.push('quotas')
        if (needs.quotaOutboundDeviation && !caps.quotasOutboundConnections)
          missing.push('quotasOutboundConnections')
        if (missing.length)
          throw new OfControlError(
            409,
            `Cell lacks capabilities: ${missing.join(', ')}`,
            'OF_CELL_CAPABILITY_MISSING'
          )
      }
    }
    for (const consumer of version.queueConsumers ?? []) {
      const [queue] = await this.rows(
        `select name,http_pull from plane_queues
          where queue_id=$1 and team_id=$2 and cluster_id=$3 for share`,
        [consumer.queueId, teamId, this.clusterId]
      )
      if (!queue) throw new OfControlError(409, 'Queue consumer target not found')
      if (queue.http_pull) throw new OfControlError(409, 'Queue has an HTTP pull consumer')
      if (String(queue.name) !== consumer.queueName) {
        throw new OfControlError(409, 'Queue consumer name does not match the target queue')
      }
      if (consumer.deadLetterQueueId !== null) {
        const [dlq] = await this.rows(
          `select 1 from plane_queues
            where queue_id=$1 and team_id=$2 and cluster_id=$3 for share`,
          [consumer.deadLetterQueueId, teamId, this.clusterId]
        )
        if (!dlq) throw new OfControlError(409, 'Dead-letter queue not found')
      }
    }
    const versionNames = new Set<string>()
    for (const binding of version.bindings ?? []) {
      if (typeof binding.name === 'string') versionNames.add(binding.name)
    }
    for (const name of Object.keys(version.jsonVars ?? {})) versionNames.add(name)
    for (const name of Object.keys(version.varValues ?? {})) versionNames.add(name)
    if (version.versionMetadata) versionNames.add(version.versionMetadata)
    const workflows = await this.rows(
      `select binding from plane_workflows where worker_id=$1 and binding is not null`,
      [workerIdToActivate]
    )
    for (const workflow of workflows) {
      if (versionNames.has(String(workflow.binding))) {
        throw new OfControlError(
          409,
          `Workflow binding "${String(workflow.binding)}" collides with the activated version`
        )
      }
    }

    for (const binding of version.bindings ?? []) {
      if (binding.type === 'FLAGSHIP' && typeof binding.resourceId === 'string') {
        const [app] = await this.rows(
          `select 1 from plane_flagship_apps
            where team_id=$1 and app_id=$2 for share`,
          [teamId, binding.resourceId]
        )
        if (!app) throw new OfControlError(409, 'Flagship app is no longer declared')
        continue
      }
      if (binding.type !== 'DO' || typeof binding.resourceId !== 'string') continue
      const sep = binding.resourceId.lastIndexOf(':')
      const declaringId = sep === -1 ? '' : binding.resourceId.slice(0, sep)
      const className = sep === -1 ? '' : binding.resourceId.slice(sep + 1)
      const [declaringWorker] = await this.rows(
        `select id from plane_workers
          where id=$1 and team_id=$2 and cluster_id=$3 for share`,
        [declaringId, teamId, this.clusterId]
      )
      if (!declaringWorker) {
        throw new OfControlError(409, 'DO binding declaring worker is not in this team/cell')
      }
      const [declared] = await this.rows(
        `select 1 from plane_do_classes
          where worker_id=$1 and class_name=$2 for share`,
        [declaringId, className]
      )
      if (!declared) {
        throw new OfControlError(409, `Durable Object class is not declared: ${className}`)
      }
    }

    const tailIds = [...(version.tailConsumers ?? []), ...(version.streamingTailConsumers ?? [])]
    if (tailIds.length === 0) return
    const found = await this.rows(
      `select id from plane_workers
        where id = any($1::text[]) and team_id=$2 and cluster_id=$3
          and runtime='OF' and status='ACTIVE' and active_version_id is not null
        for share`,
      [tailIds, teamId, this.clusterId]
    )
    if (found.length !== tailIds.length) {
      throw new OfControlError(409, 'Tail consumer target is not an active worker')
    }
  }

  /** Reference-plane-only helper used to validate the complete env namespace
   * at activation time. Secrets are persistent worker state and can change
   * after a version was created, so creation-time validation alone is not
   * sufficient for rollback/staged activation. */
  async workerSecretCount(workerId: string): Promise<number> {
    const [row] = await this.rows(
      'select count(*) as count from plane_secrets where worker_id=$1',
      [workerId]
    )
    return Number(row?.count ?? 0)
  }

  /** Reference-plane-only: replace the worker's render-input vars with the
   * activated version's values inside the same cell transaction. Kept off
   * OfCellTx so other store implementations are not forced to grow it. */
  async applyVersionVars(workerId: string, vars: Readonly<Record<string, string>>): Promise<void> {
    await this.client.query('delete from plane_vars where worker_id=$1', [workerId])
    for (const [key, value] of Object.entries(vars)) {
      await this.client.query(
        `insert into plane_vars (worker_id, key, value) values ($1,$2,$3)
         on conflict (worker_id, key) do update set value=excluded.value`,
        [workerId, key, value]
      )
    }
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
    await this.client.query('delete from plane_cell_ops where worker_id=$1', [workerId])
  }

  async pendingDoTombstones(
    now: Date
  ): Promise<readonly import('openflare-control').OfDoTombstoneView[]> {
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
  /** Standalone containers + their networks + tombstones for this cell
   * (contract §Wire format). Lazily turns volumes whose retention window has
   * passed into purge tombstones, and refuses (never drops) when the cell's
   * ACK lacks `standaloneContainers`. */
  async standaloneState(now: Date): Promise<OfStandaloneState> {
    const expired = await this.rows(
      `update plane_container_volumes set purged_at=$2
        where cluster_id=$1 and purged_at is null and retain_until is not null and retain_until <= $2
        returning team_id, container_id, volume_id`,
      [this.clusterId, now]
    )
    if (expired.length) {
      const [cell] = await this.rows('select revision from plane_cells where cluster_id=$1', [
        this.clusterId,
      ])
      for (const row of expired)
        await this.client.query(
          `insert into plane_container_deletions (team_id, cluster_id, container_id, volume_id, revision)
           values ($1,$2,$3,$4,$5)`,
          [
            row.team_id,
            this.clusterId,
            row.container_id,
            row.volume_id,
            Number(cell?.revision ?? 0),
          ]
        )
    }
    await this.client.query(
      'delete from plane_container_deletions where cluster_id=$1 and created_at < $2',
      [this.clusterId, new Date(now.getTime() - CONTAINER_TOMBSTONE_RETENTION_MS)]
    )
    // A tombstone carried by a rejected, expired or superseded publication
    // must be retried. Rows from a still-PENDING publication are re-emitted
    // first (every snapshot is a complete replacement and the cell may apply
    // only the newest revision), with any free slots filled by new tombstones.
    // Once the delivery is APPLIED/ACKED those rows stay out and the next
    // publication carries the remainder.
    await this.client.query(
      `update plane_container_deletions d set delivered_revision=null
        where d.cluster_id=$1 and d.delivered_revision is not null
          and not exists (
            select 1 from plane_publications p
             where p.cell_id=d.cluster_id and p.revision=d.delivered_revision
               and p.ack_status in ('PENDING','ACKED','APPLIED')
          )`,
      [this.clusterId]
    )
    const tombstones = await this.rows(
      `with inflight as (
         select d.id
           from plane_container_deletions d
           join plane_publications p
             on p.cell_id=d.cluster_id and p.revision=d.delivered_revision
          where d.cluster_id=$1 and p.ack_status='PENDING'
       )
       select d.id, d.team_id, d.container_id, d.volume_id, d.revision
         from plane_container_deletions d
        where d.cluster_id=$1
          and (d.id in (select id from inflight) or d.delivered_revision is null)
        order by
          case when d.id in (select id from inflight) then 0 else 1 end,
          d.created_at,
          d.id
        limit $2`,
      [this.clusterId, OF_MAX_CONTAINER_DELETIONS]
    )
    const live = await this.rows(
      `select c.container_id, c.team_id, c.environment_id, c.name, c.active_deployment_id,
              d.spec, e.egress_mode
         from plane_containers c
         join plane_container_deployments d on d.deployment_id = c.active_deployment_id
         join plane_project_environments e on e.environment_id = c.environment_id
        where c.cluster_id=$1 and c.deleted_at is null and c.status='ACTIVE'
        order by c.container_id`,
      [this.clusterId]
    )
    const caps = await this.standaloneCapabilities()
    if ((live.length || tombstones.length) && caps?.standaloneContainers !== true)
      throw new OfControlError(
        409,
        'Cell lacks capability: standaloneContainers',
        'standalone_containers_unsupported'
      )
    if (
      caps?.containerTcpPorts !== true &&
      live.some((r) => (r.spec as ContainerSpec).ports.some((p) => p.protocol === 'tcp'))
    )
      throw new OfControlError(
        409,
        'Cell lacks capability: containerTcpPorts',
        'container_tcp_ports_unsupported'
      )
    const ids = live.map((r) => String(r.container_id))
    // Public TCP exposures render only while the cell serves them and the
    // allocated port is still inside its pool; otherwise they are SUSPENDED
    // (kept, shown in the API) without failing the publication.
    const publicTcpPool = publicTcpCapabilityOf(caps)
    const publicPortRows = publicTcpPool
      ? await this.rows(
          `select container_id, port_name, host_port, allow_cidrs from plane_container_public_ports
            where cluster_id=$1 and released_at is null and container_id = any($2::text[])
              and host_port between $3 and $4
            order by container_id, port_name`,
          [this.clusterId, ids, publicTcpPool.portRange[0], publicTcpPool.portRange[1]]
        )
      : []
    // Sequential: `this` runs on one transaction client.
    const secretRows = await this.rows(
      `select container_id, key, as_file from plane_container_secrets
        where container_id = any($1::text[]) order by container_id, key`,
      [ids]
    )
    const routeRows = await this.rows(
      `select container_id, hostname, container_port from plane_hostnames
        where container_id = any($1::text[]) and status='VERIFIED' and route_enabled
        order by hostname`,
      [ids]
    )
    const volumeRows = await this.rows(
      `select container_id, volume_id, name from plane_container_volumes
        where container_id = any($1::text[]) and deleted_at is null`,
      [ids]
    )
    const group = (rows: Row[]) => {
      const out = new Map<string, Row[]>()
      for (const row of rows) {
        const id = String(row.container_id)
        out.set(id, [...(out.get(id) ?? []), row])
      }
      return out
    }
    const secretsBy = group(secretRows)
    const routesBy = group(routeRows)
    const volumesBy = group(volumeRows)
    const publicPortsBy = group(publicPortRows)
    const networks = new Map<
      string,
      { tenantId: string; networkId: string; egress: 'internet' | 'none' }
    >()
    const containers: OfStandaloneContainerView[] = []
    for (const row of live) {
      const id = String(row.container_id)
      const tenantId = String(row.team_id)
      const networkId = String(row.environment_id)
      networks.set(networkId, {
        tenantId,
        networkId,
        egress: row.egress_mode === 'none' ? 'none' : 'internet',
      })
      const spec = row.spec as ContainerSpec
      const volumeIds = new Map(
        (volumesBy.get(id) ?? []).map((v) => [String(v.name), String(v.volume_id)])
      )
      const tcpPortNames = new Set(
        spec.ports.filter((p) => p.protocol === 'tcp').map((p) => p.name)
      )
      const publicTcp = (publicPortsBy.get(id) ?? [])
        .filter((r) => tcpPortNames.has(String(r.port_name)))
        .map((r) => ({
          portName: String(r.port_name),
          hostPort: Number(r.host_port),
          allowCidrs: (r.allow_cidrs as string[]) ?? [],
        }))
      containers.push({
        tenantId,
        containerId: id,
        name: String(row.name),
        networkId,
        deploymentId: String(row.active_deployment_id),
        image: spec.image,
        ...(spec.imageCredentialRef ? { imageCredentialRef: spec.imageCredentialRef } : {}),
        ...(spec.command?.length ? { command: spec.command } : {}),
        ...(spec.args?.length ? { args: spec.args } : {}),
        env: [
          ...spec.env.map((e) => ({ name: e.name, value: e.value })),
          ...(secretsBy.get(id) ?? []).map((sec) => ({
            name: String(sec.key),
            secretRef: `ctrsec:${id}:${String(sec.key)}`,
            ...(sec.as_file === true ? { asFile: true } : {}),
          })),
        ],
        ports: spec.ports,
        routes: (routesBy.get(id) ?? []).map((r) => ({
          hostname: String(r.hostname),
          portName: String(r.container_port),
        })),
        ...(publicTcp.length ? { publicTcp } : {}),
        instance: spec.instance,
        replicas: spec.replicas,
        ...(spec.healthCheck ? { healthCheck: spec.healthCheck } : {}),
        volumes: spec.volumes.flatMap((v) => {
          const volumeId = volumeIds.get(v.name)
          return volumeId ? [{ volumeId, mountPath: v.mountPath, readOnly: v.readOnly }] : []
        }),
        restartPolicy: spec.restartPolicy,
        ...(spec.readonlyRootfs ? { readonlyRootfs: true } : {}),
      })
    }
    const workerNetworks: Record<string, string> = {}
    if (networks.size) {
      const workers = await this.rows(
        `select id, environment_id from plane_workers
          where cluster_id=$1 and environment_id = any($2::text[]) and status <> 'DELETED'`,
        [this.clusterId, [...networks.keys()]]
      )
      for (const w of workers) workerNetworks[String(w.id)] = String(w.environment_id)
    }
    return {
      networks: [...networks.values()],
      workerNetworks,
      containers,
      containerDeletions: tombstones.map((t) => ({
        tenantId: String(t.team_id),
        containerId: String(t.container_id),
        ...(t.volume_id ? { volumeId: String(t.volume_id) } : {}),
        revision: Number(t.revision),
      })),
      containerDeletionIds: tombstones.map((t) => Number(t.id)),
    }
  }

  async recordContainerDeletionDelivery(
    revision: number,
    deletionIds: readonly number[]
  ): Promise<void> {
    if (deletionIds.length === 0) return
    await this.client.query(
      `update plane_container_deletions d set delivered_revision=$2
        where d.cluster_id=$1 and d.id = any($3::bigint[])
          and (
            d.delivered_revision is null
            or exists (
              select 1 from plane_publications p
               where p.cell_id=d.cluster_id and p.revision=d.delivered_revision
                 and p.ack_status='PENDING'
            )
          )`,
      [this.clusterId, revision, deletionIds]
    )
  }

  async hasStandaloneCapability(): Promise<boolean> {
    return (await this.standaloneCapabilities())?.standaloneContainers === true
  }

  async standaloneCapabilities(): Promise<OfCellCapabilities | null> {
    const [cell] = await this.rows(
      'select capabilities from plane_cells where cluster_id=$1 for share',
      [this.clusterId]
    )
    return (cell?.capabilities as OfCellCapabilities | null) ?? null
  }

  async assertServiceTargetsInTx(workerId: string, versionId: string): Promise<void> {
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
        `select name, environment_id from plane_containers
          where team_id=$1 and cluster_id=$2 and deleted_at is null and name = any($3::text[])
          order by container_id for share`,
        [team, this.clusterId, serviceNames]
      )
      const sameEnv = new Set<string>()
      for (const c of ctrs) {
        const id = `${team}:${String(c.name)}`
        if (version.environment_id && c.environment_id === version.environment_id) sameEnv.add(id)
        else otherEnvContainers.add(id)
      }
      refs = refs.filter((ref) => !(ref.kind === 'service' && sameEnv.has(ref.workerId)))
      if (!refs.length) return
    }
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
    const claim = await claimHostname(this.client, input)
    return {
      id: claim.id,
      hostname: claim.hostname,
      status: claim.status,
      kind: claim.kind,
    }
  }

  async promoteHostnameToManaged(
    hostnameOrInput: string | { workerId: string; hostname: string },
    positionalWorkerId?: string
  ): Promise<OfStoreHostname | null> {
    const input =
      typeof hostnameOrInput === 'string'
        ? { hostname: hostnameOrInput, workerId: positionalWorkerId }
        : hostnameOrInput
    if (!input.workerId) throw new OfControlError(500, 'workerId is required')
    const normalized = normalizeHostname(input.hostname)
    const [existing] = await this.rows(
      'select 1 from plane_hostnames where hostname=$1 and worker_id=$2',
      [normalized, input.workerId]
    )
    if (!existing) return null
    const claim = await claimHostname(this.client, {
      workerId: input.workerId,
      hostname: normalized,
      status: 'VERIFIED',
      kind: 'MANAGED',
    })
    return {
      id: claim.id,
      hostname: claim.hostname,
      status: claim.status,
      kind: claim.kind,
    }
  }

  async deleteHostname(hostname: string, workerId: string): Promise<boolean> {
    const res = await this.client.query(
      'delete from plane_hostnames where hostname=$1 and worker_id=$2',
      [normalizeHostname(hostname), workerId]
    )
    return (res.rowCount ?? 0) > 0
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
    await this.client.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      this.clusterId,
      caps,
    ])
  }

  async cellView(): Promise<readonly OfCellWorkerView[]> {
    const rows = await this.rows(
      `select w.*, v.row as version_row,v.created_at as version_created_at,v.kv_binding_routes,v.r2_binding_routes,c.capabilities
       from plane_workers w join plane_cells c on c.cluster_id=w.cluster_id
       join plane_versions v on v.worker_id = w.id and v.version_id = w.active_version_id
       where w.cluster_id=$1 and w.runtime='OF' and w.status='ACTIVE'`,
      [this.clusterId]
    )
    /* Env keys are worker-level hot state: a var/secret written through the
     * console must reach the worker without a redeploy, so every row becomes
     * a binding declaration here (values resolve per-generation through the
     * render inputs). Write-side validation (config.ts) already guarantees
     * the key is a valid binding name and cannot collide with a
     * version-declared binding, jsonVar, versionMetadata or workflow name;
     * the name check below is belt-and-braces for rows that predate it. */
    const envKeys = new Map<string, { vars: string[]; secrets: string[] }>()
    for (const [table, field] of [
      ['plane_vars', 'vars'],
      ['plane_secrets', 'secrets'],
    ] as const) {
      const keyRows = await this.rows(
        `select worker_id, key from ${table} where worker_id in
           (select id from plane_workers where cluster_id=$1)`,
        [this.clusterId]
      )
      for (const row of keyRows) {
        const wid = String(row.worker_id)
        const entry = envKeys.get(wid) ?? { vars: [], secrets: [] }
        entry[field].push(String(row.key))
        envKeys.set(wid, entry)
      }
    }
    const d1Writers = new Map<string, { epoch: number; addr: string | null; insights: boolean }>()
    const d1Rows = await this.rows(
      `select database_id, writer_epoch, writer_addr, query_insights from plane_d1_databases where cluster_id=$1`,
      [this.clusterId]
    )
    for (const row of d1Rows) {
      d1Writers.set(String(row.database_id), {
        epoch: Number(row.writer_epoch ?? 1),
        addr: row.writer_addr == null ? null : String(row.writer_addr),
        insights: row.query_insights === true,
      })
    }
    // SERVICE bindings to a same-environment standalone container become
    // CONTAINER_SERVICE (admission already refused cross-environment ones).
    const containerTargets = new Map<string, string>()
    for (const row of await this.rows(
      `select container_id, team_id, environment_id, name from plane_containers
        where cluster_id=$1 and deleted_at is null and status='ACTIVE'
          and active_deployment_id is not null`,
      [this.clusterId]
    ))
      containerTargets.set(
        `${String(row.environment_id)}\u0000${String(row.team_id)}:${String(row.name)}`,
        String(row.container_id)
      )
    const hydrateBindings = (
      workerId: string,
      environmentId: string | null,
      bindings: readonly OfBindingRecord[],
      kvRoutes: Record<string, string>,
      r2Routes: Record<string, string>
    ): OfBindingRecord[] =>
      bindings.map((binding) => {
        if (binding.type === 'SERVICE' && environmentId) {
          const containerId = containerTargets.get(`${environmentId}\u0000${binding.resourceId}`)
          if (containerId) {
            const entrypoint = (binding as { entrypoint?: unknown }).entrypoint
            return {
              type: 'CONTAINER_SERVICE',
              name: binding.name,
              resourceId: containerId,
              permissionRead: binding.permissionRead,
              permissionWrite: binding.permissionWrite,
              ...(typeof entrypoint === 'string' && entrypoint ? { portName: entrypoint } : {}),
            }
          }
        }
        if (binding.type === 'VAR' || binding.type === 'SECRET')
          return { ...binding, resourceId: workerEnvRef(workerId, binding.resourceId) }
        if (binding.type === 'KV' && Object.hasOwn(kvRoutes, binding.resourceId))
          return { ...binding, resourceId: kvRoutes[binding.resourceId]! }
        if (binding.type === 'R2' && Object.hasOwn(r2Routes, binding.resourceId))
          return { ...binding, resourceId: r2Routes[binding.resourceId]! }
        if (binding.type !== 'D1') return binding
        const writer = d1Writers.get(binding.resourceId)
        if (!writer) return binding
        return {
          ...binding,
          epoch: writer.epoch,
          ...(writer.addr ? { writerAddr: writer.addr } : {}),
          ...(writer.insights ? { queryInsights: true } : {}),
        }
      })
    const out: OfCellWorkerView[] = []
    for (const r of rows) {
      const version = r.version_row as OfStoreVersion
      // Cover previously selected versions and capabilities lost on downgrade.
      // Preserve the last accepted snapshot until the operator removes the unsupported binding.
      if (
        Object.keys(version.jsonVars ?? {}).length &&
        (r.capabilities as OfCellCapabilities | null)?.jsonBindings !== true
      )
        throw new OfControlError(
          409,
          `Worker ${r.id} requires cell capability jsonBindings`,
          'OF_CELL_CAPABILITY_MISSING'
        )
      const hostnames = await this.rows(
        `select hostname from plane_hostnames where worker_id=$1 and status='VERIFIED' and route_enabled`,
        [r.id as string]
      )
      const workflows = await this.rows(
        `select name, binding, class_name, unique_key, limits_steps, service_worker_id,
                success_retention_ms, error_retention_ms, concurrency_limit
           from plane_workflows
          where worker_id=$1 and binding is not null and unique_key is not null
          order by name`,
        [r.id as string]
      )
      const doClasses = await this.rows(
        `select class_name, unique_key, enable_sql, transfer_from_worker_id
           from plane_do_classes
          where worker_id=$1 order by class_name`,
        [r.id as string]
      )
      const declared = new Set(
        (version.bindings ?? [])
          .map((b) => b.name)
          .filter((n): n is string => typeof n === 'string')
      )
      const env = envKeys.get(r.id as string)
      const synthesized: OfBindingRecord[] = []
      for (const key of env?.vars ?? []) {
        if (!declared.has(key))
          synthesized.push({
            type: 'VAR',
            name: key,
            resourceId: key,
            permissionRead: true,
            permissionWrite: true,
          })
      }
      for (const key of env?.secrets ?? []) {
        if (!declared.has(key))
          synthesized.push({
            type: 'SECRET',
            name: key,
            resourceId: key,
            permissionRead: true,
            permissionWrite: true,
          })
      }
      out.push({
        workerId: r.id as string,
        teamId: r.team_id as string,
        name: r.name as string,
        versionId: r.active_version_id as string,
        tag: version.tag ?? '',
        artifactDigest: version.bundleSha256,
        compatibilityDate: version.compatibilityDate,
        compatibilityFlags: version.compatibilityFlags,
        bindings: hydrateBindings(
          String(r.id),
          (r.environment_id as string | null) ?? null,
          [...(version.bindings ?? []), ...synthesized],
          r.kv_binding_routes as Record<string, string>,
          r.r2_binding_routes as Record<string, string>
        ),
        hostnames: hostnames.map((h) => h.hostname as string),
        crons: version.crons,
        queueConsumers: version.queueConsumers ?? [],
        workflows: workflows.map((w) => ({
          name: String(w.name),
          binding: String(w.binding),
          className: String(w.class_name),
          uniqueKey: String(w.unique_key),
          limitsSteps: w.limits_steps == null ? null : Number(w.limits_steps),
          successRetentionMs:
            w.success_retention_ms == null ? null : Number(w.success_retention_ms),
          errorRetentionMs: w.error_retention_ms == null ? null : Number(w.error_retention_ms),
          concurrencyLimit: w.concurrency_limit == null ? null : Number(w.concurrency_limit),
          serviceWorkerId: (w.service_worker_id as string | null) ?? null,
        })),
        durableObjectClasses: doClasses.map((c) => ({
          className: String(c.class_name),
          uniqueKey: String(c.unique_key),
          enableSql: c.enable_sql === true,
          ...(c.transfer_from_worker_id
            ? { transferFromWorkerId: String(c.transfer_from_worker_id) }
            : {}),
        })),
        tailConsumers: version.tailConsumers ?? [],
        streamingTailConsumers: version.streamingTailConsumers ?? [],
        versionMetadata: version.versionMetadata ?? null,
        observability: version.observability ?? null,
        cache: version.cache ?? null,
        jsonVars: version.jsonVars ?? null,
        quotas: version.quotas,
        assetsRouting: version.assetsRouting ?? null,
        assetsRunWorkerFirst: version.assetsRunWorkerFirst ?? [],
        assetsBasePath: version.assetsBasePath ?? null,
        ...(version.containers?.length ? { containers: version.containers } : {}),
        changedAt: r.version_created_at as Date,
      } as OfCellWorkerView)
    }
    return out
  }

  async createPublication(input: {
    cause: string
    workerId?: string | null
    versionId?: string
    publishedById: string | null
    publishedBySource?: 'USER' | 'SYSTEM_RENEWAL'
    revision: number
    envelope: Record<string, unknown>
    payloadDigest: string
    envelopeDigest: string
    issuedAt: Date
    expiresAt: Date
  }): Promise<OfStorePublication> {
    // Pin asset rows in the same transaction — and before inserting the
    // publication row — so retention's row-lock recheck can order itself either
    // before this first use (its delete wins and this publish fails) or after
    // it (the pin becomes visible and the bytes survive). Updating in sorted
    // order also gives cross-cell publications a deterministic lock order.
    const manifestPins = assetManifestPinsFromEnvelope(input.envelope)
    const objectPins = new Map<string, { teamId: string; digest: string }>()
    for (const pin of manifestPins) {
      const updated = await this.rows(
        `update plane_asset_manifests
            set last_referenced_at=now()
          where team_id=$1 and digest=$2
          returning objects`,
        [pin.teamId, pin.digest]
      )
      if (updated.length !== 1) {
        throw new OfControlError(
          409,
          `asset manifest is no longer registered: ${pin.digest}`,
          'OF_ASSET_PUBLICATION_PIN_MISSING'
        )
      }
      for (const objectDigest of assetObjectDigests(updated[0]!.objects, pin.digest)) {
        objectPins.set(`${pin.teamId}\0${objectDigest}`, {
          teamId: pin.teamId,
          digest: objectDigest,
        })
      }
    }
    for (const pin of [...objectPins.values()].sort((left, right) =>
      `${left.teamId}\0${left.digest}` < `${right.teamId}\0${right.digest}` ? -1 : 1
    )) {
      const updated = await this.rows(
        `update plane_asset_objects
            set last_referenced_at=now()
          where team_id=$1 and digest=$2
          returning digest`,
        [pin.teamId, pin.digest]
      )
      if (updated.length !== 1) {
        throw new OfControlError(
          409,
          `asset object is no longer registered: ${pin.digest}`,
          'OF_ASSET_PUBLICATION_PIN_MISSING'
        )
      }
    }
    const [r] = await this.rows(
      `insert into plane_publications
        (cell_id, revision, envelope, payload_digest, envelope_digest, cause, worker_id, version_id,
         published_by_id, published_by_source, issued_at, expires_at, scoped_worker_env)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true)
       returning *`,
      [
        this.cellId,
        input.revision,
        JSON.stringify(input.envelope),
        input.payloadDigest,
        input.envelopeDigest,
        input.cause,
        input.workerId ?? null,
        input.versionId ?? null,
        input.publishedById,
        input.publishedBySource ?? 'USER',
        input.issuedAt,
        input.expiresAt,
      ]
    )
    const pub = mapPublication(r!)
    return {
      id: pub.id,
      cellId: pub.cellId,
      revision: pub.revision,
      payloadDigest: pub.payloadDigest,
      envelopeDigest: pub.envelopeDigest,
    }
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

/** Wrap the reference store so unimplemented port methods fail loudly (501). */
export function createPlaneStore(pool: Pool): OfControlStore {
  const impl = new PlaneStore(pool)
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
