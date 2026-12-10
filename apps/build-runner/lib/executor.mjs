import { RunnerError } from 'openflare-runner-core'

/**
 * @typedef {import('./claim.mjs').BuildClaim} BuildClaim
 * @typedef {{ stdout: string, stderr: string, outputTruncated: boolean }} StageOutput
 * @typedef {{ rootDir: string, repoDir: string, artifactDir: string, homeDir: string }} BuildWorkspace
 */

/**
 * @typedef {object} BuildExecutorInput
 * @property {BuildClaim} claim
 * @property {BuildWorkspace} workspace
 * @property {AbortSignal} signal
 * @property {(stage: 'prepare' | 'build' | 'push', output: StageOutput) => Promise<void>} recordOutput
 * @property {(state: 'PUSHING', patch?: { step?: string, message?: string | null }) => Promise<void>} enterPhase
 * @property {(step: string) => void} assertActive
 * @property {(renewal: (() => Promise<boolean>) | null) => void} [registerCacheLeaseRenewal]
 *   Registers the function the runner calls after every successful plane
 *   heartbeat to renew a cache protection lease (§8.4), or null to clear
 *   it. Optional: executors without a cache never register anything.
 * @property {{ directory: string, filename: string }} [dockerfile] local directory and relative filename the builder reads
 */

/**
 * @typedef {object} BuildSuccess
 * @property {'succeeded'} outcome
 * @property {string} digest
 * @property {string} image
 * @property {string} effectiveDockerfile
 */

/**
 * Executor contract implemented by the fake test double and by the rootless
 * BuildKit executor in `buildkit.mjs`. The runner owns leases, state reports, logs and
 * cleanup; the executor only turns the claimed context and limits into an
 * image and honours cancellation.
 *
 * @typedef {object} BuildExecutor
 * @property {(input: BuildExecutorInput) => Promise<BuildSuccess>} execute
 */

/**
 * Deterministic test double for the runner service. It exercises the full
 * runner path (stage logs, BUILDING→PUSHING, cancellation and terminal
 * reporting) without a builder or registry client. The default outcome is a
 * clear terminal failure so accidental use outside tests never claims work it
 * cannot actually build. Production wiring uses the rootless BuildKit executor
 * in `buildkit.mjs`.
 *
 * @implements {BuildExecutor}
 */
export class FakeBuildExecutor {
  /**
   * @param {{
   *   mode?: 'fail' | 'succeed',
   *   errorCode?: string,
   *   errorMessage?: string,
   *   step?: string,
   *   metadata?: Record<string, unknown>,
   *   buildOutput?: string,
   *   pushOutput?: string,
   *   digest?: string,
   *   effectiveDockerfile?: string,
   * }} [options]
   */
  constructor(options = {}) {
    const mode = options.mode ?? 'fail'
    if (mode !== 'fail' && mode !== 'succeed') {
      throw new Error('FakeBuildExecutor mode must be fail or succeed')
    }
    this.mode = mode
    this.errorCode = options.errorCode ?? 'BUILD_EXECUTOR_UNAVAILABLE'
    this.errorMessage =
      options.errorMessage ??
      'the build runner is running with the fake executor; no image was built'
    this.step = options.step ?? 'build'
    this.metadata = options.metadata ?? {}
    this.buildOutput = options.buildOutput ?? 'fake executor: build stage simulated'
    this.pushOutput = options.pushOutput ?? 'fake executor: push stage simulated'
    this.digest = options.digest ?? `sha256:${'0'.repeat(64)}`
    this.effectiveDockerfile = options.effectiveDockerfile ?? 'FROM scratch\n'
  }

  /**
   * @param {BuildExecutorInput} input
   * @returns {Promise<BuildSuccess>}
   */
  async execute(input) {
    input.assertActive('build')
    await input.recordOutput('build', {
      stdout: this.buildOutput,
      stderr: '',
      outputTruncated: false,
    })
    input.assertActive('push')
    await input.enterPhase('PUSHING', { step: 'push', message: 'image push started' })
    await input.recordOutput('push', {
      stdout: this.pushOutput,
      stderr: '',
      outputTruncated: false,
    })
    input.assertActive('complete')
    if (input.signal.aborted) {
      throw new RunnerError('BUILD_ABORTED', 'build aborted before it completed', {
        step: this.step,
      })
    }
    if (this.mode === 'fail') {
      throw new RunnerError(this.errorCode, this.errorMessage, {
        step: this.step,
        metadata: this.metadata,
      })
    }
    const { push } = input.claim
    return {
      outcome: 'succeeded',
      digest: this.digest,
      image: `${push.registry}/${push.repository}:${push.tag}`,
      effectiveDockerfile: this.effectiveDockerfile,
    }
  }
}
