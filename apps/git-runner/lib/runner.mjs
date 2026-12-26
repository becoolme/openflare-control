import {
  stageCapture,
  GIT_STAGE_LOG_BYTES,
  conciseText,
  failurePayloadForError,
  PlaneApiError,
  RunnerError,
  isValidCommitSha,
  validateArtifactDeploymentResult,
  validateGitDeploymentJob,
  buildLogTailMetadata,
  CANCELED_ERROR_CODE,
  LeaseSupervisor,
  systemClock,
} from 'openflare-runner-core'
import { createReadStream, createWriteStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { resolveContainedArtifactRoot } from './artifactRoot.mjs'
import { packRepositoryContext } from './buildContext.mjs'
import { isPreviewFetchRef } from './gitClone.mjs'
import { GitHubProvider } from './providers/github.mjs'
import { GitProviderRegistry } from './providers/index.mjs'
/**
 * Preview coordinates the plane attached to a pull request preview job, or
 * null for a regular branch deployment. Only an https URL is used as a commit
 * status link.
 *
 * @param {{ ref?: unknown, metadata?: unknown }} job
 * @returns {{ fetchRef: string, url: string | null } | null}
 */
export function previewOfJob(job) {
  const metadata = job.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  const preview = /** @type {Record<string, unknown>} */ (metadata).preview
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return null
  if (!isPreviewFetchRef(job.ref)) return null
  const rawUrl = /** @type {Record<string, unknown>} */ (preview).url
  let url = null
  if (typeof rawUrl === 'string' && rawUrl.length <= 300) {
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) url = parsed.href
    } catch {
      url = null
    }
  }
  return { fetchRef: job.ref, url }
}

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

/**
 * Whether an error chain contains the plane's definitive supersede fence. The
 * code is emitted only after newer-push intent was durable, unlike a transient
 * network failure, so the runner may acknowledge SUPERSEDED from it.
 *
 * @param {unknown} error thrown failure
 * @returns {boolean}
 */
function hasPlaneSupersedeFencingEvidence(error) {
  /** @type {unknown} */
  let current = error
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (current instanceof PlaneApiError && current.planeCode === 'OF_GIT_DEPLOYMENT_SUPERSEDED') {
      return true
    }
    current = current.cause
  }
  return false
}

/**
 * Walk the error cause chain for a plane cancellation fencing rejection. The
 * plane artifact endpoints reject every job-scoped mutation with the exact
 * code OF_GIT_DEPLOYMENT_CANCEL_REQUESTED before applying any effect when
 * cancellation is recorded, so this evidence is definitive proof — unlike a
 * timeout or network failure — that the rejected mutation (including the
 * activation deploy) never happened.
 *
 * @param {unknown} error thrown failure
 * @returns {boolean}
 */
function hasPlaneCancellationFencingEvidence(error) {
  /** @type {unknown} */
  let current = error
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (
      current instanceof PlaneApiError &&
      current.planeCode === 'OF_GIT_DEPLOYMENT_CANCEL_REQUESTED'
    ) {
      return true
    }
    current = current.cause
  }
  return false
}

/** Trusted job execution and polling loop. */
export class GitRunnerService {
  /**
   * @param {{
   *   config: import('./config.mjs').GitRunnerConfig,
   *   planeClient: import('./planeClient.mjs').PlaneClient,
   *   githubClient: import('./githubApp.mjs').GitHubAppClient | null,
   *   providers?: import('./providers/index.mjs').GitProviderRegistry,
   *   cloner: { cloneExactCommit(input: object): Promise<void> },
   *   buildExecutor: { execute(input: object): Promise<object> },
   *   artifactPipeline: {
   *     validateArtifact(input: object): Promise<unknown>,
   *     uploadArtifact(input: object): Promise<unknown>,
   *     deployArtifact(input: object): Promise<unknown>,
   *     verifyDeployment(input: object): Promise<unknown>,
   *   },
   *   workspaceManager: { create(deploymentId: string): Promise<{ rootDir: string, repoDir: string, artifactDir: string, homeDir: string, cleanup(): Promise<void> }> },
   *   redactor: import('openflare-runner-core').Redactor,
   *   logger: { info(message: string): void, warn(message: string): void, error(message: string): void },
   *   sleep?: (ms: number) => Promise<void>,
   *   clock?: import('openflare-runner-core').RunnerClock,
   * }} options
   */
  constructor(options) {
    this.config = options.config
    this.planeClient = options.planeClient
    this.githubClient = options.githubClient
    // Without an explicit registry the runner is GitHub-only, as before.
    if (!options.providers && !options.githubClient) {
      throw new Error('githubClient or providers is required')
    }
    this.providers =
      options.providers ?? new GitProviderRegistry([new GitHubProvider(options.githubClient)])
    this.cloner = options.cloner
    this.buildExecutor = options.buildExecutor
    this.artifactPipeline = options.artifactPipeline
    this.workspaceManager = options.workspaceManager
    this.redactor = options.redactor
    this.logger = options.logger
    this.clock = options.clock ?? systemClock
    this.sleep = options.sleep ?? defaultSleep
    this.stopRequested = false
    /** @type {AbortController | null} */
    this.activeAbortController = null
    /** @type {ReturnType<typeof setInterval> | null} */
    this.commitStatusTimer = null
  }

  /** @param {unknown} error */
  formatErrorForLog(error) {
    if (error instanceof RunnerError) {
      return `${error.code}: ${conciseText(this.redactor.redact(error.message), 500)}`
    }
    return 'RUNNER_INTERNAL_ERROR: unexpected runner error'
  }

  /**
   * Deliver at most one plane-queued commit status. The plane owns the
   * durable queue and retry schedule; the runner owns the forge credential.
   * Delivery is advisory: a failure is reported back and never changes the
   * authoritative plane job result.
   *
   * @returns {Promise<{ claimed: boolean, delivered?: boolean, statusId?: string }>}
   */
  async runCommitStatusOnce() {
    if (!this.config.commitStatusEnabled) return { claimed: false }
    const delivery = await this.planeClient.claimCommitStatus(
      this.config.runnerId,
      this.providers.ids()
    )
    if (!delivery) return { claimed: false }
    const statusId = String(delivery.statusId)
    const claimId = String(delivery.claimId)
    // The provider contract only needs repository scope plus its credential
    // source; the delivery row carries exactly those fields.
    const job =
      /** @type {import('openflare-runner-core').GitDeploymentJob & { commitStatusId: string }} */ ({
        deploymentId: delivery.deploymentId ?? 'commit-status',
        // A plane-issued token is scoped to the delivery this runner holds; the
        // deployment job may already be terminal or claimed by another runner.
        commitStatusId: statusId,
        provider: delivery.provider,
        installationId: delivery.installationId ?? null,
        runnerId: this.config.runnerId,
        connectionId: delivery.connectionId ?? null,
        ...(delivery.connection ? { connection: delivery.connection } : {}),
        repositoryOwner: delivery.repoOwner,
        repositoryName: delivery.repoName,
        repository: `${delivery.repoOwner}/${delivery.repoName}`,
        commitSha: delivery.commitSha,
      })
    /** @type {import('./providers/index.mjs').GitProvider} */
    let provider
    try {
      // Same shape checks as a claimed deployment job before any credential
      // is minted or a forge URL is built from plane-supplied fields.
      provider = this.providers.forJob(job)
      if (!isValidCommitSha(job.commitSha)) {
        throw new RunnerError('PLANE_JOB_INVALID', 'commit status delivery has an invalid commit', {
          step: 'claim',
        })
      }
    } catch (error) {
      const message = conciseText(this.formatErrorForLog(error), 500)
      await this.planeClient
        .finishCommitStatus(statusId, claimId, this.config.runnerId, {
          delivered: false,
          error: message,
          permanent: true,
        })
        .catch((reportError) => {
          // Same bookkeeping failure as the delivery path below: log it so
          // the row staying in 'sending' until lease reclaim is diagnosable,
          // while still returning the handled permanent result.
          this.logger.error(
            `failed to record commit status delivery result: ${this.formatErrorForLog(reportError)}`
          )
        })
      this.logger.warn(`commit status delivery failed: ${message}`)
      return { claimed: true, delivered: false, statusId }
    }
    // A delivery mints its own credential, so the redactor must return to its
    // static secrets when the delivery ends. Otherwise every delivered status
    // leaves dead tokens behind and grows redaction cost for the process life.
    /** @type {Set<string>} */
    const deliverySecrets = new Set()
    try {
      const credential = await provider.createCloneCredential(job)
      for (const secret of credential.secrets) {
        deliverySecrets.add(secret)
        this.redactor.add(secret)
      }
      await provider.reportCommitStatus(job, credential, {
        state: /** @type {import('./providers/index.mjs').CommitStatusState} */ (delivery.state),
        description: String(delivery.description),
        context: String(delivery.context),
        targetUrl: typeof delivery.targetUrl === 'string' ? delivery.targetUrl : null,
      })
      await this.planeClient.finishCommitStatus(statusId, claimId, this.config.runnerId, {
        delivered: true,
      })
      return { claimed: true, delivered: true, statusId }
    } catch (error) {
      const message = conciseText(this.formatErrorForLog(error), 500)
      try {
        await this.planeClient.finishCommitStatus(statusId, claimId, this.config.runnerId, {
          delivered: false,
          error: message,
        })
      } catch (reportError) {
        // The plane sweeper reclaims the lease if the result cannot be
        // recorded; never let status bookkeeping escape into the job loop.
        this.logger.error(
          `failed to record commit status delivery result: ${this.formatErrorForLog(reportError)}`
        )
      }
      this.logger.warn(`commit status delivery failed: ${message}`)
      return { claimed: true, delivered: false, statusId }
    } finally {
      for (const secret of deliverySecrets) this.redactor.remove(secret)
    }
  }

  /** Poll the commit-status outbox alongside (not inside) the job loop. */
  startCommitStatusPolling() {
    if (!this.config.commitStatusEnabled || this.commitStatusTimer) return
    let inFlight = false
    this.commitStatusTimer = setInterval(() => {
      // A slow forge must not stack overlapping claims behind each other.
      if (inFlight) return
      inFlight = true
      void this.runCommitStatusOnce()
        .catch((error) => {
          this.logger.error(`commit status poll failed: ${this.formatErrorForLog(error)}`)
        })
        .finally(() => {
          inFlight = false
        })
    }, this.config.pollIntervalMs)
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
   * Map an execution failure to the exact terminal report, applying the
   * cancellation boundary contract:
   *
   * - Cancellation observed before `deployArtifact` is invoked: nothing
   *   externally visible exists (staged artifact bytes are inert until
   *   activation), so the exact code CANCELED is reported and the plane records
   *   the terminal CANCELED state. A concurrent genuine failure is subordinate
   *   because the operator's cancellation is the authoritative terminal intent;
   *   its code is preserved in metadata.
   * - Cancellation observed after `deployArtifact` was invoked: CANCELED would
   *   be dishonest because activation may have completed, and success is
   *   forbidden. A typed manual-review failure is reported instead, including
   *   the activation references when the deploy boundary returned them.
   *
   * @param {unknown} error thrown failure
   * @param {LeaseSupervisor} supervisor job lease supervisor
   * @param {{ deployStarted: boolean, deployed: { versionId: string, artifactDigest: string, planeRevision: number } | null }} boundary
   * @returns {{ errorCode: string, errorMessage: string, step?: string, metadata: Record<string, unknown> }}
   */
  failureForExecutionError(error, supervisor, boundary) {
    const base = failurePayloadForError(error, this.redactor)
    const cancelRequestedAt = supervisor.cancelRequestedAt
    // Fencing evidence is proof of cancellation even when no heartbeat or
    // state response has revealed it yet: the plane only emits the exact
    // fencing code after recording the operator's cancellation, and the
    // rejected mutation is guaranteed not to have taken effect.
    const fencingEvidence = hasPlaneCancellationFencingEvidence(error)
    const cancellationObserved = cancelRequestedAt !== null || fencingEvidence
    const supersedeObserved =
      supervisor.supersedeRequestedAt !== null || hasPlaneSupersedeFencingEvidence(error)
    if (supersedeObserved && !boundary.deployStarted) {
      return {
        errorCode: 'SUPERSEDED',
        errorMessage: 'superseded by a newer commit',
        ...(base.step ? { step: base.step } : {}),
        metadata: {
          supersedeRequestedAt: supervisor.supersedeRequestedAt,
          ...(base.errorCode !== 'SUPERSEDED' ? { causeCode: base.errorCode } : {}),
        },
      }
    }
    if (!cancellationObserved) {
      // Lease loss overrides the phase artifact errors it caused (the aborted
      // child reports its own cancellation-shaped code): when ownership becomes
      // unprovable, that is the accurate primary cause of termination. The
      // plane will usually reject this report through its own fencing, in
      // which case its reconciliation already owns the terminal outcome.
      if (supervisor.leaseLost) {
        return {
          errorCode: 'RUNNER_LEASE_LOST',
          errorMessage: conciseText(supervisor.leaseLost.message, 1000),
          ...(base.step ? { step: base.step } : {}),
          metadata: {
            leaseLossReason: supervisor.leaseLost.reason,
            ...(base.errorCode !== 'RUNNER_LEASE_LOST' ? { causeCode: base.errorCode } : {}),
            // Past the deploy boundary a lost lease additionally means the
            // activation outcome is unverifiable by this runner.
            ...(boundary.deployStarted ? { deployStarted: true, manualReview: true } : {}),
          },
        }
      }
      return base
    }

    if (!boundary.deployStarted) {
      return {
        errorCode: CANCELED_ERROR_CODE,
        errorMessage: 'canceled by operator',
        ...(base.step ? { step: base.step } : {}),
        metadata: {
          ...(cancelRequestedAt !== null ? { cancelRequestedAt } : {}),
          ...(fencingEvidence && cancelRequestedAt === null
            ? { cancelEvidence: 'plane-fencing' }
            : {}),
          ...(base.errorCode !== CANCELED_ERROR_CODE ? { causeCode: base.errorCode } : {}),
        },
      }
    }

    if (!boundary.deployed && fencingEvidence) {
      // The deploy boundary was entered but the activation request itself was
      // rejected by the plane cancellation fence. Fencing is proof that the
      // activation transaction never committed: the version row may exist
      // (createVersion is intentionally outside the activation transaction),
      // but an unactivated version serves no traffic — it is inert version
      // metadata, not an externally visible deployment — so exact CANCELED
      // is honest.
      return {
        errorCode: CANCELED_ERROR_CODE,
        errorMessage: 'canceled by operator',
        step: 'deploy',
        metadata: {
          ...(cancelRequestedAt !== null ? { cancelRequestedAt } : {}),
          activationRejected: true,
          cancelEvidence: 'plane-fencing',
          ...(base.errorCode !== CANCELED_ERROR_CODE ? { causeCode: base.errorCode } : {}),
        },
      }
    }

    if (boundary.deployed) {
      return {
        errorCode: 'DEPLOY_COMPLETED_DURING_CANCEL',
        errorMessage:
          'cancellation was requested but the deployment had already been activated; manual review required',
        step: 'deploy',
        metadata: {
          manualReview: true,
          deploymentActivated: true,
          ...(cancelRequestedAt !== null ? { cancelRequestedAt } : {}),
          versionId: boundary.deployed.versionId,
          artifactDigest: boundary.deployed.artifactDigest,
          planeRevision: boundary.deployed.planeRevision,
          causeCode: base.errorCode,
        },
      }
    }

    return {
      errorCode: 'DEPLOY_CANCEL_OUTCOME_UNCERTAIN',
      errorMessage:
        'cancellation was requested after deployment activation started; the deployment may or may not be live; manual review required',
      step: 'deploy',
      metadata: {
        manualReview: true,
        deploymentActivated: 'unknown',
        cancelRequestedAt,
        causeCode: base.errorCode,
      },
    }
  }

  /**
   * Execute one already-claimed job. Every failure path attempts a terminal
   * plane failure report and every path cleans the per-job workspace.
   *
   * Lease supervision runs for the whole execution: heartbeats keep the plane
   * lease alive during long child-process phases, cancellation requests abort
   * in-flight work promptly, and a lost lease fences the runner so it can
   * never report a false terminal outcome for work it no longer owns.
   *
   * @param {unknown} claimedJob decoded claim response job
   * @returns {Promise<{ claimed: true, outcome: 'succeeded' | 'failed', deploymentId: string, errorCode?: string, failureReported?: boolean }>}
   */
  async executeJob(claimedJob) {
    const { buildEnvironment = [], ...job } = validateGitDeploymentJob(claimedJob)
    const abortController = new AbortController()
    this.activeAbortController = abortController
    if (this.stopRequested) abortController.abort()
    /** @type {import('openflare-runner-core').RecordOutput} */
    const recordOutput = async (stage, output) => {
      if (
        !this.planeClient.putStageLog ||
        this.planeClient.stageLogsSupported === false ||
        abortController.signal.aborted
      )
        return
      try {
        const capture = stageCapture(output, buildEnvironment, this.redactor, GIT_STAGE_LOG_BYTES)
        await this.planeClient.putStageLog(
          job.deploymentId,
          stage,
          {
            runnerId: this.config.runnerId,
            attempt: job.attemptCount,
            ...capture,
          },
          abortController.signal
        )
      } catch {
        // Diagnostics must not turn an already-applied deployment into a failed activation.
        this.logger.warn(`deployment ${job.deploymentId} could not archive ${stage} output`)
      }
    }
    /** @param {string} stage @param {string} stdout */
    const recordResult = (stage, stdout) =>
      recordOutput(stage, { stdout, stderr: '', outputTruncated: false })
    const supervisor = new LeaseSupervisor({
      planeClient: this.planeClient,
      jobId: job.deploymentId,
      runnerId: this.config.runnerId,
      intervalMs: this.config.heartbeatIntervalMs,
      marginMs: this.config.leaseMarginMs,
      abortController,
      logger: this.logger,
      clock: this.clock,
    })
    supervisor.observe(job)
    /** @type {{ rootDir: string, repoDir: string, artifactDir: string, homeDir: string, cleanup(): Promise<void> } | null} */
    let workspace = null
    /** @type {import('./providers/index.mjs').GitProvider | null} */
    let provider
    /** @type {import('./providers/index.mjs').GitCloneCredential | null} */
    let credential
    // Every secret this job registers on the shared redactor. Installation
    // tokens are minted per job, so they are removed in `finally`; the
    // long-lived redactor must hold only the runner's static secrets.
    /** @type {Set<string>} */
    const jobSecrets = new Set()
    let deployStarted = false
    /** @type {{ versionId: string, artifactDigest: string, planeRevision: number, metadata?: Record<string, unknown>, verification?: unknown } | null} */
    let deployed = null
    try {
      if (job.runnerId !== this.config.runnerId) {
        throw new RunnerError('PLANE_JOB_INVALID', 'claimed job is owned by a different runner', {
          step: 'claim',
        })
      }
      supervisor.start()
      workspace = await this.workspaceManager.create(job.deploymentId)

      provider = this.providers.forJob(job)
      credential = await provider.createCloneCredential(job)
      for (const secret of credential.secrets) {
        jobSecrets.add(secret)
        this.redactor.add(secret)
      }

      /**
       * Transition responses carry the same lease/cancellation fields as
       * heartbeat responses; a cancellation they reveal must stop the phase
       * that is about to start, so observation is always followed by a check.
       *
       * @param {'BUILDING' | 'PACKING' | 'UPLOADING' | 'DEPLOYING' | 'VERIFYING'} state
       * @param {{ step?: string, message?: string | null, metadata?: Record<string, unknown> }} patch
       */
      const transition = async (state, patch) => {
        const updated = await this.planeClient.transitionJob(
          job.deploymentId,
          this.config.runnerId,
          state,
          patch
        )
        supervisor.observe(updated)
        supervisor.assertActive(patch.step ?? state.toLowerCase())
        return updated
      }

      supervisor.assertActive('clone')
      const previewFetchRef = previewOfJob(
        /** @type {{ ref?: unknown, metadata?: unknown }} */ (job)
      )?.fetchRef
      const cloneSource = provider.cloneSource(job, credential)
      for (const secret of cloneSource.secrets) {
        jobSecrets.add(secret)
        this.redactor.add(secret)
      }
      await this.cloner.cloneExactCommit({
        owner: job.repositoryOwner,
        repo: job.repositoryName,
        commitSha: job.commitSha,
        recordOutput,
        destination: workspace.repoDir,
        homeDir: workspace.homeDir,
        installationToken: credential.token,
        source: cloneSource,
        ...(previewFetchRef ? { fetchRef: previewFetchRef } : {}),
        signal: abortController.signal,
      })

      if ((job.targetType ?? 'worker') === 'app') {
        supervisor.assertActive('pack')
        await transition('PACKING', {
          step: 'pack',
          message: 'build context packing started',
        })
        const contextPath = join(workspace.artifactDir, 'context.tar.gz')
        const packed = await packRepositoryContext(
          workspace.repoDir,
          createWriteStream(contextPath, { mode: 0o600 }),
          { signal: abortController.signal }
        )
        await recordResult(
          'pack',
          JSON.stringify({
            sha256: packed.sha256,
            bytes: packed.bytes,
            entries: packed.entries,
            extractedBytes: packed.extractedBytes,
          })
        )

        supervisor.assertActive('upload')
        await transition('UPLOADING', {
          step: 'upload',
          message: 'build context upload started',
        })
        const contextInfo = await stat(contextPath)
        if (contextInfo.size !== packed.bytes) {
          throw new RunnerError('GIT_CONTEXT_INVALID', 'build context changed after packing', {
            step: 'upload',
          })
        }
        const upload = await this.planeClient.uploadBuildContext(
          job,
          this.config.runnerId,
          /** @type {ReadableStream<Uint8Array>} */ (
            /** @type {unknown} */ (Readable.toWeb(createReadStream(contextPath)))
          ),
          packed.bytes,
          abortController.signal
        )
        if (upload.sha256 !== packed.sha256 || Number(upload.bytes) !== packed.bytes) {
          throw new RunnerError(
            'GIT_CONTEXT_UPLOAD_MISMATCH',
            'plane stored build context bytes differ from the verified checkout context',
            { step: 'upload' }
          )
        }
        await recordResult(
          'upload',
          JSON.stringify({ uploadId: upload.uploadId, sha256: packed.sha256, bytes: packed.bytes })
        )

        // The handoff is the terminal plane mutation for an app source job:
        // it locks the row, proves ownership/lease/no supersede intent, and
        // inserts the linked image build atomically. Once it succeeds this
        // checkout has no further externally visible step to perform.
        supervisor.assertActive('handoff')
        const handoff = await this.planeClient.handoffBuildContext(
          job,
          this.config.runnerId,
          String(upload.uploadId)
        )
        supervisor.stop()
        this.logger.info(
          `source job ${job.deploymentId} handed off build ${String(handoff.buildId)} for deployment ${String(handoff.deploymentId)}`
        )
        return { claimed: true, outcome: 'succeeded', deploymentId: job.deploymentId }
      }

      supervisor.assertActive('build')
      await transition('BUILDING', {
        step: 'build',
        message: 'build started',
        ...(buildEnvironment.some((item) => item.secret)
          ? { metadata: { buildOutput: 'masked-secrets' } }
          : {}),
      })
      // The bounded redacted tails the executor returns are carried into the
      // completion metadata below. They are never a complete build log; the
      // hard serialized cap is enforced when the metadata object is assembled.
      const buildOutcome = await this.buildExecutor.execute({
        recordOutput,
        job,
        buildEnvironment,
        repoDir: workspace.repoDir,
        artifactDir: workspace.artifactDir,
        signal: abortController.signal,
      })

      supervisor.assertActive('artifact')
      await transition('UPLOADING', {
        step: 'artifact',
        message: 'artifact validation started',
      })
      // The build executor copies the artifact tree back as the fixed nested
      // output directory below the job artifact directory, so the artifact
      // root is the nested path — never the job output directory itself.
      const artifactRoot = await resolveContainedArtifactRoot(
        join(workspace.artifactDir, 'artifact'),
        { boundaryDir: workspace.artifactDir, step: 'artifact' }
      )
      const validated = await this.artifactPipeline.validateArtifact({
        recordOutput,
        job,
        buildEnvironment,
        artifactDir: artifactRoot,
        homeDir: workspace.homeDir,
        signal: abortController.signal,
      })
      supervisor.assertActive('upload')
      const uploaded = await this.artifactPipeline.uploadArtifact({
        job,
        artifactDir: artifactRoot,
        validated,
        signal: abortController.signal,
      })

      const upload =
        /** @type {{uploads?:{bundleBytes:number,assetObjects:number,assetManifestBytes:number}}} */ (
          uploaded
        )
      if (upload?.uploads) await recordResult('upload', JSON.stringify(upload.uploads))

      // `deployArtifact` is the point of no return: it activates an externally
      // visible worker deployment. Cancellation observed at or after this
      // boundary can never be reported as CANCELED, so the cancellation check
      // immediately before invocation is the last prompt-exit checkpoint.
      supervisor.assertActive('deploy')
      await transition('DEPLOYING', {
        step: 'deploy',
        message: 'deployment started',
      })
      supervisor.assertActive('deploy')
      deployStarted = true
      deployed = validateArtifactDeploymentResult(
        await this.artifactPipeline.deployArtifact({
          job,
          uploaded,
          signal: abortController.signal,
        })
      )

      await recordResult(
        'deploy',
        `Version ${deployed.versionId} · revision ${deployed.planeRevision} · artifact ${deployed.artifactDigest}`
      )
      // No VERIFYING state report here: the atomic plane deploy fence already
      // committed the DEPLOYING→VERIFYING edge (with its own audit event) in
      // the same transaction as the activation, so re-posting the state is an
      // invalid self-transition the plane must reject. Cancellation/lease
      // observation continues through the supervision heartbeats that run for
      // the whole probe window.
      supervisor.assertActive('verify')
      const verification = await this.artifactPipeline.verifyDeployment({
        job,
        deployed,
        signal: abortController.signal,
      })

      const verified = /** @type {{probe?:string, httpStatus?:number,attempts?:number}} */ (
        verification
      )
      if (verified?.probe)
        await recordResult(
          'verify',
          JSON.stringify({
            probe: verified.probe,
            httpStatus: verified.httpStatus,
            attempts: verified.attempts,
          })
        )

      // Never claim success once cancellation or lease loss has been observed.
      // This is the final checkpoint; a cancellation requested after it but
      // before the completion mutation lands is rejected plane-side because a
      // terminal job cannot be canceled.
      supervisor.assertActive('complete')
      supervisor.stop()
      // The bounded tail is recorded only when the executor actually produced
      // tail data; an executor result without tail fields must not fabricate
      // empty-output evidence. When present the object is hard-capped in
      // serialized form inside buildLogTailMetadata and redacted again with
      // the rest of the completion metadata.
      const outcomeRecord =
        buildOutcome !== null && typeof buildOutcome === 'object'
          ? /** @type {Record<string, unknown>} */ (buildOutcome)
          : null
      const hasTailData =
        outcomeRecord !== null &&
        (typeof outcomeRecord.stdoutTail === 'string' ||
          typeof outcomeRecord.stderrTail === 'string')
      const metadata = redactedJsonObject(
        {
          artifact: deployed.metadata ?? {},
          verification: verification ?? null,
          ...(hasTailData
            ? {
                buildLogTail: buildLogTailMetadata(
                  /** @type {{ stdoutTail?: unknown, stderrTail?: unknown, outputTruncated?: unknown }} */ (
                    outcomeRecord
                  )
                ),
              }
            : {}),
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
      this.logger.info(`deployment ${job.deploymentId} succeeded`)
      return { claimed: true, outcome: 'succeeded', deploymentId: job.deploymentId }
    } catch (error) {
      if (
        error instanceof RunnerError &&
        error.step &&
        ['upload', 'deploy', 'verify'].includes(error.step)
      ) {
        await recordOutput(error.step, {
          stdout: '',
          stderr: error.code + ' ' + error.message,
          outputTruncated: false,
        })
      }
      supervisor.stop()
      const failure = this.failureForExecutionError(error, supervisor, { deployStarted, deployed })
      const failureReported = await this.reportJobFailure(job, failure)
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
      supervisor.stop()
      if (this.activeAbortController === abortController) this.activeAbortController = null
      if (workspace) {
        try {
          await workspace.cleanup()
        } catch (error) {
          this.logger.error(`workspace cleanup failed: ${this.formatErrorForLog(error)}`)
        }
      }
      for (const secret of jobSecrets) this.redactor.remove(secret)
    }
  }

  /**
   * Claim at most one job and execute it to a terminal state when present.
   *
   * @returns {Promise<{ claimed: boolean, outcome?: 'succeeded' | 'failed', deploymentId?: string, errorCode?: string, failureReported?: boolean }>}
   */
  async runOnce() {
    const claimed = await this.planeClient.claimJob(this.config.runnerId, this.providers.ids())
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
    this.startCommitStatusPolling()
    try {
      while (!this.stopRequested) {
        try {
          const result = await this.runOnce()
          if (result.claimed) continue
        } catch (error) {
          this.logger.error(`git-runner poll failed: ${this.formatErrorForLog(error)}`)
        }
        await this.sleep(this.config.pollIntervalMs)
      }
    } finally {
      if (this.commitStatusTimer) {
        clearInterval(this.commitStatusTimer)
        this.commitStatusTimer = null
      }
    }
  }

  stop() {
    this.stopRequested = true
    if (this.commitStatusTimer) {
      clearInterval(this.commitStatusTimer)
      this.commitStatusTimer = null
    }
    this.activeAbortController?.abort()
  }
}
