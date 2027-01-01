import { compareReleaseVersions, versionTrack } from './semver.mjs'

/** Decide whether a requested target version may start an update, given the
 *  configured (env pin) version, the newest job, and freshly queried registry
 *  truth. Pure and synchronous so the exact admission contract is unit-testable
 *  without a Docker daemon or a registry.
 *
 *  The desired-vs-observed problem this solves: the updater pins
 *  OPENFLARE_IMAGE_TAG to the target BEFORE pulling and converging. A crash
 *  in that window strands the installation — containers still run the old
 *  version while the pin already declares the target. The pin is desired
 *  state, not truth; in the stranded state the two disagree.
 *
 *  The server cannot inspect running containers honestly (project-scoped
 *  container observation is preflight machinery, with its daemon path
 *  translation and profile resolution). What the server CAN see is the
 *  durable job evidence: a newest job that is INTERRUPTED or FAILED and whose
 *  target equals the current pin is exactly the stranded-install signature —
 *  the pin was driven forward by that job and the env was never re-pinned
 *  backward, so convergence is at best unproven. This evidence cannot false-
 *  positive on a healthy deployment: a successful rollback always re-pins
 *  backward, a pre-checkout failure never moves the pin, and a preflight
 *  interruption happens before the pin step — in all of those the job target
 *  differs from the pin.
 *
 *  The contract:
 *
 *  - Normal upgrades: target must be newer than the pin AND be the newest
 *    complete digest-evidence-backed release train (a partially published or
 *    evidence-incomplete train can never be started).
 *  - Stranded evidence + a DIFFERENT newer target: refused with
 *    DESIRED_OBSERVED_VERSION_MISMATCH. Starting a second forward target on
 *    top of an unresolved pinning is how installations become unrecoverable;
 *    the operator guidance is to resume the pinned target or repair manually.
 *  - Stranded evidence + the SAME target: admitted as the recovery resume,
 *    despite not being newer — driving forward is exactly the convergence
 *    the interrupted job never reached, and compose convergence is
 *    idempotent. The target must still be present on every release image —
 *    the complete-train invariant is never waived — but it need not be the
 *    NEWEST complete train: releases may have been published since. FAILED
 *    is included next to INTERRUPTED because a retry that fails before the
 *    env is re-pinned backward leaves the same stranded pin behind; refusing
 *    a further retry would strand the installation permanently.
 *  - Downgrades (target older than the pin) are never admitted.
 *
 *  The interruption acknowledgment gate is deliberately NOT part of this
 *  function: it is a separate, earlier gate in the server. An unacknowledged
 *  interrupted newest job blocks everything before admission is evaluated —
 *  so the recovery resume reachable here always carries the operator's
 *  explicit acknowledgment that they inspected the deployment. */
export function evaluateTargetAdmission({
  target,
  currentVersion,
  latestJob,
  latestVersion,
  tagsByImage,
}) {
  const targetTrack = versionTrack(target)
  const currentTrack = versionTrack(currentVersion)
  if (!targetTrack || !currentTrack) {
    return {
      allowed: false,
      recovery: false,
      code: 'TARGET_INVALID',
      message: 'both current and target versions must be readable stable or rc release tags',
    }
  }
  if (targetTrack !== currentTrack) {
    return {
      allowed: false,
      recovery: false,
      code: 'TARGET_CHANNEL_MISMATCH',
      message: `refusing to update from ${currentVersion} (${currentTrack}) to ${target} (${targetTrack}): stable and rc release trains are never mixed by the in-panel updater`,
    }
  }
  const comparison = compareReleaseVersions(target, currentVersion)
  const strandedEvidence = Boolean(
    latestJob &&
    (latestJob.status === 'INTERRUPTED' || latestJob.status === 'FAILED') &&
    latestJob.targetVersion === currentVersion
  )

  if (comparison < 0) {
    return {
      allowed: false,
      recovery: false,
      code: 'TARGET_NOT_NEWER',
      message: 'in-panel update only upgrades to a newer release',
    }
  }

  if (comparison === 0) {
    if (!strandedEvidence) {
      return {
        allowed: false,
        recovery: false,
        code: 'TARGET_NOT_NEWER',
        message: 'in-panel update only upgrades to a newer release',
      }
    }
    const images = tagsByImage ? Object.values(tagsByImage) : []
    const complete =
      images.length > 0 && images.every((tags) => Array.isArray(tags) && tags.includes(target))
    if (!complete) {
      return {
        allowed: false,
        recovery: false,
        code: 'TARGET_NOT_COMPLETE_RELEASE',
        message:
          'the recovery target is no longer present on every OpenFlare release image, so the interrupted convergence cannot be resumed in-panel; recover the deployment manually (see docs/upgrades.md)',
      }
    }
    return { allowed: true, recovery: true }
  }

  if (strandedEvidence) {
    return {
      allowed: false,
      recovery: false,
      code: 'DESIRED_OBSERVED_VERSION_MISMATCH',
      message:
        `update job ${latestJob.id} pinned this deployment to ${currentVersion} but never converged — the running containers may still be on the older version, so desired and observed state disagree. ` +
        `Refusing to start ${target} on top of a half-applied state. Recovery: retry target ${currentVersion} itself to resume driving the deployment to convergence (its rollback point is the observed running version), ` +
        'or restore pin, checkout and containers to one consistent version manually first',
    }
  }

  if (latestVersion !== target) {
    return {
      allowed: false,
      recovery: false,
      code: 'TARGET_NOT_COMPLETE_RELEASE',
      message:
        'targetVersion is not the newest complete, digest-evidence-backed OpenFlare release train',
    }
  }
  return { allowed: true, recovery: false }
}
