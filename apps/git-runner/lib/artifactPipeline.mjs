import { UnimplementedBoundaryError } from './errors.mjs'

/**
 * Artifact/deploy boundary contract. This object is the only place allowed to
 * interpret artifact bytes or use plane deployment credentials for artifact
 * upload/version activation. Implementations must validate schema, digests,
 * size/count limits, and manifest references outside the untrusted container.
 *
 * Expected orchestration:
 *   validateArtifact(job, artifactDir, signal) -> validated
 *   uploadArtifact(job, artifactDir, validated, signal) -> uploaded
 *   deployArtifact(job, uploaded, signal) -> { versionId, artifactDigest, planeRevision, verification? }
 *   verifyDeployment(job, deployed, signal) -> metadata/verification result
 *
 * Cancellation boundary contract (enforced by the runner, implemented here):
 *
 * - Every method receives the job abort signal. Before `deployArtifact` is
 *   invoked, cancellation is prompt: staged/validated artifact bytes are inert
 *   and externally invisible, so the runner aborts immediately and reports the
 *   exact code CANCELED. Implementations of validate/upload MUST treat partial
 *   or orphaned staged bytes as garbage-collectable and must never activate
 *   anything as a side effect of staging.
 * - `deployArtifact` is the point of no return because it activates an
 *   externally visible worker deployment. Once it has been invoked the runner
 *   can never honestly report CANCELED: implementations SHOULD prefer
 *   completing an already-started activation over abandoning it in an unknown
 *   partial state, because a known-completed deployment can be rolled back
 *   while an unknown one cannot. Either way the runner never reports success
 *   after cancellation; it reports a typed manual-review failure describing
 *   whether activation is known to have completed.
 * - `verifyDeployment` runs after activation, so cancellation observed there
 *   is always a manual-review outcome, never CANCELED.
 *
 * The current control-plane slice deliberately does not implement that
 * contract: `of build --format openflare-artifact` and the narrow plane
 * artifact deploy API do not exist yet. The default implementation therefore
 * fails loudly instead of fabricating a deployment result.
 */
export class UnimplementedArtifactPipeline {
  async validateArtifact() {
    throw new UnimplementedBoundaryError(
      'artifact-validation',
      'openflare artifact validation is not implemented; the of-build artifact contract is required first',
      { step: 'artifact' }
    )
  }

  async uploadArtifact() {
    throw new UnimplementedBoundaryError(
      'artifact-upload',
      'openflare artifact upload is not implemented; a narrow plane artifact API is required first',
      { step: 'upload' }
    )
  }

  async deployArtifact() {
    throw new UnimplementedBoundaryError(
      'artifact-deploy',
      'openflare artifact deploy is not implemented; a controlled plane deploy pipeline is required first',
      { step: 'deploy' }
    )
  }

  async verifyDeployment() {
    throw new UnimplementedBoundaryError(
      'deployment-verification',
      'post-deploy worker verification is not implemented for artifact deployments',
      { step: 'verify' }
    )
  }
}
