import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  validOfCronExpression,
  OfControlError,
  OF_MAX_CRON_EXPR_LEN,
  OF_MAX_IDENTIFIER_LEN,
} from 'openflare-control'
import {
  type AdminDeps,
  opExpiresAt,
  opStatusUrl,
  parse,
  readJson,
  rows,
  workerId,
} from './context.js'

/**
 * Manual cron trigger ("Run now" — Cloudflare's test-scheduled analogue).
 *
 * The plane cannot call into a cell (the controller is pull-based), so a
 * manual run rides the cell-op queue as kind `CRON_RUN`. The op payload
 * carries ONLY the caller-facing selector — `{scheduleId}` xor
 * `{expression}` — never identity material: the cell resolves worker,
 * active version and schedule authority from its installed signed
 * `compute.desired` at execution time and fails closed on a mismatch.
 *
 * Semantics decided here (the cell executor consumes this contract):
 * - exactly one selector: `scheduleId` fires a trigger configured on the
 *   worker's ACTIVE version; `expression` is the arbitrary test-scheduled
 *   escape hatch (a worker with no configured triggers can still be
 *   test-fired, as long as it has an active version);
 * - a manual run never consumes or is shadowed by the automatic
 *   idempotency slot — each op is an independent, intentional execution
 *   keyed by the op id cell-side;
 * - "run now" is time-sensitive: the op defaults to a short expiry so a
 *   trigger dequeued long after the click does not execute. Operators
 *   rolling a cell image without executor support therefore never see a
 *   stale manual run fire retroactively.
 */
export const CRON_RUN_KIND = 'CRON_RUN'
export const CRON_RUN_DEFAULT_TTL_S = 600

export const cronRunInput = z
  .object({
    scheduleId: z
      .string()
      .min(1)
      .max(OF_MAX_IDENTIFIER_LEN)
      .regex(/^[A-Za-z0-9_.:-]+$/)
      .optional(),
    expression: z.string().min(1).max(OF_MAX_CRON_EXPR_LEN).optional(),
    expiresAt: opExpiresAt,
  })
  .strict()

export function registerCronRun(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/cron/run', async (c) => {
    const cell = c.req.param('cellId')
    const id = workerId(c.req.param('teamId'), c.req.param('name'))
    const body = parse(cronRunInput, await readJson(c))
    if ((body.scheduleId === undefined) === (body.expression === undefined)) {
      throw new OfControlError(400, 'Exactly one of scheduleId/expression is required')
    }
    if (body.expression !== undefined && !validOfCronExpression(body.expression)) {
      throw new OfControlError(400, 'Invalid cron expression')
    }
    const [worker] = await rows(
      deps,
      'select active_version_id from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    const activeVersionId = (worker.active_version_id as string | null) ?? null
    if (!activeVersionId) {
      throw new OfControlError(409, 'Worker has no active version — deploy before a manual run')
    }
    if (body.scheduleId !== undefined) {
      const version = await deps.store.getVersionByVersionId(id, activeVersionId)
      const configured = version?.crons.some((cron) => cron.scheduleId === body.scheduleId)
      if (!configured) {
        throw new OfControlError(404, 'Cron trigger not found on the active version')
      }
    }
    // Identity is server-verified here and re-resolved cell-side from the
    // signed desired at execution time; the payload forwards the selector
    // verbatim. The expiry default keeps "run now" honest — an op the cell
    // cannot serve within the window (down, or an image without executor
    // support) never fires retroactively.
    const payload: Record<string, unknown> = {}
    if (body.scheduleId !== undefined) payload.scheduleId = body.scheduleId
    if (body.expression !== undefined) payload.expression = body.expression
    const expiresAt = body.expiresAt ?? Math.floor(Date.now() / 1000) + CRON_RUN_DEFAULT_TTL_S
    const opId = randomUUID()
    await deps.pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,$3,$4,$5,$6,to_timestamp($7::double precision))`,
      [opId, cell, id, body.scheduleId ?? '', CRON_RUN_KIND, payload, expiresAt]
    )
    return c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)
  })
}
