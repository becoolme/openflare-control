/**
 * Publish the cell's desired state (used by the CLI and the seed command).
 * The revision is allocated under the cell row lock and the signed envelope
 * is recorded in the same transaction, so two publishes can never interleave.
 */
import type { Pool, PoolClient } from 'pg'
import {
  signAndRecordCellPublication,
  OfControlError,
  type SnapshotSigningContext,
  type OfCellTx,
  type OfControlStore,
} from 'openflare-control'
import { runPlaneCellClientTransaction, runPlaneCellClientTransactionOnClient } from './store.js'

export interface PublishCellOptions {
  publishedById?: string
  cellId: string
  signing: SnapshotSigningContext
  cause?: string
  workerId?: string | null
  versionId?: string
  /** Request-path tenant whose mutation must be represented. It is never a
   * victim of best-effort envelope eviction; overflow rejects the publish. */
  requestTeamId?: string
  /** Already allocated in this transaction when a mutation needs to know the
   * publication revision before it writes (for example DO deletion
   * tombstones). Normally omitted, in which case a fresh revision is
   * allocated here. */
  revision?: number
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
  tx: OfCellTx,
  opts: PublishCellOptions
): Promise<number> {
  if (!(await tx.lockCell())) throw new Error(`cell ${opts.cellId} has no state row`)
  const revision = opts.revision ?? (await tx.allocateRevision())
  const targetWorkerId = opts.workerId ?? null
  const requestTeamId = opts.requestTeamId ?? fallbackRequestTeamId(targetWorkerId)
  const result = await signAndRecordCellPublication(tx, {
    revision,
    cause: opts.cause ?? 'DEPLOY',
    workerId: targetWorkerId,
    versionId: opts.versionId,
    publishedById: opts.publishedById ?? null,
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
      throw new OfControlError(
        409,
        `publication does not include target worker ${targetWorkerId}: ${reason}`,
        'OF_PUBLICATION_TARGET_EXCLUDED'
      )
    }
    // compute.desired is a complete replacement set: a serving worker missing
    // from the payload is torn down by the cell. A target worker absent from
    // BOTH the payload and the exclusion list never even entered the
    // projection input (for example a pre-rename runtime label left behind by
    // an upgrade, which the cell view filters out) — the publication must
    // fail loudly instead of reporting a deploy that can never serve.
    // Absence is legitimate only when the post-mutation row no longer serves:
    // deleted with the mutation, suspended, or carrying no active version.
    if (!result.payloadWorkerIds.includes(targetWorkerId)) {
      const state = await tx.readWorkerState(targetWorkerId)
      if (state !== null && state.status === 'ACTIVE' && state.activeOfVersionId !== null) {
        throw new OfControlError(
          409,
          `publication does not include target worker ${targetWorkerId}: ` +
            'worker is active but missing from the cell projection',
          'OF_PUBLICATION_TARGET_MISSING'
        )
      }
    }
  }
  return revision
}

export async function publishCell(
  store: OfControlStore,
  opts: PublishCellOptions
): Promise<number> {
  return store.runCellTransaction(opts.cellId, async (tx) => publishCellInTransaction(tx, opts))
}

export interface CellMutationPublicationTarget {
  workerId?: string | null
  versionId?: string
  requestTeamId?: string
}

export interface MutateCellAndPublishOptions<T> {
  publishedById?: string
  cellId: string
  cause: string
  /** Static target, or one derived from the mutation result (deploys only know
   * their version id after version admission). */
  target?: CellMutationPublicationTarget | ((result: T) => CellMutationPublicationTarget)
  /** Explicit deploys may request activation without publication. Lifecycle
   * mutations leave this true so their desired-state change is never committed
   * without the publication that propagates it. */
  publish?: boolean
  /** Allocate the publication revision before invoking the mutation. This is
   * required only for mutations that must embed the revision in their own
   * rows (signed DO deletion tombstones); the same allocated revision is then
   * used for the publication, preserving one atomic mutation+publication
   * boundary. */
  allocateRevisionFirst?: boolean
  /** Narrow lock seam executed before the cell lock (see store.ts). */
  beforeCellLock?: (client: PoolClient) => Promise<void>
  /** Caller-owned connection for advisory-lock critical sections. The caller
   * remains responsible for releasing it; the transaction still begins and
   * commits here, exactly as it does on a pool-checked-out connection. */
  client?: PoolClient
}

export interface MutateCellAndPublishResult<T> {
  result: T
  revision: number | null
}

/** Transaction-scoped per-worker env serialization used before the cell lock. */
export function lockWorkerEnvBeforeCell(workerId: string): (client: PoolClient) => Promise<void> {
  return async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`plane-env:${workerId}`])
  }
}

/**
 * Reference-plane mutation boundary: run caller writes and the required signed
 * publication in one cell transaction. If signing or envelope construction
 * fails, the mutation rolls back with the unpublished revision; if the whole
 * transaction commits, the edge-visible mutation and its publication exist
 * together. This is the management-path equivalent of the git artifact fence.
 */
export async function mutateCellAndPublish<T>(
  deps: { pool: Pool; signing?: SnapshotSigningContext | null },
  opts: MutateCellAndPublishOptions<T>,
  mutate: (client: PoolClient, tx: OfCellTx, publicationRevision: number | null) => Promise<T>
): Promise<MutateCellAndPublishResult<T>> {
  if (opts.allocateRevisionFirst === true && opts.publish === false) {
    throw new Error('allocateRevisionFirst requires publication')
  }
  const transaction = async (
    tx: OfCellTx,
    client: PoolClient
  ): Promise<MutateCellAndPublishResult<T>> => {
    let publicationRevision: number | null = null
    if (opts.allocateRevisionFirst === true) {
      if (!(await tx.lockCell())) throw new Error(`cell ${opts.cellId} has no state row`)
      publicationRevision = await tx.allocateRevision()
    }
    const result = await mutate(client, tx, publicationRevision)
    let revision: number | null = null
    if (opts.publish !== false && deps.signing) {
      const target = typeof opts.target === 'function' ? opts.target(result) : (opts.target ?? {})
      revision = await publishCellInTransaction(tx, {
        cellId: opts.cellId,
        signing: deps.signing,
        cause: opts.cause,
        publishedById: opts.publishedById,
        workerId: target.workerId ?? null,
        versionId: target.versionId,
        requestTeamId: target.requestTeamId,
        ...(publicationRevision === null ? {} : { revision: publicationRevision }),
      })
    }
    return { result, revision }
  }
  if (opts.client) {
    return runPlaneCellClientTransactionOnClient(opts.client, opts.cellId, transaction, {
      beforeCellLock: opts.beforeCellLock,
    })
  }
  return runPlaneCellClientTransaction(deps.pool, opts.cellId, transaction, {
    beforeCellLock: opts.beforeCellLock,
  })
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
  deps: { store: OfControlStore; signing?: SnapshotSigningContext | null },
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
