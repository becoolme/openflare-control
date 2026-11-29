import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isStableVersion } from './semver.mjs'
import { readEnvValue } from './envFile.mjs'

export function composeDefaultImageTag(composeText) {
  const match = /OPENFLARE_IMAGE_TAG:-([^}\s]+)/.exec(composeText)
  return match?.[1] ?? null
}

/** Detect the version Compose will resolve on the host checkout. `.env` wins
 *  because it is Compose's interpolation input; otherwise the compose file's
 *  release-tagged default is the deployment version. */
export async function detectConfiguredVersion(
  repoDir,
  composeFile = 'docker-compose.all-in-one.yml'
) {
  const envPath = join(repoDir, '.env')
  const composePath = join(repoDir, composeFile)
  const [envText, composeText] = await Promise.all([
    readFile(envPath, 'utf8').catch((error) => {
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
    valid: version ? isStableVersion(version) : false,
  }
}
