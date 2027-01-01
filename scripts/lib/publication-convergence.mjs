/** Probe whether a mutation publication is proven converged.
 *
 * The cell controller consumes only the latest full-cell publication. Under
 * concurrent writes an older revision can therefore remain PARTIAL forever
 * even though a later APPLIED revision carries the same worker/version. That
 * older row is not "wrong"; waiting for it to become APPLIED is the wrong
 * observation. A later APPLIED revision counts only when its signed payload
 * independently contains the exact mutation target workerId + versionId.
 */
export function payloadContainsWorkerVersion(envelope, workerId, versionId) {
  for (const tenant of envelope?.payload?.tenants ?? []) {
    for (const worker of tenant?.workers ?? []) {
      if (worker?.workerId === workerId && worker?.activeVersion?.versionId === versionId) {
        return true
      }
    }
  }
  return false
}

function terminalFailure(publication) {
  if (publication.ackStatus === 'REJECTED') {
    return new Error(
      `revision ${publication.revision} rejected: ${JSON.stringify({ revision: publication.revision, ackStatus: publication.ackStatus, ackReason: publication.ackReason, ackTenantFailures: publication.ackTenantFailures })}`
    )
  }
  if (publication.ackStatus === 'EXPIRED') {
    return new Error(
      `revision ${publication.revision} expired: ${JSON.stringify({ revision: publication.revision, ackStatus: publication.ackStatus, ackReason: publication.ackReason, ackTenantFailures: publication.ackTenantFailures })}`
    )
  }
  return null
}

/** Returns false while unproven, or evidence when converged. Throws on a
 * terminal negative publication state. `data` is the verifier's normal
 * authenticated GET helper and `root` is `/api/v1/cells/:cell`. */
export async function probePublicationConverged({ data, root, revision }) {
  const original = (await data('GET', `${root}/publications/${revision}`)).publication
  const terminal = terminalFailure(original)
  if (terminal) throw terminal
  if (original.ackStatus === 'APPLIED') {
    return { revision, exact: true, ackStatus: 'APPLIED' }
  }

  // Workerless system/resource publications do not carry enough target
  // identity for a superseding proof. They must converge exactly.
  if (!original.workerId || !original.versionId) return false

  const list = (await data('GET', `${root}/publications?includeSystem=true&limit=200`)).publications
  const candidates = list
    .filter((item) => item.revision > revision && item.ackStatus === 'APPLIED')
    .sort((a, b) => a.revision - b.revision)
  for (const candidate of candidates) {
    const detail = (await data('GET', `${root}/publications/${candidate.revision}`)).publication
    if (payloadContainsWorkerVersion(detail.envelope, original.workerId, original.versionId)) {
      return {
        revision,
        exact: false,
        ackStatus: original.ackStatus,
        supersedingRevision: candidate.revision,
        supersedingAckStatus: 'APPLIED',
        workerId: original.workerId,
        versionId: original.versionId,
      }
    }
  }
  return false
}
