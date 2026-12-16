/**
 * Guarded sessionStorage access for small per-page idempotency keys.
 *
 * Some browsers block site storage (SecurityError on access, disabled
 * storage, quota errors). Every call falls back to an in-memory Map so
 * retries within the same page stay idempotent instead of throwing before
 * the request is sent.
 */
const memory = new Map<string, string>()
/** Keys whose write failed while reads still work (for example a quota or
 *  private-mode error). Only those override an empty storage read; keys that
 *  were persisted stay authoritative in sessionStorage. */
const memoryOnly = new Set<string>()

export function getSessionKey(key: string): string | null {
  try {
    const stored = globalThis.sessionStorage.getItem(key)
    if (stored !== null) {
      memoryOnly.delete(key)
      return stored
    }
  } catch {
    return memory.get(key) ?? null
  }
  return memoryOnly.has(key) ? (memory.get(key) ?? null) : null
}

export function setSessionKey(key: string, value: string): void {
  memory.set(key, value)
  try {
    globalThis.sessionStorage.setItem(key, value)
    memoryOnly.delete(key)
  } catch {
    memoryOnly.add(key)
  }
}

export function removeSessionKey(key: string): void {
  memory.delete(key)
  memoryOnly.delete(key)
  try {
    globalThis.sessionStorage.removeItem(key)
  } catch {
    /* best-effort cleanup only */
  }
}
