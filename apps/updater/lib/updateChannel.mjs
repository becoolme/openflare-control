import { readEnvValue } from './envFile.mjs'

export const UPDATE_CHANNELS = Object.freeze(['stable', 'rc'])

export function normalizeUpdateChannel(value) {
  return UPDATE_CHANNELS.includes(value) ? value : null
}

/** Resolve the operator-selected discovery channel from the authoritative
 *  deployment env file. Absent/empty means stable: rc discovery is never the
 *  implicit upgrade of an existing stable installation. */
export function updateChannelFromEnvText(envText) {
  const configured = readEnvValue(envText, 'OPENFLARE_UPDATE_CHANNEL')
  if (configured === null || configured === '') {
    return { channel: 'stable', configured: null, source: 'default' }
  }
  const channel = normalizeUpdateChannel(configured)
  if (!channel) {
    throw new Error(`OPENFLARE_UPDATE_CHANNEL must be stable or rc, got ${configured}`)
  }
  return { channel, configured, source: 'env' }
}
