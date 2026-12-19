/**
 * Helpers shared by the self-hosted forge providers (GitLab, Gitea). Both are
 * connection-based: the webhook URL carries a connection id that selects the
 * per-connection secret, and repositories are addressed by `owner/name` paths
 * on the connection's base URL.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { isValidGitBranch } from '../gitDeployments.js'
import { shaHex } from './shared.js'

/** Constant-time string equality; hashing first hides the length of either side. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a, 'utf8').digest()
  const right = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(left, right)
}

/** One path segment of a forge namespace or project slug. */
export function isValidForgePathSegment(segment: string, max: number): boolean {
  return (
    segment.length > 0 &&
    segment.length <= max &&
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(segment) &&
    !segment.endsWith('.') &&
    !segment.endsWith('.git') &&
    !segment.endsWith('.atom')
  )
}

export function branchFromRef(ref: string): string | null {
  if (!ref.startsWith('refs/heads/')) return null
  const branch = ref.slice('refs/heads/'.length)
  return isValidGitBranch(branch) ? branch : null
}

export const optionalSha = (value: unknown): string | null =>
  typeof value === 'string' && shaHex.test(value) ? value : null

/** Actor login as stored on jobs (`actor_login` is capped at 100 chars). */
export const boundedLogin = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= 100 ? value : null
