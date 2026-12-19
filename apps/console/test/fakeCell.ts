/** A stand-in cell controller for browser e2e. The real plane queues cell ops
 *  (KV/R2/Queue/Workflow/cache, D1 queries…) for a cell to pull over the
 *  internal channel; without a cell they stay PENDING forever, so the console
 *  success paths are unreachable. This helper registers a cell token and
 *  drives the SAME internal pull/ack HTTP routes a real cell uses — the plane
 *  side-effects on ack (R2 mounts, D1 promotions, lifecycle locks) still run.
 *
 *  Tests decide what the cell "does" with a handler per op kind. Unhandled
 *  kinds are left PENDING (so a test can still assert the honest PENDING UI).
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Harness } from './harness.js'

export interface CellOp {
  id: string
  seq: number
  kind: string
  workerId?: string
  resourceKey?: string
  databaseId?: string
  payload: Record<string, unknown>
}
export type OpReply =
  | { status: 'DONE'; result?: unknown }
  | { status: 'FAILED'; error: string; result?: unknown }
  | undefined
export type OpHandler = (op: CellOp) => OpReply | Promise<OpReply>

export interface FakeCell {
  /** every op seen so far (cell + d1 channels), oldest first */
  seen: CellOp[]
  /** replace/add handlers at runtime */
  on: (kind: string, handler: OpHandler) => void
  /** resolves with the first op matching the predicate (already seen or future) */
  waitFor: (pred: (op: CellOp) => boolean, timeout?: number) => Promise<CellOp>
  /** authenticated internal-channel request as this cell, for cell-driven
   *  side effects that are not op acks (for example restore download URLs) */
  request: (method: string, path: string, body?: unknown) => Promise<Response>
  stop: () => Promise<void>
}

export async function startFakeCell(
  harness: Harness,
  cellId: string,
  handlers: Record<string, OpHandler> = {},
  opts: { d1Handlers?: Record<string, OpHandler>; intervalMs?: number } = {}
): Promise<FakeCell> {
  const token = randomBytes(24).toString('hex')
  await harness.pool.query(
    'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
    [cellId]
  )
  await harness.pool.query(
    `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
       on conflict (cell_id) do update set token_hash=excluded.token_hash`,
    [cellId, createHash('sha256').update(token).digest('hex')]
  )
  const port = (harness.planeServer.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}/api/internal/clusters/${cellId}/of`
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const cellHandlers = { ...handlers }
  const d1Handlers = { ...(opts.d1Handlers ?? {}) }
  const seen: CellOp[] = []
  const seenIds = new Set<string>()
  let running = true

  async function drain(channel: 'cell-ops' | 'd1-ops', table: Record<string, OpHandler>) {
    const res = await fetch(`${base}/${channel}`, { headers })
    if (!res.ok) return
    const { data } = (await res.json()) as { data: { ops: CellOp[] } }
    const acks: unknown[] = []
    for (const op of data.ops) {
      const key = channel + ':' + op.id
      if (!seenIds.has(key)) {
        seenIds.add(key)
        seen.push(op)
      }
      const handler = table[op.kind] ?? table['*']
      if (!handler) continue
      const reply = await handler(op)
      if (!reply) continue
      acks.push({ seq: op.seq, ...reply })
    }
    if (acks.length)
      await fetch(`${base}/${channel}/ack`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ acks }),
      })
  }

  const loop = (async () => {
    while (running) {
      try {
        await drain('cell-ops', cellHandlers)
        await drain('d1-ops', d1Handlers)
      } catch {
        /* plane restarting / closing — keep polling */
      }
      await new Promise((r) => setTimeout(r, opts.intervalMs ?? 150))
    }
  })()

  return {
    seen,
    on(kind, handler) {
      cellHandlers[kind] = handler
    },
    async waitFor(pred, timeout = 10_000) {
      const deadline = Date.now() + timeout
      for (;;) {
        const hit = seen.find(pred)
        if (hit) return hit
        if (Date.now() > deadline) throw new Error('fake cell never saw a matching op')
        await new Promise((r) => setTimeout(r, 100))
      }
    },
    request(method, path, body) {
      return fetch(`${base}/${path.replace(/^\/+/, '')}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    },
    async stop() {
      running = false
      await loop
    },
  }
}
