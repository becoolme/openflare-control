/**
 * Management API for failing a Worker with Durable Object classes over from a
 * LOST cell (#2444):
 * - POST /api/v1/cells/{lostCellId}/teams/{teamId}/workers/{name}/do-failover
 * - GET /api/v1/do-failovers/{failoverId}
 *
 * Authorization follows worker moves: starting a failover needs
 * `workers:write`, reading one needs `workers:read`.
 */
import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError, doPlacementStoreOf } from 'openflare-control'
import { recordAudit, resolveAuditActor } from '../audit.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import {
  DO_FAILOVER_FENCE_CAPABILITY,
  DO_FAILOVER_FENCE_OP_KIND,
  DO_FAILOVER_ID_RE,
  DO_FAILOVER_IDEMPOTENCY_KEY_MAX,
  doFailoverIdForIdempotencyKey,
  doFailoverMoveId,
  doFailoverNotFound,
  findExistingDoFailover,
  generateDoFailoverId,
  reconcileDoFailover,
} from '../doFailover.js'
import {
  WorkerMoveBlockedError,
  computeWorkerTransferability,
  loadWorkerForMove,
  workerIdOf,
  workerMoveSigningUnavailable,
} from '../workerMoves.js'
import {
  type AdminDeps,
  cellId,
  doClassLockKey,
  doWorkerLockKey,
  opSubmitter,
  opSubmitterValues,
  parse,
  readJson,
  rows,
  withTransaction,
} from './context.js'
import { requireApiKeyOp } from './apiKeys.js'
import { assertNotSystemWorker } from './workerGuards.js'
import { acquireAdvisoryXactLocks } from './workerVersionLocks.js'

export const doFailoverInput = z
  .object({
    targetCellId: cellId.describe(
      'Destination cell id; must be ACTIVE, report the doFailoverFence capability and share the source cell Durable Object placement store.'
    ),
    failoverId: z
      .string()
      .regex(DO_FAILOVER_ID_RE)
      .optional()
      .describe(
        'Optional client-supplied failover id; retrying the same id with the same source, worker and target returns the existing failover.'
      ),
  })
  .strict()

function conflict(message: string, code: string): OfControlError {
  return new OfControlError(409, message, code)
}

export function registerDoFailoverRoutes(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/do-failover', async (c) => {
    const { cellId: sourceCell, teamId: team, name } = c.req.param()
    parse(cellId, sourceCell)
    assertNotSystemWorker(name)
    const body = parse(doFailoverInput, await readJson(c))
    requireApiKeyOp(c, { channel: 'cell', kind: DO_FAILOVER_FENCE_OP_KIND })
    const rawHeader = c.req.header('idempotency-key')
    if (
      rawHeader !== undefined &&
      (rawHeader.length < 1 || rawHeader.length > DO_FAILOVER_IDEMPOTENCY_KEY_MAX)
    ) {
      throw new OfControlError(
        400,
        `Idempotency-Key must be 1-${DO_FAILOVER_IDEMPOTENCY_KEY_MAX} characters`
      )
    }
    if (body.targetCellId === sourceCell) {
      throw new OfControlError(400, 'targetCellId must differ from the lost cell')
    }
    if (!deps.signing) throw workerMoveSigningUnavailable()
    const workerId = workerIdOf(team, name)
    const idempotencyKey = rawHeader ?? body.failoverId ?? null
    const failoverId =
      body.failoverId ??
      (rawHeader ? doFailoverIdForIdempotencyKey(workerId, rawHeader) : generateDoFailoverId())
    const actor = resolveAuditActor(c)
    const identity = {
      failoverId,
      idempotencyKey,
      workerId,
      sourceCellId: sourceCell,
      targetCellId: body.targetCellId,
    }

    const existing = await findExistingDoFailover(deps.pool, identity)
    if (existing) {
      c.set('auditRecorded', true)
      const view = await reconcileDoFailover(deps.pool, deps.signing, existing)
      if (!view) throw doFailoverNotFound()
      return c.json({ data: view })
    }

    await withTransaction(deps, async (client) => {
      // Lock the two cells in a stable order (as worker moves do), then the
      // worker and its classes so class migrations, transfers and deletion
      // cannot interleave with the checks.
      const cellRows = await rows(
        client,
        `select cell_id,status,capabilities,lost_generation from plane_cells
          where cell_id = any($1::text[]) order by cell_id for update`,
        [[sourceCell, body.targetCellId]]
      )
      const source = cellRows.find((row) => row.cell_id === sourceCell)
      const target = cellRows.find((row) => row.cell_id === body.targetCellId)
      if (!source) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
      if (String(source.status ?? 'ACTIVE') !== 'LOST') {
        throw conflict(
          `Cell ${sourceCell} is not LOST; declare it lost before failing its Durable Objects over`,
          'OF_DO_FAILOVER_SOURCE_NOT_LOST'
        )
      }
      if (!target) throw new OfControlError(404, 'Target cell not found', 'OF_CELL_NOT_FOUND')
      if (String(target.status ?? 'ACTIVE') !== 'ACTIVE') {
        throw conflict(
          `Target cell ${body.targetCellId} status is ${String(target.status)}`,
          'OF_CELL_NOT_ACTIVE'
        )
      }
      const sourceStore = doPlacementStoreOf(source.capabilities)
      const targetStore = doPlacementStoreOf(target.capabilities)
      if (!sourceStore || !targetStore || sourceStore.fingerprint !== targetStore.fingerprint) {
        throw conflict(
          `Cells ${sourceCell} and ${body.targetCellId} do not share a Durable Object placement store`,
          'OF_DO_PLACEMENT_STORE_MISMATCH'
        )
      }
      const targetCaps = target.capabilities as Record<string, unknown> | null
      if (targetCaps?.[DO_FAILOVER_FENCE_CAPABILITY] !== true) {
        throw cellCapabilityMissingError(
          body.targetCellId,
          [DO_FAILOVER_FENCE_CAPABILITY],
          targetCaps
        )
      }

      await acquireAdvisoryXactLocks(
        client,
        [doWorkerLockKey(workerId)],
        deps.advisoryLockTimeoutMs
      )
      const worker = await loadWorkerForMove(client, {
        sourceCellId: sourceCell,
        teamId: team,
        name,
      })
      if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
      const classes = await rows(
        client,
        `select class_name,unique_key from plane_do_classes
          where worker_id=$1 order by class_name`,
        [workerId]
      )
      if (classes.length === 0) {
        throw conflict(
          'Worker declares no Durable Object classes; move it instead',
          'OF_DO_FAILOVER_NOT_NEEDED'
        )
      }
      await acquireAdvisoryXactLocks(
        client,
        classes.map((row) => doClassLockKey(`${workerId}:${String(row.class_name)}`)),
        deps.advisoryLockTimeoutMs
      )
      const [active] = await rows(
        client,
        `select failover_id from plane_do_failovers
          where worker_id=$1 and state in ('MOVING','FENCING') limit 1`,
        [workerId]
      )
      if (active) {
        throw conflict(
          `Worker already has an active Durable Object failover: ${String(active.failover_id)}`,
          'OF_DO_FAILOVER_ACTIVE'
        )
      }
      // The move repeats these checks; running them here refuses a blocked
      // Worker before a run exists.
      const report = await computeWorkerTransferability(client, {
        worker,
        targetCellId: body.targetCellId,
        allowDoClasses: true,
      })
      if (report.blockers.length > 0) throw new WorkerMoveBlockedError(report)

      const moveId = doFailoverMoveId(workerId, failoverId)
      await client.query(
        `insert into plane_do_failovers
           (failover_id, worker_id, team_id, worker_name, source_cell_id, target_cell_id,
            move_id, idempotency_key, actor_kind, actor_id,
            submitter_kind, submitter_id, submitter_label, source_lost_generation)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          failoverId,
          workerId,
          team,
          name,
          sourceCell,
          body.targetCellId,
          moveId,
          idempotencyKey,
          actor.kind,
          actor.id,
          ...opSubmitterValues(opSubmitter(c)),
          source.lost_generation == null ? null : Number(source.lost_generation),
        ]
      )
      await recordAudit(
        c,
        {
          action: 'worker.do_failover',
          teamId: team,
          resourceKind: 'worker',
          resourceId: `${sourceCell}/${name}`,
          details: {
            failoverId,
            workerId,
            name,
            sourceCellId: sourceCell,
            targetCellId: body.targetCellId,
            placementStore: sourceStore.fingerprint,
            moveId,
            classes: classes.map((row) => String(row.class_name)),
          },
        },
        client
      )
    }).catch(async (error: unknown) => {
      // A concurrent retry with the same id or key won the insert.
      if ((error as { code?: string }).code === '23505') {
        const raced = await findExistingDoFailover(deps.pool, identity)
        if (raced) {
          c.set('auditRecorded', true)
          return
        }
        throw new OfControlError(
          409,
          'Worker already has an active Durable Object failover',
          'OF_DO_FAILOVER_ACTIVE'
        )
      }
      throw error
    })
    // Starts the worker move of a fresh run, or advances a raced one.
    const view = await reconcileDoFailover(deps.pool, deps.signing, failoverId)
    if (!view) throw doFailoverNotFound()
    return c.json({ data: view })
  })

  app.get('/api/v1/do-failovers/:failoverId', async (c) => {
    const failoverId = c.req.param('failoverId')
    if (!DO_FAILOVER_ID_RE.test(failoverId)) throw doFailoverNotFound()
    const view = await reconcileDoFailover(deps.pool, deps.signing, failoverId)
    if (!view) throw doFailoverNotFound()
    return c.json({ data: view })
  })
}
