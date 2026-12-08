// Exact-match secret scrubbing for persisted updater failures. Child-process
// errors embed the full argv and captured output, so nothing upstream proves a
// failing command can never echo a credential. Every secret-shaped env-file
// value is redacted before a message reaches the job log or job record.

import { readFileSync } from 'node:fs'

const SECRET_KEY_PATTERN = /TOKEN|SECRET|PASSWORD|PRIVATE_KEY/

/**
 * Collect the exact values of secret-shaped keys from the deployment env file.
 * Values shorter than eight characters are ignored so a normal log line is
 * never rewritten. An unreadable env file simply yields no needles.
 *
 * @param {string} envFile
 * @returns {string[]}
 */
export function envSecretValues(envFile) {
  /** @type {string[]} */
  const values = []
  try {
    const text = readFileSync(envFile, 'utf8')
    for (const line of text.split('\n')) {
      const match = /^(?:export[ \t]+)?([A-Z0-9_]+)[ \t]*=(.*)$/.exec(line)
      if (!match) continue
      if (!SECRET_KEY_PATTERN.test(match[1])) continue
      const value = match[2].trim().replace(/^['"]|['"]$/g, '')
      if (value.length >= 8) values.push(value)
    }
  } catch {
    // unreadable env file: redaction simply has no needles
  }
  return values
}

/**
 * Build a redactor for one deployment's env-file secrets. Needles are read
 * lazily and cached, matching the updater's per-job lifetime.
 *
 * @param {string} envFile
 * @returns {(message: string) => string}
 */
export function createEnvSecretRedactor(envFile) {
  /** @type {string[] | null} */
  let needles = null
  return (message) => {
    if (needles === null) needles = envSecretValues(envFile)
    let out = message
    for (const needle of needles) {
      out = out.split(needle).join('[redacted]')
    }
    return out
  }
}
