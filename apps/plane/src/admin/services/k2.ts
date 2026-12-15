import { randomBytes, randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  opStatusUrl,
  parse,
  readJson,
  requireTeam,
  rows,
  teamId,
  withAdvisoryLocks,
} from '../context.js'

const streamName = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/)
const streamId = z.string().regex(/^[0-9a-f]{32}$/)

export const updateK2StreamInput = z.object({ name: streamName }).strict()

export const createK2StreamInput = z.object({ teamId, name: streamName }).strict()

export function registerK2Service(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/k2/streams'

  app.get(base, async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select stream_id, team_id, cluster_id, name, created_at
         from plane_k2_streams
        where cluster_id=$1 and ($2::text is null or team_id=$2)
        order by team_id, name`,
      [c.req.param('cellId'), team ?? null]
    )
    return c.json({ data: { streams: list } })
  })

  app.post(base, async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(createK2StreamInput, await readJson(c))
    await requireTeam(deps, body.teamId)
    // Random per-incarnation ids: delete + re-create must not reopen a
    // dropped physical stream while its purge is still converging.
    const id = randomBytes(16).toString('hex')
    const inserted = await deps.pool.query(
      `insert into plane_k2_streams (stream_id, team_id, cluster_id, name)
       values ($1,$2,$3,$4)
       on conflict (team_id, cluster_id, name) do nothing
       returning stream_id, team_id, cluster_id, name, created_at`,
      [id, body.teamId, cell, body.name]
    )
    if (inserted.rows.length > 0) {
      return c.json({ data: { stream: inserted.rows[0] } }, 201)
    }
    const [existing] = await rows(
      deps,
      `select stream_id, team_id, cluster_id, name, created_at
         from plane_k2_streams
        where team_id=$1 and cluster_id=$2 and name=$3`,
      [body.teamId, cell, body.name]
    )
    if (!existing) throw new OfControlError(409, 'K2 stream id collision; retry create')
    return c.json({ data: { stream: existing } }, 200)
  })

  app.get(`${base}/:streamId`, async (c) => {
    const [stream] = await rows(
      deps,
      `select stream_id, team_id, cluster_id, name, created_at
         from plane_k2_streams
        where stream_id=$1 and cluster_id=$2`,
      [parse(streamId, c.req.param('streamId')), c.req.param('cellId')]
    )
    if (!stream) throw new OfControlError(404, 'K2 stream not found')
    return c.json({ data: { stream } })
  })

  // Rename is a catalog-only update: Workers bind by stream_id and the cell
  // addresses storage by (stream_id, tenant), so no cell op is needed. The
  // advisory lock is the same one delete and version creation take, so a
  // rename cannot slip between a purge enqueue and its catalog retire.
  app.patch('/api/v1/cells/:cellId/k2/streams/:streamId', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(streamId, c.req.param('streamId'))
    const body = parse(updateK2StreamInput, await readJson(c))
    return withAdvisoryLocks(deps, [`k2-stream:${id}`], async (lockClient) => {
      const [stream] = await rows(
        lockClient,
        `select stream_id, team_id, cluster_id, name, created_at
           from plane_k2_streams
          where stream_id=$1 and cluster_id=$2`,
        [id, cell]
      )
      if (!stream) throw new OfControlError(404, 'K2 stream not found')
      const [deleting] = await rows(
        lockClient,
        `select 1 from plane_cell_ops
          where cell_id=$1 and kind='DROP' and status='PENDING' and resource_key=$2
            and payload->>'kind'='k2'
          limit 1`,
        [cell, id]
      )
      if (deleting) throw new OfControlError(409, 'K2 stream deletion is pending')
      if (stream.name === body.name) return c.json({ data: { stream } })
      const [collision] = await rows(
        lockClient,
        `select 1 from plane_k2_streams
          where team_id=$1 and cluster_id=$2 and name=$3 and stream_id<>$4 limit 1`,
        [stream.team_id, cell, body.name, id]
      )
      if (collision) throw new OfControlError(409, 'K2 stream name already exists in this team')
      try {
        const [updated] = await rows(
          lockClient,
          `update plane_k2_streams set name=$3
            where stream_id=$1 and cluster_id=$2
            returning stream_id, team_id, cluster_id, name, created_at`,
          [id, cell, body.name]
        )
        return c.json({ data: { stream: updated } })
      } catch (error) {
        // A concurrent create/rename can win the (team, cell, name) unique
        // index between the check above and the update.
        if ((error as { code?: string }).code === '23505')
          throw new OfControlError(409, 'K2 stream name already exists in this team')
        throw error
      }
    })
  })

  app.delete(`${base}/:streamId`, async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(streamId, c.req.param('streamId'))
    return withAdvisoryLocks(deps, [`k2-stream:${id}`], async (lockClient) => {
      const [referenced] = await rows(
        lockClient,
        `select 1
         from plane_workers w
         join plane_versions v on v.worker_id=w.id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and binding->>'type'='K2'
          and binding->>'resourceId'=$2
        limit 1`,
        [cell, id]
      )
      if (referenced) throw new OfControlError(409, 'K2 stream is referenced by a version')
      const [stream] = await rows(
        lockClient,
        'select team_id from plane_k2_streams where stream_id=$1 and cluster_id=$2',
        [id, cell]
      )
      if (!stream) throw new OfControlError(404, 'K2 stream not found')
      const [capabilityRow] = await rows(
        lockClient,
        'select capabilities from plane_cells where cluster_id=$1',
        [cell]
      )
      const caps = capabilityRow?.capabilities as { d1?: boolean; d1CellOps?: boolean } | null
      if (!caps?.d1 || !caps.d1CellOps) {
        throw new OfControlError(409, 'Cell does not support K2 storage purge')
      }
      const [pending] = await rows(
        lockClient,
        `select id, seq from plane_cell_ops
        where cell_id=$1 and kind='DROP' and status='PENDING' and resource_key=$2
          and payload->>'kind'='k2'
        order by seq limit 1`,
        [cell, id]
      )
      if (pending) {
        return c.json(
          {
            data: {
              opId: pending.id,
              seq: Number(pending.seq),
              channel: 'cell',
              status: 'PURGE_PENDING',
              statusUrl: opStatusUrl(cell, String(pending.id)),
            },
          },
          202
        )
      }
      const opId = randomUUID()
      const inserted = await lockClient.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,'',$3,'DROP',$4,null)
       returning seq`,
        [opId, cell, id, { kind: 'k2', tenantId: String(stream.team_id) }]
      )
      return c.json(
        {
          data: {
            opId,
            seq: Number(inserted.rows[0]!.seq),
            channel: 'cell',
            status: 'PURGE_PENDING',
            statusUrl: opStatusUrl(cell, opId),
          },
        },
        202
      )
    })
  })

  app.get(`${base}/:streamId/binding`, async (c) => {
    const [stream] = await rows(
      deps,
      `select stream_id from plane_k2_streams
        where stream_id=$1 and cluster_id=$2`,
      [parse(streamId, c.req.param('streamId')), c.req.param('cellId')]
    )
    if (!stream) throw new OfControlError(404, 'K2 stream not found')
    return c.json({
      data: {
        binding: {
          type: 'K2',
          resourceId: String(stream.stream_id),
          permissionRead: true,
          permissionWrite: true,
        },
      },
    })
  })
}
