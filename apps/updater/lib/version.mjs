import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isVersionInChannel } from './semver.mjs'
import { readEnvValue } from './envFile.mjs'

export function composeDefaultImageTag(composeText) {
  const match = /OPENFLARE_IMAGE_TAG:-([^}\s]+)/.exec(composeText)
  return match?.[1] ?? null
}

/** Detect the version Compose will resolve on the host checkout. The explicit
 *  authoritative env file wins because it is Compose's interpolation input;
 *  otherwise the compose file's release-tagged default is the deployment
 *  version. */
export async function detectConfiguredVersion(
  repoDir,
  composeFile = 'docker-compose.all-in-one.yml',
  envFile,
  channel = 'stable'
) {
  if (!envFile) throw new Error('detectConfiguredVersion requires the explicit env file')
  const composePath = join(repoDir, composeFile)
  const [envText, composeText] = await Promise.all([
    readFile(envFile, 'utf8').catch((error) => {
      if (error?.code === 'ENOENT') return ''
      throw error
    }),
    readFile(composePath, 'utf8'),
  ])
  const envTag = readEnvValue(envText, 'OPENFLARE_IMAGE_TAG')
  const composeTag = composeDefaultImageTag(composeText)
  const version = envTag ?? composeTag
  return {
    version,
    source: envTag ? 'env' : composeTag ? 'compose-default' : 'none',
    valid: version ? isVersionInChannel(version, channel) : false,
  }
}
