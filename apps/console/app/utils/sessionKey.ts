/**
 * Guarded sessionStorage access for small per-page idempotency keys.
 *
 * Some browsers block site storage (SecurityError on access, disabled
 * storage, quota errors). Every call falls back to an in-memory Map so
 * retries within the same page stay idempotent instead of throwing before
 * the request is sent.
 */
const memory = new Map<string, string>()

export function getSessionKey(key: string): string | null {
  try {
    return globalThis.sessionStorage.getItem(key)
  } catch {
    return memory.get(key) ?? null
  }
}

export function setSessionKey(key: string, value: string): void {
  memory.set(key, value)
  try {
    globalThis.sessionStorage.setItem(key, value)
  } catch {
    /* the in-memory key still makes retries inside this page idempotent */
  }
}

export function removeSessionKey(key: string): void {
  memory.delete(key)
  try {
    globalThis.sessionStorage.removeItem(key)
  } catch {
    /* best-effort cleanup only */
  }
}
