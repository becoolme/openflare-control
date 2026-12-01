import { randomBytes, randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import {
  type AdminDeps,
  generatedId,
  opExpiresAt,
  parse,
  readJson,
  requireTeam,
  resourceId,
  rows,
  teamId,
  withAdvisoryLocks,
} from '../context.js'
import { enqueueVrtSqlDrop } from './vrtSqlDrop.js'

export function registerQueueService(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/queues', async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select queue_id, team_id, cluster_id, name, delivery_delay_seconds, created_at
         from plane_queues where cluster_id=$1 and ($2::text is null or team_id=$2)
        order by team_id, name`,
      [c.req.param('cellId'), team ?? null]
    )
    return c.json({ data: { queues: list } })
  })

  app.post('/api/v1/cells/:cellId/queues', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(
      z
        .object({
          teamId,
          name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
          deliveryDelaySeconds: z.number().int().min(0).max(86_400).optional(),
        })
        .strict(),
      await readJson(c)
    )
    await requireTeam(deps, body.teamId)
    const [existing] = await rows(
      deps,
      `select * from plane_queues
        where team_id=$1 and cluster_id=$2 and name=$3`,
      [body.teamId, cell, body.name]
    )
    if (existing) return c.json({ data: { queue: existing } }, 200)
    // Random per-incarnation ids: delete + re-create must not reopen a
    // dropped physical queue while its purge is still converging.
    const queueId = generatedId(
      `${cell}:${body.teamId}:queue:${body.name}:${randomBytes(8).toString('hex')}`
    )
    const inserted = await deps.pool.query(
      `insert into plane_queues (queue_id, team_id, cluster_id, name, delivery_delay_seconds)
       values ($1,$2,$3,$4,$5)
       on conflict (team_id, cluster_id, name) do nothing
       returning *`,
      [queueId, body.teamId, cell, body.name, body.deliveryDelaySeconds ?? null]
    )
    if (inserted.rows.length > 0) return c.json({ data: { queue: inserted.rows[0] } }, 201)
    const [raced] = await rows(
      deps,
      `select * from plane_queues
        where team_id=$1 and cluster_id=$2 and name=$3`,
      [body.teamId, cell, body.name]
    )
    if (!raced) throw new VrtControlError(409, 'Queue id collision; retry create')
    return c.json({ data: { queue: raced } }, 200)
  })

  app.patch('/api/v1/cells/:cellId/queues/:queueId', async (c) => {
    const body = parse(
      z.object({ deliveryDelaySeconds: z.number().int().min(0).max(86_400) }).strict(),
      await readJson(c)
    )
    const [queue] = await rows(
      deps,
      `update plane_queues set delivery_delay_seconds=$3
        where queue_id=$1 and cluster_id=$2 returning *`,
      [parse(resourceId, c.req.param('queueId')), c.req.param('cellId'), body.deliveryDelaySeconds]
    )
    if (!queue) throw new VrtControlError(404, 'Queue not found')
    return c.json({ data: { queue } })
  })

  /**
   * Publish messages into the queue (Q-PUB). The control plane resolves
   * (tenantId, queueId) from the signed registry row and mints a QUEUE_SEND
   * cell-op; the cell publishes over the signed vrt-sql channel with
   * deterministic per-op message ids, so a redelivered op cannot duplicate.
   * Bodies are hex-encoded exactly like the DLQ wire shape.
   */
  app.post('/api/v1/cells/:cellId/queues/:queueId/messages', async (c) => {
    const cell = c.req.param('cellId')
    const id = parse(resourceId, c.req.param('queueId'))
    const [queue] = await rows(
      deps,
      'select * from plane_queues where queue_id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!queue) throw new VrtControlError(404, 'Queue not found')
    const body = parse(
      z
        .object({
          messages: z
            .array(
              z
                .object({
                  body: z.string().min(1).max(131072),
                  contentType: z.enum(['text', 'json', 'bytes']).optional(),
                  delaySecs: z.number().int().min(0).max(86400).optional(),
                })
                .strict()
            )
            .min(1)
            .max(100),
          expiresAt: opExpiresAt,
        })
        .strict(),
      await readJson(c, 2 * 1024 * 1024)
    )
    const messages = body.messages.map((m) => ({
      body: Buffer.from(m.body, 'utf8').toString('hex'),
      contentType: m.contentType ?? 'text',
      delaySecs: m.delaySecs ?? 0,
    }))
    const totalBytes = messages.reduce((n, m) => n + m.body.length / 2, 0)
    if (totalBytes > 256 * 1024) {
      throw new VrtControlError(400, 'Aggregate payload exceeds 256 KiB')
    }
    const opId = randomUUID()
    await deps.pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,null,$3,'QUEUE_SEND',$4,to_timestamp($5::double precision))`,
      [
        opId,
        cell,
        queue.queue_id,
        {
          tenantId: queue.team_id,
          queueId: queue.queue_id,
          messages,
        },
        body.expiresAt ?? null,
      ]
    )
    return c.json({ data: { opId, channel: 'cell', messages: messages.length } }, 202)
  })

  app.delete('/api/v1/cells/:cellId/queues/:queueId', async (c) => {
    const cell = c.req.param('cellId')
    const queueId = parse(resourceId, c.req.param('queueId'))
    return withAdvisoryLocks(deps, [`queue:${queueId}`], async (lockClient) => {
      const [queue] = await rows(
        lockClient,
        'select team_id from plane_queues where queue_id=$1 and cluster_id=$2',
        [queueId, cell]
      )
      if (!queue) throw new VrtControlError(404, 'Queue not found')
      const [referenced] = await rows(
        lockClient,
        `select 1
         from plane_workers w
         join plane_versions v on v.worker_id=w.id
        where w.cluster_id=$1
          and (
            exists (
              select 1
                from jsonb_array_elements(
                  case when jsonb_typeof(v.row->'bindings')='array'
                    then v.row->'bindings' else '[]'::jsonb end
                ) binding
               where binding->>'type'='QUEUE' and binding->>'resourceId'=$2
            )
            or exists (
              select 1
                from jsonb_array_elements(
                  case when jsonb_typeof(v.row->'queueConsumers')='array'
                    then v.row->'queueConsumers' else '[]'::jsonb end
                ) consumer
               where consumer->>'queueId'=$2 or consumer->>'deadLetterQueueId'=$2
            )
          )
        limit 1`,
        [cell, queueId]
      )
      if (referenced) throw new VrtControlError(409, 'Queue is referenced by a version')
      const op = await enqueueVrtSqlDrop(
        deps,
        cell,
        {
          kind: 'queue',
          id: queueId,
          tenantId: String(queue.team_id),
        },
        lockClient
      )
      return c.json(
        { data: { opId: op.opId, seq: op.seq, channel: 'cell', status: 'PURGE_PENDING' } },
        202
      )
    })
  })
}
