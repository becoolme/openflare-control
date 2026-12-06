/** Small helpers shared by every plane-side git provider implementation. */
import { VrtControlError } from 'openflare-control'
import type { GitPullRequestSummary } from './types.js'

export const shaHex = /^[0-9a-f]{40}$/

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
    throw new VrtControlError(400, 'Invalid JSON')
  }
  const object = objectOrNull(payload)
  if (!object) throw new VrtControlError(400, 'Invalid JSON')
  return object
}

const boundedString = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null

/** Normalize loosely-typed pull/merge request fields into bounded values. */
export function summarizePullRequest(input: {
  number: unknown
  action: unknown
  headBranch: unknown
  headCommitSha: unknown
  baseBranch: unknown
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
    headBranch: boundedString(input.headBranch, 255),
    headCommitSha,
    baseBranch: boundedString(input.baseBranch, 255),
  }
}
