import { lstat, realpath } from 'node:fs/promises'
import { dirname, sep } from 'node:path'
import { RunnerError } from 'openflare-runner-core'

/**
 * @param {string} path filesystem path to inspect
 * @param {string} subject operator-safe subject for the error message
 * @param {string} step runner phase owning the rejection
 */
async function assertRealDirectory(path, subject, step) {
  /** @type {{ isDirectory(): boolean, isSymbolicLink(): boolean }} */
  let info
  try {
    info = /** @type {never} */ (await lstat(path))
  } catch (cause) {
    throw new RunnerError('ARTIFACT_ROOT_INVALID', `${subject} is missing`, { step, cause })
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new RunnerError('ARTIFACT_ROOT_INVALID', `${subject} is not a real directory`, { step })
  }
}

/**
 * Resolve an artifact root and prove that it is a real directory strictly
 * beneath its job-owned containing directory. Both leaf directories are
 * inspected without following symlinks before comparing canonical paths.
 *
 * @param {string} artifactDir artifact root to resolve
 * @param {{ boundaryDir?: string, step?: string }} [options]
 * @returns {Promise<string>} canonical artifact root path
 */
export async function resolveContainedArtifactRoot(artifactDir, options = {}) {
  const boundaryDir = options.boundaryDir ?? dirname(artifactDir)
  const step = options.step ?? 'artifact'
  await assertRealDirectory(boundaryDir, 'artifact workspace', step)
  await assertRealDirectory(artifactDir, 'artifact directory', step)

  /** @type {[string, string]} */
  let realRootPair
  try {
    realRootPair = await Promise.all([realpath(artifactDir), realpath(boundaryDir)])
  } catch (cause) {
    throw new RunnerError('ARTIFACT_ROOT_INVALID', 'artifact directory could not be resolved', {
      step,
      cause,
    })
  }
  const [realRoot, realBoundary] = realRootPair
  const boundaryPrefix = realBoundary === sep ? realBoundary : realBoundary + sep
  if (!realRoot.startsWith(boundaryPrefix)) {
    throw new RunnerError('ARTIFACT_ROOT_INVALID', 'artifact directory escapes its job workspace', {
      step,
    })
  }
  return realRoot
}
