/** Shared shapes and helpers for the Durable Objects pages. */

export interface AlarmClassRef {
  tenantId: string
  workerId: string
  classKey: string
}
export interface AlarmEntry extends AlarmClassRef {
  objectId: string
  atMs: number
  observedAtMs: number
}
export interface AlarmSnapshot {
  entries: AlarmEntry[]
  unknown: AlarmClassRef[]
  truncated: AlarmClassRef[]
  observed: AlarmClassRef[]
}
export interface AlarmData {
  /** null: the cell is known but has not pushed a snapshot yet (empty snapshot). */
  updatedAt: string | null
  snapshot: AlarmSnapshot
}

/** One Worker that declares the class (`active` = ACTIVE with a deployed version). */
export interface DoDeclaration {
  workerId: string
  active: boolean
}
/** A `DO` binding in some Worker's active version that targets the class. */
export interface DoBindingRef {
  workerId: string
  name: string
  classWorkerId: string
}

/** The alarm route answers an empty snapshot with `updatedAt: null` until the cell pushes one. */
export function reportedAlarms(data: AlarmData | null): AlarmData | null {
  return data && data.updatedAt !== null ? data : null
}

/** Human message for a failed request — never the `FetchError:` prefix. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || 'request failed'
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}

/** `team:name` → `{teamId, name}`; null for anything that is not a Worker id. */
export function splitWorkerId(id: string): { teamId: string; name: string } | null {
  const at = id.indexOf(':')
  if (at <= 0 || at === id.length - 1) return null
  return { teamId: id.slice(0, at), name: id.slice(at + 1) }
}

export interface RelativeTimePart {
  direction: 'future' | 'past'
  count: number
  unit: 's' | 'm' | 'h' | 'd'
}

export function relativeTimeParts(atMs: number, nowMs: number = Date.now()): RelativeTimePart {
  const diff = atMs - nowMs
  const abs = Math.abs(diff)
  const unit =
    abs < 45_000
      ? ({ count: Math.max(1, Math.round(abs / 1000)), unit: 's' } as const)
      : abs < 3_600_000
        ? ({ count: Math.round(abs / 60_000), unit: 'm' } as const)
        : abs < 86_400_000
          ? ({ count: Math.round(abs / 3_600_000), unit: 'h' } as const)
          : ({ count: Math.round(abs / 86_400_000), unit: 'd' } as const)
  return { direction: diff >= 0 ? 'future' : 'past', ...unit }
}

/** "in 5m", "in 2h", "3m ago" — relative to `nowMs`. */
export function relativeTime(atMs: number, nowMs: number = Date.now()): string {
  const part = relativeTimeParts(atMs, nowMs)
  const unit = `${part.count}${part.unit}`
  return part.direction === 'future' ? `in ${unit}` : `${unit} ago`
}

/** Middle-ellipsis for long ids: keeps the head and tail readable. */
export function shortId(id: string, head = 12, tail = 8): string {
  return id.length <= head + tail + 1 ? id : `${id.slice(0, head)}…${id.slice(-tail)}`
}
