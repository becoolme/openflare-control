/** Bounded batched deletes shared by every retention table. Kept in a leaf
 * module so retention.ts, bundle retention and Git retention can all use it
 * without an import cycle. */
import type { Pool, PoolClient } from 'pg'

/** Per-table delete budget for one pass unless PLANE_RETENTION_BUDGET_MS is set. */
export const DEFAULT_RETENTION_BUDGET_MS = 30_000
export const RETENTION_DELETE_BATCH_SIZE = 5_000

export interface BatchedDeleteOptions {
  batchSize?: number
  /** Wall-clock budget for this call; 0 = unbounded. Default DEFAULT_RETENTION_BUDGET_MS. */
  budgetMs?: number
  /** Clock seam for tests; defaults to Date.now. */
  now?: () => number
}

export interface BatchedDeleteResult {
  deleted: number
  /** True when the loop stopped on the time budget after a full batch, so more rows may remain. */
  truncated: boolean
}

interface ResolvedBatchedDeleteOptions {
  batchSize: number
  deadline: number
  now: () => number
}

export function resolveBatchedDeleteOptions(
  opts: BatchedDeleteOptions
): ResolvedBatchedDeleteOptions {
  const batchSize = opts.batchSize ?? RETENTION_DELETE_BATCH_SIZE
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error('retention batchSize must be a positive integer')
  }
  const budgetMs = opts.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 0) {
    throw new Error('retention budgetMs must be a non-negative integer')
  }
  const now = opts.now ?? Date.now
  return { batchSize, deadline: budgetMs > 0 ? now() + budgetMs : Number.POSITIVE_INFINITY, now }
}

/**
 * Delete in bounded batches until no rows qualify or the time budget expires.
 * At least one batch always runs, so a pass always makes progress; a pass that
 * stops on the budget reports `truncated` so the sweep can surface the backlog
 * and the next pass can continue. Ingest above the old fixed 20-round cap
 * (100,000 rows per table per pass) is no longer silently undeletable.
 */
export async function deleteBatched(
  pool: Pool | PoolClient,
  sql: (limit: number) => { text: string; values: unknown[] },
  opts: BatchedDeleteOptions = {}
): Promise<BatchedDeleteResult> {
  const { batchSize, deadline, now } = resolveBatchedDeleteOptions(opts)
  let deleted = 0
  for (;;) {
    const q = sql(batchSize)
    const res = await pool.query(q.text, q.values)
    const count = res.rowCount ?? 0
    deleted += count
    if (count < batchSize) break
    if (now() >= deadline) return { deleted, truncated: true }
  }
  return { deleted, truncated: false }
}
