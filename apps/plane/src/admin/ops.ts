import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  type AdminDeps,
  databaseId,
  mapOp,
  opExpiresAt,
  opStatusUrl,
  opSubmitter,
  opSubmitterValues,
  parse,
  readJson,
  rows,
} from './context.js'
import { filterOpsForApiKey, requireApiKeyOp, reauthorizeApiKeyAfterWait } from './apiKeys.js'
import { assertNoPendingD1Work, withD1OpTransaction } from './services/d1Ops.js'
import { d1SessionConstraint } from '../d1Session.js'

const expires = opExpiresAt
/** Maximum rows returned by either generic op ledger; callers get `truncated`. */
export const CELL_OPS_LIST_LIMIT = 200

// Kinds the generic endpoint accepts. Destructive DROP is intentionally
// absent: it must go through the resource DELETE lifecycle so reference
// scanning, purge pending state, catalog retirement and advisory locking
// cannot be bypassed. Resource-scoped kinds (R2_*, KV_*,
// STORAGE_PURGE, D1) carry server-injected scope — tenantId/bucketId/
// namespaceId/databaseId and a resource_key pointing at the target — so
// they can only be minted by the dedicated per-resource endpoints, which
// verify the row exists on this cell first. Accepting them here with a
// caller-supplied resourceKey would let ops target another team's
// resources. Anything else would sit PENDING forever — fail at the
// boundary instead of enqueueing an op nothing can ack.
// CRON_RUN is the manual cron trigger; the worker-scoped
// `.../workers/:name/cron/run` endpoint is the validated path (it checks the
// schedule against the active version and applies the run-now expiry
// default). Accepted here too for parity with WF_* — the cell resolves all
// identity from the signed desired and fails closed on anything it cannot
// serve, so an unvalidated enqueue is never a confused-deputy risk.
const CELL_OP_KINDS = [
  'WF_CREATE',
  'WF_GET',
  'WF_ACTION',
  'WF_EVENT',
  'WF_DELETE',
  'CRON_RUN',
] as const

// The cell trusts op payloads as control-plane-attested scope. The dedicated
// per-resource endpoints inject `tenantId`/`namespaceId`/`bucketId`/…
// server-side from verified rows; this generic endpoint must never let a
// caller write those fields itself (it would mint ops against resources on
// another tenant). Keep in sync with the scope keys each scoped endpoint
// injects — an omitted key is a bypass.
const SCOPE_PAYLOAD_KEYS = [
  'tenantId',
  'namespaceId',
  'physicalId',
  'storageId',
  'storage',
  'databaseId',
  'queueId',
  'bucketName',
  'bucketId',
  'indexId',
  'hyperdriveId',
  'accountId',
] as const

export const cellOpsInput = z
  .object({
    kind: z.enum(CELL_OP_KINDS),
    workerId: z.string().min(1).max(128).optional(),
    resourceKey: z.string().max(128).optional(),
    payload: z.record(z.string(), z.unknown()),
    expiresAt: expires,
  })
  .strict()

/** Sleep, resolving immediately when the request signal aborts. */
function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function findOp(deps: AdminDeps, cell: string, id: string) {
  const [d1] = await rows(
    deps,
    `select id, seq, database_id, kind, status, result, error, bookmark, expires_at, created_at, delivered_at
       from plane_d1_ops where cell_id=$1 and id=$2`,
    [cell, id]
  )
  if (d1) return { channel: 'd1', op: mapOp(d1) }
  const [cellOp] = await rows(
    deps,
    `select id, seq, worker_id, resource_key, kind, status, result, error, expires_at, created_at, delivered_at
       from plane_cell_ops where cell_id=$1 and id=$2`,
    [cell, id]
  )
  if (cellOp) return { channel: 'cell', op: mapOp(cellOp) }
  return null
}

export const d1OpsInput = z
  .object({
    databaseId,
    kind: z.enum(['EXECUTE', 'MIGRATIONS_APPLY', 'PROMOTE']),
    payload: z.record(z.string(), z.unknown()),
    expiresAt: expires,
  })
  .strict()

export function registerOps(app: Hono, deps: AdminDeps): void {
  app.post('/api/v1/cells/:cellId/d1-ops', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(d1OpsInput, await readJson(c))
    if (body.kind === 'EXECUTE' && body.payload.session !== undefined) {
      parse(d1SessionConstraint, body.payload.session)
    }
    const id = randomUUID()
    // Same serialization as the dedicated per-resource endpoints: the row
    // lock plus the pending-work assertion run in one transaction, so an
    // op minted here cannot race structural work (or, for EXECUTE, run
    // against a database whose restore/promote/import is still pending).
    // EXECUTE exempts sibling EXECUTE ops, matching the query endpoint.
    const seq = await withD1OpTransaction(deps, cell, body.databaseId, async (client, db) => {
      await assertNoPendingD1Work(
        client,
        cell,
        body.databaseId,
        body.kind === 'EXECUTE' ? { exceptKinds: ['EXECUTE'] } : {}
      )
      const inserted = await client.query(
        `insert into plane_d1_ops (id, cell_id, database_id, kind, payload, expires_at, team_id, submitter_kind, submitter_id, submitter_label)
         values ($1,$2,$3,$4,$5,coalesce(to_timestamp($6::double precision), now() + interval '1 hour'),$7,$8,$9,$10)
         returning seq`,
        [
          id,
          cell,
          body.databaseId,
          body.kind,
          body.payload,
          body.expiresAt ?? null,
          db.team_id,
          ...opSubmitterValues(opSubmitter(c)),
        ]
      )
      return Number(inserted.rows[0]!.seq)
    })
    return c.json(
      { data: { id, opId: id, seq, channel: 'd1', statusUrl: opStatusUrl(cell, id) } },
      201
    )
  })

  app.get('/api/v1/cells/:cellId/d1-ops', async (c) => {
    const status = c.req.query('status')
    const list = await rows(
      deps,
      `select id, seq, database_id, kind, status, result, error, bookmark, expires_at, created_at, delivered_at
         from plane_d1_ops where cell_id=$1 and ($2::text is null or (case
           when status='PENDING' and delivered_at is null and expires_at is not null
             and expires_at <= now() then 'EXPIRED' else status end)=$2)
        order by seq limit $3`,
      [c.req.param('cellId'), status ?? null, CELL_OPS_LIST_LIMIT + 1]
    )
    const truncated = list.length > CELL_OPS_LIST_LIMIT
    const page = truncated ? list.slice(0, CELL_OPS_LIST_LIMIT) : list
    return c.json({
      data: { ops: filterOpsForApiKey(c, 'd1', page).map(mapOp), truncated },
    })
  })

  app.post('/api/v1/cells/:cellId/cell-ops', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(cellOpsInput, await readJson(c))
    requireApiKeyOp(c, { channel: 'cell', kind: body.kind })
    for (const key of SCOPE_PAYLOAD_KEYS) {
      if (key in body.payload) {
        throw new OfControlError(400, `payload.${key} is server-managed — use the scoped endpoint`)
      }
    }
    // `team_id` is the owning team of the target worker verified on this
    // cell. When `workerId` is absent it stays NULL: generic workflow/cron
    // ops resolve their worker cell-side from the signed desired state, and
    // `payload`/`resourceKey` are caller-supplied, not ownership evidence, so
    // the plane deliberately records no team rather than guessing one. A
    // supplied `workerId` that does not resolve fails the lookup with 404 and
    // never mints a row.
    let teamId: string | null = null
    if (body.workerId !== undefined) {
      const [worker] = await rows(
        deps,
        'select team_id from plane_workers where id=$1 and cluster_id=$2',
        [body.workerId, cell]
      )
      if (!worker) throw new OfControlError(404, 'Worker not found')
      teamId = String(worker.team_id)
    }
    const id = randomUUID()
    // Same durable attribution as the per-resource op inserts: the op row
    // carries the authenticated principal, not only the audit log entry.
    const submitter = opSubmitter(c)
    await deps.pool.query(
      `insert into plane_cell_ops
         (id, cell_id, worker_id, resource_key, kind, payload, expires_at,
          team_id, submitter_kind, submitter_id, submitter_label)
       values ($1,$2,$3,$4,$5,$6,coalesce(to_timestamp($7::double precision), now() + interval '1 hour'),$8,$9,$10,$11)`,
      [
        id,
        cell,
        body.workerId ?? null,
        body.resourceKey ?? '',
        body.kind,
        body.payload,
        body.expiresAt ?? null,
        teamId,
        ...opSubmitterValues(submitter),
      ]
    )
    const [op] = await rows(deps, 'select seq from plane_cell_ops where id=$1', [id])
    return c.json(
      {
        data: {
          id,
          opId: id,
          seq: Number(op!.seq),
          channel: 'cell',
          statusUrl: opStatusUrl(cell, id),
        },
      },
      201
    )
  })

  app.get('/api/v1/cells/:cellId/cell-ops', async (c) => {
    const status = c.req.query('status')
    const list = await rows(
      deps,
      `select id, seq, worker_id, resource_key, kind, payload, status, result, error, expires_at, created_at, delivered_at
         from plane_cell_ops where cell_id=$1 and ($2::text is null or (case
           when status='PENDING' and delivered_at is null and expires_at is not null
             and expires_at <= now() then 'EXPIRED' else status end)=$2)
        order by seq limit $3`,
      [c.req.param('cellId'), status ?? null, CELL_OPS_LIST_LIMIT + 1]
    )
    const truncated = list.length > CELL_OPS_LIST_LIMIT
    const page = truncated ? list.slice(0, CELL_OPS_LIST_LIMIT) : list
    return c.json({
      data: { ops: filterOpsForApiKey(c, 'cell', page).map(mapOp), truncated },
    })
  })

  // Unified op lookup, optionally waiting for a terminal state. Data-plane
  // operations (D1 query, R2 get/put, KV, workflows) are asynchronous by
  // design; callers poll one id instead of learning each channel's shape.
  app.get('/api/v1/cells/:cellId/ops/:id', async (c) => {
    const cell = c.req.param('cellId')
    const id = c.req.param('id')
    const waitMs = Math.min(Math.max(Number(c.req.query('waitMs') ?? '0') || 0, 0), 30_000)
    const deadline = Date.now() + waitMs
    const signal = c.req.raw.signal
    let waited = false
    // Backoff between polls: a fixed 100ms loop from a waiting fleet is
    // thousands of queries per second against a degraded cell/DB — exactly
    // when the pool can least afford it — so the interval doubles from
    // 100ms to a 500ms cap. A client disconnect (deploy, load-balancer
    // timeout) aborts the sleep immediately instead of burning queries
    // until the deadline; the loop exits after at most one more lookup.
    let delayMs = 100
    for (;;) {
      const found = await findOp(deps, cell, id)
      if (!found) throw new OfControlError(404, 'Op not found')
      if (found.op.status !== 'PENDING' || Date.now() >= deadline || signal?.aborted) {
        // A result learned only after waiting must not reach a credential
        // whose revocation or narrowing landed during the wait.
        if (waited) await reauthorizeApiKeyAfterWait(c, deps)
        return c.json({ data: found })
      }
      waited = true
      await sleepUnlessAborted(delayMs, signal)
      delayMs = Math.min(delayMs * 2, 500)
    }
  })
}
