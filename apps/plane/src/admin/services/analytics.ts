import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  mapOp,
  opExpiresAt,
  opStatusUrl,
  parse,
  readJson,
  requireTeam,
  rows,
  teamId,
} from '../context.js'
import { cellCapabilityMissingError } from '../../capabilityMissing.js'

export const analyticsQueryInput = z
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
  .strict()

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
    const body = parse(analyticsQueryInput, await readJson(c))
    await requireTeam(deps, body.teamId)
    // Fail closed like the cache-purge path: an unknown cell or one that
    // cannot prove the AE_QUERY channel would leave the op PENDING until
    // expiry — retention only reaps ops that carry an expiry, so an
    // unguarded insert here leaks a permanent row per submission.
    const cell = c.req.param('cellId')
    const capabilities = await deps.store.cellCapabilities(cell)
    if (!capabilities?.analyticsEngine) {
      throw cellCapabilityMissingError(
        cell,
        ['analyticsEngine'],
        capabilities,
        'Cell does not support Analytics Engine queries'
      )
    }
    const opId = randomUUID()
    await deps.pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,null,$3,'AE_QUERY',$4,coalesce(to_timestamp($5::double precision), now() + interval '1 hour'))`,
      [
        opId,
        cell,
        `ae/${body.teamId}/${body.dataset}`,
        { tenant: body.teamId, dataset: body.dataset, sql: body.sql },
        body.expiresAt ?? null,
      ]
    )
    return c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)
  })

  // Datasets the team's Workers declare through ANALYTICS_ENGINE bindings
  // on their active version. There is still no dataset catalog: this lists
  // declared names (a declared dataset may hold no data yet), which is what
  // the console offers as query targets.
  app.get('/api/v1/cells/:cellId/analytics/datasets', async (c) => {
    const team = parse(teamId, c.req.query('teamId'))
    await requireTeam(deps, team)
    const list = await rows(
      deps,
      `select binding->>'resourceId' as dataset,
              array_agg(distinct w.name order by w.name) as workers
         from plane_workers w
         join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and w.team_id=$2
          and binding->>'type'='ANALYTICS_ENGINE'
          and coalesce(binding->>'resourceId','') <> ''
        group by 1
        order by 1`,
      [c.req.param('cellId'), team]
    )
    return c.json({
      data: {
        datasets: list.map((r) => ({ dataset: String(r.dataset), workers: r.workers as string[] })),
      },
    })
  })

  app.get('/api/v1/cells/:cellId/analytics/ops/:opId', async (c) => {
    const [op] = await rows(
      deps,
      `select id, seq, worker_id, resource_key, kind, status, result, error, expires_at, created_at
         from plane_cell_ops
        where cell_id=$1 and id=$2 and kind='AE_QUERY'`,
      [c.req.param('cellId'), c.req.param('opId')]
    )
    if (!op) throw new OfControlError(404, 'query op not found')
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
        order by seq desc limit 101`,
      [c.req.param('cellId'), team]
    )
    const truncated = list.length > 100
    const page = truncated ? list.slice(0, 100) : list
    return c.json({ data: { ops: page.map(mapOp), truncated } })
  })
}
