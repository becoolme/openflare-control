import { conciseText, failurePayloadForError, RunnerError } from './errors.mjs'
import { validateArtifactDeploymentResult, validateGitDeploymentJob } from './job.mjs'

/** @param {number} ms */
export function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * @param {unknown} value
 * @param {{ redact(input: unknown): string }} redactor
 * @returns {Record<string, unknown>}
 */
function redactedJsonObject(value, redactor) {
  if (value === undefined || value === null) return {}
  try {
    const encoded = JSON.stringify(value)
    if (!encoded || Buffer.byteLength(encoded, 'utf8') > 8 * 1024) return { omitted: 'too-large' }
    const parsed = JSON.parse(redactor.redact(encoded))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? /** @type {Record<string, unknown>} */ (parsed)
      : { value: parsed }
  } catch {
    return { omitted: 'not-json-serializable' }
  }
}

/** Trusted job execution and polling loop. */
export class GitRunnerService {
  /**
   * @param {{
   *   config: import('./config.mjs').GitRunnerConfig,
   *   planeClient: import('./planeClient.mjs').PlaneClient,
   *   githubClient: import('./githubApp.mjs').GitHubAppClient,
   *   cloner: { cloneExactCommit(input: object): Promise<void> },
   *   buildExecutor: { execute(input: object): Promise<object> },
   *   artifactPipeline: {
   *     validateArtifact(input: object): Promise<unknown>,
   *     uploadArtifact(input: object): Promise<unknown>,
   *     deployArtifact(input: object): Promise<unknown>,
   *     verifyDeployment(input: object): Promise<unknown>,
   *   },
   *   workspaceManager: { create(deploymentId: string): Promise<{ rootDir: string, repoDir: string, artifactDir: string, homeDir: string, cleanup(): Promise<void> }> },
   *   redactor: import('./redaction.mjs').Redactor,
   *   logger: { info(message: string): void, warn(message: string): void, error(message: string): void },
   *   sleep?: (ms: number) => Promise<void>,
   * }} options
   */
  constructor(options) {
    this.config = options.config
    this.planeClient = options.planeClient
    this.githubClient = options.githubClient
    this.cloner = options.cloner
    this.buildExecutor = options.buildExecutor
    this.artifactPipeline = options.artifactPipeline
    this.workspaceManager = options.workspaceManager
    this.redactor = options.redactor
    this.logger = options.logger
    this.sleep = options.sleep ?? defaultSleep
    this.stopRequested = false
    /** @type {AbortController | null} */
    this.activeAbortController = null
  }

  /** @param {unknown} error */
  formatErrorForLog(error) {
    if (error instanceof RunnerError) {
      return `${error.code}: ${conciseText(this.redactor.redact(error.message), 500)}`
    }
    return 'RUNNER_INTERNAL_ERROR: unexpected runner error'
  }

  /**
   * Commit status is advisory. A missing GitHub permission or transient API
   * failure is logged but never changes the authoritative plane job result.
   *
   * @param {import('./job.mjs').GitDeploymentJob} job
   * @param {string | null} token
   * @param {'pending' | 'success' | 'failure' | 'error'} state
   * @param {string} description
   */
  async reportCommitStatus(job, token, state, description) {
    if (!this.config.commitStatusEnabled || !token) return
    try {
      await this.githubClient.createCommitStatus({
        token,
        owner: job.repositoryOwner,
        repo: job.repositoryName,
        sha: job.commitSha,
        state,
        context: 'openflare/git-deploy',
        description,
        targetUrl: this.config.consoleBaseUrl
          ? `${this.config.consoleBaseUrl}/workers/${encodeURIComponent(job.workerName)}`
          : null,
      })
    } catch (error) {
      this.logger.warn(`GitHub commit status update failed: ${this.formatErrorForLog(error)}`)
    }
  }

  /**
   * @param {{ deploymentId: string }} job
   * @param {{ errorCode: string, errorMessage: string, step?: string, metadata: Record<string, unknown> }} failure
   * @returns {Promise<boolean>} true when the plane accepted the terminal failure
   */
  async reportJobFailure(job, failure) {
    try {
      await this.planeClient.failJob(job.deploymentId, this.config.runnerId, {
        errorCode: failure.errorCode,
        errorMessage: failure.errorMessage,
        step: failure.step,
        message: failure.errorMessage,
        metadata: failure.metadata,
      })
      return true
    } catch (error) {
      this.logger.error(
        `failed to report deployment failure to plane: ${this.formatErrorForLog(error)}`
      )
      return false
    }
  }

  /**
   * Execute one already-claimed job. Every failure path attempts a terminal
   * plane failure report and every path cleans the per-job workspace.
   *
   * @param {unknown} claimedJob decoded claim response job
   * @returns {Promise<{ claimed: true, outcome: 'succeeded' | 'failed', deploymentId: string, errorCode?: string, failureReported?: boolean }>}
   */
  async executeJob(claimedJob) {
    const job = validateGitDeploymentJob(claimedJob)
    const abortController = new AbortController()
    this.activeAbortController = abortController
    if (this.stopRequested) abortController.abort()
    /** @type {{ rootDir: string, repoDir: string, artifactDir: string, homeDir: string, cleanup(): Promise<void> } | null} */
    let workspace = null
    /** @type {string | null} */
    let installationToken = null
    try {
      if (job.runnerId !== this.config.runnerId) {
        throw new RunnerError('PLANE_JOB_INVALID', 'claimed job is owned by a different runner', {
          step: 'claim',
        })
      }
      workspace = await this.workspaceManager.create(job.deploymentId)

      const token = await this.githubClient.createInstallationToken(job.installationId)
      installationToken = token.token
      this.redactor.add(installationToken)
      await this.reportCommitStatus(job, installationToken, 'pending', 'deployment started')

      await this.cloner.cloneExactCommit({
        owner: job.repositoryOwner,
        repo: job.repositoryName,
        commitSha: job.commitSha,
        destination: workspace.repoDir,
        homeDir: workspace.homeDir,
        installationToken,
        signal: abortController.signal,
      })

      await this.planeClient.transitionJob(job.deploymentId, this.config.runnerId, 'BUILDING', {
        step: 'build',
        message: 'build started',
      })
      await this.buildExecutor.execute({
        job,
        repoDir: workspace.repoDir,
        artifactDir: workspace.artifactDir,
        signal: abortController.signal,
      })

      await this.planeClient.transitionJob(job.deploymentId, this.config.runnerId, 'UPLOADING', {
        step: 'artifact',
        message: 'artifact validation started',
      })
      const validated = await this.artifactPipeline.validateArtifact({
        job,
        artifactDir: workspace.artifactDir,
      })
      const uploaded = await this.artifactPipeline.uploadArtifact({
        job,
        artifactDir: workspace.artifactDir,
        validated,
      })

      await this.planeClient.transitionJob(job.deploymentId, this.config.runnerId, 'DEPLOYING', {
        step: 'deploy',
        message: 'deployment started',
      })
      const deployed = validateArtifactDeploymentResult(
        await this.artifactPipeline.deployArtifact({ job, uploaded })
      )

      await this.planeClient.transitionJob(job.deploymentId, this.config.runnerId, 'VERIFYING', {
        step: 'verify',
        message: 'verification started',
      })
      const verification = await this.artifactPipeline.verifyDeployment({ job, deployed })
      const metadata = redactedJsonObject(
        {
          artifact: deployed.metadata ?? {},
          verification: verification ?? null,
        },
        this.redactor
      )
      await this.planeClient.completeJob(job.deploymentId, this.config.runnerId, {
        versionId: deployed.versionId,
        artifactDigest: deployed.artifactDigest,
        planeRevision: deployed.planeRevision,
        step: 'complete',
        message: 'deployment succeeded',
        metadata,
      })
      await this.reportCommitStatus(job, installationToken, 'success', 'deployment succeeded')
      this.logger.info(`deployment ${job.deploymentId} succeeded`)
      return { claimed: true, outcome: 'succeeded', deploymentId: job.deploymentId }
    } catch (error) {
      const failure = failurePayloadForError(error, this.redactor)
      const failureReported = await this.reportJobFailure(job, failure)
      await this.reportCommitStatus(
        job,
        installationToken,
        failure.errorCode === 'RUNNER_INTERNAL_ERROR' ? 'error' : 'failure',
        `deployment failed: ${failure.errorCode}`
      )
      this.logger.error(
        `deployment ${job.deploymentId} failed: ${failure.errorCode}: ${failure.errorMessage}`
      )
      return {
        claimed: true,
        outcome: 'failed',
        deploymentId: job.deploymentId,
        errorCode: failure.errorCode,
        failureReported,
      }
    } finally {
      if (this.activeAbortController === abortController) this.activeAbortController = null
      if (workspace) {
        try {
          await workspace.cleanup()
        } catch (error) {
          this.logger.error(`workspace cleanup failed: ${this.formatErrorForLog(error)}`)
        }
      }
    }
  }

  /**
   * Claim at most one job and execute it to a terminal state when present.
   *
   * @returns {Promise<{ claimed: boolean, outcome?: 'succeeded' | 'failed', deploymentId?: string, errorCode?: string, failureReported?: boolean }>}
   */
  async runOnce() {
    const claimed = await this.planeClient.claimJob(this.config.runnerId)
    if (!claimed) return { claimed: false }
    try {
      return await this.executeJob(claimed)
    } catch (error) {
      // A malformed trusted-plane job cannot be executed, but when its id is
      // still well-formed we can and must move it out of the non-terminal queue
      // instead of leaving a poisoned CLONING row forever.
      const record =
        claimed !== null && typeof claimed === 'object' && !Array.isArray(claimed)
          ? /** @type {Record<string, unknown>} */ (claimed)
          : null
      const deploymentId = record?.deploymentId
      if (typeof deploymentId === 'string' && /^[a-z0-9]{26}$/.test(deploymentId)) {
        const failure = failurePayloadForError(error, this.redactor)
        const failureReported = await this.reportJobFailure({ deploymentId }, failure)
        this.logger.error(
          `deployment ${deploymentId} failed: ${failure.errorCode}: ${failure.errorMessage}`
        )
        return {
          claimed: true,
          outcome: 'failed',
          deploymentId,
          errorCode: failure.errorCode,
          failureReported,
        }
      }
      throw error
    }
  }

  /** Run continuously until `stop()` is called. Claim/API errors back off by one poll interval. */
  async run() {
    while (!this.stopRequested) {
      try {
        const result = await this.runOnce()
        if (result.claimed) continue
      } catch (error) {
        this.logger.error(`git-runner poll failed: ${this.formatErrorForLog(error)}`)
      }
      await this.sleep(this.config.pollIntervalMs)
    }
  }

  stop() {
    this.stopRequested = true
    this.activeAbortController?.abort()
  }
}
