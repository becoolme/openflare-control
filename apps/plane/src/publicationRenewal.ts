/**
 * Publication renewal sweep (issue #679).
 *
 * Snapshot publications embed their expiry in the signature and cells reject
 * expired desired state, so a quiet control plane must re-sign each cell's
 * latest publication before it lapses. `renewCellPublicationIfDue` (in the
 * control package) does the per-cell work under the cell lock and re-checks
 * due-ness there; this sweep is only the fan-out.
 *
 * The old fan-out loaded every cell and renewed them one at a time in
 * arbitrary order, so a pass grew linearly with cell count and the cells
 * renewed last were the ones closest to serving an expired snapshot.
 *
 * This sweep instead:
 *  - orders cells by their latest publication's `expires_at` ascending
 *    (cells with no publication last — renewal never bootstraps first
 *    state, mutations own that), so the most urgent cells renew first; and
 *  - renews with bounded concurrency (`PLANE_PUBLISH_RENEWAL_CONCURRENCY`,
 *    default 4), so a large fleet finishes inside the renewal window
 *    without opening a transaction per cell all at once.
 *
 * Correctness does not depend on the ordering or the concurrency: the
 * per-cell transaction still serializes against request-driven publishes
 * and re-checks due-ness under the cell lock. A cell that fails is reported
 * through `onError` and the sweep continues with the remaining cells.
 */
import type { Pool } from 'pg'
import { logPlaneEvent } from './observability.js'
import {
  renewCellPublicationIfDue,
  type OfCellTx,
  type OfControlStore,
  type OfRenewalOutcome,
  type SnapshotSigningContext,
} from 'openflare-control'

export const DEFAULT_PUBLICATION_RENEWAL_CONCURRENCY = 4
export const MAX_PUBLICATION_RENEWAL_CONCURRENCY = 16

/** Cells soonest to expire first; cells without any publication sort last. */
export const RENEWAL_CELL_ORDER_SQL = `
  select c.cluster_id
    from plane_cells c
    left join lateral (
      select p.expires_at
        from plane_publications p
       where p.cell_id = c.cell_id
       order by p.revision desc
       limit 1
    ) latest on true
   order by latest.expires_at asc nulls last, c.cluster_id`

export interface PublicationRenewalResult {
  cells: number
  renewed: number
  notDue: number
  noPublication: number
  failed: number
}

export interface PublicationRenewalDeps {
  pool: Pool
  store: Pick<OfControlStore, 'runCellTransaction'>
  signing: SnapshotSigningContext
  /** Bounded fan-out width; 1..MAX_PUBLICATION_RENEWAL_CONCURRENCY. */
  concurrency?: number
  /** Clock seam for tests; defaults to the wall clock at each cell. */
  now?: () => Date
  /** Per-cell failure sink (error reporting in main). */
  onError?: (error: unknown, clusterId: string) => void
  /** Test seam: defaults to the control package's renewal step. */
  renewDue?: (
    tx: OfCellTx,
    args: { now: Date; signing: SnapshotSigningContext }
  ) => Promise<OfRenewalOutcome>
}

export async function renewAllCellPublicationsIfDue(
  deps: PublicationRenewalDeps
): Promise<PublicationRenewalResult> {
  const concurrency = deps.concurrency ?? DEFAULT_PUBLICATION_RENEWAL_CONCURRENCY
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_PUBLICATION_RENEWAL_CONCURRENCY
  ) {
    throw new Error(
      `publication renewal concurrency must be an integer between 1 and ${MAX_PUBLICATION_RENEWAL_CONCURRENCY}`
    )
  }
  const now = deps.now ?? (() => new Date())
  const renewDue = deps.renewDue ?? renewCellPublicationIfDue
  const { rows } = await deps.pool.query<{ cluster_id: string }>(RENEWAL_CELL_ORDER_SQL)
  const result: PublicationRenewalResult = {
    cells: rows.length,
    renewed: 0,
    notDue: 0,
    noPublication: 0,
    failed: 0,
  }
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= rows.length) return
      const clusterId = rows[index]!.cluster_id
      try {
        const outcome = await deps.store.runCellTransaction(clusterId, (tx) =>
          renewDue(tx, { now: now(), signing: deps.signing })
        )
        if (outcome.renewed) result.renewed += 1
        else if (outcome.skip === 'no-publication') result.noPublication += 1
        else result.notDue += 1
      } catch (error) {
        result.failed += 1
        if (deps.onError) deps.onError(error, clusterId)
        else
          logPlaneEvent('warn', 'publication renewal failed for cell', {
            details: {
              clusterId,
              error: error instanceof Error ? error.message : String(error),
            },
          })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, () => worker()))
  return result
}
