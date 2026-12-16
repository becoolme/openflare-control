import { gitHubBasicCredential, gitHubCloneSource } from '../gitClone.mjs'
import { isValidGitHubOwner, isValidGitHubRepositoryName, RunnerError } from 'openflare-runner-core'

/** @typedef {import('./index.mjs').GitProvider} GitProvider */

/**
 * GitHub App implementation of the runner-side provider contract. It wraps
 * the existing GitHubAppClient without changing any request it makes. When a
 * plane token provider is supplied (the runner has no mounted key), each
 * credential is minted by the plane for the job's repository instead.
 *
 * @implements {GitProvider}
 */
export class GitHubProvider {
  /**
   * @param {Pick<import('../githubApp.mjs').GitHubAppClient, 'createInstallationToken' | 'createCommitStatus'> | null} client signing-capable client, when a GitHub App key is mounted
   * @param {{ tokenProvider?: (job: { jobId?: string, statusId?: string, runnerId: string, installationId: string, repositoryName: string }) => Promise<{ token: string }>, statusClient?: Pick<import('../githubApp.mjs').GitHubAppClient, 'createCommitStatus'> | null }} [options]
   *   `statusClient` delivers commit statuses with a caller-supplied token and
   *   never signs, so a keyless runner that mints tokens through the plane can
   *   still deliver statuses. It defaults to `client`.
   */
  constructor(client, options = {}) {
    this.client = client
    this.tokenProvider = options.tokenProvider ?? null
    this.statusClient = options.statusClient ?? client
    this.id = 'github'
    this.displayName = 'GitHub'
  }

  /** @param {import('openflare-runner-core').GitDeploymentJob} job */
  isValidRepository(job) {
    return (
      typeof job.installationId === 'string' &&
      /^[0-9]{1,39}$/.test(job.installationId) &&
      isValidGitHubOwner(job.repositoryOwner) &&
      isValidGitHubRepositoryName(job.repositoryName)
    )
  }

  /** @returns {Pick<import('../githubApp.mjs').GitHubAppClient, 'createInstallationToken' | 'createCommitStatus'>} */
  requireClient() {
    if (!this.client) {
      throw new RunnerError(
        'GITHUB_APP_CREDENTIALS_UNAVAILABLE',
        'no mounted GitHub App credentials and no plane token provider',
        { step: 'github-token' }
      )
    }
    return this.client
  }

  /**
   * Client able to deliver a commit status with an already-minted token.
   * Signing credentials are not required, so a plane-token (keyless) runner
   * qualifies through its status-only client.
   *
   * @returns {Pick<import('../githubApp.mjs').GitHubAppClient, 'createCommitStatus'>}
   */
  requireStatusClient() {
    if (!this.statusClient) {
      throw new RunnerError(
        'GITHUB_APP_CREDENTIALS_UNAVAILABLE',
        'no GitHub client is configured for commit status delivery',
        { step: 'github-status' }
      )
    }
    return this.statusClient
  }

  /**
   * Mint a short-lived installation token for this job only.
   *
   * @param {import('openflare-runner-core').GitDeploymentJob} job
   * @returns {Promise<import('./index.mjs').GitCloneCredential>}
   */
  async createCloneCredential(job) {
    // `forJob` has already checked the installation id shape.
    if (this.tokenProvider) {
      if (typeof job.runnerId !== 'string' || job.runnerId.length === 0) {
        throw new RunnerError(
          'PLANE_JOB_INVALID',
          'a plane-issued installation token requires a claimed job and runner',
          { step: 'github-token' }
        )
      }
      // A commit-status delivery is its own claimed scope; a deployment job
      // is scoped by its id.
      const commitStatusId = /** @type {{ commitStatusId?: unknown }} */ (job).commitStatusId
      const { token } = await this.tokenProvider({
        ...(typeof commitStatusId === 'string' && commitStatusId.length > 0
          ? { statusId: commitStatusId }
          : { jobId: job.deploymentId }),
        runnerId: job.runnerId,
        installationId: String(job.installationId),
        repositoryName: job.repositoryName,
      })
      return { token, secrets: [token, gitHubBasicCredential(token)] }
    }
    const { token } = await this.requireClient().createInstallationToken(String(job.installationId))
    return { token, secrets: [token, gitHubBasicCredential(token)] }
  }

  /**
   * @param {{ repositoryOwner: string, repositoryName: string }} job
   * @param {{ token: string }} credential
   * @returns {import('./index.mjs').GitCloneSource}
   */
  cloneSource(job, credential) {
    return gitHubCloneSource(job.repositoryOwner, job.repositoryName, credential.token)
  }

  /**
   * @param {import('openflare-runner-core').GitDeploymentJob} job
   * @param {import('./index.mjs').GitCloneCredential} credential
   * @param {import('./index.mjs').CommitStatusInput} status
   */
  async reportCommitStatus(job, credential, status) {
    await this.requireStatusClient().createCommitStatus({
      token: credential.token,
      owner: job.repositoryOwner,
      repo: job.repositoryName,
      sha: job.commitSha,
      state: status.state,
      context: status.context,
      description: status.description,
      targetUrl: status.targetUrl,
    })
  }
}
