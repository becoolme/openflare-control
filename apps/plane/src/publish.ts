/**
 * Publish the cell's desired state (used by the CLI and the seed command).
 * The revision is allocated under the cell row lock and the signed envelope
 * is recorded in the same transaction, so two publishes can never interleave.
 */
import {
  signAndRecordCellPublication,
  VrtControlError,
  type SnapshotSigningContext,
  type VrtCellTx,
  type VrtControlStore,
} from 'openflare-control'

export interface PublishCellOptions {
  cellId: string
  signing: SnapshotSigningContext
  cause?: string
  workerId?: string | null
  versionId?: string
  /** Request-path tenant whose mutation must be represented. It is never a
   * victim of best-effort envelope eviction; overflow rejects the publish. */
  requestTeamId?: string
}

/** Plane worker ids are `<team>:<name>`; use the prefix only as a backwards-
 * compatible fallback for existing publish callers that predate the explicit
 * requestTeamId option. */
function fallbackRequestTeamId(workerId: string | null | undefined): string | undefined {
  if (!workerId) return undefined
  const separator = workerId.indexOf(':')
  return separator > 0 ? workerId.slice(0, separator) : undefined
}

/** Allocate/sign/record a publication inside an existing cell transaction. */
export async function publishCellInTransaction(
  tx: VrtCellTx,
  opts: PublishCellOptions
): Promise<number> {
  if (!(await tx.lockCell())) throw new Error(`cell ${opts.cellId} has no state row`)
  const revision = await tx.allocateRevision()
  const targetWorkerId = opts.workerId ?? null
  const requestTeamId = opts.requestTeamId ?? fallbackRequestTeamId(targetWorkerId)
  const result = await signAndRecordCellPublication(tx, {
    revision,
    cause: opts.cause ?? 'DEPLOY',
    workerId: targetWorkerId,
    versionId: opts.versionId,
    publishedById: null,
    now: new Date(),
    signing: opts.signing,
    requestTeamId,
  })
  if (targetWorkerId) {
    const excluded = result.excluded.find((entry) => entry.workerId === targetWorkerId)
    const tenantEvicted =
      requestTeamId !== undefined && result.evictedTenants.includes(requestTeamId)
    if (excluded || tenantEvicted) {
      const reason = excluded
        ? excluded.reason
        : `tenant ${requestTeamId} was evicted from the signed publication`
      throw new VrtControlError(
        409,
        `publication does not include target worker ${targetWorkerId}: ${reason}`,
        'VRT_PUBLICATION_TARGET_EXCLUDED'
      )
    }
  }
  return revision
}

export async function publishCell(
  store: VrtControlStore,
  opts: PublishCellOptions
): Promise<number> {
  return store.runCellTransaction(opts.cellId, async (tx) => publishCellInTransaction(tx, opts))
}

/**
 * Best-effort automatic publish after a mutation that changes the cell's
 * desired state. Explicit deploys batch-create+activate+publish in one call,
 * but lifecycle mutations (worker delete, hostname/vars/secrets changes,
 * version activation) have no console-side "publish" step — without an
 * automatic publish the mutation would land in the database yet never reach
 * a cell, so e.g. a deleted worker would keep serving traffic. When signing
 * is not configured nothing can ever propagate, so the publish is skipped
 * silently; with signing configured a failure is a real infrastructure error
 * and surfaces to the caller.
 */
export async function autoPublishCell(
  deps: { store: VrtControlStore; signing?: SnapshotSigningContext | null },
  cellId: string,
  cause: string,
  workerId?: string | null,
  requestTeamId?: string
): Promise<number | null> {
  if (!deps.signing) return null
  return publishCell(deps.store, {
    cellId,
    signing: deps.signing,
    cause,
    workerId: workerId ?? null,
    requestTeamId,
  })
}
