import { dirname, isAbsolute, resolve } from 'node:path'
import { readEnvValue } from './envFile.mjs'

export const DEFAULT_OFCTL_PATH = '/usr/local/bin/ofctl'

/** The host CLI to replace after a successful upgrade. Only an absolute path
 *  ending in the expected asset name is accepted: the value becomes a Docker
 *  bind-mount source and a write target, so a relative or arbitrary path is
 *  refused instead of being guessed at. */
export function resolveOfctlPath(envText) {
  const configured = readEnvValue(envText, 'OPENFLARE_OFCTL_PATH') ?? DEFAULT_OFCTL_PATH
  if (!isAbsolute(configured)) {
    return { error: `OPENFLARE_OFCTL_PATH must be absolute, got ${configured}` }
  }
  if (/[:\n\r\0]/.test(configured)) {
    return { error: 'OPENFLARE_OFCTL_PATH must not contain colons or control characters' }
  }
  if (resolve(configured) !== configured) {
    return { error: `OPENFLARE_OFCTL_PATH must be a normalized absolute path, got ${configured}` }
  }
  const base = configured.slice(configured.lastIndexOf('/') + 1)
  const directory = dirname(configured)
  if (base !== 'ofctl') {
    return { error: `OPENFLARE_OFCTL_PATH must end in /ofctl, got ${configured}` }
  }
  if (directory === '/' || directory === '.') {
    return { error: 'OPENFLARE_OFCTL_PATH must have a dedicated parent directory' }
  }
  return { path: configured, directory, name: base }
}
