import { UnimplementedBoundaryError } from './errors.mjs'

/**
 * Artifact/deploy boundary contract. This object is the only place allowed to
 * interpret artifact bytes or use plane deployment credentials for artifact
 * upload/version activation. Implementations must validate schema, digests,
 * size/count limits, and manifest references outside the untrusted container.
 *
 * Expected orchestration:
 *   validateArtifact(job, artifactDir) -> validated
 *   uploadArtifact(job, artifactDir, validated) -> uploaded
 *   deployArtifact(job, uploaded) -> { versionId, artifactDigest, planeRevision, verification? }
 *   verifyDeployment(job, deployed) -> metadata/verification result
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
