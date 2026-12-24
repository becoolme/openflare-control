import { randomBytes, randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  opStatusUrl,
  opSubmitter,
  opSubmitterValues,
  parse,
  readJson,
  readJsonOrEmpty,
  requireTeam,
  rows,
  teamId,
  withAdvisoryLocks,
} from '../context.js'
import { requireApiKeyOp } from '../apiKeys.js'
import { cellCapabilityMissingError } from '../../capabilityMissing.js'
import type { Context } from 'hono'

const streamName = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/)
const streamId = z.string().regex(/^[0-9a-f]{32}$/)
const subscriptionId = z.string().regex(/^[0-9a-f]{32}$/)
const subscriptionName = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const workerIdInput = z.string().min(1).max(256)

export const createK2SubscriptionInput = z
  .object({
    name: subscriptionName,
    startAt: z.enum(['earliest', 'latest']),
  })
  .strict()

export const consumeK2Input = z
  .object({
    workerId: workerIdInput,
    maxRecords: z.number().int().min(1).max(10_000).optional(),
  })
  .strict()

export const batchK2Input = z.object({ workerId: workerIdInput.optional() }).strict()
export const extendK2Input = z.object({ workerId: workerIdInput }).strict()

export const configureK2Input = z
  .object({ retentionSeconds: z.number().int().min(3_600).max(2_592_000) })
  .strict()

/** HTTP status for a typed of-sql K2 error code (mirrors the backend's own
 * status table in of-sql `K2Error::status`). */
export function k2ErrorStatus(code: string): number {
  switch (code) {
    case 'OF_K2_INVALID':
      return 400
    case 'OF_K2_NOT_FOUND':
      return 404
    case 'OF_K2_CONFLICT':
      return 422
    case 'OF_K2_SLOTS_FULL':
      return 429
    case 'OF_K2_LEASE_LOST':
      return 409
    case 'OF_K2_TOO_LARGE':
      return 413
    case 'OF_K2_DROPPED':
      return 410
    case 'OF_UNAVAILABLE':
    case 'OF_FENCED':
      return 503
    default:
      return 502
  }
}

/** Translate a cell consume result to the wire shape: record content crosses
 * the cell-op channel hex-encoded and leaves the plane base64, matching the
 * CF K2 consume response. Pure so the mapping is unit-tested. */
export function translateK2Batch(batch: unknown): {
  batchId: string | null
  leasedUntilMs: number | null
  records: { seq: number; timestampMs: number; content: string; headers: Record<string, string> }[]
} {
  const b = batch != null && typeof batch === 'object' ? (batch as Record<string, unknown>) : {}
  const records = Array.isArray(b.records) ? (b.records as Record<string, unknown>[]) : []
  return {
    batchId: typeof b.batchId === 'string' ? b.batchId : null,
    leasedUntilMs: typeof b.leasedUntilMs === 'number' ? b.leasedUntilMs : null,
    records: records.map((r) => {
      const hex = typeof r.content === 'string' ? r.content : ''
      return {
        seq: typeof r.seq === 'number' ? r.seq : 0,
        timestampMs: typeof r.timestampMs === 'number' ? r.timestampMs : 0,
        content: /^[0-9a-f]*$/.test(hex) ? Buffer.from(hex, 'hex').toString('base64') : hex,
        headers:
          r.headers != null && typeof r.headers === 'object'
            ? (r.headers as Record<string, string>)
            : {},
      }
    }),
  }
}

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
        const missing = [
          caps?.d1 === true ? null : 'd1',
          caps?.d1CellOps === true ? null : 'd1CellOps',
        ].filter(Boolean) as string[]
        throw cellCapabilityMissingError(
          cell,
          missing,
          caps,
          'Cell does not support K2 storage purge'
        )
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

  // ------------------------------------------------------- subscriptions
  // The consume side rides the generic cell-op channel as kind K2_OP
  // (payload {op,args}); the cell forwards to of-sql `/streams/{id}/{op}`.
  // Handlers enqueue then wait briefly server-side so callers normally get
  // the synchronous CF-shaped result; a slow cell falls back to the
  // platform-standard 202 + statusUrl poll.
  interface K2StreamRow {
    stream_id: string
    team_id: string
    name: string
  }

  async function resolveStream(c: Context): Promise<K2StreamRow> {
    const [stream] = await rows(
      deps,
      `select stream_id, team_id, name from plane_k2_streams
        where stream_id=$1 and cluster_id=$2`,
      [parse(streamId, c.req.param('streamId')), c.req.param('cellId')]
    )
    if (!stream) throw new OfControlError(404, 'K2 stream not found', 'OF_K2_NOT_FOUND')
    return {
      stream_id: String(stream.stream_id),
      team_id: String(stream.team_id),
      name: String(stream.name),
    }
  }

  const k2WaitMs = (c: Context): number =>
    Math.min(
      Math.max(
        Number(
          parse(z.coerce.number().int().min(0).max(10_000).optional(), c.req.query('waitMs')) ??
            5_000
        ),
        0
      ),
      10_000
    )

  async function runK2Op(
    c: Context,
    stream: K2StreamRow,
    op: string,
    args: Record<string, unknown>
  ): Promise<{ done: true; result: Record<string, unknown> } | { done: false; opId: string }> {
    requireApiKeyOp(c, { channel: 'cell', kind: 'K2_OP', payload: { op } })
    const cell = c.req.param('cellId')!
    const opId = randomUUID()
    const submitter = opSubmitter(c)
    await deps.pool.query(
      `insert into plane_cell_ops
         (id, cell_id, worker_id, resource_key, kind, payload, expires_at, team_id,
          submitter_kind, submitter_id, submitter_label)
       values ($1,$2,null,$3,'K2_OP',$4::jsonb, now() + interval '1 hour', $5,$6,$7,$8)`,
      [
        opId,
        cell,
        stream.stream_id,
        JSON.stringify({ op, args }),
        stream.team_id,
        ...opSubmitterValues(submitter),
      ]
    )
    const deadline = Date.now() + k2WaitMs(c)
    let delayMs = 100
    for (;;) {
      const [row] = await rows(
        deps,
        'select status, result, error from plane_cell_ops where id=$1 and cell_id=$2',
        [opId, cell]
      )
      const status = row ? String(row.status) : 'PENDING'
      if (status === 'DONE') {
        const result =
          row!.result != null && typeof row!.result === 'object'
            ? (row!.result as Record<string, unknown>)
            : {}
        if (result.success === false) {
          const code = typeof result.code === 'string' ? result.code : 'OF_K2_BACKEND_ERROR'
          const message = typeof result.error === 'string' ? result.error : 'K2 backend error'
          throw new OfControlError(k2ErrorStatus(code), message, code)
        }
        return { done: true, result }
      }
      if (status === 'FAILED') {
        const text = row?.error == null ? 'K2 backend error' : String(row.error)
        const match = /^([A-Z][A-Z0-9_]+): ([\s\S]+)$/.exec(text)
        if (match) {
          throw new OfControlError(k2ErrorStatus(match[1]!), match[2]!, match[1]!)
        }
        throw new OfControlError(502, text, 'OF_K2_BACKEND_ERROR')
      }
      if (status === 'EXPIRED') {
        throw new OfControlError(
          504,
          'K2 operation expired before the cell ran it',
          'OF_K2_OP_EXPIRED'
        )
      }
      if (Date.now() >= deadline || c.req.raw.signal?.aborted) {
        return { done: false, opId }
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      delayMs = Math.min(delayMs * 2, 500)
    }
  }

  const pending = (c: Context, cell: string, opId: string) =>
    c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)

  app.post(`${base}/:streamId/subscriptions`, async (c) => {
    const stream = await resolveStream(c)
    const body = parse(createK2SubscriptionInput, await readJson(c))
    const run = await runK2Op(c, stream, 'subscribe', {
      name: body.name,
      startAt: body.startAt,
    })
    if (!run.done) return pending(c, c.req.param('cellId')!, run.opId)
    return c.json({ data: { subscription: run.result.subscription ?? null } }, 201)
  })

  app.get(`${base}/:streamId/subscriptions`, async (c) => {
    const stream = await resolveStream(c)
    const run = await runK2Op(c, stream, 'subscriptions', {})
    if (!run.done) return pending(c, c.req.param('cellId')!, run.opId)
    return c.json({ data: { subscriptions: run.result.subscriptions ?? [] } })
  })

  app.get(`${base}/:streamId/subscriptions/:subscriptionId`, async (c) => {
    const stream = await resolveStream(c)
    const wanted = parse(subscriptionId, c.req.param('subscriptionId'))
    const run = await runK2Op(c, stream, 'subscriptions', {})
    if (!run.done) return pending(c, c.req.param('cellId')!, run.opId)
    const list = (run.result.subscriptions as { id: string }[] | undefined) ?? []
    const found = list.find((s) => s.id === wanted)
    if (!found) {
      throw new OfControlError(404, 'K2 subscription not found', 'OF_K2_SUBSCRIPTION_NOT_FOUND')
    }
    return c.json({ data: { subscription: found } })
  })

  app.delete(`${base}/:streamId/subscriptions/:subscriptionId`, async (c) => {
    const stream = await resolveStream(c)
    const run = await runK2Op(c, stream, 'unsubscribe', {
      subscriptionId: parse(subscriptionId, c.req.param('subscriptionId')),
    })
    if (!run.done) return pending(c, c.req.param('cellId')!, run.opId)
    if (run.result.deleted !== true) {
      throw new OfControlError(404, 'K2 subscription not found', 'OF_K2_SUBSCRIPTION_NOT_FOUND')
    }
    return c.json({ data: { deleted: true } })
  })

  app.post(`${base}/:streamId/subscriptions/:subscriptionId/consume`, async (c) => {
    const stream = await resolveStream(c)
    const body = parse(consumeK2Input, await readJson(c))
    const run = await runK2Op(c, stream, 'consume', {
      subscriptionId: parse(subscriptionId, c.req.param('subscriptionId')),
      workerId: body.workerId,
      maxRecords: body.maxRecords ?? 100,
    })
    if (!run.done) return pending(c, c.req.param('cellId')!, run.opId)
    return c.json({ data: translateK2Batch(run.result.batch) })
  })

  for (const action of ['ack', 'nack'] as const) {
    app.post(
      `${base}/:streamId/subscriptions/:subscriptionId/batches/:batchId/${action}`,
      async (c) => {
        const stream = await resolveStream(c)
        parse(batchK2Input, await readJsonOrEmpty(c))
        const run = await runK2Op(c, stream, action, {
          subscriptionId: parse(subscriptionId, c.req.param('subscriptionId')),
          batchId: parse(subscriptionId, c.req.param('batchId')),
        })
        if (!run.done) return pending(c, c.req.param('cellId')!, run.opId)
        return c.json({
          data: {
            batchId: c.req.param('batchId'),
            [action === 'ack' ? 'acked' : 'released']: true,
          },
        })
      }
    )
  }

  app.post(`${base}/:streamId/subscriptions/:subscriptionId/batches/:batchId/extend`, async (c) => {
    const stream = await resolveStream(c)
    const body = parse(extendK2Input, await readJson(c))
    const run = await runK2Op(c, stream, 'extend', {
      subscriptionId: parse(subscriptionId, c.req.param('subscriptionId')),
      batchId: parse(subscriptionId, c.req.param('batchId')),
      workerId: body.workerId,
    })
    if (!run.done) return pending(c, c.req.param('cellId')!, run.opId)
    return c.json({ data: { leasedUntilMs: run.result.leasedUntilMs ?? null } })
  })

  app.get(`${base}/:streamId/config`, async (c) => {
    const stream = await resolveStream(c)
    const run = await runK2Op(c, stream, 'config', {})
    if (!run.done) return pending(c, c.req.param('cellId')!, run.opId)
    return c.json({ data: { config: run.result.config ?? null } })
  })

  app.put(`${base}/:streamId/config`, async (c) => {
    const stream = await resolveStream(c)
    const body = parse(configureK2Input, await readJson(c))
    const run = await runK2Op(c, stream, 'configure', {
      name: stream.name,
      retentionSeconds: body.retentionSeconds,
    })
    if (!run.done) return pending(c, c.req.param('cellId')!, run.opId)
    return c.json({
      data: { config: { name: stream.name, retentionSeconds: body.retentionSeconds } },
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
