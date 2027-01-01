import { readFileSync } from 'node:fs'

/**
 * File-first secret resolution. `<NAME>_FILE` wins for Docker Compose secrets
 * and systemd credentials; `<NAME>` remains a development fallback. A present
 * but unreadable/empty file fails closed rather than silently falling back.
 *
 * @param {string} name environment variable base name
 * @param {{ env?: Record<string, string | undefined>, readFile?: (path: string) => string }} [options]
 * @returns {string | undefined}
 */
export function envSecret(name, options = {}) {
  const env = options.env ?? process.env
  const readFile = options.readFile ?? ((path) => readFileSync(path, 'utf8'))
  const file = env[`${name}_FILE`]
  if (file !== undefined && file !== '') {
    let raw
    try {
      raw = readFile(file)
    } catch {
      throw new Error(`${name}_FILE is unreadable: ${file}`)
    }
    const value = raw.trim()
    if (!value) throw new Error(`${name}_FILE is empty`)
    return value
  }
  const value = env[name]
  return value === undefined || value === '' ? undefined : value
}

/**
 * @param {string} name environment variable base name
 * @param {{ env?: Record<string, string | undefined>, readFile?: (path: string) => string }} [options]
 * @returns {string}
 */
export function requireEnvSecret(name, options = {}) {
  const value = envSecret(name, options)
  if (!value) throw new Error(`${name} is required`)
  return value
}
