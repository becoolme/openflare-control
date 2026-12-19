/**
 * T9 renewal job step — re-sign the cell's desired state before the latest
 * publication's embedded expiry lapses and cells start rejecting it.
 *
 * Renewal ALWAYS allocates a fresh revision even when the payload is
 * byte-identical: the revision fence (snapshot-protocol RevisionGuard)
 * rejects a re-signed envelope at the same revision as a conflict, so
 * re-signing in place is not a protocol option. A pure renewal carrying an
 * unchanged payload digest is a normal, expected case on the cell side.
 *
 * System-path semantics: no requester team — the byte budget evicts the
 * most recently changed tenants rather than rejecting, exactly like the
 * original publication design intends for renewal.
 */
import { noopControlLogger, type ControlLogger } from './logging.js'
import type { SnapshotSigningContext } from './snapshotSigner.js'
import { signAndRecordCellPublication } from './ofPublication.js'
import { ofPublicationNeedsRenewal } from './ofRenewalDue.js'
import type { OfCellTx } from './ofStorePort.js'

export type OfRenewalSkip = 'no-publication' | 'not-due'

export interface OfRenewalOutcome {
  readonly renewed: boolean
  readonly revision?: number
  readonly skip?: OfRenewalSkip
}

/**
 * Renew the cell's latest publication when less than two-thirds of its TTL
 * remains (or it is already expired). Reads `latestPublication` INSIDE the
 * cell lock so a concurrent request-driven publish is never double-renewed:
 * the mutation commits first, renewal then re-reads a fresh publication and
 * backs off as not-due.
 *
 * A cell with no publication at all is skipped — renewal refreshes expiry,
 * it does not bootstrap first state (mutations own that).
 */
export async function renewCellPublicationIfDue(
  tx: OfCellTx,
  args: {
    now: Date
    signing: SnapshotSigningContext
    logger?: ControlLogger
  }
): Promise<OfRenewalOutcome> {
  if (!(await tx.lockCell())) throw new Error(`cell ${tx.cellId} has no state row`)
  const latest = await tx.latestPublication()
  if (!latest) return { renewed: false, skip: 'no-publication' }
  if (!ofPublicationNeedsRenewal(latest, args.now)) return { renewed: false, skip: 'not-due' }
  const revision = await tx.allocateRevision()
  await signAndRecordCellPublication(tx, {
    revision,
    cause: 'SYSTEM_RENEWAL',
    publishedById: null,
    publishedBySource: 'SYSTEM_RENEWAL',
    now: args.now,
    signing: args.signing,
    logger: args.logger ?? noopControlLogger,
  })
  return { renewed: true, revision }
}
