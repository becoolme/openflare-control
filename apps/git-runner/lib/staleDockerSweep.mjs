import { validRunnerId } from './runnerId.mjs'

/**
 * @param {string} runnerId
 * @returns {string[]}
 */
export function gitBuildResourceFilters(runnerId) {
  if (!validRunnerId(runnerId)) throw new Error('runner id is invalid')
  return [
    '--filter',
    'label=openflare.component=git-build',
    '--filter',
    `label=openflare.runner=${runnerId}`,
  ]
}

/**
 * @param {{ processRunner: { run(command: string, args: readonly string[], options?: object): Promise<import('openflare-runner-core').ProcessResult> }, dockerBinary: string, runnerId: string }} input
 * @returns {Promise<void>}
 */
export async function sweepStaleGitBuildResources({ processRunner, dockerBinary, runnerId }) {
  const filters = gitBuildResourceFilters(runnerId)
  /** @param {string} stdout @returns {string[]} */
  const ids = (stdout) =>
    stdout
      .split('\n')
      .map((/** @type {string} */ value) => value.trim())
      .filter(Boolean)

  const containers = await processRunner.run(dockerBinary, ['ps', '-aq', ...filters])
  for (const id of ids(containers.stdout)) {
    await processRunner.run(dockerBinary, ['rm', '--force', id]).catch(() => {})
  }

  const networks = await processRunner.run(dockerBinary, ['network', 'ls', '-q', ...filters])
  for (const id of ids(networks.stdout)) {
    await processRunner.run(dockerBinary, ['network', 'rm', id]).catch(() => {})
  }

  const volumes = await processRunner.run(dockerBinary, ['volume', 'ls', '-q', ...filters])
  for (const id of ids(volumes.stdout)) {
    await processRunner.run(dockerBinary, ['volume', 'rm', '--force', id]).catch(() => {})
  }
}
