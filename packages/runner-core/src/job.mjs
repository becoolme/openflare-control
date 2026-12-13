import { RunnerError } from './errors.mjs'
import { hasControlCharacters } from './text.mjs'

/**
 * @typedef {{ name: string, value: string, secret: boolean }} BuildVariable
 */

/**
 * @typedef {object} GitDeploymentJob
 * @property {BuildVariable[]} [buildEnvironment]
 * @property {string} [provider] git provider id; absent means the legacy GitHub shape
 * @property {string} deploymentId
 * @property {string | null} installationId GitHub App installation (GitHub jobs only)
 * @property {string | null} [connectionId] forge connection (GitLab/Gitea jobs only)
 * @property {GitJobConnection} [connection] forge access handed out with the claim
 * @property {string} teamId
 * @property {string} cellId
 * @property {'worker'|'app'} [targetType] absent means a worker artifact deployment
 * @property {string | null} workerId
 * @property {string | null} workerName
 * @property {string | null} [containerId]
 * @property {string | null} [containerName]
 * @property {string} repositoryOwner
 * @property {string} repositoryName
 * @property {string} repository
 * @property {string} branch
 * @property {string} ref
 * @property {string} commitSha
 * @property {string} rootDirectory
 * @property {string | null} installCommand
 * @property {string | null} buildCommand
 * @property {string} [strategy]
 * @property {string | null} [dockerfilePath]
 * @property {string | null} [buildTarget]
 * @property {Record<string, string>} [buildArgs]
 * @property {Record<string, unknown>} [overrides]
 * @property {string} status
 * @property {string | null} runnerId
 * @property {number} attemptCount
 */

/**
 * Forge access the plane attaches to a claimed GitLab/Gitea job. The token is
 * memory-only and registered with the redactor before any command runs.
 *
 * @typedef {object} GitJobConnection
 * @property {string} connectionId
 * @property {string} baseUrl normalized https base URL, no trailing slash
 * @property {string} token
 * @property {string | null} tokenUsername
 */

export const CONNECTION_GIT_PROVIDERS = Object.freeze(['gitlab', 'gitea'])

/**
 * A forge base URL as the plane stores it: https, no credentials, query,
 * fragment or trailing slash, and already in canonical form.
 *
 * @param {unknown} value
 */
export function isValidForgeBaseUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^[!-~]+$/.test(value)) return false
  if (value.endsWith('/') || value.includes('@') || value.includes('\\')) return false
  let url
  try {
    url = new URL(`${value}/`)
  } catch {
    return false
  }
  return (
    url.protocol === 'https:' &&
    url.hostname !== '' &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '' &&
    url.href === `${value}/`
  )
}

/**
 * @param {unknown} value
 * @param {string} connectionId
 */
function validJobConnection(value, connectionId) {
  const connection = record(value)
  return (
    connection !== null &&
    connection.connectionId === connectionId &&
    isValidForgeBaseUrl(connection.baseUrl) &&
    typeof connection.token === 'string' &&
    /^[!-~]{10,512}$/.test(connection.token) &&
    (connection.tokenUsername === null ||
      (typeof connection.tokenUsername === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(connection.tokenUsername)))
  )
}

/** @param {unknown} value */
export function isValidGitHubOwner(value) {
  return (
    typeof value === 'string' &&
    value.length <= 39 &&
    /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(value) &&
    !value.endsWith('-')
  )
}

/** @param {unknown} value */
export function isValidGitHubRepositoryName(value) {
  return (
    typeof value === 'string' &&
    value.length <= 100 &&
    /^[A-Za-z0-9._-]+$/.test(value) &&
    value !== '.' &&
    value !== '..'
  )
}

/** @param {unknown} value */
export function isValidGitProviderId(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{1,31}$/.test(value)
}

/** @param {unknown} value */
export function isValidCommitSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}

/**
 * Deepest accepted root directory. Every segment costs the source provider
 * one API call when a preview or clone walks the tree, so the depth must be
 * bounded independently of the 1024-character length — `a/a/a/...` otherwise
 * spends hundreds of provider calls on a single request.
 */
export const MAX_ROOT_DIRECTORY_DEPTH = 16

/** @param {unknown} value */
export function isValidRootDirectory(value) {
  if (value === '.') return true
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 1024 ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    hasControlCharacters(value)
  ) {
    return false
  }
  const parts = value.split('/')
  return (
    parts.length <= MAX_ROOT_DIRECTORY_DEPTH &&
    parts.every((part) => part.length > 0 && part !== '.' && part !== '..')
  )
}

/** @param {unknown} value */
function validCommand(value) {
  return (
    value === null || (typeof value === 'string' && value.length <= 1024 && !value.includes('\0'))
  )
}

/** @param {unknown} value */
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null
}

/**
 * Validate the trusted-plane job shape before using any field in a command or
 * path. The plane is trusted, but validation keeps a schema regression from
 * becoming shell/path confusion in the runner.
 *
 * @param {unknown} input decoded plane job DTO
 * @returns {GitDeploymentJob}
 */
export function validateGitDeploymentJob(input) {
  const job = record(input)
  const invalid = () =>
    new RunnerError('PLANE_JOB_INVALID', 'claimed deployment job has an invalid shape', {
      step: 'claim',
    })
  if (!job) throw invalid()
  const requiredStrings = [
    'deploymentId',
    'teamId',
    'cellId',
    'repositoryOwner',
    'repositoryName',
    'repository',
    'branch',
    'ref',
    'commitSha',
    'rootDirectory',
    'status',
  ]
  for (const key of requiredStrings) {
    if (typeof job[key] !== 'string' || job[key] === '') throw invalid()
  }
  if (!/^[a-z0-9]{26}$/.test(/** @type {string} */ (job.deploymentId))) throw invalid()
  const targetType = job.targetType ?? 'worker'
  if (targetType === 'worker') {
    // Worker jobs never carry container coordinates. A plane that predates app
    // targets omits both keys, so absent and null are the same absence; a
    // worker job that actually names a container is a mixed target and fails.
    if (
      typeof job.workerId !== 'string' ||
      job.workerId === '' ||
      typeof job.workerName !== 'string' ||
      job.workerName === '' ||
      (job.containerId !== undefined && job.containerId !== null) ||
      (job.containerName !== undefined && job.containerName !== null)
    ) {
      throw invalid()
    }
  } else if (targetType === 'app') {
    if (
      typeof job.containerId !== 'string' ||
      job.containerId === '' ||
      typeof job.containerName !== 'string' ||
      job.containerName === '' ||
      job.workerId !== null ||
      job.workerName !== null ||
      typeof job.dockerfilePath !== 'string' ||
      !isValidRootDirectory(job.dockerfilePath) ||
      job.dockerfilePath === '.' ||
      job.dockerfilePath.endsWith('/') ||
      (job.strategy !== undefined &&
        !['auto', 'dockerfile', 'generated'].includes(/** @type {string} */ (job.strategy)))
    ) {
      throw invalid()
    }
  } else {
    throw invalid()
  }
  // Provider-specific owner/name/credential-reference shapes are checked by
  // the provider registry (`GitProviderRegistry.forJob`) before any use.
  if (job.provider !== undefined && !isValidGitProviderId(job.provider)) throw invalid()
  const provider = job.provider ?? 'github'
  if (provider === 'github') {
    if (typeof job.installationId !== 'string' || !/^[0-9]{1,39}$/.test(job.installationId)) {
      throw invalid()
    }
    if (job.connectionId !== undefined && job.connectionId !== null) throw invalid()
    if (
      !isValidGitHubOwner(job.repositoryOwner) ||
      !isValidGitHubRepositoryName(job.repositoryName)
    ) {
      throw invalid()
    }
  } else if (CONNECTION_GIT_PROVIDERS.includes(/** @type {string} */ (provider))) {
    // Forge jobs are scoped by a connection and carry its access; a GitHub
    // installation id on them would mean the plane mixed scopes.
    if (job.installationId !== null && job.installationId !== undefined) throw invalid()
    if (typeof job.connectionId !== 'string' || !/^gc[a-z0-9]{24}$/.test(job.connectionId)) {
      throw invalid()
    }
    if (!validJobConnection(job.connection, job.connectionId)) throw invalid()
  }
  if (job.repository !== `${job.repositoryOwner}/${job.repositoryName}`) throw invalid()
  if (!isValidCommitSha(job.commitSha) || !isValidRootDirectory(job.rootDirectory)) throw invalid()
  if (job.status !== 'CLONING') throw invalid()
  if (!validCommand(job.installCommand) || !validCommand(job.buildCommand)) throw invalid()
  if (job.runnerId !== null && typeof job.runnerId !== 'string') throw invalid()
  if (!Number.isSafeInteger(job.attemptCount) || /** @type {number} */ (job.attemptCount) < 1) {
    throw invalid()
  }
  if (targetType === 'app') {
    if (job.buildTarget !== null && job.buildTarget !== undefined) {
      if (typeof job.buildTarget !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(job.buildTarget)) {
        throw invalid()
      }
    }
    const buildArgs = record(job.buildArgs ?? {})
    if (!buildArgs) throw invalid()
    for (const [key, value] of Object.entries(buildArgs)) {
      if (
        !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) ||
        typeof value !== 'string' ||
        value.length > 4096
      ) {
        throw invalid()
      }
    }
    if (job.overrides !== undefined && record(job.overrides) === null) throw invalid()
  }
  return /** @type {GitDeploymentJob} */ (job)
}

/**
 * Validate the completion references returned by the artifact/deploy boundary.
 *
 * @param {unknown} input boundary result
 * @returns {{ versionId: string, artifactDigest: string, planeRevision: number, metadata?: Record<string, unknown>, verification?: unknown }}
 */
export function validateArtifactDeploymentResult(input) {
  const value = record(input)
  if (
    !value ||
    typeof value.versionId !== 'string' ||
    value.versionId.length === 0 ||
    value.versionId.length > 128 ||
    typeof value.artifactDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.artifactDigest) ||
    !Number.isSafeInteger(value.planeRevision) ||
    /** @type {number} */ (value.planeRevision) < 1
  ) {
    throw new RunnerError(
      'ARTIFACT_DEPLOY_INVALID_RESULT',
      'artifact deploy boundary returned invalid completion references',
      { step: 'deploy' }
    )
  }
  return /** @type {{ versionId: string, artifactDigest: string, planeRevision: number, metadata?: Record<string, unknown>, verification?: unknown }} */ (
    value
  )
}
