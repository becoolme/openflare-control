import { passwordWeakness, passwordWeaknessMessage } from './passwordStrength.js'

/** Reasons the legacy console password (CONSOLE_AUTH_PASSWORD) is refused at
 * boot, or null. It signs in as `admin`, so it gets the same common and
 * predictable check as a setup password instead of a length check alone. */
export function consolePasswordProblem(password: string): string | null {
  return passwordProblem(password, 'admin')
}

/** Reasons a new password is refused, or null when it is acceptable. See
 * passwordStrength.ts for what counts as weak. */
export function passwordProblem(password: string, login: string, email?: string): string | null {
  if (/^ofm_[0-9a-f]{64}$/.test(password)) return 'Choose a password, not a member credential'
  const weakness = passwordWeakness(password, { login, email })
  return weakness ? passwordWeaknessMessage(weakness) : null
}
