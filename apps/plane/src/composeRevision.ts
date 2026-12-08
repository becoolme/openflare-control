/**
 * Review gate for compose import. The revision is an HMAC of the exact
 * authored bytes, keyed by the plane's secrets root with its own domain, so
 * the console can show a stable token without storing the compose text. A
 * file that changes between review and deploy produces a different revision.
 */
import { timingSafeEqual } from 'node:crypto'
import type { SecretsCipher } from './secretsCipher.js'

export const COMPOSE_REVISION_DOMAIN = 'compose-import-v1'

type Hmac = Pick<SecretsCipher, 'hmacSha256Hex'>

export function composeRevision(cipher: Hmac, compose: string): string {
  return cipher.hmacSha256Hex(COMPOSE_REVISION_DOMAIN, compose)
}

export function composeRevisionMatches(expected: string, actual: string): boolean {
  if (expected.length !== actual.length) return false
  return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(actual, 'utf8'))
}
