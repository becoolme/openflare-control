/** Scoped bearer authentication for the trusted git-runner queue API. */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import { VrtControlError } from 'openflare-control'
import { envSecret } from './envSecret.js'

export interface GitRunnerAuthConfig {
  adminToken?: string
  gitRunnerToken?: string
}

export type GitRunnerAuthMethod = 'RUNNER_TOKEN' | 'ADMIN_FALLBACK'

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
 * Explicit transition policy: once PLANE_GIT_RUNNER_TOKEN is configured it is
 * the only credential accepted here (even the admin bearer is rejected). When
 * it is absent, the admin bearer remains accepted solely so a pre-split runner
 * can be upgraded without a control-plane/runner lockstep deployment.
 */
export function requireGitRunner(c: Context, config: GitRunnerAuthConfig): GitRunnerAuthMethod {
  const got = bearerToken(c)
  if (config.gitRunnerToken) {
    if (tokenEquals(got, config.gitRunnerToken)) return 'RUNNER_TOKEN'
  } else if (config.adminToken && tokenEquals(got, config.adminToken)) {
    return 'ADMIN_FALLBACK'
  }
  throw new VrtControlError(401, 'Invalid git runner token', 'VRT_GIT_RUNNER_UNAUTHORIZED')
}
