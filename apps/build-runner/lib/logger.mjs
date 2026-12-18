/**
 * Small redacting logger. Messages are composed as plain text; secret values
 * are never passed as variadic arguments.
 *
 * @param {{ redact(input: unknown): string }} redactor
 */
export function createConsoleLogger(redactor) {
  return {
    /** @param {string} message */
    info(message) {
      console.log(`[openflare-build-runner] ${redactor.redact(message)}`)
    },
    /** @param {string} message */
    warn(message) {
      console.warn(`[openflare-build-runner] ${redactor.redact(message)}`)
    },
    /** @param {string} message */
    error(message) {
      console.error(`[openflare-build-runner] ${redactor.redact(message)}`)
    },
  }
}
