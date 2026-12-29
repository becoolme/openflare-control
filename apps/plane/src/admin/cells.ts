import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  OF_CELL_TRAIN_VERSION_PATTERN,
  OfControlError,
  type OfCellCapabilities,
} from 'openflare-control'
import { collectRenderInputs } from '../renderInputs.js'
import { auditHint } from '../audit.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import { evaluateCellVersionGate, planeReleaseVersion } from '../cellVersionGate.js'
import { CellDrainBlockedError, activeCellBlockingOperations } from '../d1Takeover.js'
import { deleteBatched, RETENTION_DELETE_BATCH_SIZE } from '../retentionBatch.js'
import { validateCellEndpoints } from '../cellEndpoints.js'
import { cellLiveness } from '../metrics/cellLiveness.js'
import { appendPlaneEvent } from '../planeEvents.js'
import { recordAudit, resolveAuditActor } from '../audit.js'
import { publishCellInTransaction } from '../publish.js'
import { createPlaneCellTx } from '../planeCellTx.js'
import { settleActiveDoFailoversForCellReadmission } from '../doFailover.js'
import {
  type AdminDeps,
  cellId,
  iso,
  mapCell,
  mapOp,
  opStatusUrl,
  opSubmitter,
  opSubmitterValues,
  parse,
  readJson,
  requireMasterToken,
  rows,
  s,
  withTransaction,
} from './context.js'

export const CELL_DELETE_LOCK_TIMEOUT_MS = 5_000
export const CELL_DELETE_STATEMENT_TIMEOUT_MS = 30_000

/** Internal retry signal: a failover target appeared after the readmission
 * transaction chose the set of cell rows to lock in stable order. The
 * transaction rolls back and retries with that target included. */
class CellReadmissionLockRetry extends Error {}

type BatchedCellDeleteTable =
  'plane_publications' | 'plane_d1_ops' | 'plane_cell_ops' | 'plane_logs'

/** Delete one cell-owned large table in bounded primary-key batches. Every
 * table named here is expanded literally from the union above; user input is
 * never interpolated. The batches remain inside the cell-delete transaction
 * so the catalog still disappears atomically, while no single statement may
 * lock and WAL-log an unbounded row set. */
async function deleteCellRowsBatched(
  client: PoolClient,
  cell: string,
  table: BatchedCellDeleteTable
): Promise<void> {
  await deleteBatched(
    client,
    (limit) => ({
      text: `delete from ${table} where id in (
        select id from ${table} where cell_id=$1 limit $2
      )`,
      values: [cell, limit],
    }),
    { batchSize: RETENTION_DELETE_BATCH_SIZE, budgetMs: 0 }
  )
}

export const createCellInput = z.object({ cellId }).strict()

export const cellEndpointsInput = z
  .object({ endpoints: z.array(z.string().min(1).max(300)).min(1).max(8) })
  .strict()

const cellStatusPrecondition = z
  .object({
    status: z.enum(['ACTIVE', 'DRAINING']),
    generation: z.number().int().min(1),
  })
  .strict()

export const cellStatusInput = z
  .object({
    status: z.enum(['ACTIVE', 'DRAINING']),
    ifStatus: cellStatusPrecondition.optional(),
  })
  .strict()

export const declareCellLostInput = z
  .object({
    expectLastPollBefore: z.string().datetime({ offset: true }),
    reason: z.string().min(1).max(1024),
  })
  .strict()

/**
 * Clock skew tolerated between the operator's clock and the database clock
 * for a declare-lost freshness fence. Any fence at or after the database's
 * now fences nothing more than "now" does, so this only spares an operator
 * whose clock runs slightly ahead; a fence beyond it is refused outright.
 */
export const CELL_LOST_FENCE_FUTURE_SKEW_MS = 5_000

const releaseVersion = z.string().regex(OF_CELL_TRAIN_VERSION_PATTERN)

export const cellUpgradeInput = z
  .object({
    version: releaseVersion,
    ifStatus: cellStatusPrecondition.optional(),
  })
  .strict()

function mapLatestNodeUpgrade(row: Record<string, unknown> | null | undefined) {
  if (!row) return null
  const mapped = mapOp(row as never)
  const payload = (row.payload ?? null) as { version?: unknown } | null
  return {
    ...mapped,
    version: typeof payload?.version === 'string' ? payload.version : null,
    finishedAt:
      row.finished_at == null
        ? null
        : row.finished_at instanceof Date
          ? row.finished_at.toISOString()
          : new Date(String(row.finished_at)).toISOString(),
  }
}

async function latestNodeUpgrades(
  deps: AdminDeps,
  cells: readonly string[]
): Promise<Map<string, ReturnType<typeof mapLatestNodeUpgrade>>> {
  const out = new Map<string, ReturnType<typeof mapLatestNodeUpgrade>>()
  if (cells.length === 0) return out
  const result = await deps.pool.query(
    `select distinct on (cell_id) cell_id, id, seq, worker_id, resource_key, kind, payload,
            status, result, error, expires_at, created_at, finished_at
       from plane_cell_ops
      where cell_id = any($1::text[]) and kind='NODE_UPGRADE'
      order by cell_id, seq desc`,
    [cells]
  )
  for (const row of result.rows as (Record<string, unknown> & { cell_id: string })[]) {
    out.set(String(row.cell_id), mapLatestNodeUpgrade(row))
  }
  return out
}

function decorateCell(
  cell: ReturnType<typeof mapCell>,
  lastUpgrade: ReturnType<typeof mapLatestNodeUpgrade>,
  planeVersion: string
) {
  const gate = evaluateCellVersionGate(cell.capabilities as OfCellCapabilities | null)
  const capabilities = cell.capabilities as OfCellCapabilities | null
  const canUpgrade = capabilities?.nodeUpdater === true
  return {
    ...cell,
    trainVersion: gate.trainVersion,
    placementGate: { allowed: gate.allowed, reason: gate.reason },
    placementBlockedReason: gate.reason,
    upgradeTargetVersion: planeVersion,
    canUpgrade,
    lastUpgrade,
  }
}

export function registerCells(app: Hono, deps: AdminDeps): void {
  const livenessFields = (cell: string, now: number) => {
    const liveness = cellLiveness(deps.metrics, cell, now, deps.alertConfig?.cellSilentPeriods)
    return {
      health: liveness.health,
      lastHeartbeatAt:
        liveness.lastHeartbeatMs === null ? null : new Date(liveness.lastHeartbeatMs).toISOString(),
    }
  }

  app.get('/api/v1/cells', async (c) => {
    const list = await rows(
      deps,
      `select c.cell_id, c.cluster_id, c.revision, c.capabilities, c.status, c.status_generation, c.created_at,
              c.last_poll_at, c.lost_reason, c.lost_declared_by, c.lost_declared_at,
              e.endpoints, e.updated_at as endpoints_updated_at,
              (select count(*)::int from plane_workers w where w.cluster_id=c.cell_id) as workers,
              (select max(revision) from plane_publications p where p.cell_id=c.cell_id) as latest_revision
         from plane_cells c
         left join plane_cell_endpoints e on e.cell_id=c.cell_id
        order by c.cell_id`
    )
    const planeVersion = planeReleaseVersion()
    const upgrades = await latestNodeUpgrades(
      deps,
      list.map((row) => String(row.cell_id))
    )
    const now = Date.now()
    return c.json({
      data: {
        planeVersion,
        cells: list.map((row) => ({
          ...decorateCell(mapCell(row), upgrades.get(String(row.cell_id)) ?? null, planeVersion),
          ...livenessFields(s(row.cell_id), now),
        })),
      },
    })
  })

  app.post('/api/v1/cells', async (c) => {
    const body = parse(createCellInput, await readJson(c))
    await deps.pool.query(
      `insert into plane_cells (cell_id, cluster_id) values ($1,$1)
       on conflict (cell_id) do nothing`,
      [body.cellId]
    )
    return c.json({ data: { cellId: body.cellId } }, 201)
  })

  // Issue (or rotate) the cell's pull credential. The plaintext is returned
  // exactly once and only the sha256 is stored — there is no GET for it, and
  // a rotation invalidates the previous token on the next cell poll.
  // Master-only (also a master-only segment in the API-key matrix): the cell
  // token is the sole credential for the internal render-inputs and r2-mounts
  // pulls, which carry decrypted tenant secrets.
  app.post('/api/v1/cells/:cellId/token', async (c) => {
    requireMasterToken(c, deps)
    const cell = c.req.param('cellId')
    parse(cellId, cell)
    const [exists] = await rows(deps, 'select 1 from plane_cells where cell_id=$1', [cell])
    if (!exists) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
    const token = randomBytes(32).toString('hex')
    const tokenHash = createHash('sha256').update(token).digest('hex')
    await deps.pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
       on conflict (cell_id) do update set token_hash=excluded.token_hash,
         created_at=now()`,
      [cell, tokenHash]
    )
    return c.json({ data: { cellId: cell, token } }, 201)
  })

  // Edge-registry writes: the addresses the edge router uses to reach this
  // cell's of-host ingress. The plane never dials them (strict cell-pull
  // sync), so the registry is operator-authored truth, validated in shape
  // only — reachability is the installer/operator's responsibility and is
  // verified end-to-end by the first real request through the edge.
  app.put('/api/v1/cells/:cellId/endpoint', async (c) => {
    const cell = c.req.param('cellId')
    parse(cellId, cell)
    const body = parse(cellEndpointsInput, await readJson(c))
    const endpoints = validateCellEndpoints(body.endpoints)
    if (!endpoints) {
      throw new OfControlError(
        400,
        'Invalid endpoints: expect 1-8 distinct host:port entries (bracketed IPv6 allowed), no scheme/credentials/path'
      )
    }
    const [exists] = await rows(deps, 'select 1 from plane_cells where cell_id=$1', [cell])
    if (!exists) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
    const result = await deps.pool.query(
      `insert into plane_cell_endpoints (cell_id, endpoints) values ($1,$2)
       on conflict (cell_id) do update set endpoints=excluded.endpoints, updated_at=now()
       returning endpoints, updated_at`,
      [cell, JSON.stringify(endpoints)]
    )
    const row = result.rows[0] as { endpoints: string[]; updated_at: Date }
    return c.json({
      data: { cellId: cell, endpoints: row.endpoints, updatedAt: row.updated_at.toISOString() },
    })
  })

  app.delete('/api/v1/cells/:cellId/endpoint', async (c) => {
    const cell = c.req.param('cellId')
    parse(cellId, cell)
    const deleted = await deps.pool.query('delete from plane_cell_endpoints where cell_id=$1', [
      cell,
    ])
    return c.json({ data: { deleted: (deleted.rowCount ?? 0) > 0 } })
  })

  // Placement lifecycle. DRAINING refuses new worker creation in this cell
  // (enforced in the workers route) while existing workers keep publishing —
  // evacuation itself is a deliberate operator workflow, never an automatic
  // migration, because cell-local state (KV/D1/R2/queues/DO) does not move.
  app.put('/api/v1/cells/:cellId/status', async (c) => {
    const cell = c.req.param('cellId')
    parse(cellId, cell)
    const body = parse(cellStatusInput, await readJson(c))
    const updateOnce = async () =>
      withTransaction(deps, async (db) => {
        // Failover admission and worker moves lock cell rows in cell-id order.
        // Readmission must join that order before it can atomically settle an
        // active failover and publish the target cleanup. The first target
        // list is a pre-lock snapshot; after the source row is held no new
        // failover can be admitted for it, so a newly visible target means a
        // concurrently committing admission and is handled by one retry.
        const candidates = await rows(
          db,
          `select target_cell_id from plane_do_failovers
            where source_cell_id=$1 and state in ('MOVING','FENCING')`,
          [cell]
        )
        const lockIds = [
          ...new Set([cell, ...candidates.map((row) => String(row.target_cell_id))]),
        ].sort()
        const cellRows = await rows(
          db,
          `select cell_id,status, status_generation, lost_reason, lost_declared_by, lost_declared_at
             from plane_cells where cell_id=any($1::text[]) order by cell_id for update`,
          [lockIds]
        )
        const current = cellRows.find((row) => row.cell_id === cell)
        if (!current) return false
        const previousStatus = String(current.status)
        let statusGeneration = Number(current.status_generation)
        // Compare under the same row lock as readmission and publication.
        // Explicit operator readmission remains available without a condition.
        if (
          body.ifStatus &&
          (body.ifStatus.status !== previousStatus || body.ifStatus.generation !== statusGeneration)
        ) {
          throw new OfControlError(
            409,
            'Cell status changed since it was read',
            'OF_CELL_STATUS_CHANGED'
          )
        }
        if (body.status === 'DRAINING' && previousStatus !== 'DRAINING') {
          const blocking = await activeCellBlockingOperations(db, cell)
          if (blocking.length > 0) throw new CellDrainBlockedError(cell, blocking)
        }
        const hadLossDeclaration =
          previousStatus === 'LOST' ||
          current.lost_reason != null ||
          current.lost_declared_by != null ||
          current.lost_declared_at != null
        let publicationRevision: number | null = null
        let doFailovers: { failoverId: string; state: string; reason: string | null }[] = []
        if (previousStatus !== body.status) {
          if (previousStatus === 'LOST') {
            if (!deps.signing) throw new OfControlError(501, 'Signing is not configured')
            const activeTargets = await rows(
              db,
              `select target_cell_id from plane_do_failovers
                where source_cell_id=$1 and state in ('MOVING','FENCING')`,
              [cell]
            )
            if (activeTargets.some((row) => !lockIds.includes(String(row.target_cell_id)))) {
              throw new CellReadmissionLockRetry()
            }
            doFailovers = await settleActiveDoFailoversForCellReadmission(db, deps.signing, cell)
          }
          const changed = await db.query(
            `update plane_cells
                set status=$2, status_generation=nextval('plane_cell_status_generation'),
                    lost_reason=case when $2='ACTIVE' then null else lost_reason end,
                    lost_declared_by=case when $2='ACTIVE' then null else lost_declared_by end,
                    lost_declared_at=case when $2='ACTIVE' then null else lost_declared_at end
              where cell_id=$1 returning status_generation`,
            [cell, body.status]
          )
          statusGeneration = Number(changed.rows[0].status_generation)
          await appendPlaneEvent(db, {
            kind: 'cell.status.changed',
            resourceKind: 'cell',
            resourceId: cell,
            payload: {
              cellId: cell,
              status: body.status,
              previousStatus,
            },
          })
          // Leaving LOST must immediately republish the real projection. The
          // newest envelope is otherwise the empty loss document even though
          // the cell is accepted again.
          if (previousStatus === 'LOST') {
            publicationRevision = await publishCellInTransaction(createPlaneCellTx(db, cell), {
              cellId: cell,
              signing: deps.signing!,
              cause: `CELL_STATUS_${body.status}`,
            })
          }
          if (body.status === 'ACTIVE' && hadLossDeclaration) {
            await recordAudit(
              c,
              {
                action: 'cell.clear_lost',
                resourceKind: 'cell',
                resourceId: cell,
                details: {
                  reason: current.lost_reason == null ? null : s(current.lost_reason),
                  lostDeclaredBy:
                    current.lost_declared_by == null ? null : s(current.lost_declared_by),
                  lostDeclaredAt:
                    current.lost_declared_at instanceof Date
                      ? current.lost_declared_at.toISOString()
                      : iso(current.lost_declared_at),
                  publicationRevision,
                  ...(doFailovers.length > 0 ? { doFailovers } : {}),
                },
              },
              db
            )
          }
        }
        return { publicationRevision, statusGeneration }
      })

    let updated:
      false | { publicationRevision: number | null; statusGeneration: number } | undefined
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        updated = await updateOnce()
        break
      } catch (error) {
        if (!(error instanceof CellReadmissionLockRetry)) throw error
        if (attempt === 3) {
          throw new OfControlError(
            503,
            'Cell status update could not acquire a consistent failover lock; retry shortly',
            'OF_RESOURCE_BUSY'
          )
        }
      }
    }
    if (!updated) {
      throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
    }
    return c.json({
      data: { cellId: cell, status: body.status, ...updated },
    })
  })

  // Explicit disaster declaration. The freshness expectation is the operator's
  // split-brain fence: a cell that authenticated after that instant may still
  // be merely partitioned, so the declaration is refused. A fence later than
  // the database clock (which also stamps last_poll_at), beyond a few seconds
  // of skew, would accept every poll recorded so far and so fence nothing; it
  // is refused outright. Comparisons happen at the millisecond precision the
  // cells API exposes, so an exact observed lastPollAt is an equality fence
  // even when PostgreSQL stored extra sub-millisecond digits. The fence is
  // advisory: last_poll_at is throttled and best-effort, so passing it does
  // not prove the cell is down; the operator must confirm that out of band.
  // Once declared, the next desired
  // document is an empty complete replacement; volumes on the cell are not
  // tombstoned or purged by that document.
  app.post('/api/v1/cells/:cellId/declare-lost', async (c) => {
    const cell = c.req.param('cellId')
    parse(cellId, cell)
    const body = parse(declareCellLostInput, await readJson(c))
    const expected = new Date(body.expectLastPollBefore)
    const actor = resolveAuditActor(c)
    const result = await withTransaction(deps, async (db) => {
      const [current] = await rows(
        db,
        `select status,
            coalesce(
              date_trunc('milliseconds', last_poll_at) > date_trunc('milliseconds', $2::timestamptz),
              false
            ) as poll_after_fence,
            date_trunc('milliseconds', $2::timestamptz) >
              now() + (($3::double precision) / 1000.0) * interval '1 second' as fence_in_future
          from plane_cells where cell_id=$1 for update`,
        [cell, body.expectLastPollBefore, CELL_LOST_FENCE_FUTURE_SKEW_MS]
      )
      if (!current) return null
      if (current.fence_in_future === true) {
        throw new OfControlError(
          400,
          'expectLastPollBefore is later than the control plane clock; pass the last_poll_at you observed',
          'OF_CELL_LOST_FENCE_IN_FUTURE'
        )
      }
      if (String(current.status) === 'LOST') {
        const [existing] = await rows(
          db,
          'select lost_reason, lost_declared_by, lost_declared_at from plane_cells where cell_id=$1',
          [cell]
        )
        return { alreadyLost: true, row: existing, publicationRevision: null }
      }
      if (current.poll_after_fence === true) {
        throw new OfControlError(
          409,
          'Cell polled desired state after expectLastPollBefore; refuse to declare it lost',
          'OF_CELL_LOST_FRESHNESS_MISMATCH'
        )
      }
      const declaredBy = `${actor.kind}:${actor.id}`
      await db.query(
        `update plane_cells
            set status='LOST', status_generation=nextval('plane_cell_status_generation'), lost_reason=$2, lost_declared_by=$3, lost_declared_at=now(),
                lost_generation=lost_generation+1
          where cell_id=$1`,
        [cell, body.reason, declaredBy]
      )
      await appendPlaneEvent(db, {
        kind: 'cell.status.changed',
        resourceKind: 'cell',
        resourceId: cell,
        payload: {
          cellId: cell,
          status: 'LOST',
          previousStatus: String(current.status),
          reason: body.reason,
        },
      })
      if (!deps.signing) throw new OfControlError(501, 'Signing is not configured')
      const publicationRevision = await publishCellInTransaction(createPlaneCellTx(db, cell), {
        cellId: cell,
        signing: deps.signing,
        cause: 'CELL_DECLARE_LOST',
      })
      const [row] = await rows(
        db,
        'select lost_reason, lost_declared_by, lost_declared_at from plane_cells where cell_id=$1',
        [cell]
      )
      await recordAudit(
        c,
        {
          action: 'cell.declare_lost',
          resourceKind: 'cell',
          resourceId: cell,
          details: {
            reason: body.reason,
            expectLastPollBefore: expected.toISOString(),
            publicationRevision,
          },
        },
        db
      )
      return { alreadyLost: false, row, publicationRevision }
    })
    if (!result) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
    const row = result.row ?? {}
    return c.json({
      data: {
        cellId: cell,
        status: 'LOST',
        lostReason: row.lost_reason == null ? null : s(row.lost_reason),
        lostDeclaredBy: row.lost_declared_by == null ? null : s(row.lost_declared_by),
        lostDeclaredAt: iso(row.lost_declared_at),
        publicationRevision: result.publicationRevision,
      },
    })
  })

  app.get('/api/v1/cells/:cellId', async (c) => {
    const cell = c.req.param('cellId')
    const [state] = await rows(
      deps,
      `select c.*, e.endpoints, e.updated_at as endpoints_updated_at
         from plane_cells c
         left join plane_cell_endpoints e on e.cell_id=c.cell_id
        where c.cell_id=$1`,
      [cell]
    )
    if (!state) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
    const [counts] = await rows(
      deps,
      `select
         (select count(*)::int from plane_workers where cluster_id=$1) as workers,
         (select count(*)::int from plane_publications where cell_id=$1) as publications,
         (select count(*)::int from plane_d1_ops where cell_id=$1) as d1_ops,
         (select count(*)::int from plane_cell_ops where cell_id=$1) as cell_ops`,
      [cell]
    )
    const [latest] = await rows(
      deps,
      `select revision, ack_status, issued_at, expires_at from plane_publications
        where cell_id=$1 order by revision desc limit 1`,
      [cell]
    )
    const mappedCell = mapCell({ ...state, ...counts })
    const planeVersion = planeReleaseVersion()
    const upgrades = await latestNodeUpgrades(deps, [cell])
    return c.json({
      data: {
        ...decorateCell(mappedCell, upgrades.get(cell) ?? null, planeVersion),
        ...livenessFields(cell, Date.now()),
        latestPublication: latest ?? null,
      },
    })
  })

  // Upgrade one node to the plane's release train. The node updater pulls
  // the resulting NODE_UPGRADE cell op, verifies the target release evidence
  // and performs the rollback-safe recreate locally. Admission is deliberately
  // strict: only the currently running plane version may be targeted, the
  // cell must not be LOST, the cell must have reported the node-updater
  // capability, and at most one node upgrade may be pending per cell. A
  // retained Idempotency-Key replay returns the original op before these
  // fresh-admission checks, so a retried response can never enqueue twice.
  // Callers relying on an observed lifecycle state (for example a specific
  // DRAINING generation) may pin it with `ifStatus`; the check runs under the
  // same cell row lock as insertion.
  app.post('/api/v1/cells/:cellId/upgrade', async (c) => {
    const cell = c.req.param('cellId')
    parse(cellId, cell)
    const body = parse(cellUpgradeInput, await readJson(c))
    const requestId = parse(
      z
        .string()
        .regex(/^[a-zA-Z0-9._:-]{1,128}$/)
        .optional(),
      c.req.header('Idempotency-Key')
    )
    const planeVersion = planeReleaseVersion()
    auditHint(c, {
      action: 'cell.upgrade',
      resourceKind: 'cell',
      resourceId: cell,
      details: { version: body.version },
    })
    if (body.version !== planeVersion) {
      throw new OfControlError(
        409,
        `Plane runs ${planeVersion}; it cannot ask cell ${cell} to upgrade to ${body.version}. Upgrade the plane first.`,
        'OF_CELL_UPGRADE_PLANE_VERSION_MISMATCH'
      )
    }
    const submitter = opSubmitter(c)
    const op = await withTransaction(deps, async (db) => {
      const [state] = await rows(
        db,
        'select status, status_generation, capabilities from plane_cells where cell_id=$1 for update',
        [cell]
      )
      if (!state) throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
      const caps = (state.capabilities as OfCellCapabilities | null) ?? null
      if (caps?.nodeUpdater !== true) {
        throw cellCapabilityMissingError(cell, ['nodeUpdater'], caps)
      }
      if (requestId) {
        const [previous] = await rows(
          db,
          `select id, seq, payload->>'version' as version from plane_cell_ops
            where cell_id=$1 and kind='NODE_UPGRADE' and upgrade_request_id=$2`,
          [cell, requestId]
        )
        if (previous) {
          if (previous.version !== body.version)
            throw new OfControlError(
              409,
              'Upgrade key already used for another version',
              'OF_CELL_UPGRADE_PLANE_VERSION_MISMATCH'
            )
          return { id: String(previous.id), seq: Number(previous.seq) }
        }
      }
      const status = String(state.status)
      if (status === 'LOST') {
        throw new OfControlError(
          409,
          `Cell ${cell} is lost: node upgrades are refused until it is activated again`,
          'OF_CELL_LOST'
        )
      }
      if (
        body.ifStatus &&
        (body.ifStatus.status !== status ||
          body.ifStatus.generation !== Number(state.status_generation))
      ) {
        throw new OfControlError(
          409,
          'Cell status changed since it was read',
          'OF_CELL_STATUS_CHANGED'
        )
      }
      const [active] = await rows(
        db,
        `select id from plane_cell_ops
          where cell_id=$1 and kind='NODE_UPGRADE' and status='PENDING'
            and (expires_at is null or expires_at > now())
          limit 1`,
        [cell]
      )
      if (active) {
        throw new OfControlError(
          409,
          `Cell ${cell} already has a node upgrade running (op ${String(active.id)})`,
          'OF_CELL_UPGRADE_IN_PROGRESS'
        )
      }
      const id = randomUUID()
      const inserted = await db.query(
        `insert into plane_cell_ops
           (id, cell_id, worker_id, resource_key, kind, payload, expires_at,
            team_id, submitter_kind, submitter_id, submitter_label, upgrade_request_id)
         values ($1,$2,'','','NODE_UPGRADE',$3::jsonb,now() + interval '24 hours',$4,$5,$6,$7,$8)
         returning seq`,
        [
          id,
          cell,
          JSON.stringify({ version: body.version }),
          null,
          ...opSubmitterValues(submitter),
          requestId ?? null,
        ]
      )
      return { id, seq: Number((inserted.rows[0] as { seq: number | string }).seq) }
    })
    return c.json(
      {
        data: {
          id: op.id,
          opId: op.id,
          seq: op.seq,
          channel: 'cell',
          statusUrl: opStatusUrl(cell, op.id),
        },
      },
      202
    )
  })

  app.get('/api/v1/cells/:cellId/render-inputs', async (c) => {
    const inputs = await collectRenderInputs(deps.pool, c.req.param('cellId'), deps.secrets)
    return c.json({ data: inputs })
  })

  app.delete('/api/v1/cells/:cellId', async (c) => {
    const cell = c.req.param('cellId')
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Bound every lock wait and each individual batch. The delete remains
      // retryable: a pathological table fails the transaction instead of
      // pinning the cell row and a pooled connection indefinitely.
      await client.query("select set_config('lock_timeout', $1, true)", [
        `${CELL_DELETE_LOCK_TIMEOUT_MS}ms`,
      ])
      await client.query("select set_config('statement_timeout', $1, true)", [
        `${CELL_DELETE_STATEMENT_TIMEOUT_MS}ms`,
      ])
      // Lock the cell before anything else. A missing cell must 404 before
      // the cleanup runs, not after it commits, and the lock serialises this
      // delete with writers that follow the same cell-lock convention (cell
      // publish, resource delete and activation): a resource they create
      // before this lock is granted is removed with the cell, and one they
      // create afterwards starts from a fresh cell row.
      const locked = await client.query('select 1 from plane_cells where cell_id=$1 for update', [
        cell,
      ])
      if (locked.rowCount === 0) {
        throw new OfControlError(404, 'Cell not found', 'OF_CELL_NOT_FOUND')
      }
      // Standalone containers carry no cascade from the cell, and their
      // runtime teardown (signed container tombstones, volume retention)
      // needs the cell itself. Deleting the cell underneath them would leave
      // their hostnames claimed and routed at a cell id that a later
      // re-creation would silently inherit. Refuse until they are deleted.
      const live = await client.query(
        'select count(*)::int as n from plane_containers where cluster_id=$1 and deleted_at is null',
        [cell]
      )
      if (Number(live.rows[0]?.n ?? 0) > 0) {
        throw new OfControlError(
          409,
          'Cell still hosts standalone containers; delete them before removing the cell',
          'OF_CELL_NOT_EMPTY'
        )
      }
      // Deleting either side of an active D1 takeover would drop its
      // reservation and the preserved promotion state while the target cell
      // may still promote the writer from the shared object store.
      const takeovers = await client.query(
        `select takeover_id from plane_d1_takeovers
          where (source_cell_id=$1 or target_cell_id=$1)
            and state in ('PENDING','RUNNING')
          order by created_at, takeover_id limit 1`,
        [cell]
      )
      if (takeovers.rowCount && takeovers.rowCount > 0) {
        throw new OfControlError(
          409,
          `Cell has an active D1 database takeover: ${String(takeovers.rows[0]?.takeover_id)}`,
          'OF_CELL_NOT_EMPTY'
        )
      }
      // Cell deletion bypasses the per-worker DELETE route, but it removes
      // the same worker incarnations. Match exactly the rows this delete
      // removes rather than only the denormalized hook cell: hooks for
      // resources placed elsewhere must stay live, while recreating this cell
      // and a same-named worker must never resurrect a leaked URL. Revoking
      // after the deleting statement keeps the row-lock ordering safe against
      // a concurrent hook mint (which locks the live target row first).
      const deletedWorkers = await client.query(
        `delete from plane_workers
          where cluster_id in (select cell_id from plane_cells where cell_id=$1)
          returning id`,
        [cell]
      )
      const deletedWorkerIds = deletedWorkers.rows.map((row) => String(row.id))
      if (deletedWorkerIds.length > 0) {
        await client.query(
          `update plane_deploy_hooks set revoked_at=now()
            where target_kind='worker' and target_id=any($1::text[]) and revoked_at is null`,
          [deletedWorkerIds]
        )
      }
      await deleteCellRowsBatched(client, cell, 'plane_publications')
      await deleteCellRowsBatched(client, cell, 'plane_d1_ops')
      await deleteCellRowsBatched(client, cell, 'plane_cell_ops')
      await deleteCellRowsBatched(client, cell, 'plane_logs')
      await client.query('delete from plane_vectorize_indexes where cluster_id=$1', [cell])
      // R2 remote mounts are the only table holding encrypted credentials and
      // they have no FK to the bucket or the cell, so a bucket delete alone
      // leaves the credentials behind forever.
      await client.query('delete from plane_r2_mounts where cell_id=$1', [cell])
      // Cluster-scoped resources carry no cascade FK — without these a
      // re-created cell id resurrects the old cell's resource catalog.
      await client.query('delete from plane_hyperdrives where cluster_id=$1', [cell])
      await client.query('delete from plane_d1_databases where cluster_id=$1', [cell])
      await client.query('delete from plane_r2_buckets where cluster_id=$1', [cell])
      await client.query('delete from plane_kv_namespaces where cluster_id=$1', [cell])
      await client.query('delete from plane_queues where cluster_id=$1', [cell])
      await client.query('delete from plane_k2_streams where cluster_id=$1', [cell])
      await client.query('delete from plane_pg_tenants where cluster_id=$1', [cell])
      await client.query('delete from plane_cell_resources where cell_id=$1', [cell])
      // Only soft-deleted containers remain after the guard. Their volume
      // retention and tombstones are meaningful only while the cell can still
      // receive them; keeping them would hand a re-created cell id volumes
      // that point at a node that no longer exists. Deleting the container
      // cascades deployments, secrets, volumes, runtime rows, public ports and
      // volume-backup policies. Volume-backup history rows have no FK and are
      // left in place.
      await client.query('delete from plane_cell_container_status where cluster_id=$1', [cell])
      await client.query('delete from plane_container_deletions where cluster_id=$1', [cell])
      const deletedContainers = await client.query(
        'delete from plane_containers where cluster_id=$1 returning container_id',
        [cell]
      )
      const deletedContainerIds = deletedContainers.rows.map((row) => String(row.container_id))
      if (deletedContainerIds.length > 0) {
        await client.query(
          `update plane_deploy_hooks set revoked_at=now()
            where target_kind='app' and target_id=any($1::text[]) and revoked_at is null`,
          [deletedContainerIds]
        )
      }
      // Alarm snapshots are keyed only by the cell id and carry no cascade
      // FK — leaving one behind hands a re-created cell id alarm visibility
      // state the previous incarnation planted.
      await client.query('delete from plane_cell_alarm_snapshots where cell_id=$1', [cell])
      await client.query('delete from plane_cells where cell_id=$1', [cell])
      await client.query('commit')
      // The metrics store is not transactional with Postgres: drop the cell's
      // series once its catalog is gone.
      // A failure here must not turn the committed delete into a 500.
      for (const bucket of deps.metrics.bucketNames()) {
        try {
          deps.metrics.deleteSeries(bucket, { cell })
        } catch (error) {
          console.warn('cell metrics cleanup failed', { cell, bucket, error })
        }
      }
      return c.json({ data: { deleted: true } })
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
  })
}
