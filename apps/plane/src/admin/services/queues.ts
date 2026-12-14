import { randomBytes, randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  generatedId,
  opExpiresAt,
  opSubmitter,
  opSubmitterValues,
  parse,
  readJson,
  requireTeam,
  resourceId,
  rows,
  teamId,
  withAdvisoryLocks,
} from '../context.js'
import { enqueueOfSqlDrop } from './ofSqlDrop.js'

export const createQueueInput = z
  .object({
    teamId,
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    deliveryDelaySeconds: z.number().int().min(0).max(86_400).optional(),
  })
  .strict()

export const patchQueueInput = z
  .object({ deliveryDelaySeconds: z.number().int().min(0).max(86_400) })
  .strict()

export const sendQueueMessagesInput = z
  .object({
    messages: z
      .array(
        z
          .object({
            body: z.string().min(1).max(131072),
            contentType: z.enum(['text', 'json', 'bytes']).optional(),
            /** How `body` is encoded on the wire: UTF-8 text (default) or
             *  base64 for arbitrary binary payloads (`bytes` only). */
            encoding: z.enum(['utf8', 'base64']).optional(),
            delaySecs: z.number().int().min(0).max(86400).optional(),
          })
          .strict()
          .refine((m) => m.encoding !== 'base64' || m.contentType === 'bytes', {
            message: 'base64 encoding requires contentType "bytes"',
          })
          .refine((m) => m.encoding !== 'base64' || isStrictBase64(m.body), {
            message: 'body is not valid base64',
          })
      )
      .min(1)
      .max(100),
    expiresAt: opExpiresAt,
  })
  .strict()

export function registerQueueService(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/queues', async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select queue_id, team_id, cluster_id, name, delivery_delay_seconds, http_pull, http_max_retries, http_dead_letter_queue, http_dead_letter_queue_id, created_at
         from plane_queues where cluster_id=$1 and ($2::text is null or team_id=$2)
        order by team_id, name`,
      [c.req.param('cellId'), team ?? null]
    )
    return c.json({ data: { queues: list } })
  })

  app.post('/api/v1/cells/:cellId/queues', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(createQueueInput, await readJson(c))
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
    if (!raced) throw new OfControlError(409, 'Queue id collision; retry create')
    return c.json({ data: { queue: raced } }, 200)
  })

  app.patch('/api/v1/cells/:cellId/queues/:queueId', async (c) => {
    const body = parse(patchQueueInput, await readJson(c))
    const [queue] = await rows(
      deps,
      `update plane_queues set delivery_delay_seconds=$3
        where queue_id=$1 and cluster_id=$2 returning *`,
      [parse(resourceId, c.req.param('queueId')), c.req.param('cellId'), body.deliveryDelaySeconds]
    )
    if (!queue) throw new OfControlError(404, 'Queue not found')
    return c.json({ data: { queue } })
  })

  /**
   * Publish messages into the queue (Q-PUB). The control plane resolves
   * (tenantId, queueId) from the signed registry row and mints a QUEUE_SEND
   * cell-op; the cell publishes over the signed of-sql channel with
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
    if (!queue) throw new OfControlError(404, 'Queue not found')
    const body = parse(sendQueueMessagesInput, await readJson(c, 2 * 1024 * 1024))
    const messages = body.messages.map((m) => ({
      body: Buffer.from(
        m.encoding === 'base64' ? m.body.replace(/\s+/g, '') : m.body,
        m.encoding === 'base64' ? 'base64' : 'utf8'
      ).toString('hex'),
      contentType: m.contentType ?? 'text',
      delaySecs: m.delaySecs ?? 0,
    }))
    if (messages.some((m) => m.body.length / 2 > 128 * 1024)) {
      throw new OfControlError(400, 'Message body exceeds 128 KiB')
    }
    const totalBytes = messages.reduce((n, m) => n + m.body.length / 2, 0)
    if (totalBytes > 256 * 1024) {
      throw new OfControlError(400, 'Aggregate payload exceeds 256 KiB')
    }
    const opId = randomUUID()
    await deps.pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
       values ($1,$2,null,$3,'QUEUE_SEND',$4,to_timestamp($5::double precision),$6,$7,$8,$9)`,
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
        queue.team_id,
        ...opSubmitterValues(opSubmitter(c)),
      ]
    )
    return c.json({ data: { opId, channel: 'cell', messages: messages.length } }, 202)
  })

  for (const operation of ['consumer/http', 'messages/pull', 'messages/ack'] as const) {
    app.post(`/api/v1/cells/:cellId/queues/:queueId/${operation}`, async (c) => {
      const cell = c.req.param('cellId')
      if (!(await deps.store.cellCapabilities(cell))?.queueHttpPull) {
        throw new OfControlError(
          409,
          'Cell does not support HTTP pull consumers',
          'OF_CELL_CAPABILITY_MISSING'
        )
      }
      const id = parse(resourceId, c.req.param('queueId'))
      const receipt = z.object({ lease_id: z.string().min(1).max(512) }).strict()
      const schemas = {
        'consumer/http': z
          .object({
            enabled: z.boolean(),
            dead_letter_queue: z
              .string()
              .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
              .nullable()
              .optional(),
            max_retries: z.number().int().min(0).max(100).optional(),
          })
          .strict(),
        'messages/pull': z
          .object({
            batch_size: z.number().int().min(1).max(100).default(5),
            visibility_timeout_ms: z.number().int().min(1).max(43_200_000).default(30_000),
          })
          .strict(),
        'messages/ack': z
          .object({
            acks: z.array(receipt).max(100).default([]),
            retries: z
              .array(
                receipt.extend({ delay_seconds: z.number().int().min(0).max(86400).default(0) })
              )
              .max(100)
              .default([]),
          })
          .strict(),
      }
      const body = parse(schemas[operation], await readJson(c))
      if (
        'dead_letter_queue' in body &&
        body.dead_letter_queue &&
        !(await deps.store.cellCapabilities(cell))?.queueHttpDlq
      ) {
        throw new OfControlError(
          409,
          'Cell does not support HTTP pull dead-letter queues',
          'OF_CELL_CAPABILITY_MISSING'
        )
      }
      const client = await deps.pool.connect()
      try {
        await client.query('begin')
        // Same cell lock as deployment, so enabling pull and installing a
        // Worker consumer cannot both pass their conflict checks.
        await client.query('select 1 from plane_cells where cluster_id=$1 for update', [cell])
        const {
          rows: [queue],
        } = await client.query(
          'select * from plane_queues where queue_id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
        if (!queue) throw new OfControlError(404, 'Queue not found')
        let deadLetterQueueId: string | null = null
        let maxRetries: number | undefined
        let deadLetterQueueName: string | null = null
        if (operation === 'consumer/http') {
          const enabled = 'enabled' in body && body.enabled
          if (enabled) {
            const active = await client.query(
              `select 1 from plane_workers w join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
               where w.cluster_id=$1 and exists (
                 select 1 from jsonb_array_elements(coalesce(v.row->'queueConsumers','[]'::jsonb)) item where item->>'queueId'=$2
               ) limit 1`,
              [cell, id]
            )
            if (active.rowCount) throw new OfControlError(409, 'Queue has a Worker consumer')
          }
          const requested = 'dead_letter_queue' in body ? body.dead_letter_queue : undefined
          // The DLQ name (and retries) is a stored setting: omitting it keeps
          // the stored one — across disable and on re-enable — and only an
          // explicit null clears it. The id stays null while disabled:
          // nothing routes there.
          const storedName: string | null =
            requested === undefined
              ? ((queue.http_dead_letter_queue as string | null) ?? null)
              : requested
          if (storedName && storedName === queue.name)
            throw new OfControlError(400, 'Dead-letter queue must differ from source')
          const name = enabled ? storedName : null
          deadLetterQueueName = name
          maxRetries =
            ('max_retries' in body ? body.max_retries : undefined) ??
            (queue.http_max_retries as number | null) ??
            3
          if (name) {
            const targetId = generatedId(randomUUID())
            await client.query(
              'insert into plane_queues(queue_id,team_id,cluster_id,name) values($1,$2,$3,$4) on conflict(team_id,cluster_id,name) do nothing',
              [targetId, queue.team_id, cell, name]
            )
            const {
              rows: [target],
            } = await client.query(
              'select queue_id from plane_queues where team_id=$1 and cluster_id=$2 and name=$3 for share',
              [queue.team_id, cell, name]
            )
            deadLetterQueueId = target.queue_id
            await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [
              'queue:' + deadLetterQueueId,
            ])
            const retiring = await client.query(
              "select 1 from plane_cell_ops where cell_id=$1 and resource_key=$2 and kind='DROP' and status='PENDING' limit 1",
              [cell, deadLetterQueueId]
            )
            if (retiring.rowCount)
              throw new OfControlError(409, 'Dead-letter queue is being deleted')
          }
          await client.query(
            'update plane_queues set http_pull=$2,http_max_retries=$3,http_dead_letter_queue=$4,http_dead_letter_queue_id=$5 where queue_id=$1',
            [id, enabled, maxRetries, storedName, deadLetterQueueId]
          )
        } else if (operation === 'messages/pull' && !queue.http_pull) {
          throw new OfControlError(409, 'HTTP pull consumer disabled')
        }
        const opId = randomUUID()
        const submitter = opSubmitter(c)
        const kind = {
          'consumer/http': 'QUEUE_HTTP_CONFIG',
          'messages/pull': 'QUEUE_PULL',
          'messages/ack': 'QUEUE_ACK',
        }[operation]
        await client.query(
          `insert into plane_cell_ops(id,cell_id,worker_id,resource_key,kind,payload,expires_at,team_id,submitter_kind,submitter_id,submitter_label)
           values($1,$2,null,$3,$4,$5,now()+interval '1 hour',$6,$7,$8,$9)`,
          [
            opId,
            cell,
            id,
            kind,
            {
              ...body,
              ...(operation === 'consumer/http'
                ? {
                    max_retries: maxRetries,
                    dead_letter_queue: deadLetterQueueName,
                    deadLetterQueueId,
                    previousDeadLetterQueueId: queue.http_dead_letter_queue_id,
                  }
                : {}),
              tenantId: queue.team_id,
              queueId: id,
            },
            queue.team_id,
            ...opSubmitterValues(submitter),
          ]
        )
        await client.query('commit')
        return c.json({ data: { opId, channel: 'cell' } }, 202)
      } catch (error) {
        await client.query('rollback')
        throw error
      } finally {
        client.release()
      }
    })
  }

  app.delete('/api/v1/cells/:cellId/queues/:queueId', async (c) => {
    const cell = c.req.param('cellId')
    const queueId = parse(resourceId, c.req.param('queueId'))
    return withAdvisoryLocks(deps, [`queue:${queueId}`], async (lockClient) => {
      const [queue] = await rows(
        lockClient,
        'select team_id from plane_queues where queue_id=$1 and cluster_id=$2',
        [queueId, cell]
      )
      if (!queue) throw new OfControlError(404, 'Queue not found')
      const [httpReference] = await rows(
        lockClient,
        `select 1 from plane_queues q where q.cluster_id=$1 and (
          q.http_dead_letter_queue_id=$2 or exists (
            select 1 from plane_cell_ops o where o.cell_id=$1 and o.resource_key=q.queue_id
              and o.kind='QUEUE_HTTP_CONFIG' and o.status in ('PENDING','FAILED')
              and (o.payload->>'previousDeadLetterQueueId'=$2 or o.payload->>'deadLetterQueueId'=$2)
              and not exists(select 1 from plane_cell_ops newer where newer.resource_key=q.queue_id and newer.cell_id=$1 and newer.kind='QUEUE_HTTP_CONFIG' and newer.status='DONE' and newer.seq>o.seq)
          )) limit 1`,
        [cell, queueId]
      )
      if (httpReference)
        throw new OfControlError(409, 'Queue is an HTTP consumer dead-letter target')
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
      if (referenced) throw new OfControlError(409, 'Queue is referenced by a version')
      const op = await enqueueOfSqlDrop(
        deps,
        cell,
        {
          kind: 'queue',
          id: queueId,
          tenantId: String(queue.team_id),
        },
        lockClient,
        undefined,
        opSubmitter(c)
      )
      return c.json(
        { data: { opId: op.opId, seq: op.seq, channel: 'cell', status: 'PURGE_PENDING' } },
        202
      )
    })
  })
}

/** Canonical base64 (whitespace ignored): Node's decoder silently skips junk,
 *  so validate the alphabet and padding before trusting it with a payload. */
function isStrictBase64(value: string): boolean {
  const clean = value.replace(/\s+/g, '')
  return clean.length > 0 && clean.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(clean)
}
