import { z } from 'zod'
import { OfControlError } from 'openflare-control'

/** Operator-defined Worker metadata. Labels are stored on the plane only:
 * they are never part of a desired-state snapshot and never affect routing. */
export const WORKER_LABEL_RESERVED_PREFIX = 'openflare.app/'
export const MAX_WORKER_LABELS = 32
const MAX_LABEL_PREFIX_LENGTH = 253
const MAX_LABEL_NAME_LENGTH = 63
const MAX_LABEL_VALUE_LENGTH = 63

/** Kubernetes-style DNS subdomain used for the optional key prefix. */
const LABEL_PREFIX_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
/** Lowercase label name segment from the Worker labels contract. */
const LABEL_NAME_RE = /^[a-z0-9]([-a-z0-9_.]*[a-z0-9])?$/
/** Kubernetes-style label value (empty is allowed). */
const LABEL_VALUE_RE = /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/

export const workerLabelFilterQuery = z.object({
  label: z
    .array(z.string())
    .max(MAX_WORKER_LABELS)
    .optional()
    .describe('Filter by label `key=value`; may be repeated, combined with AND.'),
})

function invalidKey(key: string, reason: string): never {
  throw new OfControlError(400, `Invalid label key '${key}': ${reason}`, 'OF_WORKER_LABEL_INVALID')
}

export function validateWorkerLabelKey(key: string): void {
  const slash = key.indexOf('/')
  if (slash !== key.lastIndexOf('/'))
    invalidKey(key, 'only one optional `prefix/` separator is allowed')
  if (slash >= 0) {
    const prefix = key.slice(0, slash)
    const name = key.slice(slash + 1)
    if (prefix === 'openflare.app')
      invalidKey(key, `the '${WORKER_LABEL_RESERVED_PREFIX}' prefix is reserved for the system`)
    if (
      prefix.length === 0 ||
      prefix.length > MAX_LABEL_PREFIX_LENGTH ||
      !LABEL_PREFIX_RE.test(prefix)
    )
      invalidKey(
        key,
        `prefix must be a lowercase DNS subdomain of at most ${MAX_LABEL_PREFIX_LENGTH} characters`
      )
    if (name.length === 0 || name.length > MAX_LABEL_NAME_LENGTH || !LABEL_NAME_RE.test(name))
      invalidKey(
        key,
        `name must match [a-z0-9]([-a-z0-9_.]*[a-z0-9])? and be at most ${MAX_LABEL_NAME_LENGTH} characters`
      )
    return
  }
  if (key.length === 0 || key.length > MAX_LABEL_NAME_LENGTH || !LABEL_NAME_RE.test(key))
    invalidKey(
      key,
      `name must match [a-z0-9]([-a-z0-9_.]*[a-z0-9])? and be at most ${MAX_LABEL_NAME_LENGTH} characters`
    )
}

export function validateWorkerLabelValue(key: string, value: string): void {
  if (value.length > MAX_LABEL_VALUE_LENGTH)
    throw new OfControlError(
      400,
      `Invalid label value for '${key}': value must be at most ${MAX_LABEL_VALUE_LENGTH} characters`,
      'OF_WORKER_LABEL_INVALID'
    )
  if (value.length > 0 && !LABEL_VALUE_RE.test(value))
    throw new OfControlError(
      400,
      `Invalid label value for '${key}': value must be empty or match [A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?`,
      'OF_WORKER_LABEL_INVALID'
    )
}

/** Validate one list filter (`label=key=value`). */
export function parseWorkerLabelFilter(raw: string): { key: string; value: string } {
  const separator = raw.indexOf('=')
  if (separator < 0)
    throw new OfControlError(
      400,
      `Invalid label filter '${raw}': expected key=value`,
      'OF_WORKER_LABEL_INVALID'
    )
  const key = raw.slice(0, separator)
  const value = raw.slice(separator + 1)
  validateWorkerLabelKey(key)
  validateWorkerLabelValue(key, value)
  return { key, value }
}

/** Parse and bound all repeated `label=key=value` list filters. */
export function parseWorkerLabelFilters(
  raw: readonly string[]
): Array<{ key: string; value: string }> {
  if (raw.length > MAX_WORKER_LABELS)
    throw new OfControlError(
      400,
      `At most ${MAX_WORKER_LABELS} label filters are allowed`,
      'OF_WORKER_LABEL_INVALID'
    )
  return raw.map(parseWorkerLabelFilter)
}

/** Stored jsonb is edge data; normalize defensively for reads. */
export function parseWorkerLabels(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .sort(([a], [b]) => a.localeCompare(b))
  return Object.fromEntries(entries)
}

/** Apply a `{set?, remove?}` patch idempotently and return the next map. */
export function applyWorkerLabelPatch(
  current: Record<string, string>,
  patch: { set?: Record<string, string>; remove?: readonly string[] }
): Record<string, string> {
  const next = { ...current }
  for (const key of patch.remove ?? []) {
    // Reserved keys are system-owned on both write paths.
    validateWorkerLabelKey(key)
    delete next[key]
  }
  for (const [key, value] of Object.entries(patch.set ?? {})) {
    validateWorkerLabelKey(key)
    validateWorkerLabelValue(key, value)
    next[key] = value
  }
  if (Object.keys(next).length > MAX_WORKER_LABELS)
    throw new OfControlError(
      400,
      `A worker may have at most ${MAX_WORKER_LABELS} labels`,
      'OF_WORKER_LABEL_LIMIT'
    )
  return parseWorkerLabels(next)
}
