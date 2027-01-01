/**
 * Browser Run cell-op payload sealing.
 *
 * The loopback cell executor needs the runner bearer token to call tenant
 * ingress, but `plane_cell_ops` outlives the admission request and may be
 * dumped, backed up or read directly. Seal the token with the plane secrets
 * cipher at rest and open it only in the authenticated cell delivery response.
 * The ACK path and retention strip the field from the row.
 */
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'

/** Caller-selected expiries are capped so an unacknowledged op cannot keep a
 * token in the row for years. The default remains 45 seconds. */
export const MAX_BROWSER_RUN_EXPIRY_SECONDS = 5 * 60

/** Encrypt the server-injected runner token for the op row. */
export function sealBrowserRunToken(secrets: SecretsCipher, token: string, opId: string): string {
  return secrets.encrypt(token, secretContexts.browserRunToken(opId))
}

/** Return the token as the loopback cell executor expects it. Rows written
 * before sealing are resealed by the boot migration; normal dispatch never
 * accepts plaintext. */
export function openBrowserRunToken(secrets: SecretsCipher, token: string, opId: string): string {
  return secrets.decrypt(token, secretContexts.browserRunToken(opId))
}

/** Decrypt the runner token for the cell pull response, and only there. All
 * other op consumers see the stored payload unchanged. */
export function browserRunPayloadForCell(
  secrets: SecretsCipher,
  kind: string,
  payload: unknown,
  opId: string
): unknown {
  if (kind !== 'BROWSER_RUN' || payload === null || typeof payload !== 'object') return payload
  if (Array.isArray(payload)) return payload
  const record = payload as Record<string, unknown>
  const token = record.token
  if (typeof token !== 'string') return payload
  try {
    return { ...record, token: openBrowserRunToken(secrets, token, opId) }
  } catch {
    // ignore: an unreadable token is replaced by an empty one for this op only.
    // A rotated or unavailable secrets key must not fail the whole cell pull
    // and starve every other op. Deliver an empty token so the executor rejects
    // this one op and the ACK removes the unreadable field.
    return { ...record, token: '' }
  }
}
