/**
 * Small redacting logger interface. Messages are pre-composed concise text;
 * secret values are never passed as printf-style variadic data.
 *
 * @param {{ redact(input: unknown): string }} redactor
 */
export function createConsoleLogger(redactor) {
  return {
    /** @param {string} message */
    info(message) {
      console.log(`[openflare-git-runner] ${redactor.redact(message)}`)
    },
    /** @param {string} message */
    warn(message) {
      console.warn(`[openflare-git-runner] ${redactor.redact(message)}`)
    },
    /** @param {string} message */
    error(message) {
      console.error(`[openflare-git-runner] ${redactor.redact(message)}`)
    },
  }
}
