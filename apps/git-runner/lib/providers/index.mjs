import { RunnerError } from 'openflare-runner-core'

/**
 * Runner-side half of the git provider abstraction. The plane owns webhook
 * verification and parsing; the runner owns everything that needs repository
 * credentials: minting a short-lived clone credential, describing the clone
 * source, and reporting commit status back to the forge.
 *
 * @typedef {'pending' | 'success' | 'failure' | 'error'} CommitStatusState
 */

/**
 * Memory-only credential for one job. `token` is what the git transport and
 * the forge API need; every entry in `secrets` is registered with the
 * redactor before any command runs.
 *
 * @typedef {object} GitCloneCredential
 * @property {string} token
 * @property {string[]} secrets
 */

/**
 * Everything the cloner needs, with authentication kept out of the remote URL.
 *
 * @typedef {object} GitCloneSource
 * @property {string} remote credential-free https remote URL
 * @property {Record<string, string>} authEnv ephemeral git config env for the fetch only
 * @property {string[]} secrets values that must never persist in `.git/config`
 * @property {string[]} forbiddenConfigMarkers extra substrings that indicate persisted credentials
 */

/**
 * @typedef {object} CommitStatusInput
 * @property {CommitStatusState} state
 * @property {string} description
 * @property {string} context
 * @property {string | null} targetUrl
 */

/**
 * @typedef {object} GitProvider
 * @property {string} id stable provider id, matches the plane's provider column
 * @property {string} displayName human label for logs
 * @property {(job: import('openflare-runner-core').GitDeploymentJob) => boolean} isValidRepository
 * @property {(job: import('openflare-runner-core').GitDeploymentJob) => Promise<GitCloneCredential>} createCloneCredential
 * @property {(job: import('openflare-runner-core').GitDeploymentJob, credential: GitCloneCredential) => GitCloneSource} cloneSource
 * @property {(job: import('openflare-runner-core').GitDeploymentJob, credential: GitCloneCredential, status: CommitStatusInput) => Promise<void>} reportCommitStatus
 */

export const DEFAULT_GIT_PROVIDER = 'github'

/** Dispatch a claimed job to the provider that owns its repository. */
export class GitProviderRegistry {
  /** @param {readonly GitProvider[]} providers */
  constructor(providers) {
    /** @type {Map<string, GitProvider>} */
    this.providers = new Map()
    for (const provider of providers) {
      if (this.providers.has(provider.id)) {
        throw new Error(`duplicate git provider ${provider.id}`)
      }
      this.providers.set(provider.id, provider)
    }
  }

  /** @returns {string[]} */
  ids() {
    return [...this.providers.keys()]
  }

  /**
   * @param {string | null | undefined} id
   * @returns {GitProvider}
   */
  get(id) {
    const provider = this.providers.get(id ?? DEFAULT_GIT_PROVIDER)
    if (!provider) {
      throw new RunnerError(
        'GIT_PROVIDER_UNSUPPORTED',
        'claimed job uses a git provider this runner does not support',
        { step: 'claim' }
      )
    }
    return provider
  }

  /**
   * @param {import('openflare-runner-core').GitDeploymentJob} job
   * @returns {GitProvider}
   */
  forJob(job) {
    const provider = this.get(job.provider)
    if (!provider.isValidRepository(job)) {
      throw new RunnerError('PLANE_JOB_INVALID', 'claimed deployment job has an invalid shape', {
        step: 'claim',
      })
    }
    return provider
  }
}
