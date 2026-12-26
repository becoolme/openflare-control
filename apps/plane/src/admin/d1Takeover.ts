/**
 * Management API for taking a D1 database over from a LOST cell (#2468):
 * - POST /api/v1/cells/{lostCellId}/d1/databases/{databaseId}/takeover
 * - GET /api/v1/d1-takeovers/{takeoverId}
 *
 * Taking over a database needs `d1:write`; reading a takeover needs
 * `d1:read`.
 */
import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { OfControlError, d1StoreOf } from 'openflare-control'
import { recordAudit, resolveAuditActor } from '../audit.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import { d1NameConflictError, findD1DestinationConflict, lockD1Name } from '../d1Names.js'
import {
  D1_TAKEOVER_CAPABILITY,
  D1_TAKEOVER_ID_RE,
  D1_TAKEOVER_IDEMPOTENCY_KEY_MAX,
  D1_TAKEOVER_OP_KIND,
  d1TakeoverNotFound,
  findExistingD1Takeover,
  generateD1TakeoverId,
  reconcileD1Takeover,
} from '../d1Takeover.js'
import {
  type AdminDeps,
  cellId,
  databaseId,
  opSubmitter,
  opSubmitterValues,
  parse,
  readJson,
  rows,
  withTransaction,
} from './context.js'
import { requireApiKeyOp } from './apiKeys.js'

export const d1TakeoverInput = z
  .object({
    targetCellId: cellId.describe(
      'Destination cell id; must be ACTIVE, report d1Takeover and share the source cell D1 persistence store when both report d1Store.'
    ),
    callerKey: z
      .string()
      .min(1)
      .max(D1_TAKEOVER_IDEMPOTENCY_KEY_MAX)
      .describe(
        'Idempotency key scoped to this database; repeating it returns the existing takeover.'
      ),
    reason: z
      .string()
      .min(1)
      .max(512)
      .refine((value) => Buffer.byteLength(value, 'utf8') <= 512, {
        message: 'reason must be at most 512 bytes',
      })
      .describe('Optional operator reason recorded on the takeover and in the audit log.')
      .optional(),
  })
  .strict()

function conflict(message: string, code: string): OfControlError {
  return new OfControlError(409, message, code)
}

class RetryNameLock extends Error {}

export function registerD1TakeoverRoutes(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/cells/:cellId/d1/databases/:databaseId/takeover', async (c) => {
    const sourceCell = parse(cellId, c.req.param('cellId'))
    const id = parse(databaseId, c.req.param('databaseId'))
    const body = parse(d1TakeoverInput, await readJson(c))
    requireApiKeyOp(c, { channel: 'd1', kind: D1_TAKEOVER_OP_KIND })
    if (body.targetCellId === sourceCell) {
      throw new OfControlError(400, 'targetCellId must differ from the lost cell')
    }
    const actor = resolveAuditActor(c)

    const existing = await findExistingD1Takeover(deps.pool, {
      databaseId: id,
      callerKey: body.callerKey,
    })
    if (existing) {
      c.set('auditRecorded', true)
      const view = await reconcileD1Takeover(deps.pool, existing, deps.signing)
      if (!view) throw d1TakeoverNotFound()
      return c.json({ data: view })
    }

    let outcome: { takeoverId: string; created: boolean }
    try {
      outcome = await admitD1Takeover()
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        const raced = await findExistingD1Takeover(deps.pool, {
          databaseId: id,
          callerKey: body.callerKey,
        })
        if (raced) {
          c.set('auditRecorded', true)
          outcome = { takeoverId: raced, created: false }
        } else {
          const constraint = String((error as { constraint?: string }).constraint ?? '')
          if (constraint === 'plane_d1_takeovers_target_name') {
            throw d1NameConflictError(
              `target cell ${body.targetCellId} already reserves this D1 database name`
            )
          }
          throw conflict('D1 database already has an active takeover', 'OF_D1_TAKEOVER_ACTIVE')
        }
      } else {
        throw error
      }
    }

    async function admitD1Takeover(): Promise<{ takeoverId: string; created: boolean }> {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        // Read the source row's destination identity first. The destination
        // name lock is acquired inside the transaction after the cell row
        // locks, matching template provisioning's cell-then-name order, and
        // the row is rechecked under lock so a concurrent rename retries.
        const [pre] = await rows(
          deps,
          `select team_id, name, cluster_id
             from plane_d1_databases where database_id=$1`,
          [id]
        )
        const preLock =
          pre && String(pre.cluster_id) === sourceCell
            ? {
                teamId: String(pre.team_id),
                cellId: body.targetCellId,
                name: String(pre.name),
              }
            : null
        try {
          return await withTransaction(deps, async (client) => {
            const cellRows = await rows(
              client,
              `select cell_id,status,capabilities from plane_cells
                where cell_id = any($1::text[]) order by cell_id for update`,
              [[sourceCell, body.targetCellId]]
            )
            if (preLock) {
              await lockD1Name(client, preLock.teamId, preLock.cellId, preLock.name)
            }
            // A retry racing its own insert sees the row once the cell and
            // destination-name locks serialize the request, even if the
            // first request already moved the database to the target cell.
            const sameKey = await rows(
              client,
              'select takeover_id from plane_d1_takeovers where database_id=$1 and caller_key=$2',
              [id, body.callerKey]
            )
            if (sameKey[0]) {
              return { takeoverId: String(sameKey[0].takeover_id), created: false }
            }

            const source = cellRows.find((row) => row.cell_id === sourceCell)
            const target = cellRows.find((row) => row.cell_id === body.targetCellId)
            if (!source) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
            if (String(source.status ?? 'ACTIVE') !== 'LOST') {
              throw conflict(
                `Cell ${sourceCell} is not LOST; declare it lost before taking over its D1 databases`,
                'OF_D1_TAKEOVER_SOURCE_NOT_LOST'
              )
            }
            if (!target) throw new OfControlError(404, 'Target cell not found', 'OF_CELL_NOT_FOUND')
            if (String(target.status ?? 'ACTIVE') !== 'ACTIVE') {
              throw conflict(
                `Target cell ${body.targetCellId} status is ${String(target.status)}`,
                'OF_CELL_NOT_ACTIVE'
              )
            }
            const targetCaps = target.capabilities as Record<string, unknown> | null
            if (targetCaps?.[D1_TAKEOVER_CAPABILITY] !== true) {
              throw cellCapabilityMissingError(
                body.targetCellId,
                [D1_TAKEOVER_CAPABILITY],
                targetCaps
              )
            }
            const sourceStore = d1StoreOf(source.capabilities)
            const targetStore = d1StoreOf(target.capabilities)
            if (sourceStore && targetStore && sourceStore.fingerprint !== targetStore.fingerprint) {
              throw conflict(
                `Cells ${sourceCell} and ${body.targetCellId} do not share a D1 persistence store`,
                'OF_D1_STORE_MISMATCH'
              )
            }

            const [database] = await rows(
              client,
              `select database_id, team_id, name, writer_epoch
                 from plane_d1_databases
                where database_id=$1 and cluster_id=$2 for update`,
              [id, sourceCell]
            )
            if (!database) throw new OfControlError(404, 'D1 database not found')
            if (
              !pre ||
              String(database.team_id) !== String(pre.team_id) ||
              String(database.name) !== String(pre.name)
            ) {
              throw new RetryNameLock()
            }

            const destinationConflict = await findD1DestinationConflict(client, {
              teamId: String(database.team_id),
              cellId: body.targetCellId,
              name: String(database.name),
              exceptDatabaseId: id,
            })
            if (destinationConflict) {
              throw d1NameConflictError(
                destinationConflict.kind === 'database'
                  ? `Target cell ${body.targetCellId} already has a D1 database named ${String(database.name)}`
                  : `Target cell ${body.targetCellId} already reserves D1 database name ${String(database.name)} for an active takeover`
              )
            }

            const [active] = await rows(
              client,
              `select takeover_id from plane_d1_takeovers
                where database_id=$1 and state in ('PENDING','RUNNING') limit 1`,
              [id]
            )
            if (active) {
              throw conflict(
                `D1 database already has an active takeover: ${String(active.takeover_id)}`,
                'OF_D1_TAKEOVER_ACTIVE'
              )
            }
            const [pendingLegacy] = await rows(
              client,
              `select id from plane_d1_ops
                where database_id=$1 and status='PENDING'
                  and (expires_at is null or expires_at > now()) limit 1`,
              [id]
            )
            const [pendingGeneric] = await rows(
              client,
              `select id from plane_cell_ops
                where resource_key=$1 and status='PENDING'
                  and (expires_at is null or expires_at > now())
                  and kind in ('EXPORT','IMPORT','DROP','TAKEOVER') limit 1`,
              [id]
            )
            if (pendingLegacy || pendingGeneric) {
              throw conflict(
                'D1 database has pending work; wait for it to finish before taking over',
                'OF_D1_TAKEOVER_ACTIVE'
              )
            }

            const takeoverId = generateD1TakeoverId()
            const opId = randomUUID()
            const expectedEpoch = Number(database.writer_epoch ?? 1)
            const payload: Record<string, unknown> = { expectedEpoch }
            if (targetStore?.writerAddr) payload.writerAddr = targetStore.writerAddr
            if (body.reason !== undefined) payload.reason = body.reason
            await client.query(
              `insert into plane_d1_ops
                 (id, cell_id, database_id, kind, payload, expires_at, team_id,
                  submitter_kind, submitter_id, submitter_label, takeover_id)
               values ($1,$2,$3,$4,$5, now() + interval '1 hour', $6,$7,$8,$9,$10)`,
              [
                opId,
                body.targetCellId,
                id,
                D1_TAKEOVER_OP_KIND,
                payload,
                database.team_id,
                ...opSubmitterValues(opSubmitter(c)),
                takeoverId,
              ]
            )
            await client.query(
              `insert into plane_d1_takeovers
                 (takeover_id, database_id, database_name, team_id, source_cell_id,
                  target_cell_id, op_id, caller_key, state, expected_epoch, writer_addr,
                  reason)
               values ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9,$10,$11)`,
              [
                takeoverId,
                id,
                database.name,
                database.team_id,
                sourceCell,
                body.targetCellId,
                opId,
                body.callerKey,
                expectedEpoch,
                targetStore?.writerAddr ?? null,
                body.reason ?? null,
              ]
            )
            await recordAudit(
              c,
              {
                action: 'd1.database.takeover',
                teamId: String(database.team_id),
                resourceKind: 'd1_database',
                resourceId: id,
                details: {
                  takeoverId,
                  databaseId: id,
                  sourceCellId: sourceCell,
                  targetCellId: body.targetCellId,
                  callerKey: body.callerKey,
                  expectedEpoch,
                  writerAddr: targetStore?.writerAddr ?? null,
                  reason: body.reason ?? null,
                  storeFingerprint: sourceStore?.fingerprint ?? targetStore?.fingerprint ?? null,
                  actor: { kind: actor.kind, id: actor.id },
                },
              },
              client
            )
            return { takeoverId, created: true }
          })
        } catch (error) {
          if (error instanceof RetryNameLock) continue
          throw error
        }
      }
      throw new OfControlError(
        503,
        'D1 database name changed repeatedly during takeover admission; retry shortly',
        'OF_RESOURCE_BUSY'
      )
    }

    if (!outcome.created) c.set('auditRecorded', true)
    const view = await reconcileD1Takeover(deps.pool, outcome.takeoverId, deps.signing)
    if (!view) throw d1TakeoverNotFound()
    return c.json({ data: view })
  })

  app.get('/api/v1/d1-takeovers/:takeoverId', async (c) => {
    const takeoverId = c.req.param('takeoverId')
    if (!D1_TAKEOVER_ID_RE.test(takeoverId)) throw d1TakeoverNotFound()
    const view = await reconcileD1Takeover(deps.pool, takeoverId, deps.signing)
    if (!view) throw d1TakeoverNotFound()
    return c.json({ data: view })
  })
}
