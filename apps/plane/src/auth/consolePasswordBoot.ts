import { consolePasswordProblem } from './passwordPolicy.js'

export const CONSOLE_AUTH_PASSWORD_MIN_LENGTH = 16

/** Why the legacy console password is refused at plane boot, or null when the
 * target plane accepts it. The updater executes this exact compiled function
 * from the target image before an all-in-one upgrade mutates the deployment;
 * keep its module path and export stable. */
export function consolePasswordBootProblem(password: string): string | null {
  if (password.length < CONSOLE_AUTH_PASSWORD_MIN_LENGTH) {
    return `must be at least ${CONSOLE_AUTH_PASSWORD_MIN_LENGTH} characters`
  }
  const problem = consolePasswordProblem(password)
  return problem ? `is too weak: ${problem}` : null
}
