import type { PoolClient } from 'pg'
import {
  OF_MAX_CONTAINER_DELETIONS,
  OfControlError,
  publicTcpCapabilityOf,
  type OfCellCapabilities,
  type OfStandaloneContainerView,
  type OfStandaloneState,
} from 'openflare-control'
import { CONTAINER_TOMBSTONE_RETENTION_MS, type ContainerSpec } from './containerSpec.js'
import {
  CONTAINER_MIGRATION_SOURCE_SHADOW_STATES,
  CONTAINER_MIGRATION_TARGET_SHADOW_STATES,
  parseMigrationEnvSecretMeta,
  type ContainerMigrationEnvSecretMeta,
} from './containerMigrationShadow.js'
import type { Row } from './storeRows.js'
import { cellCapabilityMissingError } from './capabilityMissing.js'

async function queryRows(client: PoolClient, sql: string, params: unknown[] = []): Promise<Row[]> {
  const res = await client.query(sql, params)
  return res.rows as Row[]
}

/** Standalone containers + their networks + tombstones for this cell
 * (contract §Wire format). Lazily turns volumes whose retention window has
 * passed into purge tombstones, and refuses (never drops) when the cell's
 * ACK lacks `standaloneContainers`. */
export async function planeCellStandaloneState(
  client: PoolClient,
  clusterId: string,
  now: Date
): Promise<OfStandaloneState> {
  const expired = await queryRows(
    client,
    `update plane_container_volumes set purged_at=$2
      where cluster_id=$1 and purged_at is null and retain_until is not null and retain_until <= $2
      returning team_id, container_id, volume_id`,
    [clusterId, now]
  )
  if (expired.length) {
    const [cell] = await queryRows(client, 'select revision from plane_cells where cluster_id=$1', [
      clusterId,
    ])
    for (const row of expired)
      await client.query(
        `insert into plane_container_deletions (team_id, cluster_id, container_id, volume_id, revision)
         values ($1,$2,$3,$4,$5)`,
        [row.team_id, clusterId, row.container_id, row.volume_id, Number(cell?.revision ?? 0)]
      )
  }
  await client.query(
    'delete from plane_container_deletions where cluster_id=$1 and created_at < $2',
    [clusterId, new Date(now.getTime() - CONTAINER_TOMBSTONE_RETENTION_MS)]
  )
  // A tombstone carried by a rejected, expired or superseded publication
  // must be retried. Rows from a still-PENDING publication are re-emitted
  // first (every snapshot is a complete replacement and the cell may apply
  // only the newest revision), with any free slots filled by new tombstones.
  // Once the delivery is APPLIED/ACKED those rows stay out and the next
  // publication carries the remainder.
  await client.query(
    `update plane_container_deletions d set delivered_revision=null
      where d.cluster_id=$1 and d.delivered_revision is not null
        and not exists (
          select 1 from plane_publications p
           where p.cell_id=d.cluster_id and p.revision=d.delivered_revision
             and p.ack_status in ('PENDING','ACKED','APPLIED')
        )`,
    [clusterId]
  )
  const tombstones = await queryRows(
    client,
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
    [clusterId, OF_MAX_CONTAINER_DELETIONS]
  )
  // Retention expiry is part of the complete desired-state replacement:
  // the first publication rendered after the deadline omits the source
  // shadow and records that desired-state cleanup in the same transaction.
  // Runner convergence remains publication-driven; this flag is control-plane
  // evidence, never a claim that the cell already applied the removal.
  await client.query(
    `update plane_container_migrations
        set source_cleanup_state='cleaned', updated_at=now()
      where source_cell_id=$1
        and state = any($2::text[])
        and source_cleanup_state='retained'
        and source_retain_until is not null
        and source_retain_until <= $3`,
    [clusterId, [...CONTAINER_MIGRATION_SOURCE_SHADOW_STATES], now]
  )
  const live = await queryRows(
    client,
    `select c.container_id, c.team_id, c.environment_id, c.name, c.active_deployment_id, c.status,
            d.spec, e.egress_mode
       from plane_containers c
       join plane_container_deployments d on d.deployment_id = c.active_deployment_id
       join plane_project_environments e on e.environment_id = c.environment_id
      where c.cluster_id=$1 and c.deleted_at is null and c.status in ('ACTIVE','STOPPED')
        and d.status='ACTIVE' and d.spec is not null
      order by c.container_id`,
    [clusterId]
  )
  // Migration target shadows use the same container id while canonical
  // placement still names the source cell. They are deliberately missing
  // routes/public TCP before cutover; their env secret key metadata comes
  // from the migration row so this projection never decrypts the sealed
  // snapshot merely to build secret references.
  const shadows = await queryRows(
    client,
    `select c.container_id, c.team_id, c.environment_id, c.name,
            mig.deployment_id, mig.env_secret_meta, d.spec, d.status as deployment_status,
            d.freeze_state, e.egress_mode
       from plane_container_migrations mig
       join plane_containers c on c.container_id=mig.container_id
       join plane_project_environments e on e.environment_id=c.environment_id
       left join plane_container_deployments d
         on d.deployment_id=mig.deployment_id and d.container_id=mig.container_id
      where mig.target_cell_id=$1 and mig.state = any($2::text[])
        and c.cluster_id <> $1 and c.deleted_at is null and c.status in ('ACTIVE','STOPPED')
      order by c.container_id`,
    [clusterId, [...CONTAINER_MIGRATION_TARGET_SHADOW_STATES]]
  )
  // After placement moves, the source keeps a migration-frozen stopped
  // projection until its retention deadline. It is the same workload shape
  // the source ran while quiesced: frozen deployment/spec/secret references,
  // no public TCP, and zero replicas through `stopped: true`. Canonical
  // placement is excluded so the entry never duplicates the normal row if
  // cutover has not committed yet.
  const sourceShadows = await queryRows(
    client,
    `select c.container_id, c.team_id, c.environment_id, c.name,
            mig.deployment_id, mig.env_secret_meta, d.spec, d.status as deployment_status,
            d.freeze_state, e.egress_mode
       from plane_container_migrations mig
       join plane_containers c on c.container_id=mig.container_id
       join plane_project_environments e on e.environment_id=c.environment_id
       left join plane_container_deployments d
         on d.deployment_id=mig.deployment_id and d.container_id=mig.container_id
      where mig.source_cell_id=$1 and mig.state = any($2::text[])
        and mig.source_cleanup_state='retained'
        and (
          (mig.source_retain_until is not null and mig.source_retain_until > $3)
          or (mig.origin_kind='lost-cell-restore' and mig.source_retain_until is null)
        )
        and c.cluster_id <> $1 and c.deleted_at is null and c.status in ('ACTIVE','STOPPED')
      order by c.container_id`,
    [clusterId, [...CONTAINER_MIGRATION_SOURCE_SHADOW_STATES], now]
  )
  type Entry = {
    row: Row
    deploymentId: string
    spec: ContainerSpec
    shadow: false | 'target' | 'source'
    stopped: boolean
    secretMeta: ContainerMigrationEnvSecretMeta | null
  }
  const entries: Entry[] = live.map((row) => ({
    row,
    deploymentId: String(row.active_deployment_id),
    spec: row.spec as ContainerSpec,
    shadow: false,
    stopped: row.status === 'STOPPED',
    secretMeta: null,
  }))
  for (const { row, kind } of [
    ...shadows.map((row) => ({ row, kind: 'target' as const })),
    ...sourceShadows.map((row) => ({ row, kind: 'source' as const })),
  ]) {
    if (row.spec == null)
      throw new OfControlError(
        409,
        `Migration ${kind} shadow cannot render because its frozen deployment is missing`,
        'OF_CONTAINER_MIGRATION_SHADOW_DEPLOYMENT_MISSING'
      )
    if (
      !['ACTIVE', 'SUPERSEDED'].includes(String(row.deployment_status ?? 'ACTIVE')) ||
      String(row.freeze_state) !== 'frozen'
    ) {
      throw new OfControlError(
        409,
        `Migration ${kind} shadow cannot render because its frozen deployment is no longer deployable`,
        'OF_CONTAINER_MIGRATION_SHADOW_DEPLOYMENT_INACTIVE'
      )
    }
    const secretMeta = parseMigrationEnvSecretMeta(row.env_secret_meta)
    if (!secretMeta)
      throw new OfControlError(
        409,
        `Migration ${kind} shadow cannot render because its frozen environment metadata is missing or invalid`,
        'OF_CONTAINER_MIGRATION_SHADOW_ENV_INVALID'
      )
    entries.push({
      row,
      deploymentId: String(row.deployment_id),
      spec: row.spec as ContainerSpec,
      shadow: kind,
      stopped: kind === 'source',
      secretMeta,
    })
  }
  const caps = await planeCellStandaloneCapabilities(client, clusterId)
  if ((entries.length || tombstones.length) && caps?.standaloneContainers !== true)
    throw cellCapabilityMissingError(
      clusterId,
      ['standaloneContainers'],
      caps,
      'Cell lacks capability: standaloneContainers'
    )
  // An older cell rejects the unknown `stopped` field and refuses the
  // whole snapshot, so a stopped container never renders onto a cell
  // that does not claim the stopped-state capability (fail closed).
  if (entries.some((entry) => entry.stopped) && caps?.containerStoppedState !== true)
    throw cellCapabilityMissingError(
      clusterId,
      ['containerStoppedState'],
      caps,
      'Cell lacks capability: containerStoppedState'
    )
  if (
    caps?.containerTcpPorts !== true &&
    entries.some((entry) => entry.spec.ports.some((p) => p.protocol === 'tcp'))
  )
    throw cellCapabilityMissingError(
      clusterId,
      ['containerTcpPorts'],
      caps,
      'Cell lacks capability: containerTcpPorts'
    )
  const ids = entries.map((entry) => String(entry.row.container_id))
  const liveIds = live.map((r) => String(r.container_id))
  // Public TCP exposures render only while the cell serves them and the
  // allocated port is still inside its pool; otherwise they are SUSPENDED
  // (kept, shown in the API) without failing the publication.
  const publicTcpPool = publicTcpCapabilityOf(caps)
  const publicPortRows = publicTcpPool
    ? await queryRows(
        client,
        `select container_id, port_name, host_port, allow_cidrs from plane_container_public_ports
          where cluster_id=$1 and released_at is null and container_id = any($2::text[])
            and host_port between $3 and $4
          order by container_id, port_name`,
        [clusterId, liveIds, publicTcpPool.portRange[0], publicTcpPool.portRange[1]]
      )
    : []
  // Sequential: `this` runs on one transaction client.
  const secretRows = await queryRows(
    client,
    `select container_id, key, as_file from plane_container_secrets
      where container_id = any($1::text[]) order by container_id, key`,
    [liveIds]
  )
  const routeRows = await queryRows(
    client,
    `select container_id, hostname, container_port from plane_hostnames
      where container_id = any($1::text[]) and status='VERIFIED' and route_enabled
      order by hostname`,
    [ids]
  )
  const volumeRows = await queryRows(
    client,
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
  for (const entry of entries) {
    const row = entry.row
    const id = String(row.container_id)
    const tenantId = String(row.team_id)
    const networkId = String(row.environment_id)
    networks.set(networkId, {
      tenantId,
      networkId,
      egress: row.egress_mode === 'none' ? 'none' : 'internet',
    })
    const spec = entry.spec
    const volumeIds = new Map(
      (volumesBy.get(id) ?? []).map((v) => [String(v.name), String(v.volume_id)])
    )
    if (entry.shadow && spec.volumes.some((volume) => !volumeIds.has(volume.name)))
      throw new OfControlError(
        409,
        `Migration ${entry.shadow} shadow cannot render because a frozen volume row is missing`,
        'OF_CONTAINER_MIGRATION_SHADOW_VOLUME_MISSING'
      )
    const tcpPortNames = new Set(spec.ports.filter((p) => p.protocol === 'tcp').map((p) => p.name))
    // Stopped containers keep their public-port allocations but render
    // no active listeners while stopped.
    const publicTcp =
      entry.shadow || entry.stopped
        ? []
        : (publicPortsBy.get(id) ?? [])
            .filter((r) => tcpPortNames.has(String(r.port_name)))
            .map((r) => ({
              portName: String(r.port_name),
              hostPort: Number(r.host_port),
              allowCidrs: (r.allow_cidrs as string[]) ?? [],
            }))
    const secretEnv = entry.shadow
      ? (entry.secretMeta?.secrets ?? []).map((secret) => ({
          name: secret.name,
          secretRef: `ctrsec:${id}:${secret.name}`,
          ...(secret.asFile ? { asFile: true } : {}),
        }))
      : (secretsBy.get(id) ?? []).map((sec) => ({
          name: String(sec.key),
          secretRef: `ctrsec:${id}:${String(sec.key)}`,
          ...(sec.as_file === true ? { asFile: true } : {}),
        }))
    containers.push({
      tenantId,
      containerId: id,
      name: String(row.name),
      networkId,
      deploymentId: entry.deploymentId,
      image: spec.image,
      ...(spec.imageCredentialRef ? { imageCredentialRef: spec.imageCredentialRef } : {}),
      ...(spec.command?.length ? { command: spec.command } : {}),
      ...(spec.args?.length ? { args: spec.args } : {}),
      env: [...spec.env.map((e) => ({ name: e.name, value: e.value })), ...secretEnv],
      ports: spec.ports,
      routes:
        entry.shadow === 'target'
          ? []
          : (routesBy.get(id) ?? []).map((r) => ({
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
      // A per-container stop timeout is a tuning knob, not a correctness
      // requirement: cells that do not report `containerStopTimeout` reject
      // the unknown field, so the plane omits it there and the cell default
      // grace applies instead of failing the whole publication.
      ...(spec.stopTimeoutSecs !== undefined && caps?.containerStopTimeout === true
        ? { stopTimeoutSecs: spec.stopTimeoutSecs }
        : {}),
      ...(spec.readonlyRootfs ? { readonlyRootfs: true } : {}),
      ...(entry.stopped ? { stopped: true } : {}),
    })
  }
  const workerNetworks: Record<string, string> = {}
  if (networks.size) {
    const workers = await queryRows(
      client,
      `select id, environment_id from plane_workers
        where cluster_id=$1 and environment_id = any($2::text[]) and status <> 'DELETED'`,
      [clusterId, [...networks.keys()]]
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

export async function planeCellRecordContainerDeletionDelivery(
  client: PoolClient,
  clusterId: string,
  revision: number,
  deletionIds: readonly number[]
): Promise<void> {
  if (deletionIds.length === 0) return
  await client.query(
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
    [clusterId, revision, deletionIds]
  )
}

export async function planeCellHasStandaloneCapability(
  client: PoolClient,
  clusterId: string
): Promise<boolean> {
  return (await planeCellStandaloneCapabilities(client, clusterId))?.standaloneContainers === true
}

export async function planeCellStandaloneCapabilities(
  client: PoolClient,
  clusterId: string
): Promise<OfCellCapabilities | null> {
  const [cell] = await queryRows(
    client,
    'select capabilities from plane_cells where cluster_id=$1 for share',
    [clusterId]
  )
  return (cell?.capabilities as OfCellCapabilities | null) ?? null
}
