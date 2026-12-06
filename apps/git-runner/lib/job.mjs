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
 * @property {string} installationId
 * @property {string} teamId
 * @property {string} cellId
 * @property {string} workerId
 * @property {string} workerName
 * @property {string} repositoryOwner
 * @property {string} repositoryName
 * @property {string} repository
 * @property {string} branch
 * @property {string} ref
 * @property {string} commitSha
 * @property {string} rootDirectory
 * @property {string | null} installCommand
 * @property {string | null} buildCommand
 * @property {string} status
 * @property {string | null} runnerId
 * @property {number} attemptCount
 */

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
  return value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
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
    'installationId',
    'teamId',
    'cellId',
    'workerId',
    'workerName',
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
  // Provider-specific owner/name/credential-reference shapes are checked by
  // the provider registry (`GitProviderRegistry.forJob`) before any use.
  if (job.provider !== undefined && !isValidGitProviderId(job.provider)) throw invalid()
  const provider = job.provider ?? 'github'
  if (provider === 'github') {
    if (!/^[0-9]{1,39}$/.test(/** @type {string} */ (job.installationId))) throw invalid()
    if (
      !isValidGitHubOwner(job.repositoryOwner) ||
      !isValidGitHubRepositoryName(job.repositoryName)
    ) {
      throw invalid()
    }
  }
  if (job.repository !== `${job.repositoryOwner}/${job.repositoryName}`) throw invalid()
  if (!isValidCommitSha(job.commitSha) || !isValidRootDirectory(job.rootDirectory)) throw invalid()
  if (job.status !== 'CLONING') throw invalid()
  if (!validCommand(job.installCommand) || !validCommand(job.buildCommand)) throw invalid()
  if (job.runnerId !== null && typeof job.runnerId !== 'string') throw invalid()
  if (!Number.isSafeInteger(job.attemptCount) || /** @type {number} */ (job.attemptCount) < 1) {
    throw invalid()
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
