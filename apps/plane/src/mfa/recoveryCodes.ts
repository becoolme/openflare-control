import { randomBytes } from 'node:crypto'

/**
 * Single-use recovery codes: 10 per principal, each 10 base32 characters
 * (50 bits) shown as `xxxxx-xxxxx`. Only a keyed hash is stored, bound to the
 * principal so a code (or its hash) never verifies for anyone else.
 */
export const RECOVERY_CODE_COUNT = 10
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const LENGTH = 10

export function generateRecoveryCode(): string {
  const bytes = randomBytes(LENGTH)
  let code = ''
  for (const byte of bytes) code += ALPHABET[byte & 31]
  return `${code.slice(0, 5)}-${code.slice(5)}`
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes = new Set<string>()
  while (codes.size < count) codes.add(generateRecoveryCode())
  return [...codes]
}

/** Canonical form of a typed code, or null when it cannot be one. */
export function normalizeRecoveryCode(input: string): string | null {
  const clean = input.toLowerCase().replace(/[\s-]/g, '')
  return new RegExp(`^[${ALPHABET}]{${LENGTH}}$`).test(clean) ? clean : null
}

/** HMAC input for one principal's code; the key is the plane secrets key. */
export function recoveryCodeMessage(kind: string, login: string, normalized: string): string {
  return `${kind}\0${login}\0${normalized}`
}

export const RECOVERY_CODE_HMAC_DOMAIN = 'mfa-recovery-code-v1'
