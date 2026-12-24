import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import {
  assertVerifySummaryMatchesManifest,
  durableObjectClassDeclarations,
  MAX_MANIFEST_BYTES,
  parseArtifactManifest,
  parseArtifactVerifySummary,
  safeArtifactPayloadPath,
} from './artifact.mjs'
import {
  conciseText,
  RunnerError,
  UnimplementedBoundaryError,
  maskBuildOutput,
} from 'openflare-runner-core'
import { resolveContainedArtifactRoot } from './artifactRoot.mjs'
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

/**
 * @param {AbortSignal | undefined} signal
 * @param {string} code cancellation-shaped machine code for this phase
 * @param {string} step
 */
function throwIfAborted(signal, code, step) {
  if (signal?.aborted) {
    throw new RunnerError(code, `${step} aborted by the runner`, { step })
  }
}

/**
 * Translate an in-flight failure into the cancellation-shaped cause when the
 * job abort signal fired underneath it; otherwise rethrow unchanged.
 *
 * @param {unknown} error
 * @param {AbortSignal | undefined} signal
 * @param {string} code
 * @param {string} step
 * @returns {never}
 */
function rethrowPhaseError(error, signal, code, step) {
  if (signal?.aborted) {
    throw new RunnerError(code, `${step} aborted by the runner`, { step, cause: error })
  }
  throw error
}

/**
 * Minimal controlled environment for the trusted verifier execution. The
 * runner's own environment (plane tokens, GitHub credentials) is never
 * inherited; the verifier only needs a private scratch home and a PATH.
 *
 * @param {string} homeDir per-job private home directory
 * @param {Record<string, string | undefined>} hostEnv host environment for PATH only
 * @returns {Record<string, string>}
 */
export function verifierEnvironment(homeDir, hostEnv = {}) {
  return {
    PATH: hostEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
    TMPDIR: homeDir,
    CI: 'true',
    NO_COLOR: '1',
  }
}

/**
 * Read one manifest-declared payload file and re-verify its exact digest and
 * size against the validated manifest. The trusted verifier already scanned
 * the tree; this re-check binds the uploaded bytes to the attested digest at
 * the moment they cross the trust boundary and fences path traversal.
 *
 * @param {string} artifactDir job artifact directory
 * @param {string} relativePath manifest-declared payload path
 * @param {string} expectedSha256 manifest-declared content sha256
 * @param {number} expectedSize manifest-declared byte size
 * @param {number} maxBytes family-specific hard cap
 * @param {{ signal?: AbortSignal, openImpl?: (path: string, flags: number) => Promise<import('node:fs/promises').FileHandle> }} [options]
 * @returns {Promise<Buffer>} exact canonical payload bytes
 */
export async function readVerifiedPayload(
  artifactDir,
  relativePath,
  expectedSha256,
  expectedSize,
  maxBytes,
  options = {}
) {
  const safe = safeArtifactPayloadPath(relativePath)
  if (expectedSize > maxBytes) {
    throw new RunnerError('ARTIFACT_PAYLOAD_INVALID', 'artifact payload exceeds its family limit', {
      step: 'upload',
    })
  }
  throwIfAborted(options.signal, 'ARTIFACT_UPLOAD_CANCELED', 'upload')
  const realRoot = await resolveContainedArtifactRoot(artifactDir, { step: 'upload' })
  const fullPath = join(realRoot, safe)
  // These path-based checks remain only preliminary fences on a hostile
  // mount: the final component must be a regular file rather than a symlink,
  // and symlinked intermediate directories must not resolve outside the job
  // workspace. The byte loading below is bounded and verified against the open
  // handle rather than against these point-in-time path results; O_NOFOLLOW
  // closes the final-component replacement race as far as the platform allows.
  /** @type {{ isFile(): boolean, isSymbolicLink(): boolean }} */
  let info
  /** @type {string} */
  let realPayload
  try {
    const resolved = await Promise.all([lstat(fullPath), realpath(fullPath)])
    info = resolved[0]
    realPayload = resolved[1]
  } catch (cause) {
    throw new RunnerError('ARTIFACT_PAYLOAD_INVALID', 'artifact payload file is missing', {
      step: 'upload',
      cause,
    })
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new RunnerError('ARTIFACT_PAYLOAD_INVALID', 'artifact payload is not a regular file', {
      step: 'upload',
    })
  }
  if (!realPayload.startsWith(realRoot + sep)) {
    throw new RunnerError(
      'ARTIFACT_PAYLOAD_INVALID',
      'artifact payload escapes the artifact tree',
      {
        step: 'upload',
      }
    )
  }

  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  const nonBlocking = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0
  const flags = constants.O_RDONLY | noFollow | nonBlocking
  const openImpl = options.openImpl ?? ((path, openFlags) => open(path, openFlags))
  /** @type {import('node:fs/promises').FileHandle} */
  let handle
  try {
    handle = await openImpl(fullPath, flags)
  } catch (cause) {
    throw new RunnerError(
      'ARTIFACT_PAYLOAD_INVALID',
      'artifact payload is missing or is not a regular file',
      { step: 'upload', cause }
    )
  }

  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new RunnerError('ARTIFACT_PAYLOAD_INVALID', 'artifact payload is not a regular file', {
        step: 'upload',
      })
    }
    if (info.size !== expectedSize) {
      throw new RunnerError(
        'ARTIFACT_PAYLOAD_INVALID',
        'artifact payload size does not match the validated manifest',
        { step: 'upload' }
      )
    }

    const hash = createHash('sha256')
    const bytes = Buffer.alloc(expectedSize)
    const chunk = Buffer.alloc(64 * 1024)
    let total = 0
    for (;;) {
      throwIfAborted(options.signal, 'ARTIFACT_UPLOAD_CANCELED', 'upload')
      const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null)
      if (bytesRead === 0) break
      if (total + bytesRead > expectedSize || total + bytesRead > maxBytes) {
        throw new RunnerError(
          'ARTIFACT_PAYLOAD_INVALID',
          'artifact payload size does not match the validated manifest',
          { step: 'upload' }
        )
      }
      hash.update(chunk.subarray(0, bytesRead))
      chunk.copy(bytes, total, 0, bytesRead)
      total += bytesRead
    }
    if (total !== expectedSize || hash.digest('hex') !== expectedSha256) {
      throw new RunnerError(
        'ARTIFACT_PAYLOAD_INVALID',
        'artifact payload digest does not match the validated manifest',
        { step: 'upload' }
      )
    }
    return bytes
  } catch (error) {
    if (error instanceof RunnerError) throw error
    throw new RunnerError('ARTIFACT_PAYLOAD_INVALID', 'artifact payload could not be read safely', {
      step: 'upload',
      cause: error,
    })
  } finally {
    await handle.close().catch(() => {})
  }
}

const RUNTIME_MAX_STORED_BYTES = 96 * 1024 * 1024
const PLANE_ASSET_OBJECT_MAX = 8 * 1024 * 1024
const PLANE_ASSET_MANIFEST_MAX = 1024 * 1024

/** Precise probe contract identifier reported in verification metadata. */
export const REACHABILITY_CONTRACT = 'of-platform-error-marker-absence-v1'

/** Coarse probe transport failure classes reported in verification metadata. */
const PROBE_CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
])

/**
 * Internal transport failure wrapper carrying the coarse failure class. Never
 * crosses the plane boundary as an error type; the verify loop records only
 * the class string and a concise message.
 */
class ProbeTransportError extends Error {
  /**
   * @param {string} errorClass dns | connect | tls | timeout | other
   * @param {string} message concise operator-safe message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(errorClass, message, options = {}) {
    super(message, options)
    this.name = 'ProbeTransportError'
    this.probeErrorClass = errorClass
  }
}

/**
 * Classify a probe transport failure from the error/cause chain (including
 * aggregate errors) without copying verbose data. Only the class string is
 * retained: system error codes cannot carry secret material, but messages and
 * syscall detail are deliberately not enumerated here.
 *
 * @param {unknown} error thrown probe failure
 * @returns {'dns' | 'connect' | 'tls' | 'other'}
 */
export function classifyProbeTransport(error) {
  /** @type {unknown[]} */
  const queue = [error]
  for (let scanned = 0; scanned < 16 && queue.length > 0; scanned += 1) {
    const current = queue.shift()
    if (!current || typeof current !== 'object') continue
    const code = /** @type {{ code?: unknown }} */ (current).code
    if (typeof code === 'string') {
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA') return 'dns'
      if (
        code === 'EPROTO' ||
        code.includes('CERT') ||
        code.includes('TLS') ||
        code.includes('SSL')
      ) {
        return 'tls'
      }
      if (PROBE_CONNECT_CODES.has(code)) return 'connect'
    }
    const cause = /** @type {{ cause?: unknown }} */ (current).cause
    if (cause) queue.push(cause)
    const errors = /** @type {{ errors?: unknown }} */ (current).errors
    if (Array.isArray(errors)) queue.push(...errors)
  }
  return 'other'
}

/**
 * Real artifact pipeline. Validation is the trusted `of artifact verify`
 * execution; upload is exact canonical bytes to job-scoped endpoints;
 * deploy is the atomic plane activation; verification is an honest HTTPS
 * reachability probe with an explicit, documented contract.
 */
export class GitArtifactPipeline {
  /**
   * @param {{
   *   planeClient: import('./planeClient.mjs').PlaneClient,
   *   runnerId: string,
   *   ofBinary: string,
   *   processRunner: { run(command: string, args: readonly string[], options?: object): Promise<import('openflare-runner-core').ProcessResult> },
   *   verifyTimeoutMs?: number,
   *   workerBaseDomain?: string | null,
   *   probeMode?: 'public' | 'off',
   *   probeTimeoutMs?: number,
   *   probeWindowMs?: number,
   *   fetchImpl?: typeof fetch,
   *   redactor?: { redact(input: unknown): string },
   *   logger?: { info(message: string): void, warn(message: string): void, error(message: string): void },
   *   hostEnv?: Record<string, string | undefined>,
   *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
   *   statFile?: (path: string) => Promise<{ isFile(): boolean, mode: number }>,
   * }} options
   */
  constructor(options) {
    this.planeClient = options.planeClient
    this.runnerId = options.runnerId
    this.ofBinary = options.ofBinary
    this.processRunner = options.processRunner
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? 120_000
    this.workerBaseDomain = options.workerBaseDomain ?? null
    if (
      options.probeMode !== undefined &&
      options.probeMode !== 'public' &&
      options.probeMode !== 'off'
    ) {
      throw new Error('probeMode must be public or off')
    }
    this.probeMode = options.probeMode ?? 'public'
    this.probeTimeoutMs = options.probeTimeoutMs ?? 5000
    this.probeWindowMs = options.probeWindowMs ?? 60_000
    this.fetchImpl = options.fetchImpl ?? fetch
    this.redactor = options.redactor
    this.logger = options.logger
    this.hostEnv = options.hostEnv ?? {}
    this.sleep =
      options.sleep ??
      ((ms, signal) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            cleanup()
            resolve(undefined)
          }, ms)
          const onAbort = () => {
            cleanup()
            reject(
              new RunnerError('DEPLOY_VERIFY_CANCELED', 'verify aborted by the runner', {
                step: 'verify',
              })
            )
          }
          const cleanup = () => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
          }
          if (signal?.aborted) {
            onAbort()
            return
          }
          signal?.addEventListener('abort', onAbort, { once: true })
        }))
    this.statFile = options.statFile ?? stat
  }

  /**
   * Validate the trusted verifier binary identity before execution. The
   * binary path is operator-pinned runner configuration; it must resolve to
   * an executable regular file. Anything built inside the untrusted container
   * (including a same-named executable in the artifact tree) is never
   * consulted: the artifact directory is data, never a code source.
   */
  async assertVerifierBinary() {
    /** @type {{ isFile(): boolean, mode: number }} */
    let info
    try {
      info = await this.statFile(this.ofBinary)
    } catch (cause) {
      throw new RunnerError(
        'ARTIFACT_VERIFY_EXEC_FAILED',
        'trusted of binary is not present at the configured path',
        { step: 'artifact', cause }
      )
    }
    if (!info.isFile() || (info.mode & 0o111) === 0) {
      throw new RunnerError(
        'ARTIFACT_VERIFY_EXEC_FAILED',
        'trusted of binary is not an executable regular file',
        { step: 'artifact' }
      )
    }
  }

  /**
   * Execute `of artifact verify --json` with shell-free argv and a controlled
   * credential-free environment, then require the exact successful output
   * contract: exit code zero, no timeout/abort/truncation, empty stderr, and
   * stdout that is exactly one strict-shape JSON summary.
   *
   * @param {string} artifactDir
   * @param {string} homeDir
   * @param {AbortSignal | undefined} signal
   * @param {import('openflare-runner-core').RecordOutput} [recordOutput]
   * @param {import('openflare-runner-core').BuildVariable[]} [buildEnvironment]
   * @returns {Promise<import('./artifact.mjs').ArtifactVerifySummary>}
   */
  async executeVerifier(artifactDir, homeDir, signal, recordOutput, buildEnvironment = []) {
    await this.assertVerifierBinary()
    /** @type {import('openflare-runner-core').ProcessResult} */
    let result
    try {
      result = await this.processRunner.run(
        this.ofBinary,
        ['artifact', 'verify', '--json', '--', artifactDir],
        {
          env: verifierEnvironment(homeDir, this.hostEnv),
          timeoutMs: this.verifyTimeoutMs,
          maxOutputBytes: 64 * 1024,
          ...(signal ? { signal } : {}),
        }
      )
    } catch (cause) {
      if (signal?.aborted) {
        throw new RunnerError(
          'ARTIFACT_VALIDATE_CANCELED',
          'artifact validation aborted by the runner',
          {
            step: 'artifact',
            cause,
          }
        )
      }
      throw new RunnerError(
        'ARTIFACT_VERIFY_EXEC_FAILED',
        'trusted of binary could not be executed',
        { step: 'artifact', cause }
      )
    }
    await recordOutput?.('artifact', result)
    if (result.aborted) {
      throw new RunnerError(
        'ARTIFACT_VALIDATE_CANCELED',
        'artifact validation aborted by the runner',
        {
          step: 'artifact',
        }
      )
    }
    if (result.timedOut) {
      throw new RunnerError(
        'ARTIFACT_VERIFY_TIMEOUT',
        'artifact verification exceeded the configured timeout',
        { step: 'artifact' }
      )
    }
    if (result.code !== 0) {
      // The verifier reads build output, which may quote a build secret back.
      const masked = maskBuildOutput(result, buildEnvironment)
      const detail = conciseText(this.redactor?.redact(masked.stderr || masked.stdout) ?? '', 300)
      throw new RunnerError(
        'ARTIFACT_VERIFY_FAILED',
        `artifact verification failed${detail ? `: ${detail}` : ''}`,
        { step: 'artifact' }
      )
    }
    // The exact-output contract: the trusted verifier emits nothing on
    // stderr and exactly one JSON summary on stdout. Any other output shape
    // means the executed binary is not the contract this pipeline trusts.
    if (result.stderr.trim() !== '' || result.outputTruncated) {
      throw new RunnerError(
        'ARTIFACT_VERIFY_OUTPUT_INVALID',
        'of artifact verify produced unexpected output',
        { step: 'artifact' }
      )
    }
    return parseArtifactVerifySummary(result.stdout)
  }

  /**
   * Validate the built artifact tree: trusted verifier execution, strict
   * manifest parsing, exact summary↔manifest cross-binding, then trusted
   * metadata binding against the plane job (worker identity, unsupported
   * features). Source/repo/commit metadata is never consulted here — the
   * plane job is the only authority for what is being deployed.
   *
   * @param {{ job: import('openflare-runner-core').GitDeploymentJob, artifactDir: string, homeDir?: string, signal?: AbortSignal, recordOutput?: import('openflare-runner-core').RecordOutput, buildEnvironment?: import('openflare-runner-core').BuildVariable[] }} input
   * @returns {Promise<{ manifest: import('./artifact.mjs').ParsedArtifactManifest, artifactDigest: string, bundleDigest: string }>}
   */
  async validateArtifact(input) {
    const { job, artifactDir, signal } = input
    const homeDir = input.homeDir ?? artifactDir
    throwIfAborted(signal, 'ARTIFACT_VALIDATE_CANCELED', 'artifact')
    const artifactRoot = await resolveContainedArtifactRoot(artifactDir, { step: 'artifact' })
    const summary = await this.executeVerifier(
      artifactRoot,
      homeDir,
      signal,
      input.recordOutput,
      input.buildEnvironment
    )
    throwIfAborted(signal, 'ARTIFACT_VALIDATE_CANCELED', 'artifact')

    /** @type {unknown} */
    let decoded
    try {
      const manifestPath = join(artifactRoot, 'manifest.json')
      const info = await lstat(manifestPath)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new RunnerError('ARTIFACT_MANIFEST_INVALID', 'manifest.json is not a regular file', {
          step: 'artifact',
        })
      }
      if (info.size > MAX_MANIFEST_BYTES) {
        throw new RunnerError(
          'ARTIFACT_MANIFEST_INVALID',
          'manifest.json exceeds the 1 MiB format limit',
          {
            step: 'artifact',
          }
        )
      }
      const manifestBytes = await readFile(manifestPath)
      if (manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
        throw new RunnerError(
          'ARTIFACT_MANIFEST_INVALID',
          'manifest.json exceeds the 1 MiB format limit',
          {
            step: 'artifact',
          }
        )
      }
      decoded = JSON.parse(Buffer.from(manifestBytes).toString('utf8'))
    } catch (error) {
      if (error instanceof RunnerError) throw error
      throw new RunnerError('ARTIFACT_MANIFEST_INVALID', 'manifest.json is missing or not JSON', {
        step: 'artifact',
        cause: error,
      })
    }
    const manifest = parseArtifactManifest(decoded)
    assertVerifySummaryMatchesManifest(summary, manifest)

    // Trusted metadata binding: the artifact's worker identity must be the
    // plane job's worker exactly. The plane job — never repository or commit
    // metadata — is the authority for what is being deployed.
    if (manifest.workerName !== job.workerName) {
      throw new RunnerError(
        'ARTIFACT_WORKER_MISMATCH',
        'artifact worker name does not match the deployment job worker',
        { step: 'artifact' }
      )
    }
    // The plane version API does not persist version tags. A non-empty tag
    // must fail here rather than activate a version that silently loses it.
    if (manifest.workerTag !== null && manifest.workerTag !== '') {
      throw new RunnerError(
        'ARTIFACT_TAG_UNSUPPORTED',
        'artifact declares a worker tag but the plane does not persist version tags yet',
        { step: 'artifact' }
      )
    }

    return {
      manifest,
      artifactDigest: summary.artifactDigest,
      bundleDigest: summary.bundle.digest,
    }
  }

  /**
   * Resolve logical deployment references with the plane, then upload the
   * exact canonical byte sets to the job-scoped content-addressed endpoints.
   * Order is exact: resolve (no bytes staged for a deployment that cannot
   * resolve), bundle, asset objects in canonical order, then the asset
   * manifest last because the plane validates its object closure at ingress.
   * Every staged byte set is inert and garbage-collectable: nothing here can
   * activate anything.
   *
   * @param {{ job: import('openflare-runner-core').GitDeploymentJob, artifactDir: string, validated: { manifest: import('./artifact.mjs').ParsedArtifactManifest, artifactDigest: string, bundleDigest: string }, signal?: AbortSignal }} input
   * @returns {Promise<{ validated: { manifest: import('./artifact.mjs').ParsedArtifactManifest, artifactDigest: string, bundleDigest: string }, resolution: Record<string, unknown>, manifest: import('./artifact.mjs').ParsedArtifactManifest, uploads: { bundleBytes: number, assetObjects: number, assetManifestBytes: number } }>}
   */
  async uploadArtifact(input) {
    const { job, artifactDir, validated, signal } = input
    const manifest = validated.manifest
    throwIfAborted(signal, 'ARTIFACT_UPLOAD_CANCELED', 'upload')
    const artifactRoot = await resolveContainedArtifactRoot(artifactDir, { step: 'upload' })

    /** @type {{ bindings: Record<string, unknown>, queueConsumers: unknown[], tailConsumers: unknown[], streamingTailConsumers: unknown[], workflows?: unknown[], durableObjectBindings?: unknown[], durableObjectMigrations?: unknown[], hostnames?: Record<string, unknown>, flagshipApps?: unknown[] }} */
    const logical = {
      bindings: manifest.deployment.bindings,
      queueConsumers: manifest.deployment.queueConsumers,
      tailConsumers: manifest.deployment.tailConsumers,
      streamingTailConsumers: manifest.deployment.streamingTailConsumers,
    }
    const deploymentExtras = manifest.deployment
    if (deploymentExtras.workflows.length > 0) logical.workflows = deploymentExtras.workflows
    if (deploymentExtras.durableObjectBindings.length > 0) {
      logical.durableObjectBindings = deploymentExtras.durableObjectBindings
    }
    if (deploymentExtras.durableObjectMigrations.length > 0) {
      logical.durableObjectMigrations = deploymentExtras.durableObjectMigrations
    }
    if (
      deploymentExtras.hostnames.hostnames.length > 0 ||
      deploymentExtras.hostnames.routeHostnames.length > 0 ||
      deploymentExtras.hostnames.customDomains.length > 0
    ) {
      logical.hostnames = deploymentExtras.hostnames
    }
    if (deploymentExtras.flagshipApps.length > 0) {
      logical.flagshipApps = deploymentExtras.flagshipApps
    }
    /** @type {Record<string, unknown>} */
    let resolution
    try {
      resolution = await this.planeClient.resolveJobResources(
        job.deploymentId,
        this.runnerId,
        logical,
        signal
      )
    } catch (error) {
      rethrowPhaseError(error, signal, 'ARTIFACT_RESOLVE_CANCELED', 'resolve')
    }
    assertResolveResponseShape(/** @type {Record<string, unknown>} */ (resolution))

    throwIfAborted(signal, 'ARTIFACT_UPLOAD_CANCELED', 'upload')
    const bundleBytes = await readVerifiedPayload(
      artifactRoot,
      manifest.bundle.path,
      manifest.bundle.sha256,
      manifest.bundle.size,
      RUNTIME_MAX_STORED_BYTES,
      { signal }
    )
    try {
      await this.uploadOne(job.deploymentId, 'bundles', manifest.bundle.digest, bundleBytes, signal)
    } catch (error) {
      rethrowPhaseError(error, signal, 'ARTIFACT_UPLOAD_CANCELED', 'upload')
    }

    let assetObjectCount = 0
    let assetManifestBytes = 0
    if (manifest.assets !== null) {
      for (const object of manifest.assets.objects) {
        throwIfAborted(signal, 'ARTIFACT_UPLOAD_CANCELED', 'upload')
        const objectBytes = await readVerifiedPayload(
          artifactRoot,
          object.path,
          object.sha256,
          object.size,
          PLANE_ASSET_OBJECT_MAX,
          { signal }
        )
        try {
          await this.uploadOne(
            job.deploymentId,
            'assets/objects',
            object.sha256,
            objectBytes,
            signal
          )
        } catch (error) {
          rethrowPhaseError(error, signal, 'ARTIFACT_UPLOAD_CANCELED', 'upload')
        }
        assetObjectCount += 1
      }
      throwIfAborted(signal, 'ARTIFACT_UPLOAD_CANCELED', 'upload')
      const manifestPayload = await readVerifiedPayload(
        artifactRoot,
        manifest.assets.manifest.path,
        manifest.assets.manifest.sha256,
        manifest.assets.manifest.size,
        PLANE_ASSET_MANIFEST_MAX,
        { signal }
      )
      try {
        await this.uploadOne(
          job.deploymentId,
          'assets/manifests',
          manifest.assets.manifest.sha256,
          manifestPayload,
          signal
        )
      } catch (error) {
        rethrowPhaseError(error, signal, 'ARTIFACT_UPLOAD_CANCELED', 'upload')
      }
      assetManifestBytes = manifestPayload.byteLength
    }

    return {
      validated,
      resolution: /** @type {Record<string, unknown>} */ (resolution),
      manifest,
      uploads: {
        bundleBytes: bundleBytes.byteLength,
        assetObjects: assetObjectCount,
        assetManifestBytes,
      },
    }
  }

  /**
   * One content-addressed object upload with the exact digest echo checked:
   * a plane that confirms a different digest than requested is not the
   * contract, and the deployment must fail before activation.
   *
   * @param {string} jobId
   * @param {'bundles' | 'assets/objects' | 'assets/manifests'} kind
   * @param {string} digest
   * @param {Uint8Array} bytes
   * @param {AbortSignal | undefined} signal
   */
  async uploadOne(jobId, kind, digest, bytes, signal) {
    const data = await this.planeClient.uploadArtifactObject(
      jobId,
      this.runnerId,
      kind,
      digest,
      bytes,
      signal
    )
    if (data.digest !== digest) {
      throw new RunnerError(
        'ARTIFACT_UPLOAD_INVALID_RESULT',
        'plane confirmed an upload digest that does not match the request',
        { step: 'upload' }
      )
    }
  }

  /**
   * Deterministic collision-safe version id. Scoping to the exact job attempt
   * means a retrying runner can never conflict with itself, a second runner
   * executing the same attempt produces the same id (and the plane's unique
   * enforcement fences the double activation), and content-identical retries
   * still resolve to the already-created version through the plane's
   * content-keyed conflict path.
   *
   * @param {import('openflare-runner-core').GitDeploymentJob} job
   * @returns {string}
   */
  versionIdForJob(job) {
    return `gd-${job.deploymentId}-${job.attemptCount}`
  }

  /**
   * Construct the exact strict deploy body and invoke the atomic activation.
   * This method is the point of no return: after entry it deliberately does
   * NOT wire the job abort signal into the activation request, because an
   * abandoned mid-activation outcome is unknowable while a completed one can
   * be reported (and rolled back) exactly. Cancellation observed before entry
   * is still prompt — the caller checks the signal before invocation and this
   * method re-checks it before composing the request.
   *
   * @param {{ job: import('openflare-runner-core').GitDeploymentJob, uploaded: { manifest: import('./artifact.mjs').ParsedArtifactManifest, validated: { artifactDigest: string }, resolution: Record<string, unknown> }, signal?: AbortSignal }} input
   * @returns {Promise<{ versionId: string, artifactDigest: string, planeRevision: number, metadata: Record<string, unknown> }>}
   */
  async deployArtifact(input) {
    const { job, uploaded, signal } = input
    throwIfAborted(signal, 'DEPLOY_CANCELED', 'deploy')
    const manifest = uploaded.manifest
    const deployment = manifest.deployment
    const resolution = uploaded.resolution

    const resolvedBindings = /** @type {Record<string, unknown>[]} */ (resolution.bindings)
    const bindings = resolvedBindings.map((binding) => ({ ...binding }))
    if (manifest.assets !== null) {
      bindings.push({
        name: manifest.assets.binding,
        type: 'ASSETS',
        resourceId: manifest.assets.manifest.sha256,
      })
    }
    bindings.sort((a, b) => {
      const left = String(a.name)
      const right = String(b.name)
      return left < right ? -1 : left > right ? 1 : 0
    })

    /** @type {Record<string, unknown>} */
    const version = {
      versionId: this.versionIdForJob(job),
      bundleSha256: manifest.bundle.digest,
      bundleBytes: manifest.bundle.size,
      mainModule: manifest.mainModule,
      modules: manifest.modules.map((module) => ({
        name: module.name,
        type: module.type,
        size: module.size,
        sha256: module.sha256,
      })),
      compatibilityDate: manifest.compatibility.date,
      compatibilityFlags: [...manifest.compatibility.flags],
      crons: deployment.crons,
      vars: deployment.vars,
      bindings,
      queueConsumers: resolution.queueConsumers,
      tailConsumers: resolution.tailConsumers,
      streamingTailConsumers: resolution.streamingTailConsumers,
    }
    if (deployment.versionMetadata !== null) version.versionMetadata = deployment.versionMetadata
    if (deployment.observability !== null && deployment.observability !== undefined) {
      version.observability = deployment.observability
    }
    if (deployment.quotas !== null && deployment.quotas !== undefined) {
      version.quotas = deployment.quotas
    }
    if (deployment.assetsRouting !== null) version.assetsRouting = deployment.assetsRouting
    if (deployment.assetsRunWorkerFirst.length > 0) {
      version.assetsRunWorkerFirst = [...deployment.assetsRunWorkerFirst]
    }
    const durableObjectClasses =
      Array.isArray(resolution.durableObjectClasses) && resolution.durableObjectClasses.length > 0
        ? /** @type {{ className: string, enableSql: boolean }[]} */ (
            resolution.durableObjectClasses
          )
        : durableObjectClassDeclarations(deployment.durableObjectMigrations)
    if (durableObjectClasses.length > 0) {
      version.durableObjectClasses = durableObjectClasses
    }

    /** @type {Record<string, unknown>} */
    const body = {
      runnerId: this.runnerId,
      artifactDigest: uploaded.validated.artifactDigest,
      version,
      secretBindings: [...deployment.secretBindings],
    }
    const workflows =
      Array.isArray(resolution.workflows) && resolution.workflows.length > 0
        ? /** @type {Record<string, unknown>[]} */ (resolution.workflows)
        : deployment.workflows
    if (workflows.length > 0) body.workflows = workflows
    const hostnames = resolution.hostnames ?? deployment.hostnames
    if (
      hostnames &&
      typeof hostnames === 'object' &&
      ['hostnames', 'routeHostnames', 'customDomains'].some((key) => {
        const list = /** @type {Record<string, unknown>} */ (hostnames)[key]
        return Array.isArray(list) && list.length > 0
      })
    ) {
      body.hostnames = hostnames
    }
    const flagshipApps =
      Array.isArray(resolution.flagshipApps) && resolution.flagshipApps.length > 0
        ? /** @type {{ appId: string, config: string }[]} */ (resolution.flagshipApps)
        : deployment.flagshipApps
    if (flagshipApps.length > 0) body.flagshipApps = flagshipApps
    if (manifest.assets !== null) {
      body.assets = {
        manifestDigest: manifest.assets.manifest.sha256,
        objects: manifest.assets.objects.map((object) => ({
          digest: object.sha256,
          bytes: object.size,
        })),
      }
    }

    const data = await this.planeClient.deployJobArtifact(job.deploymentId, body)
    const activated = parseDeployActivationResult(data, uploaded.validated.artifactDigest)
    // Non-secret artifact provenance for the completion record. Counts and
    // digests only — never vars, binding names beyond what the plane already
    // knows, paths, or module content.
    activated.metadata.artifactFormat = 'openflare-artifact'
    activated.metadata.artifactSchemaVersion = 1
    activated.metadata.producerTool = manifest.producer.tool
    activated.metadata.producerVersion = manifest.producer.version
    activated.metadata.moduleCount = manifest.modules.length
    activated.metadata.bundleBytes = manifest.bundle.size
    activated.metadata.compatibilityDate = manifest.compatibility.date
    activated.metadata.assetObjects = manifest.assets?.objects.length ?? 0
    activated.metadata.secretBindingCount = deployment.secretBindings.length
    return activated
  }

  /**
   * Post-activation verification. Coordinates returned by the plane deploy
   * endpoint are already proof that activation+publication committed (the
   * plane transaction is the authority); what remains is reachability of the
   * worker over the managed ingress.
   *
   * Reachability contract (of-platform-error-marker-absence-v1):
   * the probe is an HTTPS GET to `https://<workerName>.<workerBaseDomain>/`.
   * Success requires a completed TLS+HTTP exchange whose response carries
   * neither `x-of-error` nor `x-of-route-error`. Those markers are authored
   * exclusively by the platform (the of ingress strips every inbound and
   * worker-supplied `x-of-*` header and emits `x-of-error` itself on every
   * platform failure path), so their presence is definitive proof the request
   * never reached serving worker code, while their absence means the request
   * was not platform-rejected — including user-code 4xx/5xx responses, which
   * still prove the deployed bundle executed.
   *
   * Documented limitations of this contract:
   *  - It cannot distinguish the newly activated version from a previously
   *    serving one: non-preview worker responses carry no version marker.
   *  - A response synthesized by non-of intermediate infrastructure (edge
   *    default backends, captive DNS) would also lack the markers. In the
   *    supported topology the worker base domain routes exclusively to the
   *    of fabric, so this residual ambiguity is accepted and recorded.
   *  - Narrow residual gap: for ASSETS_FIRST routes the in-workerd facade
   *    router can synthesize a fail-closed 503 (route-index corruption or
   *    unavailability) whose client-visible response carries no platform
   *    marker, which the probe cannot distinguish from a user-code 503.
   *    The route index is derived from the exact asset manifest validated
   *    and uploaded in this same pipeline, so reaching that path requires
   *    internal corruption rather than a deployment mistake.
   *  - Cells apply publications asynchronously; the probe therefore retries
   *    inside the configured window before failing.
   *
   * When no worker base domain is configured the probe cannot exist at all;
   * the result says so explicitly instead of fabricating a success. When the
   * operator has deliberately disabled the probe (`off` — the documented
   * escape hatch for NAT/hairpin-restricted hosts where the public probe can
   * never succeed), the result says that just as explicitly; neither record
   * ever claims reachability.
   *
   * @param {{ job: import('openflare-runner-core').GitDeploymentJob, deployed: { versionId: string, artifactDigest: string, planeRevision: number }, signal?: AbortSignal }} input
   * @returns {Promise<Record<string, unknown>>}
   */
  async verifyDeployment(input) {
    const { job, deployed, signal } = input
    if (this.probeMode === 'off') {
      return {
        contract: REACHABILITY_CONTRACT,
        probe: 'disabled',
        reachable: null,
        detail:
          'reachability probe disabled by operator configuration; only plane activation coordinates were confirmed',
        versionId: deployed.versionId,
      }
    }
    if (this.workerBaseDomain === null) {
      return {
        contract: REACHABILITY_CONTRACT,
        probe: 'not-configured',
        reachable: null,
        detail:
          'worker base domain is not configured; only plane activation coordinates were confirmed',
        versionId: deployed.versionId,
      }
    }
    const workerName = job.workerName
    if (typeof workerName !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName)) {
      throw new RunnerError(
        'DEPLOY_VERIFY_INPUT_INVALID',
        'job worker name cannot form a managed hostname label',
        { step: 'verify', metadata: { deploymentActivated: true } }
      )
    }
    const hostname = `${workerName}.${this.workerBaseDomain}`
    const url = `https://${hostname}/`
    const deadline = Date.now() + this.probeWindowMs
    let attempts = 0
    /** @type {number | null} */
    let lastStatus
    /** @type {string | null} */
    let lastMarker = null
    /** @type {string | null} */
    let lastError
    /** @type {string | null} */
    let lastErrorClass

    for (;;) {
      throwIfAborted(signal, 'DEPLOY_VERIFY_CANCELED', 'verify')
      attempts += 1
      try {
        const outcome = await this.probeOnce(url, signal)
        lastStatus = outcome.status
        lastError = null
        lastErrorClass = null
        if (outcome.platformError === null) {
          return {
            contract: REACHABILITY_CONTRACT,
            probe: 'reachable',
            reachable: true,
            hostname,
            httpStatus: outcome.status,
            attempts,
            versionId: deployed.versionId,
          }
        }
        lastMarker = outcome.platformError
      } catch (error) {
        if (signal?.aborted) {
          throw new RunnerError('DEPLOY_VERIFY_CANCELED', 'verify aborted by the runner', {
            step: 'verify',
            cause: error,
          })
        }
        lastStatus = null
        lastErrorClass = error instanceof ProbeTransportError ? error.probeErrorClass : 'other'
        lastError = error instanceof Error ? conciseText(error.message, 200) : 'probe failed'
      }
      if (Date.now() >= deadline) break
      await this.sleep(Math.min(1000, Math.max(0, deadline - Date.now())), signal)
    }

    throw new RunnerError(
      'DEPLOY_VERIFICATION_FAILED',
      `deployed worker is not reachable at its managed hostname within the probe window`,
      {
        step: 'verify',
        metadata: {
          contract: REACHABILITY_CONTRACT,
          deploymentActivated: true,
          versionId: deployed.versionId,
          artifactDigest: deployed.artifactDigest,
          planeRevision: deployed.planeRevision,
          hostname,
          attempts,
          ...(lastStatus !== null ? { httpStatus: lastStatus } : {}),
          ...(lastMarker !== null ? { platformError: lastMarker } : {}),
          ...(lastError !== null ? { probeError: lastError } : {}),
          ...(lastErrorClass !== null ? { probeErrorClass: lastErrorClass } : {}),
        },
      }
    )
  }

  /**
   * Single probe attempt with the per-attempt timeout composed with the job
   * abort signal. Only the headers are consumed; the body is irrelevant to
   * the contract and the response is cancelled immediately.
   *
   * @param {string} url
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<{ status: number, platformError: string | null }>}
   */
  async probeOnce(url, signal) {
    const controller = new AbortController()
    let externallyAborted = false
    let timedOut = false
    const onExternalAbort = () => {
      externallyAborted = true
      controller.abort()
    }
    if (signal?.aborted) {
      externallyAborted = true
      controller.abort()
    } else {
      signal?.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.probeTimeoutMs)
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': 'openflare-git-runner-verify',
          accept: '*/*',
        },
      })
      // Only the header contract matters; never buffer user content.
      response.body?.cancel().catch(() => {})
      const errorMarker = response.headers.get('x-of-error')
      const routeMarker = response.headers.get('x-of-route-error')
      return {
        status: response.status,
        platformError:
          errorMarker !== null
            ? conciseText(errorMarker, 100)
            : routeMarker !== null
              ? `route:${conciseText(routeMarker, 100)}`
              : null,
      }
    } catch (error) {
      if (externallyAborted || signal?.aborted) {
        throw new RunnerError('DEPLOY_VERIFY_CANCELED', 'verify aborted by the runner', {
          step: 'verify',
          cause: error,
        })
      }
      // Transport failures are rethrown with a coarse class so verification
      // metadata can distinguish dns/connect/tls/timeout evidence without
      // copying verbose syscall detail. The runner's own per-attempt deadline
      // is the timeout class; everything else derives from error codes.
      const detail = timedOut
        ? 'probe attempt exceeded the per-attempt timeout'
        : error instanceof Error
          ? conciseText(error.message, 200)
          : 'probe failed'
      throw new ProbeTransportError(timedOut ? 'timeout' : classifyProbeTransport(error), detail, {
        cause: error,
      })
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onExternalAbort)
    }
  }
}

/**
 * Minimal envelope validation for the resolve response. Contents are copied
 * verbatim into the deploy body by contract; the arrays must exist and be
 * arrays, nothing more — over-validating here would fork the plane's own
 * admission rules into a second place.
 *
 * @param {Record<string, unknown>} data decoded resolve data object
 */
export function assertResolveResponseShape(data) {
  const invalid = () =>
    new RunnerError(
      'ARTIFACT_RESOLVE_INVALID_RESULT',
      'plane resource resolution returned an invalid result shape',
      { step: 'resolve' }
    )
  for (const key of ['bindings', 'queueConsumers', 'tailConsumers', 'streamingTailConsumers']) {
    if (!Array.isArray(data[key])) throw invalid()
  }
  for (const binding of /** @type {unknown[]} */ (data.bindings)) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) throw invalid()
    const record = /** @type {Record<string, unknown>} */ (binding)
    if (typeof record.name !== 'string' || typeof record.type !== 'string') throw invalid()
  }
  for (const key of ['workflows', 'durableObjectClasses', 'flagshipApps']) {
    if (data[key] === undefined) continue
    if (!Array.isArray(data[key])) throw invalid()
    for (const entry of /** @type {unknown[]} */ (data[key])) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid()
    }
  }
  if (data.hostnames !== undefined && data.hostnames !== null) {
    if (typeof data.hostnames !== 'object' || Array.isArray(data.hostnames)) throw invalid()
    const hostnames = /** @type {Record<string, unknown>} */ (data.hostnames)
    for (const key of ['hostnames', 'routeHostnames', 'customDomains']) {
      if (!Array.isArray(hostnames[key])) throw invalid()
    }
  }
}

/**
 * Parse the activation coordinates out of the plane deploy response. The
 * artifact digest echo must match the attested digest exactly; the versionId
 * may legitimately differ from the requested one when the plane's
 * content-keyed conflict path reused an existing identical version.
 *
 * @param {Record<string, unknown>} data decoded deploy data object
 * @param {string} expectedArtifactDigest attested digest sent in the request
 * @returns {{ versionId: string, artifactDigest: string, planeRevision: number, metadata: Record<string, unknown> }}
 */
export function parseDeployActivationResult(data, expectedArtifactDigest) {
  const invalid = () =>
    new RunnerError(
      'ARTIFACT_DEPLOY_INVALID_RESULT',
      'plane deploy returned invalid activation coordinates',
      { step: 'deploy' }
    )
  if (
    typeof data.versionId !== 'string' ||
    data.versionId.length === 0 ||
    data.versionId.length > 128 ||
    data.artifactDigest !== expectedArtifactDigest ||
    !Number.isSafeInteger(data.planeRevision) ||
    /** @type {number} */ (data.planeRevision) < 1
  ) {
    throw invalid()
  }
  return {
    versionId: data.versionId,
    artifactDigest: /** @type {string} */ (data.artifactDigest),
    planeRevision: /** @type {number} */ (data.planeRevision),
    metadata: {
      planeVersionCreated: data.created === true,
    },
  }
}
