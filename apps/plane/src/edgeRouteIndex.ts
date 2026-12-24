import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { PREVIEW_LIVE_SQL } from './gitPreviews.js'
import { VERSION_PREVIEW_LIVE_SQL } from './versionPreviews.js'
import { sqlFragment } from './sqlFragment.js'

type Queryable = Pool | PoolClient

interface RouteIndexSnapshot {
  stateVersion: string
  body: string
}

interface RouteIndexCache {
  current: RouteIndexSnapshot | null
  inflight: { requestedVersion: string; promise: Promise<RouteIndexSnapshot> } | null
}

export function createRouteIndexCache(): RouteIndexCache {
  return { current: null, inflight: null }
}

export function routeIndexEtag(stateVersion: string): string {
  return `"route-index-${stateVersion}"`
}

/**
 * A route-index revision is the database epoch plus every per-table counter.
 * The epoch keeps a restored database from ever reproducing a revision that
 * was served before the restore, even when its rewound counters later reach
 * the same values again.
 */
export function formatRouteIndexRevision(
  epoch: string,
  counters: Readonly<Record<string, string | number>>
): string {
  const parts = Object.keys(counters)
    .sort()
    .map((source) => `${source}=${String(counters[source])}`)
  return `${epoch}:${parts.join(';')}`
}

function revisionParts(revision: string): {
  epoch: string
  counters: Map<string, bigint>
} {
  const separator = revision.indexOf(':')
  const epoch = separator === -1 ? revision : revision.slice(0, separator)
  const counters = new Map<string, bigint>()
  if (separator !== -1) {
    for (const pair of revision.slice(separator + 1).split(';')) {
      if (!pair) continue
      const equals = pair.indexOf('=')
      if (equals === -1) continue
      counters.set(pair.slice(0, equals), BigInt(pair.slice(equals + 1)))
    }
  }
  return { epoch, counters }
}

/** A candidate is not older when it shares the epoch and no counter went
 * backwards. A different epoch is a restore/boot boundary and always wins. */
function revisionNotOlder(candidate: string, current: string): boolean {
  const next = revisionParts(candidate)
  const previous = revisionParts(current)
  if (next.epoch !== previous.epoch) return true
  for (const [source, version] of previous.counters) {
    if ((next.counters.get(source) ?? -1n) < version) return false
  }
  return true
}

export async function readRouteIndexVersion(db: Queryable): Promise<string> {
  const { rows } = await db.query<{
    epoch: string
    counters: Record<string, string> | null
  }>(
    `select e.epoch::text as epoch,
            coalesce((select json_object_agg(s.source, s.version::text)
                        from plane_route_index_state s), '{}'::json) as counters
       from plane_route_index_epoch e
      where e.id=1`
  )
  const row = rows[0]
  if (!row?.epoch) throw new Error('plane_route_index_epoch row is missing')
  return formatRouteIndexRevision(row.epoch, row.counters ?? {})
}

/**
 * Rotate the database epoch at plane boot. A restore rewinds the counters and
 * this row to a dump taken by an earlier database incarnation; a fresh random
 * epoch guarantees that even when the recovered counters later reach a value
 * that was served before the restore, the ETag cannot repeat. Rotating on
 * every boot only costs each router one refetch per plane start.
 */
export async function rotateRouteIndexEpoch(db: Queryable): Promise<string> {
  const { rows } = await db.query<{ epoch: string }>(
    `update plane_route_index_epoch
        set epoch = gen_random_uuid(), rotated_at = now()
      where id=1
      returning epoch::text as epoch`
  )
  const epoch = rows[0]?.epoch
  if (!epoch) throw new Error('plane_route_index_epoch row is missing')
  return epoch
}

export async function loadRouteIndexSnapshot(
  pool: Pool,
  cache: RouteIndexCache,
  stateVersion: string
): Promise<RouteIndexSnapshot> {
  if (cache.current?.stateVersion === stateVersion) return cache.current
  if (cache.inflight?.requestedVersion === stateVersion) return cache.inflight.promise
  const entry = { requestedVersion: stateVersion, promise: buildRouteIndexSnapshot(pool, cache) }
  cache.inflight = entry
  try {
    return await entry.promise
  } finally {
    if (cache.inflight === entry) cache.inflight = null
  }
}

async function buildRouteIndexSnapshot(
  pool: Pool,
  cache: RouteIndexCache
): Promise<RouteIndexSnapshot> {
  const client = await pool.connect()
  let inTransaction = false
  try {
    await client.query('start transaction isolation level repeatable read read only')
    inTransaction = true
    const stateVersion = await readRouteIndexVersion(client)
    if (cache.current?.stateVersion === stateVersion) {
      const current = cache.current
      await client.query('commit')
      inTransaction = false
      return current
    }

    const cellsResult = await client.query<{
      cell_id: string
      endpoints: unknown
      updated_at: string | Date
    }>('select cell_id, endpoints, updated_at from plane_cell_endpoints order by cell_id')
    const routesResult = await client.query<{
      hostname: string
      worker_id: string | null
      container_id: string | null
      cell_id: string
      preview_token_sha256: string | null
    }>(
      `select h.hostname, h.worker_id, h.container_id,
              coalesce(w.cluster_id, ct.cluster_id) as cell_id,
              coalesce(pv.access_token_sha256, vpv.access_token_sha256) as preview_token_sha256
         from plane_hostnames h
         left join plane_workers w on w.id=h.worker_id
         left join plane_containers ct on ct.container_id=h.container_id and ct.deleted_at is null
         join plane_cells c on c.cell_id=coalesce(w.cluster_id, ct.cluster_id)
         left join plane_git_previews pv
           on pv.access_mode='TOKEN'
          and (pv.worker_id=h.worker_id or pv.preview_container_id=h.container_id)
          and pv.status in ${sqlFragment(PREVIEW_LIVE_SQL)}
         left join plane_version_previews vpv
           on vpv.access_mode='TOKEN'
          and vpv.preview_worker_id=h.worker_id
          and vpv.status in ${sqlFragment(VERSION_PREVIEW_LIVE_SQL)}
        where (w.id is not null or ct.container_id is not null)
          and h.status='VERIFIED' and h.route_enabled
        order by h.hostname`
    )
    const cellRows = cellsResult.rows
    const routeRows = routesResult.rows
    await client.query('commit')
    inTransaction = false

    const cells = cellRows.map((r) => ({
      cellId: r.cell_id,
      endpoints: (r.endpoints ?? []) as string[],
      updatedAt: new Date(String(r.updated_at)).toISOString(),
    }))
    const routes = routeRows.map((r) => ({
      hostname: r.hostname,
      cellId: r.cell_id,
      ...(r.worker_id ? { workerId: r.worker_id } : { containerId: r.container_id as string }),
      ...(r.preview_token_sha256
        ? { access: { mode: 'token', tokenSha256: r.preview_token_sha256 } }
        : {}),
    }))
    const contentVersion = createHash('sha256')
      .update(JSON.stringify({ cells, routes }))
      .digest('hex')
      .slice(0, 32)
    const snapshot = {
      stateVersion,
      body: JSON.stringify({
        data: {
          version: contentVersion,
          generatedAt: new Date().toISOString(),
          cells,
          routes,
        },
      }),
    }
    if (!cache.current || revisionNotOlder(stateVersion, cache.current.stateVersion)) {
      cache.current = snapshot
    }
    return snapshot
  } catch (error) {
    if (inTransaction) await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}
