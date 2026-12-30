/** Scoped bearer authentication for the trusted git-runner queue API. */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import { OfControlError } from 'openflare-control'
import { envSecret } from './envSecret.js'

export interface GitRunnerAuthConfig {
  adminToken?: string
  gitRunnerToken?: string
}

export type GitRunnerAuthMethod = 'RUNNER_TOKEN'

export interface GitRunnerAuthDiagnostics {
  scopedTokenConfigured: boolean
}

/**
 * Sanitized health surface: whether the scoped runner credential is
 * configured. Without it every git-runner queue request is rejected.
 */
export function gitRunnerAuthDiagnostics(config: GitRunnerAuthConfig): GitRunnerAuthDiagnostics {
  return { scopedTokenConfigured: Boolean(config.gitRunnerToken) }
}

/** Resolve the optional plane-side runner credential file-first. */
export function resolveGitRunnerToken(configured?: string): string | undefined {
  if (configured !== undefined) return configured === '' ? undefined : configured
  return envSecret('PLANE_GIT_RUNNER_TOKEN')
}

function bearerToken(c: Context): string {
  const header = c.req.header('authorization') ?? ''
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

function tokenEquals(got: string, expected: string): boolean {
  if (!got || !expected) return false
  const a = createHash('sha256').update(got).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export function assertGitRunnerTokenIsDistinct(config: GitRunnerAuthConfig): void {
  if (
    config.gitRunnerToken &&
    config.adminToken &&
    tokenEquals(config.gitRunnerToken, config.adminToken)
  ) {
    throw new Error('PLANE_GIT_RUNNER_TOKEN must be distinct from PLANE_ADMIN_TOKEN')
  }
}

/**
 * PLANE_GIT_RUNNER_TOKEN is the only credential accepted here. The master
 * admin bearer is always rejected, and a plane without the scoped token
 * rejects every git-runner request: the deprecated ADMIN_FALLBACK transition
 * path was removed in v0.22.0.
 */
export function requireGitRunner(c: Context, config: GitRunnerAuthConfig): GitRunnerAuthMethod {
  if (config.gitRunnerToken && tokenEquals(bearerToken(c), config.gitRunnerToken)) {
    return 'RUNNER_TOKEN'
  }
  throw new OfControlError(401, 'Invalid git runner token', 'OF_GIT_RUNNER_UNAUTHORIZED')
}
