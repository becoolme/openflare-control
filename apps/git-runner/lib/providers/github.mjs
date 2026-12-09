import { gitHubBasicCredential, gitHubCloneSource } from '../gitClone.mjs'
import { isValidGitHubOwner, isValidGitHubRepositoryName } from 'openflare-runner-core'

/** @typedef {import('./index.mjs').GitProvider} GitProvider */

/**
 * GitHub App implementation of the runner-side provider contract. It wraps
 * the existing GitHubAppClient without changing any request it makes.
 *
 * @implements {GitProvider}
 */
export class GitHubProvider {
  /**
   * @param {Pick<import('../githubApp.mjs').GitHubAppClient, 'createInstallationToken' | 'createCommitStatus'>} client
   */
  constructor(client) {
    this.client = client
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

  /**
   * Mint a short-lived installation token for this job only.
   *
   * @param {import('openflare-runner-core').GitDeploymentJob} job
   * @returns {Promise<import('./index.mjs').GitCloneCredential>}
   */
  async createCloneCredential(job) {
    // `forJob` has already checked the installation id shape.
    const { token } = await this.client.createInstallationToken(String(job.installationId))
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
    await this.client.createCommitStatus({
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
