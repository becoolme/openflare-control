/**
 * Standalone container runtime status (containers-unified-design §4.7).
 *
 * The cell's `of-container-runner` writes `status.json`; cell-controller
 * relays it to `POST /api/internal/clusters/:clusterId/of/containers/status`
 * whenever it changes (plus a heartbeat). Each push is the runner's FULL view
 * of the cell, so ingest replaces per-cell state: a container or instance that
 * is absent from the push no longer runs there.
 *
 * Observational only. Nothing here feeds desired state or the ACK channel, and
 * a push naming a container the cell does not own is ignored (never trusted).
 */
import { z } from 'zod'
import type { PoolClient } from 'pg'
import { type AdminDeps, type Row, rows } from './admin/context.js'
import {
  CONTAINER_MIGRATION_SOURCE_SHADOW_STATES,
  CONTAINER_MIGRATION_TARGET_EVIDENCE_STATES,
} from './containerMigrationShadow.js'
import { sqlFragment } from './sqlFragment.js'

type Db = AdminDeps | PoolClient

const MAX_CONTAINERS = 4096
const MAX_INSTANCES = 16
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0]*$/)
const text = (max: number) => z.string().transform((v) => v.slice(0, max).replaceAll('\0', '�'))
const count = z.number().int().min(0).max(1_000_000)

const instanceSchema = z.object({
  id,
  deploymentId: id,
  state: text(32),
  restarts: count.default(0),
  /** Unix seconds. */
  startedAt: z.number().int().min(0).max(1e11).optional(),
  lastExit: z.number().int().min(-2147483648).max(2147483647).optional(),
})

const publicTcpSchema = z.object({
  portName: text(64),
  hostPort: z.number().int().min(1).max(65_535),
  /** Ingress listener state (`listening`, `bind_failed`, …). */
  state: text(32),
  error: text(512).optional(),
})

const containerSchema = z.object({
  tenantId: id,
  containerId: id,
  deploymentId: id,
  desiredReplicas: count,
  readyReplicas: count,
  /** Runner-confirmed stopped desired state; absent on older cells. */
  stopped: z.boolean().optional().default(false),
  error: text(2048).optional(),
  instances: z.array(instanceSchema).max(MAX_INSTANCES).default([]),
  publicTcp: z.array(publicTcpSchema).max(16).default([]),
})

export const containerStatusPushSchema = z.object({
  observedAtMs: z.number().int().min(0),
  revision: z.number().int().min(0),
  assignmentError: text(2048).optional(),
  containers: z.array(containerSchema).max(MAX_CONTAINERS),
})

export type ContainerStatusPush = z.infer<typeof containerStatusPushSchema>

export interface StoreResult {
  stored: boolean
  /** Containers accepted (owned by this cell and tenant). */
  accepted: number
  /** Containers ignored (unknown, or owned by another cell/tenant). */
  ignored: number
}

/** Replace the cell's runtime state with `push`. Caller holds the per-cell
 * advisory lock; this runs its own transaction on `client`. */
export async function storeContainerStatus(
  client: PoolClient,
  cellId: string,
  push: ContainerStatusPush
): Promise<StoreResult> {
  const observedAt = new Date(push.observedAtMs)
  await client.query('begin')
  try {
    const [prev] = await rows(
      client,
      'select observed_at from plane_cell_container_status where cluster_id=$1',
      [cellId]
    )
    if (prev && (prev.observed_at as Date).getTime() > observedAt.getTime()) {
      await client.query('rollback')
      return { stored: false, accepted: 0, ignored: push.containers.length }
    }
    await client.query(
      `insert into plane_cell_container_status (cluster_id, revision, assignment_error, observed_at, received_at)
       values ($1,$2,$3,$4,now())
       on conflict (cluster_id) do update set revision=excluded.revision,
         assignment_error=excluded.assignment_error, observed_at=excluded.observed_at,
         received_at=now()`,
      [cellId, push.revision, push.assignmentError ?? null, observedAt]
    )
    // Only containers this cell owns, under the tenant the runner names. A
    // migration target shadow is owned by the target for status evidence even
    // though the canonical placement row still names the source cell; during
    // rollback that target evidence remains owned until the shadow is proven
    // gone. The retained stopped source shadow likewise remains owned by the
    // source until its cleanup projection is minted. A soft-deleted container still
    // counts until its runner stops reporting it.
    const ids = [...new Set(push.containers.map((c) => c.containerId))]
    const owned = ids.length
      ? await rows(
          client,
          `select c.container_id, c.team_id
             from plane_containers c
            where c.container_id = any($2::text[])
              and (
                c.cluster_id=$1
                or exists (
                  select 1 from plane_container_migrations mig
                   where mig.container_id=c.container_id
                     and (
                       (mig.target_cell_id=$1 and mig.state = any($3::text[]))
                       or (
                         mig.source_cell_id=$1 and c.cluster_id <> $1 and mig.state = any($4::text[])
                         and mig.source_cleanup_state='retained'
                         and (
                           mig.source_retain_until is not null
                           or (mig.origin_kind='lost-cell-restore' and mig.source_retain_until is null)
                         )
                       )
                     )
                )
              )`,
          [
            cellId,
            ids,
            [...CONTAINER_MIGRATION_TARGET_EVIDENCE_STATES],
            [...CONTAINER_MIGRATION_SOURCE_SHADOW_STATES],
          ]
        )
      : []
    const team = new Map(owned.map((r) => [String(r.container_id), String(r.team_id)]))
    const seen = new Set<string>()
    const accepted = push.containers.filter((c) => {
      if (team.get(c.containerId) !== c.tenantId || seen.has(c.containerId)) return false
      seen.add(c.containerId)
      return true
    })
    const keep = accepted.map((c) => c.containerId)
    await client.query(
      'delete from plane_container_runtime where cluster_id=$1 and not (container_id = any($2::text[]))',
      [cellId, keep]
    )
    await client.query('delete from plane_container_instances where cluster_id=$1', [cellId])
    for (const c of accepted) {
      await client.query(
        `insert into plane_container_runtime
           (container_id, cluster_id, deployment_id, desired_replicas, ready_replicas, error, public_tcp, observed_at, stopped)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         on conflict (container_id, cluster_id) do update set
           deployment_id=excluded.deployment_id, desired_replicas=excluded.desired_replicas,
           ready_replicas=excluded.ready_replicas, error=excluded.error,
           public_tcp=excluded.public_tcp, observed_at=excluded.observed_at,
           stopped=excluded.stopped`,
        [
          c.containerId,
          cellId,
          c.deploymentId,
          c.desiredReplicas,
          c.readyReplicas,
          c.error ?? null,
          JSON.stringify(c.publicTcp),
          observedAt,
          c.stopped === true,
        ]
      )
      const instances = [...new Map(c.instances.map((i) => [i.id, i])).values()]
      if (instances.length === 0) continue
      const params: unknown[] = [c.containerId, cellId, observedAt]
      const values = instances.map((i) => {
        const at = params.push(i.id)
        params.push(
          i.deploymentId,
          i.state,
          i.restarts,
          i.startedAt === undefined ? null : new Date(i.startedAt * 1000),
          i.lastExit ?? null
        )
        return `($1,$${at},$2,$${at + 1},$${at + 2},$${at + 3},$${at + 4},$${at + 5},$3)`
      })
      await client.query(
        `insert into plane_container_instances
           (container_id, instance_id, cluster_id, deployment_id, state, restarts, started_at, last_exit, observed_at)
         values ${sqlFragment(values.join(','))}`,
        params
      )
    }
    await client.query('commit')
    return {
      stored: true,
      accepted: accepted.length,
      ignored: push.containers.length - accepted.length,
    }
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  }
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v))

/** Public runtime view for one container (null until the cell reports it). */
export interface ContainerRuntimeView {
  deploymentId: string
  desiredReplicas: number
  readyReplicas: number
  /** Runner-confirmed stopped desired state from its latest push. */
  stopped: boolean
  error: string | null
  observedAt: string | null
  /** Per-exposure ingress state as the cell last reported it. */
  publicTcp: Array<{ portName: string; hostPort: number; state: string; error: string | null }>
  instances: Array<{
    id: string
    deploymentId: string
    state: string
    restarts: number
    startedAt: string | null
    lastExit: number | null
  }>
}

/** Runtime views keyed by container id. */
export async function containerRuntimeOf(
  db: Db,
  containerIds: readonly string[]
): Promise<Map<string, ContainerRuntimeView>> {
  const out = new Map<string, ContainerRuntimeView>()
  if (containerIds.length === 0) return out
  // Sequential: `db` may be a single PoolClient.
  const runtime = await rows(
    db,
    `select r.* from plane_container_runtime r
       join plane_containers c on c.container_id=r.container_id and c.cluster_id=r.cluster_id
      where r.container_id = any($1::text[])`,
    [containerIds]
  )
  const instances = await rows(
    db,
    `select i.* from plane_container_instances i
       join plane_containers c on c.container_id=i.container_id and c.cluster_id=i.cluster_id
      where i.container_id = any($1::text[])
      order by i.container_id, i.instance_id`,
    [containerIds]
  )
  for (const r of runtime) {
    out.set(String(r.container_id), {
      deploymentId: String(r.deployment_id),
      desiredReplicas: Number(r.desired_replicas),
      readyReplicas: Number(r.ready_replicas),
      stopped: r.stopped === true,
      error: r.error == null ? null : String(r.error),
      observedAt: iso(r.observed_at),
      publicTcp: Array.isArray(r.public_tcp)
        ? (r.public_tcp as Row[]).map((p) => ({
            portName: String(p.portName),
            hostPort: Number(p.hostPort),
            state: String(p.state),
            error: p.error == null ? null : String(p.error),
          }))
        : [],
      instances: [],
    })
  }
  for (const i of instances as Row[]) {
    out.get(String(i.container_id))?.instances.push({
      id: String(i.instance_id),
      deploymentId: String(i.deployment_id),
      state: String(i.state),
      restarts: Number(i.restarts),
      startedAt: iso(i.started_at),
      lastExit: i.last_exit == null ? null : Number(i.last_exit),
    })
  }
  return out
}
