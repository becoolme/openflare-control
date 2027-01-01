import type { PoolClient } from 'pg'
import {
  OfControlError,
  parseStoredTrafficSplit,
  type OfBindingRecord,
  type OfCellCapabilities,
  type OfCellWorkerView,
  type OfStoreVersion,
} from 'openflare-control'
import { workerEnvRef } from './workerEnvRefs.js'
import type { Row } from './storeRows.js'
import { cellCapabilityMissingError } from './capabilityMissing.js'

export async function buildPlaneCellView(
  client: PoolClient,
  clusterId: string
): Promise<readonly OfCellWorkerView[]> {
  const queryRows = async (sql: string, params: unknown[] = []): Promise<Row[]> => {
    const res = await client.query(sql, params)
    return res.rows as Row[]
  }
  const rows = await queryRows(
    `select w.*, v.row as version_row,v.created_at as version_created_at,v.kv_binding_routes,v.r2_binding_routes,c.capabilities,
            exists(
              select 1 from plane_worker_moves m
               where m.worker_id=w.id and m.target_cell_id=$1
                 and m.state in ('PENDING','TARGET_APPLIED')
            ) as moving_to_cell
     from plane_workers w join plane_cells c on c.cluster_id=$1
     join plane_versions v on v.worker_id = w.id and v.version_id = w.active_version_id
     -- Two index-backed id sets (plane_workers_cluster and the partial
     -- plane_worker_moves_active) instead of an OR with a correlated
     -- EXISTS, which would scan every worker row on each render.
     where w.id in (
             select id from plane_workers
              where cluster_id=$1 and runtime='OF' and status='ACTIVE'
             union all
             select worker_id from plane_worker_moves
              where target_cell_id=$1 and state in ('PENDING','TARGET_APPLIED')
           )
       and w.runtime='OF' and w.status='ACTIVE'`,
    [clusterId]
  )
  const workerIds = rows.map((r) => String(r.id))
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
    const keyRows = await queryRows(
      `select worker_id, key from ${table} where worker_id = any($1::text[])`,
      [workerIds]
    )
    for (const row of keyRows) {
      const wid = String(row.worker_id)
      const entry = envKeys.get(wid) ?? { vars: [], secrets: [] }
      entry[field].push(String(row.key))
      envKeys.set(wid, entry)
    }
  }
  const d1Writers = new Map<string, { epoch: number; addr: string | null; insights: boolean }>()
  const d1Rows = await queryRows(
    `select database_id, writer_epoch, writer_addr, query_insights from plane_d1_databases where cluster_id=$1`,
    [clusterId]
  )
  for (const row of d1Rows) {
    d1Writers.set(String(row.database_id), {
      epoch: Number(row.writer_epoch ?? 1),
      addr: row.writer_addr == null ? null : String(row.writer_addr),
      insights: row.query_insights === true,
    })
  }
  // mTLS certificate rotation fences: the signed binding carries the
  // certificate row's live revision, so a rotation changes the signed bytes
  // and republishes every referencing Worker. Keyed by team+certificate —
  // certificates are team-scoped and never shared across teams.
  const mtlsRevisions = new Map<string, number>()
  for (const row of await queryRows(
    `select certificate_id, team_id, revision from plane_mtls_certificates
      where team_id in (select distinct team_id from plane_workers where id = any($1::text[]))`,
    [workerIds]
  ))
    mtlsRevisions.set(
      `${String(row.team_id)}\u0000${String(row.certificate_id)}`,
      Number(row.revision)
    )
  // SERVICE bindings to a same-environment standalone container become
  // CONTAINER_SERVICE (admission already refused cross-environment ones).
  const containerTargets = new Map<string, string>()
  for (const row of await queryRows(
    `select container_id, team_id, environment_id, name from plane_containers
      where cluster_id=$1 and deleted_at is null and status in ('ACTIVE','STOPPED')
        and active_deployment_id is not null`,
    [clusterId]
  ))
    containerTargets.set(
      `${String(row.environment_id)}\u0000${String(row.team_id)}:${String(row.name)}`,
      String(row.container_id)
    )
  const hydrateBindings = (
    workerId: string,
    teamId: string,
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
      if (binding.type === 'MTLS_CERTIFICATE') {
        const revision = mtlsRevisions.get(`${teamId}\u0000${binding.resourceId}`)
        // Admission, activation and delete-refusal all pin the certificate
        // under the team lock, so a missing row here means corruption or a
        // write that bypassed the lifecycle routes. Signing a wrong revision
        // would fail the binding closed provider-side anyway — refuse the
        // publication loudly instead of serving a broken generation.
        if (revision === undefined) {
          throw new OfControlError(
            409,
            `mTLS certificate ${binding.resourceId} referenced by binding ${binding.name} no longer exists`
          )
        }
        return { ...binding, certificateRevision: revision }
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
  // Hostnames, workflows and durable-object classes are fetched set-based —
  // one query each, keyed by the active worker ids — instead of three queries
  // per worker. This rebuild runs under the cell row lock on every publish
  // and renewal, so its round-trip count must stay constant as the number of
  // workers in the cell grows; ordering by worker keeps each worker's rows in
  // the same order the per-worker queries returned.
  const hostnamesByWorker = new Map<string, string[]>()
  const workflowsByWorker = new Map<string, Row[]>()
  const doClassesByWorker = new Map<string, Row[]>()
  const tcpRoutesByWorker = new Map<string, { port: number; allowCidrs: string[] }[]>()
  if (workerIds.length > 0) {
    // Inbound TCP routes render only while the feature is on for the
    // installation AND the worker's team (labs: both need an explicit row;
    // the stored overrides are the authority every replica shares) and the
    // worker lives on this cell. Turning either off drops the routes from
    // the next publication, so the cell closes the listeners.
    for (const row of await queryRows(
      `select r.worker_id, r.port, r.allow_cidrs
         from plane_worker_tcp_routes r
         join plane_workers w on w.id = r.worker_id and w.cluster_id = r.cluster_id
        where r.worker_id = any($1::text[]) and r.cluster_id = $2 and r.released_at is null
          and exists (select 1 from plane_feature_overrides o
                       where o.scope = 'instance' and o.scope_id = 'instance'
                         and o.feature_id = 'tcpIngress' and o.enabled)
          and exists (select 1 from plane_feature_overrides o
                       where o.scope = 'team' and o.scope_id = r.team_id
                         and o.feature_id = 'tcpIngress' and o.enabled)
        order by r.worker_id, r.port`,
      [workerIds, clusterId]
    )) {
      const wid = String(row.worker_id)
      const routes = tcpRoutesByWorker.get(wid) ?? []
      routes.push({ port: Number(row.port), allowCidrs: row.allow_cidrs as string[] })
      tcpRoutesByWorker.set(wid, routes)
    }
    for (const row of await queryRows(
      `select worker_id, hostname from plane_hostnames
        where worker_id = any($1::text[]) and status='VERIFIED' and route_enabled
        order by worker_id, hostname`,
      [workerIds]
    )) {
      const wid = String(row.worker_id)
      const hostnames = hostnamesByWorker.get(wid) ?? []
      hostnames.push(String(row.hostname))
      hostnamesByWorker.set(wid, hostnames)
    }
    for (const row of await queryRows(
      `select worker_id, name, binding, class_name, unique_key, limits_steps, service_worker_id,
              success_retention_ms, error_retention_ms, concurrency_limit,
              admission_mode, queue_depth_limit
         from plane_workflows
        where worker_id = any($1::text[]) and binding is not null and unique_key is not null
        order by worker_id, name`,
      [workerIds]
    )) {
      const wid = String(row.worker_id)
      const workflows = workflowsByWorker.get(wid) ?? []
      workflows.push(row)
      workflowsByWorker.set(wid, workflows)
    }
    for (const row of await queryRows(
      `select worker_id, class_name, unique_key, enable_sql, transfer_from_worker_id
         from plane_do_classes
        where worker_id = any($1::text[]) order by worker_id, class_name`,
      [workerIds]
    )) {
      const wid = String(row.worker_id)
      const doClasses = doClassesByWorker.get(wid) ?? []
      doClasses.push(row)
      doClassesByWorker.set(wid, doClasses)
    }
  }
  // Gradual deployments: resolve every split member's artifact digest in
  // one lateral batch. The control plane signs digests it looked up itself
  // — a client-supplied or stored digest on the worker row is never trusted.
  const splitsByWorker = new Map<
    string,
    { versionId: string; artifactDigest: string; percentage: number }[]
  >()
  if (workerIds.length > 0) {
    const memberCount = new Map<string, number>()
    for (const row of await queryRows(
      `select w.id as worker_id, entry.value->>'versionId' as version_id,
              (entry.value->>'percentage')::int as percentage, entry.ordinality as ord,
              v.row as version_row
         from plane_workers w
         cross join lateral jsonb_array_elements(
           case when jsonb_typeof(w.traffic_split) = 'array' then w.traffic_split else '[]'::jsonb end
         ) with ordinality as entry(value, ordinality)
         join plane_versions v on v.worker_id=w.id and v.version_id=entry.value->>'versionId'
        where w.id = any($1::text[])
        order by w.id, entry.ordinality`,
      [workerIds]
    )) {
      const wid = String(row.worker_id)
      const members = splitsByWorker.get(wid) ?? []
      members.push({
        versionId: String(row.version_id),
        artifactDigest: String((row.version_row as OfStoreVersion).bundleSha256),
        percentage: Number(row.percentage),
      })
      splitsByWorker.set(wid, members)
      memberCount.set(wid, (memberCount.get(wid) ?? 0) + 1)
    }
    // A member version row gone missing (manual database damage — the write
    // path validates membership in the activation transaction) must never
    // silently publish a partial weight set: drop the split projection and
    // serve the primary version whole instead of misrouting traffic.
    const rowsById = new Map(rows.map((r) => [String(r.id), r]))
    for (const wid of [...splitsByWorker.keys()]) {
      const declared = parseStoredTrafficSplit(rowsById.get(wid)?.traffic_split)
      if (!declared || declared.length !== (memberCount.get(wid) ?? 0)) splitsByWorker.delete(wid)
    }
  }
  const out: OfCellWorkerView[] = []
  for (const r of rows) {
    const version = r.version_row as OfStoreVersion
    // Cover previously selected versions and capabilities lost on downgrade.
    // Preserve the last accepted snapshot until the operator removes the unsupported binding.
    if (
      Object.keys(version.jsonVars ?? {}).length &&
      (r.capabilities as OfCellCapabilities | null)?.jsonBindings !== true
    )
      throw cellCapabilityMissingError(
        clusterId,
        ['jsonBindings'],
        r.capabilities,
        `Worker ${r.id} requires cell capability jsonBindings`
      )

    // Same fail-closed shape as jsonBindings: a cell that predates the
    // mtlsCertificate wire variant rejects the whole snapshot on parse, so
    // publishing must refuse rather than poison every tenant on the cell.
    if (
      (version.bindings ?? []).some((binding) => binding.type === 'MTLS_CERTIFICATE') &&
      (r.capabilities as OfCellCapabilities | null)?.mtlsCertificates !== true
    )
      throw cellCapabilityMissingError(
        clusterId,
        ['mtlsCertificates'],
        r.capabilities,
        `Worker ${r.id} requires cell capability mtlsCertificates`
      )
    const trafficSplit = splitsByWorker.get(String(r.id))
    if (
      trafficSplit &&
      (r.capabilities as OfCellCapabilities | null)?.versionTrafficSplits !== true
    )
      throw cellCapabilityMissingError(
        clusterId,
        ['versionTrafficSplits'],
        r.capabilities,
        `Worker ${r.id} requires cell capability versionTrafficSplits`
      )
    const hostnames = hostnamesByWorker.get(String(r.id)) ?? []
    const workflows = workflowsByWorker.get(String(r.id)) ?? []
    if (
      workflows.some(
        (workflow) => workflow.admission_mode != null || workflow.queue_depth_limit != null
      ) &&
      (r.capabilities as OfCellCapabilities | null)?.workflowsQueueAdmission !== true
    ) {
      throw cellCapabilityMissingError(
        clusterId,
        ['workflowsQueueAdmission'],
        r.capabilities,
        `Worker ${r.id} requires cell capability workflowsQueueAdmission`
      )
    }
    const doClasses = doClassesByWorker.get(String(r.id)) ?? []
    const declared = new Set(
      (version.bindings ?? []).map((b) => b.name).filter((n): n is string => typeof n === 'string')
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
        String(r.team_id),
        (r.environment_id as string | null) ?? null,
        [...(version.bindings ?? []), ...synthesized],
        r.kv_binding_routes as Record<string, string>,
        r.r2_binding_routes as Record<string, string>
      ),
      hostnames,
      crons: r.moving_to_cell === true && String(r.cluster_id) !== clusterId ? [] : version.crons,
      // Older cells reject the unknown field and refuse the whole snapshot,
      // so the generation is only rendered for cells that claim it.
      ...((r.capabilities as OfCellCapabilities | null)?.placementGeneration === true
        ? { placementGeneration: Number(r.placement_generation ?? 0) }
        : {}),
      // Same wire-compat rule: only cells claiming `tcpIngress` parse it.
      ...((r.capabilities as OfCellCapabilities | null)?.tcpIngress === true &&
      tcpRoutesByWorker.get(String(r.id))?.length
        ? { tcpRoutes: tcpRoutesByWorker.get(String(r.id))! }
        : {}),
      queueConsumers: version.queueConsumers ?? [],
      workflows: workflows.map((w) => ({
        name: String(w.name),
        binding: String(w.binding),
        className: String(w.class_name),
        uniqueKey: String(w.unique_key),
        limitsSteps: w.limits_steps == null ? null : Number(w.limits_steps),
        successRetentionMs: w.success_retention_ms == null ? null : Number(w.success_retention_ms),
        errorRetentionMs: w.error_retention_ms == null ? null : Number(w.error_retention_ms),
        concurrencyLimit: w.concurrency_limit == null ? null : Number(w.concurrency_limit),
        admissionMode: w.admission_mode == null ? null : String(w.admission_mode),
        queueDepthLimit: w.queue_depth_limit == null ? null : Number(w.queue_depth_limit),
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
      ...(trafficSplit ? { trafficSplit } : {}),
      changedAt: r.version_created_at as Date,
    } as OfCellWorkerView)
  }
  return out
}
