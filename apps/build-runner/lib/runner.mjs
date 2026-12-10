import {
  CANCELED_ERROR_CODE,
  failurePayloadForError,
  LeaseSupervisor,
  RunnerError,
  stageCapture,
  SUPERSEDED_ERROR_CODE,
  systemClock,
} from 'openflare-runner-core'
import { validateBuildClaim } from './claim.mjs'

const BUILD_ID = /^bld_[0-9a-f]{24}$/

/** @param {number} ms */
export function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * @param {unknown} value
 * @returns {{ buildId: string, attempt: number } | null}
 */
function claimIdentity(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const record = /** @type {Record<string, unknown>} */ (value)
  const attempt = record.attempt
  if (typeof record.buildId !== 'string' || !BUILD_ID.test(record.buildId)) return null
  if (!Number.isSafeInteger(attempt) || Number(attempt) < 1) return null
  return { buildId: record.buildId, attempt: Number(attempt) }
}

/** Poll, execute and report one image-build queue. */
export class BuildRunnerService {
  /**
   * @param {{
   *   config: import('./config.mjs').BuildRunnerConfig,
   *   planeClient: {
   *     claimBuild(runnerId: string): Promise<Record<string, unknown> | null>,
   *     downloadContext(buildId: string, runnerId: string, attempt: number, signal: AbortSignal): Promise<import('./context.mjs').ContextDownload>,
   *     heartbeatBuild(buildId: string, runnerId: string, attempt: number): Promise<Record<string, unknown>>,
   *     transitionBuild(buildId: string, runnerId: string, attempt: number, state: 'PREPARING' | 'BUILDING' | 'PUSHING', patch?: { step?: string, message?: string | null, metadata?: Record<string, unknown> }): Promise<Record<string, unknown>>,
   *     putStageLog(buildId: string, stage: 'prepare' | 'build' | 'push', data: Record<string, unknown>, signal: AbortSignal): Promise<void>,
   *     completeBuild(buildId: string, runnerId: string, completion: { attempt: number, digest: string, image: string, effectiveDockerfile: string }): Promise<Record<string, unknown>>,
   *     failBuild(buildId: string, runnerId: string, failure: { attempt: number, errorCode: string, errorMessage?: string | null, step?: string, message?: string | null, metadata?: Record<string, unknown> }): Promise<Record<string, unknown>>,
   *   },
   *   executor: import('./executor.mjs').BuildExecutor,
   *   contextExtractor?: { extract(input: { claim: import('./claim.mjs').BuildClaim, destination: string, download: (signal: AbortSignal) => Promise<import('./context.mjs').ContextDownload>, signal: AbortSignal }): Promise<import('./context.mjs').ExtractedContext> },
   *   workspaceManager: { create(id: string): Promise<{ rootDir: string, repoDir: string, artifactDir: string, homeDir: string, cleanup(): Promise<void> }> },
   *   redactor: import('openflare-runner-core').Redactor,
   *   logger: { info(message: string): void, warn(message: string): void, error(message: string): void },
   *   sleep?: (ms: number) => Promise<void>,
   *   clock?: import('openflare-runner-core').RunnerClock,
   * }} options
   */
  constructor(options) {
    this.config = options.config
    this.planeClient = options.planeClient
    this.executor = options.executor
    this.contextExtractor = options.contextExtractor ?? null
    this.workspaceManager = options.workspaceManager
    this.redactor = options.redactor
    this.logger = options.logger
    this.clock = options.clock ?? systemClock
    this.sleep = options.sleep ?? defaultSleep
    this.stopRequested = false
    /** @type {AbortController | null} */
    this.activeAbortController = null
  }

  /** @param {unknown} error */
  formatErrorForLog(error) {
    if (error instanceof RunnerError) {
      return `${error.code}: ${this.redactor.redact(error.message)}`
    }
    return 'RUNNER_INTERNAL_ERROR: unexpected runner error'
  }

  /**
   * @param {string} buildId
   * @param {number} attempt
   * @param {{ errorCode: string, errorMessage: string, step?: string, metadata: Record<string, unknown> }} failure
   * @returns {Promise<boolean>} true when the plane accepted the terminal report
   */
  async reportFailure(buildId, attempt, failure) {
    try {
      await this.planeClient.failBuild(buildId, this.config.runnerId, {
        attempt,
        errorCode: failure.errorCode,
        errorMessage: failure.errorMessage,
        step: failure.step,
        message: failure.errorMessage,
        metadata: failure.metadata,
      })
      return true
    } catch (error) {
      this.logger.error(
        `failed to report build failure to the plane: ${this.formatErrorForLog(error)}`
      )
      return false
    }
  }

  /**
   * Map an execution failure to the terminal report. Cancellation and
   * supersede are operator/plane intent and take precedence over the child
   * error they caused. Lease loss is reported when it is the primary cause;
   * the plane usually fences that report because its own reconciliation owns
   * an expired attempt.
   *
   * @param {unknown} error thrown failure
   * @param {LeaseSupervisor} supervisor
   * @returns {{ errorCode: string, errorMessage: string, step?: string, metadata: Record<string, unknown> }}
   */
  failureForExecutionError(error, supervisor) {
    const base = failurePayloadForError(error, this.redactor)
    if (supervisor.cancelRequestedAt !== null) {
      return {
        errorCode: CANCELED_ERROR_CODE,
        errorMessage: 'canceled by operator',
        ...(base.step ? { step: base.step } : {}),
        metadata: {
          ...base.metadata,
          cancelRequestedAt: supervisor.cancelRequestedAt,
          ...(base.errorCode !== CANCELED_ERROR_CODE ? { causeCode: base.errorCode } : {}),
        },
      }
    }
    if (supervisor.supersedeRequestedAt !== null) {
      return {
        errorCode: SUPERSEDED_ERROR_CODE,
        errorMessage: 'build superseded by a newer build',
        ...(base.step ? { step: base.step } : {}),
        metadata: {
          ...base.metadata,
          supersedeRequestedAt: supervisor.supersedeRequestedAt,
          ...(base.errorCode !== SUPERSEDED_ERROR_CODE ? { causeCode: base.errorCode } : {}),
        },
      }
    }
    if (supervisor.leaseLost) {
      return {
        errorCode: 'RUNNER_LEASE_LOST',
        errorMessage: supervisor.leaseLost.message,
        ...(base.step ? { step: base.step } : {}),
        metadata: {
          ...base.metadata,
          leaseLossReason: supervisor.leaseLost.reason,
          ...(base.errorCode !== 'RUNNER_LEASE_LOST' ? { causeCode: base.errorCode } : {}),
        },
      }
    }
    return base
  }

  /**
   * Execute one already-claimed build. Every terminal path reports to the
   * plane when possible, removes the workspace and drops the per-build
   * redaction values.
   *
   * @param {unknown} claimedJob decoded claim response job
   * @returns {Promise<{ claimed: true, outcome: 'succeeded' | 'failed', buildId?: string, errorCode?: string, failureReported?: boolean }>}
   */
  async executeJob(claimedJob) {
    const identity = claimIdentity(claimedJob)
    /** @type {import('./claim.mjs').BuildClaim} */
    let claim
    try {
      claim = validateBuildClaim(claimedJob, this.config.runnerId)
    } catch (error) {
      const failure = failurePayloadForError(error, this.redactor)
      const failureReported = identity
        ? await this.reportFailure(identity.buildId, identity.attempt, failure)
        : false
      this.logger.error(`image build claim rejected: ${failure.errorCode}: ${failure.errorMessage}`)
      return {
        claimed: true,
        outcome: 'failed',
        ...(identity ? { buildId: identity.buildId } : {}),
        errorCode: failure.errorCode,
        failureReported,
      }
    }

    const abortController = new AbortController()
    this.activeAbortController = abortController
    if (this.stopRequested) abortController.abort()

    /** @type {Set<string>} */
    const jobSecrets = new Set()
    const registerSecret = (/** @type {string} */ secret) => {
      this.redactor.add(secret)
      jobSecrets.add(secret)
    }
    registerSecret(claim.push.username)
    registerSecret(claim.push.password)
    for (const variable of claim.buildEnvironment) {
      if (variable.secret) registerSecret(variable.value)
    }

    // The plane derives a cadence several times shorter than the lease. The
    // runner may only shorten it; the margin must also stay below one beat so
    // a healthy lease is never declared lost between renewals.
    const heartbeatIntervalMs = Math.min(this.config.heartbeatIntervalMs, claim.heartbeatIntervalMs)
    const leaseMarginMs = Math.min(
      this.config.leaseMarginMs,
      Math.max(0, Math.floor(heartbeatIntervalMs / 2))
    )
    const supervisor = new LeaseSupervisor({
      planeClient: {
        heartbeatJob: async () =>
          this.planeClient.heartbeatBuild(claim.buildId, this.config.runnerId, claim.attempt),
      },
      jobId: claim.buildId,
      runnerId: this.config.runnerId,
      intervalMs: heartbeatIntervalMs,
      marginMs: leaseMarginMs,
      abortController,
      logger: this.logger,
      clock: this.clock,
      jobLabel: 'build',
    })
    supervisor.observe(claim)

    /** @type {{ rootDir: string, repoDir: string, artifactDir: string, homeDir: string, cleanup(): Promise<void> } | null} */
    let workspace = null
    try {
      supervisor.start()
      workspace = await this.workspaceManager.create(claim.deploymentId)

      /** @param {'prepare' | 'build' | 'push'} stage @param {import('./executor.mjs').StageOutput} output */
      const recordOutput = async (stage, output) => {
        if (abortController.signal.aborted) return
        try {
          const capture = stageCapture(output, claim.buildEnvironment, this.redactor)
          await this.planeClient.putStageLog(
            claim.buildId,
            stage,
            {
              runnerId: this.config.runnerId,
              attempt: claim.attempt,
              ...capture,
            },
            abortController.signal
          )
        } catch (error) {
          if (!abortController.signal.aborted) {
            this.logger.warn(
              `build ${claim.buildId} could not archive ${stage} output: ${this.formatErrorForLog(error)}`
            )
          }
        }
      }

      /**
       * @param {'BUILDING' | 'PUSHING'} state
       * @param {{ step?: string, message?: string | null }} [patch]
       */
      const transition = async (state, patch = {}) => {
        const view = await this.planeClient.transitionBuild(
          claim.buildId,
          this.config.runnerId,
          claim.attempt,
          state,
          patch
        )
        supervisor.observe(view)
        supervisor.assertActive(patch.step ?? state.toLowerCase())
      }

      supervisor.assertActive('prepare')
      let contextSummary = `context ${claim.context.sha256} (${claim.context.bytes} bytes)`
      if (this.contextExtractor) {
        // PREPARING means the context is downloaded, verified and extracted.
        // A malicious or over-limit archive fails here, before BUILDING is
        // reported or the executor runs.
        const extracted = await this.contextExtractor.extract({
          claim,
          destination: workspace.repoDir,
          signal: abortController.signal,
          download: (signal) =>
            this.planeClient.downloadContext(
              claim.buildId,
              this.config.runnerId,
              claim.attempt,
              signal
            ),
        })
        contextSummary = `${contextSummary} extracted ${extracted.extractedBytes} bytes in ${extracted.entries} entries`
      }
      supervisor.assertActive('prepare')
      await recordOutput('prepare', {
        stdout: contextSummary,
        stderr: '',
        outputTruncated: false,
      })
      supervisor.assertActive('build')
      await transition('BUILDING', { step: 'build', message: 'build started' })

      const result = await this.executor.execute({
        claim,
        workspace,
        signal: abortController.signal,
        recordOutput,
        enterPhase: (state, patch) => transition(state, patch),
        assertActive: (step) => supervisor.assertActive(step),
      })
      supervisor.assertActive('complete')
      if (result?.outcome !== 'succeeded') {
        throw new RunnerError(
          'BUILD_EXECUTOR_INVALID_RESULT',
          'executor returned no build result',
          {
            step: 'complete',
          }
        )
      }
      const completed = await this.planeClient.completeBuild(claim.buildId, this.config.runnerId, {
        attempt: claim.attempt,
        digest: result.digest,
        image: result.image,
        effectiveDockerfile: result.effectiveDockerfile,
      })
      supervisor.observe(completed)
      return {
        claimed: true,
        outcome: 'succeeded',
        buildId: claim.buildId,
      }
    } catch (error) {
      supervisor.stop()
      const failure = this.failureForExecutionError(error, supervisor)
      const failureReported = await this.reportFailure(claim.buildId, claim.attempt, failure)
      this.logger.error(
        `build ${claim.buildId} failed: ${failure.errorCode}: ${failure.errorMessage}`
      )
      return {
        claimed: true,
        outcome: 'failed',
        buildId: claim.buildId,
        errorCode: failure.errorCode,
        failureReported,
      }
    } finally {
      supervisor.stop()
      if (this.activeAbortController === abortController) this.activeAbortController = null
      if (workspace) {
        try {
          await workspace.cleanup()
        } catch (error) {
          this.logger.error(
            `build ${claim.buildId} workspace cleanup failed: ${this.formatErrorForLog(error)}`
          )
        }
      }
      for (const secret of jobSecrets) this.redactor.remove(secret)
    }
  }

  /**
   * Claim at most one build and execute it to a terminal state when present.
   *
   * @returns {Promise<{ claimed: boolean, outcome?: 'succeeded' | 'failed', buildId?: string, errorCode?: string, failureReported?: boolean }>}
   */
  async runOnce() {
    const claimed = await this.planeClient.claimBuild(this.config.runnerId)
    if (!claimed) return { claimed: false }
    return this.executeJob(claimed)
  }

  /** Run continuously until `stop()` is called. Claim errors back off by one poll interval. */
  async run() {
    while (!this.stopRequested) {
      try {
        const result = await this.runOnce()
        if (result.claimed) continue
      } catch (error) {
        this.logger.error(`build-runner poll failed: ${this.formatErrorForLog(error)}`)
      }
      await this.sleep(this.config.pollIntervalMs)
    }
  }

  stop() {
    this.stopRequested = true
    this.activeAbortController?.abort()
  }
}
