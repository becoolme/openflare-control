/** Small helpers shared by every plane-side git provider implementation. */
import { hasRedeployAllTag, OfControlError } from 'openflare-control'
import type {
  GitPullRequestEventKind,
  GitPullRequestSummary,
  GitPushChangedFiles,
} from './types.js'

export const shaHex = /^[0-9a-f]{40}$/

/** Upper bound on paths collected from one push payload. */
export const MAX_PUSH_CHANGED_FILES = 10_000

/** Commit message prefix scanned for the redeploy-all tag. */
const MAX_REDEPLOY_TAG_SCAN = 64 * 1024

const MAX_CHANGED_PATH_LENGTH = 4096

/**
 * Collect the union of added, modified and removed paths from a push's commit
 * list. Undefined means the payload did not carry file lists at all, which is
 * different from a known-empty set: callers must deploy every service rather
 * than skip them. A count mismatch or too many paths marks the set incomplete
 * so the plane can fall back to the provider's compare API.
 */
export function collectPushChangedFiles(
  commits: readonly Record<string, unknown>[] | undefined,
  options: { totalCommits?: unknown; forced?: unknown } = {}
): GitPushChangedFiles | undefined {
  if (!commits) return undefined
  const files = new Set<string>()
  let hasFileData = false
  let overflow = false
  for (const commit of commits) {
    for (const key of ['added', 'modified', 'removed'] as const) {
      const list = commit[key]
      if (!Array.isArray(list)) continue
      hasFileData = true
      for (const entry of list) {
        if (typeof entry !== 'string' || entry.length === 0) continue
        if (entry.length > MAX_CHANGED_PATH_LENGTH) {
          overflow = true
          continue
        }
        if (files.size >= MAX_PUSH_CHANGED_FILES) {
          overflow = true
          break
        }
        files.add(entry)
      }
    }
  }
  if (!hasFileData) return undefined
  const total =
    typeof options.totalCommits === 'number' && Number.isSafeInteger(options.totalCommits)
      ? options.totalCommits
      : null
  return {
    files: [...files],
    incomplete: overflow || options.forced === true || (total !== null && total > commits.length),
  }
}

/** True when the head commit message carries the redeploy-all tag. */
export function isRedeployAllCommit(message: unknown): boolean {
  return typeof message === 'string' && hasRedeployAllTag(message.slice(0, MAX_REDEPLOY_TAG_SCAN))
}

/** Bounded printable-ASCII header value, or null. */
export function printableHeader(value: string | undefined, max: number): string | null {
  if (!value || value.length > max || !/^[!-~]+$/.test(value)) return null
  return value
}

export function objectOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Decode a webhook body that must be a JSON object. */
export function parseJsonObject(rawBody: Uint8Array): Record<string, unknown> {
  let payload: unknown
  try {
    payload = JSON.parse(Buffer.from(rawBody).toString('utf8'))
  } catch {
    throw new OfControlError(400, 'Invalid JSON')
  }
  const object = objectOrNull(payload)
  if (!object) throw new OfControlError(400, 'Invalid JSON')
  return object
}

const boundedString = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null

const MAX_LABELS = 50

/** Bounded list of label names from `[{name}]` or `[string]` payload shapes. */
export function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const names: string[] = []
  for (const item of value.slice(0, MAX_LABELS)) {
    const raw =
      typeof item === 'string' ? item : (objectOrNull(item)?.name ?? objectOrNull(item)?.title)
    const name = boundedString(raw, 100)
    if (name) names.push(name)
  }
  return names
}

/** Normalize loosely-typed pull/merge request fields into bounded values. */
export function summarizePullRequest(input: {
  number: unknown
  action: unknown
  headBranch: unknown
  headCommitSha: unknown
  baseBranch: unknown
  kind?: GitPullRequestEventKind
  merged?: unknown
  isFork?: boolean
  labels?: unknown
  addedLabels?: unknown
}): GitPullRequestSummary | undefined {
  const number =
    typeof input.number === 'number' && Number.isSafeInteger(input.number) && input.number > 0
      ? input.number
      : null
  if (number === null) return undefined
  const headCommitSha =
    typeof input.headCommitSha === 'string' && shaHex.test(input.headCommitSha)
      ? input.headCommitSha
      : null
  return {
    number,
    action: boundedString(input.action, 64),
    kind: input.kind ?? 'other',
    headBranch: boundedString(input.headBranch, 255),
    headCommitSha,
    baseBranch: boundedString(input.baseBranch, 255),
    merged: input.merged === true,
    isFork: input.isFork ?? true,
    labels: labelNames(input.labels),
    addedLabels: labelNames(input.addedLabels),
  }
}
