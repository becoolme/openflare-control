import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import {
  type AdminDeps,
  mapOp,
  opExpiresAt,
  parse,
  readJson,
  requireTeam,
  rows,
  teamId,
} from '../context.js'

/**
 * Analytics Engine SQL query proxy. Datasets are write-created (CF
 * semantics — no catalog table), so the tenant boundary itself is the
 * isolation: a team may query any dataset name, but only ever sees its
 * own tenant prefix — the cell registers nothing else. Payload shape is
 * server-constructed verbatim (the cell deserializes with
 * `deny_unknown_fields`).
 */
export function registerAnalyticsService(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/cells/:cellId/analytics/query', async (c) => {
    const body = parse(
      z
        .object({
          teamId,
          dataset: z
            .string()
            .min(1)
            .max(256)
            .regex(/^[A-Za-z0-9_]+$/),
          sql: z
            .string()
            .min(1)
            .max(16 * 1024),
          expiresAt: opExpiresAt,
        })
        .strict(),
      await readJson(c)
    )
    await requireTeam(deps, body.teamId)
    const opId = randomUUID()
    await deps.pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,null,$3,'AE_QUERY',$4,to_timestamp($5::double precision))`,
      [
        opId,
        c.req.param('cellId'),
        `ae/${body.teamId}/${body.dataset}`,
        { tenant: body.teamId, dataset: body.dataset, sql: body.sql },
        body.expiresAt ?? null,
      ]
    )
    return c.json({ data: { opId, channel: 'cell' } }, 202)
  })

  app.get('/api/v1/cells/:cellId/analytics/ops/:opId', async (c) => {
    const [op] = await rows(
      deps,
      `select id, seq, worker_id, resource_key, kind, status, result, error, expires_at, created_at
         from plane_cell_ops
        where cell_id=$1 and id=$2 and kind='AE_QUERY'`,
      [c.req.param('cellId'), c.req.param('opId')]
    )
    if (!op) throw new VrtControlError(404, 'query op not found')
    return c.json({ data: { op: mapOp(op) } })
  })

  app.get('/api/v1/cells/:cellId/analytics/ops', async (c) => {
    const team = c.req.query('teamId') ?? null
    const list = await rows(
      deps,
      `select id, seq, worker_id, resource_key, kind, status, result, error, expires_at, created_at
         from plane_cell_ops
        where cell_id=$1 and kind='AE_QUERY'
          and ($2::text is null or resource_key like 'ae/' || $2 || '/%')
        order by seq desc limit 100`,
      [c.req.param('cellId'), team]
    )
    return c.json({ data: { ops: list.map(mapOp) } })
  })
}
