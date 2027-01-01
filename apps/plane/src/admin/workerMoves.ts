/**
 * Management API for moving a Worker between cells (#2405):
 * - GET .../workers/{name}/transferability?target={cellId}
 * - POST .../workers/{name}/move
 * - GET /api/v1/worker-moves/{moveId}
 *
 * Authorization uses the existing `workers` resource scope: reads need
 * `workers:read`, moving needs `workers:write` (there is no per-cell scope;
 * the same scope authorizes both source and target cell operations).
 */
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { auditHint, recordAudit, resolveAuditActor } from '../audit.js'
import { type AdminDeps, cellId, parse, readJson } from './context.js'
import { assertNotSystemWorker } from './workerGuards.js'
import {
  WORKER_MOVE_IDEMPOTENCY_KEY_MAX,
  WORKER_MOVE_ID_RE,
  WorkerMoveBlockedError,
  computeWorkerTransferability,
  generateWorkerMoveId,
  loadWorkerForMove,
  plannedWorkerMovePublications,
  readWorkerMove,
  reconcileWorkerMove,
  startWorkerMove,
  workerIdOf,
  workerMoveIdForIdempotencyKey,
  workerMoveNotFound,
} from '../workerMoves.js'

export const workerTransferabilityQuery = z
  .object({
    target: cellId
      .optional()
      .describe('Optional target cell id. Omit to return only target-independent blockers.'),
  })
  .strict()

export const workerMoveInput = z
  .object({
    targetCellId: cellId.describe('Destination cell id; must exist and be ACTIVE.'),
    dryRun: z
      .boolean()
      .optional()
      .describe(
        'Return the transferability report and planned publications without writing a move or publication.'
      ),
    moveId: z
      .string()
      .regex(WORKER_MOVE_ID_RE)
      .optional()
      .describe(
        'Optional client-supplied move id; retrying the same id with the same source, worker and target returns the existing move.'
      ),
  })
  .strict()

export function registerWorkerMoves(app: Hono, deps: AdminDeps): void {
  const workerBase = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'

  app.get(`${workerBase}/transferability`, async (c) => {
    const { cellId: sourceCell, teamId: team, name } = c.req.param()
    assertNotSystemWorker(name)
    const query = parse(workerTransferabilityQuery, c.req.query())
    const worker = await loadWorkerForMove(deps.pool, {
      sourceCellId: sourceCell,
      teamId: team,
      name,
    })
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    const report = await computeWorkerTransferability(deps.pool, {
      worker,
      targetCellId: query.target ?? null,
    })
    return c.json({ data: report })
  })

  app.post(`${workerBase}/move`, async (c) => {
    const { cellId: sourceCell, teamId: team, name } = c.req.param()
    assertNotSystemWorker(name)
    const body = parse(workerMoveInput, await readJson(c))
    const rawHeader = c.req.header('idempotency-key')
    let headerKey: string | undefined
    if (rawHeader !== undefined) {
      if (rawHeader.length < 1 || rawHeader.length > WORKER_MOVE_IDEMPOTENCY_KEY_MAX) {
        throw new OfControlError(
          400,
          `Idempotency-Key must be 1-${WORKER_MOVE_IDEMPOTENCY_KEY_MAX} characters`
        )
      }
      headerKey = rawHeader
    }
    const workerId = workerIdOf(team, name)
    const actor = resolveAuditActor(c)
    const proposedMoveId =
      body.moveId ??
      (headerKey ? workerMoveIdForIdempotencyKey(workerId, headerKey) : generateWorkerMoveId())
    const auditBase = {
      teamId: team,
      resourceKind: 'worker',
      resourceId: `${sourceCell}/${name}`,
    }

    if (body.dryRun === true) {
      const worker = await loadWorkerForMove(deps.pool, {
        sourceCellId: sourceCell,
        teamId: team,
        name,
      })
      if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
      const report = await computeWorkerTransferability(deps.pool, {
        worker,
        targetCellId: body.targetCellId,
      })
      auditHint(c, {
        ...auditBase,
        details: {
          dryRun: true,
          moveId: proposedMoveId,
          workerId,
          name,
          sourceCellId: sourceCell,
          targetCellId: body.targetCellId,
          report,
        },
      })
      if (report.blockers.length > 0) throw new WorkerMoveBlockedError(report)
      return c.json({
        data: {
          dryRun: true,
          moveId: proposedMoveId,
          sourceCellId: sourceCell,
          targetCellId: body.targetCellId,
          report,
          plannedPublications: plannedWorkerMovePublications(
            proposedMoveId,
            sourceCell,
            body.targetCellId
          ),
        },
      })
    }

    let result: Awaited<ReturnType<typeof startWorkerMove>>
    try {
      result = await startWorkerMove(deps, {
        sourceCellId: sourceCell,
        targetCellId: body.targetCellId,
        teamId: team,
        name,
        moveId: proposedMoveId,
        idempotencyKey: headerKey ?? body.moveId ?? null,
        actor: { kind: actor.kind, id: actor.id },
        onCreated: async (client, move, report) => {
          await recordAudit(
            c,
            {
              action: 'worker.move',
              teamId: team,
              resourceKind: 'worker',
              resourceId: `${sourceCell}/${name}`,
              details: {
                moveId: move.moveId,
                workerId,
                name,
                sourceCellId: sourceCell,
                targetCellId: body.targetCellId,
                report,
              },
            },
            client
          )
        },
      })
    } catch (error) {
      if (error instanceof WorkerMoveBlockedError) {
        auditHint(c, {
          ...auditBase,
          details: {
            moveId: proposedMoveId,
            workerId,
            name,
            sourceCellId: sourceCell,
            targetCellId: body.targetCellId,
            report: error.report,
          },
        })
      }
      throw error
    }

    let move = result.move
    if ((move.state === 'PENDING' || move.state === 'TARGET_APPLIED') && !result.created) {
      const advanced = await reconcileWorkerMove(deps.pool, deps.signing, move.moveId)
      if (advanced) move = advanced
    }
    if (!result.created) {
      // The move was already audited when it was created; an idempotent retry
      // returns the existing row without writing a second move event.
      c.set('auditRecorded', true)
    }
    return c.json({ data: move })
  })

  app.get('/api/v1/worker-moves/:moveId', async (c) => {
    const moveId = c.req.param('moveId')
    if (!WORKER_MOVE_ID_RE.test(moveId)) throw workerMoveNotFound()
    let move = await readWorkerMove(deps.pool, moveId)
    if (!move) throw workerMoveNotFound()
    if (move.state === 'PENDING' || move.state === 'TARGET_APPLIED') {
      const advanced = await reconcileWorkerMove(deps.pool, deps.signing, moveId)
      if (advanced) move = advanced
    }
    return c.json({ data: move })
  })
}
