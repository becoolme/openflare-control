import type { Context, Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import {
  OF_MAX_WORKER_TCP_ROUTES,
  OfControlError,
  cidrIsAnyAddress,
  normalizeOfHostname,
  tcpIngressCapabilityOf,
  type OfTcpIngressCapability,
} from 'openflare-control'
import { type AdminDeps, parse, readJson, rows, workerId, type Row } from './context.js'
import {
  PUBLIC_PORT_COOLDOWN_MS,
  actorOf,
  allowCidrsInput,
  assertInternetConfirmed,
  parsePublicPortInput,
  writeAudit,
} from './standaloneContainers.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import { mutateCellAndPublish } from '../publish.js'

/**
 * Inbound TCP routes of a Worker (feature `tcpIngress`).
 *
 * A route opens one public port on the worker's cell; the cell hands every
 * accepted connection to the worker's `connect(socket)` handler. The port is
 * unique per cell and must sit inside the range the cell reported in its
 * `tcpIngressPorts` capability. Routes publish through the ordinary cell
 * snapshot, which renders them only while the cell claims `tcpIngress` and
 * the feature is on for the team (planeCellView), so turning the feature off
 * closes the listeners and turning it back on restores them.
 */

const BASE = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/tcp-routes'

const optionalHostname = z.string().min(1).max(253).nullable().optional()

/** Normalizes the display label after schema parsing, like the hostname routes. */
function normalizeRouteHostname(value: string | null | undefined): string | null | undefined {
  if (value == null) return value
  try {
    return normalizeOfHostname(value)
  } catch (error) {
    throw new OfControlError(
      400,
      `Invalid request: hostname: ${error instanceof Error ? error.message : 'invalid hostname'}`
    )
  }
}

export const createWorkerTcpRouteInput = z
  .object({
    /** Requested port; omitted ⇒ the lowest free port in the cell's range. */
    port: z.number().int().min(1024).max(65535).optional(),
    /** Display label (for example the name clients use); no edge TLS or SNI. */
    hostname: optionalHostname,
    allowCidrs: allowCidrsInput,
    /** Required when the allow-list admits every address (0.0.0.0/0, ::/0). */
    confirmOpenToInternet: z.boolean().optional(),
  })
  .strict()

export const updateWorkerTcpRouteInput = z
  .object({
    hostname: optionalHostname,
    allowCidrs: allowCidrsInput.optional(),
    confirmOpenToInternet: z.boolean().optional(),
  })
  .strict()

const portParam = z.coerce.number().int().min(1024).max(65535)

function mapRoute(row: Row, range: OfTcpIngressCapability | null) {
  return {
    port: Number(row.port),
    hostname: (row.hostname as string | null) ?? null,
    allowCidrs: row.allow_cidrs as string[],
    protocol: 'tcp' as const,
    createdBy: (row.created_by as string | null) ?? null,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
    ...(range ? { portRange: range.portRange } : {}),
  }
}

async function cellTcpRange(db: PoolClient | AdminDeps, cell: string) {
  const [row] = await rows(db, 'select capabilities from plane_cells where cluster_id=$1', [cell])
  return {
    capabilities: row?.capabilities ?? null,
    range: tcpIngressCapabilityOf(row?.capabilities),
  }
}

async function requireTcpRange(client: PoolClient, cell: string): Promise<OfTcpIngressCapability> {
  const { capabilities, range } = await cellTcpRange(client, cell)
  if (!range) throw cellCapabilityMissingError(cell, ['tcpIngress'], capabilities)
  return range
}

async function activeRoute(client: PoolClient | AdminDeps, worker: string, port: number) {
  const [row] = await rows(
    client,
    `select * from plane_worker_tcp_routes
      where worker_id=$1 and port=$2 and released_at is null`,
    [worker, port]
  )
  return row ?? null
}

const notFound = (port: number) =>
  new OfControlError(404, `TCP route on port ${port} not found`, 'OF_TCP_ROUTE_NOT_FOUND')

/** A port is taken while a worker route or a standalone container public
 * port holds it on the cell, or while either is in its release cooldown. */
const PORT_TAKEN_SQL = `
  exists (select 1 from plane_worker_tcp_routes r
           where r.cluster_id=$1 and r.port=g.p
             and (r.released_at is null or r.reusable_after > now()))
  or exists (select 1 from plane_container_public_ports pp
           where pp.cluster_id=$1 and pp.host_port=g.p
             and (pp.released_at is null or pp.reusable_after > now()))`

export function registerWorkerTcpRoutes(app: Hono, deps: AdminDeps): void {
  const workerFor = async (c: Context): Promise<{ id: string; cell: string; team: string }> => {
    const cell = c.req.param('cellId')
    const team = c.req.param('teamId')
    const name = c.req.param('name')
    if (!cell || !team || !name) throw new OfControlError(400, 'Missing worker scope')
    const id = workerId(team, name)
    const [worker] = await rows(
      deps,
      'select id from plane_workers where id=$1 and team_id=$2 and cluster_id=$3',
      [id, team, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    return { id, cell, team }
  }

  app.get(BASE, async (c) => {
    const { id, cell } = await workerFor(c)
    const { range } = await cellTcpRange(deps, cell)
    const list = await rows(
      deps,
      `select * from plane_worker_tcp_routes
        where worker_id=$1 and released_at is null order by port`,
      [id]
    )
    return c.json({
      data: {
        routes: list.map((row) => mapRoute(row, null)),
        portRange: range?.portRange ?? null,
        maxRoutes: OF_MAX_WORKER_TCP_ROUTES,
      },
    })
  })

  app.post(BASE, async (c) => {
    const { id, cell, team } = await workerFor(c)
    const parsed = parsePublicPortInput(createWorkerTcpRouteInput, await readJson(c))
    const body = { ...parsed, hostname: normalizeRouteHostname(parsed.hostname) }
    assertInternetConfirmed(body.allowCidrs, body.confirmOpenToInternet)
    const mutation = await mutateCellAndPublish(
      deps,
      { cellId: cell, cause: 'CONFIG', target: { workerId: id, requestTeamId: team } },
      async (client) => {
        const range = await requireTcpRange(client, cell)
        // Serialize allocation per cell (the partial unique index is the backstop).
        await client.query('select pg_advisory_xact_lock(hashtext($1))', [
          `plane-worker-tcp-routes:${cell}`,
        ])
        const [counts] = await rows(
          client,
          `select count(*)::int as per_worker from plane_worker_tcp_routes
            where worker_id=$1 and released_at is null`,
          [id]
        )
        if (Number(counts?.per_worker ?? 0) >= OF_MAX_WORKER_TCP_ROUTES)
          throw new OfControlError(
            409,
            `A worker may hold at most ${OF_MAX_WORKER_TCP_ROUTES} TCP routes`,
            'OF_TCP_ROUTE_LIMIT'
          )
        let port: number
        if (body.port !== undefined) {
          if (body.port < range.portRange[0] || body.port > range.portRange[1])
            throw new OfControlError(
              400,
              `Port ${body.port} is outside this cell's TCP range ${range.portRange[0]}-${range.portRange[1]}`,
              'OF_TCP_ROUTE_PORT_OUT_OF_RANGE'
            )
          const [taken] = await rows(
            client,
            `select 1 from (select $2::int as p) g where ${PORT_TAKEN_SQL}`,
            [cell, body.port]
          )
          if (taken)
            throw new OfControlError(
              409,
              `Port ${body.port} is already in use on this cell`,
              'OF_TCP_ROUTE_PORT_TAKEN'
            )
          port = body.port
        } else {
          const [free] = await rows(
            client,
            `select g.p from generate_series($2::int, $3::int) as g(p)
              where not (${PORT_TAKEN_SQL})
              order by g.p limit 1`,
            [cell, range.portRange[0], range.portRange[1]]
          )
          if (!free)
            throw new OfControlError(
              409,
              "No free TCP port left in this cell's range",
              'OF_TCP_ROUTE_POOL_EXHAUSTED'
            )
          port = Number(free.p)
        }
        const [inserted] = await rows(
          client,
          `insert into plane_worker_tcp_routes
             (cluster_id, team_id, worker_id, port, hostname, allow_cidrs, created_by)
           values ($1,$2,$3,$4,$5,$6,$7) returning *`,
          [cell, team, id, port, body.hostname ?? null, JSON.stringify(body.allowCidrs), actorOf(c)]
        )
        const openToInternet = body.allowCidrs.some(cidrIsAnyAddress)
        await writeAudit(client, c, {
          teamId: team,
          action: 'worker.tcpRoute.create',
          targetKind: 'worker',
          targetId: id,
          detail: {
            port,
            hostname: body.hostname ?? null,
            allowCidrs: body.allowCidrs,
            ...(openToInternet ? { openToInternet: true } : {}),
          },
        })
        return mapRoute(inserted!, range)
      }
    )
    return c.json({ data: { route: mutation.result, revision: mutation.revision } }, 201)
  })

  app.patch(`${BASE}/:port`, async (c) => {
    const { id, cell, team } = await workerFor(c)
    const port = parse(portParam, c.req.param('port'))
    const parsed = parsePublicPortInput(updateWorkerTcpRouteInput, await readJson(c))
    const body = { ...parsed, hostname: normalizeRouteHostname(parsed.hostname) }
    if (body.allowCidrs) assertInternetConfirmed(body.allowCidrs, body.confirmOpenToInternet)
    const mutation = await mutateCellAndPublish(
      deps,
      { cellId: cell, cause: 'CONFIG', target: { workerId: id, requestTeamId: team } },
      async (client) => {
        const current = await activeRoute(client, id, port)
        if (!current) throw notFound(port)
        const [updated] = await rows(
          client,
          `update plane_worker_tcp_routes
              set allow_cidrs=coalesce($2::jsonb, allow_cidrs),
                  hostname=case when $3::boolean then $4 else hostname end,
                  updated_at=now()
            where id=$1 returning *`,
          [
            current.id,
            body.allowCidrs ? JSON.stringify(body.allowCidrs) : null,
            body.hostname !== undefined,
            body.hostname ?? null,
          ]
        )
        const allowCidrs = updated!.allow_cidrs as string[]
        const openToInternet = allowCidrs.some(cidrIsAnyAddress)
        await writeAudit(client, c, {
          teamId: team,
          action: 'worker.tcpRoute.update',
          targetKind: 'worker',
          targetId: id,
          detail: {
            port,
            hostname: (updated!.hostname as string | null) ?? null,
            previousAllowCidrs: current.allow_cidrs,
            allowCidrs,
            ...(openToInternet ? { openToInternet: true } : {}),
          },
        })
        return mapRoute(updated!, (await cellTcpRange(client, cell)).range)
      }
    )
    return c.json({ data: { route: mutation.result, revision: mutation.revision } })
  })

  app.delete(`${BASE}/:port`, async (c) => {
    const { id, cell, team } = await workerFor(c)
    const port = parse(portParam, c.req.param('port'))
    const mutation = await mutateCellAndPublish(
      deps,
      { cellId: cell, cause: 'CONFIG', target: { workerId: id, requestTeamId: team } },
      async (client) => {
        const released = await client.query(
          `update plane_worker_tcp_routes
              set released_at=now(),
                  reusable_after=now() + ($3::bigint * interval '1 millisecond'),
                  updated_at=now()
            where worker_id=$1 and port=$2 and released_at is null
            returning id`,
          [id, port, PUBLIC_PORT_COOLDOWN_MS]
        )
        if (released.rowCount === 0) throw notFound(port)
        await writeAudit(client, c, {
          teamId: team,
          action: 'worker.tcpRoute.delete',
          targetKind: 'worker',
          targetId: id,
          detail: { port },
        })
        return null
      }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })
}
