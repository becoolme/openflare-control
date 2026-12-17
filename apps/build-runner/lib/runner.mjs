import { join } from 'node:path'
import {
  CANCELED_ERROR_CODE,
  failurePayloadForError,
  IMAGE_BUILD_STAGE_LOG_BYTES,
  LeaseSupervisor,
  RunnerError,
  stageCapture,
  SUPERSEDED_ERROR_CODE,
  systemClock,
  untypedErrorDiagnostic,
} from 'openflare-runner-core'
import {
  APP_BUILD_PRIVATE_DIR_NAME,
  resolveAppBuild,
  writeGeneratedBuildFiles,
} from './appBuild.mjs'
import { validateBuildClaim } from './claim.mjs'

const BUILD_ID = /^bld_[0-9a-f]{24}$/
const BUILD_RUNNER_MODULE_ROOT = new URL('./', import.meta.url)

/** Fallback when a hand-built config carries no shutdown grace. */
const DEFAULT_SHUTDOWN_GRACE_MS = 30_000

/**
 * Per-attempt shutdown state. `shutdownAbort` is set only when the grace
 * timer (or a second stop signal) aborts the attempt; the catch path uses
 * it to release the lease instead of reporting a terminal failure.
 *
 * @typedef {object} ActiveJobState
 * @property {boolean} shutdownAbort
 * @property {unknown} timer
 */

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
   *     transitionBuild(buildId: string, runnerId: string, attempt: number, state: 'PREPARING' | 'BUILDING' | 'PUSHING', patch?: { step?: string, message?: string | null, metadata?: Record<string, unknown>, resolvedStrategy?: 'dockerfile' | 'generated', framework?: string | null, templateId?: string | null, detection?: import('openflare-app-build').AppBuildDetection | null, effectiveDockerfile?: string | null, baseImages?: readonly import('openflare-app-build').AppBaseImagePin[] }): Promise<Record<string, unknown>>,
   *     putStageLog(buildId: string, stage: 'prepare' | 'build' | 'push', data: Record<string, unknown>, signal: AbortSignal): Promise<void>,
   *     completeBuild(buildId: string, runnerId: string, completion: { attempt: number, digest: string, image: string }): Promise<Record<string, unknown>>,
   *     releaseBuild?(buildId: string, runnerId: string, attempt: number): Promise<Record<string, unknown>>,
   *     failBuild(buildId: string, runnerId: string, failure: { attempt: number, errorCode: string, errorMessage?: string | null, step?: string, message?: string | null, metadata?: Record<string, unknown> }): Promise<Record<string, unknown>>,
   *   },
   *   executor: import('./executor.mjs').BuildExecutor,
   *   contextExtractor?: { extract(input: { claim: import('./claim.mjs').BuildClaim, destination: string, download: (signal: AbortSignal) => Promise<import('./context.mjs').ContextDownload>, signal: AbortSignal }): Promise<import('./context.mjs').ExtractedContext> },
   *   workspaceManager: { create(id: string): Promise<{ rootDir: string, repoDir: string, artifactDir: string, homeDir: string, cleanup(): Promise<void> }> },
   *   redactor: import('openflare-runner-core').Redactor,
   *   logger: { info(message: string): void, warn(message: string): void, error(message: string): void },
   *   cacheMaintenance?: {
   *     updateProtectedOwners(owners: readonly import('./cacheSlots.mjs').BuildCacheOwner[], available: boolean): void,
   *     run(reason?: 'startup' | 'periodic' | 'post-build' | 'manual'): Promise<unknown>,
   *   },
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
    this.cacheMaintenance = options.cacheMaintenance ?? null
    this.clock = options.clock ?? systemClock
    this.sleep = options.sleep ?? defaultSleep
    this.shutdownGraceMs =
      Number.isSafeInteger(this.config.shutdownGraceMs) && this.config.shutdownGraceMs >= 0
        ? this.config.shutdownGraceMs
        : DEFAULT_SHUTDOWN_GRACE_MS
    this.stopRequested = false
    /** @type {number | null} */
    this.stopRequestedAtMs = null
    /** @type {AbortController | null} */
    this.activeAbortController = null
    /** @type {ActiveJobState | null} */
    this.activeJobState = null
    /**
     * Cache protection-lease renewal registered by the executor for the
     * in-flight build, or null when the build uses no cache. Called after
     * every successful plane heartbeat (§8.4 of the build-cache design).
     *
     * @type {(() => Promise<boolean>) | null}
     */
    this.cacheLeaseRenewal = null
  }

  /**
   * Renew the in-flight build's cache protection lease after a successful
   * heartbeat. A renewal failure never fails the heartbeat: the lease
   * simply keeps its previous expiry and the sweep or the next heartbeat
   * settles it.
   */
  async renewCacheLeaseOnHeartbeat() {
    const renewal = this.cacheLeaseRenewal
    if (renewal === null) return
    try {
      await renewal()
    } catch (error) {
      this.logger.warn(
        `cache protection lease could not be renewed on heartbeat: ${this.formatErrorForLog(error)}`
      )
    }
  }

  /**
   * Fire the shutdown abort for one attempt: mark it shutdown-caused (so
   * the failure path releases the lease instead of failing the build) and
   * abort the attempt's signal.
   *
   * @param {ActiveJobState} state
   * @param {AbortController} abortController
   */
  fireShutdownAbort(state, abortController) {
    if (state.timer !== null) {
      this.clock.clearTimeout(state.timer)
      state.timer = null
    }
    if (state.shutdownAbort) return
    state.shutdownAbort = true
    abortController.abort()
  }

  /**
   * Arm the grace timer for one attempt from the moment `stop()` was first
   * called. An already-elapsed grace aborts immediately.
   *
   * @param {ActiveJobState} state
   * @param {AbortController} abortController
   */
  scheduleShutdownAbort(state, abortController) {
    const elapsed =
      this.stopRequestedAtMs === null ? 0 : Math.max(0, this.clock.now() - this.stopRequestedAtMs)
    const remaining = this.shutdownGraceMs - elapsed
    if (remaining <= 0) {
      this.fireShutdownAbort(state, abortController)
      return
    }
    state.timer = this.clock.setTimeout(() => {
      state.timer = null
      this.fireShutdownAbort(state, abortController)
    }, remaining)
  }

  /**
   * Release a shutdown-aborted attempt so the plane can requeue it. Best
   * effort: when the plane cannot be reached (or has no release endpoint)
   * the lease simply expires and the plane requeues from there.
   *
   * @param {import('./claim.mjs').BuildClaim} claim
   * @returns {Promise<boolean>} true when the plane accepted the release
   */
  async releaseBuildOnShutdown(claim) {
    if (typeof this.planeClient.releaseBuild !== 'function') return false
    try {
      await this.planeClient.releaseBuild(claim.buildId, this.config.runnerId, claim.attempt)
      return true
    } catch (error) {
      this.logger.warn(
        `build ${claim.buildId} could not release its lease on shutdown; the lease will expire: ${this.formatErrorForLog(error)}`
      )
      return false
    }
  }

  /**
   * @param {unknown} error
   * @returns {string}
   */
  untypedErrorDiagnosticSuffix(error) {
    if (error instanceof RunnerError) return ''
    return ` (${untypedErrorDiagnostic(error, { moduleRoots: [BUILD_RUNNER_MODULE_ROOT] })})`
  }

  /** @param {unknown} error */
  formatErrorForLog(error) {
    if (error instanceof RunnerError) {
      return `${error.code}: ${this.redactor.redact(error.message)}`
    }
    return `RUNNER_INTERNAL_ERROR: unexpected runner error${this.untypedErrorDiagnosticSuffix(error)}`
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
   * redaction values. The one non-terminal path is a shutdown abort after
   * the grace period: the lease is released for requeue and no failure is
   * reported (`outcome: 'released'`).
   *
   * @param {unknown} claimedJob decoded claim response job
   * @returns {Promise<{ claimed: true, outcome: 'succeeded' | 'failed' | 'released', buildId?: string, errorCode?: string, failureReported?: boolean, released?: boolean }>}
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
      this.logger.error(
        `image build claim rejected: ${failure.errorCode}: ${failure.errorMessage}${this.untypedErrorDiagnosticSuffix(error)}`
      )
      return {
        claimed: true,
        outcome: 'failed',
        ...(identity ? { buildId: identity.buildId } : {}),
        errorCode: failure.errorCode,
        failureReported,
      }
    }

    // The queued-owner snapshot protects state for builds that are queued but
    // not claimed yet (§8.4). A claim without the field marks the snapshot
    // unavailable, which puts eviction into its documented degraded mode.
    this.cacheMaintenance?.updateProtectedOwners(
      claim.protectedOwners,
      claim.protectedOwnersAvailable
    )

    const abortController = new AbortController()
    this.activeAbortController = abortController
    /** @type {ActiveJobState} */
    const activeState = { shutdownAbort: false, timer: null }
    this.activeJobState = activeState
    if (this.stopRequested) this.scheduleShutdownAbort(activeState, abortController)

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
        heartbeatJob: async () => {
          const view = await this.planeClient.heartbeatBuild(
            claim.buildId,
            this.config.runnerId,
            claim.attempt
          )
          await this.renewCacheLeaseOnHeartbeat()
          return view
        },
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
          const capture = stageCapture(
            output,
            claim.buildEnvironment,
            this.redactor,
            IMAGE_BUILD_STAGE_LOG_BYTES
          )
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
       * @param {'PREPARING' | 'BUILDING' | 'PUSHING'} state
       * @param {{ step?: string, message?: string | null, resolvedStrategy?: 'dockerfile' | 'generated', framework?: string | null, templateId?: string | null, detection?: import('openflare-app-build').AppBuildDetection | null, effectiveDockerfile?: string | null, baseImages?: readonly import('openflare-app-build').AppBaseImagePin[] }} [patch]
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

      // The extracted context is the authoritative input: the same detector
      // the plane uses for previews runs again here, and a pinned strategy
      // never falls back to another one.
      const plan = await resolveAppBuild({
        repoDir: workspace.repoDir,
        strategyPreference: claim.strategyPreference,
        dockerfilePath: claim.dockerfile,
        overrides: claim.overrides,
        buildArgs: claim.buildArgs,
      })
      supervisor.assertActive('prepare')

      // Generated artifacts live outside the extracted context: a build step
      // can never copy its own generated Dockerfile or default ignore file.
      let generatedDir = null
      if (plan.strategy === 'generated') {
        generatedDir = join(workspace.rootDir, APP_BUILD_PRIVATE_DIR_NAME)
        await writeGeneratedBuildFiles(generatedDir, plan)
      }
      supervisor.assertActive('prepare')

      const strategySummary =
        plan.strategy === 'generated'
          ? ` strategy generated ${plan.templateId}`
          : ` strategy dockerfile ./${plan.dockerfilePath}`
      await recordOutput('prepare', {
        stdout: `${contextSummary}${strategySummary}`,
        stderr: '',
        outputTruncated: false,
      })
      supervisor.assertActive('prepare')
      // Report the build-time resolution while still PREPARING: the plane and
      // the console see the resolved strategy, template, detection evidence and
      // exact Dockerfile bytes before BuildKit is given the context.
      await transition('PREPARING', {
        step: 'plan',
        message: `build strategy resolved: ${plan.strategy}`,
        resolvedStrategy: plan.strategy,
        framework: plan.detection?.framework ?? null,
        templateId: plan.templateId,
        detection: plan.detection,
        effectiveDockerfile: plan.effectiveDockerfile,
        baseImages: plan.baseImages,
      })
      supervisor.assertActive('build')
      await transition('BUILDING', { step: 'build', message: 'build started' })

      // The claim predates resolution: an auto or generated build is claimed
      // without a template, so the cache identity and anything else the
      // executor derives must key on the strategy that was actually resolved.
      const executionClaim = {
        ...claim,
        strategy: plan.strategy,
        strategyVersion: plan.strategyVersion,
        templateId: plan.strategy === 'generated' ? plan.templateId : null,
      }
      const result = await this.executor.execute({
        claim: executionClaim,
        workspace,
        dockerfile: {
          directory: generatedDir ?? workspace.repoDir,
          filename: plan.dockerfilePath,
        },
        signal: abortController.signal,
        recordOutput,
        enterPhase: (state, patch) => transition(state, patch),
        assertActive: (step) => supervisor.assertActive(step),
        registerCacheLeaseRenewal: (renewal) => {
          this.cacheLeaseRenewal = renewal
        },
      })
      supervisor.assertActive('complete')
      if (activeState.shutdownAbort) {
        // The grace period expired while the executor was finishing. Shut
        // the attempt down as released, not as a terminal outcome.
        throw new RunnerError('RUNNER_SHUTDOWN', 'build runner shut down during the build', {
          step: 'complete',
        })
      }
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
      })
      supervisor.observe(completed)
      return {
        claimed: true,
        outcome: 'succeeded',
        buildId: claim.buildId,
      }
    } catch (error) {
      supervisor.stop()
      if (
        activeState.shutdownAbort &&
        supervisor.cancelRequestedAt === null &&
        supervisor.supersedeRequestedAt === null &&
        !supervisor.leaseLost
      ) {
        // Shutdown interrupted this attempt after the grace period. This is
        // a routine restart, not a build failure: release the lease so the
        // plane requeues the build (or let it expire) and send no terminal
        // failure. Operator cancel, supersede and lease loss keep their
        // terminal handling instead.
        const released = await this.releaseBuildOnShutdown(claim)
        this.logger.warn(
          `build ${claim.buildId} released on shutdown without a terminal failure; ` +
            (released ? 'the plane requeued it' : 'its lease will expire for requeue')
        )
        return {
          claimed: true,
          outcome: 'released',
          buildId: claim.buildId,
          failureReported: false,
          released,
        }
      }
      const failure = this.failureForExecutionError(error, supervisor)
      const failureReported = await this.reportFailure(claim.buildId, claim.attempt, failure)
      this.logger.error(
        `build ${claim.buildId} failed: ${failure.errorCode}: ${failure.errorMessage}${this.untypedErrorDiagnosticSuffix(error)}`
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
      this.cacheLeaseRenewal = null
      if (activeState.timer !== null) {
        this.clock.clearTimeout(activeState.timer)
        activeState.timer = null
      }
      if (this.activeJobState === activeState) this.activeJobState = null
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
      if (this.cacheMaintenance) {
        try {
          await this.cacheMaintenance.run('post-build')
        } catch (error) {
          this.logger.warn(`post-build cache eviction failed: ${this.formatErrorForLog(error)}`)
        }
      }
    }
  }

  /**
   * Claim at most one build and execute it when present. A shutdown in
   * progress stops claiming; a build claimed in the same instant still
   * goes through `executeJob`, where the grace timer applies.
   *
   * @returns {Promise<{ claimed: boolean, outcome?: 'succeeded' | 'failed' | 'released', buildId?: string, errorCode?: string, failureReported?: boolean, released?: boolean }>}
   */
  async runOnce() {
    if (this.stopRequested) return { claimed: false }
    const claimed = await this.planeClient.claimBuild(this.config.runnerId)
    if (!claimed) {
      // No claim means no queue snapshot. Eviction falls back to active
      // leases and running workers and reports its degraded state (§8.4).
      this.cacheMaintenance?.updateProtectedOwners([], false)
      return { claimed: false }
    }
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

  /**
   * Begin shutdown: stop claiming new builds and give the in-flight
   * attempt the configured grace period to finish and report normally.
   * When the grace expires the attempt is aborted and its lease released
   * for requeue, never reported as a terminal failure. A second call (a
   * second SIGTERM/SIGINT) forces the abort immediately.
   */
  stop() {
    if (this.stopRequested) {
      if (this.activeJobState && this.activeAbortController) {
        this.fireShutdownAbort(this.activeJobState, this.activeAbortController)
      }
      return
    }
    this.stopRequested = true
    this.stopRequestedAtMs = this.clock.now()
    if (this.activeJobState && this.activeAbortController) {
      this.scheduleShutdownAbort(this.activeJobState, this.activeAbortController)
    }
  }
}
